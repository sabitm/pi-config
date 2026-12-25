---
name: semble
description: Search for code by behavior when relevant names or keywords are unknown. Semble is optional. Use rg or git grep directly for known symbols, exact strings, or all literal matches.
---

Use `semble search` when you can describe what the code does but do not know what it is called. It returns ranked results with file paths and line numbers. The first run builds an index. Later runs reuse it.

```bash
semble search "authentication flow" ./my-project --max-snippet-lines 10  # signature + first lines only
semble search "save model to disk" ./my-project --top-k 10               # more results
semble search "deployment guide" ./my-project --content docs             # also: config, all
semble find-related src/auth.py 42 ./my-project                          # code similar to a location
semble search "invoice endpoint" ./service-a ../service-b                # several repos together
```

`path` defaults to the current directory, and git URLs work too. If `semble` is not on `$PATH`, use `uvx --from "semble[mcp]==0.9.2" semble` in its place.

### Workflow

1. Use `rg` or `git grep` directly for known symbols, exact strings, or all literal matches.
2. Consider `semble search` for behavior searches when useful keywords are unknown. Add `--content docs`, `config` or `all` to search beyond code.
3. Read the most relevant results at the returned file and line. Use `semble find-related` with the same `--content` option to look for related code.
4. If the answer may be in a sibling repo, pass all relevant repo paths to one `semble search` call.
