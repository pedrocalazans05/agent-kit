---
trigger: always_on
---

# Polyglot Code Navigation, Tooling & Batching Rules

Apply these trigger-based rules across any stack (Rust, TypeScript/JS, Python, Go, C/C++, C#, Java, etc.) to avoid repetitive file re-reads, noisy searches, and slow serial loops:

1. **Large-File Outline First (> 500 lines):**
   - Before reading chunks of any file > 500 lines, get its symbol map first using the fast stateless `ctags` outline (`< 50ms`, zero daemon):
     ```powershell
     & "C:\Users\Pedro\agent-kit\core\scripts\lsp-ctl.cmd" outline <path/to/file>
     ```
   - Avoid serial "keyhole" reads (`<= 150` lines per turn) when navigating large files. After inspecting the outline, batch **parallel `read_file` calls of 400–800 lines** covering the full enclosing functions/modules needed.

2. **Structural Search & Call-Site Tracing (`ast-grep` / `lsp-ctl` > blind `rg`):**
   - When tracing callers of a changed function/method/signature, auditing syntax patterns, or ignoring comments/strings, use **`ast-grep`** (`ast-grep run -l <lang> -p '...'`, never deprecated `sg`) or **`lsp-ctl.cmd refs`** instead of relying solely on textual `rg`.
   - Reserve `rg` for fast literal strings, error messages, config keys, and quick file discovery.

3. **On-Demand Semantic LSP CLI (Persistent Background Daemon — NEVER in Hooks):**
   - When deep semantic resolution is needed (disambiguating overloaded/generic names, cross-module `def`/`refs`, inferred types via `hover`, or file `diag`), use `C:\Users\Pedro\agent-kit\core\scripts\lsp-ctl.cmd` (`def`, `refs`, `hover`, `symbols`, `diag`, `status`, `stop`). It manages an auto-expiring (20m idle TTL) background daemon per `(workspace, lang)` for any installed LSP server (`rust-analyzer`, `typescript-language-server`, `basedpyright`/`pyright`, `gopls`, `clangd`, `csharp-ls`).
   - **Hard Ban (Avoid Bottlenecks):** **NEVER** spawn or invoke LSP servers/daemons inside ephemeral hooks (`SessionStart`, `Stop`) or pre-model review collectors (`collect_review_context.mjs`). Ephemeral hooks and collectors must remain strictly stateless and fast (`ctags`, `ast-grep`, `git diff -W` only).

4. **Structural Diffs & Stack-Optimal Verification:**
   - For non-trivial merge conflicts, rebases, or AST-heavy refactors, inspect syntax-aware diffs with **`difft`** (`GIT_EXTERNAL_DIFF=difft git diff ...` or `difft fileA fileB`) or function-context diffs (`git diff -W`).
   - Prefer the fastest native check/test command for the detected stack:
     - **Rust:** `cargo check` → `cargo nextest run` (+ `cargo test --doc` when docs/doctests changed; `sccache` caches builds automatically).
     - **TypeScript/JS:** project `typecheck` / `tsc --noEmit` + targeted test runner (`vitest`, `jest`, `node --test`).
     - **Python:** `uvx ruff check` / `uvx pyright` + `uv run pytest` (prefer `uv`/`uvx` over the Windows Store `python` stub).
     - **Go:** `go vet ./...` + targeted `go test`.
     - **.NET / C#:** `dotnet build --no-restore` + `dotnet test --no-build`.

5. **Parallel Tool Batching:**
   - Issue independent `read_file`, `rg`/`ast-grep`, and non-overlapping `edit_file` calls in parallel within the same turn instead of 1-tool-per-turn loops. Accumulate related edits before running compilation/tests.
