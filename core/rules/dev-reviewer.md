---
trigger: always_on
---

# Tiered Review Gate (`dev` and `reviewer` Subagents)

Scale verification and `reviewer` invocation to actual risk across three explicit tiers:

1. **Delegate implementation to `dev`:** Invoke the `dev` subagent (`TypeName: "dev"`) to design, implement, and verify non-trivial code changes rather than editing complex code directly in the main agent.

2. **Three-Tier Risk-Based Review Gate:**
   - **Tier 1 — Trivial (`<= 20` changed lines, single local fix/config/docs, no new contracts or security surface):**
     - Direct fix or `dev` verification (targeted check/test); **no `reviewer` subagent needed**.
   - **Tier 2 — Low Risk (`<= 3` modified files, all relevant tests/typechecks pass, and zero critical `risk_signals` from `collect_review_context.mjs` — i.e., no auth/security, secrets, SQL/migrations, lockfiles/manifests, IaC/Docker, concurrency/crypto, or public API breaking changes):**
     - `dev` self-verifies using `collect_review_context.mjs --mode working` plus native typechecks/linters/tests and reports **`Review Tier: Low Risk (self-verified)`** with observed evidence; **no `reviewer` subagent needed**.
   - **Tier 3 — High Risk (`reviewer` mandatory, orchestrated by Main Agent):**
     - Required for any change with `> 3` files, `> 150` lines in core logic, **any** critical `risk_signal`, public contract/schema change, or explicit user request for audit.
     - **No nested `reviewer` inside `dev`:** `dev` must **NEVER** invoke `reviewer` directly inside `dev`'s accumulated context. Instead, `dev` runs tests/checks and returns a compact factual **Handoff Packet** (repo path, scope/SHA range, Bead ID if tracked via `bd`, touched symbols, and observed checks) to the **Main Agent**.
     - **Main-Agent Single-Owner Review Gate:** The **Main Agent** (clean context) invokes `reviewer` (`TypeName: "reviewer"`) over the **complete final task scope** (`working`, `branch`, or `range <base>..<head>`) with the neutral Handoff Packet. If `reviewer` returns `REQUEST CHANGES` or `BLOCK`, the **Main Agent** wakes `dev` via `send_message` to fix confirmed defects, and once `dev` returns an updated Handoff Packet, **reuses the exact same `reviewer` via `send_message`** (never spawning a second fresh `reviewer`) until reaching `APPROVE` or `APPROVE WITH MINOR NOTES` (cap at 2 review cycles; escalate unresolved blockers to the user).

3. **Main-Agent Enforcement & Never Double-Review:**
   - For **Tier 1 / Tier 2**, do NOT spawn `reviewer` unless critical `risk_signals` were missed, checks failed, code changed after self-verification without re-check, or the user explicitly asks for an audit.
   - For **Tier 3**, the Main Agent invokes `reviewer` once over the **complete final scope** (reusing that same `reviewer` via `send_message` if fixes are needed) and never spawns a redundant second `reviewer` once `APPROVE` or `APPROVE WITH MINOR NOTES` is reached.

4. **Anti-Rubber-Stamp & Scope Hygiene (Tier 3):**
   - **Neutral handoff:** Pass only factual scope (repo, SHA/branch, Bead ID, acceptance criteria) to `reviewer`—avoid persuasive summaries that anchor the reviewer toward `LGTM`.
   - **Scoped batches:** Avoid bundling `> 3–4` unrelated PRs or huge conflict merges (`> 15` files) into a single `reviewer` call without an explicit conflict-resolution audit.
   - **Evidence-backed `APPROVE`:** A valid `Reviewer Audit Block` should reflect independent compiler/warning verification (when toolchain is fast/available) and concrete invariants/edge cases checked—not a blind echo of `dev`'s test summary.
