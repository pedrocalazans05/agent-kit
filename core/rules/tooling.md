---
trigger: always_on
---

# Tooling, Navigation & Verification

## Work Efficiently

- **Batch per turn:** every turn re-sends the full conversation, so issue all independent searches, reads, and edits/writes in parallel; read whole files (within tool limits) or substantial ranges (plus top headers if editing) — never one call per turn, and never repeat unchanged searches or re-reads.
- **Batch in shell:** combine execution, validation, and status/diff checks into a single command (use `;` with `$LASTEXITCODE`/`$?` in Windows PowerShell 5.1; `&&`/`;` in POSIX shells), and fix all reported errors before re-running. Use `IsDaemon: true` for long-running servers/watchers instead of leaving orphaned background child pipes open. Never skip checks to save turns, and don't re-run passing tests or diffs without new edits.
- **Bulk edits & scale:** for mechanical/repetitive edits across `>= 3` files (renames, import updates, API migrations), use `ast-grep` or a single `node`/`python` batch script with uniqueness checks instead of queuing many `edit_file` calls (keep parallel `edit_file` for small or logic-heavy edits); for changes spanning `15-20+` files, split independent slices across `dev` subagents to avoid context bloat.

## Navigation & Search

- **Large files (`> 500` lines):** run `lsp-ctl outline <path>` (stateless `ctags`, `< 50ms`) or `lsp-ctl snippet <path> <symbol> --context 2` first, then read enclosing modules in parallel batches rather than small serial slices.
- **Routing:** `fd` for file discovery; `rg` for literals, configs, and logs; `ast-grep` (never `sg`) for multi-line syntax, string/comment-safe search, and codemods; `opengrep` for security SAST; `jq`/`yq` for JSON/YAML/TOML/XML (`duckdb` for SQL over large NDJSON/CSV/Parquet logs); `hurl` for repeatable HTTP/API checks; `rtk` for natively supported verbose commands (`git`, `cargo`, `pytest`, `go`, `vitest`, `jest`, `tsc`, `docker`, `psql`) — avoid generic `rtk test` on runners like `node --test` where it truncates failure `file:line` headers (use `--test-reporter=dot` instead).
- **Decisions:** record lasting architectural trade-offs as ADRs in `docs/decisions/*.md` and repo conventions in `AGENTS.md`.
- **GitHub guardrail:** treat `gh issue view` as read-only for upstream research; never run `gh issue create` on third-party repos unless requested.

## Verification Protocol

- Verify edits with executable oracles before finishing, widening from targeted tests to native typecheckers/compilers (`tsc --noEmit`, `cargo check`, `uvx pyright`, `go vet ./...`, `dotnet build --no-restore`), linters, and the full suite.
- Separate *observed* (directly read/ran), *inferred*, and *unverified* results. Never weaken existing tests; prove bug fixes with a test that fails before and passes after.
