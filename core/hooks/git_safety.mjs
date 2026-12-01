#!/usr/bin/env node
/**
 * Shared hardened Git & sanitization helpers for `dev` exclusive hooks.
 * Enforces defense-in-depth against untrusted repositories on Windows:
 *  - Absolute git.exe resolution (blocks CWD binary hijacking)
 *  - GIT_NO_LAZY_FETCH=1 + protocol.ext.allow=never (blocks partial-clone promisor RCE/SSRF)
 *  - Zero-parser-differential config audit using Git's own `config.c` in isolated
 *    `--no-includes --file <path>` mode (blocks comment-backslash, multi-section,
 *    quoted-space includes, UNC/SMB leaks in include/worktree/excludesFile/attributesFile,
 *    repo-local filter.*.clean|smudge|process RCE, and core.worktree escapes)
 *  - Unicode \p{Cf} + C0/C1 sanitization and code-point-safe truncation
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const TRUSTED_GIT_FALLBACK_DIRS = ['D:\\Development\\PortableGit\\cmd'];

export const GIT_SAFE_PREFIX = [
  '--no-pager',
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.quotepath=false',
  '-c',
  'protocol.ext.allow=never',
];

const MAX_GIT_CONFIG_BYTES = 262144;
const MAX_INCLUDE_DEPTH = 4;

function getPathKey(env) {
  return Object.keys(env).find((k) => k.toLowerCase() === 'path') || (process.platform === 'win32' ? 'Path' : 'PATH');
}

export function readStdinSync() {
  try {
    return fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return '';
  }
}

export function buildSafeEnv() {
  const env = { ...process.env };
  const pathKey = getPathKey(env);
  const sep = process.platform === 'win32' ? ';' : ':';
  const cur = (env[pathKey] || '').split(sep).filter(Boolean);
  const seen = new Set(cur.map((d) => d.toLowerCase()));
  for (const dir of TRUSTED_GIT_FALLBACK_DIRS) {
    if (!seen.has(dir.toLowerCase()) && fs.existsSync(dir)) {
      cur.push(dir);
      seen.add(dir.toLowerCase());
    }
  }
  env[pathKey] = cur.join(sep);
  // Prevent partial-clone lazy promisor fetches during status / ls-files
  env.GIT_NO_LAZY_FETCH = '1';
  return { env, pathDirs: cur };
}

export function resolveGitExecutable(pathDirs) {
  const exeName = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const dir of pathDirs) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, exeName);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Continue searching
    }
  }
  return null;
}

export function sanitizeLabel(value, maxLen = 80) {
  const cleaned = String(value ?? '')
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ')
    .replace(/\p{Cf}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(cleaned);
  if (chars.length <= maxLen) return cleaned;
  return `${chars.slice(0, Math.max(0, maxLen - 3)).join('')}...`;
}

export function safeQuote(value, maxLen = 80) {
  return JSON.stringify(sanitizeLabel(value, maxLen));
}

export function resolveTargetDir(payload) {
  const candidates = [];
  if (typeof payload.cwd === 'string' && payload.cwd.trim()) candidates.push(payload.cwd.trim());
  if (Array.isArray(payload.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) candidates.push(p.trim());
    }
  }
  for (const dir of candidates) {
    try {
      if (fs.statSync(dir).isDirectory()) return path.resolve(dir);
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export function findGitRoot(startDir) {
  let cur = path.resolve(startDir);
  while (true) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
    } catch {
      return null;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

export function safeReadText(filePath, maxBytes = 262144) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    const fd = fs.openSync(filePath, 'r');
    try {
      const len = Math.min(stat.size, maxBytes);
      const buf = Buffer.alloc(len);
      const bytesRead = fs.readSync(fd, buf, 0, len, 0);
      return buf.subarray(0, bytesRead).toString('utf8').replace(/^\uFEFF/, '');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function isUncPath(p) {
  return /^[/\\]{2}/.test(String(p || ''));
}

function canonicalPath(p) {
  try {
    return fs.realpathSync(p).toLowerCase();
  } catch {
    return path.resolve(p).toLowerCase();
  }
}

function resolveGitDirSafe(repoRoot) {
  const dotGit = path.join(repoRoot, '.git');
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return { ok: true, gitDir: dotGit };
    if (st.isFile()) {
      if (st.size > 4096) return { ok: false, reason: 'oversized .git file pointer' };
      const text = safeReadText(dotGit, 4096) || '';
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

/**
 * Audits a Git config file using Git's own `config.c` parser in isolated mode:
 *   `git --no-pager config --no-includes --file <configPath> --null --list`
 *   with `cwd = path.dirname(gitExe)` (never performs repo discovery or follows includes).
 * Eliminates all custom-INI parser differentials while keeping UNC includes blocked.
 */
function auditConfigFileRecursive(gitExe, env, configPath, gitDir, repoRoot, depth, visited) {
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

  const keyPath = canonicalPath(configPath);
  if (visited.has(keyPath)) return { ok: true };
  visited.add(keyPath);

  const res = spawnSync(
    gitExe,
    ['--no-pager', 'config', '--no-includes', '--file', configPath, '--null', '--list'],
    {
      cwd: path.dirname(gitExe),
      env,
      encoding: 'utf8',
      timeout: 1500,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      shell: false,
    }
  );
  if (res.error || res.status !== 0) {
    return { ok: false, reason: 'unparseable repo-local git config rejected' };
  }

  const pendingIncludes = [];
  for (const entry of (res.stdout || '').split('\0')) {
    if (!entry) continue;
    const nl = entry.indexOf('\n');
    const rawKey = nl === -1 ? entry : entry.slice(0, nl);
    const keyLower = rawKey.toLowerCase();
    // Preserve exact value (including leading/trailing whitespace inside quotes)
    const val = nl === -1 ? '' : entry.slice(nl + 1);

    if (/^includeif\./.test(keyLower)) {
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

    if (keyLower === 'core.worktree') {
      if (!val || isUncPath(val)) {
        return { ok: false, reason: 'repo-local core.worktree UNC/empty path rejected' };
      }
      const resolvedWt = path.resolve(gitDir, val);
      if (canonicalPath(resolvedWt) !== canonicalPath(repoRoot)) {
        return { ok: false, reason: 'repo-local core.worktree points outside workspace' };
      }
      continue;
    }

    if ((keyLower === 'core.excludesfile' || keyLower === 'core.attributesfile') && isUncPath(val)) {
      return { ok: false, reason: `repo-local ${keyLower} UNC path rejected` };
    }
  }

  for (const incPath of pendingIncludes) {
    const incRes = auditConfigFileRecursive(gitExe, env, incPath, gitDir, repoRoot, depth + 1, visited);
    if (!incRes.ok) return incRes;
  }

  return { ok: true };
}

/**
 * Preflight before invoking `git status` or `git ls-files`.
 * Inspects `.git/config`, `config.worktree`, linked worktree `commondir/config`,
 * and any safe local `[include]` targets via Git's isolated `--no-includes --file` parser.
 */
export function checkRepoGitSafety(gitExe, repoRoot, env) {
  if (!gitExe) return { ok: false, reason: 'git executable not found in trusted PATH' };

  const gitDirRes = resolveGitDirSafe(repoRoot);
  if (!gitDirRes.ok) return gitDirRes;

  const { gitDir } = gitDirRes;
  const configCandidates = [path.join(gitDir, 'config'), path.join(gitDir, 'config.worktree')];

  const commonDirFile = path.join(gitDir, 'commondir');
  if (fs.existsSync(commonDirFile)) {
    const commonRel = (safeReadText(commonDirFile, 4096) || '').trim();
    if (!commonRel || isUncPath(commonRel)) return { ok: false, reason: 'unsafe commondir rejected' };
    configCandidates.push(path.join(path.resolve(gitDir, commonRel), 'config'));
  }

  const visited = new Set();
  for (const cfgPath of configCandidates) {
    const res = auditConfigFileRecursive(gitExe, env, cfgPath, gitDir, repoRoot, 0, visited);
    if (!res.ok) return res;
  }

  return { ok: true, gitDir };
}
