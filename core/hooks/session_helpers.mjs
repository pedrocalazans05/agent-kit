import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeReadText, sanitizeLabel } from './git_safety.mjs';

const MAX_MEMORY_JSONL_BYTES = 2 * 1024 * 1024;
const DEFAULT_TOOL_TIMEOUT_MS = 1200;

export function truncateCodePointSafe(text, maxChars, suffix = '\n... [snapshot truncated]') {
  const str = String(text ?? '');
  if (str.length <= maxChars) return str;
  const effectiveSuffix = maxChars >= suffix.length ? suffix : '';
  const maxBody = Math.max(0, maxChars - effectiveSuffix.length);
  let out = '';
  for (const ch of Array.from(str)) {
    if (out.length + ch.length > maxBody) break;
    out += ch;
  }
  return `${out}${effectiveSuffix}`;
}

export function resolveMemoryDecisionsPath(env = process.env) {
  if (typeof env.MEMORY_DECISIONS_PATH === 'string' && env.MEMORY_DECISIONS_PATH.trim()) {
    return path.resolve(env.MEMORY_DECISIONS_PATH.trim());
  }
  const home = env.USERPROFILE || env.HOME || os.homedir();
  return path.join(home, '.agent-memory', 'memory-decisions.jsonl');
}

export function collectRepoNames(targetDir, gitRoot = null) {
  const raw = [];
  for (const dir of [targetDir, gitRoot]) {
    if (!dir || typeof dir !== 'string') continue;
    const base = path.basename(path.resolve(dir));
    if (!base || base === '.' || base === '..' || /^[A-Za-z]:$/.test(base)) continue;
    raw.push(base);
  }
  const seen = new Set();
  const out = [];
  for (const name of raw) {
    const key = name.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(name);
    }
  }
  return out;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildRepoMatchers(repoNames) {
  const list = Array.isArray(repoNames) ? repoNames : repoNames ? [repoNames] : [];
  const matchers = [];
  for (const raw of list) {
    const name = String(raw || '').trim();
    if (!name) continue;
    const esc = escapeRegExp(name);
    matchers.push(new RegExp(`(?:^|[^a-z0-9_-])repo:${esc}(?:$|[^a-z0-9_-])`, 'i'));
    if (name.length >= 3) {
      matchers.push(new RegExp(`(?:^|[^a-z0-9_-])${esc}(?:$|[^a-z0-9_-])`, 'i'));
    }
  }
  return matchers;
}

function entityMatchesRepo(entity, matchers) {
  if (matchers.length === 0) return false;
  const candidates = [entity.name, entity.entityType];
  if (Array.isArray(entity.observations)) {
    for (const obs of entity.observations) {
      if (typeof obs === 'string') candidates.push(obs);
    }
  }
  for (const field of candidates) {
    if (typeof field !== 'string' || !field) continue;
    if (matchers.some((re) => re.test(field))) return true;
  }
  return false;
}

/**
 * Reads `~/.agent-memory/memory-decisions.jsonl`, filters entities mentioning the current repo,
 * and returns a compact sanitized bullet summary (0 MCP tool calls).
 */
export function extractRepoMemoryDecisions(jsonlPath, repoNames, maxChars = 450) {
  if (!jsonlPath || maxChars <= 0) return '';
  let stat;
  try {
    stat = fs.lstatSync(jsonlPath);
  } catch {
    return '';
  }
  if (stat.isSymbolicLink() || !stat.isFile()) return '';

  const text = safeReadText(jsonlPath, MAX_MEMORY_JSONL_BYTES);
  if (!text) return '';

  const matchers = buildRepoMatchers(repoNames);
  if (matchers.length === 0) return '';

  const bullets = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object' || obj.type !== 'entity') continue;
    if (!entityMatchesRepo(obj, matchers)) continue;

    const name = sanitizeLabel(obj.name || '', 48);
    if (!name) continue;
    const entityType = sanitizeLabel(obj.entityType || '', 24);
    const obsList = (Array.isArray(obj.observations) ? obj.observations : [])
      .map((o) => sanitizeLabel(o, 110))
      .filter(Boolean);
    const obsText = obsList.slice(0, 3).join('; ');
    const header = entityType ? `${name} (${entityType})` : name;
    bullets.push(obsText ? `  * ${header}: ${obsText}` : `  * ${header}`);
  }

  if (bullets.length === 0) return '';
  return truncateCodePointSafe(bullets.join('\n'), maxChars, '...');
}

export function resolveTrustedTool(cmdName, pathDirs = []) {
  const exeName = process.platform === 'win32' ? `${cmdName}.exe` : cmdName;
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

export function parseFdEntries(stdout, maxEntries = 20) {
  const entries = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const clean = sanitizeLabel(rawLine.replace(/\\/g, '/').replace(/\/$/, ''), 48);
    if (!clean) continue;
    entries.push(clean);
    if (entries.length >= maxEntries) break;
  }
  return entries;
}

export function parseTokeiCompact(stdout, maxLangs = 5) {
  const langs = [];
  let totalCode = null;
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9+#._ /-]+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(rawLine);
    if (!m) continue;
    const name = sanitizeLabel(m[1], 24);
    const code = Number(m[4]);
    if (!name || !Number.isFinite(code)) continue;
    if (/^Language$/i.test(name)) continue;
    if (/^Total$/i.test(name)) {
      totalCode = code;
      continue;
    }
    if (code > 0) {
      langs.push({ name, code });
    }
  }
  if (langs.length === 0) return '';
  langs.sort((a, b) => b.code - a.code);
  const top = langs
    .slice(0, maxLangs)
    .map((l) => `${l.name}:${l.code}`)
    .join(', ');
  return totalCode !== null ? `${top} (code=${totalCode})` : top;
}

export function collectFdAndTokeiSummary(
  targetDir,
  { pathDirs = [], env = process.env, timeoutMs = DEFAULT_TOOL_TIMEOUT_MS, maxChars = 350 } = {},
) {
  const fdExe = resolveTrustedTool('fd', pathDirs);
  const tokeiExe = resolveTrustedTool('tokei', pathDirs);
  if (!fdExe && !tokeiExe) {
    return { repoMap: '', languages: '' };
  }

  let repoMap = '';
  let languages = '';

  if (fdExe) {
    const res = spawnSync(fdExe, ['--max-depth', '3', '--color', 'never', '--max-results', '20'], {
      cwd: targetDir,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 512 * 1024,
      windowsHide: true,
      shell: false,
    });
    if (!res.error && res.status === 0 && res.stdout) {
      const entries = parseFdEntries(res.stdout, 20);
      if (entries.length > 0) {
        repoMap = entries.join(', ');
      }
    }
  }

  if (tokeiExe) {
    const res = spawnSync(tokeiExe, ['--compact'], {
      cwd: targetDir,
      env,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 512 * 1024,
      windowsHide: true,
      shell: false,
    });
    if (!res.error && res.status === 0 && res.stdout) {
      languages = parseTokeiCompact(res.stdout, 5);
    }
  }

  // Enforce combined <= maxChars budget across repoMap + languages
  const sepOverhead = repoMap && languages ? 2 : 0;
  if (repoMap.length + languages.length + sepOverhead > maxChars) {
    const langBudget = languages ? Math.min(languages.length, Math.floor(maxChars * 0.45)) : 0;
    if (languages && languages.length > langBudget) {
      languages = truncateCodePointSafe(languages, langBudget, '...');
    }
    const mapBudget = Math.max(0, maxChars - languages.length - sepOverhead);
    if (repoMap && repoMap.length > mapBudget) {
      repoMap = mapBudget >= 24 ? truncateCodePointSafe(repoMap, mapBudget, '...') : '';
    }
  }

  return { repoMap, languages };
}
