#!/usr/bin/env node
/**
 * Detached background worker triggered by `stop_hygiene.mjs`.
 * Re-indexes a git repository via `codebase-memory-mcp cli` ONLY IF:
 *  1. `codebase-memory-mcp` binary is available,
 *  2. per-repo cooldown (default 15s) is not active, and
 *  3. the repository is already registered in `list_projects`.
 */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_COOLDOWN_MS = 15_000;

export function normalizeRepoPath(rawPath, { platform = process.platform } = {}) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  let p = rawPath.trim().replace(/^\\\\\?\\/, '');
  if (!p) return '';

  // Resolve symlinks/case when the path exists on the local filesystem
  if (platform === process.platform) {
    try {
      if (fs.existsSync(p)) {
        p = fs.realpathSync(p).replace(/^\\\\\?\\/, '');
      }
    } catch {
      // Keep raw normalized path
    }
  }

  p = p.replace(/\\/g, '/');
  // Collapse internal redundant slashes while preserving leading UNC `//` if any
  const hasUnc = p.startsWith('//');
  p = (hasUnc ? '//' + p.slice(2).replace(/\/+/g, '/') : p.replace(/\/+/g, '/'));

  // Strip trailing slash unless root (`/` or `C:/`)
  if (p.length > 1 && p.endsWith('/') && !/^[A-Za-z]:\/$/.test(p)) {
    p = p.slice(0, -1);
  }

  return platform === 'win32' ? p.toLowerCase() : p;
}

export function resolveCodebaseMemoryExe({
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
} = {}) {
  const exeName = platform === 'win32' ? 'codebase-memory-mcp.exe' : 'codebase-memory-mcp';

  const isFile = (candidate) => {
    try {
      return Boolean(candidate && path.isAbsolute(candidate) && fs.statSync(candidate).isFile());
    } catch {
      return false;
    }
  };

  if (isFile(env.CODEBASE_MEMORY_MCP_BIN)) {
    return env.CODEBASE_MEMORY_MCP_BIN;
  }

  const sep = platform === 'win32' ? ';' : ':';
  const pathDirs = String(env.Path || env.PATH || '').split(sep).filter(Boolean);
  for (const dir of pathDirs) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, exeName);
    if (isFile(candidate)) return candidate;
  }

  const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
  const fallbacks = [
    path.join(localAppData, 'Programs', 'codebase-memory-mcp', exeName),
    path.join(homeDir, '.local', 'bin', exeName),
  ];
  for (const candidate of fallbacks) {
    if (isFile(candidate)) return candidate;
  }

  return null;
}

export function parseListProjectsOutput(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return [];

  // 1. JSON formats: `{ projects: [...] }`, `[...]`, or MCP envelope `{ content: [{ type: 'text', text }] }`
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) {
        return parsed.filter((p) => p && typeof p.root_path === 'string');
      }
      if (parsed && Array.isArray(parsed.projects)) {
        return parsed.projects.filter((p) => p && typeof p.root_path === 'string');
      }
      if (parsed && Array.isArray(parsed.content)) {
        const collected = [];
        for (const item of parsed.content) {
          if (item?.type === 'text' && typeof item.text === 'string') {
            collected.push(...parseListProjectsOutput(item.text));
          }
        }
        return collected;
      }
    } catch {
      // Fall through to tree/text parsing
    }
  }

  // 2. Tree text format:
  //    projects: 1  (cols: name root_path branch)
  //      D-Games-xcl D:/Games/xcl rx580-mesh-vs-fallback
  const projects = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line || /^(?:projects:|total:|returned:|has_more:)/i.test(line.trim())) continue;
    if (!/^\s+/.test(line)) continue;
    const trimmed = line.trim();
    const parts = trimmed.split(/\s+/);
    if (parts.length === 2) {
      projects.push({ name: parts[0], root_path: parts[1], branch: null });
    } else if (parts.length >= 3) {
      const name = parts[0];
      const branch = parts[parts.length - 1];
      const rootPath = trimmed.slice(name.length, trimmed.length - branch.length).trim();
      if (rootPath) {
        projects.push({ name, root_path: rootPath, branch });
      }
    }
  }
  return projects;
}

export function findMatchingIndexedProject(projects, gitRoot, opts = {}) {
  const targetNorm = normalizeRepoPath(gitRoot, opts);
  if (!targetNorm || !Array.isArray(projects)) return null;
  for (const proj of projects) {
    if (!proj || typeof proj.root_path !== 'string') continue;
    if (normalizeRepoPath(proj.root_path, opts) === targetNorm) {
      return proj;
    }
  }
  return null;
}

export function acquireRepoCooldownLock(
  repoPath,
  { cooldownMs = DEFAULT_COOLDOWN_MS, lockDir = os.tmpdir(), now = Date.now(), platform = process.platform } = {},
) {
  const norm = normalizeRepoPath(repoPath, { platform });
  const hash = crypto.createHash('sha256').update(norm).digest('hex').slice(0, 20);
  const lockPath = path.join(lockDir, `cbm-reindex-${hash}.lock`);

  try {
    if (fs.existsSync(lockPath)) {
      let prevTs = 0;
      try {
        const raw = fs.readFileSync(lockPath, 'utf8');
        const parsed = JSON.parse(raw);
        if (typeof parsed?.timestamp === 'number' && Number.isFinite(parsed.timestamp)) {
          prevTs = parsed.timestamp;
        }
      } catch {
        // Fallback to mtime
      }
      if (!prevTs) {
        try {
          prevTs = fs.statSync(lockPath).mtimeMs;
        } catch {
          prevTs = 0;
        }
      }
      const elapsed = now - prevTs;
      if (elapsed >= 0 && elapsed < cooldownMs) {
        return { allowed: false, lockPath, remainingMs: cooldownMs - elapsed };
      }
    }

    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, timestamp: now, repo: norm }),
      { encoding: 'utf8', mode: 0o600 },
    );
    return { allowed: true, lockPath, remainingMs: 0 };
  } catch {
    return { allowed: true, lockPath, remainingMs: 0 };
  }
}

function defaultExecCmd(exe, args, { timeoutMs = 15000 } = {}) {
  const res = spawnSync(exe, args, {
    cwd: os.tmpdir(),
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    shell: false,
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

export function runStopReindex(
  gitRoot,
  {
    env = process.env,
    homeDir = os.homedir(),
    platform = process.platform,
    lockDir = os.tmpdir(),
    cooldownMs = DEFAULT_COOLDOWN_MS,
    now = Date.now(),
    exePath = undefined,
    execCmd = defaultExecCmd,
  } = {},
) {
  if (!gitRoot || typeof gitRoot !== 'string') {
    return { ok: true, action: 'skipped', reason: 'missing_git_root' };
  }
  try {
    if (!fs.statSync(gitRoot).isDirectory()) {
      return { ok: true, action: 'skipped', reason: 'invalid_git_root' };
    }
  } catch {
    return { ok: true, action: 'skipped', reason: 'invalid_git_root' };
  }

  const exe = exePath !== undefined ? exePath : resolveCodebaseMemoryExe({ env, homeDir, platform });
  if (!exe) {
    return { ok: true, action: 'skipped', reason: 'exe_not_found' };
  }

  const lock = acquireRepoCooldownLock(gitRoot, { cooldownMs, lockDir, now, platform });
  if (!lock.allowed) {
    return { ok: true, action: 'skipped', reason: 'cooldown', remainingMs: lock.remainingMs };
  }

  const listRes = execCmd(exe, ['cli', '--quiet', 'list_projects', '--format', 'json'], { timeoutMs: 10000 });
  if (!listRes.ok) {
    return { ok: false, action: 'error', reason: 'list_projects_failed' };
  }

  const projects = parseListProjectsOutput(listRes.stdout);
  const match = findMatchingIndexedProject(projects, gitRoot, { platform });
  if (!match) {
    return { ok: true, action: 'skipped', reason: 'not_indexed' };
  }

  const targetRepoPath = match.root_path || gitRoot;
  const idxRes = execCmd(
    exe,
    ['cli', '--quiet', 'index_repository', JSON.stringify({ repo_path: targetRepoPath })],
    { timeoutMs: 60000 },
  );
  return {
    ok: Boolean(idxRes.ok),
    action: idxRes.ok ? 'reindexed' : 'error',
    repo_path: targetRepoPath,
    ...(idxRes.ok ? {} : { reason: 'index_repository_failed' }),
  };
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
  try {
    runStopReindex(process.argv[2]);
  } catch {
    // Detached background worker never surfaces errors to Stop hook
  }
}
