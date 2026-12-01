---
trigger: always_on
---

# Local Persistent Issue Tracking (`Beads` / `bd`)

Use **`Beads` (`bd`)** as the local, offline, Git-safe task memory for `dev` and `reviewer` across any repository (personal repos, forks, or local projects):

1. **When to use (Proportionality):**
   - **Use** for multi-step features, non-trivial bug fixes, refactors, multi-session work, and tracking non-blocking follow-ups (`discovered-from`) surfaced during `reviewer` audits.
   - **Skip** ceremony for trivial 1-step edits or pure Q&A.

2. **Stealth-by-Default Hygiene (Never Pollute Repos or Upstream PRs):**
   - When initializing Beads in a repo that does not have `.beads/` yet, **always** run inside the repo root (`cwd`, never `bd -C ... init`) with:
     ```powershell
     bd init --stealth --skip-agents --skip-hooks --non-interactive --init-if-missing -q
     ```
   - This writes `.beads/` exclusively to `.git/info/exclude` without touching `.gitignore`, `AGENTS.md`, git hooks, or upstream commits.

3. **`dev` ↔ `reviewer` Contract:**
   - **`dev`:** Claim an existing ready bead (`bd update <id> --claim`) or create one with concrete `--acceptance` criteria before implementing non-trivial changes. Pass the active Bead ID in the **Handoff Packet** to `reviewer`. Record out-of-scope / minor non-blocking follow-ups flagged by `reviewer` as linked beads (`--deps "discovered-from:<id>"`), and close the bead (`bd close <id> --reason "..."`) once verified and approved.
   - **`reviewer` (strictly read-only):** Always use `bd --readonly --no-color` (or inspect `beads.linked_issue` auto-collected by `collect_review_context.mjs` / `--issue <id>`). Audit the diff not only for code defects, but also against every requirement in `linked_issue.acceptance_criteria`.

4. **External GitHub Anti-Spam Guardrail:**
   - **Never** run `gh issue create` against third-party/upstream GitHub repositories unless the user explicitly asks to publish an issue there. Use `gh issue view` read-only for upstream research, and keep local work tracking in `bd`.
