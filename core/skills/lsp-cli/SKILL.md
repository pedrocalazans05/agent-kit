---
name: lsp-cli
description: >-
  Fast stateless Universal Ctags symbol outlines and body snippets (<50ms) via
  lsp-ctl for navigating large files without small keyhole reads.
---

# Stateless Symbol Outline & Snippet CLI (`lsp-ctl`)

`lsp-ctl` (available on `PATH` after `agent-kit install`) provides instant stateless symbol navigation via Universal Ctags (`< 50ms`, zero daemon) across 100+ languages.

## Commands

```powershell
# 1) Map symbol line ranges before reading large files (> 500 lines)
lsp-ctl outline path/to/large_file.rs --limit 120

# 2) Extract a single symbol body with numbered lines
lsp-ctl snippet path/to/large_file.rs MyStruct.my_method --context 2 --max-lines 160

# Machine-readable JSON output
lsp-ctl outline path/to/file.ts --json
lsp-ctl snippet path/to/file.ts myFn --json
```

## Large-File Workflow

1. Run `lsp-ctl outline <file>` first to map `Lstart-Lend` ranges.
2. Read the enclosing functions/modules in full or extract targeted bodies with `lsp-ctl snippet <file> <symbol>` instead of small serial slices.
3. Delegate typechecking and diagnostics to native compilers (`tsc --noEmit`, `cargo check`, `uvx pyright`, `go vet ./...`, `dotnet build --no-restore`).
