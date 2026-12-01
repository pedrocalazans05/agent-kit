---
name: opengrep
description: >-
  Run offline SAST and dataflow security audits on first-party source code
  using Opengrep CLI and local rules at D:\Development\opengrep-rules.
---

# Opengrep SAST

Use `opengrep` (`D:\Development\opengrep`) with the offline ruleset (`D:\Development\opengrep-rules`) for first-party SAST (injection, authz, SSRF, path traversal, unsafe APIs). Use `trivy` for CVEs, secrets, and IaC.

## Windows Runtime & Pitfalls

- If `opengrep` is missing from shell `PATH`, prepend `D:\Development\opengrep` (keep `opengrep.exe` alongside its bundled DLLs).
- Pass `--quiet` and `--json` piped to `jq` in non-interactive shells; remove temporary JSON/SARIF or rule files before finishing.
- Point `--config` at language subtrees rather than scanning all rulesets at once.

## Common Commands

```powershell
# Language security scan with compact jq output
opengrep scan --quiet --json --config "D:\Development\opengrep-rules\python\lang\security" . | jq '[.results[] | {severity: .extra.severity, rule: .check_id, path, line: .start.line, msg: .extra.message}]'

# TypeScript / JavaScript with noise exclusions
opengrep scan --quiet --json --exclude="dist" --exclude="node_modules" --exclude="*.test.*" --config "D:\Development\opengrep-rules\typescript" --config "D:\Development\opengrep-rules\javascript\lang\security" .

# Test custom local rules
opengrep test .\custom-rules\
```

Inspect flagged `file:line` dataflow before reporting or suppressing; verify fixes by re-running the same scan.
