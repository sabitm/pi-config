# OpenCode egress

OpenCode requires the wreq Bun TLS profile for its upstream API. A plain
mitmproxy upstream TLS handshake fails its fingerprint check. Use the
controlled egress addon for the CLI and the TUI.

## Settings

```sh
mitm_tool="$HOME/.pi/agent/skills/mitm/mitm"
addon="${mitm_tool%/*}/egress_impersonate.py"
"$mitm_tool" serve --name opencode-mitm -s "$addon" \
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
  --set egress_attempts=2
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

For the TUI launch recipe, see [ptyx OpenCode](../../ptyx/programs/opencode.md).
