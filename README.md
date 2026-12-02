# agent-kit

Portable, multi-harness agent workflow repository for **Antigravity** (`~/.gemini/config`), **Codex** (`~/.codex`), and **Claude Code** (`~/.claude` + `~/.claude.json`).

## Architecture

- **2 Global Rules** (`core/rules/`): `review-gate.md` (signal-based review gate & handoff) and `tooling.md` (navigation, tool boundaries, verification protocol).
- **2 Subagents** (`core/agents/`): `dev` (engineering & implementation) and `reviewer` (read-only adversarial auditor).
- **5 Skills** (`core/skills/`): `pr-review`, `lsp-cli` (stateless `ctags` `outline` + `snippet`), `ast-grep`, `opengrep`, `trivy`.
- **1 MCP Server** (`core/templates/mcp.manifest.json`): `context7` enabled across main, `dev`, and `reviewer`.
- **Lightweight `SessionStart` Hook** (`core/hooks/session_start.mjs`): pure-FS stack & verification command detection (zero subprocesses, silent `{}` outside code repos).

## Quick Start (New Machine)

```powershell
git clone <your-private-repo-url> ~/agent-kit
cd ~/agent-kit
cp .env.example .env
# Optional: edit .env and set CONTEXT7_API_KEY=...

# Auto-detect installed harnesses (or pass --all on a fresh PC before opening harnesses)
node cli/agent-kit.mjs install --all
node cli/agent-kit.mjs doctor --bootstrap
```

## CLI Commands

- `node cli/agent-kit.mjs install [--harness antigravity,codex,claude | --all] [--dry-run] [--no-backup]`
  - Automatically detects installed harnesses unless `--all` or `--harness` is passed.
  - Idempotently installs rules, global skills, subagents (`dev`, `reviewer`), `SessionStart` hooks, and Context7 MCP config while cleaning up legacy/obsolete links.
  - Creates timestamped `.bak` backups before modifying existing non-symlinked target files and preserves user settings.
- `node cli/agent-kit.mjs update [--harness antigravity,codex,claude | --all] [--skip-pull] [--dry-run] [--no-backup]`
  - Runs `git -C <repo> pull --ff-only` and re-applies `install`.
- `node cli/agent-kit.mjs doctor [--bootstrap] [--apply]`
  - Checks required/optional CLIs (`node`, `git`, `gh`, `rg`, `fd`, `tokei`, `biome`, `oxlint`, `tsgolint`, `jq`, `yq`, `ast-grep`, `ctags`, `trivy`, `opengrep`, `zizmor`, `actionlint`, `ty`, `rtk`, `hurl`, `duckdb`, `uv`) and `.env` assets.

## Testing & Secret Hygiene

```powershell
npm test
trivy fs --scanners secret --exit-code 1 .
```
