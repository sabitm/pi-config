# OpenCode egress

OpenCode requires the wreq Bun TLS profile for its upstream API. A plain
mitmproxy upstream TLS handshake fails its fingerprint check. Use the
controlled egress addon for the CLI and the TUI.

## Settings

```sh
addon="$PWD/.pi/skills/mitmx/egress_impersonate.py"
"$mitmx" serve --name opencode-mitm -s "$addon" \
  --set connection_strategy=lazy \
  --set upstream_cert=false \
  --set egress_mode=remote \
  --set 'egress_origins=https://opencode.ai,https://models.opencode.ai' \
  --set egress_engine=wreq \
  --set egress_impersonate=bun \
  --set egress_timeout=20 \
  --set egress_attempts=2
```

- Keep both origins. The TUI fetches `/experimental/v2.0/api.json` from
  `models.opencode.ai` for its model catalog. That response can be several
  megabytes. The `opencode run` CLI may use only `opencode.ai`.
- `connection_strategy=lazy` and `upstream_cert=false` are required by the addon.
- `egress_attempts=2` retries one timeout or connection error before the client
  sees a 502. A retry can duplicate a request. Use 1 for paid traffic.
- A 20-second per-attempt timeout with one retry was faster than a 60-second
  timeout for TUI free models. A long timeout can stall the TUI before its own
  retry.
- Remote mode forwards request headers, including credentials, only to the
  listed origins.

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

`flows.jsonl` response and error events include an `egress` object:

```json
"egress": {
  "mode": "remote",
  "engine": "wreq",
  "impersonate": "bun",
  "target": "https://opencode.ai",
  "timeout": 20,
  "attempts": 1
}
```

A blocked origin returns 403 with `error` set to `origin_not_allowed`. A failed
fetch returns 502 and records the exception name. Check `mitmdump.log` for retry
and block messages.

The addon buffers responses. This keeps full bodies for capture, but it prevents
incremental SSE rendering. Do not use it to test token streaming.

For the TUI launch recipe, see [ptyx OpenCode](../../ptyx/programs/opencode.md).
