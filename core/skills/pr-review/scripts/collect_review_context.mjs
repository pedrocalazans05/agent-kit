#!/usr/bin/env node
/**
 * Deterministic Pre-Model Context Collector for the `reviewer` subagent.
 * Zero third-party dependencies (Node.js stdlib only).
 *
 * Security-hardened for untrusted repositories on Windows:
 *  - Absolute executable resolution strictly from trusted PATH/WinGet dirs (blocks CWD binary hijacking)
 *  - Hardened git execution (`--no-pager`, `--no-optional-locks`, `core.fsmonitor=false`,
 *    `protocol.ext.allow=never`, `--no-ext-diff`, `--no-textconv`, `GIT_NO_LAZY_FETCH=1`,
 *    plus isolated `.git/config` safety preflight)
 *  - Universal Ctags invoked with `--options=NONE` and `cwd: os.tmpdir()` (blocks `.ctags.d` injection)
 *  - Hunk-counted diff parsing (immune to `+++ ` lines inside hunks)
 *  - Trivy secret scanning on BOTH changed files AND diff text (redacts `+`, ` `, and `-` lines)
 *  - `fs.lstatSync` symlink rejection on untracked/scanned files
 *
 * Usage:
 *   node collect_review_context.mjs [--repo <path>] [--mode working|staged|branch|pr|range]
 *                                   [--base <ref>] [--range <A>..<B>] [--pr <num>]
 *                                   [--spec <path>] [--issue <num>] [--out <path>]
 *                                   [--max-diff-chars <n>] [--no-function-context]
 *                                   [--full-stdout] [--skip-opengrep] [--skip-trivy]
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnvFile } from '../../../../cli/lib/env.mjs';

const KIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const KNOWN_TOOL_DIRS = [
  'D:\\Development\\opengrep',
  'D:\\Development\\PortableGit\\cmd',
  'D:\\Development\\postgresql-19.0-1-windows-x64-binaries\\pgsql\\bin',
  'C:\\Program Files\\GitHub CLI',
  'C:\\Program Files\\k6',
];

const GIT_SAFE_PREFIX = [
  '--no-pager',
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.quotepath=false',
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'diff.external=',
];

const WINGET_PKG_PATTERN = /^(AquaSecurity\.Trivy|BurntSushi\.ripgrep|ast-grep\.ast-grep|jqlang\.jq|sharkdp\.hyperfine|UniversalCtags\.Ctags|Wilfred\.difftastic|nextest\.cargo-nextest|Mozilla\.sccache|astral-sh\.uv|XAMPPRocky\.tokei|biomejs\.biome|zizmor\.zizmor|rhysd\.actionlint|astral-sh\.ty)/i;

const SPEC_MAX_BYTES = 16384;
const SPEC_MAX_CHARS = 8000;
const ISSUE_TITLE_MAX_CHARS = 240;
const ISSUE_BODY_MAX_CHARS = 4000;

const DIFF_LINE_TOLERANCE = 3;
const MAX_OPENGREP_PER_RULE = 10;
const OUTLINE_MIN_LINES = 400;
const OUTLINE_MAX_FILES = 15;
const OUTLINE_MAX_SYMBOLS_PER_FILE = 120;
const STDOUT_BUDGET_CHARS = 14500;
const MAX_LINE_COUNT_BYTES = 5 * 1024 * 1024;
const MAX_GIT_CONFIG_BYTES = 262144;
const MAX_INCLUDE_DEPTH = 4;

const HIGH_SIGNAL_CTAGS_KINDS = new Set([
  'function',
  'method',
  'struct',
  'enum',
  'trait',
  'implementation',
  'interface',
  'class',
  'module',
  'namespace',
  'package',
  'type',
  'typedef',
  'alias',
  'macro',
  'union',
  'protocol',
  'record',
  'object',
]);

export function parseArgs(argv) {
  const opts = {
    repo: '.',
    mode: 'working',
    modeExplicit: false,
    base: null,
    range: null,
    pr: null,
    spec: null,
    issue: null,
    out: null,
    maxDiffChars: 200000,
    functionContext: true,
    fullStdout: false,
    skipOpengrep: false,
    skipTrivy: false,
    skipCompilerCheck: false,
    help: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--repo' && argv[i + 1]) opts.repo = argv[++i];
    else if (arg === '--mode' && argv[i + 1]) {
      opts.mode = argv[++i];
      opts.modeExplicit = true;
    } else if (arg === '--base' && argv[i + 1]) opts.base = argv[++i];
    else if (arg === '--range' && argv[i + 1]) opts.range = argv[++i];
    else if (arg === '--pr' && argv[i + 1]) opts.pr = argv[++i];
    else if (arg === '--spec' && argv[i + 1]) opts.spec = argv[++i];
    else if (arg === '--issue' && argv[i + 1]) opts.issue = argv[++i];
    else if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg === '--max-diff-chars' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 0) opts.maxDiffChars = Math.floor(n);
    }
    else if (arg === '--no-function-context') opts.functionContext = false;
    else if (arg === '--full-stdout') opts.fullStdout = true;
    else if (arg === '--skip-opengrep') opts.skipOpengrep = true;
    else if (arg === '--skip-trivy') opts.skipTrivy = true;
    else if (arg === '--skip-compiler-check') opts.skipCompilerCheck = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
  }
  if (opts.range && !opts.modeExplicit) {
    opts.mode = 'range';
  }
  return opts;
}

function validateGitRefLike(value, label) {
  if (!value || typeof value !== 'string') return `${label} must be a non-empty string.`;
  if (value.startsWith('-')) return `${label} must not start with '-' (flag injection blocked).`;
  if (/[\0\r\n]/.test(value)) return `${label} contains illegal control characters.`;
  return null;
}

function validatePrNumber(value) {
  if (!value || !/^\d+$/.test(String(value))) {
    return '--pr must be a positive integer PR number (flag injection blocked).';
  }
  return null;
}

export function validateGhIssueNumber(value) {
  if (!value || !/^\d+$/.test(String(value))) {
    return '--issue must be a positive integer GitHub issue number (flag injection blocked).';
  }
  return null;
}

function dirHasExe(dirPath) {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return entries.some((e) => e.isFile() && /\.exe$/i.test(e.name));
  } catch {
    return false;
  }
}

function getEnvVarCI(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined) return env[key];
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && v !== undefined) return v;
  }
  return undefined;
}

export function buildAugmentedEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  const sep = process.platform === 'win32' ? ';' : ':';
  const existing = (getEnvVarCI(env, 'PATH') || '').split(sep).filter(Boolean);
  const extra = [...KNOWN_TOOL_DIRS];

  const userProfile = getEnvVarCI(env, 'USERPROFILE') || getEnvVarCI(env, 'HOME');
  if (userProfile) {
    extra.push(path.join(userProfile, '.cargo', 'bin'));
  }
  const appData = getEnvVarCI(env, 'APPDATA');
  if (process.platform === 'win32' && appData) {
    extra.push(path.join(appData, 'npm'));
  }

  // Discover WinGet Links and Package directories (including 1-level nested binary subdirs)
  const localAppData = getEnvVarCI(env, 'LOCALAPPDATA');
  if (localAppData) {
    const wingetLinks = path.join(localAppData, 'Microsoft', 'WinGet', 'Links');
    if (fs.existsSync(wingetLinks)) extra.push(wingetLinks);
    const wingetPkgs = path.join(localAppData, 'Microsoft', 'WinGet', 'Packages');
    if (fs.existsSync(wingetPkgs)) {
      try {
        for (const entry of fs.readdirSync(wingetPkgs, { withFileTypes: true })) {
          if (entry.isDirectory() && WINGET_PKG_PATTERN.test(entry.name)) {
            const pkgDir = path.join(wingetPkgs, entry.name);
            extra.push(pkgDir);
            try {
              for (const sub of fs.readdirSync(pkgDir, { withFileTypes: true })) {
                if (sub.isDirectory()) {
                  const subDir = path.join(pkgDir, sub.name);
                  if (dirHasExe(subDir)) {
                    extra.push(subDir);
                  }
                }
              }
            } catch {
              // Ignore nested listing errors
            }
          }
        }
      } catch {
        // Ignore directory listing errors
      }
    }
  }

  const merged = [];
  const seen = new Set();
  for (const dir of [...existing, ...extra]) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const norm = dir.toLowerCase();
    if (!seen.has(norm) && fs.existsSync(dir)) {
      seen.add(norm);
      merged.push(dir);
    }
  }
  const finalPath = merged.join(sep);
  env.Path = finalPath;
  env.PATH = finalPath;
  env.GIT_NO_LAZY_FETCH = '1';
  return env;
}

/**
 * Resolves an executable strictly from absolute directories in trusted PATH.
 * Never resolves relative to CWD/repoDir (prevents Windows CWD binary hijacking).
 */
export function resolveTrustedExecutable(cmdName, env) {
  if (path.isAbsolute(cmdName)) {
    try {
      return fs.statSync(cmdName).isFile() ? cmdName : null;
    } catch {
      return null;
    }
  }
  const sep = process.platform === 'win32' ? ';' : ':';
  const dirs = (env.Path || env.PATH || '').split(sep).filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe'] : [''];

  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `${cmdName}${ext}`);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Continue searching
      }
    }
  }
  return null;
}

function runCmd(absCmd, args, { cwd, env, timeoutMs = 60000 } = {}) {
  const start = Date.now();
  if (!absCmd || !path.isAbsolute(absCmd)) {
    return {
      ok: false,
      status: null,
      stdout: '',
      stderr: '',
      error: `Refusing to execute non-absolute binary path: ${absCmd}`,
      durationMs: 0,
    };
  }
  const res = spawnSync(absCmd, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 25 * 1024 * 1024,
    timeout: timeoutMs,
    windowsHide: true,
    shell: false,
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    error: res.error ? res.error.message : null,
    durationMs: Date.now() - start,
  };
}

function discoverTool(cmdName, versionArg, env) {
  const bin = resolveTrustedExecutable(cmdName, env);
  if (!bin) {
    return { available: false, version: null, bin: null };
  }
  const res = runCmd(bin, [versionArg], { cwd: os.tmpdir(), env, timeoutMs: 8000 });
  return {
    available: !res.error && res.status === 0,
    version: (res.stdout || res.stderr || '').split(/\r?\n/)[0]?.trim() || null,
    bin,
  };
}

function discoverToolFast(cmdName, env) {
  const bin = resolveTrustedExecutable(cmdName, env);
  return { available: Boolean(bin), version: null, bin };
}

function isRegularNonSymlinkFile(absPath) {
  try {
    return fs.lstatSync(absPath).isFile();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Untrusted Repo Git Config Preflight
// ---------------------------------------------------------------------------

function isUncPath(p) {
  return /^[/\\]{2}/.test(String(p || ''));
}

function canonicalPathLower(p) {
  try {
    return fs.realpathSync(p).toLowerCase();
  } catch {
    return path.resolve(p).toLowerCase();
  }
}

function findGitRootDir(startDir) {
  let cur = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function resolveGitDirSafe(repoRoot) {
  const dotGit = path.join(repoRoot, '.git');
  try {
    const st = fs.lstatSync(dotGit);
    if (st.isDirectory()) return { ok: true, gitDir: dotGit };
    if (st.isFile()) {
      if (st.size > 4096) return { ok: false, reason: 'oversized .git file pointer' };
      const text = fs.readFileSync(dotGit, 'utf8');
      const m = /^gitdir:\s*(.+)$/im.exec(text.trim());
      if (!m) return { ok: false, reason: 'invalid .git file pointer' };
      const rawTarget = m[1].trim();
      if (isUncPath(rawTarget)) return { ok: false, reason: 'UNC gitdir pointer rejected' };
      const resolved = path.resolve(repoRoot, rawTarget);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
        return { ok: false, reason: 'unresolvable .git gitdir target' };
      }
      return { ok: true, gitDir: resolved };
    }
  } catch {
    return { ok: false, reason: 'unreadable .git entry' };
  }
  return { ok: false, reason: 'unsupported .git entry type' };
}

function auditGitConfigRecursive(gitExe, env, configPath, gitDir, repoRoot, depth, visited) {
  if (depth > MAX_INCLUDE_DEPTH) {
    return { ok: false, reason: 'repo-local git [include] depth limit exceeded' };
  }
  let st;
  try {
    st = fs.statSync(configPath);
  } catch {
    return { ok: true };
  }
  if (!st.isFile()) return { ok: false, reason: 'non-file git config entry' };
  if (st.size > MAX_GIT_CONFIG_BYTES) {
    return { ok: false, reason: 'oversized repo-local git config rejected' };
  }

  const keyPath = canonicalPathLower(configPath);
  if (visited.has(keyPath)) return { ok: true };
  visited.add(keyPath);

  const res = runCmd(
    gitExe,
    ['--no-pager', 'config', '--no-includes', '--file', configPath, '--null', '--list'],
    { cwd: path.dirname(gitExe), env, timeoutMs: 2500 }
  );
  if (!res.ok) {
    return { ok: false, reason: 'unparseable repo-local git config rejected' };
  }

  const pendingIncludes = [];
  for (const entry of (res.stdout || '').split('\0')) {
    if (!entry) continue;
    const nl = entry.indexOf('\n');
    const keyLower = (nl === -1 ? entry : entry.slice(0, nl)).toLowerCase();
    const val = nl === -1 ? '' : entry.slice(nl + 1);

    if (keyLower.startsWith('includeif.')) {
      return { ok: false, reason: 'repo-local git [includeIf] rejected' };
    }
    if (keyLower === 'include.path') {
      if (!val || isUncPath(val) || val.startsWith('~')) {
        return { ok: false, reason: 'repo-local git [include] unsafe path rejected' };
      }
      pendingIncludes.push(path.resolve(path.dirname(configPath), val));
      continue;
    }
    if (/^filter\..*\.(clean|smudge|process)$/.test(keyLower)) {
      return { ok: false, reason: 'repo-local git filter config rejected' };
    }
    if (keyLower === 'core.fsmonitor' || keyLower === 'diff.external' || /^diff\..*\.(textconv|command)$/.test(keyLower)) {
      return { ok: false, reason: `repo-local ${keyLower} command execution config rejected` };
    }
    if (keyLower === 'core.worktree') {
      if (!val || isUncPath(val)) {
        return { ok: false, reason: 'repo-local core.worktree UNC/empty path rejected' };
      }
      const resolvedWt = path.resolve(gitDir, val);
      if (canonicalPathLower(resolvedWt) !== canonicalPathLower(repoRoot)) {
        return { ok: false, reason: 'repo-local core.worktree points outside workspace' };
      }
      continue;
    }
    if ((keyLower === 'core.excludesfile' || keyLower === 'core.attributesfile') && isUncPath(val)) {
      return { ok: false, reason: `repo-local ${keyLower} UNC path rejected` };
    }
  }

  for (const incPath of pendingIncludes) {
    const incRes = auditGitConfigRecursive(gitExe, env, incPath, gitDir, repoRoot, depth + 1, visited);
    if (!incRes.ok) return incRes;
  }
  return { ok: true };
}

function checkRepoGitSafety(gitExe, repoDir, env) {
  const repoRoot = findGitRootDir(repoDir);
  if (!repoRoot) return { ok: false, isGitRepo: false, reason: 'Target directory is not a git repository.' };
  const gitDirRes = resolveGitDirSafe(repoRoot);
  if (!gitDirRes.ok) return { ok: false, isGitRepo: true, reason: gitDirRes.reason };

  const { gitDir } = gitDirRes;
  const candidates = [path.join(gitDir, 'config'), path.join(gitDir, 'config.worktree')];
  const commonDirFile = path.join(gitDir, 'commondir');
  if (fs.existsSync(commonDirFile)) {
    const commonRel = fs.readFileSync(commonDirFile, 'utf8').trim();
    if (!commonRel || isUncPath(commonRel)) {
      return { ok: false, isGitRepo: true, reason: 'unsafe commondir rejected' };
    }
    candidates.push(path.join(path.resolve(gitDir, commonRel), 'config'));
  }

  const visited = new Set();
  for (const cfgPath of candidates) {
    const r = auditGitConfigRecursive(gitExe, env, cfgPath, gitDir, repoRoot, 0, visited);
    if (!r.ok) return { ok: false, isGitRepo: true, reason: r.reason };
  }
  return { ok: true, isGitRepo: true, repoRoot, gitDir };
}

export function detectLanguage(relPath) {
  const lower = relPath.toLowerCase();
  const base = path.basename(lower);
  if (base === 'dockerfile' || base.startsWith('dockerfile.')) return 'dockerfile';
  if (base === 'makefile') return 'makefile';
  const ext = path.extname(lower);
  const map = {
    '.py': 'python',
    '.ts': 'typescript',
    '.tsx': 'typescript',
    '.mts': 'typescript',
    '.cts': 'typescript',
    '.js': 'javascript',
    '.jsx': 'javascript',
    '.mjs': 'javascript',
    '.cjs': 'javascript',
    '.cs': 'csharp',
    '.razor': 'csharp',
    '.cshtml': 'csharp',
    '.go': 'go',
    '.java': 'java',
    '.kt': 'kotlin',
    '.kts': 'kotlin',
    '.rs': 'rust',
    '.php': 'php',
    '.rb': 'ruby',
    '.scala': 'scala',
    '.swift': 'swift',
    '.c': 'c',
    '.h': 'c',
    '.cpp': 'c',
    '.hpp': 'c',
    '.cc': 'c',
    '.sh': 'bash',
    '.bash': 'bash',
    '.tf': 'terraform',
    '.tfvars': 'terraform',
    '.yml': 'yaml',
    '.yaml': 'yaml',
    '.json': 'json',
    '.jsonc': 'json',
    '.css': 'css',
    '.scss': 'css',
    '.html': 'html',
    '.htm': 'html',
    '.sol': 'solidity',
    '.sql': 'sql',
    '.md': 'markdown',
    '.ps1': 'powershell',
  };
  return map[ext] || 'other';
}

export function classifyRiskFlags(relPath) {
  const norm = relPath.replace(/\\/g, '/').toLowerCase();
  const base = path.basename(norm);
  const flags = [];

  if (/(^|\/)(auth|login|oauth|jwt|token|session|crypto|secret|perm|rbac|acl|security|middleware|policy|guard|sanitiz|payment|billing|webhook)/.test(norm)) {
    flags.push('security_sensitive_path');
  }
  if (/^(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|poetry\.lock|uv\.lock|requirements.*\.txt|cargo\.toml|cargo\.lock|go\.mod|go\.sum|pom\.xml|build\.gradle(\.kts)?|gemfile\.lock|composer\.lock|packages\.lock\.json)$/.test(base) || base.endsWith('.csproj')) {
    flags.push('dependency_manifest');
  }
  if (/^(dockerfile(\..+)?|docker-compose.*\.(yml|yaml)|.*\.tf|.*\.tfvars|.*\.bicep)$/.test(base) || /(^|\/)(\.github\/(workflows|actions)|k8s|kubernetes|helm|terraform|infra)\//.test(norm) || /(^|\/)\.github\/dependabot\.ya?ml$/.test(norm)) {
    flags.push('iac_or_container');
  }
  if (base.endsWith('.sql') || /(^|\/)(migrations?|alembic|flyway)\//.test(norm) || norm.endsWith('prisma/schema.prisma')) {
    flags.push('sql_or_migration');
  }
  if (/(^|\/)(__tests__|tests?|specs?)\//.test(norm) || /\.(test|spec)\.[^.]+$/.test(base) || /_test\.[^.]+$/.test(base)) {
    flags.push('is_test_file');
  }
  return flags;
}

export function resolveOpengrepRulesRoot(
  env = process.env,
  { kitRoot = KIT_ROOT, homeDir = os.homedir(), dotEnv = null } = {},
) {
  const fromEnv = getEnvVarCI(env, 'OPENGREP_RULES_DIR');
  if (typeof fromEnv === 'string' && fromEnv.trim()) {
    return path.resolve(fromEnv.trim());
  }
  const fileEnv = dotEnv ?? loadDotEnvFile(path.join(kitRoot, '.env'));
  const fromDotEnv = getEnvVarCI(fileEnv, 'OPENGREP_RULES_DIR');
  if (typeof fromDotEnv === 'string' && fromDotEnv.trim()) {
    return path.resolve(fromDotEnv.trim());
  }
  const candidates = [
    ...(process.platform === 'win32' ? ['D:\\Development\\opengrep-rules'] : []),
    path.join(homeDir, 'opengrep-rules'),
    path.join(homeDir, '.opengrep-rules'),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return path.join(homeDir, 'opengrep-rules');
}

export function findSecurityRuleDirs(languages, rulesRoot = resolveOpengrepRulesRoot()) {
  if (!rulesRoot || !fs.existsSync(rulesRoot)) return [];
  const langsToCheck = new Set();
  for (const lang of languages) {
    if (lang === 'typescript') {
      langsToCheck.add('typescript');
      langsToCheck.add('javascript');
    } else if (lang !== 'other' && lang !== 'markdown' && lang !== 'sql' && lang !== 'powershell' && lang !== 'makefile') {
      langsToCheck.add(lang);
    }
  }

  const dirs = [];
  function walk(dir, depth) {
    if (depth > 2) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (entry.name === 'security') {
        dirs.push(full);
      } else {
        walk(full, depth + 1);
      }
    }
  }

  for (const lang of langsToCheck) {
    const langRoot = path.join(rulesRoot, lang);
    if (fs.existsSync(langRoot)) walk(langRoot, 0);
  }
  return dirs.sort();
}

function detectBaseBranch(gitExe, repoDir, env) {
  for (const candidate of ['origin/main', 'main', 'origin/master', 'master']) {
    const check = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'rev-parse', '--verify', '--quiet', candidate], { cwd: repoDir, env });
    if (check.ok) return candidate;
  }
  return 'HEAD~1';
}

export function normalizeRelPath(p) {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

function unquoteDiffPath(raw) {
  const s = raw.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function parsePlusPlusPlusPath(line) {
  const raw = unquoteDiffPath(line.slice(4));
  if (raw === '/dev/null') return null;
  if (raw.startsWith('b/')) return normalizeRelPath(raw.slice(2));
  return normalizeRelPath(raw);
}

function coalesceRanges(ranges) {
  if (!ranges || ranges.length === 0) return [];
  const sorted = ranges
    .filter((r) => Array.isArray(r) && Number.isFinite(r[0]) && Number.isFinite(r[1]))
    .map(([s, e]) => [Math.min(s, e), Math.max(s, e)])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (sorted.length === 0) return [];
  const merged = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = sorted[i];
    if (cur[0] <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], cur[1]);
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/**
 * Parses unified diff text into exact changed line ranges in the new file per relative path.
 * Uses exact hunk line-count tracking (`remainingOld` / `remainingNew`) so added lines starting
 * with `++ ` (rendered as `+++ ...`) or `@@ ` inside a hunk NEVER corrupt file/hunk state.
 */
export function parseChangedLineRanges(diffText, { isZeroContext = false } = {}) {
  const rawMap = new Map();
  if (!diffText) return new Map();

  const addRange = (file, start, end) => {
    if (!file) return;
    if (!rawMap.has(file)) rawMap.set(file, []);
    rawMap.get(file).push([Math.max(1, start), Math.max(1, end)]);
  };

  let currentFile = null;
  let inHunk = false;
  let remainingOld = 0;
  let remainingNew = 0;
  let newLineNo = 0;
  let sawDeleteWithoutAdd = false;

  for (const line of diffText.split(/\r?\n/)) {
    if (inHunk) {
      if (line.startsWith('\\')) {
        // "\ No newline at end of file" does not consume old/new line counts
        continue;
      }
      if (line.startsWith('+')) {
        remainingNew -= 1;
        newLineNo += 1;
        if (!isZeroContext && currentFile) {
          addRange(currentFile, newLineNo, newLineNo);
        }
        sawDeleteWithoutAdd = false;
      } else if (line.startsWith('-')) {
        remainingOld -= 1;
        if (!isZeroContext) sawDeleteWithoutAdd = true;
      } else if (line.startsWith(' ')) {
        remainingOld -= 1;
        remainingNew -= 1;
        if (!isZeroContext && sawDeleteWithoutAdd && currentFile) {
          addRange(currentFile, Math.max(1, newLineNo + 1), Math.max(1, newLineNo + 1));
          sawDeleteWithoutAdd = false;
        }
        newLineNo += 1;
      } else {
        // Unexpected non-hunk line terminates hunk defensively
        inHunk = false;
      }

      if (inHunk && remainingOld <= 0 && remainingNew <= 0) {
        if (!isZeroContext && sawDeleteWithoutAdd && currentFile) {
          addRange(currentFile, Math.max(1, newLineNo + 1), Math.max(1, newLineNo + 1));
          sawDeleteWithoutAdd = false;
        }
        inHunk = false;
      }
      if (inHunk || line.startsWith('+') || line.startsWith('-') || line.startsWith(' ')) {
        continue;
      }
    }

    if (line.startsWith('diff --git ')) {
      currentFile = null;
      inHunk = false;
      sawDeleteWithoutAdd = false;
      continue;
    }
    if (line.startsWith('+++ ')) {
      currentFile = parsePlusPlusPlusPath(line);
      inHunk = false;
      newLineNo = 0;
      sawDeleteWithoutAdd = false;
      continue;
    }
    if (line.startsWith('@@ ')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!m || !currentFile) {
        inHunk = false;
        continue;
      }
      const oldCount = m[2] === undefined ? 1 : Number(m[2]);
      const newStart = Number(m[3]);
      const newCount = m[4] === undefined ? 1 : Number(m[4]);
      remainingOld = oldCount;
      remainingNew = newCount;
      inHunk = oldCount > 0 || newCount > 0;
      newLineNo = newStart - 1;
      sawDeleteWithoutAdd = false;
      if (isZeroContext) {
        if (newCount > 0) {
          addRange(currentFile, newStart, newStart + newCount - 1);
        } else {
          const anchor = Math.max(1, newStart);
          addRange(currentFile, anchor, anchor);
        }
      }
    }
  }

  if (!isZeroContext && sawDeleteWithoutAdd && currentFile) {
    addRange(currentFile, Math.max(1, newLineNo + 1), Math.max(1, newLineNo + 1));
  }

  const result = new Map();
  for (const [file, ranges] of rawMap.entries()) {
    result.set(file, coalesceRanges(ranges));
  }
  return result;
}

export function parseNameStatus(stdout) {
  const files = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const rawStatus = parts[0]?.trim() || 'M';
    const status = rawStatus[0];
    const relPath = (status === 'R' || status === 'C') ? (parts[2] || parts[1]) : parts[1];
    if (relPath) files.push({ path: normalizeRelPath(relPath), status });
  }
  return files;
}

function countFileLines(absPath) {
  try {
    const stat = fs.lstatSync(absPath);
    if (!stat.isFile()) return null;
    if (stat.size === 0) return 0;
    if (stat.size > MAX_LINE_COUNT_BYTES) return null;
    const buf = fs.readFileSync(absPath);
    if (buf.includes(0)) return null; // binary heuristic
    let count = 1;
    for (let i = 0; i < buf.length; i++) {
      if (buf[i] === 0x0a) count++;
    }
    if (buf[buf.length - 1] === 0x0a) count--;
    return count;
  } catch {
    return null;
  }
}

function runGitDiffWithContext(gitExe, repoDir, diffArgs, { env, functionContext }) {
  const baseFlags = [...GIT_SAFE_PREFIX, 'diff', '--no-ext-diff', '--no-textconv'];
  if (functionContext) {
    const resW = runCmd(gitExe, [...baseFlags, '-W', ...diffArgs], { cwd: repoDir, env });
    if (resW.ok) return { text: resW.stdout, usedFunctionContext: true };
  }
  const resPlain = runCmd(gitExe, [...baseFlags, ...diffArgs], { cwd: repoDir, env });
  return { text: resPlain.stdout, usedFunctionContext: false };
}

function runGitDiffZeroContext(gitExe, repoDir, diffArgs, { env }) {
  const res = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'diff', '--no-ext-diff', '--no-textconv', '-U0', ...diffArgs], { cwd: repoDir, env });
  return res.ok ? res.stdout : '';
}

function detectWorkingTreeSkew(gitExe, repoDir, opts, env) {
  if (opts.mode === 'staged') {
    const unstaged = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'diff', '--name-only'], { cwd: repoDir, env });
    if (unstaged.ok && unstaged.stdout.trim()) {
      return 'staged_mode_with_unstaged_working_tree_changes';
    }
  } else if (opts.mode === 'range' && opts.range) {
    const parts = opts.range.split(/\.{2,3}/);
    const rightRef = parts.length === 2 && parts[1] ? parts[1] : 'HEAD';
    const rightSha = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'rev-parse', '--verify', rightRef], { cwd: repoDir, env });
    const headSha = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'rev-parse', '--verify', 'HEAD'], { cwd: repoDir, env });
    if (rightSha.ok && headSha.ok && rightSha.stdout.trim() !== headSha.stdout.trim()) {
      return `range_end_ref_${rightRef}_differs_from_HEAD_working_tree`;
    }
  }
  return null;
}

function collectGitScope(repoDir, opts, env, tools) {
  const gitExe = tools.git?.bin;
  if (!gitExe) {
    return { isGitRepo: false, error: 'git executable not found in trusted PATH.' };
  }

  const safety = checkRepoGitSafety(gitExe, repoDir, env);
  if (!safety.ok) {
    return { isGitRepo: safety.isGitRepo, error: `Git safety preflight rejected repository: ${safety.reason}` };
  }

  const workRoot = safety.repoRoot || repoDir;
  const inside = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'rev-parse', '--is-inside-work-tree'], { cwd: workRoot, env });
  if (!inside.ok) {
    return { isGitRepo: false, error: 'Target directory is not a git repository.' };
  }

  const branch = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'rev-parse', '--abbrev-ref', 'HEAD'], { cwd: workRoot, env }).stdout.trim() || 'HEAD';
  const head = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'rev-parse', '--short', 'HEAD'], { cwd: workRoot, env });
  const hasHead = head.ok;

  let changedFiles = [];
  let diffStat = '';
  let diffText = '';
  let usedFunctionContext = false;
  let changedLineRanges = new Map();
  let prMeta = null;
  let baseRef = null;
  let rangeSpec = null;

  if (opts.mode === 'pr') {
    const prErr = validatePrNumber(opts.pr);
    if (prErr) return { isGitRepo: true, error: prErr };
    const ghExe = tools.gh?.bin;
    if (!ghExe) return { isGitRepo: true, error: 'gh executable not found in trusted PATH.' };

    const view = runCmd(
      ghExe,
      ['pr', 'view', String(opts.pr), '--json', 'number,title,body,author,baseRefName,headRefName,files,url,state,additions,deletions'],
      { cwd: workRoot, env, timeoutMs: 30000 }
    );
    if (!view.ok) {
      return { isGitRepo: true, error: `gh pr view failed: ${(view.stderr || view.error || '').trim()}` };
    }
    try {
      prMeta = JSON.parse(view.stdout);
    } catch (e) {
      return { isGitRepo: true, error: `Failed to parse gh pr view JSON: ${e.message}` };
    }
    baseRef = prMeta.baseRefName;
    changedFiles = (prMeta.files || []).map((f) => ({
      path: normalizeRelPath(f.path),
      status: f.changeType ? String(f.changeType)[0] : 'M',
      additions: f.additions,
      deletions: f.deletions,
    }));
    const prDiff = runCmd(ghExe, ['pr', 'diff', String(opts.pr)], { cwd: workRoot, env, timeoutMs: 30000 });
    if (!prDiff.ok) {
      return { isGitRepo: true, error: `gh pr diff failed: ${(prDiff.stderr || prDiff.error || '').trim()}` };
    }
    diffText = prDiff.stdout;
    diffStat = `${changedFiles.length} file(s), +${prMeta.additions ?? '?'}/-${prMeta.deletions ?? '?'}`;
    changedLineRanges = parseChangedLineRanges(diffText, { isZeroContext: false });
  } else if (opts.mode === 'range') {
    if (!opts.range) {
      return { isGitRepo: true, error: '--range <A>..<B> is required when --mode range is used.' };
    }
    const refErr = validateGitRefLike(opts.range, '--range');
    if (refErr) return { isGitRepo: true, error: refErr };
    rangeSpec = opts.range;
    const nsRes = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'diff', '--no-ext-diff', '--name-status', rangeSpec, '--'], { cwd: workRoot, env });
    if (!nsRes.ok) {
      return { isGitRepo: true, error: `git diff --name-status ${rangeSpec} failed: ${(nsRes.stderr || nsRes.error || '').trim()}` };
    }
    changedFiles = parseNameStatus(nsRes.stdout);
    diffStat = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'diff', '--no-ext-diff', '--stat', rangeSpec, '--'], { cwd: workRoot, env }).stdout.trim();
    const diffRes = runGitDiffWithContext(gitExe, workRoot, [rangeSpec, '--'], { env, functionContext: opts.functionContext });
    diffText = diffRes.text;
    usedFunctionContext = diffRes.usedFunctionContext;
    const u0 = runGitDiffZeroContext(gitExe, workRoot, [rangeSpec, '--'], { env });
    changedLineRanges = parseChangedLineRanges(u0, { isZeroContext: true });
  } else if (opts.mode === 'staged') {
    changedFiles = parseNameStatus(runCmd(gitExe, [...GIT_SAFE_PREFIX, 'diff', '--no-ext-diff', '--cached', '--name-status'], { cwd: workRoot, env }).stdout);
    diffStat = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'diff', '--no-ext-diff', '--cached', '--stat'], { cwd: workRoot, env }).stdout.trim();
    const diffRes = runGitDiffWithContext(gitExe, workRoot, ['--cached'], { env, functionContext: opts.functionContext });
    diffText = diffRes.text;
    usedFunctionContext = diffRes.usedFunctionContext;
    const u0 = runGitDiffZeroContext(gitExe, workRoot, ['--cached'], { env });
    changedLineRanges = parseChangedLineRanges(u0, { isZeroContext: true });
  } else if (opts.mode === 'branch') {
    baseRef = opts.base || detectBaseBranch(gitExe, workRoot, env);
    const refErr = validateGitRefLike(baseRef, '--base');
    if (refErr) return { isGitRepo: true, error: refErr };
    const spec = `${baseRef}...HEAD`;
    const nsRes = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'diff', '--no-ext-diff', '--name-status', spec, '--'], { cwd: workRoot, env });
    if (!nsRes.ok) {
      return { isGitRepo: true, error: `git diff --name-status ${spec} failed: ${(nsRes.stderr || nsRes.error || '').trim()}` };
    }
    changedFiles = parseNameStatus(nsRes.stdout);
    diffStat = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'diff', '--no-ext-diff', '--stat', spec, '--'], { cwd: workRoot, env }).stdout.trim();
    const diffRes = runGitDiffWithContext(gitExe, workRoot, [spec, '--'], { env, functionContext: opts.functionContext });
    diffText = diffRes.text;
    usedFunctionContext = diffRes.usedFunctionContext;
    const u0 = runGitDiffZeroContext(gitExe, workRoot, [spec, '--'], { env });
    changedLineRanges = parseChangedLineRanges(u0, { isZeroContext: true });
  } else {
    // working mode: staged + unstaged relative to HEAD (if exists) + untracked non-ignored files
    const seen = new Map();
    if (hasHead) {
      for (const f of parseNameStatus(runCmd(gitExe, [...GIT_SAFE_PREFIX, 'diff', '--no-ext-diff', 'HEAD', '--name-status'], { cwd: workRoot, env }).stdout)) {
        seen.set(f.path, f);
      }
      diffStat = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'diff', '--no-ext-diff', 'HEAD', '--stat'], { cwd: workRoot, env }).stdout.trim();
      const diffRes = runGitDiffWithContext(gitExe, workRoot, ['HEAD'], { env, functionContext: opts.functionContext });
      diffText = diffRes.text;
      usedFunctionContext = diffRes.usedFunctionContext;
      const u0 = runGitDiffZeroContext(gitExe, workRoot, ['HEAD'], { env });
      changedLineRanges = parseChangedLineRanges(u0, { isZeroContext: true });
    } else {
      for (const f of parseNameStatus(runCmd(gitExe, [...GIT_SAFE_PREFIX, 'diff', '--no-ext-diff', '--cached', '--name-status'], { cwd: workRoot, env }).stdout)) {
        seen.set(f.path, f);
      }
      diffStat = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'diff', '--no-ext-diff', '--cached', '--stat'], { cwd: workRoot, env }).stdout.trim();
      const diffRes = runGitDiffWithContext(gitExe, workRoot, ['--cached'], { env, functionContext: opts.functionContext });
      diffText = diffRes.text;
      usedFunctionContext = diffRes.usedFunctionContext;
      const u0 = runGitDiffZeroContext(gitExe, workRoot, ['--cached'], { env });
      changedLineRanges = parseChangedLineRanges(u0, { isZeroContext: true });
    }
    const untracked = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'ls-files', '--others', '--exclude-standard'], { cwd: workRoot, env }).stdout;
    const untrackedDiffParts = [];
    for (const line of untracked.split(/\r?\n/)) {
      const p = normalizeRelPath(line);
      if (p && !seen.has(p)) {
        seen.set(p, { path: p, status: 'A' });
        const abs = path.join(workRoot, p);
        try {
          // Reject symlinks (use lstatSync) so untracked symlinks cannot exfiltrate host files
          const stat = fs.lstatSync(abs);
          if (stat.isFile()) {
            const lc = countFileLines(abs);
            if (lc && lc > 0) {
              changedLineRanges.set(p, [[1, lc]]);
            }
            if (stat.size <= 32768) {
              const buf = fs.readFileSync(abs);
              if (!buf.includes(0)) {
                const lines = buf.toString('utf8').split(/\r?\n/);
                untrackedDiffParts.push(
                  `diff --git a/${p} b/${p}\nnew file mode 100644\n--- /dev/null\n+++ b/${p}\n@@ -0,0 +1,${lines.length} @@\n` +
                  lines.map((l) => `+${l}`).join('\n')
                );
              }
            }
          }
        } catch {
          // Ignore unreadable or symlinked files
        }
      }
    }
    if (untrackedDiffParts.length > 0) {
      diffText = (diffText ? `${diffText}\n` : '') + untrackedDiffParts.join('\n');
    }
    changedFiles = [...seen.values()];
  }

  const workingTreeSkew = detectWorkingTreeSkew(gitExe, workRoot, opts, env);

  // Enrich each changed file with language, existence (non-symlink), line_count, and risk flags
  const enriched = changedFiles.map((f) => {
    const abs = path.join(workRoot, f.path);
    const exists = isRegularNonSymlinkFile(abs);
    const lineCount = exists ? countFileLines(abs) : null;
    if (f.status === 'A' && exists && !changedLineRanges.has(f.path) && lineCount && lineCount > 0) {
      changedLineRanges.set(f.path, [[1, lineCount]]);
    }
    return {
      ...f,
      exists,
      line_count: lineCount,
      language: detectLanguage(f.path),
      risk_flags: classifyRiskFlags(f.path),
    };
  });

  // Collect recent git log for up to 15 existing changed files (Chesterton's fence)
  const gitHistory = {};
  if (hasHead) {
    for (const f of enriched.filter((x) => x.exists).slice(0, 15)) {
      const log = runCmd(gitExe, [...GIT_SAFE_PREFIX, 'log', '-n', '3', '--oneline', '--', f.path], { cwd: workRoot, env, timeoutMs: 8000 });
      if (log.ok && log.stdout.trim()) {
        gitHistory[f.path] = log.stdout.trim().split(/\r?\n/);
      }
    }
  }

  // Check presence of repo rule files
  const repoRuleFiles = ['AGENTS.md', 'GEMINI.md', '.agents/rules'].filter((p) => fs.existsSync(path.join(workRoot, p)));

  return {
    isGitRepo: true,
    repoRoot: safety.repoRoot,
    branch,
    head: hasHead ? head.stdout.trim() : null,
    baseRef,
    rangeSpec,
    usedFunctionContext,
    workingTreeSkew,
    prMeta,
    repoRuleFiles,
    changedFiles: enriched,
    changedLineRanges,
    diffStat,
    diffText,
    gitHistory,
  };
}

// ---------------------------------------------------------------------------
// Offline Spec (--spec) & Optional GitHub Issue (--issue) Context
// ---------------------------------------------------------------------------

function isInsideCanonicalDir(candidatePath, canonicalRootLower) {
  const resolved = canonicalPathLower(candidatePath);
  if (resolved === canonicalRootLower) return true;
  const prefix = canonicalRootLower.endsWith(path.sep) ? canonicalRootLower : `${canonicalRootLower}${path.sep}`;
  return resolved.startsWith(prefix);
}

function truncateCodePoints(str, maxChars) {
  const chars = Array.from(String(str ?? ''));
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, Math.max(0, maxChars - 3)).join('')}...`;
}

function normalizeSingleLine(value) {
  return String(value ?? '')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    .replace(/\p{Cf}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeMultiline(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, ' ')
    .replace(/\p{Cf}/gu, '')
    .trim();
}

const INLINE_SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g,
  /\b(AKIA|ASIA|AIDA|AROA)[0-9A-Z]{16}\b/g,
  /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bsk-(?:proj-|ant-api\d+-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{24,}={0,2}\b/gi,
];

function redactInlineSecrets(text) {
  if (!text) return '';
  let out = String(text);
  for (const re of INLINE_SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED_SECRET]');
  }
  return out;
}

export function collectSpecContext(repoRoot, specPath, { baseDir = repoRoot } = {}) {
  if (!specPath) return null;
  if (typeof specPath !== 'string' || /[\0\r\n]/.test(specPath) || isUncPath(specPath)) {
    return { status: 'error', path: String(specPath), reason: 'invalid --spec path' };
  }
  const absRepo = canonicalPathLower(repoRoot);
  let absSpec;
  if (path.isAbsolute(specPath)) {
    absSpec = path.resolve(specPath);
  } else {
    const fromBase = path.resolve(baseDir, specPath);
    const fromRoot = path.resolve(repoRoot, specPath);
    if (isInsideCanonicalDir(fromBase, absRepo) && fs.existsSync(fromBase)) {
      absSpec = fromBase;
    } else if (isInsideCanonicalDir(fromRoot, absRepo) && fs.existsSync(fromRoot)) {
      absSpec = fromRoot;
    } else {
      absSpec = fromBase;
    }
  }
  if (!isInsideCanonicalDir(absSpec, absRepo)) {
    return { status: 'error', path: specPath, reason: '--spec path must stay inside repository root' };
  }
  try {
    const st = fs.lstatSync(absSpec);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { status: 'error', path: specPath, reason: 'non-regular or symlinked --spec file rejected' };
    }
    const fd = fs.openSync(absSpec, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, SPEC_MAX_BYTES));
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      const raw = buf.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '');
      const content = truncateCodePoints(redactInlineSecrets(normalizeMultiline(raw)), SPEC_MAX_CHARS);
      return {
        status: 'ok',
        path: normalizeRelPath(path.relative(repoRoot, absSpec)),
        truncated: st.size > SPEC_MAX_BYTES || content.length >= SPEC_MAX_CHARS,
        content,
      };
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    return { status: 'error', path: specPath, reason: normalizeSingleLine(err.message) };
  }
}

export function collectGhIssueContext(repoDir, issueArg, env, ghExe) {
  if (issueArg === null || issueArg === undefined) return null;
  const err = validateGhIssueNumber(issueArg);
  if (err) {
    return { status: 'error', reason: err };
  }
  const num = Number(issueArg);
  if (!ghExe) {
    return { status: 'unavailable', number: num, note: 'gh CLI unavailable; --issue ignored' };
  }
  const res = runCmd(ghExe, ['issue', 'view', String(num), '--json', 'number,title,body,url'], {
    cwd: repoDir,
    env,
    timeoutMs: 6000,
  });
  if (!res.ok) {
    return { status: 'unavailable', number: num, note: 'gh issue view unavailable or unauthenticated; --issue ignored' };
  }
  try {
    const parsed = JSON.parse(res.stdout);
    return {
      status: 'ok',
      number: parsed.number ?? num,
      title: truncateCodePoints(redactInlineSecrets(normalizeSingleLine(parsed.title ?? '')), ISSUE_TITLE_MAX_CHARS),
      body: truncateCodePoints(redactInlineSecrets(normalizeMultiline(parsed.body ?? '')), ISSUE_BODY_MAX_CHARS),
      url: normalizeSingleLine(parsed.url ?? ''),
    };
  } catch {
    return { status: 'unavailable', number: num, note: 'failed to parse gh issue view JSON; --issue ignored' };
  }
}

/**
 * Partition Opengrep findings into `in_diff` (overlapping changed line ranges ± tolerance,
 * capped at `maxPerRule` detailed entries per `rule_id`) and `pre_existing_summary`.
 */
export function partitionOpengrepFindings(
  findings,
  changedLineRanges,
  changedFiles = [],
  { tolerance = DIFF_LINE_TOLERANCE, maxPerRule = MAX_OPENGREP_PER_RULE } = {}
) {
  const addedFiles = new Set(
    changedFiles.filter((f) => f.status === 'A').map((f) => normalizeRelPath(f.path))
  );

  const inDiffAll = [];
  const preExistingByRule = new Map();
  let preExistingTotal = 0;

  for (const finding of findings || []) {
    const normPath = normalizeRelPath(finding.path);
    const fStart = finding.start_line;
    const fEnd = finding.end_line ?? fStart;
    const ranges = changedLineRanges instanceof Map ? changedLineRanges.get(normPath) : changedLineRanges?.[normPath];

    let overlaps = false;
    if (ranges && ranges.length > 0 && typeof fStart === 'number') {
      for (const [rStart, rEnd] of ranges) {
        if (fStart <= rEnd + tolerance && fEnd >= rStart - tolerance) {
          overlaps = true;
          break;
        }
      }
    } else if ((!ranges || ranges.length === 0) && addedFiles.has(normPath)) {
      overlaps = true;
    }

    if (overlaps) {
      inDiffAll.push({ ...finding, path: normPath });
    } else {
      preExistingTotal += 1;
      const ruleId = finding.rule_id || 'unknown';
      preExistingByRule.set(ruleId, (preExistingByRule.get(ruleId) || 0) + 1);
    }
  }

  // Cap in_diff at maxPerRule detailed findings per rule_id
  const inDiff = [];
  const countByRule = new Map();
  const truncatedRules = {};
  for (const finding of inDiffAll) {
    const ruleId = finding.rule_id || 'unknown';
    const seen = countByRule.get(ruleId) || 0;
    countByRule.set(ruleId, seen + 1);
    if (seen < maxPerRule) {
      inDiff.push(finding);
    } else {
      truncatedRules[ruleId] = (truncatedRules[ruleId] || 0) + 1;
    }
  }

  const sortedPreExistingByRule = {};
  for (const [rule, count] of [...preExistingByRule.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
    sortedPreExistingByRule[rule] = count;
  }

  return {
    in_diff_count: inDiffAll.length,
    in_diff: inDiff,
    truncated_rules: truncatedRules,
    pre_existing_summary: {
      total: preExistingTotal,
      by_rule: sortedPreExistingByRule,
    },
  };
}

function runOpengrep(opengrepExe, repoDir, changedFiles, changedLineRanges, env, rulesRoot = resolveOpengrepRulesRoot(env)) {
  const existingFiles = changedFiles.filter((f) => f.exists && f.status !== 'D').slice(0, 50);
  if (existingFiles.length === 0) {
    return {
      status: 'skipped',
      reason: 'no existing changed files to scan',
      in_diff_count: 0,
      in_diff: [],
      truncated_rules: {},
      pre_existing_summary: { total: 0, by_rule: {} },
    };
  }
  const languages = [...new Set(existingFiles.map((f) => f.language))];
  const ruleDirs = findSecurityRuleDirs(languages, rulesRoot);
  if (ruleDirs.length === 0) {
    return {
      status: 'skipped',
      reason: `no matching security rule directories for languages: ${languages.join(', ')}`,
      in_diff_count: 0,
      in_diff: [],
      truncated_rules: {},
      pre_existing_summary: { total: 0, by_rule: {} },
    };
  }

  const args = ['scan', '--quiet', '--json'];
  for (const dir of ruleDirs) {
    args.push('--config', dir);
  }
  // End-of-options separator prevents dash-prefixed filenames from injecting opengrep CLI flags
  args.push('--');
  for (const f of existingFiles) {
    args.push(f.path);
  }

  const res = runCmd(opengrepExe, args, { cwd: repoDir, env, timeoutMs: 120000 });
  if (res.error) {
    return {
      status: 'error',
      error: res.error,
      in_diff_count: 0,
      in_diff: [],
      truncated_rules: {},
      pre_existing_summary: { total: 0, by_rule: {} },
    };
  }
  try {
    const parsed = JSON.parse(res.stdout || '{}');
    const rawFindings = (parsed.results || []).map((r) => ({
      rule_id: r.check_id,
      severity: r.extra?.severity || 'UNKNOWN',
      path: normalizeRelPath(r.path || ''),
      start_line: r.start?.line ?? null,
      end_line: r.end?.line ?? null,
      message: r.extra?.message || '',
      cwe: r.extra?.metadata?.cwe || null,
      owasp: r.extra?.metadata?.owasp || null,
    }));
    const partitioned = partitionOpengrepFindings(rawFindings, changedLineRanges, changedFiles);
    return {
      status: 'ok',
      duration_ms: res.durationMs,
      rule_dirs_used: ruleDirs.length,
      files_scanned: existingFiles.length,
      errors_count: (parsed.errors || []).length,
      ...partitioned,
    };
  } catch (e) {
    return {
      status: 'parse_error',
      exit_code: res.status,
      error: e.message,
      stderr_snippet: (res.stderr || '').slice(0, 500),
      in_diff_count: 0,
      in_diff: [],
      truncated_rules: {},
      pre_existing_summary: { total: 0, by_rule: {} },
    };
  }
}

export function parseCtagsJsonOutput(stdout, { maxSymbols = OUTLINE_MAX_SYMBOLS_PER_FILE } = {}) {
  const all = [];
  for (const line of (stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj._type !== 'tag') continue;
      all.push({
        kind: obj.kind || 'symbol',
        name: obj.name || '',
        scope: obj.scope || null,
        line: typeof obj.line === 'number' ? obj.line : null,
        end: typeof obj.end === 'number' ? obj.end : null,
      });
    } catch {
      // Ignore malformed tag line
    }
  }

  const totalSymbols = all.length;
  if (totalSymbols <= maxSymbols) {
    return { total_symbols: totalSymbols, truncated: false, symbols: all };
  }

  // Prioritize structural symbols (functions/methods/types/impls) when capping large files
  const primary = all.filter((s) => HIGH_SIGNAL_CTAGS_KINDS.has(String(s.kind).toLowerCase()));
  let chosen;
  if (primary.length >= maxSymbols) {
    chosen = primary.slice(0, maxSymbols);
  } else {
    const secondary = all.filter((s) => !HIGH_SIGNAL_CTAGS_KINDS.has(String(s.kind).toLowerCase()));
    chosen = [...primary, ...secondary.slice(0, maxSymbols - primary.length)].sort(
      (a, b) => (a.line ?? 0) - (b.line ?? 0)
    );
  }

  return { total_symbols: totalSymbols, truncated: true, symbols: chosen };
}

function collectFileOutlines(ctagsExe, repoDir, changedFiles, env) {
  if (!ctagsExe) return {};
  const candidates = changedFiles
    .filter((f) => f.exists && f.status !== 'D' && typeof f.line_count === 'number' && f.line_count > OUTLINE_MIN_LINES)
    .sort((a, b) => {
      const aTest = a.risk_flags.includes('is_test_file') ? 1 : 0;
      const bTest = b.risk_flags.includes('is_test_file') ? 1 : 0;
      if (aTest !== bTest) return aTest - bTest;
      return (b.line_count || 0) - (a.line_count || 0);
    })
    .slice(0, OUTLINE_MAX_FILES);

  const outlines = {};
  for (const f of candidates) {
    const absPath = path.resolve(repoDir, f.path);
    if (!isRegularNonSymlinkFile(absPath)) continue;
    // --options=NONE + cwd: os.tmpdir() prevents loading untrusted <repo>/.ctags.d/*.ctags
    const res = runCmd(ctagsExe, ['--options=NONE', '--output-format=json', '--fields=+neKS', '--sort=no', absPath], {
      cwd: os.tmpdir(),
      env,
      timeoutMs: 5000,
    });
    if (!res.ok) continue;
    const parsed = parseCtagsJsonOutput(res.stdout, { maxSymbols: OUTLINE_MAX_SYMBOLS_PER_FILE });
    outlines[f.path] = {
      total_lines: f.line_count,
      total_symbols: parsed.total_symbols,
      truncated: parsed.truncated,
      symbols: parsed.symbols,
    };
  }
  return outlines;
}

export function mergeDiffLineSecrets(fileSecrets = [], diffLineSecrets = []) {
  const merged = [...(fileSecrets || [])];
  if (!Array.isArray(diffLineSecrets) || diffLineSecrets.length === 0) {
    return merged;
  }
  const coveredCounts = new Map();
  for (const s of merged) {
    const key = s?.rule_id || '';
    coveredCounts.set(key, (coveredCounts.get(key) || 0) + 1);
  }
  for (const ds of diffLineSecrets) {
    const key = ds?.rule_id || '';
    const remaining = coveredCounts.get(key) || 0;
    if (remaining > 0) {
      coveredCounts.set(key, remaining - 1);
    } else {
      merged.push({
        target: '<diff>',
        ...ds,
      });
    }
  }
  return merged;
}

function runTrivy(trivyExe, repoDir, changedFiles, diffText, env) {
  const existingFiles = changedFiles.filter((f) => f.exists && f.status !== 'D').slice(0, 100);
  if (existingFiles.length === 0 && !diffText) {
    return { status: 'skipped', reason: 'no existing changed files or diff to scan', secrets: [], diff_line_secrets: [], misconfigs: [], vulns: [] };
  }

  const hasManifest = existingFiles.some((f) => f.risk_flags.includes('dependency_manifest'));
  const hasIaC = existingFiles.some((f) => f.risk_flags.includes('iac_or_container'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reviewer-trivy-'));
  const filesMirrorDir = path.join(tmpDir, 'files');
  const diffScanDir = path.join(tmpDir, 'diff');
  fs.mkdirSync(filesMirrorDir, { recursive: true });
  fs.mkdirSync(diffScanDir, { recursive: true });

  const result = {
    status: 'ok',
    files_scanned: existingFiles.length,
    scanners_run: ['secret'],
    secrets: [],
    diff_line_secrets: [],
    misconfigs: [],
    vulns: [],
    notes: [],
  };

  try {
    for (const f of existingFiles) {
      const src = path.join(repoDir, f.path);
      if (!isRegularNonSymlinkFile(src)) continue;
      const dst = path.join(filesMirrorDir, f.path);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }

    // 1a. Secret scan on changed files ONLY (fast, no vuln DB needed)
    if (existingFiles.length > 0) {
      const secretRes = runCmd(trivyExe, ['fs', '--quiet', '--scanners', 'secret', '--format', 'json', filesMirrorDir], { cwd: os.tmpdir(), env, timeoutMs: 60000 });
      if (secretRes.ok && secretRes.stdout.trim()) {
        const parsed = JSON.parse(secretRes.stdout);
        for (const r of parsed.Results || []) {
          for (const s of r.Secrets || []) {
            // STRICT SECRET REDACTION: never include s.Match or s.Code
            result.secrets.push({
              target: normalizeRelPath(r.Target || ''),
              rule_id: s.RuleID,
              category: s.Category,
              severity: s.Severity,
              title: s.Title,
              start_line: s.StartLine,
              end_line: s.EndLine,
              redacted: true,
            });
          }
        }
      } else if (!secretRes.ok) {
        result.notes.push(`trivy secret scan failed: ${(secretRes.stderr || secretRes.error || '').slice(0, 300)}`);
      }
    }

    // 1b. Secret scan on the diff text itself (catches deleted `-` lines, staged-only, and historical --range secrets!)
    if (diffText) {
      const diffFile = path.join(diffScanDir, 'review.diff');
      fs.writeFileSync(diffFile, diffText, { encoding: 'utf8', mode: 0o600 });
      const diffSecretRes = runCmd(trivyExe, ['fs', '--quiet', '--scanners', 'secret', '--format', 'json', diffScanDir], { cwd: os.tmpdir(), env, timeoutMs: 60000 });
      if (diffSecretRes.ok && diffSecretRes.stdout.trim()) {
        const parsed = JSON.parse(diffSecretRes.stdout);
        for (const r of parsed.Results || []) {
          for (const s of r.Secrets || []) {
            result.diff_line_secrets.push({
              rule_id: s.RuleID,
              category: s.Category,
              severity: s.Severity,
              title: s.Title,
              start_line: s.StartLine,
              end_line: s.EndLine,
              redacted: true,
            });
          }
        }
        // Surface uncovered diff-only secrets (e.g. deleted `-` lines or historical refs) even when file secrets also exist
        result.secrets = mergeDiffLineSecrets(result.secrets, result.diff_line_secrets);
      } else if (!diffSecretRes.ok) {
        result.notes.push(`trivy diff secret scan failed: ${(diffSecretRes.stderr || diffSecretRes.error || '').slice(0, 300)}`);
      }
    }

    // 2. IaC / Dockerfile misconfig scan if IaC files changed
    if (hasIaC) {
      result.scanners_run.push('misconfig');
      const cfgRes = runCmd(trivyExe, ['config', '--quiet', '--severity', 'MEDIUM,HIGH,CRITICAL', '--format', 'json', filesMirrorDir], { cwd: os.tmpdir(), env, timeoutMs: 60000 });
      if (cfgRes.ok && cfgRes.stdout.trim()) {
        const parsed = JSON.parse(cfgRes.stdout);
        for (const r of parsed.Results || []) {
          for (const m of r.Misconfigurations || []) {
            if (m.Status === 'FAIL') {
              result.misconfigs.push({
                target: normalizeRelPath(r.Target || ''),
                id: m.ID,
                severity: m.Severity,
                title: m.Title,
                start_line: m.CauseMetadata?.StartLine ?? null,
                end_line: m.CauseMetadata?.EndLine ?? null,
                resolution: m.Resolution || '',
              });
            }
          }
        }
      } else if (!cfgRes.ok) {
        result.notes.push(`trivy config scan failed: ${(cfgRes.stderr || cfgRes.error || '').slice(0, 300)}`);
      }
    }

    // 3. Vulnerability scan on repo when dependency manifests/lockfiles changed
    if (hasManifest) {
      result.scanners_run.push('vuln');
      const vulnRes = runCmd(trivyExe, ['fs', '--quiet', '--scanners', 'vuln', '--severity', 'MEDIUM,HIGH,CRITICAL', '--format', 'json', repoDir], { cwd: os.tmpdir(), env, timeoutMs: 180000 });
      if (vulnRes.ok && vulnRes.stdout.trim()) {
        const parsed = JSON.parse(vulnRes.stdout);
        for (const r of parsed.Results || []) {
          for (const v of r.Vulnerabilities || []) {
            result.vulns.push({
              target: normalizeRelPath(r.Target || ''),
              id: v.VulnerabilityID,
              pkg: v.PkgName,
              installed: v.InstalledVersion,
              fixed: v.FixedVersion || null,
              severity: v.Severity,
              title: v.Title || '',
            });
          }
        }
      } else if (!vulnRes.ok) {
        result.notes.push(`trivy vuln scan failed: ${(vulnRes.stderr || vulnRes.error || '').slice(0, 300)}`);
      }
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }

  return result;
}

/**
 * Redacts Trivy-detected secrets from diffText using BOTH:
 *  - `secrets`: file-based secrets matched via hunk-counted `newLineNo` on `+` and ` ` lines
 *  - `diffLineSecrets`: direct 1-based line numbers in `diffText` (catches `-` deleted lines,
 *    staged-only secrets, and historical `--range` secrets)
 */
export function redactSecretsInDiff(diffText, secrets = [], diffLineSecrets = []) {
  if (!diffText || ((!secrets || secrets.length === 0) && (!diffLineSecrets || diffLineSecrets.length === 0))) {
    return diffText;
  }

  const byFile = new Map();
  for (const s of secrets || []) {
    if (!s || s.target === '<diff>') continue;
    const key = normalizeRelPath(s.target || '');
    if (!byFile.has(key)) byFile.set(key, []);
    byFile.get(key).push(s);
  }

  const lines = diffText.split(/\r?\n/);
  let currentFile = null;
  let inHunk = false;
  let remainingOld = 0;
  let remainingNew = 0;
  let newLineNo = 0;
  const out = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const diffLineNo = i + 1;

    // Check direct diff-line secrets first (redacts `-`, `+`, and ` ` lines identically!)
    const directMatches = (diffLineSecrets || []).filter(
      (s) => s.start_line != null && diffLineNo >= s.start_line && diffLineNo <= (s.end_line ?? s.start_line)
    );

    if (inHunk) {
      if (line.startsWith('\\')) {
        out.push(line);
        continue;
      }

      let isNewSideLine = false;
      let isHunkBodyLine = false;
      if (line.startsWith('+')) {
        remainingNew -= 1;
        newLineNo += 1;
        isNewSideLine = true;
        isHunkBodyLine = true;
      } else if (line.startsWith('-')) {
        remainingOld -= 1;
        isHunkBodyLine = true;
      } else if (line.startsWith(' ')) {
        remainingOld -= 1;
        remainingNew -= 1;
        newLineNo += 1;
        isNewSideLine = true;
        isHunkBodyLine = true;
      } else {
        inHunk = false;
      }

      if (isHunkBodyLine) {
        const fileMatches = isNewSideLine && currentFile
          ? (byFile.get(currentFile) || []).filter(
              (s) => s.start_line != null && newLineNo >= s.start_line && newLineNo <= (s.end_line ?? s.start_line)
            )
          : [];
        const allMatches = [...directMatches, ...fileMatches];
        if (allMatches.length > 0) {
          const prefix = line[0];
          const rules = [...new Set(allMatches.map((m) => m.rule_id))].join(', ');
          out.push(`${prefix}[REDACTED SECRET DETECTED BY TRIVY: ${rules}]`);
        } else {
          out.push(line);
        }
        if (remainingOld <= 0 && remainingNew <= 0) {
          inHunk = false;
        }
        continue;
      }
    }

    if (line.startsWith('diff --git ')) {
      currentFile = null;
      inHunk = false;
      newLineNo = 0;
      out.push(line);
      continue;
    }
    if (line.startsWith('+++ ')) {
      currentFile = parsePlusPlusPlusPath(line);
      inHunk = false;
      newLineNo = 0;
      out.push(line);
      continue;
    }
    if (line.startsWith('@@ ')) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (m && currentFile) {
        remainingOld = m[2] === undefined ? 1 : Number(m[2]);
        newLineNo = Number(m[3]) - 1;
        remainingNew = m[4] === undefined ? 1 : Number(m[4]);
        inHunk = remainingOld > 0 || remainingNew > 0;
      } else {
        inHunk = false;
      }
      out.push(line);
      continue;
    }

    if (directMatches.length > 0) {
      const rules = [...new Set(directMatches.map((m) => m.rule_id))].join(', ');
      out.push(`[REDACTED SECRET DETECTED BY TRIVY: ${rules}]`);
    } else {
      out.push(line);
    }
  }
  return out.join('\n');
}

const CMD_METACHAR_RE = /[&|<>^%!\r\n"]/;

function stripAnsiSimple(text) {
  return String(text || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

function tryUnwrapNpmCmdShim(cmdFilePath) {
  try {
    const text = fs.readFileSync(cmdFilePath, 'utf8');
    const m = /"%?~?dp0%?[\\/]+([^"\r\n]+\.(?:m?c?js))"/i.exec(text);
    if (m) {
      const target = path.resolve(path.dirname(cmdFilePath), m[1]);
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        return target;
      }
    }
  } catch {
    // Ignore unreadable shims
  }
  return null;
}

function resolveJsToolCommand(cmdName, repoDir, env, { allowLocalNodeModules = false, extraArgs = [] } = {}) {
  const nativeExe = resolveTrustedExecutable(cmdName, env);
  if (nativeExe) {
    return { command: nativeExe, prefixArgs: [], display: nativeExe };
  }

  const sep = process.platform === 'win32' ? ';' : ':';
  const trustedDirs = (env.Path || env.PATH || '').split(sep).filter((d) => d && path.isAbsolute(d));
  const candidates = [];
  if (allowLocalNodeModules && repoDir) {
    candidates.push({ dir: path.join(repoDir, 'node_modules', '.bin'), localOnlyNode: true });
  }
  for (const dir of trustedDirs) {
    candidates.push({ dir, localOnlyNode: false });
  }

  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  for (const { dir, localOnlyNode } of candidates) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${cmdName}${ext}`);
      try {
        if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) continue;
        if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
          const jsTarget = tryUnwrapNpmCmdShim(candidate);
          if (jsTarget) {
            if (localOnlyNode) {
              const nmRoot = path.resolve(repoDir, 'node_modules').toLowerCase() + path.sep;
              if (!path.resolve(jsTarget).toLowerCase().startsWith(nmRoot)) continue;
            }
            return { command: process.execPath, prefixArgs: [jsTarget], display: candidate };
          }
          if (
            !localOnlyNode &&
            !CMD_METACHAR_RE.test(candidate) &&
            !extraArgs.some((a) => CMD_METACHAR_RE.test(String(a)))
          ) {
            return { command: getEnvVarCI(env, 'ComSpec') || 'cmd.exe', prefixArgs: ['/d', '/c', candidate], display: candidate };
          }
          continue;
        }
        if (localOnlyNode) continue;
        return { command: candidate, prefixArgs: [], display: candidate };
      } catch {
        // Continue searching
      }
    }
  }
  return null;
}

export function parseBiomeOutput(output, matchesChangedFile = null) {
  const clean = stripAnsiSimple(output);
  const diagnostics = [];
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    const m = /^(.+?):(\d+):(\d+)\s+([a-zA-Z0-9_/-]+)\b/.exec(line);
    if (!m) continue;
    if (matchesChangedFile && !matchesChangedFile(m[1])) continue;
    const cat = m[4];
    diagnostics.push({
      tool: 'biome',
      severity: /(?:^|\/)(?:parse|error)|lint\/correctness/i.test(cat) ? 'error' : 'warning',
      message: line.slice(0, 300),
    });
  }
  return diagnostics;
}

export function parseOxlintPartitioned(output, matchesChangedFile = null) {
  const clean = stripAnsiSimple(output);
  const all = [];
  const inDiff = [];
  const outside = [];
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    const m = /^(.+?):(\d+):(\d+):\s*(.+)$/.exec(line);
    if (!m) continue;
    const entry = {
      tool: 'oxlint',
      severity: /\[Error(?:\/|\])/i.test(m[4]) ? 'error' : 'warning',
      message: line.slice(0, 300),
    };
    all.push(entry);
    if (!matchesChangedFile || matchesChangedFile(m[1])) {
      inDiff.push(entry);
    } else {
      outside.push(entry);
    }
  }
  return { all, inDiff, outside };
}

export function parseOxlintOutput(output, matchesChangedFile = null) {
  return parseOxlintPartitioned(output, matchesChangedFile).inDiff;
}

export function isOxlintMissingTypeAwareBackend(output) {
  return /Failed to find type-aware linter executable/i.test(String(output || ''));
}

export function classifyCiConfigFiles(changedFiles) {
  const existing = (changedFiles || []).filter((f) => f.status !== 'D');
  const workflowFiles = [];
  const zizmorFiles = [];
  for (const f of existing) {
    const norm = normalizeRelPath(f.path);
    const isWorkflow = /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(norm);
    const isCompositeAction = /^\.github\/actions\/.+\/action\.ya?ml$/i.test(norm);
    const isDependabot = /^\.github\/dependabot\.ya?ml$/i.test(norm);
    if (isWorkflow) workflowFiles.push(f.path);
    if (isWorkflow || isCompositeAction || isDependabot) zizmorFiles.push(f.path);
  }
  return { workflowFiles, zizmorFiles };
}

export function parseZizmorJson(stdout, ok = false) {
  const raw = String(stdout || '').trim();
  if (!raw) {
    return ok ? { validJson: true, diagnostics: [] } : { validJson: false, diagnostics: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { validJson: false, diagnostics: [] };
  }
  if (!Array.isArray(parsed)) {
    return { validJson: false, diagnostics: [] };
  }
  const diagnostics = parsed.map((item) => {
    const loc = Array.isArray(item.locations)
      ? (item.locations.find((l) => l?.symbolic?.kind === 'Primary') || item.locations[0])
      : null;
    const file = loc?.symbolic?.key?.Local?.verbatim_path || '';
    const row = loc?.concrete?.location?.start_point?.row;
    const rawSev = String(item.determinations?.severity || 'Medium');
    const severity = /^(high|medium|critical)$/i.test(rawSev) ? 'error' : 'warning';
    const locPrefix = file ? `${file}${typeof row === 'number' ? `:${row + 1}` : ''}: ` : '';
    const ident = item.ident || 'zizmor';
    const desc = item.desc || '';
    return {
      tool: 'zizmor',
      severity,
      message: `${locPrefix}[${rawSev}] ${ident}${desc ? ` - ${desc}` : ''}`.slice(0, 300),
    };
  });
  return { validJson: true, diagnostics };
}

export function parseActionlintJson(stdout, ok = false) {
  const raw = String(stdout || '').trim();
  if (!raw) {
    return ok ? { validJson: true, diagnostics: [] } : { validJson: false, diagnostics: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { validJson: false, diagnostics: [] };
  }
  if (!Array.isArray(parsed)) {
    return { validJson: false, diagnostics: [] };
  }
  const diagnostics = parsed.map((item) => {
    const loc = `${item.filepath || ''}:${item.line ?? '?'}:${item.column ?? '?'}`;
    const kind = item.kind ? `[${item.kind}] ` : '';
    return {
      tool: 'actionlint',
      severity: 'error',
      message: `${loc}: ${kind}${item.message || ''}`.slice(0, 300),
    };
  });
  return { validJson: true, diagnostics };
}

export function resolveLocalNodeBin(cmdName, repoDir) {
  if (!repoDir) return null;
  const absRepo = path.resolve(repoDir);
  const binDir = path.join(absRepo, 'node_modules', '.bin');
  const nmRoot = path.resolve(absRepo, 'node_modules').toLowerCase() + path.sep;
  if (process.platform === 'win32') {
    const cmdShim = path.join(binDir, `${cmdName}.cmd`);
    try {
      if (!fs.existsSync(cmdShim) || !fs.statSync(cmdShim).isFile()) return null;
      // Only execute unwrapped JS strictly confined inside <repo>/node_modules/ (never fall back to cmd.exe for repo-local shims)
      const jsTarget = tryUnwrapNpmCmdShim(cmdShim);
      if (jsTarget && path.resolve(jsTarget).toLowerCase().startsWith(nmRoot)) {
        return { command: process.execPath, prefixArgs: [jsTarget], display: cmdShim };
      }
    } catch {
      return null;
    }
    return null;
  }
  const posixBin = path.join(binDir, cmdName);
  try {
    if (fs.existsSync(posixBin) && fs.statSync(posixBin).isFile()) {
      return { command: posixBin, prefixArgs: [], display: posixBin };
    }
  } catch {
    // ignore
  }
  return null;
}

export function shouldRunKnip(changedFiles) {
  return (changedFiles || []).some((f) => {
    if (f.status === 'D') return false;
    const norm = normalizeRelPath(f.path);
    return /\.(js|jsx|mjs|cjs|ts|tsx|mts|cts)$/i.test(norm) || /(?:^|\/)package\.json$/i.test(norm);
  });
}

export function parseKnipJson(stdout, matchesChangedFile = null, ok = false) {
  const raw = String(stdout || '').trim();
  if (!raw) {
    return ok
      ? { validJson: true, inDiff: [], preExistingCount: 0 }
      : { validJson: false, inDiff: [], preExistingCount: 0 };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { validJson: false, inDiff: [], preExistingCount: 0 };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { validJson: false, inDiff: [], preExistingCount: 0 };
  }
  const hasKnipKeys = Array.isArray(parsed.issues) || Array.isArray(parsed.files);
  if (!hasKnipKeys) {
    return { validJson: false, inDiff: [], preExistingCount: 0 };
  }

  const inDiff = [];
  let preExistingCount = 0;

  const isInDiff = (file) => !matchesChangedFile || matchesChangedFile(String(file || ''));

  // Knip v5 root-level `files: string[]`
  for (const file of Array.isArray(parsed.files) ? parsed.files : []) {
    if (typeof file !== 'string' || !file) continue;
    if (isInDiff(file)) {
      inDiff.push({
        tool: 'knip',
        severity: 'warning',
        message: `${file}: [knip/files] unused file`.slice(0, 300),
      });
    } else {
      preExistingCount++;
    }
  }

  // Supports both Knip v5 and v6 issue categories
  const listCategories = [
    'files',
    'dependencies',
    'devDependencies',
    'optionalPeerDependencies',
    'unlisted',
    'binaries',
    'unresolved',
    'exports',
    'types',
    'nsExports',
    'nsTypes',
    'subpaths',
    'namespaceMembers',
    'catalog',
    'catalogReferences',
  ];
  const memberCategories = ['enumMembers', 'classMembers'];

  for (const issue of Array.isArray(parsed.issues) ? parsed.issues : []) {
    if (!issue || typeof issue !== 'object') continue;
    const file = String(issue.file || '');
    const matched = isInDiff(file);

    const record = (cat, name, line) => {
      if (matched) {
        const loc = line ? `${file}:${line}` : file;
        inDiff.push({
          tool: 'knip',
          severity: 'warning',
          message: `${loc}: [knip/${cat}] ${name}`.slice(0, 300),
        });
      } else {
        preExistingCount++;
      }
    };

    const formatItemName = (cat, it) => {
      if (cat === 'files') return 'unused file';
      if (typeof it === 'string') return it;
      const base = it?.name || it?.symbol || 'unused';
      return it?.namespace ? `${it.namespace}.${base}` : base;
    };

    for (const cat of listCategories) {
      const items = Array.isArray(issue[cat]) ? issue[cat] : [];
      for (const it of items) {
        const name = formatItemName(cat, it);
        const line = typeof it === 'object' && typeof it?.line === 'number' ? it.line : null;
        record(cat, name, line);
      }
    }

    // `duplicates`: Knip v5 uses nested arrays `Array<Array<{name}>>`, Knip v6 uses flat items `Array<{name, line?}>`
    for (const dupEntry of Array.isArray(issue.duplicates) ? issue.duplicates : []) {
      if (Array.isArray(dupEntry)) {
        const names = dupEntry.map((d) => (typeof d === 'string' ? d : d?.name)).filter(Boolean).join(', ');
        if (names) record('duplicates', names, null);
      } else if (dupEntry && typeof dupEntry === 'object') {
        const name = formatItemName('duplicates', dupEntry);
        const line = typeof dupEntry.line === 'number' ? dupEntry.line : null;
        record('duplicates', name, line);
      } else if (typeof dupEntry === 'string' && dupEntry) {
        record('duplicates', dupEntry, null);
      }
    }

    // `enumMembers` / `classMembers`: Knip v6 uses arrays of `{ name, namespace?, line? }`; Knip v5 uses `{ [owner]: members[] }`
    for (const cat of memberCategories) {
      const rec = issue[cat];
      if (!rec || typeof rec !== 'object') continue;
      if (Array.isArray(rec)) {
        for (const m of rec) {
          const name = formatItemName(cat, m);
          const line = typeof m === 'object' && typeof m?.line === 'number' ? m.line : null;
          record(cat, name, line);
        }
      } else {
        for (const [owner, members] of Object.entries(rec)) {
          for (const m of Array.isArray(members) ? members : []) {
            const mName = typeof m === 'string' ? m : (m?.name || 'member');
            const line = typeof m === 'object' && typeof m?.line === 'number' ? m.line : null;
            record(cat, `${owner}.${mName}`, line);
          }
        }
      }
    }
  }

  return { validJson: true, inDiff, preExistingCount };
}

export function parseTyGitlabJson(stdout, matchesChangedFile = null, ok = false) {
  const raw = String(stdout || '').trim();
  if (!raw) {
    return ok
      ? { validJson: true, all: [], inDiff: [], outside: [] }
      : { validJson: false, all: [], inDiff: [], outside: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { validJson: false, all: [], inDiff: [], outside: [] };
  }
  if (!Array.isArray(parsed)) {
    return { validJson: false, all: [], inDiff: [], outside: [] };
  }
  const all = [];
  const inDiff = [];
  const outside = [];
  for (const item of parsed) {
    const file = item.location?.path || '';
    const line = item.location?.positions?.begin?.line;
    const col = item.location?.positions?.begin?.column;
    const sev = /^(blocker|critical|major)$/i.test(String(item.severity || '')) ? 'error' : 'warning';
    const locPrefix = file ? `${file}${line ? `:${line}` : ''}${col ? `:${col}` : ''}: ` : '';
    const desc = item.description || item.check_name || 'ty diagnostic';
    const entry = {
      tool: 'ty',
      severity: sev,
      message: `${locPrefix}${desc}`.slice(0, 300),
    };
    all.push(entry);
    if (!matchesChangedFile || matchesChangedFile(file)) {
      inDiff.push(entry);
    } else {
      outside.push(entry);
    }
  }
  return { validJson: true, all, inDiff, outside };
}

export function parseTscOutput(output, matchesChangedFile = null) {
  const clean = stripAnsiSimple(output);
  const all = [];
  const inDiff = [];
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    const m = /^(.+?)\((\d+),(\d+)\):\s*(error|warning)\s+(TS\d+):\s*(.+)$/i.exec(line);
    if (!m) continue;
    const entry = {
      tool: 'tsc',
      severity: m[4].toLowerCase() === 'error' ? 'error' : 'warning',
      message: line.slice(0, 300),
    };
    all.push(entry);
    if (!matchesChangedFile || matchesChangedFile(m[1])) {
      inDiff.push(entry);
    }
  }
  return { all, inDiff };
}

export function finalizeCompilerChecks(checks, inDiffDiagnostics, crossFileDiagnostics = []) {
  if (!checks || checks.length === 0) {
    return {
      status: 'unavailable',
      reason: 'no matching local compiler/linter for changed files',
      checks: [],
      in_diff_diagnostics: [],
      cross_file_diagnostics: [],
      total_errors_in_diff: 0,
      total_warnings_in_diff: 0,
    };
  }

  const totalErrors = inDiffDiagnostics.filter((d) => d.severity === 'error').length;
  const totalWarnings = inDiffDiagnostics.filter((d) => d.severity === 'warning').length;
  const hasAnyDiagnostics = totalErrors > 0 || totalWarnings > 0 || crossFileDiagnostics.length > 0 || checks.some((c) => c.total_diagnostics > 0);
  const hasFailedCheck = checks.some((c) => !c.ok);

  let status = 'ok';
  if (hasAnyDiagnostics) {
    status = 'findings';
  } else if (hasFailedCheck) {
    status = 'error';
  }

  return {
    status,
    checks,
    in_diff_diagnostics: inDiffDiagnostics,
    cross_file_diagnostics: crossFileDiagnostics,
    total_errors_in_diff: totalErrors,
    total_warnings_in_diff: totalWarnings,
  };
}

export function createChangedFileMatcher(repoDir, changedFiles) {
  const changedPathSet = new Set(
    (changedFiles || [])
      .filter((f) => f && f.status !== 'D' && f.path)
      .map((f) => normalizeRelPath(f.path).toLowerCase()),
  );
  return (rawFilePath) => {
    const raw = String(rawFilePath || '').trim();
    if (!raw) return false;
    const rel = path.isAbsolute(raw) ? path.relative(repoDir, raw) : raw;
    return changedPathSet.has(normalizeRelPath(rel).toLowerCase());
  };
}

function runCompilerChecks(repoDir, changedFiles, env) {
  const existingChanged = (changedFiles || []).filter((f) => f.status !== 'D');
  if (existingChanged.length === 0) {
    return { status: 'skipped', reason: 'no non-deleted files', checks: [], in_diff_diagnostics: [], cross_file_diagnostics: [], total_errors_in_diff: 0, total_warnings_in_diff: 0 };
  }

  const langs = new Set(existingChanged.map((f) => f.language));
  const checks = [];
  const inDiffDiagnostics = [];
  const crossFileDiagnostics = [];

  const matchesChangedFile = createChangedFileMatcher(repoDir, existingChanged);
  const matchesDiagLine = (line, re) => {
    const m = re.exec(String(line || '').trim());
    return m ? matchesChangedFile(m[1]) : false;
  };

  const pushFallbackErrorIfNeeded = (tool, res, diagCount) => {
    if (!res.ok && diagCount === 0) {
      const detail = stripAnsiSimple(res.error || res.stderr || res.stdout || `exit ${res.status}`).trim();
      crossFileDiagnostics.push({
        tool,
        severity: 'error',
        message: (detail || `${tool} failed with exit ${res.status}`).slice(0, 300),
      });
    }
  };

  // 1. Rust: cargo check --all-targets --message-format=short
  if (langs.has('rust') && fs.existsSync(path.join(repoDir, 'Cargo.toml'))) {
    const cargoExe = resolveTrustedExecutable('cargo', env);
    if (cargoExe) {
      const res = runCmd(cargoExe, ['check', '--all-targets', '--message-format=short'], {
        cwd: repoDir,
        env,
        timeoutMs: 45000,
      });
      const lines = `${res.stdout}\n${res.stderr}`.split(/\r?\n/).filter(Boolean);
      const diagLines = lines.filter((l) => /:\d+:\d+:\s*(warning|error)(\[[^\]]+\])?:/i.test(l));
      const inDiff = diagLines.filter((d) => matchesDiagLine(d, /^(.+?):\d+:\d+:/));
      const outside = diagLines.filter((d) => !matchesDiagLine(d, /^(.+?):\d+:\d+:/));
      checks.push({
        tool: 'cargo check --all-targets',
        ok: res.ok,
        duration_ms: res.durationMs,
        total_diagnostics: diagLines.length,
        in_diff_count: inDiff.length,
        ...(res.error ? { error: res.error } : {}),
      });
      for (const d of inDiff.slice(0, 30)) {
        inDiffDiagnostics.push({
          tool: 'cargo',
          severity: /:\s*error(\[|:)/i.test(d) ? 'error' : 'warning',
          message: d.slice(0, 300),
        });
      }
      if (!res.ok && inDiff.length === 0) {
        for (const d of outside.slice(0, 10)) {
          crossFileDiagnostics.push({
            tool: 'cargo',
            severity: /:\s*error(\[|:)/i.test(d) ? 'error' : 'warning',
            message: d.slice(0, 300),
          });
        }
      }
      pushFallbackErrorIfNeeded('cargo', res, diagLines.length);
    }
  }

  // 2. Python: ruff check on changed .py files + ty check repo-wide (catches cross-file type breakage)
  if (langs.has('python')) {
    const ruffExe = resolveTrustedExecutable('ruff', env);
    const pyFiles = existingChanged.filter((f) => f.language === 'python').map((f) => f.path);
    if (ruffExe && pyFiles.length > 0) {
      const res = runCmd(ruffExe, ['check', '--output-format=concise', ...pyFiles], {
        cwd: repoDir,
        env,
        timeoutMs: 20000,
      });
      const diagLines = `${res.stdout}\n${res.stderr}`
        .split(/\r?\n/)
        .filter((l) => /:\d+:\d+:\s*[A-Z]\d+/.test(l));
      checks.push({
        tool: 'ruff check',
        ok: res.ok,
        duration_ms: res.durationMs,
        total_diagnostics: diagLines.length,
        in_diff_count: diagLines.length,
        ...(res.error ? { error: res.error } : {}),
      });
      for (const d of diagLines.slice(0, 30)) {
        inDiffDiagnostics.push({ tool: 'ruff', severity: 'warning', message: d.slice(0, 300) });
      }
      pushFallbackErrorIfNeeded('ruff', res, diagLines.length);
    }

    const tyExe = resolveTrustedExecutable('ty', env);
    if (tyExe && pyFiles.length > 0) {
      const res = runCmd(tyExe, ['check', '--output-format', 'gitlab', '--color', 'never'], {
        cwd: repoDir,
        env,
        timeoutMs: 30000,
      });
      const parsed = parseTyGitlabJson(res.stdout, matchesChangedFile, res.ok);
      if (parsed.validJson) {
        const outsideErrors = parsed.outside.filter((d) => d.severity === 'error');
        const outsideToReport =
          outsideErrors.length > 0
            ? outsideErrors.slice(0, 10)
            : (!res.ok && parsed.inDiff.length === 0 ? parsed.outside.slice(0, 10) : []);
        const relevantTotal = parsed.inDiff.length + outsideToReport.length;
        checks.push({
          tool: 'ty check',
          ok: res.ok && parsed.inDiff.every((d) => d.severity !== 'error') && outsideErrors.length === 0,
          duration_ms: res.durationMs,
          total_diagnostics: relevantTotal,
          in_diff_count: parsed.inDiff.length,
          ...(outsideToReport.length > 0 ? { cross_file_count: outsideToReport.length } : {}),
          ...(res.error ? { error: res.error } : {}),
        });
        for (const d of parsed.inDiff.slice(0, 30)) {
          inDiffDiagnostics.push(d);
        }
        for (const d of outsideToReport) {
          crossFileDiagnostics.push(d);
        }
      } else {
        const detail = stripAnsiSimple(res.error || res.stderr || res.stdout || `exit ${res.status}`).trim();
        checks.push({
          tool: 'ty check',
          ok: false,
          duration_ms: res.durationMs,
          total_diagnostics: 0,
          in_diff_count: 0,
          error: (detail || `ty exited ${res.status} without valid JSON`).slice(0, 300),
        });
        pushFallbackErrorIfNeeded('ty', res, 0);
      }
    }
  }

  // 3. Go: go vet ./...
  if (langs.has('go') && fs.existsSync(path.join(repoDir, 'go.mod'))) {
    const goExe = resolveTrustedExecutable('go', env);
    if (goExe) {
      const res = runCmd(goExe, ['vet', './...'], { cwd: repoDir, env, timeoutMs: 30000 });
      const diagLines = `${res.stdout}\n${res.stderr}`
        .split(/\r?\n/)
        .filter((l) => /\.go:\d+/.test(l));
      const inDiff = diagLines.filter((d) => matchesDiagLine(d, /^(.+?\.go):\d+/));
      const outside = diagLines.filter((d) => !matchesDiagLine(d, /^(.+?\.go):\d+/));
      checks.push({
        tool: 'go vet ./...',
        ok: res.ok,
        duration_ms: res.durationMs,
        total_diagnostics: diagLines.length,
        in_diff_count: inDiff.length,
        ...(res.error ? { error: res.error } : {}),
      });
      for (const d of inDiff.slice(0, 30)) {
        inDiffDiagnostics.push({ tool: 'go vet', severity: 'warning', message: d.slice(0, 300) });
      }
      if (!res.ok && inDiff.length === 0) {
        for (const d of outside.slice(0, 10)) {
          crossFileDiagnostics.push({ tool: 'go vet', severity: 'warning', message: d.slice(0, 300) });
        }
      }
      pushFallbackErrorIfNeeded('go vet', res, diagLines.length);
    }
  }

  // 4. Biome: biome check on changed JS/TS/CSS/JSON files ONLY when the repo configures biome.json(c)
  const hasBiomeConfig =
    fs.existsSync(path.join(repoDir, 'biome.json')) || fs.existsSync(path.join(repoDir, 'biome.jsonc'));
  const biomeFiles = hasBiomeConfig
    ? existingChanged
        .filter((f) => /\.(js|jsx|mjs|cjs|ts|tsx|mts|cts|css|scss|json|jsonc)$/i.test(f.path))
        .map((f) => f.path)
    : [];
  if (biomeFiles.length > 0) {
    const biomeCmd = resolveJsToolCommand('biome', repoDir, env, {
      allowLocalNodeModules: true,
      extraArgs: ['check', '--no-errors-on-unmatched', ...biomeFiles],
    });
    if (biomeCmd) {
      const args = [...biomeCmd.prefixArgs, 'check', '--no-errors-on-unmatched', ...biomeFiles];
      const res = runCmd(biomeCmd.command, args, { cwd: repoDir, env, timeoutMs: 20000 });
      const diags = parseBiomeOutput(`${res.stdout}\n${res.stderr}`, matchesChangedFile);
      checks.push({
        tool: 'biome check',
        ok: res.ok,
        duration_ms: res.durationMs,
        total_diagnostics: diags.length,
        in_diff_count: diags.length,
        ...(res.error ? { error: res.error } : {}),
      });
      for (const d of diags.slice(0, 30)) {
        inDiffDiagnostics.push(d);
      }
      pushFallbackErrorIfNeeded('biome', res, diags.length);
    }
  }

  // 5. Oxlint (unified type-aware + type-check on repo when TS + tsconfig.json, fail-closed fallback to plain oxlint + tsc)
  const jsTsFiles = existingChanged
    .filter((f) => /\.(js|jsx|mjs|cjs|ts|tsx|mts|cts)$/i.test(f.path))
    .map((f) => f.path);
  const tsFiles = existingChanged
    .filter((f) => /\.(ts|tsx|mts|cts)$/i.test(f.path))
    .map((f) => f.path);
  const hasTsConfig = fs.existsSync(path.join(repoDir, 'tsconfig.json'));
  let tsCheckedByOxlint = false;

  if (tsFiles.length > 0 && hasTsConfig) {
    const oxlintTypeCmd = resolveJsToolCommand('oxlint', repoDir, env, {
      allowLocalNodeModules: true,
      extraArgs: ['--type-aware', '--type-check', '--format', 'unix', '.'],
    });
    if (oxlintTypeCmd) {
      const args = [...oxlintTypeCmd.prefixArgs, '--type-aware', '--type-check', '--format', 'unix', '.'];
      const res = runCmd(oxlintTypeCmd.command, args, { cwd: repoDir, env, timeoutMs: 45000 });
      const combined = `${res.stdout}\n${res.stderr}`;
      const parsed = parseOxlintPartitioned(combined, matchesChangedFile);
      const missingBackend = isOxlintMissingTypeAwareBackend(combined);
      // Fail-closed: if backend is missing, fall back cleanly to plain oxlint + tsc;
      // if backend is present but oxlint crashed with 0 parsed diagnostics, surface the error rather than masking it.
      if (!missingBackend && (res.ok || parsed.all.length > 0)) {
        tsCheckedByOxlint = true;
        const outsideErrors = parsed.outside.filter((d) => d.severity === 'error');
        const outsideToReport =
          outsideErrors.length > 0
            ? outsideErrors.slice(0, 10)
            : (!res.ok && parsed.inDiff.length === 0 ? parsed.outside.slice(0, 10) : []);
        const relevantTotal = parsed.inDiff.length + outsideToReport.length;
        checks.push({
          tool: 'oxlint --type-aware --type-check',
          ok: res.ok && parsed.inDiff.every((d) => d.severity !== 'error') && outsideErrors.length === 0,
          duration_ms: res.durationMs,
          total_diagnostics: relevantTotal,
          in_diff_count: parsed.inDiff.length,
          ...(outsideToReport.length > 0 ? { cross_file_count: outsideToReport.length } : {}),
          ...(res.error ? { error: res.error } : {}),
        });
        for (const d of parsed.inDiff.slice(0, 30)) {
          inDiffDiagnostics.push(d);
        }
        for (const d of outsideToReport) {
          crossFileDiagnostics.push(d);
        }
      } else if (!missingBackend && !res.ok) {
        const detail = stripAnsiSimple(res.error || res.stderr || res.stdout || `exit ${res.status}`).trim();
        checks.push({
          tool: 'oxlint --type-aware --type-check',
          ok: false,
          duration_ms: res.durationMs,
          total_diagnostics: 0,
          in_diff_count: 0,
          error: (detail || `oxlint --type-aware failed with exit ${res.status}`).slice(0, 300),
        });
        pushFallbackErrorIfNeeded('oxlint', res, 0);
      }
    }
  }

  // Repo-wide `oxlint --type-aware --type-check .` already lints all JS/TS files; avoid duplicate pass when it ran.
  const plainOxlintTargets = tsCheckedByOxlint ? [] : jsTsFiles;
  if (plainOxlintTargets.length > 0) {
    const oxlintCmd = resolveJsToolCommand('oxlint', repoDir, env, {
      allowLocalNodeModules: true,
      extraArgs: ['--format', 'unix', ...plainOxlintTargets],
    });
    if (oxlintCmd) {
      const args = [...oxlintCmd.prefixArgs, '--format', 'unix', ...plainOxlintTargets];
      const res = runCmd(oxlintCmd.command, args, { cwd: repoDir, env, timeoutMs: 20000 });
      const diags = parseOxlintOutput(`${res.stdout}\n${res.stderr}`, matchesChangedFile);
      checks.push({
        tool: 'oxlint',
        ok: res.ok,
        duration_ms: res.durationMs,
        total_diagnostics: diags.length,
        in_diff_count: diags.length,
        ...(res.error ? { error: res.error } : {}),
      });
      for (const d of diags.slice(0, 30)) {
        inDiffDiagnostics.push(d);
      }
      pushFallbackErrorIfNeeded('oxlint', res, diags.length);
    }
  }

  // 6. TypeScript fallback: tsc --noEmit when tsconfig.json exists, TS files changed, and oxlint type-check did not run
  if (langs.has('typescript') && hasTsConfig && !tsCheckedByOxlint) {
    const tscCmd = resolveJsToolCommand('tsc', repoDir, env, { allowLocalNodeModules: true });
    if (tscCmd) {
      const args = [...tscCmd.prefixArgs, '--noEmit', '--pretty', 'false'];
      const res = runCmd(tscCmd.command, args, { cwd: repoDir, env, timeoutMs: 45000 });
      const parsed = parseTscOutput(`${res.stdout}\n${res.stderr}`, matchesChangedFile);
      checks.push({
        tool: 'tsc --noEmit',
        ok: res.ok,
        duration_ms: res.durationMs,
        total_diagnostics: parsed.all.length,
        in_diff_count: parsed.inDiff.length,
        ...(res.error ? { error: res.error } : {}),
      });
      for (const d of parsed.inDiff.slice(0, 30)) {
        inDiffDiagnostics.push(d);
      }
      if (!res.ok && parsed.inDiff.length === 0) {
        const inDiffMsgs = new Set(parsed.inDiff.map((d) => d.message));
        for (const d of parsed.all.filter((x) => !inDiffMsgs.has(x.message)).slice(0, 10)) {
          crossFileDiagnostics.push(d);
        }
      }
      pushFallbackErrorIfNeeded('tsc', res, parsed.all.length);
    }
  }

  // 7. GitHub Actions / CI security & lint: zizmor (workflows + composite actions + dependabot) & actionlint (workflows only)
  const { workflowFiles, zizmorFiles } = classifyCiConfigFiles(existingChanged);
  if (zizmorFiles.length > 0) {
    const zizmorExe = resolveTrustedExecutable('zizmor', env);
    if (zizmorExe) {
      const res = runCmd(zizmorExe, ['--offline', '--format', 'json', ...zizmorFiles], {
        cwd: repoDir,
        env,
        timeoutMs: 25000,
      });
      const parsed = parseZizmorJson(res.stdout, res.ok);
      if (parsed.validJson) {
        checks.push({
          tool: 'zizmor --offline',
          ok: res.ok && parsed.diagnostics.length === 0,
          duration_ms: res.durationMs,
          total_diagnostics: parsed.diagnostics.length,
          in_diff_count: parsed.diagnostics.length,
          ...(res.error ? { error: res.error } : {}),
        });
        for (const d of parsed.diagnostics.slice(0, 30)) {
          inDiffDiagnostics.push(d);
        }
      } else {
        const detail = stripAnsiSimple(res.error || res.stderr || res.stdout || `exit ${res.status}`).trim();
        checks.push({
          tool: 'zizmor --offline',
          ok: false,
          duration_ms: res.durationMs,
          total_diagnostics: 0,
          in_diff_count: 0,
          error: (detail || `zizmor exited ${res.status} without valid JSON`).slice(0, 300),
        });
        pushFallbackErrorIfNeeded('zizmor', res, 0);
      }
    }
  }

  if (workflowFiles.length > 0) {
    const actionlintExe = resolveTrustedExecutable('actionlint', env);
    if (actionlintExe) {
      const res = runCmd(actionlintExe, ['-format', '{{json .}}', ...workflowFiles], {
        cwd: repoDir,
        env,
        timeoutMs: 20000,
      });
      const parsed = parseActionlintJson(res.stdout, res.ok);
      if (parsed.validJson) {
        checks.push({
          tool: 'actionlint',
          ok: res.ok && parsed.diagnostics.length === 0,
          duration_ms: res.durationMs,
          total_diagnostics: parsed.diagnostics.length,
          in_diff_count: parsed.diagnostics.length,
          ...(res.error ? { error: res.error } : {}),
        });
        for (const d of parsed.diagnostics.slice(0, 30)) {
          inDiffDiagnostics.push(d);
        }
      } else {
        const detail = stripAnsiSimple(res.error || res.stderr || res.stdout || `exit ${res.status}`).trim();
        checks.push({
          tool: 'actionlint',
          ok: false,
          duration_ms: res.durationMs,
          total_diagnostics: 0,
          in_diff_count: 0,
          error: (detail || `actionlint exited ${res.status} without valid JSON`).slice(0, 300),
        });
        pushFallbackErrorIfNeeded('actionlint', res, 0);
      }
    }
  }

  // 8. Knip: conditional dead-code/unused-deps check ONLY when repo-local node_modules/.bin/knip(.cmd) exists and JS/TS or package.json changed
  if (shouldRunKnip(existingChanged)) {
    const knipCmd = resolveLocalNodeBin('knip', repoDir);
    if (knipCmd) {
      const res = runCmd(knipCmd.command, [...knipCmd.prefixArgs, '--reporter', 'json'], {
        cwd: repoDir,
        env,
        timeoutMs: 20000,
      });
      const parsed = parseKnipJson(res.stdout, matchesChangedFile, res.ok);
      if (parsed.validJson) {
        checks.push({
          tool: 'knip',
          ok: parsed.inDiff.length === 0,
          duration_ms: res.durationMs,
          total_diagnostics: parsed.inDiff.length,
          in_diff_count: parsed.inDiff.length,
          ...(parsed.preExistingCount > 0 ? { pre_existing_count: parsed.preExistingCount } : {}),
          ...(res.error ? { error: res.error } : {}),
        });
        for (const d of parsed.inDiff.slice(0, 30)) {
          inDiffDiagnostics.push(d);
        }
      } else {
        const detail = stripAnsiSimple(res.error || res.stderr || res.stdout || `exit ${res.status}`).trim();
        checks.push({
          tool: 'knip',
          ok: false,
          duration_ms: res.durationMs,
          total_diagnostics: 0,
          in_diff_count: 0,
          error: (detail || `knip exited ${res.status} without valid JSON`).slice(0, 300),
        });
        pushFallbackErrorIfNeeded('knip', res, 0);
      }
    }
  }

  return finalizeCompilerChecks(checks, inDiffDiagnostics, crossFileDiagnostics);
}

function extractModuleDir(relPath) {
  const parts = normalizeRelPath(relPath).split('/').filter(Boolean);
  if (parts.length <= 1) return '.';
  if (parts.length >= 3 && /^(src|lib|app|apps|packages|crates|core|internal|cmd)$/i.test(parts[0])) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0];
}

function countDiffAddedDeletedLines(diffText) {
  let count = 0;
  let inHunk = false;
  for (const line of String(diffText || '').split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      continue;
    }
    if (line.startsWith('@@ ')) {
      inHunk = true;
      continue;
    }
    if (inHunk && (line.startsWith('+') || line.startsWith('-'))) {
      count++;
    }
  }
  return count;
}

export function computeRiskSummary(changedFiles, diffText, trivySecrets = [], compilerChecks = null) {
  const sourceFiles = changedFiles.filter(
    (f) => !(f.risk_flags || []).includes('is_test_file') && !['markdown', 'json', 'other'].includes(f.language)
  );
  const testFiles = changedFiles.filter((f) => (f.risk_flags || []).includes('is_test_file'));
  const addedLines = String(diffText || '').split(/\r?\n/).filter((l) => l.startsWith('+') && !l.startsWith('+++')).join('\n');
  const diffLinesCount = countDiffAddedDeletedLines(diffText);
  const totalLinesChanged =
    diffLinesCount > 0
      ? diffLinesCount
      : changedFiles.reduce((sum, f) => sum + (Number(f.additions) || 0) + (Number(f.deletions) || 0), 0);
  const moduleDirs = new Set(sourceFiles.map((f) => extractModuleDir(f.path)));

  const signals = [];
  if (trivySecrets.length > 0) signals.push('hardcoded_secrets_detected');
  if (compilerChecks?.total_errors_in_diff > 0) signals.push('compiler_errors_in_diff');
  if (compilerChecks?.total_warnings_in_diff > 0) signals.push('compiler_warnings_in_diff');
  if (compilerChecks?.cross_file_diagnostics?.length > 0 || compilerChecks?.status === 'error') {
    signals.push('compiler_check_failed_or_cross_file_diagnostics');
  }
  if (totalLinesChanged > 300) signals.push('large_diff');
  if (changedFiles.length > 5) signals.push('many_files');
  if (moduleDirs.size >= 3) signals.push('cross_module');
  if (changedFiles.length > 15) signals.push('large_scope_gt_15_files_audit_all_conflicts');
  if (changedFiles.some((f) => (f.risk_flags || []).includes('security_sensitive_path'))) signals.push('security_sensitive_files_touched');
  if (changedFiles.some((f) => (f.risk_flags || []).includes('dependency_manifest'))) signals.push('dependencies_changed');
  if (changedFiles.some((f) => (f.risk_flags || []).includes('iac_or_container'))) signals.push('iac_or_containers_changed');
  if (changedFiles.some((f) => (f.risk_flags || []).includes('sql_or_migration'))) signals.push('sql_or_migrations_changed');
  if (sourceFiles.length > 0 && testFiles.length === 0) signals.push('source_changed_without_test_changes');
  if (/\b(mutex|lock|rwlock|semaphore|atomic|goroutine|thread|asyncio|promise\.all|concurrent|parallel|race)\b/i.test(addedLines)) {
    signals.push('concurrency_keywords_in_added_lines');
  }
  if (/\b(DROP\s+TABLE|ALTER\s+TABLE|TRUNCATE\s+TABLE|CREATE\s+INDEX(?!\s+CONCURRENTLY))\b/i.test(addedLines)) {
    signals.push('potentially_locking_or_destructive_ddl_in_added_lines');
  }

  return {
    total_changed_files: changedFiles.length,
    total_lines_changed: totalLinesChanged,
    modules_touched: moduleDirs.size,
    source_files_changed: sourceFiles.length,
    test_files_changed: testFiles.length,
    languages: [...new Set(changedFiles.map((f) => f.language))],
    signals,
  };
}

function formatCompactOutlineLine(s) {
  const loc = s.end ? `L${s.line}-${s.end}` : `L${s.line ?? '?'}`;
  const scope = s.scope ? ` (${s.scope})` : '';
  return `${loc} ${s.kind} ${s.name}${scope}`;
}

export function buildCompactStdoutSummary(fullReport, { budgetChars = STDOUT_BUDGET_CHARS } = {}) {
  const compactTools = {};
  for (const [k, v] of Object.entries(fullReport.tools || {})) {
    compactTools[k] = Boolean(v?.available);
  }

  const compactScope = {
    ...fullReport.scope,
    pr: fullReport.scope.pr
      ? {
          ...fullReport.scope.pr,
          body: typeof fullReport.scope.pr.body === 'string' && fullReport.scope.pr.body.length > 400
            ? `${fullReport.scope.pr.body.slice(0, 400)}... [truncated; see full_report_path]`
            : fullReport.scope.pr.body,
          files: undefined,
        }
      : null,
  };

  const fileOutlinesSummary = {};
  for (const [p, entry] of Object.entries(fullReport.file_outlines || {})) {
    fileOutlinesSummary[p] = {
      total_lines: entry.total_lines,
      total_symbols: entry.total_symbols,
      note: 'see full_report_path',
    };
  }

  const trivyFull = fullReport.trivy || {};
  const compactTrivy = {
    status: trivyFull.status,
    reason: trivyFull.reason,
    files_scanned: trivyFull.files_scanned,
    scanners_run: trivyFull.scanners_run,
    secrets_count: (trivyFull.secrets || []).length,
    secrets: (trivyFull.secrets || []).slice(0, 20),
    misconfigs_count: (trivyFull.misconfigs || []).length,
    misconfigs: (trivyFull.misconfigs || []).slice(0, 15),
    vulns_count: (trivyFull.vulns || []).length,
    vulns: (trivyFull.vulns || []).slice(0, 15),
    notes: trivyFull.notes,
  };

  const og = fullReport.opengrep || {};
  const compactOpengrep = {
    status: og.status,
    reason: og.reason,
    duration_ms: og.duration_ms,
    files_scanned: og.files_scanned,
    in_diff_count: og.in_diff_count ?? 0,
    in_diff: (og.in_diff || []).slice(0, 25),
    truncated_rules: og.truncated_rules || {},
    pre_existing_summary: og.pre_existing_summary || { total: 0, by_rule: {} },
  };

  const compactSpec = fullReport.spec_context
    ? {
        ...fullReport.spec_context,
        ...(fullReport.spec_context.content
          ? { content: truncateCodePoints(fullReport.spec_context.content, 1600) }
          : {}),
      }
    : null;

  const compactIssue = fullReport.issue_context
    ? {
        ...fullReport.issue_context,
        ...(fullReport.issue_context.body
          ? { body: truncateCodePoints(fullReport.issue_context.body, 800) }
          : {}),
      }
    : null;

  const ccFull = fullReport.compiler_checks || { status: 'unavailable', checks: [], in_diff_diagnostics: [], cross_file_diagnostics: [], total_errors_in_diff: 0, total_warnings_in_diff: 0 };
  const compactCompilerChecks = {
    status: ccFull.status,
    ...(ccFull.reason ? { reason: ccFull.reason } : {}),
    checks: ccFull.checks || [],
    total_errors_in_diff: ccFull.total_errors_in_diff ?? 0,
    total_warnings_in_diff: ccFull.total_warnings_in_diff ?? 0,
    in_diff_diagnostics: (ccFull.in_diff_diagnostics || []).slice(0, 15),
    ...((ccFull.cross_file_diagnostics || []).length > 0
      ? { cross_file_diagnostics: ccFull.cross_file_diagnostics.slice(0, 10) }
      : {}),
  };

  const summary = {
    ok: true,
    full_report_path: fullReport.full_report_path,
    scope: compactScope,
    tools: compactTools,
    ...(compactSpec ? { spec_context: compactSpec } : {}),
    ...(compactIssue ? { issue_context: compactIssue } : {}),
    risk_summary: fullReport.risk_summary,
    compiler_checks: compactCompilerChecks,
    changed_files: fullReport.changed_files,
    git_history: fullReport.git_history,
    opengrep: compactOpengrep,
    trivy: compactTrivy,
    file_outlines_summary: fileOutlinesSummary,
    diff_truncated: false,
    diff_total_chars: (fullReport.diff || '').length,
    diff_excerpt: '',
  };

  const measure = (obj) => JSON.stringify(obj).length;

  // Step 1: Progressively trim metadata if fixed skeleton already exceeds budget
  const trimSteps = [
    () => {
      if (summary.changed_files.length > 60) {
        summary.changed_files_omitted = summary.changed_files.length - 60;
        summary.changed_files = summary.changed_files.slice(0, 60);
      }
    },
    () => {
      const histEntries = Object.entries(summary.git_history || {});
      if (histEntries.length > 8) {
        summary.git_history = Object.fromEntries(histEntries.slice(0, 8));
        summary.git_history_truncated = true;
      }
    },
    () => {
      if (summary.spec_context?.content) {
        summary.spec_context.content = truncateCodePoints(summary.spec_context.content, 400);
        summary.spec_context.truncated = true;
      }
      if (summary.issue_context?.body) {
        summary.issue_context.body = truncateCodePoints(summary.issue_context.body, 250);
      }
    },
    () => {
      if (summary.opengrep.in_diff.length > 10) {
        summary.opengrep.in_diff = summary.opengrep.in_diff.slice(0, 10);
        summary.opengrep.stdout_in_diff_truncated = true;
      }
    },
    () => {
      summary.trivy.vulns = summary.trivy.vulns.slice(0, 5);
      summary.trivy.misconfigs = summary.trivy.misconfigs.slice(0, 5);
    },
    () => {
      if (summary.changed_files.length > 25) {
        summary.changed_files_omitted = (fullReport.changed_files || []).length - 25;
        summary.changed_files = summary.changed_files.slice(0, 25);
      }
      summary.git_history = {};
      summary.git_history_truncated = true;
    },
    () => {
      if (summary.spec_context?.content) {
        summary.spec_context = { status: summary.spec_context.status, path: summary.spec_context.path, note: 'see full_report_path' };
      }
      if (summary.issue_context?.body) {
        summary.issue_context = { status: summary.issue_context.status, number: summary.issue_context.number, title: summary.issue_context.title, note: 'see full_report_path' };
      }
      const preEntries = Object.entries(summary.opengrep.pre_existing_summary?.by_rule || {});
      if (preEntries.length > 10) {
        summary.opengrep.pre_existing_summary = {
          total: summary.opengrep.pre_existing_summary.total,
          by_rule: Object.fromEntries(preEntries.slice(0, 10)),
          other_rules_omitted: preEntries.length - 10,
        };
      }
      if (summary.scope.diff_stat && summary.scope.diff_stat.length > 800) {
        summary.scope.diff_stat = `${summary.scope.diff_stat.slice(0, 800)}... [truncated]`;
      }
    },
  ];

  for (const step of trimSteps) {
    if (measure(summary) <= budgetChars - 500) break;
    step();
  }

  // Step 2: Inline compact outlines if room permits
  const outlineKeys = Object.keys(fullReport.file_outlines || {});
  if (outlineKeys.length > 0 && measure(summary) < budgetChars - 2500) {
    const outlineBudget = Math.min(2500, Math.floor((budgetChars - measure(summary)) * 0.25));
    let used = 0;
    for (const p of outlineKeys) {
      const entry = fullReport.file_outlines[p];
      const compactLines = (entry.symbols || []).slice(0, 25).map(formatCompactOutlineLine);
      const est = JSON.stringify(compactLines).length + 32;
      if (used + est <= outlineBudget) {
        fileOutlinesSummary[p] = {
          total_lines: entry.total_lines,
          total_symbols: entry.total_symbols,
          inline_outline: compactLines,
          ...(entry.total_symbols > compactLines.length ? { more_in: 'full_report_path' } : {}),
        };
        used += est;
      }
    }
  }

  // Step 3: Fill remaining budget with diff_excerpt
  const fullDiff = fullReport.diff || '';
  const baseSize = measure(summary);
  const availForDiff = budgetChars - baseSize - 160;

  if (availForDiff > 120 && fullDiff.length > 0) {
    if (JSON.stringify(fullDiff).length <= availForDiff) {
      summary.diff_excerpt = fullDiff;
      summary.diff_truncated = Boolean(fullReport.diff_truncated);
    } else {
      summary.diff_truncated = true;
      const suffix = (omitted) =>
        `\n... [TRUNCATED: ${omitted} more chars; inspect full_report_path (${fullReport.full_report_path}) or run git diff -W -- <file>]`;
      let lo = 0;
      let hi = Math.min(fullDiff.length, availForDiff);
      let best = '';
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const candidate = fullDiff.slice(0, mid) + suffix(fullDiff.length - mid);
        summary.diff_excerpt = candidate;
        if (measure(summary) <= budgetChars) {
          best = candidate;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      summary.diff_excerpt = best;
    }
  } else if (fullDiff.length > 0) {
    summary.diff_truncated = true;
    summary.diff_excerpt = `[OMITTED FROM STDOUT: ${fullDiff.length} chars; inspect full_report_path or run git diff -W -- <file>]`;
  }

  // Final hard guarantee: strictly <= budgetChars
  let serialized = JSON.stringify(summary);
  if (serialized.length > budgetChars) {
    summary.diff_excerpt = '[OMITTED; see full_report_path]';
    summary.diff_truncated = true;
    serialized = JSON.stringify(summary);
  }
  if (serialized.length > budgetChars) {
    const minimal = {
      ok: true,
      full_report_path: fullReport.full_report_path,
      scope: {
        repo: fullReport.scope.repo,
        mode: fullReport.scope.mode,
        branch: fullReport.scope.branch,
        head: fullReport.scope.head,
        range: fullReport.scope.range,
      },
      tools: compactTools,
      risk_summary: fullReport.risk_summary,
      opengrep: {
        status: compactOpengrep.status,
        in_diff_count: compactOpengrep.in_diff_count,
        pre_existing_summary: { total: compactOpengrep.pre_existing_summary.total },
      },
      trivy: {
        status: compactTrivy.status,
        secrets_count: compactTrivy.secrets_count,
        misconfigs_count: compactTrivy.misconfigs_count,
        vulns_count: compactTrivy.vulns_count,
      },
      diff_truncated: true,
      note: 'Summary truncated to fit stdout budget; read full_report_path for full JSON.',
    };
    return JSON.stringify(minimal);
  }

  return serialized;
}

function writeFullReport(outPath, fullReport) {
  const absOut = path.resolve(outPath);
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  fs.writeFileSync(absOut, JSON.stringify(fullReport, null, 2), { encoding: 'utf8', mode: 0o600 });
  return absOut;
}

function stripToolBins(tools) {
  const out = {};
  for (const [k, v] of Object.entries(tools)) {
    out[k] = { available: Boolean(v.available), version: v.version ?? null };
  }
  return out;
}

function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) {
    console.log(
      'Usage: node collect_review_context.mjs [--repo .] [--mode working|staged|branch|pr|range] ' +
      '[--base main] [--range HEAD~2..HEAD] [--pr 42] [--spec <path>] [--issue <num>] [--out <path>] ' +
      '[--max-diff-chars 200000] [--no-function-context] [--full-stdout] [--skip-opengrep] [--skip-trivy]'
    );
    process.exit(0);
  }

  const repoDir = path.resolve(opts.repo);
  const env = buildAugmentedEnv();

  const needsGh = opts.mode === 'pr' || opts.issue !== null;
  const tools = {
    git: discoverTool('git', '--version', env),
    gh: needsGh ? discoverTool('gh', '--version', env) : discoverToolFast('gh', env),
    opengrep: opts.skipOpengrep ? discoverToolFast('opengrep', env) : discoverTool('opengrep', '--version', env),
    trivy: opts.skipTrivy ? discoverToolFast('trivy', env) : discoverTool('trivy', '--version', env),
    ast_grep: discoverToolFast('ast-grep', env),
    rg: discoverToolFast('rg', env),
    ctags: discoverToolFast('ctags', env),
    difft: discoverToolFast('difft', env),
    cargo_nextest: discoverToolFast('cargo-nextest', env),
    sccache: discoverToolFast('sccache', env),
  };

  const publicTools = stripToolBins(tools);

  const gitScope = collectGitScope(repoDir, opts, env, tools);
  if (!gitScope.isGitRepo || gitScope.error) {
    console.log(JSON.stringify({ ok: false, error: gitScope.error, repo: repoDir, tools: publicTools }, null, 2));
    process.exit(1);
  }

  const scanRoot = gitScope.repoRoot || repoDir;
  const specContext = collectSpecContext(scanRoot, opts.spec, { baseDir: repoDir });
  const issueContext = collectGhIssueContext(scanRoot, opts.issue, env, tools.gh.available ? tools.gh.bin : null);

  const opengrepRulesRoot = resolveOpengrepRulesRoot(env);
  const opengrep = opts.skipOpengrep
    ? {
        status: 'skipped',
        reason: 'disabled via --skip-opengrep',
        in_diff_count: 0,
        in_diff: [],
        truncated_rules: {},
        pre_existing_summary: { total: 0, by_rule: {} },
      }
    : tools.opengrep.available
      ? runOpengrep(tools.opengrep.bin, scanRoot, gitScope.changedFiles, gitScope.changedLineRanges, env, opengrepRulesRoot)
      : {
          status: 'unavailable',
          reason: 'opengrep CLI not found in PATH',
          in_diff_count: 0,
          in_diff: [],
          truncated_rules: {},
          pre_existing_summary: { total: 0, by_rule: {} },
        };

  const trivy = opts.skipTrivy
    ? { status: 'skipped', reason: 'disabled via --skip-trivy', secrets: [], diff_line_secrets: [], misconfigs: [], vulns: [] }
    : tools.trivy.available
      ? runTrivy(tools.trivy.bin, scanRoot, gitScope.changedFiles, gitScope.diffText, env)
      : { status: 'unavailable', reason: 'trivy CLI not found in PATH', secrets: [], diff_line_secrets: [], misconfigs: [], vulns: [] };

  const fileOutlines = collectFileOutlines(tools.ctags.available ? tools.ctags.bin : null, scanRoot, gitScope.changedFiles, env);

  const compilerChecks = opts.skipCompilerCheck
    ? { status: 'skipped', reason: 'disabled via --skip-compiler-check', checks: [], in_diff_diagnostics: [], cross_file_diagnostics: [], total_errors_in_diff: 0, total_warnings_in_diff: 0 }
    : runCompilerChecks(scanRoot, gitScope.changedFiles, env);

  const safeDiffText = redactSecretsInDiff(gitScope.diffText, trivy.secrets, trivy.diff_line_secrets);
  const riskSummary = computeRiskSummary(gitScope.changedFiles, safeDiffText, trivy.secrets, compilerChecks);
  const diffTruncated = safeDiffText.length > opts.maxDiffChars;
  const fullDiffField = diffTruncated
    ? safeDiffText.slice(0, opts.maxDiffChars) + `\n... [TRUNCATED: ${safeDiffText.length - opts.maxDiffChars} more chars; inspect individual files with read_file or git diff -W -- <file>]`
    : safeDiffText;

  const outPath = path.resolve(
    opts.out || path.join(os.tmpdir(), `reviewer-context-${Date.now()}-${process.pid}.json`)
  );

  // Strip internal diff_line_secrets helper array from public report (secrets are already summarized in trivy.secrets)
  const publicTrivy = {
    status: trivy.status,
    ...(trivy.reason ? { reason: trivy.reason } : {}),
    ...(trivy.files_scanned !== undefined ? { files_scanned: trivy.files_scanned } : {}),
    ...(trivy.scanners_run ? { scanners_run: trivy.scanners_run } : {}),
    secrets: trivy.secrets || [],
    misconfigs: trivy.misconfigs || [],
    vulns: trivy.vulns || [],
    ...(trivy.notes && trivy.notes.length > 0 ? { notes: trivy.notes } : {}),
  };

  const fullReport = {
    ok: true,
    full_report_path: outPath,
    scope: {
      repo: scanRoot,
      ...(canonicalPathLower(scanRoot) !== canonicalPathLower(repoDir) ? { requested_repo: repoDir } : {}),
      mode: opts.mode,
      branch: gitScope.branch,
      head: gitScope.head,
      base_ref: gitScope.baseRef,
      range: gitScope.rangeSpec,
      function_context: gitScope.usedFunctionContext,
      ...(gitScope.workingTreeSkew ? { working_tree_skew: gitScope.workingTreeSkew } : {}),
      pr: gitScope.prMeta,
      repo_rule_files: gitScope.repoRuleFiles,
      diff_stat: gitScope.diffStat,
    },
    tools: publicTools,
    ...(specContext ? { spec_context: specContext } : {}),
    ...(issueContext ? { issue_context: issueContext } : {}),
    risk_summary: riskSummary,
    compiler_checks: compilerChecks,
    changed_files: gitScope.changedFiles,
    git_history: gitScope.gitHistory,
    opengrep,
    trivy: publicTrivy,
    file_outlines: fileOutlines,
    diff_truncated: diffTruncated,
    diff: fullDiffField,
  };

  writeFullReport(outPath, fullReport);

  if (opts.fullStdout) {
    console.log(JSON.stringify(fullReport, null, 2));
  } else {
    console.log(buildCompactStdoutSummary(fullReport, { budgetChars: STDOUT_BUDGET_CHARS }));
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const entryPath = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

if (isMainModule()) {
  main();
}
