#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installAntigravity } from './adapters/antigravity.mjs';
import { installClaude } from './adapters/claude.mjs';
import { installCodex } from './adapters/codex.mjs';
import { findExecutableInPath, resolveRuntimeContext } from './lib/env.mjs';
import { formatBackupTimestamp } from './lib/fs-safe.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VALID_HARNESSES = ['antigravity', 'codex', 'claude'];

const DOCTOR_TOOLS = [
  { name: 'node', required: true, installWin: 'winget install OpenJS.NodeJS.LTS' },
  { name: 'git', required: true, installWin: 'winget install Git.Git' },
  { name: 'gh', required: false, installWin: 'winget install GitHub.cli' },
  { name: 'rg', required: false, installWin: 'winget install BurntSushi.ripgrep.MSVC' },
  { name: 'fd', required: false, installWin: 'winget install sharkdp.fd' },
  { name: 'jq', required: false, installWin: 'winget install jqlang.jq' },
  { name: 'yq', required: false, installWin: 'winget install MikeFarah.yq' },
  { name: 'ast-grep', required: false, installWin: 'winget install ast-grep.ast-grep' },
  { name: 'ctags', required: false, installWin: 'winget install UniversalCtags.Ctags' },
  { name: 'trivy', required: false, installWin: 'winget install AquaSecurity.Trivy' },
  { name: 'opengrep', required: false, installWin: 'https://github.com/opengrep/opengrep/releases' },
  { name: 'bd', required: false, installWin: 'https://github.com/steveyegge/beads/releases' },
  { name: 'uv', required: false, installWin: 'winget install astral-sh.uv' },
  { name: 'hyperfine', required: false, installWin: 'winget install sharkdp.hyperfine' },
  { name: 'k6', required: false, installWin: 'winget install Grafana.k6' },
  { name: 'psql', required: false, installWin: 'winget install PostgreSQL.PostgreSQL' },
  { name: 'codebase-memory-mcp', required: false, installWin: 'https://github.com/DeusData/codebase-memory-mcp/releases' },
];

export function parseCliArgs(argv) {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith('-') ? args.shift() : 'help';
  const flags = {
    harnesses: [],
    all: false,
    dryRun: false,
    noBackup: false,
    skipPull: false,
    bootstrap: false,
    apply: false,
    help: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--all') flags.all = true;
    else if (arg === '--dry-run') flags.dryRun = true;
    else if (arg === '--no-backup') flags.noBackup = true;
    else if (arg === '--skip-pull') flags.skipPull = true;
    else if (arg === '--bootstrap') flags.bootstrap = true;
    else if (arg === '--apply') flags.apply = true;
    else if (arg === '--help' || arg === '-h') flags.help = true;
    else if (arg === '--harness') {
      const val = args[++i];
      if (!val) throw new Error('--harness requires a comma-separated value');
      flags.harnesses.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
    } else if (arg.startsWith('--harness=')) {
      const val = arg.slice('--harness='.length);
      flags.harnesses.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { command, flags };
}

function resolveHarnesses(flags) {
  if (flags.all || flags.harnesses.length === 0) return [...VALID_HARNESSES];
  const invalid = flags.harnesses.filter((h) => !VALID_HARNESSES.includes(h));
  if (invalid.length > 0) {
    throw new Error(`Invalid harness(es): ${invalid.join(', ')}. Valid: ${VALID_HARNESSES.join(', ')}`);
  }
  return [...new Set(flags.harnesses)];
}

export function runInstall(ctx, flags) {
  const harnesses = resolveHarnesses(flags);
  const timestamp = formatBackupTimestamp();
  const opts = { dryRun: flags.dryRun, noBackup: flags.noBackup, timestamp };

  const adapters = {
    antigravity: installAntigravity,
    codex: installCodex,
    claude: installClaude,
  };

  const reports = [];
  for (const h of harnesses) {
    reports.push(adapters[h](ctx, opts));
  }
  return reports;
}

export function runDoctor(ctx, flags) {
  const checks = DOCTOR_TOOLS.map((tool) => {
    let found = findExecutableInPath(tool.name, ctx.env.PATH || process.env.PATH || '');
    if (!found && tool.name === 'codebase-memory-mcp' && fs.existsSync(ctx.codebaseMemoryBin)) {
      found = ctx.codebaseMemoryBin;
    }
    if (!found && tool.name === 'psql' && ctx.postgresBinDir) {
      const candidate = path.join(ctx.postgresBinDir, process.platform === 'win32' ? 'psql.exe' : 'psql');
      if (fs.existsSync(candidate)) found = candidate;
    }
    return { ...tool, ok: Boolean(found), path: found };
  });

  const envChecks = [
    { name: 'CONTEXT7_API_KEY', required: false, ok: Boolean(ctx.context7ApiKey) },
    { name: 'opengrep-rules', required: false, ok: fs.existsSync(ctx.opengrepRulesDir), path: ctx.opengrepRulesDir },
  ];

  const missingRequired = checks.filter((c) => c.required && !c.ok);
  const missingOptional = checks.filter((c) => !c.required && !c.ok);

  if (flags.bootstrap && flags.apply) {
    for (const tool of [...missingRequired, ...missingOptional]) {
      if (tool.installWin.startsWith('winget ')) {
        const parts = tool.installWin.split(' ');
        console.log(`Installing ${tool.name}: ${tool.installWin}`);
        spawnSync(parts[0], [...parts.slice(1), '--accept-package-agreements', '--accept-source-agreements'], {
          stdio: 'inherit',
          windowsHide: true,
        });
      }
    }
  }

  return { checks, envChecks, missingRequired, missingOptional };
}

function printInstallReports(reports, dryRun) {
  const prefix = dryRun ? '[dry-run] ' : '';
  for (const rep of reports) {
    console.log(`\n${prefix}Harness: ${rep.harness}`);
    for (const w of rep.warnings) {
      console.log(`  WARN: ${w}`);
    }
    const counts = { created: 0, updated: 0, unchanged: 0, removed: 0 };
    for (const r of rep.results) {
      counts[r.status] = (counts[r.status] || 0) + 1;
      if (r.status !== 'unchanged') {
        const bak = r.backupPath ? ` (backup: ${r.backupPath})` : '';
        console.log(`  ${r.status.toUpperCase()}: ${r.path}${bak}`);
      }
    }
    const removedPart = counts.removed > 0 ? `, ${counts.removed} removed` : '';
    console.log(`  Summary: ${counts.created} created, ${counts.updated} updated, ${counts.unchanged} unchanged${removedPart}`);
  }
}

function printDoctorReport(doc, flags) {
  console.log('\nCLI Dependencies:');
  for (const c of doc.checks) {
    const tag = c.ok ? 'OK  ' : c.required ? 'FAIL' : 'MISS';
    console.log(`  [${tag}] ${c.name.padEnd(20)} ${c.path || '(not found)'}`);
  }
  console.log('\nEnvironment & Assets:');
  for (const e of doc.envChecks) {
    const tag = e.ok ? 'OK  ' : 'MISS';
    console.log(`  [${tag}] ${e.name.padEnd(20)} ${e.path || (e.ok ? 'configured' : 'not set')}`);
  }

  if (flags.bootstrap) {
    const missing = [...doc.missingRequired, ...doc.missingOptional];
    if (missing.length === 0) {
      console.log('\nAll checked CLIs are installed.');
    } else {
      console.log('\nBootstrap commands / sources for missing tools:');
      for (const m of missing) {
        console.log(`  - ${m.name}: ${m.installWin}`);
      }
      if (!flags.apply) {
        console.log('\nRun with `--bootstrap --apply` to execute winget installs automatically.');
      }
    }
  }
}

function printHelp() {
  console.log(`agent-kit CLI

Usage:
  agent-kit install [--harness antigravity,codex,claude | --all] [--dry-run] [--no-backup]
  agent-kit update  [--harness antigravity,codex,claude | --all] [--skip-pull] [--dry-run] [--no-backup]
  agent-kit doctor  [--bootstrap] [--apply]
`);
}

export function main(argv = process.argv.slice(2)) {
  const { command, flags } = parseCliArgs(argv);
  if (flags.help || command === 'help') {
    printHelp();
    return 0;
  }

  const ctx = resolveRuntimeContext({ repoRoot: REPO_ROOT });

  if (command === 'install') {
    const reports = runInstall(ctx, flags);
    printInstallReports(reports, flags.dryRun);
    return 0;
  }

  if (command === 'update') {
    if (!flags.skipPull && !flags.dryRun) {
      const pull = spawnSync('git', ['-C', ctx.repoRoot, 'pull', '--ff-only'], {
        stdio: 'inherit',
        windowsHide: true,
      });
      if (pull.status !== 0) {
        throw new Error(`git pull --ff-only failed with exit code ${pull.status}`);
      }
    } else if (flags.dryRun && !flags.skipPull) {
      console.log(`[dry-run] Would run: git -C "${ctx.repoRoot}" pull --ff-only`);
    }
    const reports = runInstall(ctx, flags);
    printInstallReports(reports, flags.dryRun);
    return 0;
  }

  if (command === 'doctor') {
    const doc = runDoctor(ctx, flags);
    printDoctorReport(doc, flags);
    return doc.missingRequired.length > 0 ? 1 : 0;
  }

  throw new Error(`Unknown command: ${command}`);
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  }
}
