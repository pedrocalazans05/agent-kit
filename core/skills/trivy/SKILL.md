---
name: trivy
description: >-
  Run local Trivy CLI scans (no Docker) for CVEs, secrets, IaC misconfigs,
  licenses, container images, and SBOMs.
---

# Trivy Security Scanning

1. **Windows runtime:** Refresh `PATH` from the Registry if `trivy` is missing after install. Always pass `--quiet` (`-q`) or `--no-progress` in non-interactive shells.
2. **DB cache & cleanup:** Vulnerability scans cache `trivy-db` in `%LOCALAPPDATA%\trivy` (allow `--timeout 5m` on first run; pass `--skip-db-update` on repeat scans). Delete temporary JSON/SBOM reports before finishing.
3. **Secret hygiene:** Never echo raw secret values—report `file:line`, rule ID, severity, and rotation guidance only.

## Common Commands

```powershell
# Full local audit (CVEs + secrets + IaC/configs)
trivy fs --quiet --scanners vuln,secret,misconfig --severity HIGH,CRITICAL .

# Fast secret-only scan (no vuln DB download)
trivy fs --quiet --scanners secret .

# IaC & config audit (Dockerfiles, K8s, Terraform)
trivy config --quiet --severity MEDIUM,HIGH,CRITICAL .

# Remote OCI image without Docker daemon
trivy image --quiet --image-src remote --severity HIGH,CRITICAL <registry/image:tag>

# CycloneDX SBOM generation & scan
trivy fs --quiet --format cyclonedx --output sbom.cdx.json .
trivy sbom --quiet --severity HIGH,CRITICAL sbom.cdx.json
```

## Triage

Separate fixable (`FixedVersion`) from unfixed CVEs and direct from indirect deps (`--dependency-tree`). A CVE match proves the version is present, not runtime reachability—verify fixes with tests and re-run `trivy --skip-db-update`.
