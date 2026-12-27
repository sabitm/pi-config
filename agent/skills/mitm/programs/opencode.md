# OpenCode egress

OpenCode requires the wreq Bun TLS profile for its upstream API. A plain
mitmproxy upstream TLS handshake fails its fingerprint check. Use the
controlled egress addon for the CLI and the TUI.

## Start the proxy

Use a private state and CA directory. Keep the shell that starts `mitm` open so it can wait for the proxy to exit.

```sh
umask 077
work=$(mktemp -d /tmp/oc-mitm.XXXXXXXX)
mkdir -p "$work/sockets" "$work/project"
mitm_tool="$HOME/.pi/agent/skills/mitm/mitm"
addon="${mitm_tool%/*}/egress_impersonate.py"
XDG_STATE_HOME="$work/state" "$mitm_tool" serve --name opencode-mitm \
  --confdir "$work/ca" --json -s "$addon" \
  --set connection_strategy=lazy \
  --set upstream_cert=false \
  --set egress_mode=remote \
  --set 'egress_origins=https://opencode.ai,https://models.opencode.ai' \
  --set egress_engine=wreq \
  --set egress_impersonate=bun \
  --set egress_stream=true \
  --set egress_timeout=0 \
  --set egress_connect_timeout=10 \
  --set egress_read_timeout=60 \
  --set egress_attempts=2 > "$work/ready.json" &
mitm_pid=$!
```

- Keep both origins. The TUI fetches `/experimental/v2.0/api.json` from
  `models.opencode.ai` for its model catalog. That response can be several
  megabytes. The `opencode run` CLI may use only `opencode.ai`.
- `connection_strategy=lazy` and `upstream_cert=false` are required by the addon.
- `egress_attempts=2` retries one timeout or connection error before response
  headers are sent. A retry can duplicate a request. Use 1 for paid traffic.
- Streaming keeps the TUI responsive. `egress_timeout=0` disables the total cap;
  `egress_read_timeout=60` limits the wait between chunks. A total cap greater
  than zero remains a hard limit.
- Without streaming, a long buffered timeout can stall the TUI before its own
  retry. Streaming also avoids holding the model catalog and SSE bodies in memory.
- Remote mode forwards request headers, including credentials, only to the
  listed origins.

## Launch the TUI

Use the [Terminal Control skill](../../terminal-control/SKILL.md). Wait for the proxy to write its complete readiness line before launching OpenCode. Use a separate OpenCode test profile and an empty project directory. Configure the test provider in that profile. `--standalone` makes OpenCode start its own server with the proxy environment.

```sh
proxy_url=$(jq -er .proxy_url "$work/ready.json")
proxy_ca=$(jq -er .ca_cert "$work/ready.json")
export TERMCTRL_RUNTIME_DIR="$work/sockets"
termctrl start opencode-tui --host opentui --cols 120 --rows 40 \
  --cwd "$work/project" -- env \
  XDG_CONFIG_HOME="$work/config" XDG_DATA_HOME="$work/data" \
  XDG_STATE_HOME="$work/state" XDG_CACHE_HOME="$work/cache" \
  HTTP_PROXY="$proxy_url" HTTPS_PROXY="$proxy_url" \
  http_proxy="$proxy_url" https_proxy="$proxy_url" \
  NO_PROXY=localhost,127.0.0.1,::1 no_proxy=localhost,127.0.0.1,::1 \
  NODE_EXTRA_CA_CERTS="$proxy_ca" SSL_CERT_FILE="$proxy_ca" \
  opencode --standalone

termctrl wait opencode-tui 'Ask anything' --timeout 30000
termctrl show opencode-tui
```

Wait for the selected model to appear before submitting a prompt. Wait for a distinctive response that the prompt itself does not contain. For incremental output, use `termctrl show` while OpenCode is responding.

```sh
termctrl send opencode-tui 'text:Reply with only the result of 6 multiplied by 7.' enter
termctrl wait opencode-tui '42' --timeout 180000
termctrl show opencode-tui
```

Quit OpenCode 2.3.2 with `termctrl send opencode-tui ctrl-d` once the prompt is empty. Then stop the terminal session and shut down the separately managed proxy to flush its capture files. The same cleanup works when the TUI is unresponsive.

```sh
termctrl stop opencode-tui
kill -TERM "$mitm_pid"
wait "$mitm_pid" || test "$?" -eq 130
```

## Requests

Expected flows include:

- `GET /console/api/v2/config`
- `GET /console/api/policies/current-budgets`
- `GET /zen/go/v1/usage`, which returns 403 when the account has no OpenCode Go
  subscription.
- `GET /experimental/v2.0/api.json` on `models.opencode.ai` for the TUI model
  catalog.
- `POST /inference/openai/v1/chat/completions` for chat.
- `POST /inference/openai/v1/responses` for title generation.

Title generation can use a default paid model such as `gpt-6-luna` even when the
CLI selects a free model. A 402 there does not block the main request; OpenCode
retries with another model. The main chat uses the selected model.

## Capture

Find the capture using `jq -er .flows_jsonl "$work/ready.json"`. Response and error events in `flows.jsonl` include an `egress` object:

```json
"egress": {
  "mode": "remote",
  "engine": "wreq",
  "impersonate": "bun",
  "target": "https://opencode.ai",
  "timeout": 0,
  "connect_timeout": 10,
  "read_timeout": 60,
  "stream": true,
  "attempts": 1
}
```

A blocked origin returns 403 with `error` set to `origin_not_allowed`. A failed
fetch returns 502 and records the exception name. A failure after response headers
has `streamed=true` and `stream_truncated=true`. Check `mitmdump.log` for retry
and block messages.

Streaming mode does not store response bodies by default. Use JSONL for timing
and headers, and the model catalog still loads correctly. If you need full
bodies, use buffered mode instead of enabling `store_streamed_bodies` for a long
TUI session.

## Authentication check

If a free model returns 429 with `FreeUsageLimitError`, inspect the request in
`flows.mitm`. `Authorization: Bearer public` with no `x-opencode-org-id` means
the profile did not load the OpenCode account state. Copy the complete
`~/.local/share/opencode` directory, including `opencode.db`, instead of only
`auth.json` and `account.json`.

A valid account request carries an `st_...` bearer token and
`x-opencode-org-id`. With that profile, the wreq/bun streaming egress returns
200 for free models.
