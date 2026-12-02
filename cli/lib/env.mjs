import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Parse a .env file into a key-value map without mutating process.env.
 * Supports comments (#), optional `export ` prefix, and single/double quotes.
 */
export function parseDotEnv(content) {
  const result = {};
  for (const rawLine of String(content || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

export function loadDotEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return {};
  return parseDotEnv(fs.readFileSync(envPath, 'utf8'));
}

function firstExistingPath(candidates) {
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function getEnvVar(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined) {
    return env[key];
  }
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && v !== undefined) {
      return v;
    }
  }
  return undefined;
}

export function findExecutableInPath(name, envPath = getEnvVar(process.env, 'PATH') || '') {
  const isWin = process.platform === 'win32';
  const exts = isWin ? ['.exe', '.cmd', '.bat', ''] : [''];
  const dirs = envPath.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name.endsWith(ext) ? name : `${name}${ext}`);
      if (fs.existsSync(candidate)) {
        try {
          if (fs.statSync(candidate).isFile()) return candidate;
        } catch {
          // ignore inaccessible entries
        }
      }
    }
  }
  return null;
}

/**
 * Resolve portable paths and runtime settings for adapters and doctor.
 */
export function resolveRuntimeContext({
  repoRoot,
  homeDir = os.homedir(),
  env = process.env,
  dotEnv = null,
} = {}) {
  const resolvedRepoRoot = path.resolve(repoRoot);
  const resolvedHomeDir = path.resolve(homeDir);
  const fileEnv = dotEnv ?? loadDotEnvFile(path.join(resolvedRepoRoot, '.env'));
  const mergedEnv = { ...fileEnv, ...Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v !== '')) };

  const opengrepRulesDir =
    getEnvVar(mergedEnv, 'OPENGREP_RULES_DIR') ||
    firstExistingPath([
      ...(process.platform === 'win32' ? ['D:\\Development\\opengrep-rules'] : []),
      path.join(resolvedHomeDir, 'opengrep-rules'),
      path.join(resolvedHomeDir, '.opengrep-rules'),
    ]) ||
    path.join(resolvedHomeDir, 'opengrep-rules');

  return {
    repoRoot: resolvedRepoRoot,
    homeDir: resolvedHomeDir,
    context7ApiKey: getEnvVar(mergedEnv, 'CONTEXT7_API_KEY') || '',
    opengrepRulesDir,
    env: mergedEnv,
  };
}
