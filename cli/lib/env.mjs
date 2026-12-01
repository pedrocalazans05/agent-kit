import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Parse a .env file into a key-value map without mutating process.env.
 * Supports comments (#), optional `export ` prefix, and single/double quotes.
 */
export function parseDotEnv(content) {
  const result = {};
  for (const rawLine of content.split(/\r?\n/)) {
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

export function findExecutableInPath(name, envPath = process.env.PATH || '') {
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
 * Resolve all portable paths and runtime settings for adapters and doctor.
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

  const isWin = process.platform === 'win32';
  const localAppData = mergedEnv.LOCALAPPDATA || path.join(resolvedHomeDir, 'AppData', 'Local');

  const memoryDecisionsPath = mergedEnv.MEMORY_DECISIONS_PATH
    ? path.resolve(mergedEnv.MEMORY_DECISIONS_PATH)
    : path.join(resolvedHomeDir, '.agent-memory', 'memory-decisions.jsonl');

  const codebaseMemoryBin =
    mergedEnv.CODEBASE_MEMORY_MCP_BIN ||
    findExecutableInPath('codebase-memory-mcp', mergedEnv.PATH) ||
    firstExistingPath([
      path.join(localAppData, 'Programs', 'codebase-memory-mcp', isWin ? 'codebase-memory-mcp.exe' : 'codebase-memory-mcp'),
      path.join(resolvedHomeDir, '.local', 'bin', isWin ? 'codebase-memory-mcp.exe' : 'codebase-memory-mcp'),
    ]) ||
    path.join(localAppData, 'Programs', 'codebase-memory-mcp', isWin ? 'codebase-memory-mcp.exe' : 'codebase-memory-mcp');

  const opengrepRulesDir =
    mergedEnv.OPENGREP_RULES_DIR ||
    firstExistingPath([
      'D:\\Development\\opengrep-rules',
      path.join(resolvedHomeDir, 'opengrep-rules'),
      path.join(resolvedHomeDir, '.opengrep-rules'),
    ]) ||
    path.join(resolvedHomeDir, 'opengrep-rules');

  const psqlExe = findExecutableInPath('psql', mergedEnv.PATH);
  const postgresBinDir =
    mergedEnv.POSTGRES_BIN_DIR ||
    (psqlExe ? path.dirname(psqlExe) : null) ||
    firstExistingPath([
      'D:\\Development\\postgresql-19.0-1-windows-x64-binaries\\pgsql\\bin',
    ]) ||
    '';

  return {
    repoRoot: resolvedRepoRoot,
    homeDir: resolvedHomeDir,
    context7ApiKey: mergedEnv.CONTEXT7_API_KEY || '',
    memoryDecisionsPath,
    codebaseMemoryBin,
    opengrepRulesDir,
    postgresBinDir,
    npxCmd: isWin ? 'npx.cmd' : 'npx',
    env: mergedEnv,
  };
}
