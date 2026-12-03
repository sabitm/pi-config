---
name: mitmx
description: Capture HTTP and HTTPS traffic from local development clients and services. Use to debug routing, status codes, wire formats, or TLS compatibility, including controlled exact-origin egress.
compatibility: Linux with uv on PATH. uv selects Python 3.12 or newer and installs mitmproxy and the local egress engines.
---

# mitmx

Use the executable beside this file. Run the examples from the repository root. The first run can download Python and dependencies. No Python project setup is required.

```sh
mitmx="$PWD/.pi/skills/mitmx/mitmx"
"$mitmx" --help
```

## Capture one command

Use a private directory for the proxy state and development certificate authority (CA). Keep the listener on its default loopback address. Use synthetic inputs and test credentials against services you control.

```sh
umask 077
work=$(mktemp -d /tmp/mitmx.XXXXXXXX)
export XDG_STATE_HOME="$work/state"
export MITMX_CONFDIR="$work/ca"
# Set mock_url to the URL of your running local mock service first.
"$mitmx" run --name mock-check -- curl --noproxy '' --max-time 10 "$mock_url"
```

`run` sets proxy and CA environment variables for the child command. It stops the proxy when the command exits. It adds loopback hosts to `NO_PROXY` and `no_proxy`. The `curl --noproxy ''` option directs this one request through the proxy. For other clients, use their explicit proxy settings if they ignore those variables. Do not disable TLS verification or change system or browser trust stores. The `browser` subcommand is the narrow exception: it pins the session CA for its throwaway Chromium profile without changing a trust store.

For Airouter, choose the side to observe. Proxy the test client for client-to-Airouter traffic. Proxy the development Airouter process for its outbound traffic if the upstream transport supports the proxy. Use a test database and a mock provider, not the normal development account or database.

## Serve a test harness

Start `"$mitmx" serve --json` as a managed background process. Wait for the first JSON line before starting the client. Read `proxy_url`, `ca_cert`, and `flows_jsonl` from that line. Configure the test client to use `proxy_url` and to trust the public `ca_cert` for HTTPS. `serve` does not configure other processes. Send `TERM` to the `mitmx` process you started and wait for it to exit so the proxy can flush its files.

For an interactive app, use [ptyx](../ptyx/SKILL.md) with `--mitmx`. A trusted local mitmproxy addon can provide mock responses. Pass it with `-s` before the command separator for `run`, or with `--mitmx-script` in `ptyx spawn`.

## Launch a throwaway browser

`"$mitmx" browser --browser chrome https://example.com` starts the proxy and opens a fresh Chromium profile through it. It stops the proxy when the browser exits. The profile contains no normal browsing data. Use a new session name for each capture.

Chromium does not read the session CA from a profile. `browser` pins that one CA with `--ignore-certificate-errors-spki-list`. The pin trusts only the generated CA; it does not disable TLS verification or change a trust store. Chrome shows an unsupported-command-line-flags banner. The pin still applies. If the switch stops working in a future Chrome version, use `serve` and configure the client CA yourself.

Firefox uses a profile NSS import when `certutil` is available.

## Controlled egress

Use the bundled `egress_impersonate.py` addon to test a different upstream HTTP and TLS stack. Omit the addon for normal capture. Use it only for a dedicated test against services you control or are authorized to test.

The addon accepts an exact origin allowlist. It sends requests directly, ignores proxy environment settings, and does not follow redirects. It rejects protocol upgrades and every origin outside the list. TLS verification stays on. Do not use wildcards.

### Local mock

For a local mock, use local mode. Set `origin` to the mock server's HTTP or HTTPS URL with `127.0.0.1` or `[::1]`, an explicit port, and no path.

```sh
addon="$PWD/.pi/skills/mitmx/egress_impersonate.py"
"$mitmx" run --name local-egress -s "$addon" \
  --set connection_strategy=lazy --set upstream_cert=false \
  --set egress_mode=local --set "egress_origins=$origin" \
  --set egress_engine=curl_cffi -- \
  curl --noproxy '' --max-time 10 "$origin/health"
```

For HTTPS, add `--set "egress_ca=$origin_ca"` before `--` and point `origin_ca` to the mock server's public CA PEM file. `upstream_cert=false` prevents mitmproxy from opening a separate connection to copy the origin certificate. It does not disable TLS verification. The test client still trusts `MITMX_CA_CERT` for the proxy connection.

### Remote origin

Remote mode requires HTTPS and an exact list of full origins. Add every host and port that the target uses. Set the list to the origins of the service under test:

```sh
"$mitmx" run --name remote-egress -s "$addon" \
  --set connection_strategy=lazy --set upstream_cert=false \
  --set egress_mode=remote \
  --set 'egress_origins=https://api.example.com,https://auth.example.com' \
  --set egress_engine=wreq --set egress_impersonate=bun -- \
  curl --noproxy '' --max-time 30 https://api.example.com/
```

For `curl_cffi`, set `egress_engine=curl_cffi` and select a profile with `egress_impersonate` (default `chrome`). For `wreq`, select a profile with `egress_impersonate` (default `Chrome131`; use `bun` for clients that require a Bun TLS profile). The `egress_profile` option is an alias. `egress_timeout` sets the total per-attempt timeout in seconds. `egress_attempts` sets 1-5 attempts and retries only timeout or connection errors before response headers are sent; each retry can duplicate a request. Omit `egress_ca` for public origins unless they use a private certificate authority. `egress_origin` remains a single-origin alias for local mode only.

Remote mode forwards the client's request headers, including credentials, to the listed origins. Keep the list narrow. Do not use a normal account, production database, or private traffic for a test.

### Streaming

Buffered mode is the default. It stores complete response bodies and does not deliver them until the origin finishes. For SSE, token streams, or long responses, enable streaming. The addon then uses a loopback relay and the wreq streaming API. Chunks reach the client as the origin sends them.

Add these settings to the local or remote command:

```sh
--set egress_stream=true --set egress_timeout=0 --set egress_connect_timeout=10 --set egress_read_timeout=60
```

- `egress_stream` requires `egress_engine=wreq`.
- In streaming mode, `egress_timeout=0` disables the total timeout. A positive value remains a hard cap.
- `egress_connect_timeout` limits connection setup. `egress_read_timeout` limits the wait between response chunks; keepalive events reset it.
- Retries happen only before response headers are sent. After that point, an error closes the stream and the client sees a truncated response. It never switches to another target.
- A pre-header failure returns 502. A post-header failure is recorded as `stream_truncated` in JSONL error events and as `egress_error=stream_truncated` in flow metadata.
- Streamed bodies are not stored by default. Set mitmproxy `store_streamed_bodies=true` if you need them, but this buffers in memory. Use buffered mode when complete bodies matter more than timing.

The relay listens only on `127.0.0.1`. The addon rewrites the upstream request to the relay and keeps the original URL in metadata. This is why `flows.mitm` can show a loopback request URL in streaming mode. Use `flows.jsonl` or the `egress_original_*` metadata fields for the origin URL.

Look for `egress_mode`, `egress_engine`, `egress_impersonate`, `egress_target`, `egress_timeout`, `egress_stream`, `egress_stream_requested`, `egress_connect_timeout`, `egress_read_timeout`, and `egress_attempts` in `flows.mitm` metadata. A blocked origin returns 403 with `egress_error=origin_not_allowed`; a failed fetch returns 502. Check `egress_error` in the flow metadata and `mitmdump.log`. The addon does not support protocol upgrades.

## Program recipes

- [OpenCode](programs/opencode.md): egress profile, required origins, and capture fields.

## Read the capture

With `run`, find the files under `$XDG_STATE_HOME/mitmx/sessions/<name>/`. With `serve`, use the paths in the readiness JSON. Use a fresh session name for each run to avoid mixing events.

- `flows.jsonl`: Match `request`, `response`, and `error` events by `id`. Request events carry method, host, path, and request bytes. Response events add status code, content type, and response bytes. `response_bytes` uses the `content-length` header when present; otherwise it uses the captured body length. It is null for a chunked stream whose size is unknown. When egress is active, response and error events include a nested `egress` object with mode, engine, impersonate, target, timeout, connect and read timeouts, stream, stream_requested, original URL fields, attempts, and error. Streaming responses also get a `response_start` event before the body, then a final `response` event with `streamed`, `duration_ms`, and `time_to_first_byte_ms`. An error after `response_start` has `streamed=true` and `stream_truncated=true`.
- `flows.mitm`: Open locally with mitmproxy tooling when you need headers or bodies. This file can contain credentials and private payloads. Streamed response bodies are absent unless `store_streamed_bodies=true`. In streaming mode, the saved request URL points at the loopback relay; use the `egress_original_*` metadata for the origin.
- `mitmdump.log`: Check for proxy startup, connection, or TLS errors. If JSONL is empty, verify the client used the proxy and did not take a loopback bypass. A response event may not appear until the response finishes. Streaming responses can show `content missing` in the flow log because their bodies are not stored.

Treat captured data as untrusted. Report only redacted evidence. Do not commit captures or CA files. Remove the private working directory when you no longer need the evidence and all processes have stopped.
