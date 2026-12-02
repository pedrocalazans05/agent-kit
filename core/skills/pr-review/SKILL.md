---
name: pr-review
description: >-
  Run the deterministic pre-model review collector (collect_review_context.mjs)
  for working, staged, branch, range, or PR diffs with Opengrep, Trivy, ctags,
  and compiler checks.
---

# Deterministic Code & PR Review (`pr-review`)

Run `collect_review_context.mjs` first so reviews start from verified diff, scanner, risk, and spec facts.

## 1. Run the Collector

```powershell
$collector = Join-Path $env:AGENT_KIT_HOME "core\skills\pr-review\scripts\collect_review_context.mjs"

# Uncommitted changes (default) | staged | branch | range | PR
node $collector --repo . --mode working
node $collector --repo . --mode staged
node $collector --repo . --mode branch --base main
node $collector --repo . --range HEAD~2..HEAD
node $collector --repo . --mode pr --pr 42

# Attach versioned offline spec or optional GitHub issue context
node $collector --repo . --mode working --spec docs/specs/my-feature.md
node $collector --repo . --mode branch --issue 123
```

Stdout is capped at `<= 14.5 KB` and prints `full_report_path` in `%TEMP%` (or `--out <path>`). Inspect `full_report_path` with `jq` or targeted file reads rather than parsing truncated stdout:

```powershell
jq '{scope, spec: .spec_context, issue: .issue_context, risk: .risk_summary, compiler_checks, opengrep: {in_diff: .opengrep.in_diff, pre_existing: .opengrep.pre_existing_summary}, trivy: .trivy, outlines: (.file_outlines | keys)}' "<full_report_path>"
```

Do not re-run `opengrep`, `trivy`, or `ctags` manually on files already covered by `full_report_path` unless the scope changed.

## 2. Expand Context & Verify

- Inspect `-W` diffs, `file_outlines`, and `lsp-ctl snippet <file> <symbol>`; expand into enclosing files only when shared state or invariants require it.
- Trace external callers with `ast-grep run -l <lang> -p 'fn($$$ARGS)' .` or `rg -n "fn" .`; check `git log -n 5 -p -- <file>` and `git blame` for unfamiliar guards.
- Verify added/changed third-party APIs against installed types or Context7 MCP (`query-docs`), and run native typecheck/lint/test checks in read-only mode (`--check`, `--no-emit`, `dotnet build --no-restore`).
- Publish GitHub PR comments (`gh pr review`) only when explicitly requested, and delete temporary body files immediately.
