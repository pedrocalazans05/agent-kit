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

2. **Rigid Tool Boundaries (Zero Overlap):**
   - **`codebase-memory-mcp` vs `lsp-ctl`:** Use **`codebase-memory-mcp`** for architecture & multi-hop impact on indexed repos (Main Agent: `get_architecture`, `search_graph`; `dev`/`reviewer`: `trace_path`, `search_graph`, `get_code_snippet`, `detect_changes`, `get_architecture`; `design`: none). Use **`lsp-ctl.cmd`** (`outline`, `hover`, `def`/`refs`) **only** for inferred types (`hover`), unindexed/dirty code, or strict type disambiguation (`def`/`refs`).
   - **`ast-grep` vs `opengrep`:** Use **`opengrep`** strictly for security SAST (`D:\Development\opengrep-rules` + dataflow/taint). Use **`ast-grep`** (`ast-grep run -l <lang> -p '...'`, never deprecated `sg`) strictly for syntactic search & codemods (`--rewrite` / `-U`).
   - **`ast-grep` vs `rg`:** Use **`rg`** for literal text, strings, configs, logs, and unique names. Use **`ast-grep`** only for multi-line calls, comment/string collision avoidance, or structural refactoring.
   - **`collect_review_context.mjs` vs standalone `trivy`/`opengrep`/`ctags` in `reviewer`:** Never re-run `opengrep`, `trivy`, or `ctags` manually in `reviewer` on files already covered by `full_report_path`—only re-run after scope changes or for specialized scans (e.g., SBOM/container image).

3. **On-Demand Semantic LSP CLI (Restricted to `outline`, `hover`, `def`/`refs` — NEVER in Hooks):**
   - Use `C:\Users\Pedro\agent-kit\core\scripts\lsp-ctl.cmd` **only** for `outline`, `hover`, and `def`/`refs` (plus daemon lifecycle `status`/`stop`). It manages an auto-expiring (20m idle TTL) background daemon per `(workspace, lang)` for any installed LSP server (`rust-analyzer`, `typescript-language-server`, `basedpyright`/`pyright`, `gopls`, `clangd`, `csharp-ls`).
   - **No `diag`:** Delegate all diagnostics/errors/warnings to native compilers and typecheckers (`tsc --noEmit`, `cargo check`, `pyright`, `ruff`, `go vet`, `dotnet build`).
   - **Hard Ban (Avoid Bottlenecks):** **NEVER** spawn or invoke LSP servers/daemons inside ephemeral hooks (`SessionStart`, `Stop`) or pre-model review collectors (`collect_review_context.mjs`). Ephemeral hooks and collectors must remain strictly stateless and fast (`ctags`, `ast-grep`, `git diff -W` only).

4. **Function-Context Diffs & Stack-Optimal Verification:**
   - For non-trivial merge conflicts, rebases, or AST-heavy refactors, inspect function-context diffs (`git diff -W`).
   - Prefer the fastest native check/test command for the detected stack:
     - **Rust:** `cargo check` → `cargo nextest run` (+ `cargo test --doc` when docs/doctests changed; `sccache` caches builds automatically).
     - **TypeScript/JS:** project `typecheck` / `tsc --noEmit` + targeted test runner (`vitest`, `jest`, `node --test`).
     - **Python:** `uvx ruff check` / `uvx pyright` + `uv run pytest` (prefer `uv`/`uvx` over the Windows Store `python` stub).
     - **Go:** `go vet ./...` + targeted `go test`.
     - **.NET / C#:** `dotnet build --no-restore` + `dotnet test --no-build`.

5. **Parallel Tool Batching:**
   - Issue independent `read_file`, `rg`/`ast-grep`, and non-overlapping `edit_file` calls in parallel within the same turn instead of 1-tool-per-turn loops. Accumulate related edits before running compilation/tests.
