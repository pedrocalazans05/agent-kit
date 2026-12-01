---
name: lsp-cli
description: >-
  Fast polyglot symbol outlines via Universal Ctags (<50ms, stateless) plus
  on-demand semantic LSP queries (def, refs, hover, symbols, diag) backed by an
  auto-expiring background daemon CLI (lsp-ctl.cmd) across Rust, TypeScript/JS,
  Python, Go, C/C++, and C#. Use on large files (>500 lines) to avoid keyhole
  reading loops and for semantic cross-file navigation.
---

# Polyglot Outline & Background-Daemon LSP CLI (`lsp-ctl`)

`lsp-ctl.cmd` (`C:\Users\Pedro\agent-kit\core\scripts\lsp-ctl.cmd`) combines two complementary layers:
1. **Stateless Fast Outline (`ctags`, `< 50ms`, zero daemon):** Maps every function, struct, class, trait, impl, and method with line ranges across 100+ languages.
2. **On-Demand Semantic LSP Daemon (background, 20m idle auto-shutdown):** Resolves exact definitions, cross-file references, inferred types, workspace symbols, and diagnostics using native language servers.

> **Hard Performance Guardrail (Avoid Bottlenecks):**
> **NEVER** run semantic LSP commands (`def`, `refs`, `hover`, `symbols`, `diag`, or `outline --lsp`) inside ephemeral hooks (`SessionStart`, `Stop`) or pre-model collectors (`collect_review_context.mjs`). Ephemeral scripts must stay strictly stateless (`ctags` / `ast-grep` / `git diff -W` only).

## 1. Command Reference

```powershell
$lsp = "C:\Users\Pedro\agent-kit\core\scripts\lsp-ctl.cmd"

# 1) Instant symbol outline (uses Universal Ctags, <50ms, NO daemon)
& $lsp outline path/to/large_file.rs --limit 120

# 2) Jump to definition (column optional; pass --symbol to pinpoint on the line)
& $lsp def path/to/file.rs:142 --symbol create_pso

# 3) Semantic references across the workspace (no comment/name-collision noise)
& $lsp refs path/to/file.rs:142 --symbol create_pso --limit 40

# 4) Inferred type signature & docs
& $lsp hover path/to/file.rs:142 --symbol create_pso

# 5) Workspace-wide symbol search
& $lsp symbols "create_pso" --workspace . --lang rust

# 6) File diagnostics (errors/warnings without running full test suite)
& $lsp diag path/to/file.rs

# 7) Manage background daemons (auto-stops after 20 min idle by default)
& $lsp status
& $lsp stop --workspace .
& $lsp stop --all
```

Add `--json` to any query command for machine-readable output.

## 2. Supported Polyglot Language Servers

`lsp-ctl` auto-detects installed binaries (PATH, WinGet, Cargo, local `node_modules/.bin`):
- **Rust (`.rs`):** `rust-analyzer` *(installed via `rustup component add rust-analyzer`)*
- **TypeScript / JavaScript (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`):** `typescript-language-server --stdio`
- **Python (`.py`):** `basedpyright-langserver --stdio` → `pyright-langserver --stdio` → `pylsp`
- **Go (`.go`):** `gopls`
- **C / C++ (`.c`, `.h`, `.cpp`, `.hpp`, `.cc`):** `clangd`
- **C# (`.cs`):** `csharp-ls`

If a language's LSP server is not installed, `lsp-ctl` prints an exact install hint while `lsp-ctl outline <file>` continues to work immediately via `ctags`.

## 3. Recommended Workflow on Large Files (> 500 Lines)

1. Run `& $lsp outline <file>` first to see exact `Lstart-Lend` ranges for all symbols.
2. Batch **parallel `read_file` calls of 400–800 lines** covering the relevant symbols/sections—do **not** iterate in tiny 60–150 line keyhole reads.
3. Use `ast-grep` for syntax-pattern searches or `& $lsp refs` / `def` / `hover` when you need semantic disambiguation across modules.
