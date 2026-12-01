---
trigger: always_on
---

# Mandatory `dev` and `reviewer` Subagent Usage for Code Tasks

When working on non-trivial code changes (implementing features, fixing bugs, refactoring, or modifying runtime/library code):

1. **Delegate implementation to `dev`:** Invoke the `dev` subagent (`TypeName: "dev"`) to design, implement, and test code changes rather than editing complex code directly in the main agent, unless the edit is a trivial 1-2 line config/typo fix.
2. **Single-Owner Review Gate (Always Review, Never Double-Review):**
   - `dev` **must always** invoke `reviewer` (`TypeName: "reviewer"`) over the **complete task diff/scope** before finishing. If `reviewer` returns `REQUEST CHANGES` or `BLOCK`, `dev` fixes confirmed defects and **reuses the same `reviewer` via `send_message`** (never spawning a second fresh `reviewer`) until reaching `APPROVE` or `APPROVE WITH MINOR NOTES`, then includes a mandatory **Reviewer Audit Block** (`Reviewer Conversation ID`, `Audited Scope / Final SHA`, `Verdict`, `Checks`) in its Final Report.
   - **In the main agent:** Verify that `dev`'s **Reviewer Audit Block** covers the **exact final SHA / working tree** with **no subsequent edits** and **complete task scope**, and has verdict `APPROVE` or `APPROVE WITH MINOR NOTES`. When satisfied, **do NOT spawn a redundant second `reviewer`**.
   - **Invoke `reviewer` from the main agent ONLY when:**
     - `dev` did not run `reviewer` (or failed to include the Reviewer Audit Block);
     - Code was modified *after* `dev`'s last review pass;
     - `dev`'s review covered only a partial subset of the final diff; or
     - Code changes were made outside `dev` (or the user explicitly asks for an independent re-audit).
3. **Anti-Rubber-Stamp & Scope Hygiene:**
   - **Neutral handoff:** Pass only factual scope (repo, SHA/branch, Bead ID, acceptance criteria) to `reviewer`—avoid persuasive summaries that anchor the reviewer toward `LGTM`.
   - **Scoped batches:** Avoid bundling `> 3–4` unrelated PRs or huge conflict merges (`> 15` files) into a single `reviewer` call without an explicit conflict-resolution audit.
   - **Evidence-backed `APPROVE`:** A valid `Reviewer Audit Block` should reflect independent compiler/warning verification (when toolchain is fast/available) and concrete invariants/edge cases checked—not a blind echo of `dev`'s test summary.
