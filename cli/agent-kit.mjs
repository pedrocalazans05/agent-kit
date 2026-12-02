#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { installAntigravity } from './adapters/antigravity.mjs';
import { installClaude } from './adapters/claude.mjs';
import { installCodex } from './adapters/codex.mjs';
import { findExecutableInPath, getEnvVar, resolveRuntimeContext } from './lib/env.mjs';
import { formatBackupTimestamp } from './lib/fs-safe.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VALID_HARNESSES = ['antigravity', 'codex', 'claude'];
const SYSTEM_ONE_DEFAULT_REPO = 'https://github.com/pedrocalazans05/system-one.git';

export const DOCTOR_TOOLS = [
  { name: 'node', required: true, installWin: 'winget install OpenJS.NodeJS.LTS' },
  { name: 'git', required: true, installWin: 'winget install Git.Git' },
  { name: 'gh', required: false, installWin: 'winget install GitHub.cli' },
  { name: 'rg', required: false, installWin: 'winget install BurntSushi.ripgrep.MSVC' },
  { name: 'fd', required: false, installWin: 'winget install sharkdp.fd' },
  { name: 'tokei', required: false, installWin: 'winget install XAMPPRocky.tokei' },
  { name: 'biome', required: false, installWin: 'winget install biomejs.biome' },
  { name: 'oxlint', required: false, installWin: 'npm install -g oxlint' },
  { name: 'tsgolint', required: false, installWin: 'npm install -g oxlint-tsgolint' },
  { name: 'jq', required: false, installWin: 'winget install jqlang.jq' },
  { name: 'yq', required: false, installWin: 'winget install MikeFarah.yq' },
  { name: 'ast-grep', required: false, installWin: 'winget install ast-grep.ast-grep' },
  { name: 'ctags', required: false, installWin: 'winget install UniversalCtags.Ctags' },
  { name: 'trivy', required: false, installWin: 'winget install AquaSecurity.Trivy' },
  { name: 'opengrep', required: false, installWin: 'https://github.com/opengrep/opengrep/releases' },
  { name: 'zizmor', required: false, installWin: 'winget install zizmor.zizmor' },
  { name: 'actionlint', required: false, installWin: 'winget install rhysd.actionlint' },
  { name: 'ty', required: false, installWin: 'winget install astral-sh.ty' },
  { name: 'rtk', required: false, installWin: 'winget install rtk-ai.rtk' },
  { name: 'hurl', required: false, installWin: 'winget install Orange-OpenSource.Hurl' },
  { name: 'duckdb', required: false, installWin: 'winget install DuckDB.cli' },
  { name: 'uv', required: false, installWin: 'winget install astral-sh.uv' },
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
    withSystemOne: false,
    bootstrap: false,
    apply: false,
    path: false,
    help: false,
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--all') flags.all = true;
    else if (arg === '--dry-run') flags.dryRun = true;
    else if (arg === '--no-backup') flags.noBackup = true;
    else if (arg === '--skip-pull') flags.skipPull = true;
    else if (arg === '--with-system-one') flags.withSystemOne = true;
    else if (arg === '--bootstrap') flags.bootstrap = true;
    else if (arg === '--apply') flags.apply = true;
    else if (arg === '--path') flags.path = true;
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

export function detectInstalledHarnesses(ctx, { envPath } = {}) {
  let searchPath = '';
  if (envPath !== undefined) {
    searchPath = envPath;
  } else {
    const basePath = getEnvVar(ctx.env, 'PATH') ?? '';
    const appData = getEnvVar(ctx.env, 'APPDATA');
    const npmBinDir = process.platform === 'win32' && appData
      ? path.join(appData, 'npm')
      : '';
    searchPath = npmBinDir && !basePath.toLowerCase().includes(npmBinDir.toLowerCase())
      ? (basePath ? `${basePath}${path.delimiter}${npmBinDir}` : npmBinDir)
      : basePath;
  }

  const antigravityDir = path.join(ctx.homeDir, '.gemini');
  const antigravityPath =
    (fs.existsSync(antigravityDir) ? antigravityDir : null) ||
    findExecutableInPath('agy', searchPath) ||
    findExecutableInPath('antigravity', searchPath);

  const codexDir = path.join(ctx.homeDir, '.codex');
  const codexPath =
    (fs.existsSync(codexDir) ? codexDir : null) ||
    findExecutableInPath('codex', searchPath);

  const claudeDir = path.join(ctx.homeDir, '.claude');
  const claudeJson = path.join(ctx.homeDir, '.claude.json');
  const claudePath =
    (fs.existsSync(claudeDir) ? claudeDir : null) ||
    (fs.existsSync(claudeJson) ? claudeJson : null) ||
    findExecutableInPath('claude', searchPath);

  return [
    { name: 'antigravity', installed: Boolean(antigravityPath), path: antigravityPath },
    { name: 'codex', installed: Boolean(codexPath), path: codexPath },
    { name: 'claude', installed: Boolean(claudePath), path: claudePath },
  ];
}

export function resolveHarnesses(flags, ctx) {
  if (flags.harnesses.length > 0) {
    const invalid = flags.harnesses.filter((h) => !VALID_HARNESSES.includes(h));
    if (invalid.length > 0) {
      throw new Error(`Invalid harness(es): ${invalid.join(', ')}. Valid: ${VALID_HARNESSES.join(', ')}`);
    }
    return [...new Set(flags.harnesses)];
  }

  if (flags.all) {
    return [...VALID_HARNESSES];
  }

  const detected = detectInstalledHarnesses(ctx);
  const installed = detected.filter((h) => h.installed).map((h) => h.name);
  const skipped = detected.filter((h) => !h.installed).map((h) => h.name);

  if (installed.length === 0) {
    throw new Error(
      `No installed harnesses detected in ${ctx.homeDir} or PATH. Pass --all to install all (${VALID_HARNESSES.join(', ')}), or --harness <${VALID_HARNESSES.join('|')}> to target specific harnesses.`,
    );
  }

  const skippedNote = skipped.length > 0 ? ` (skipped not installed: ${skipped.join(', ')})` : '';
  console.log(`Auto-detected harnesses: ${installed.join(', ')}${skippedNote}`);
  return installed;
}

export function runInstall(ctx, flags) {
  const harnesses = resolveHarnesses(flags, ctx);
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

export function normalizePathEntry(p) {
  return String(p || '').trim().replace(/[\\/]+$/, '').toLowerCase();
}

export function computeUserPathUpdate(currentRawPath, binDir) {
  const normBin = normalizePathEntry(binDir);
  const parts = String(currentRawPath || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.some((p) => normalizePathEntry(p) === normBin)) {
    return { changed: false, nextPath: String(currentRawPath || '') };
  }
  const cleanBin = String(binDir).trim().replace(/[\\/]+$/, '');
  const nextPath = parts.length > 0 ? `${parts.join(';')};${cleanBin}` : cleanBin;
  return { changed: true, nextPath };
}

export function parseRegQueryValueOutput(stdout, valueName) {
  const escaped = String(valueName || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^\\s*${escaped}\\s+(REG_EXPAND_SZ|REG_SZ)\\s*(.*)$`, 'i');
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const m = re.exec(line);
    if (m) {
      return { matched: true, type: m[1].toUpperCase(), value: (m[2] || '').trim() };
    }
  }
  return { matched: false, type: 'REG_SZ', value: '' };
}

export function parseRegQueryPathOutput(stdout) {
  const parsed = parseRegQueryValueOutput(stdout, 'Path');
  return parsed.matched ? parsed : { matched: false, type: 'REG_EXPAND_SZ', value: '' };
}

function defaultRegRunner(args) {
  return spawnSync('reg', args, {
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    timeout: 5000,
  });
}

export function ensureBinInUserPath(ctx, { dryRun = false, apply = true, regRunner = null, platform = process.platform } = {}) {
  const binDir = path.join(ctx.repoRoot, 'bin');
  if (platform !== 'win32') {
    return { status: 'skipped', reason: 'non-Windows', binDir };
  }
  const isTestEnv = Boolean(process.env.NODE_TEST_CONTEXT);
  const isIsolatedHome = path.resolve(ctx.homeDir).toLowerCase() !== path.resolve(os.homedir()).toLowerCase();
  if (!regRunner && (isTestEnv || isIsolatedHome)) {
    return { status: 'skipped', reason: 'test or isolated homeDir', binDir };
  }

  const runReg = regRunner || defaultRegRunner;
  const q = runReg(['query', 'HKCU\\Environment', '/v', 'Path']);
  if (q.error) {
    return { status: 'skipped', reason: `reg query error: ${q.error.message}`, binDir };
  }

  let parsed;
  if (q.status === 0) {
    parsed = parseRegQueryPathOutput(q.stdout);
    if (!parsed.matched) {
      return { status: 'skipped', reason: 'unexpected reg query output format', binDir };
    }
  } else if (q.status === 1) {
    // Only treat Path as missing/empty if HKCU\Environment itself is readable
    const envCheck = runReg(['query', 'HKCU\\Environment']);
    if (envCheck.error || envCheck.status !== 0) {
      return { status: 'skipped', reason: 'HKCU\\Environment unreadable', binDir };
    }
    parsed = { matched: true, type: 'REG_EXPAND_SZ', value: '' };
  } else {
    return { status: 'skipped', reason: `reg query exited ${q.status}`, binDir };
  }

  const { changed, nextPath } = computeUserPathUpdate(parsed.value, binDir);
  if (!changed) {
    return { status: 'unchanged', binDir };
  }
  if (dryRun || !apply) {
    return { status: 'would-add', binDir, nextPath };
  }

  const add = runReg(['add', 'HKCU\\Environment', '/v', 'Path', '/t', parsed.type, '/d', nextPath, '/f']);
  if (add.error || add.status !== 0) {
    throw new Error(`Failed to update HKCU\\Environment\\Path: ${add.stderr || add.error?.message || `exit ${add.status}`}`);
  }
  return { status: 'updated', binDir };
}

export function ensureUserEnvVar(
  ctx,
  varName,
  desiredValue,
  { dryRun = false, apply = true, regRunner = null, platform = process.platform } = {},
) {
  const value = String(desiredValue || '').trim();
  if (!varName || !value) {
    return { status: 'skipped', reason: 'empty value', name: varName, value };
  }
  if (platform !== 'win32') {
    return { status: 'skipped', reason: 'non-Windows', name: varName, value };
  }
  const isTestEnv = Boolean(process.env.NODE_TEST_CONTEXT);
  const isIsolatedHome = path.resolve(ctx.homeDir).toLowerCase() !== path.resolve(os.homedir()).toLowerCase();
  if (!regRunner && (isTestEnv || isIsolatedHome)) {
    return { status: 'skipped', reason: 'test or isolated homeDir', name: varName, value };
  }

  const runReg = regRunner || defaultRegRunner;
  const q = runReg(['query', 'HKCU\\Environment', '/v', varName]);
  if (q.error) {
    return { status: 'skipped', reason: `reg query error: ${q.error.message}`, name: varName, value };
  }

  if (q.status === 0) {
    const parsed = parseRegQueryValueOutput(q.stdout, varName);
    if (!parsed.matched) {
      return { status: 'skipped', reason: 'unexpected reg query output format', name: varName, value };
    }
    if (normalizePathEntry(parsed.value) === normalizePathEntry(value)) {
      return { status: 'unchanged', name: varName, value };
    }
  } else if (q.status === 1) {
    const envCheck = runReg(['query', 'HKCU\\Environment']);
    if (envCheck.error || envCheck.status !== 0) {
      return { status: 'skipped', reason: 'HKCU\\Environment unreadable', name: varName, value };
    }
  } else {
    return { status: 'skipped', reason: `reg query exited ${q.status}`, name: varName, value };
  }

  if (dryRun || !apply) {
    return { status: 'would-set', name: varName, value };
  }

  const add = runReg(['add', 'HKCU\\Environment', '/v', varName, '/t', 'REG_SZ', '/d', value, '/f']);
  if (add.error || add.status !== 0) {
    throw new Error(`Failed to update HKCU\\Environment\\${varName}: ${add.stderr || add.error?.message || `exit ${add.status}`}`);
  }
  return { status: 'updated', name: varName, value };
}

export function ensureKitUserEnvVars(ctx, opts = {}) {
  const results = [ensureUserEnvVar(ctx, 'AGENT_KIT_HOME', ctx.repoRoot, opts)];
  if (ctx.opengrepRulesDir && fs.existsSync(ctx.opengrepRulesDir)) {
    results.push(ensureUserEnvVar(ctx, 'OPENGREP_RULES_DIR', ctx.opengrepRulesDir, opts));
  }
  return results;
}

function defaultProcessRunner(cmd, args, opts = {}) {
  return spawnSync(cmd, args, {
    stdio: 'inherit',
    windowsHide: true,
    shell: false,
    ...opts,
  });
}

export function ensureSystemOneInstalled(
  ctx,
  {
    dryRun = false,
    skipPull = false,
    withSystemOne = false,
    runner = null,
    platform = process.platform,
    installDir = null,
    repoUrl = null,
  } = {},
) {
  const defaultSiblingDir = path.join(path.dirname(ctx.repoRoot), 'system-one');
  const targetDir = installDir || getEnvVar(ctx.env, 'S1_HOME') || defaultSiblingDir;
  const targetRepo = repoUrl || getEnvVar(ctx.env, 'SYSTEM_ONE_REPO') || SYSTEM_ONE_DEFAULT_REPO;

  if (!withSystemOne) {
    return { status: 'skipped', reason: 'opt-in (pass --with-system-one to install/update)', installDir: targetDir };
  }
  if (platform !== 'win32') {
    return { status: 'skipped', reason: 'non-Windows', installDir: targetDir };
  }
  const isTestEnv = Boolean(process.env.NODE_TEST_CONTEXT);
  const isIsolatedHome = path.resolve(ctx.homeDir).toLowerCase() !== path.resolve(os.homedir()).toLowerCase();
  if (!runner && (isTestEnv || isIsolatedHome)) {
    return { status: 'skipped', reason: 'test or isolated homeDir', installDir: targetDir };
  }

  const run = runner || defaultProcessRunner;
  const dirExists = fs.existsSync(targetDir);
  const hasGit = dirExists && fs.existsSync(path.join(targetDir, '.git'));
  const installScript = path.join(targetDir, 'install.ps1');

  if (dryRun) {
    const actions = [];
    if (!dirExists) actions.push(`git clone ${targetRepo} ${targetDir}`);
    else if (hasGit && !skipPull) actions.push(`git -C ${targetDir} pull --ff-only`);
    actions.push(`powershell.exe -File ${installScript}`);
    return { status: 'would-install', installDir: targetDir, repoUrl: targetRepo, actions };
  }

  const warnings = [];
  if (!dirExists) {
    fs.mkdirSync(path.dirname(targetDir), { recursive: true });
    const cloneRes = run('git', ['clone', targetRepo, targetDir]);
    if (cloneRes.error || cloneRes.status !== 0) {
      return {
        status: 'warn',
        reason: `git clone failed (${cloneRes.error?.message || `exit ${cloneRes.status}`})`,
        installDir: targetDir,
      };
    }
  } else if (hasGit && !skipPull) {
    const pullRes = run('git', ['-C', targetDir, 'pull', '--ff-only']);
    if (pullRes.error || pullRes.status !== 0) {
      warnings.push(`git pull --ff-only failed (${pullRes.error?.message || `exit ${pullRes.status}`})`);
    }
  }

  if (!fs.existsSync(installScript)) {
    return {
      status: 'warn',
      reason: `install.ps1 not found in ${targetDir}`,
      installDir: targetDir,
      warnings,
    };
  }

  const psRes = run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', installScript]);
  if (psRes.error || psRes.status !== 0) {
    return {
      status: 'warn',
      reason: `install.ps1 failed (${psRes.error?.message || `exit ${psRes.status}`})`,
      installDir: targetDir,
      warnings,
    };
  }

  return { status: 'installed', installDir: targetDir, repoUrl: targetRepo, warnings };
}

function expandWindowsEnvVars(raw, env) {
  return String(raw || '').replace(/%([^%]+)%/g, (match, name) => {
    const val = getEnvVar(env, name) ?? getEnvVar(process.env, name);
    return val !== undefined ? String(val) : match;
  });
}

export function buildDoctorSearchPath(
  ctx,
  { platform = process.platform, regRunner = null, includeRegistryPath = null } = {},
) {
  const ctxPath = getEnvVar(ctx.env, 'PATH');
  const basePath = ctxPath !== undefined ? ctxPath : (getEnvVar(process.env, 'PATH') || '');
  const sep = platform === 'win32' ? ';' : ':';
  const rawEntries = String(basePath).split(sep).filter(Boolean);

  if (platform === 'win32') {
    const appData = getEnvVar(ctx.env, 'APPDATA');
    if (appData) {
      rawEntries.push(path.join(appData, 'npm'));
    }
    const localAppData = getEnvVar(ctx.env, 'LOCALAPPDATA');
    if (localAppData) {
      const wingetLinks = path.join(localAppData, 'Microsoft', 'WinGet', 'Links');
      if (fs.existsSync(wingetLinks)) rawEntries.push(wingetLinks);
    }

    const isTestEnv = Boolean(process.env.NODE_TEST_CONTEXT);
    const isIsolatedHome = path.resolve(ctx.homeDir).toLowerCase() !== path.resolve(os.homedir()).toLowerCase();
    const shouldQueryReg =
      includeRegistryPath !== null
        ? Boolean(includeRegistryPath)
        : Boolean(regRunner) || (!isTestEnv && !isIsolatedHome);

    if (shouldQueryReg) {
      const runReg = regRunner || defaultRegRunner;
      for (const regKey of [
        'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
        'HKCU\\Environment',
      ]) {
        const q = runReg(['query', regKey, '/v', 'Path']);
        if (!q.error && q.status === 0) {
          const parsed = parseRegQueryPathOutput(q.stdout);
          if (parsed.matched && parsed.value) {
            const expanded = expandWindowsEnvVars(parsed.value, ctx.env);
            for (const part of expanded.split(';').map((s) => s.trim()).filter(Boolean)) {
              rawEntries.push(part);
            }
          }
        }
      }
    }
  }

  const merged = [];
  const seen = new Set();
  for (const dir of rawEntries) {
    const key = platform === 'win32' ? normalizePathEntry(dir) : dir.trim().replace(/\/+$/, '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(dir.trim());
  }
  return merged.join(sep);
}

export function buildWingetInstallArgs(installWin) {
  const parts = String(installWin || '').trim().split(/\s+/);
  if (parts.length >= 3 && parts[0].toLowerCase() === 'winget' && parts[1].toLowerCase() === 'install') {
    return [
      'install',
      '--exact',
      '--id',
      parts[2],
      ...parts.slice(3),
      '--accept-package-agreements',
      '--accept-source-agreements',
    ];
  }
  return null;
}

export function runDoctor(ctx, flags, { wingetRunner = null, regRunner = null, platform = process.platform } = {}) {
  const resolveSearchPath = () => buildDoctorSearchPath(ctx, { platform, regRunner });
  const evaluate = (searchPath) => {
    const checks = DOCTOR_TOOLS.map((tool) => {
      const found = findExecutableInPath(tool.name, searchPath);
      return { ...tool, ok: Boolean(found), path: found };
    });
    const harnessChecks = detectInstalledHarnesses(ctx, { envPath: searchPath }).map((h) => ({
      ...h,
      ok: h.installed,
    }));
    const missingRequired = checks.filter((c) => c.required && !c.ok);
    const missingOptional = checks.filter((c) => !c.required && !c.ok);
    return { checks, harnessChecks, missingRequired, missingOptional };
  };

  let doctorSearchPath = resolveSearchPath();
  let state = evaluate(doctorSearchPath);

  if (flags.bootstrap && flags.apply && !flags.dryRun) {
    let installedAny = false;
    const runWinget =
      wingetRunner ||
      ((args) =>
        spawnSync('winget', args, {
          stdio: 'inherit',
          windowsHide: true,
          shell: false,
        }));
    for (const tool of [...state.missingRequired, ...state.missingOptional]) {
      const wingetArgs = buildWingetInstallArgs(tool.installWin);
      if (wingetArgs) {
        console.log(`Installing ${tool.name}: winget ${wingetArgs.slice(0, 4).join(' ')}`);
        runWinget(wingetArgs);
        installedAny = true;
      }
    }
    if (installedAny) {
      doctorSearchPath = resolveSearchPath();
      state = evaluate(doctorSearchPath);
    }
  }

  let pathResult = null;
  let envVarResults = [];
  if ((flags.bootstrap && flags.apply) || flags.path) {
    pathResult = ensureBinInUserPath(ctx, {
      dryRun: flags.dryRun,
      apply: Boolean(flags.apply),
      regRunner,
      platform,
    });
    envVarResults = ensureKitUserEnvVars(ctx, {
      dryRun: flags.dryRun,
      apply: Boolean(flags.apply),
      regRunner,
      platform,
    });
  }

  const binDir = path.join(ctx.repoRoot, 'bin');
  const sep = platform === 'win32' ? ';' : ':';
  let binInUserPath =
    pathResult?.status === 'updated' ||
    pathResult?.status === 'unchanged' ||
    doctorSearchPath.split(sep).some((p) => normalizePathEntry(p) === normalizePathEntry(binDir));
  if (!binInUserPath && platform === 'win32' && (!process.env.NODE_TEST_CONTEXT || regRunner)) {
    const q = (regRunner || defaultRegRunner)(['query', 'HKCU\\Environment', '/v', 'Path']);
    if (!q.error && q.status === 0) {
      const parsed = parseRegQueryPathOutput(q.stdout);
      binInUserPath = parsed.matched && !computeUserPathUpdate(parsed.value, binDir).changed;
    }
  }

  const agentKitHomeRes = envVarResults.find((r) => r.name === 'AGENT_KIT_HOME');
  let agentKitHomeValue =
    agentKitHomeRes && (agentKitHomeRes.status === 'updated' || agentKitHomeRes.status === 'unchanged')
      ? agentKitHomeRes.value
      : (getEnvVar(ctx.env, 'AGENT_KIT_HOME') || '');
  if (
    normalizePathEntry(agentKitHomeValue) !== normalizePathEntry(ctx.repoRoot) &&
    platform === 'win32' &&
    (!process.env.NODE_TEST_CONTEXT || regRunner)
  ) {
    const q = (regRunner || defaultRegRunner)(['query', 'HKCU\\Environment', '/v', 'AGENT_KIT_HOME']);
    if (!q.error && q.status === 0) {
      const parsed = parseRegQueryValueOutput(q.stdout, 'AGENT_KIT_HOME');
      if (parsed.matched && parsed.value) agentKitHomeValue = parsed.value;
    }
  }
  const agentKitHomeOk = Boolean(agentKitHomeValue) && normalizePathEntry(agentKitHomeValue) === normalizePathEntry(ctx.repoRoot);

  const envChecks = [
    { name: 'CONTEXT7_API_KEY', required: false, ok: Boolean(ctx.context7ApiKey) },
    { name: 'AGENT_KIT_HOME', required: false, ok: agentKitHomeOk, path: agentKitHomeValue || null },
    { name: 'opengrep-rules', required: false, ok: fs.existsSync(ctx.opengrepRulesDir), path: ctx.opengrepRulesDir },
    { name: 'agent-kit bin PATH', required: false, ok: binInUserPath, path: binDir },
  ];

  return {
    checks: state.checks,
    envChecks,
    harnessChecks: state.harnessChecks,
    missingRequired: state.missingRequired,
    missingOptional: state.missingOptional,
    pathResult,
    envVarResults,
  };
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
  console.log('\nHarnesses:');
  for (const h of doc.harnessChecks) {
    const tag = h.ok ? 'OK  ' : 'MISS';
    console.log(`  [${tag}] ${h.name.padEnd(20)} ${h.path || '(not installed)'}`);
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

function printPathResult(pathResult, dryRun) {
  if (!pathResult || pathResult.status === 'skipped') return;
  const prefix = dryRun ? '[dry-run] ' : '';
  if (pathResult.status === 'unchanged') {
    console.log(`\n${prefix}User PATH: ${pathResult.binDir} already registered.`);
  } else if (pathResult.status === 'would-add') {
    console.log(`\n${prefix}User PATH: would append ${pathResult.binDir} to HKCU\\Environment\\Path.`);
  } else if (pathResult.status === 'updated') {
    console.log(`\nUser PATH: appended ${pathResult.binDir} to HKCU\\Environment\\Path (open a new shell to pick up changes).`);
  }
}

function printSystemOneResult(s1Result, dryRun) {
  if (!s1Result || s1Result.status === 'skipped') return;
  const prefix = dryRun ? '[dry-run] ' : '';
  if (s1Result.status === 'would-install') {
    console.log(`\n${prefix}System One (${s1Result.installDir}):`);
    for (const act of s1Result.actions || []) {
      console.log(`  WOULD RUN: ${act}`);
    }
  } else if (s1Result.status === 'installed') {
    console.log(`\nSystem One: installed/synced in ${s1Result.installDir}.`);
    for (const w of s1Result.warnings || []) {
      console.log(`  WARN: ${w}`);
    }
  } else if (s1Result.status === 'warn') {
    console.log(`\nSystem One: WARN — ${s1Result.reason}`);
  }
}

function printEnvVarResults(envVarResults, dryRun) {
  if (!Array.isArray(envVarResults) || envVarResults.length === 0) return;
  const prefix = dryRun ? '[dry-run] ' : '';
  for (const r of envVarResults) {
    if (!r || r.status === 'skipped') continue;
    if (r.status === 'unchanged') {
      console.log(`${prefix}User Env: ${r.name}=${r.value} already set.`);
    } else if (r.status === 'would-set') {
      console.log(`${prefix}User Env: would set ${r.name}=${r.value} in HKCU\\Environment.`);
    } else if (r.status === 'updated') {
      console.log(`User Env: set ${r.name}=${r.value} in HKCU\\Environment (open a new shell to pick up changes).`);
    }
  }
}

export function buildUpdateForwardArgs(flags) {
  const forwardArgs = ['install'];
  if (flags.harnesses.length > 0) forwardArgs.push('--harness', flags.harnesses.join(','));
  if (flags.all) forwardArgs.push('--all');
  if (flags.dryRun) forwardArgs.push('--dry-run');
  if (flags.noBackup) forwardArgs.push('--no-backup');
  if (flags.skipPull) forwardArgs.push('--skip-pull');
  if (flags.withSystemOne) forwardArgs.push('--with-system-one');
  if (flags.path) forwardArgs.push('--path');
  return forwardArgs;
}

function printHelp() {
  console.log(`agent-kit CLI

Usage:
  agent-kit install   [--harness antigravity,codex,claude | --all] [--with-system-one] [--path] [--dry-run] [--no-backup]
  agent-kit update    [--harness antigravity,codex,claude | --all] [--with-system-one] [--skip-pull] [--path] [--dry-run] [--no-backup]
  agent-kit doctor    [--bootstrap] [--path] [--apply] [--dry-run]

Notes:
  install/update auto-detects installed harnesses by default (via ~/.gemini,
  ~/.codex, ~/.claude/.claude.json, or CLI binaries in PATH).
  Use --all to force all 3 harnesses (e.g. on a fresh PC), or --harness <list>
  to target specific ones.
  System One is opt-in (NOT installed or updated by default). Pass
  --with-system-one (Windows + Antigravity) to clone/update and run install.ps1.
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
    const pathResult = ensureBinInUserPath(ctx, { dryRun: flags.dryRun, apply: true });
    printPathResult(pathResult, flags.dryRun);
    const envVarResults = ensureKitUserEnvVars(ctx, { dryRun: flags.dryRun, apply: true });
    printEnvVarResults(envVarResults, flags.dryRun);
    if (flags.withSystemOne && reports.some((r) => r.harness === 'antigravity')) {
      const s1Result = ensureSystemOneInstalled(ctx, {
        dryRun: flags.dryRun,
        skipPull: flags.skipPull,
        withSystemOne: true,
      });
      printSystemOneResult(s1Result, flags.dryRun);
    }
    return 0;
  }

  if (command === 'update') {
    let headChanged = false;
    if (!flags.skipPull && !flags.dryRun) {
      const beforeHead = spawnSync('git', ['-C', ctx.repoRoot, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        windowsHide: true,
      }).stdout?.trim() || '';
      const pull = spawnSync('git', ['-C', ctx.repoRoot, 'pull', '--ff-only'], {
        stdio: 'inherit',
        windowsHide: true,
      });
      if (pull.status !== 0) {
        throw new Error(`git pull --ff-only failed with exit code ${pull.status}`);
      }
      const afterHead = spawnSync('git', ['-C', ctx.repoRoot, 'rev-parse', 'HEAD'], {
        encoding: 'utf8',
        windowsHide: true,
      }).stdout?.trim() || '';
      headChanged = Boolean(beforeHead && afterHead && beforeHead !== afterHead);
    } else if (flags.dryRun && !flags.skipPull) {
      console.log(`[dry-run] Would run: git -C "${ctx.repoRoot}" pull --ff-only`);
    }

    // Re-exec the updated CLI when git pull advanced HEAD so newly pulled adapters/code run immediately
    if (headChanged) {
      const forwardArgs = buildUpdateForwardArgs(flags);
      const reexec = spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...forwardArgs], {
        stdio: 'inherit',
        windowsHide: true,
        shell: false,
      });
      if (reexec.error) {
        throw new Error(`Failed to re-exec updated agent-kit CLI: ${reexec.error.message}`);
      }
      return reexec.status ?? 1;
    }

    const reports = runInstall(ctx, flags);
    printInstallReports(reports, flags.dryRun);
    const pathResult = ensureBinInUserPath(ctx, { dryRun: flags.dryRun, apply: true });
    printPathResult(pathResult, flags.dryRun);
    const envVarResults = ensureKitUserEnvVars(ctx, { dryRun: flags.dryRun, apply: true });
    printEnvVarResults(envVarResults, flags.dryRun);
    if (flags.withSystemOne && reports.some((r) => r.harness === 'antigravity')) {
      const s1Result = ensureSystemOneInstalled(ctx, {
        dryRun: flags.dryRun,
        skipPull: flags.skipPull,
        withSystemOne: true,
      });
      printSystemOneResult(s1Result, flags.dryRun);
    }
    return 0;
  }

  if (command === 'doctor') {
    const doc = runDoctor(ctx, flags);
    printDoctorReport(doc, flags);
    printPathResult(doc.pathResult, flags.dryRun);
    printEnvVarResults(doc.envVarResults, flags.dryRun);
    return doc.missingRequired.length > 0 ? 1 : 0;
  }

  throw new Error(`Unknown command: ${command}`);
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const entryPath = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
})();

if (isEntrypoint) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exitCode = 1;
  }
}
