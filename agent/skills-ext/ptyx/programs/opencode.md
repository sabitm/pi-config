# OpenCode TUI

## Start

```sh
umask 077
work=$(mktemp -d /tmp/mitmx-opencode.XXXXXXXX)
export XDG_STATE_HOME="$work/state"
export MITMX_CONFDIR="$work/ca"
mkdir -p "$work/project" "$work/data"
cp -a ~/.local/share/opencode "$work/data/opencode"
export XDG_DATA_HOME="$work/data"

ptyx="$PWD/.pi/skills/ptyx/ptyx"
mitmx="$PWD/.pi/skills/mitmx/mitmx"
addon="$PWD/.pi/skills/mitmx/egress_impersonate.py"

"$ptyx" spawn --name opencode-tui --cwd "$work/project" --rows 40 --cols 120 \
  --mitmx --mitmx-path "$mitmx" --mitmx-name opencode-tui-mitm \
  --mitmx-script "$addon" \
  --mitmx-set connection_strategy=lazy \
  --mitmx-set upstream_cert=false \
  --mitmx-set egress_mode=remote \
  --mitmx-set 'egress_origins=https://opencode.ai,https://models.opencode.ai' \
  --mitmx-set egress_engine=wreq \
  --mitmx-set egress_impersonate=bun \
  --mitmx-set egress_stream=true \
  --mitmx-set egress_timeout=0 \
  --mitmx-set egress_connect_timeout=10 \
  --mitmx-set egress_read_timeout=60 \
  --mitmx-set egress_attempts=2 \
  -- opencode --standalone
```

Use `--standalone` so the TUI server inherits the proxy environment. Use an
empty project directory. Do not run this against a project with secrets or
against a normal account.

## Prompt and wait

```sh
"$ptyx" expect opencode-tui 'Ask anything' --fixed --timeout 30
"$ptyx" send opencode-tui --text 'Reply with only the result of 6 multiplied by 7.' --enter
"$ptyx" expect opencode-tui '42' --fixed --screen-only --timeout 180
```

Wait for the input prompt before sending. A startup modal can swallow the first
Enter.

`expect --screen-only` is the reliable final wait. Do not expect a token that you
typed in the prompt. The prompt text stays on the screen and matches the expect.
Use a distinct answer, such as an arithmetic result.

`wait-idle` is optional. It requires a screen change after it starts, then a
stable period. Use it after you observe a busy state. It can time out if the app
finishes before the first poll, and it can return during a static waiting screen.

```sh
"$ptyx" wait-idle opencode-tui --timeout 180 --quiet-ms 800
```

The egress addon streams responses, so the TUI can render partial text. The
final answer can appear before the model has finished all reasoning output.
`expect --screen-only` for the answer is still the reliable wait. Use
`read --screen` while the TUI is busy when you need to prove incremental output.

If you need full response bodies, use buffered mode instead of streaming. Do not
enable `store_streamed_bodies` for a long TUI session; it stores the stream in
memory.

## Model selection

The TUI uses the last selected model, which can change. Select a free model with
`/models`. For a deterministic model test, use
`opencode mini --model <provider>/<model>` instead of the full TUI.

## Exit

`/quit` is the exit command. `/exit` is not. Send `/quit`, then press Enter again
to confirm the command palette entry.

```sh
"$ptyx" send opencode-tui --text '/quit' --enter
"$ptyx" key opencode-tui enter
"$ptyx" wait opencode-tui --timeout 10
"$ptyx" kill opencode-tui
```

## Isolation

`XDG_STATE_HOME` does not isolate OpenCode sessions, logs, or account state.
OpenCode also writes under `XDG_DATA_HOME`. Set both variables for isolation.

Copy the complete OpenCode data directory into the temporary profile:

```sh
mkdir -p "$work/data"
cp -a ~/.local/share/opencode "$work/data/opencode"
export XDG_DATA_HOME="$work/data"
export XDG_STATE_HOME="$work/state"
```

Copy the whole directory, including `opencode.db`. Do not copy only `auth.json`
and `account.json`: OpenCode then falls back to `Authorization: Bearer public`
without `x-opencode-org-id`, and free models return 429. The database contains
sessions and account state, so treat the copied profile as secret.

Do not put credentials in `--env`; `launch.json` records explicit environment
values.

## Capture

Get the mitmx paths from `"$ptyx" status opencode-tui`. For egress settings and
flow fields, see [mitmx OpenCode notes](../../mitmx/programs/opencode.md).

The TUI makes auxiliary requests for config, budgets, usage, update checks,
title generation, and the model catalog. Do not treat 402 or 403 on those
auxiliary requests as a failure of the main chat.
