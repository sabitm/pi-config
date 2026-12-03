"""Optional mitmproxy addon for controlled local or remote egress."""

from __future__ import annotations

import asyncio
import base64
import logging
import secrets
from collections import namedtuple
from datetime import timedelta
from pathlib import Path
from urllib.parse import urlsplit

import h11
from mitmproxy import ctx, http
from mitmproxy.exceptions import OptionsError
from mitmproxy.proxy.server_hooks import ServerConnectionHookData

HOP_BY_HOP = {
    b"connection", b"host", b"keep-alive", b"proxy-connection",
    b"proxy-authenticate", b"proxy-authorization", b"te", b"trailer",
    b"transfer-encoding", b"upgrade",
}

RELAY_TARGET_HEADER = "x-mitmx-egress-target"
RELAY_TOKEN_HEADER = "x-mitmx-egress-token"
RELAY_ATTEMPTS_HEADER = "x-mitmx-egress-attempts"
RELAY_ERROR_HEADER = "x-mitmx-egress-error"
RELAY_INTERNAL_HEADERS = {
    RELAY_TARGET_HEADER.encode(),
    RELAY_TOKEN_HEADER.encode(),
    RELAY_ATTEMPTS_HEADER.encode(),
    RELAY_ERROR_HEADER.encode(),
}
RELAY_MAX_BODY = 64 * 1024 * 1024

# Bun 1.4.4 ClientHello values. BoringSSL re-sorts the four ECDHE CBC suites,
# so the emitted order differs slightly; the set is exact, so JA4 matches Bun.
BUN_SIGALGS = (
    "ecdsa_secp256r1_sha256:rsa_pss_rsae_sha256:rsa_pkcs1_sha256:"
    "ecdsa_secp384r1_sha384:rsa_pss_rsae_sha384:rsa_pkcs1_sha384:"
    "rsa_pss_rsae_sha512:rsa_pkcs1_sha512:ed25519:"
    "ecdsa_secp521r1_sha512:rsa_pkcs1_sha1"
)
BUN_CIPHERS = ":".join([
    "TLS_AES_128_GCM_SHA256",
    "TLS_AES_256_GCM_SHA384",
    "TLS_CHACHA20_POLY1305_SHA256",
    "ECDHE-ECDSA-AES128-GCM-SHA256",
    "ECDHE-RSA-AES128-GCM-SHA256",
    "ECDHE-ECDSA-AES256-GCM-SHA384",
    "ECDHE-RSA-AES256-GCM-SHA384",
    "ECDHE-ECDSA-CHACHA20-POLY1305",
    "ECDHE-RSA-CHACHA20-POLY1305",
    "ECDHE-RSA-AES128-SHA",
    "ECDHE-ECDSA-AES128-SHA",
    "ECDHE-RSA-AES256-SHA",
    "ECDHE-ECDSA-AES256-SHA",
    "AES128-GCM-SHA256",
    "AES256-GCM-SHA384",
    "AES128-SHA",
    "AES256-SHA",
])
BUN_CURVES = "X25519MLKEM768:X25519:P-256:P-384"


Origin = namedtuple("Origin", "scheme host port base")


def request_base(request: http.Request) -> str:
    default_port = 443 if request.scheme == "https" else 80
    suffix = "" if request.port == default_port else f":{request.port}"
    return f"{request.scheme}://{request.pretty_host}{suffix}"


def origin_matches(origin: Origin, request: http.Request) -> bool:
    return (
        request.scheme == origin.scheme
        and request.host.strip("[]").lower() == origin.host
        and request.port == origin.port
    )


def split_origins(raw: str) -> list[str]:
    return [part.strip() for part in raw.split(",") if part.strip()]


def parse_origin(raw: str, mode: str) -> Origin:
    parts = urlsplit(raw)
    scheme = parts.scheme.lower()
    if scheme not in {"http", "https"}:
        raise OptionsError("Egress origins must start with http:// or https://")
    if not parts.hostname or parts.username or parts.password:
        raise OptionsError("Egress origins need a host and must not contain credentials")
    if parts.path not in {"", "/"} or parts.query or parts.fragment:
        raise OptionsError("Egress origins must not contain a path, query, or fragment")
    try:
        port = parts.port
    except ValueError as exc:
        raise OptionsError("Egress origin has an invalid port") from exc

    host = parts.hostname.lower()
    if "*" in host:
        raise OptionsError("Wildcards are not supported in egress origins")
    if port is None:
        if mode == "local":
            raise OptionsError("Local egress origins require an explicit port")
        port = 443 if scheme == "https" else 80
    if not 1 <= port <= 65535:
        raise OptionsError("Egress origin port is out of range")

    if mode == "local":
        if host not in {"127.0.0.1", "::1"}:
            raise OptionsError("Local egress origins must use 127.0.0.1 or [::1]")
    elif scheme != "https":
        raise OptionsError("Remote egress origins must use https")

    hostpart = f"[{host}]" if ":" in host else host
    base = f"{scheme}://{hostpart}"
    if (scheme, port) not in {("http", 80), ("https", 443)}:
        base += f":{port}"
    return Origin(scheme, host, port, base)


def configured_origins(opts) -> tuple[str, list[Origin]]:
    mode = (opts.egress_mode or "").strip().lower()
    if mode not in {"local", "remote"}:
        raise OptionsError("egress_mode must be local or remote")

    raw_origins = split_origins(opts.egress_origins or "")
    legacy = (opts.egress_origin or "").strip()
    if raw_origins and legacy:
        raise OptionsError("Set egress_origins or egress_origin, not both")
    if legacy:
        if mode != "local":
            raise OptionsError("egress_origin is only for local mode; use egress_origins")
        raw_origins = [legacy]
    if not raw_origins:
        raise OptionsError("egress_origins is required")

    origins = [parse_origin(raw, mode) for raw in raw_origins]
    return mode, list(dict.fromkeys(origins))


def end_to_end(fields, extra=()):
    blocked = HOP_BY_HOP | set(extra)
    for name, value in fields:
        if name.lower() == b"connection":
            blocked.update(token.strip().lower() for token in value.split(b","))
    return [(k, v) for k, v in fields if k.lower() not in blocked]


def header_fields(headers) -> list[tuple[bytes, bytes]]:
    return [
        (name, bytes(value))
        for name in (bytes(key) for key in headers.keys())
        for value in headers.get_all(name.decode("ascii"))
    ]


def header_value(fields, name: bytes, default: bytes = b"") -> bytes:
    for key, value in fields:
        if key.lower() == name:
            return value
    return default


def url_matches_origin(origin: Origin, url: str) -> bool:
    parts = urlsplit(url)
    if parts.username or parts.password or parts.fragment:
        return False
    if parts.scheme != origin.scheme or (parts.hostname or "").lower() != origin.host:
        return False
    try:
        port = parts.port
    except ValueError:
        return False
    if port is None:
        port = 443 if parts.scheme == "https" else 80
    return port == origin.port


def retryable_error(exc: BaseException) -> bool:
    return type(exc).__name__ in {
        "TimeoutError",
        "ConnectionError",
        "ConnectionResetError",
        "Timeout",
        "ReadTimeout",
        "ConnectTimeout",
    }


def configured_profile(opts) -> str:
    impersonate = (opts.egress_impersonate or "").strip()
    profile = (opts.egress_profile or "").strip()
    if impersonate and profile and impersonate.lower() != profile.lower():
        raise OptionsError("Set egress_impersonate or its egress_profile alias, not both")
    return impersonate or profile


def canonical_wreq_profile(profile: str) -> str:
    if profile.lower() == "bun":
        return "bun"
    from wreq import Emulation
    from wreq.emulation import Profile

    for name in dir(Emulation):
        preset = getattr(Emulation, name)
        if name.lower() == profile.lower() and isinstance(preset, Profile):
            return name
    raise OptionsError(f"Unknown wreq profile: {profile}")


def wreq_kwargs(profile: str) -> dict:
    from wreq import AlpnProtocol, Emulation, KeyShare, TlsOptions
    from wreq.emulation import Profile

    if profile == "bun":
        return {
            "emulation": Emulation.Chrome131,
            "tls_options": TlsOptions(
                alpn_protocols=[AlpnProtocol.HTTP1],
                alps_protocols=[],
                enable_ech_grease=False,
                grease_enabled=False,
                permute_extensions=False,
                session_ticket=True,
                enable_ocsp_stapling=True,
                enable_signed_cert_timestamps=True,
                sigalgs_list=BUN_SIGALGS,
                cipher_list=BUN_CIPHERS,
                preserve_tls13_cipher_list=True,
                curves_list=BUN_CURVES,
                key_shares=[KeyShare.X25519_MLKEM768, KeyShare.X25519],
            ),
        }

    preset = getattr(Emulation, profile, None)
    if not isinstance(preset, Profile):
        raise ValueError(f"Unknown wreq profile: {profile}")
    return {"emulation": preset}


def wreq_client_kwargs(profile, ca, timeout, connect_timeout=None, read_timeout=None):
    from wreq import Policy

    kwargs = {
        "no_proxy": True, "redirect": Policy.none(),
        "tls_verify": Path(ca) if ca else True,
        "gzip": False, "brotli": False, "deflate": False, "zstd": False,
        **wreq_kwargs(profile),
    }
    if timeout:
        kwargs["timeout"] = timedelta(seconds=timeout)
    if connect_timeout:
        kwargs["connect_timeout"] = timedelta(seconds=connect_timeout)
    if read_timeout:
        kwargs["read_timeout"] = timedelta(seconds=read_timeout)
    return kwargs


async def fetch_curl(method, url, headers, body, profile, timeout, ca):
    from curl_cffi import CurlOpt
    from curl_cffi.requests import AsyncSession

    async with AsyncSession(
        impersonate=profile, default_headers=False, trust_env=False,
        verify=ca or True, timeout=timeout, allow_redirects=False,
        curl_options={CurlOpt.PROXY: b"", CurlOpt.HTTP_CONTENT_DECODING: 0},
    ) as client:
        response = await client.request(
            method, url, headers=headers, data=body, accept_encoding=None,
        )
        fields = [(k, v or b"") for k, v in response.headers.raw]
        return response.status_code, fields, response.content


async def fetch_wreq(method, url, headers, body, profile, timeout, ca):
    from wreq import Client, HeaderMap, Method

    request_headers = HeaderMap()
    for name, value in headers:
        request_headers.append(name.decode("ascii"), value.decode("latin-1"))
    async with Client(**wreq_client_kwargs(profile, ca, timeout)) as client:
        async with client.request(
            getattr(Method, method), url, headers=request_headers, body=body,
        ) as response:
            return (
                response.status.as_int(),
                header_fields(response.headers),
                bytes(await response.bytes()),
            )


class ControlledEgress:
    def __init__(self) -> None:
        self._mode = "local"
        self._origins: list[Origin] = []
        self._profile = ""
        self._relay_server: asyncio.AbstractServer | None = None
        self._relay_port = 0
        self._relay_token = ""
        self._relay_tasks: set[asyncio.Task] = set()

    def load(self, loader):
        loader.add_option("egress_mode", str, "local", "Egress mode: local or remote.")
        loader.add_option("egress_origins", str, "", "Comma-separated exact egress origins.")
        loader.add_option("egress_origin", str, "", "Legacy single exact egress origin.")
        loader.add_option("egress_engine", str, "curl_cffi", "Egress engine: curl_cffi or wreq.")
        loader.add_option("egress_impersonate", str, "", "Client profile. Empty selects the engine default.")
        loader.add_option("egress_profile", str, "", "Alias for egress_impersonate.")
        loader.add_option("egress_timeout", int, 20, "Total origin timeout in seconds. 0 disables it in streaming mode.")
        loader.add_option("egress_connect_timeout", int, 10, "Origin connect timeout in seconds for streaming mode.")
        loader.add_option("egress_read_timeout", int, 60, "Origin read timeout in seconds for streaming mode.")
        loader.add_option("egress_attempts", int, 1, "Origin request attempts (1-5).")
        loader.add_option("egress_stream", bool, False, "Stream origin responses through a loopback relay.")
        loader.add_option("egress_ca", str, "", "PEM file for the origin's CA. Verification stays on.")

    def configure(self, updated):
        opts = ctx.options
        self._mode, self._origins = configured_origins(opts)
        if opts.connection_strategy != "lazy" or opts.upstream_cert:
            raise OptionsError("Egress requires connection_strategy=lazy and upstream_cert=false")
        if opts.egress_engine not in {"curl_cffi", "wreq"}:
            raise OptionsError("Egress requires a known engine")
        if opts.egress_timeout < 0:
            raise OptionsError("egress_timeout must be zero or greater")
        if not opts.egress_stream and opts.egress_timeout < 1:
            raise OptionsError("Buffered egress requires a positive timeout")
        if opts.egress_stream and opts.egress_engine != "wreq":
            raise OptionsError("egress_stream requires egress_engine=wreq")
        if opts.egress_connect_timeout < 1 or opts.egress_read_timeout < 1:
            raise OptionsError("Egress streaming timeouts must be positive")
        if not 1 <= opts.egress_attempts <= 5:
            raise OptionsError("Egress attempts must be between 1 and 5")
        if opts.egress_ca and not Path(opts.egress_ca).is_file():
            raise OptionsError(f"egress_ca is not a file: {opts.egress_ca}")
        self._profile = configured_profile(opts)
        if self._profile.lower() == "bun" and opts.egress_engine != "wreq":
            raise OptionsError("The bun profile requires egress_engine=wreq")
        if opts.egress_engine == "wreq" and self._profile:
            self._profile = canonical_wreq_profile(self._profile)

    async def running(self) -> None:
        if not ctx.options.egress_stream:
            return
        self._relay_token = secrets.token_urlsafe(32)
        self._relay_server = await asyncio.start_server(
            self._serve_relay, "127.0.0.1", 0, limit=RELAY_MAX_BODY,
        )
        self._relay_port = self._relay_server.sockets[0].getsockname()[1]
        logging.info("Egress streaming relay listening on 127.0.0.1:%d", self._relay_port)

    async def done(self) -> None:
        server = self._relay_server
        self._relay_server = None
        if server is None:
            return
        server.close()
        tasks = list(self._relay_tasks)
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        await server.wait_closed()

    # mitmproxy cannot stream a synthetic addon response. The relay is a real
    # HTTP server, so responseheaders can set stream=True and relay chunks.
    async def _serve_relay(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        task = asyncio.current_task()
        if task is not None:
            self._relay_tasks.add(task)
        try:
            await self._relay_one(reader, writer)
        except asyncio.CancelledError:
            raise
        except (ConnectionError, asyncio.IncompleteReadError):
            pass
        except Exception:
            logging.exception("Egress streaming relay failed")
        finally:
            if task is not None:
                self._relay_tasks.discard(task)
            writer.close()
            try:
                await writer.wait_closed()
            except Exception:
                pass

    async def _relay_one(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        # The addon sends Connection: close, so one connection carries one request.
        conn = h11.Connection(h11.SERVER, max_incomplete_event_size=65536)
        request = None
        while request is None:
            event = conn.next_event()
            if event is h11.NEED_DATA:
                data = await reader.read(65536)
                if not data:
                    return
                conn.receive_data(data)
            elif isinstance(event, h11.ConnectionClosed):
                return
            elif isinstance(event, h11.Request):
                request = event
            else:
                return

        token = header_value(request.headers, RELAY_TOKEN_HEADER.encode())
        if not token or not secrets.compare_digest(token.decode("ascii", "replace"), self._relay_token):
            await self._relay_error(writer, conn, 403, "relay_token", "Relay token rejected.\n")
            return

        raw_target = header_value(request.headers, RELAY_TARGET_HEADER.encode())
        try:
            target = base64.urlsafe_b64decode(raw_target + b"===").decode("utf-8")
        except Exception:
            await self._relay_error(writer, conn, 400, "bad_target", "Relay target is invalid.\n")
            return
        origin = next((item for item in self._origins if url_matches_origin(item, target)), None)
        if origin is None:
            await self._relay_error(writer, conn, 403, "origin_not_allowed", "Origin is outside configured egress origins.\n")
            return
        method = request.method.decode("ascii", "replace").upper()
        from wreq import Method
        if not hasattr(Method, method):
            await self._relay_error(writer, conn, 400, "unsupported_method", "Egress method is not supported.\n")
            return

        if header_value(request.headers, b"expect", b"").lower() == b"100-continue":
            writer.write(conn.send(h11.InformationalResponse(status_code=100, headers=[])))
            await writer.drain()

        body = bytearray()
        while True:
            event = conn.next_event()
            if event is h11.NEED_DATA:
                data = await reader.read(65536)
                if not data:
                    return
                conn.receive_data(data)
            elif isinstance(event, h11.Data):
                body.extend(event.data)
                if len(body) > RELAY_MAX_BODY:
                    await self._relay_error(writer, conn, 413, "request_too_large", "Egress request body is too large.\n")
                    return
            elif isinstance(event, h11.EndOfMessage):
                break
            elif isinstance(event, h11.ConnectionClosed):
                return
            else:
                return

        from wreq import Client, HeaderMap

        request_headers = HeaderMap()
        for name, value in end_to_end(request.headers, RELAY_INTERNAL_HEADERS):
            request_headers.append(name.decode("ascii"), value.decode("latin-1"))
        opts = ctx.options
        profile = self._profile or "Chrome131"
        attempts = opts.egress_attempts
        total = opts.egress_timeout or None
        headers_sent = False

        for attempt in range(1, attempts + 1):
            response_started = False
            try:
                kwargs = wreq_client_kwargs(
                    profile, opts.egress_ca, total,
                    opts.egress_connect_timeout, opts.egress_read_timeout,
                )
                async with Client(**kwargs) as client:
                    async with client.request(
                        getattr(Method, method), target,
                        headers=request_headers, body=bytes(body) or None,
                    ) as response:
                        response_started = True
                        status = response.status.as_int()
                        response_headers = end_to_end(header_fields(response.headers), RELAY_INTERNAL_HEADERS)
                        response_headers.append(
                            (RELAY_ATTEMPTS_HEADER.encode(), str(attempt).encode()),
                        )
                        writer.write(conn.send(h11.Response(status_code=status, headers=response_headers)))
                        await writer.drain()
                        headers_sent = True

                        if method == "HEAD" or status == 304 or status == 204:
                            writer.write(conn.send(h11.EndOfMessage()))
                            await writer.drain()
                            return

                        async with response.stream() as streamer:
                            async for chunk in streamer:
                                # h11 owns chunk framing; do not write body bytes directly.
                                if isinstance(chunk, memoryview):
                                    writer.write(conn.send(h11.Data(data=bytes(chunk))))
                                else:
                                    try:
                                        trailer_fields = header_fields(chunk)
                                        if trailer_fields:
                                            writer.write(conn.send(h11.Trailers(headers=trailer_fields)))
                                    except h11.ProtocolError:
                                        logging.warning("Egress relay dropped response trailers")
                                await writer.drain()
                        writer.write(conn.send(h11.EndOfMessage()))
                        await writer.drain()
                        return
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                name = type(exc).__name__
                if not response_started and attempt < attempts and retryable_error(exc):
                    logging.warning(
                        "Egress stream retry (%s): attempt %d/%d failed with %s",
                        opts.egress_engine, attempt, attempts, name,
                    )
                    continue
                if not headers_sent:
                    logging.warning(
                        "Egress stream failed (%s) after %d attempt(s): %s",
                        opts.egress_engine, attempt, name,
                    )
                    await self._relay_error(
                        writer, conn, 502, name,
                        "Egress fetch failed. See mitmdump.log.\n", attempt,
                    )
                    return
                logging.warning("Egress stream ended after headers with %s", name)
                try:
                    writer.write(conn.send(h11.Trailers(
                        headers=[(RELAY_ERROR_HEADER.encode(), b"stream_truncated")],
                    )))
                    writer.write(conn.send(h11.EndOfMessage()))
                    await writer.drain()
                except Exception:
                    pass
                return

    async def _relay_error(self, writer, conn, status: int, code: str, message: str, attempts: int = 0) -> None:
        body = message.encode("utf-8")
        headers = [
            (b"content-type", b"text/plain; charset=utf-8"),
            (b"content-length", str(len(body)).encode()),
            (RELAY_ERROR_HEADER.encode(), code.encode()),
        ]
        if attempts:
            headers.append((RELAY_ATTEMPTS_HEADER.encode(), str(attempts).encode()))
        try:
            writer.write(conn.send(h11.Response(status_code=status, headers=headers)))
            writer.write(conn.send(h11.Data(data=body)))
            writer.write(conn.send(h11.EndOfMessage()))
            await writer.drain()
        except (ConnectionError, h11.ProtocolError):
            pass

    def responseheaders(self, flow: http.HTTPFlow) -> None:
        if flow.response is None or flow.request is None or not flow.metadata.get("egress_stream"):
            return
        attempts = flow.response.headers.get(RELAY_ATTEMPTS_HEADER)
        if attempts:
            try:
                flow.metadata["egress_attempts"] = int(attempts)
            except ValueError:
                pass
        error = flow.response.headers.get(RELAY_ERROR_HEADER)
        if error:
            flow.metadata["egress_error"] = error
        flow.response.headers.pop(RELAY_ATTEMPTS_HEADER, None)
        flow.response.headers.pop(RELAY_ERROR_HEADER, None)
        flow.request.headers.pop(RELAY_TARGET_HEADER, None)
        flow.request.headers.pop(RELAY_TOKEN_HEADER, None)
        flow.metadata["_egress_headers_sent"] = True
        flow.response.stream = True

    def error(self, flow: http.HTTPFlow) -> None:
        if not flow.metadata.get("egress_stream") or flow.request is None:
            return
        for name in (RELAY_TARGET_HEADER, RELAY_TOKEN_HEADER):
            flow.request.headers.pop(name, None)
        if flow.metadata.get("_egress_headers_sent") and not flow.metadata.get("egress_error"):
            flow.metadata["egress_error"] = "stream_truncated"

    def server_connect(self, data: ServerConnectionHookData) -> None:
        # The loopback relay is the only permitted native connection.
        if self._relay_port and data.server.address == ("127.0.0.1", self._relay_port):
            return
        # Block native forwarding even for unmatched or non-HTTP flows.
        data.server.error = "Controlled egress does not allow native upstream connections"

    async def request(self, flow: http.HTTPFlow) -> None:
        if flow.response is not None:
            return
        request = flow.request
        opts = ctx.options
        engine = opts.egress_engine
        if engine == "curl_cffi":
            fetch, default = fetch_curl, "chrome"
        else:
            fetch, default = fetch_wreq, "Chrome131"
        profile = self._profile or default
        origin = next((item for item in self._origins if origin_matches(item, request)), None)
        path = request.path or "/"
        flow.metadata.update(
            egress_mode=self._mode,
            egress_engine=engine,
            egress_impersonate=profile,
            egress_target=origin.base if origin else request_base(request),
            egress_timeout=opts.egress_timeout,
            egress_connect_timeout=opts.egress_connect_timeout,
            egress_read_timeout=opts.egress_read_timeout,
            egress_stream_requested=opts.egress_stream,
            egress_original_url=request.pretty_url,
            egress_original_host=request.pretty_host,
            egress_original_path=path,
        )
        if origin is None or not path.startswith("/"):
            flow.metadata["egress_error"] = "origin_not_allowed"
            logging.warning("Egress blocked origin: %s", request.pretty_host)
            flow.response = http.Response.make(403, b"Destination is outside configured egress origins\n")
            return
        if request.headers.get("upgrade") or request.method == "CONNECT":
            flow.metadata["egress_error"] = "unsupported_upgrade"
            flow.response = http.Response.make(400, b"Egress does not support protocol upgrades\n")
            return
        if request.raw_content is None:
            flow.metadata["egress_error"] = "request_not_buffered"
            flow.response = http.Response.make(400, b"Egress requires a buffered request\n")
            return

        if opts.egress_stream:
            if self._relay_server is None or not self._relay_port:
                flow.metadata["egress_error"] = "stream_relay_unavailable"
                flow.response = http.Response.make(502, b"Egress streaming relay is not running.\n")
                return
            flow.metadata["egress_stream"] = True
            encoded = base64.urlsafe_b64encode((origin.base + path).encode("utf-8")).decode("ascii")
            request.headers[RELAY_TARGET_HEADER] = encoded
            request.headers[RELAY_TOKEN_HEADER] = self._relay_token
            request.scheme = "http"
            request.host = "127.0.0.1"
            request.port = self._relay_port
            request.headers["connection"] = "close"
            return

        attempts = opts.egress_attempts
        for attempt in range(1, attempts + 1):
            try:
                status, headers, body = await fetch(
                    request.method, origin.base + path,
                    end_to_end(request.headers.fields), request.raw_content or None,
                    profile, opts.egress_timeout, opts.egress_ca,
                )
            except Exception as exc:
                name = type(exc).__name__
                if attempt < attempts and retryable_error(exc):
                    logging.warning(
                        "Egress fetch retry (%s): attempt %d/%d failed with %s",
                        engine, attempt, attempts, name,
                    )
                    continue
                logging.warning(
                    "Egress fetch failed (%s) after %d attempt(s): %s",
                    engine, attempt, name,
                )
                flow.metadata["egress_error"] = name
                flow.metadata["egress_attempts"] = attempt
                flow.response = http.Response.make(502, b"Egress fetch failed. See mitmdump.log.\n")
                return

            flow.metadata["egress_attempts"] = attempt
            response = http.Response.make(status, body)
            response.headers = http.Headers(end_to_end(headers, {b"content-length"}))
            if request.method == "HEAD" or status == 304:
                length = http.Headers(headers).get("content-length")
                if length is not None:
                    response.headers["content-length"] = length
            elif status >= 200 and status != 204:
                response.headers["content-length"] = str(len(body))
            flow.response = response
            return


addons = [ControlledEgress()]
