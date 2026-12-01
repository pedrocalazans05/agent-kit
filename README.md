# agent-kit

Portable, multi-harness agent workflow repository for **Antigravity** (`~/.gemini/config`), **Codex** (`~/.codex`), and **Claude Code** (`~/.claude` + `~/.claude.json`).

## Quick Start (New Machine)

```powershell
git clone <your-private-repo-url> ~/agent-kit
cd ~/agent-kit
cp .env.example .env
# Edit .env and set CONTEXT7_API_KEY=...

node cli/agent-kit.mjs install --all
node cli/agent-kit.mjs doctor --bootstrap
```

## CLI Commands

- `node cli/agent-kit.mjs install [--harness antigravity,codex,claude | --all] [--dry-run] [--no-backup]`
  - Idempotently installs rules, skills, subagents (`dev`, `reviewer`, `design`), hooks, and MCP configurations.
  - Creates timestamped `.bak` backups before modifying any existing non-symlinked target file.
  - Preserves user settings (e.g. Claude `settings.json` `env`, Codex `model` / `marketplaces` / `[desktop]` / `[windows]` / `[hooks.state]`, Antigravity `config.json`).
- `node cli/agent-kit.mjs update [--harness ...] [--skip-pull] [--dry-run] [--no-backup]`
  - Runs `git -C <repo> pull --ff-only` and re-applies `install`.
- `node cli/agent-kit.mjs doctor [--bootstrap] [--apply]`
  - Checks required/optional CLIs (`node`, `git`, `gh`, `rg`, `jq`, `ast-grep`, `ctags`, `difft`, `trivy`, `opengrep`, `bd`, `uv`, `hyperfine`, `k6`, `psql`, `codebase-memory-mcp`) and `.env` keys.
  - `--bootstrap` prints safe install commands for missing tools (`--apply` runs them).

## Testing & Secret Hygiene

```powershell
npm test
trivy fs --scanners secret --exit-code 1 .
```
