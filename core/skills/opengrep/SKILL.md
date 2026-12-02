---
name: opengrep
description: >-
  Run offline SAST and dataflow security audits on first-party source code
  using Opengrep CLI on PATH and local rules at OPENGREP_RULES_DIR.
---

# Opengrep SAST

Use `opengrep` (on `PATH`) with the offline ruleset at `OPENGREP_RULES_DIR` for first-party SAST (injection, authz, SSRF, path traversal, unsafe APIs). Use `trivy` for CVEs, secrets, and IaC.

## Windows Runtime & Pitfalls

- Ensure `opengrep` is on `PATH` (keep `opengrep.exe` alongside its bundled DLLs on Windows) and `OPENGREP_RULES_DIR` is set (configured by `agent-kit install` or `.env`).
- Pass `--quiet` and `--json` piped to `jq` in non-interactive shells; remove temporary JSON/SARIF or rule files before finishing.
- Point `--config` at language subtrees rather than scanning all rulesets at once.

## Common Commands

```powershell
# Language security scan with compact jq output
opengrep scan --quiet --json --config "$env:OPENGREP_RULES_DIR\python\lang\security" . | jq '[.results[] | {severity: .extra.severity, rule: .check_id, path, line: .start.line, msg: .extra.message}]'

# TypeScript / JavaScript with noise exclusions
opengrep scan --quiet --json --exclude="dist" --exclude="node_modules" --exclude="*.test.*" --config "$env:OPENGREP_RULES_DIR\typescript" --config "$env:OPENGREP_RULES_DIR\javascript\lang\security" .

# Test custom local rules
opengrep test .\custom-rules\
```

Inspect flagged `file:line` dataflow before reporting or suppressing; verify fixes by re-running the same scan.
