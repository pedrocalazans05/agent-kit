---
trigger: always_on
---

# Review Gate & Delegation

Implement directly in the main session by default; delegate to `dev` only for bounded, self-contained, or parallelizable tasks.

## Signal-Based Review Gate

- **Trivial changes** (single-file local fix, config, or docs with no contract or security surface): verify directly with native checks and skip the collector.
- **Non-trivial changes:** run `node C:\Users\Pedro\agent-kit\core\skills\pr-review\scripts\collect_review_context.mjs --repo . --mode working` (or `--range`/`--pr`) and inspect `risk_summary`.
- Self-verify and skip `reviewer` when `risk_summary` flags no `large_diff`, `many_files`, `cross_module`, or security/manifest/IaC/SQL/concurrency `risk_signals` and native checks pass.
- Invoke `reviewer` (from clean main context, never nested inside `dev`) whenever `risk_summary` flags `large_diff`, `many_files`, `cross_module`, or any `risk_signals`, on public schema/API changes, or on explicit user request.

## Handoff & Loop

- Pass a neutral **Handoff Packet** (`repo`, `scope`/SHA range, `--spec` or `--issue`, touched symbols, acceptance criteria, observed checks).
- On `REQUEST CHANGES` or `BLOCK`, fix confirmed defects, re-verify, and reuse the same `reviewer` session (max 2 cycles; escalate unresolved blockers). Never spawn a second `reviewer` once approved.
