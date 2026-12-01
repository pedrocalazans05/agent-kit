---
name: ast-grep
description: >-
  Run syntax-aware (AST) code search, structural pattern auditing, and safe
  large-scale refactoring using the ast-grep CLI across TypeScript, JavaScript,
  Python, C#, Go, Rust, Java, C/C++, HTML, CSS, and more. Use when textual grep
  is brittle (multi-line calls, comments/strings false positives, API migrations,
  codemods, or enforcing structural patterns).
---

# Structural Code Search & Refactoring (`ast-grep`)

Use `ast-grep` (`0.51.1`) whenever textual search (`rg` / `git grep`) is too noisy or fragile—such as finding multi-line call expressions, ignoring comments/strings, inspecting exact AST shapes, or performing safe codemods across many files.

> **Important CLI rule:** Always invoke **`ast-grep`**, **not** `sg`. In `0.51.1`, `sg` is deprecated and prints a noisy warning banner to stdout/stderr.

## 1. Preflight & Windows Runtime Hygiene

1. **Verify CLI availability:**
   ```powershell
   ast-grep --version
   ```
   If missing from inherited `PATH`, refresh from the Registry:
   ```powershell
   $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
   ast-grep --version
   ```
2. **Quoting in PowerShell:** Because `$VAR` is expanded by PowerShell inside double quotes (`"..."`), **always wrap `ast-grep` patterns containing metavariables (`$A`, `$$$ARGS`) in single quotes (`'...'`)**!

## 2. Structural Search (`ast-grep run`)

Metavariables:
- `$NAME` — matches a single named AST node (identifier, expression, statement). Repeating `$NAME` requires identical subtrees (`$A == $A`).
- `$$$ARGS` — matches zero or more nodes (argument lists, parameters, statements).
- `$_` — anonymous wildcard (does not enforce equality across occurrences).

```powershell
# Find all calls to a function regardless of formatting or line breaks
ast-grep run -l ts -p 'fetchUser($ID, $$$OPTS)' src/

# Structured JSON output (use --json=compact with jq; note the '=' syntax)
ast-grep run -l py -p 'subprocess.Popen($$$ARGS)' --json=compact . | jq '[.[] | {file, line: (.range.start.line + 1), text}]'

# Match only a specific AST node kind or sub-selector
ast-grep run -l ts --selector pair -p 'ssr: false' src/

# Restrict by file globs and strictness (cst | smart | ast | relaxed | signature | template)
ast-grep run -l cs -p 'Task.Run($$$BODY)' --globs 'src/**/*.cs' --strictness relaxed .
```

## 3. Safe Codemod / Refactoring Workflow (`--rewrite`)

Never jump straight to in-place rewriting across a repo without inspecting the dry-run first:

1. **Dry-run preview (read-only):** Omit `-U` to preview every planned change:
   ```powershell
   ast-grep run -l ts -p 'oldClient.get($URL)' -r 'newClient.fetch($URL)' src/
   ```
2. **Apply cleanly (`-U` / `--update-all`):** After confirming the preview matches only intended call sites:
   ```powershell
   ast-grep run -l ts -p 'oldClient.get($URL)' -r 'newClient.fetch($URL)' -U src/
   ```
3. **Verify:** Inspect `git diff`, run the formatter/linter, typecheck, and execute the test suite.

## 4. Multi-Rule Scans (`ast-grep scan`)

For complex relational rules (`inside`, `has`, `not`, `any`, `all`) or reusable migration checks, write an inline rule file and scan with `--rule`:

```powershell
ast-grep scan --rule .\tmp-rule.yml --json=compact src/ | jq 'length'
```

Example minimal rule YAML:
```yaml
id: no-console-log-in-prod
language: typescript
rule:
  pattern: console.log($$$ARGS)
  not:
    inside:
      kind: comment
```

Always remove temporary rule files before finishing unless the user asked to commit them.
