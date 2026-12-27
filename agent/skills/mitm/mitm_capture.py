"""Redaction and offline HAR export for mitm captures."""

from __future__ import annotations

import json
import re
import tempfile
from pathlib import Path
from urllib.parse import quote, unquote_plus, urlsplit

REDACTED = "[redacted]"
SECRET_QUERY_NAMES = {
    "accesstoken", "apikey", "auth", "authorization", "authtoken", "clientsecret", "code",
    "credential", "idtoken", "jwt", "key", "password", "passwd", "refreshtoken", "secret",
    "session", "sessionid", "sig", "signature", "token", "xamzcredential", "xamzsecuritytoken",
    "xamzsignature", "xapikey", "xgoogcredential", "xgoogsignature",
}
SECRET_HEADERS = {
    "authorization", "proxyauthorization", "cookie", "setcookie", "apikey", "xapikey",
    "xauthtoken", "xaccesstoken", "xamzsecuritytoken", "xcsrftoken", "xxsrftoken",
}
URL_HEADERS = {"content-location", "location", "referer", "referrer"}


def is_sensitive(name: str, names: set[str]) -> bool:
    return re.sub(r"[^a-z0-9]", "", name.lower()) in names


def redact_url(value: str | None) -> str | None:
    if value is None:
        return None
    try:
        parts = urlsplit(value)
    except ValueError:
        return REDACTED
    query = []
    for field in parts.query.split("&"):
        name, separator, _ = field.partition("=")
        if separator and is_sensitive(unquote_plus(name), SECRET_QUERY_NAMES):
            field = name + "=" + quote(REDACTED, safe="")
        query.append(field)
    netloc = parts.netloc.rsplit("@", 1)[-1]
    return parts._replace(netloc=netloc, query="&".join(query), fragment="").geturl()


def redact_entry(entry: dict, *, include_bodies: bool, include_secrets: bool) -> None:
    request, response = entry["request"], entry["response"]
    if not include_secrets:
        request["url"] = redact_url(request["url"])
        response["redirectURL"] = redact_url(response["redirectURL"])
        for pair in request["queryString"]:
            if is_sensitive(pair["name"], SECRET_QUERY_NAMES):
                pair["value"] = REDACTED
        for message in (request, response):
            for cookie in message["cookies"]:
                cookie["value"] = REDACTED
            for header in message["headers"]:
                name = header["name"]
                if is_sensitive(name, SECRET_HEADERS):
                    header["value"] = REDACTED
                elif name.lower() in URL_HEADERS:
                    header["value"] = redact_url(header["value"])
        if response.get("_error"):
            response["_error"] = "proxy error"
    if not (include_bodies or include_secrets):
        request.pop("postData", None)
        response["content"].pop("text", None)
        response["content"].pop("encoding", None)
        entry.pop("_webSocketMessages", None)


def export_har(source: Path, output: Path, *, include_bodies: bool, include_secrets: bool) -> int:
    from mitmproxy import http, io
    from mitmproxy.addons.savehar import SaveHar

    if source.resolve() == output.resolve() or (output.exists() and source.samefile(output)):
        raise ValueError("HAR output must differ from the source capture")

    saver = SaveHar()
    archive = saver.make_har([])
    entries = archive["log"]["entries"]
    servers_seen = set()
    with source.open("rb") as capture:
        for flow in io.FlowReader(capture).stream():
            if isinstance(flow, http.HTTPFlow):
                entry = saver.flow_entry(flow, servers_seen)
                redact_entry(entry, include_bodies=include_bodies, include_secrets=include_secrets)
                entries.append(entry)

    temporary_path = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=output.parent, delete=False) as handle:
            temporary_path = Path(handle.name)
            json.dump(archive, handle, indent=2)
            handle.write("\n")
        temporary_path.replace(output)
    finally:
        if temporary_path is not None:
            temporary_path.unlink(missing_ok=True)
    return len(entries)
