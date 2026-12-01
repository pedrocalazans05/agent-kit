---
name: opengrep
description: >-
  Run local SAST (Static Application Security Testing) and code-pattern audits
  on first-party source code using Opengrep CLI and local opengrep-rules (no
  login or cloud upload required). Complements Trivy (SCA/secrets/IaC) by
  detecting SQLi, XSS, SSRF, command injection, IDOR, path traversal, insecure
  deserialization, and bug patterns directly in source code. Use during security
  reviews, pre-PR audits, or when verifying custom static analysis rules.
---

# Opengrep SAST & Code-Pattern Analysis

Use the local `opengrep` CLI (`2.0.0` at `D:\Development\opengrep`) with the offline ruleset (`D:\Development\opengrep-rules`) to verify first-party code security and correctness with observed findings instead of guesswork.

> **Scope split with Trivy:** Use **Trivy** for dependency CVEs (SCA), hardcoded secrets, IaC/Dockerfile misconfigs, container images, and SBOMs. Use **Opengrep** for **SAST** inside first-party source code (dataflow, injection, auth/access-control flaws, unsafe APIs, language-specific bug patterns).

## 1. Preflight & Windows Runtime Hygiene

1. **Verify CLI availability:**
   ```powershell
   opengrep --version
   ```
   If `opengrep` is missing from the inherited shell `PATH`, refresh `PATH` from the Registry or prepend `D:\Development\opengrep` (keep `opengrep.exe` together with its bundled DLLs in that directory):
   ```powershell
   $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
   # Fallback if still missing:
   $env:Path = "D:\Development\opengrep;$env:Path"
   opengrep --version
   ```
2. **Local ruleset path:** `D:\Development\opengrep-rules` contains language folders (`python`, `typescript`, `javascript`, `csharp`, `go`, `java`, `rust`, `bash`, `c`, `php`, `ruby`, `kotlin`, `swift`, `dockerfile`, `terraform`, `generic`, `problem-based-packs`, etc.).
3. **Keep output clean:** Always pass `--quiet` in non-interactive shells, and use `--json` piped to `jq` (or `--json-output`) for exact, compact inspection.
4. **Cleanup:** Remove any temporary JSON/SARIF reports or ad-hoc rule YAML files before finishing unless the user asked to keep them.

## 2. Core Scanning Workflows

### Targeted Language Security Scan (Fast, High-Signal, Offline)
Point `--config` at the relevant language security subtree in `D:\Development\opengrep-rules` instead of scanning all 4,000+ rules across unrelated languages:

```powershell
# Python security audit (structured summary via jq)
opengrep scan --quiet --json --config "D:\Development\opengrep-rules\python\lang\security" . | jq '{count: (.results | length), findings: [.results[] | {severity: .extra.severity, rule: .check_id, path: .path, line: .start.line, msg: .extra.message}]}'

# TypeScript / JavaScript security audit
opengrep scan --quiet --json --config "D:\Development\opengrep-rules\typescript" --config "D:\Development\opengrep-rules\javascript\lang\security" . | jq '.results | map({severity: .extra.severity, rule: .check_id, path, line: .start.line})'

# C# / .NET security audit
opengrep scan --quiet --json --config "D:\Development\opengrep-rules\csharp\lang\security" .

# Combine multiple specific packs or a project-local rule file
opengrep scan --quiet --json --config "D:\Development\opengrep-rules\generic\security" --config .\my-rules.yaml .
```

### Noise Control & Filtering
```powershell
# Exclude build/vendor/test noise
opengrep scan --quiet --json --exclude="dist" --exclude="build" --exclude="node_modules" --exclude="*.test.*" --config "D:\Development\opengrep-rules\typescript" .

# Only fail with non-zero exit code when intentionally enforcing a CI gate
opengrep scan --quiet --error --config .\rules.yaml .

# Save SARIF report for tooling/CI integration
opengrep scan --quiet --sarif --config "D:\Development\opengrep-rules\python\lang\security" --output opengrep.sarif .
```

### Authoring & Testing Custom Project Rules
When enforcing a repo-specific invariant (e.g., banning an unsafe wrapper or unauthenticated handler):
```powershell
# Validate a custom rule against inline ruleid:/ok: test annotations
opengrep test .\custom-rules\
```

## 3. Triage, Remediation & Verification Loop

1. **Confirm real exploitability:** Inspect the flagged `file:line` and surrounding dataflow with `read_file`. Separate **confirmed vulnerabilities** (untrusted input reaches a dangerous sink without sanitization/validation) from **defense-in-depth hardening** and **false positives**.
2. **Never silence blindly:** Do not add `// nosemgrep` / `# nosemgrep` suppressions unless the finding is genuinely a false positive and the suppression includes a concise justification (or user approval).
3. **Verify fixes end-to-end:**
   - Apply the fix (prefer fixing the bug class — parameterized queries, safe APIs, strict typing/validation — over regex blacklists).
   - Run the project's tests/typecheck/lint.
   - Re-run the exact same `opengrep scan` command to prove the finding is gone.
4. **Report concisely:** State exact command(s) and rule directories used, findings ordered by severity (`ERROR > WARNING > INFO`) with `file:line`, rule ID, real impact, and what was fixed vs. left as false positive/unverified.
