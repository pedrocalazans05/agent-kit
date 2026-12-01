---
name: trivy
description: >-
  Run security scans with the Aqua Security Trivy CLI (no Docker required) to
  audit dependencies and lockfiles for CVEs, detect hardcoded secrets, check
  IaC/config misconfigurations (Dockerfile, Kubernetes, Terraform, Helm,
  CloudFormation, Ansible), audit licenses, scan remote container images or
  tarballs, and generate/scan SBOMs. Use during security reviews, dependency
  upgrades, IaC changes, pre-PR checks, or supply-chain audits.
---

# Trivy Security Scanning (No-Docker Workflow)

Use the local `trivy` CLI to turn security assumptions into observed evidence. All workflows below run natively without a Docker daemon.

## 1. Preflight & Windows Runtime Hygiene

1. **Verify CLI availability:**
   ```powershell
   trivy --version
   ```
   On Windows, if `trivy` is not found in the inherited shell `PATH` (for example right after a WinGet install before restarting Antigravity), refresh `PATH` from the Windows Registry in the command:
   ```powershell
   $env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')
   trivy --version
   ```
2. **Keep output clean:** Always pass `--quiet` (`-q`) or `--no-progress` in non-interactive shells so progress bars and DB download logs do not pollute text or JSON output.
3. **Database cache:** The first vulnerability scan downloads `trivy-db` into `%LOCALAPPDATA%\trivy` (allow `--timeout 5m` on first run). On repeat scans within the same task, pass `--skip-db-update` for faster turnaround.
4. **Secret hygiene:** Never echo or paste raw secret values detected by Trivy into logs, commits, or the final report. Report only `file:line`, rule ID/category, severity, and rotation guidance.
5. **Cleanup:** If you write report files (`--output trivy-report.json`, `sbom.cdx.json`, etc.) for inspection, remove temporary files before finishing unless the user asked to keep them.

## 2. Core Scanning Commands

### Local Project / Repository Audit (`trivy fs`)
`trivy fs` defaults to `--scanners vuln,secret`. Explicitly include `misconfig` (and `license` when requested) for full coverage:

```powershell
# Standard high-signal security audit (CVEs + secrets + IaC/configs)
trivy fs --quiet --scanners vuln,secret,misconfig --severity HIGH,CRITICAL .

# Actionable dependency triage: only fixable CVEs + why transitive deps exist
trivy fs --quiet --scanners vuln --severity MEDIUM,HIGH,CRITICAL --ignore-unfixed --dependency-tree .

# Include dev dependencies (npm, yarn, gradle — excluded by default)
trivy fs --quiet --scanners vuln --include-dev-deps --severity HIGH,CRITICAL .

# Structured JSON output for exact parsing
trivy fs --quiet --scanners vuln,secret,misconfig --format json --output trivy-report.json .
```

### IaC & Configuration Audit (`trivy config`)
Scans Dockerfiles, Kubernetes manifests, Helm charts, Terraform, CloudFormation, Ansible, and Azure ARM without needing a vulnerability DB:

```powershell
trivy config --quiet --severity MEDIUM,HIGH,CRITICAL .

# Terraform repos with downloaded modules
trivy config --quiet --tf-exclude-downloaded-modules --severity MEDIUM,HIGH,CRITICAL .
```

### Fast Secret-Only Scan
Does not require downloading the vulnerability DB:

```powershell
trivy fs --quiet --scanners secret .
```

### Remote Git Repository (`trivy repo`)
```powershell
trivy repo --quiet --scanners vuln,secret,misconfig --severity HIGH,CRITICAL <repo-url>
# Optional ref targeting: --branch <name> | --tag <tag> | --commit <sha>
```

### Container Images Without Docker (`trivy image`)
Pass `--image-src remote` to query OCI registries directly without probing for a local Docker daemon, or `--input` for exported tarballs:

```powershell
# Public or authenticated remote registry image
trivy image --quiet --image-src remote --severity HIGH,CRITICAL <registry/image:tag>

# Local exported tarball (.tar)
trivy image --quiet --input path/to/image.tar --severity HIGH,CRITICAL
```

### SBOM Generation & Scanning (`trivy sbom`)
```powershell
# Generate CycloneDX SBOM
trivy fs --quiet --format cyclonedx --output sbom.cdx.json .

# Scan an existing CycloneDX or SPDX SBOM
trivy sbom --quiet --severity HIGH,CRITICAL sbom.cdx.json
```

### License Compliance Audit
```powershell
trivy fs --quiet --scanners license --severity HIGH,CRITICAL .
```

## 3. Noise Control & Policy Files

- **Skip irrelevant paths:** Use `--skip-dirs` / `--skip-files` for generated or vendored trees when needed (e.g., `--skip-dirs dist,build,.venv`).
- **Existing project config:** Trivy automatically reads `trivy.yaml` and `.trivyignore` / `.trivyignore.yaml` in the repo root. Respect them; never add suppressions to `.trivyignore` without explicit user approval and documented justification.
- **Exit codes:** Default `--exit-code` is `0` (ideal for agent inspection). Pass `--exit-code 1` only when intentionally verifying or configuring a CI gate.
- **Detection precision:** Default is `--detection-priority precise`. Use `--detection-priority comprehensive` only when asked for maximum recall (accepting more false positives).

## 4. Triage, Remediation & Verification Loop

1. **Prioritize by real risk:** Separate `CRITICAL`/`HIGH` from lower severities, **fixable** (`FixedVersion` present) from **unfixed**, and **direct** from **indirect** dependencies (`--pkg-relationships direct` or `--dependency-tree`).
2. **Assess reachability:** A Trivy CVE match proves a vulnerable package version is present in the manifest/lockfile (*observed*), not necessarily that the vulnerable code path is reachable at runtime (*inferred* — state the distinction clearly).
3. **Verify fixes end-to-end:**
   - Before bumping a dependency, check breaking changes (via Context7 or release notes).
   - Update the manifest/lockfile with the project's native package manager.
   - Run the project's build/typecheck/test suite.
   - Re-run the same `trivy` command (`--skip-db-update`) to prove the finding is resolved.
4. **Report concisely:** Include the exact `trivy` command(s) executed, scanners/severity filters used, findings ordered `CRITICAL > HIGH > MEDIUM > LOW` with package/version/fixed-version or `file:line` + rule ID, and any unfixed or unverified gaps.
