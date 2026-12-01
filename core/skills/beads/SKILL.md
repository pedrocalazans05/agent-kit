---
name: beads
description: >-
  Manage local, offline, Git-safe persistent issues and dependency graphs using
  Beads (bd v1.3.4) in stealth mode (.git/info/exclude) so multi-step tasks,
  acceptance criteria, and non-blocking review follow-ups survive context
  compaction and separate sessions without polluting git status or upstream PRs.
---

# Local Persistent Issue Tracking with Beads (`bd`)

Use **`bd`** (`Beads 1.3.4`, embedded Dolt engine) to maintain persistent task state, acceptance criteria, and dependency graphs across any repository—personal repos, third-party forks, or offline local folders—without touching GitHub or polluting `git status`.

## 1. Stealth Initialization (Always Non-Invasive)

> **CRITICAL CLI detail (`bd 1.3.4`):** `bd -C <dir> init` fails when `.beads/` does not exist yet. Always run `bd init` with **`cwd` inside the repository root** (`Push-Location` / `Set-Location`).

```powershell
# Idempotent, stealth init: adds .beads/ to .git/info/exclude only;
# NEVER modifies .gitignore, AGENTS.md, or git hooks.
Push-Location "path/to/repo"
bd init --stealth --skip-agents --skip-hooks --non-interactive --init-if-missing -q
Pop-Location
```

Verify `git status --short` stays clean (`.beads/` is excluded locally via `.git/info/exclude`).

## 2. Core `dev` Workflow Commands

```powershell
# 1) Check ready (unblocked) tasks — compact JSON
bd --readonly --no-color ready --brief --json --limit 10

# 2) Inspect the currently active (in_progress) issue
bd --readonly --no-color show --current --json

# 3) Create a tracked issue with clear acceptance criteria (outputs ID only with --silent)
$id = (bd create "Fix PSO bytecode guard" -t bug -p 1 `
  --description "Prevent untranslated console DXIL from reaching host D3D12." `
  --acceptance "1. Guard handles graphics & compute PSOs; 2. Unit tests cover NOBC/XDAT." `
  --silent).Trim()

# 4) Claim the issue (sets status=in_progress so SessionStart & collect_review_context auto-link it)
bd update $id --claim

# 5) Record an out-of-scope follow-up discovered during dev or reviewer audit
bd create "Tighten lock-release retry in lsp-ctl" -t task -p 3 `
  --deps "discovered-from:$id" --silent

# 6) Add progress/audit notes or close once verified & approved
bd comment $id "Fixed and verified; reviewer approved (verdict: APPROVE)."
bd close $id --reason "Implemented, tested, and approved by reviewer."
```

## 3. Read-Only `reviewer` Usage

`reviewer` MUST always pass `--readonly --no-color`:
```powershell
# Inspect linked issue (use --id=<id> to prevent flag injection)
bd --readonly --no-color show --id=$id --json
```
`collect_review_context.mjs` automatically detects `.beads/` (zero subprocess cost when absent), queries the active issue (or `--issue <id>`), and includes `beads.linked_issue` (`title`, `description`, `acceptance_criteria`) in the review context.

## 4. Optional GitHub Promotion (Only When Explicitly Requested)

Never run `gh issue create` on third-party/upstream repositories unless the user explicitly asks. When the user asks to promote a local bead to GitHub:
```powershell
bd --readonly --no-color show --id=$id --json
# Then create the GitHub issue in the user-approved target repo:
# gh issue create -R owner/repo --title "..." --body "..."
```
