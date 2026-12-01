---
trigger: always_on
---

# Polyglot Code Navigation, Tooling & Batching Rules

Apply these trigger-based rules across any stack (Rust, TypeScript/JS, Python, Go, C/C++, C#, Java, etc.) to avoid repetitive file re-reads, noisy searches, and slow serial loops:

1. **Large-File Outline & Targeted Snippet First (> 500 lines):**
   - Before reading chunks of any file > 500 lines, get its symbol map first using the fast stateless `ctags` outline (`< 50ms`, zero daemon), or extract a single symbol body directly with `snippet` (fallback to `C:\Users\Pedro\agent-kit\bin\lsp-ctl.cmd` if PATH hasn't refreshed in an existing shell):
     ```powershell
     lsp-ctl outline <path/to/file>
     lsp-ctl snippet <path/to/file> <symbol> --context 2
     ```
   - Avoid serial "keyhole" reads (`<= 150` lines per turn) when navigating large files. After inspecting the outline, batch **parallel `read_file` calls of 400–800 lines** covering the full enclosing functions/modules needed.

2. **Rigid Tool Boundaries (Zero Overlap):**
   - **`codebase-memory-mcp` vs `lsp-ctl`:** Use **`codebase-memory-mcp`** for architecture & multi-hop impact on indexed repos (Main Agent: `get_architecture`, `search_graph`; `dev`/`reviewer`: `trace_path`, `search_graph`, `get_code_snippet`, `detect_changes`, `get_architecture`; `design`: none). Use **`lsp-ctl`** (`outline`, `snippet`, `hover`, `def`/`refs`; fallback `C:\Users\Pedro\agent-kit\bin\lsp-ctl.cmd`) **only** for stateless dirty/unindexed outlines/snippets (`outline`, `snippet`), inferred types (`hover`), or strict type disambiguation (`def`/`refs`).
   - **`ast-grep` vs `opengrep`:** Use **`opengrep`** strictly for security SAST (`D:\Development\opengrep-rules` + dataflow/taint). Use **`ast-grep`** (`ast-grep run -l <lang> -p '...'`, never deprecated `sg`) strictly for syntactic search & codemods (`--rewrite` / `-U`).
   - **`ast-grep` vs `rg` vs `fd`:** Use **`rg`** for literal text, strings, configs, logs, and unique names; **`fd`** for fast `.gitignore`-aware file discovery (`fd -e rs`, `fd -t f pattern`); **`ast-grep`** only for multi-line calls, comment/string collision avoidance, or structural refactoring.
   - **`jq` vs `yq`:** Use **`jq`** for JSON filtering/projection and **`yq`** for structured YAML/TOML/XML queries.
   - **`collect_review_context.mjs` vs standalone `trivy`/`opengrep`/`ctags` in `reviewer`:** Never re-run `opengrep`, `trivy`, or `ctags` manually in `reviewer` on files already covered by `full_report_path`—only re-run after scope changes or for specialized scans (e.g., SBOM/container image).

3. **On-Demand Semantic LSP CLI (Restricted to `outline`, `snippet`, `hover`, `def`/`refs` — NEVER in Hooks):**
   - Use `lsp-ctl` (fallback `C:\Users\Pedro\agent-kit\bin\lsp-ctl.cmd`) **only** for `outline`, `snippet`, `hover`, and `def`/`refs` (plus daemon lifecycle `status`/`stop`). It manages an auto-expiring (20m idle TTL) background daemon per `(workspace, lang)` for any installed LSP server (`rust-analyzer`, `typescript-language-server`, `basedpyright`/`pyright`, `gopls`, `clangd`, `csharp-ls`).
   - **No `diag`:** Delegate all diagnostics/errors/warnings to native compilers and typecheckers (`tsc --noEmit`, `cargo check`, `pyright`, `ruff`, `go vet`, `dotnet build`).
   - **Hard Ban (Avoid Bottlenecks):** **NEVER** spawn or invoke LSP servers/daemons inside ephemeral hooks (`SessionStart`, `Stop`) or pre-model review collectors (`collect_review_context.mjs`). Ephemeral hooks and collectors must remain strictly stateless and fast (`ctags`, `ast-grep`, `git diff -W` only).

4. **Function-Context Diffs, Compact Output & Stack-Optimal Verification:**
   - For non-trivial merge conflicts, rebases, or AST-heavy refactors, inspect function-context diffs (`git diff -W`).
   - Wrap verbose test/build commands with `compact-run -- <cmd> [args...]` (fallback `C:\Users\Pedro\agent-kit\bin\compact-run.cmd` if PATH hasn't refreshed in an existing shell) to strip ANSI, collapse passing chatter while keeping errors/warnings/summaries, and cap stdout (`<= 120` lines / `<= 8000` chars).
   - Prefer the fastest native check/test command for the detected stack:
     - **Rust:** `cargo check` → `cargo nextest run` (+ `cargo test --doc` when docs/doctests changed; `sccache` caches builds automatically).
     - **TypeScript/JS:** project `typecheck` / `tsc --noEmit` + targeted test runner (`vitest`, `jest`, `node --test`).
     - **Python:** `uvx ruff check` / `uvx pyright` + `uv run pytest` (prefer `uv`/`uvx` over the Windows Store `python` stub).
     - **Go:** `go vet ./...` + targeted `go test`.
     - **.NET / C#:** `dotnet build --no-restore` + `dotnet test --no-build`.

5. **Parallel Tool Batching:**
   - Issue independent `read_file`, `rg`/`ast-grep`, and non-overlapping `edit_file` calls in parallel within the same turn instead of 1-tool-per-turn loops. Accumulate related edits before running compilation/tests.
