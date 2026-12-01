---
name: ast-grep
description: >-
  Run syntax-aware AST code search and structural refactoring (-r / -U) using
  ast-grep across TypeScript, Python, C#, Go, Rust, and C/C++.
---

# Structural Search & Codemods (`ast-grep`)

Use `ast-grep` when `rg` hits comment/string false positives or multi-line syntax.

## Windows & CLI Pitfalls

- Always invoke **`ast-grep`**, never `sg` (`sg` prints a deprecation banner in `0.51.1`).
- In PowerShell, wrap patterns containing metavariables (`$NAME`, `$$$ARGS`, `$_`) in **single quotes (`'...'`)** so PowerShell does not expand `$NAME`.
- Note `--json=compact` uses `=` syntax. Remove temporary rule YAML files before finishing.

## Common Commands

```powershell
# Multi-line call search with jq projection
ast-grep run -l ts -p 'fetchUser($ID, $$$OPTS)' --json=compact src/ | jq '[.[] | {file, line: (.range.start.line + 1), text}]'

# Preview rewrite (dry-run first, omit -U)
ast-grep run -l ts -p 'oldClient.get($URL)' -r 'newClient.fetch($URL)' src/

# Apply rewrite across codebase, then inspect git diff and run typecheck/tests
ast-grep run -l ts -p 'oldClient.get($URL)' -r 'newClient.fetch($URL)' -U src/

# Relational YAML rule scan
ast-grep scan --rule .\tmp-rule.yml --json=compact src/ | jq 'length'
```
