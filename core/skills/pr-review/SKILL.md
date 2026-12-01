---
name: pr-review
description: >-
  Run a deterministic, CodeRabbit-grade code and pull-request review pipeline
  locally using collect_review_context.mjs (Git/gh diff extraction, risk
  classification, language-targeted Opengrep SAST, Trivy secret/SCA/IaC scans,
  and git history) followed by cross-file caller verification (ast-grep/rg),
  Context7 API validation, and a strict false-positive filter. Use for reviewing
  working-tree changes, staged diffs, branch diffs, or GitHub PRs.
---

# Deterministic Code & PR Review Workflow (`pr-review`)

This skill drives the **Stage 1 deterministic pre-model pipeline** so the reviewer operates on verified scanner facts, risk signals, and cross-file context instead of reviewing a raw diff blindly.

## 1. Run the Deterministic Context Collector First

Always start a review by running the bundled zero-dependency Node.js collector script against the target repository:

```powershell
$collector = "C:\Users\Pedro\agent-kit\core\skills\pr-review\scripts\collect_review_context.mjs"

# 1) Uncommitted local changes (staged + unstaged + untracked) — default
node $collector --repo . --mode working

# 2) Pre-commit review (staged changes only)
node $collector --repo . --mode staged

# 3) Branch review against main/master (auto-detects base if --base is omitted)
node $collector --repo . --mode branch --base main

# 4) Commit range review (auto-infers --mode range)
node $collector --repo . --range HEAD~2..HEAD

# 5) Explicitly link a Beads issue (otherwise auto-detects active in_progress issue if .beads/ exists)
node $collector --repo . --mode working --issue demo-7jc

# 6) GitHub Pull Request review (uses gh CLI)
node $collector --repo . --mode pr --pr 42
```

**Compact stdout + clean full JSON (`full_report_path`):**
- By default, `stdout` is strictly capped at `<= 14.5 KB` (so it is never truncated by the tool runner) and includes `full_report_path` pointing to a pure, valid JSON file in `%TEMP%` (or custom `--out <path>`).
- Never `JSON.parse` a tool-truncated `output.txt`. Inspect `full_report_path` cleanly with `jq` or `read_file` whenever you need full diff hunks or full `file_outlines`:
```powershell
jq '{scope, beads: .beads, opengrep: {in_diff: .opengrep.in_diff, pre_existing: .opengrep.pre_existing_summary}, trivy: .trivy, outlines: (.file_outlines | keys)}' "<full_report_path>"
```

What the script automatically handles (strictly stateless & fast — **never** spawns LSP daemons):
- Discovers `git`, `gh`, `bd`, `opengrep`, `trivy`, `rg`, `ast-grep`, `ctags`, `cargo-nextest`, and `sccache` on Windows (including nested WinGet package folders).
- When `.beads/` exists (zero subprocess cost when absent), safely validates `.beads/` and queries `bd --readonly --no-color` to include `beads.linked_issue` (`title`, `description`, `acceptance_criteria`, redacted for secrets).
- Uses **`git diff -W` (`--function-context`)** by default (opt-out: `--no-function-context`) so every hunk includes its enclosing function without extra `read_file` trips.
- Generates fast stateless **`ctags` symbol outlines** for changed files `> 400` lines (`< 50ms`/file).
- Classifies changed files by language and high-risk signals (`security_sensitive_path`, `dependency_manifest`, `iac_or_container`, `sql_or_migration`, `concurrency_keywords_in_diff`, `source_without_test_changes`).
- Runs **Opengrep SAST** on changed files and **partitions findings via `git diff -U0`** into `in_diff` (changed lines ±3, capped per rule) vs `pre_existing_summary` (aggregated counts by `rule_id`), eliminating pre-existing file noise.
- Runs **Trivy** `secret` scanning on changed files and diff lines (with **all raw secret values redacted** across `+`, `-`, and `-W` context lines), plus `vuln` scanning if lockfiles/manifests changed, and `config` scanning if Dockerfiles/IaC changed.
- Collects recent `git log -n 3 --oneline` history on changed files for Chesterton's fence context.

> **Rigid Boundary (`collect_review_context.mjs` vs standalone scanners):** Never re-run `opengrep`, `trivy`, or `ctags` manually in `reviewer` on files already covered by `full_report_path`—only re-run after scope changes or for specialized scans (e.g., SBOM/container image).

## 2. Expand Cross-File Context (Symbol-First & Batched)

After inspecting the collector summary and `full_report_path`:
1. **Diff-First reading & selective expansion (avoid keyhole loops):** Start from the collector's `-W` diff + `codebase-memory-mcp` (`get_code_snippet` / `trace_path`) or `C:\Users\Pedro\agent-kit\core\scripts\lsp-ctl.cmd snippet <file> <symbol>` (for unindexed repos or dirty files). Invoke `read_file` (in parallel 400–800 line batches guided by `file_outlines` / `lsp-ctl.cmd outline`, or full file if small) **only** when the hunk touches shared mutable state, external invariants, global middleware/config, or when proof requires full-module context.
2. **Trace callers & types (Rigid Tool Boundaries):**
   - `codebase-memory-mcp` vs `lsp-ctl`: use `codebase-memory-mcp` for architecture & multi-hop impact on indexed repos; use `lsp-ctl` (`outline`, `hover`, `def`/`refs`—never `diag`) only for inferred types (`hover`), unindexed/dirty code, or strict type disambiguation.
   - `ast-grep` vs `opengrep` vs `rg`: use `opengrep` strictly for security SAST (`D:\Development\opengrep-rules` + dataflow/taint); `rg` for literal text, strings, configs, logs, and unique names; `ast-grep` only for multi-line calls, comment/string collision avoidance, or structural refactoring.
   ```powershell
   $lsp = "C:\Users\Pedro\agent-kit\core\scripts\lsp-ctl.cmd"

   # Syntax-aware AST call-site lookup (multi-line calls / comment-safe; never deprecated sg)
   ast-grep run -l ts -p 'myChangedFn($$$ARGS)' .

   # Semantic cross-file references / definition / inferred type (on-demand LSP daemon)
   & $lsp refs path/to/file.rs:142 --symbol myChangedFn --limit 40
   & $lsp hover path/to/file.rs:142 --symbol myChangedFn

   # Fast literal/text lookup (strings, configs, logs, unique names)
   rg -n "myChangedSymbol" .
   ```
3. **Check historical intent when code looks unusual:**
   ```powershell
   git log -n 5 -p -- path/to/file
   git blame -L 40,70 -- path/to/file
   ```
4. **Verify changed third-party APIs:** Check the installed version in the manifest/lockfile, then call **Context7 MCP (`query-docs`)** to confirm signatures, defaults, and breaking changes.

## 3. Optional Dynamic Verification (Read-Only / Non-Destructive)

When the repository has fast local verification commands (discovered from `package.json`, `pyproject.toml`, `*.csproj`, `Makefile`, CI workflows):
- Prefer targeted checks first (typecheck, lint, or tests covering the touched modules).
- Never modify source files, lockfiles, or git state; if a command would mutate files (e.g., auto-fix formatters), run its check-only flag (`--check`, `--no-emit`, `dotnet build --no-restore`).

## 4. Optional GitHub PR Publication (Only When Explicitly Requested)

Never post comments or reviews to GitHub unless the user explicitly asks to publish the review. When explicitly asked:

```powershell
# Inspect PR metadata and existing review threads first to avoid duplicating comments
gh pr view 42 --json title,body,author,baseRefName,headRefName,files,reviews

# Submit a concise summary review (COMMENT by default unless user asked to APPROVE or REQUEST_CHANGES)
gh pr review 42 --comment --body-file review-summary.md
```

Remove any temporary `review-summary.md` file immediately after posting.
