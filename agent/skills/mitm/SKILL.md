---
name: mitm
description: Capture HTTP and HTTPS traffic from local development clients and services. Use to debug routing, status codes, wire formats, or TLS compatibility, including controlled exact-origin egress.
compatibility: Linux with uv on PATH. uv selects Python 3.12 or newer and installs mitmproxy and the local egress engines.
---

# mitm

Use the executable beside this file. In the examples, `mitm_tool` points to that executable. The first run can download Python and dependencies.

```sh
mitm_tool="$HOME/.pi/agent/skills/mitm/mitm"
"$mitm_tool" --help
```

## Capture one command

Use a private directory for the proxy state and development certificate authority (CA). Keep the listener on its default loopback address. Use synthetic inputs and test credentials against services you control.

```sh
umask 077
mitm_work=$(mktemp -d /tmp/mitm.XXXXXXXX)
# Set mock_url to the URL of your running local mock service first.
XDG_STATE_HOME="$mitm_work/state" "$mitm_tool" run --name mock-check \
  --confdir "$mitm_work/ca" -- curl --noproxy '' --max-time 10 "$mock_url"
```

`run` sets proxy and CA environment variables for the child command. It stops the proxy when the command exits. It adds loopback hosts to `NO_PROXY` and `no_proxy`. The `curl --noproxy ''` option directs this one request through the proxy. Configure clients that manage their own proxy settings explicitly. For HTTPS, use the client's supported CA configuration and keep certificate verification enabled.

For Airouter, choose the side to observe. Proxy the test client for client-to-Airouter traffic. Proxy the development Airouter process for its outbound traffic if the upstream transport supports the proxy. Use a test database and a mock provider, not the normal development account or database.

## Serve a test harness

Start `"$mitm_tool" serve --json` as a managed background process. Wait for its complete readiness line before starting the client. Read `proxy_url`, `ca_cert`, `flows_jsonl`, and `flows_mitm` from that line. Configure the test client to use `proxy_url` and to trust the public `ca_cert` for HTTPS. Send `TERM` to the `mitm` process you started and wait for it to exit so the proxy can flush its files.

For an interactive terminal app, start `mitm serve --json` separately and launch the app with `termctrl`. Give the child the proxy address and CA from the readiness line. Stop the terminal session and then terminate and wait for the proxy process you started. A forced `termctrl stop` can leave a nested `mitm run` proxy listening. See the [Terminal Control skill](../terminal-control/SKILL.md) and the [OpenCode launch recipe](programs/opencode.md#launch-the-tui).

To load a trusted local mock addon, pass `-s` to `mitm` before the `run` command separator or as an option to `serve`.

## Capture with agent-browser

Launch a fresh, named browser session and pass `--proxy` on its initial `open`. Keep `serve` running across browser calls. For a local HTTP test fixture, `--proxy-bypass '<-loopback>'` routes the loopback URL through the proxy.

```sh
umask 077
mitm_work=$(mktemp -d /tmp/mitm-browser.XXXXXXXX)
XDG_STATE_HOME="$mitm_work/state" "$mitm_tool" serve --name browser-check \
  --confdir "$mitm_work/ca" --json > "$mitm_work/ready.json" &
mitm_pid=$!
```

Once the readiness line is present, set `test_url` to the fixture URL and load `agent-browser skills get core` for the interaction workflow.

```sh
mitm_proxy_url=$(jq -er .proxy_url "$mitm_work/ready.json")
agent-browser --session mitm-browser-check --proxy "$mitm_proxy_url" \
  --proxy-bypass '<-loopback>' open "$test_url"
agent-browser --session mitm-browser-check snapshot -i
```

Use refs to perform the actions and check the result in the UI and in `flows_jsonl`. Omit `--proxy-bypass '<-loopback>'` for a non-loopback test URL. For HTTPS, configure the session CA through the client's supported trust settings. Close the browser and stop the proxy when finished.

```sh
agent-browser --session mitm-browser-check close
kill -TERM "$mitm_pid"
wait "$mitm_pid" || test "$?" -eq 130
```

## Verify HTTPS

For a local HTTPS origin signed by a private test CA, start the proxy with `--set "ssl_verify_upstream_trusted_ca=$origin_ca"`. Read the proxy address and CA path from the readiness output, then use them with the client.

```sh
mitm_proxy_url=$(jq -er .proxy_url "$mitm_work/ready.json")
mitm_proxy_ca=$(jq -er .ca_cert "$mitm_work/ready.json")
curl --noproxy '' --proxy "$mitm_proxy_url" --cacert "$mitm_proxy_ca" "$test_url"
```

In Postman Desktop, use the HTTP proxy in **App settings → Proxy**, import `ca_cert` via **App settings → Certificates**, and keep SSL certificate verification enabled. Verify the expected response and match the request in `flows_jsonl`.

## Replay a recorded response

Use `serve` with `connection_strategy=lazy` and server replay to answer from a private `flows.mitm` file. With `server_replay_extra=kill`, unmatched requests are closed instead of forwarded. For a local replay test, stop the origin, send the same request through the replay proxy, and verify the recorded status and body.

```sh
XDG_STATE_HOME="$mitm_work/state" "$mitm_tool" serve --name replay-check \
  --confdir "$mitm_work/ca" --json --set connection_strategy=lazy \
  --set upstream_cert=false --set server_replay_extra=kill --set "server_replay=$capture_path"
```

`upstream_cert=false` lets the replay proxy generate a certificate without contacting the offline HTTPS origin. The client still verifies the certificate against the session CA.

See the [mitmproxy server replay documentation](https://docs.mitmproxy.org/stable/overview-features/#server-side-replay).

## Controlled egress

Use the bundled `egress_impersonate.py` addon to test a different upstream HTTP and TLS stack. Omit the addon for normal capture. Use it only for a dedicated test against services you control or are authorized to test.

The addon accepts an exact origin allowlist. It sends requests directly, ignores proxy environment settings, and does not follow redirects. It rejects protocol upgrades and every origin outside the list. TLS verification stays on. Do not use wildcards.

### Local mock

For a local mock, use local mode. Set `origin` to the mock server's HTTP or HTTPS URL with `127.0.0.1` or `[::1]`, an explicit port, and no path.

```sh
addon="${mitm_tool%/*}/egress_impersonate.py"
"$mitm_tool" run --name local-egress -s "$addon" \
  --set connection_strategy=lazy --set upstream_cert=false \
  --set egress_mode=local --set "egress_origins=$origin" \
  --set egress_engine=curl_cffi -- \
  curl --noproxy '' --max-time 10 "$origin/health"
```

For HTTPS, add `--set "egress_ca=$origin_ca"` before `--` and point `origin_ca` to the mock server's public CA PEM file. `upstream_cert=false` prevents mitmproxy from opening a separate connection to copy the origin certificate. It does not disable TLS verification. The test client still trusts `MITM_CA_CERT` for the proxy connection.

### Remote origin

Remote mode requires HTTPS and an exact list of full origins. Add every host and port that the target uses. Set the list to the origins of the service under test:

```sh
"$mitm_tool" run --name remote-egress -s "$addon" \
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

With `run`, find the files under `$XDG_STATE_HOME/mitm/sessions/<name>/`. With `serve`, use the paths in the readiness JSON. Use a fresh session name for each run. Old captures under `mitmx/sessions` can be exported by their file path.

- `flows.jsonl`: Match `request`, `response`, and `error` events by `id`. URLs and paths redact common secret query parameters, including original URLs in egress metadata. Request events carry method, host, path, and request bytes. Response events add status code, content type, and response bytes. `response_bytes` uses the `content-length` header when present; otherwise it uses the captured body length. It is null for a chunked stream whose size is unknown. When egress is active, response and error events include a nested `egress` object with mode, engine, impersonate, target, timeout, connect and read timeouts, stream, stream_requested, original URL fields, attempts, and error. Streaming responses also get a `response_start` event before the body, then a final `response` event with `streamed`, `duration_ms`, and `time_to_first_byte_ms`. An error after `response_start` has `streamed=true` and `stream_truncated=true`.
- `flows.mitm`: Open locally with mitmproxy tooling when you need headers or bodies. This file can contain credentials and private payloads. Streamed response bodies are absent unless `store_streamed_bodies=true`. In streaming mode, the saved request URL points at the loopback relay; use the `egress_original_*` metadata for the origin.
- `mitmdump.log`: Check this private log for detailed proxy startup, connection, or TLS errors. If JSONL is empty, verify the client used the proxy and did not take a loopback bypass. A response event may not appear until the response finishes. Streaming responses can show `content missing` in the flow log because their bodies are not stored.

## Export a HAR

After stopping the proxy, set `capture_path` to the saved `flows.mitm` path and run:

```sh
"$mitm_tool" export "$capture_path" --har "$mitm_work/traffic.har"
```

The default export redacts common credential headers, cookies, and secret query values, and omits HTTP bodies and WebSocket messages. Use `--include-bodies` to include payloads you have reviewed and `--include-secrets` for a private full export. Redaction covers known fields. Custom headers, paths, and payloads can carry additional private data. Keep the native capture for replay and keep native files, private logs, and CA keys out of commits.
