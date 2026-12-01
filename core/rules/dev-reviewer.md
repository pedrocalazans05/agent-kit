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
   - **Tier 3 — High Risk (`reviewer` mandatory):**
     - Required for any change with `> 3` files, `> 150` lines in core logic, **any** critical `risk_signal`, public contract/schema change, or explicit user request for audit.
     - **Single-Owner Review Gate:** `dev` must invoke `reviewer` (`TypeName: "reviewer"`) over the **complete task diff/scope**. If `reviewer` returns `REQUEST CHANGES` or `BLOCK`, `dev` fixes confirmed defects and **reuses the same `reviewer` via `send_message`** (never spawning a second fresh `reviewer`) until reaching `APPROVE` or `APPROVE WITH MINOR NOTES`, then includes the **Reviewer Audit Block** (`Reviewer Conversation ID`, `Audited Scope / Final SHA`, `Verdict`, `Checks`) in its Final Report.

3. **Main-Agent Enforcement & Never Double-Review:**
   - For **Tier 1 / Tier 2**, do NOT spawn `reviewer` unless critical `risk_signals` were missed, checks failed, code changed after self-verification without re-check, or the user explicitly asks for an audit.
   - For **Tier 3**, verify that `dev`'s **Reviewer Audit Block** covers the **exact final SHA / working tree** with **no subsequent edits** and **complete task scope**, and has verdict `APPROVE` or `APPROVE WITH MINOR NOTES`. When satisfied, **do NOT spawn a redundant second `reviewer`**.
   - Invoke `reviewer` from the main agent ONLY when a Tier 3 change skipped `reviewer` (or lacked the Reviewer Audit Block), code was modified *after* `dev`'s last review pass, `dev`'s review covered only a partial subset of the final diff, or code changes were made outside `dev` (or the user explicitly asks for an independent re-audit).

4. **Anti-Rubber-Stamp & Scope Hygiene (Tier 3):**
   - **Neutral handoff:** Pass only factual scope (repo, SHA/branch, Bead ID, acceptance criteria) to `reviewer`—avoid persuasive summaries that anchor the reviewer toward `LGTM`.
   - **Scoped batches:** Avoid bundling `> 3–4` unrelated PRs or huge conflict merges (`> 15` files) into a single `reviewer` call without an explicit conflict-resolution audit.
   - **Evidence-backed `APPROVE`:** A valid `Reviewer Audit Block` should reflect independent compiler/warning verification (when toolchain is fast/available) and concrete invariants/edge cases checked—not a blind echo of `dev`'s test summary.
