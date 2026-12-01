#!/usr/bin/env node
/**
 * Polyglot Background-Daemon LSP + Fast Stateless Outline CLI (`lsp-ctl`).
 * Zero third-party dependencies (Node.js stdlib only). Windows-first.
 *
 * Fast stateless commands (NO daemon spawned, <50ms via Universal Ctags):
 *   lsp-ctl outline <file> [--lsp] [--limit <n>] [--json]
 *   lsp-ctl snippet <file> <symbol> [--context <n>] [--max-lines <n>] [--json]
 *
 * Semantic LSP commands (backed by a detached per-(workspace,lang) daemon on 127.0.0.1):
 *   lsp-ctl def <file>:<line>[:<col>] [--symbol <name>] [--timeout <secs>] [--idle-mins <n>] [--json]
 *   lsp-ctl refs <file>:<line>[:<col>] [--symbol <name>] [--limit <n>] [--no-decl] [--timeout <secs>] [--json]
 *   lsp-ctl hover <file>:<line>[:<col>] [--symbol <name>] [--timeout <secs>] [--json]
 *   lsp-ctl symbols <query> [--workspace <dir>] [--lang <lang>] [--limit <n>] [--timeout <secs>] [--json]
 *   lsp-ctl diag <file> [--wait <ms>] [--timeout <secs>] [--json]
 *   lsp-ctl status [--json]
 *   lsp-ctl stop [--all | --workspace <dir> [--lang <lang>]]
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_IDLE_MINS = 20;
const DEFAULT_TIMEOUT_SECS = 25;
const DEFAULT_REFS_LIMIT = 50;
const DEFAULT_SYMBOLS_LIMIT = 50;
const DEFAULT_OUTLINE_LIMIT = 200;
const DEFAULT_SNIPPET_MAX_LINES = 160;
const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;
const MAX_LSP_MESSAGE_BYTES = 64 * 1024 * 1024;
const DAEMON_INIT_TIMEOUT_MS = 25000;
const SPAWN_WAIT_TIMEOUT_MS = 30000;
const LOCK_STALE_MS = 35000;
const CMD_METACHAR_RE = /[&|<>^%!\r\n"]/;

const WINGET_PKG_PATTERN = /^(UniversalCtags\.Ctags|LLVM\.LLVM|rust-lang\.|GoLang\.Go)/i;

export const LANGUAGE_REGISTRY = {
  rust: {
    id: 'rust',
    extensions: ['.rs'],
    markers: ['Cargo.toml'],
    preferOuterMarker: { file: 'Cargo.toml', contains: '[workspace]' },
    servers: [{ cmd: 'rust-analyzer', args: [] }],
    installHint: 'rustup component add rust-analyzer',
  },
  typescript: {
    id: 'typescript',
    extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
    markers: ['tsconfig.json', 'jsconfig.json', 'package.json'],
    servers: [{ cmd: 'typescript-language-server', args: ['--stdio'] }],
    installHint: 'npm install -g typescript typescript-language-server',
  },
  python: {
    id: 'python',
    extensions: ['.py', '.pyi'],
    markers: ['pyproject.toml', 'pyrightconfig.json', '.git'],
    servers: [
      { cmd: 'basedpyright-langserver', args: ['--stdio'] },
      { cmd: 'pyright-langserver', args: ['--stdio'] },
      { cmd: 'pylsp', args: [] },
    ],
    installHint: 'uv tool install basedpyright',
  },
  go: {
    id: 'go',
    extensions: ['.go'],
    markers: ['go.mod'],
    servers: [{ cmd: 'gopls', args: [] }],
    installHint: 'go install golang.org/x/tools/gopls@latest',
  },
  cpp: {
    id: 'cpp',
    extensions: ['.c', '.h', '.cpp', '.hpp', '.cc', '.cxx', '.hxx'],
    markers: ['compile_commands.json', 'CMakeLists.txt', '.git'],
    servers: [{ cmd: 'clangd', args: [] }],
    installHint: 'winget install LLVM.LLVM',
  },
  csharp: {
    id: 'csharp',
    extensions: ['.cs'],
    markers: ['*.sln', '*.slnx', '*.csproj'],
    preferOuterGlobs: ['*.sln', '*.slnx'],
    servers: [{ cmd: 'csharp-ls', args: [] }],
    installHint: 'dotnet tool install --global csharp-ls',
  },
};

const LANG_ALIASES = {
  rs: 'rust',
  rust: 'rust',
  ts: 'typescript',
  tsx: 'typescript',
  js: 'typescript',
  jsx: 'typescript',
  javascript: 'typescript',
  typescript: 'typescript',
  py: 'python',
  python: 'python',
  go: 'go',
  golang: 'go',
  c: 'cpp',
  cpp: 'cpp',
  'c++': 'cpp',
  cs: 'csharp',
  csharp: 'csharp',
  'c#': 'csharp',
};

const DECLARATION_SKIP_WORDS = new Set([
  'pub', 'crate', 'super', 'async', 'unsafe', 'const', 'static', 'extern',
  'fn', 'struct', 'enum', 'trait', 'impl', 'type', 'mod', 'let', 'mut', 'ref',
  'export', 'default', 'function', 'class', 'interface', 'declare', 'abstract',
  'readonly', 'public', 'private', 'protected', 'internal', 'virtual', 'override',
  'sealed', 'partial', 'record', 'var', 'val', 'def', 'func', 'package',
  'return', 'await', 'yield', 'new', 'using', 'import', 'from', 'use',
  'inline', 'constexpr', 'typename', 'template', 'namespace', 'struct',
  'void', 'int', 'bool', 'char', 'float', 'double', 'auto', 'unsigned', 'signed',
]);

const CTAGS_KIND_SHORT = {
  function: 'fn',
  method: 'fn',
  implementation: 'impl',
  struct: 'struct',
  enum: 'enum',
  enumerator: 'variant',
  trait: 'trait',
  interface: 'iface',
  class: 'class',
  constant: 'const',
  variable: 'var',
  module: 'mod',
  namespace: 'ns',
  package: 'pkg',
  typedef: 'type',
  type: 'type',
  alias: 'type',
  macro: 'macro',
  field: 'field',
  member: 'field',
  property: 'prop',
};

const LSP_SYMBOL_KIND_NAMES = {
  1: 'file', 2: 'mod', 3: 'ns', 4: 'pkg', 5: 'class', 6: 'fn', 7: 'prop',
  8: 'field', 9: 'ctor', 10: 'enum', 11: 'iface', 12: 'fn', 13: 'var',
  14: 'const', 15: 'str', 16: 'num', 17: 'bool', 18: 'arr', 19: 'obj',
  20: 'key', 21: 'null', 22: 'variant', 23: 'struct', 24: 'event',
  25: 'op', 26: 'tparam',
};

const LSP_SEVERITY_NAMES = {
  1: 'ERROR',
  2: 'WARN',
  3: 'INFO',
  4: 'HINT',
};

// ---------------------------------------------------------------------------
// Path, Environment, & Binary Discovery
// ---------------------------------------------------------------------------

export function getStateDir() {
  if (process.env.LSP_CTL_STATE_DIR) {
    return path.resolve(process.env.LSP_CTL_STATE_DIR);
  }
  const base = process.env.LOCALAPPDATA || os.tmpdir();
  return path.join(base, 'agy-lsp-ctl');
}

export function canonicalizePath(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export function normalizePathKey(p) {
  const c = canonicalizePath(p);
  return process.platform === 'win32' ? c.toLowerCase() : c;
}

export function stateFilePathFor(workspaceRoot, lang, stateDir = getStateDir()) {
  const normWs = normalizePathKey(workspaceRoot);
  const hash = crypto.createHash('sha256').update(`${normWs}\0${lang}`).digest('hex').slice(0, 24);
  return path.join(stateDir, `${hash}.json`);
}

function dirHasExe(dirPath) {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true }).some((e) => e.isFile() && /\.exe$/i.test(e.name));
  } catch {
    return false;
  }
}

export function buildSearchDirs(workspaceRoot = null, { lang = null, baseEnv = process.env } = {}) {
  const sep = process.platform === 'win32' ? ';' : ':';
  const existing = (baseEnv.Path || baseEnv.PATH || '').split(sep).filter(Boolean);
  const extra = [];

  const userProfile = baseEnv.USERPROFILE || baseEnv.HOME;
  if (userProfile) {
    extra.push(
      path.join(userProfile, '.cargo', 'bin'),
      path.join(userProfile, '.local', 'bin'),
      path.join(userProfile, 'go', 'bin'),
      path.join(userProfile, '.dotnet', 'tools')
    );
  }

  if (baseEnv.APPDATA) {
    extra.push(path.join(baseEnv.APPDATA, 'npm'));
  }

  if (process.platform === 'win32') {
    extra.push('C:\\Program Files\\LLVM\\bin');
  }

  const localAppData = baseEnv.LOCALAPPDATA;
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
                  if (dirHasExe(subDir)) extra.push(subDir);
                }
              }
            } catch {
              // Ignore
            }
          }
        }
      } catch {
        // Ignore
      }
    }
  }

  // Workspace-local bins are NEVER placed ahead of trusted PATH and are strictly opt-in
  // for TypeScript/Python to prevent untrusted repo binary hijacking.
  if (workspaceRoot && baseEnv.LSP_CTL_ALLOW_WORKSPACE_BIN === '1') {
    if (lang === 'typescript') {
      extra.push(path.join(workspaceRoot, 'node_modules', '.bin'));
    } else if (lang === 'python') {
      extra.push(path.join(workspaceRoot, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin'));
    }
  }

  const merged = [];
  const seen = new Set();
  for (const dir of [...existing, ...extra]) {
    if (!dir || !path.isAbsolute(dir)) continue;
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (!seen.has(key) && fs.existsSync(dir)) {
      seen.add(key);
      merged.push(dir);
    }
  }
  return merged;
}

function tryUnwrapNpmCmdShim(cmdFilePath) {
  try {
    const text = fs.readFileSync(cmdFilePath, 'utf8');
    // Standard npm .cmd shim references "%dp0%\node_modules\...\cli.js" or "%~dp0\..."
    const m = /"%?~?dp0%?[\\/]+([^"\r\n]+\.(?:m?c?js))"/i.exec(text);
    if (m) {
      const target = path.resolve(path.dirname(cmdFilePath), m[1]);
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        return target;
      }
    }
  } catch {
    // Ignore
  }
  return null;
}

export function resolveExecutable(cmdName, searchDirs, { exeOnly = false, extraArgs = [] } = {}) {
  if (path.isAbsolute(cmdName)) {
    if (fs.existsSync(cmdName) && fs.statSync(cmdName).isFile()) {
      return { command: cmdName, prefixArgs: [], display: cmdName };
    }
    return null;
  }

  const exts = process.platform === 'win32' ? (exeOnly ? ['.exe'] : ['.exe', '.cmd', '.bat']) : [''];
  for (const dir of searchDirs) {
    if (!path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `${cmdName}${ext}`);
      try {
        if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) continue;
        if (process.platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
          const jsTarget = tryUnwrapNpmCmdShim(candidate);
          if (jsTarget) {
            return { command: process.execPath, prefixArgs: [jsTarget], display: candidate };
          }
          // Block BatBadBut (CVE-2024-27980): refuse cmd.exe wrapper if path or any arg has cmd metacharacters
          if (CMD_METACHAR_RE.test(candidate) || extraArgs.some((a) => CMD_METACHAR_RE.test(String(a)))) {
            continue;
          }
          return {
            command: process.env.ComSpec || 'cmd.exe',
            prefixArgs: ['/d', '/c', candidate],
            display: candidate,
          };
        }
        return { command: candidate, prefixArgs: [], display: candidate };
      } catch {
        // Continue
      }
    }
  }
  return null;
}

export function resolveLanguageServer(lang, workspaceRoot) {
  if (process.env.LSP_CTL_SERVER_OVERRIDE) {
    try {
      const ov = JSON.parse(process.env.LSP_CTL_SERVER_OVERRIDE);
      if (
        ov &&
        typeof ov.command === 'string' &&
        ov.command.length > 0 &&
        Array.isArray(ov.args) &&
        ov.args.every((a) => typeof a === 'string')
      ) {
        return {
          command: ov.command,
          args: ov.args,
          display: `${ov.command} ${ov.args.join(' ')}`.trim(),
        };
      }
    } catch {
      // Fall through to registry
    }
  }

  const spec = LANGUAGE_REGISTRY[lang];
  if (!spec) return null;
  const searchDirs = buildSearchDirs(workspaceRoot, { lang });
  for (const srv of spec.servers) {
    const resolved = resolveExecutable(srv.cmd, searchDirs, { extraArgs: srv.args });
    if (resolved) {
      return {
        command: resolved.command,
        args: [...resolved.prefixArgs, ...srv.args],
        display: resolved.display,
      };
    }
  }
  return null;
}

export function detectLanguageFromFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  for (const [lang, spec] of Object.entries(LANGUAGE_REGISTRY)) {
    if (spec.extensions.includes(ext)) return lang;
  }
  return null;
}

export function getLspLanguageId(filePath, lang) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.tsx') return 'typescriptreact';
  if (ext === '.jsx') return 'javascriptreact';
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return 'javascript';
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'typescript';
  if (ext === '.c' || ext === '.h') return 'c';
  if (lang === 'cpp') return 'cpp';
  return lang || 'plaintext';
}

function matchesMarkerInDir(dir, marker) {
  if (!marker.includes('*')) {
    return fs.existsSync(path.join(dir, marker));
  }
  const regex = new RegExp(`^${marker.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i');
  try {
    return fs.readdirSync(dir).some((name) => regex.test(name));
  } catch {
    return false;
  }
}

export function detectWorkspaceRoot(startPath, lang) {
  const spec = LANGUAGE_REGISTRY[lang];
  let cur;
  try {
    const stat = fs.statSync(startPath);
    cur = stat.isDirectory() ? path.resolve(startPath) : path.dirname(path.resolve(startPath));
  } catch {
    cur = path.dirname(path.resolve(startPath));
  }

  const markers = spec ? spec.markers : ['.git'];
  let firstMatch = null;
  let outerWorkspaceMatch = null;
  let gitRoot = null;

  let probe = cur;
  for (let depth = 0; depth < 20; depth++) {
    if (!gitRoot && fs.existsSync(path.join(probe, '.git'))) {
      gitRoot = probe;
    }

    if (spec?.preferOuterMarker) {
      const mPath = path.join(probe, spec.preferOuterMarker.file);
      if (fs.existsSync(mPath)) {
        try {
          const text = fs.readFileSync(mPath, 'utf8');
          if (text.includes(spec.preferOuterMarker.contains)) {
            outerWorkspaceMatch = probe;
          }
        } catch {
          // Ignore
        }
      }
    }

    if (spec?.preferOuterGlobs) {
      for (const glob of spec.preferOuterGlobs) {
        if (matchesMarkerInDir(probe, glob)) {
          outerWorkspaceMatch = probe;
          break;
        }
      }
    }

    if (!firstMatch) {
      for (const m of markers) {
        if (matchesMarkerInDir(probe, m)) {
          firstMatch = probe;
          break;
        }
      }
    }

    const parent = path.dirname(probe);
    if (parent === probe) break;
    // Don't escape above gitRoot once we've seen it and already checked it
    if (gitRoot && probe === gitRoot) break;
    probe = parent;
  }

  return canonicalizePath(outerWorkspaceMatch || firstMatch || gitRoot || cur);
}

export function detectLanguageFromWorkspace(workspaceDir) {
  const dir = path.resolve(workspaceDir);
  if (matchesMarkerInDir(dir, 'Cargo.toml')) return 'rust';
  if (matchesMarkerInDir(dir, 'tsconfig.json') || matchesMarkerInDir(dir, 'jsconfig.json') || matchesMarkerInDir(dir, 'package.json')) return 'typescript';
  if (matchesMarkerInDir(dir, 'go.mod')) return 'go';
  if (matchesMarkerInDir(dir, 'pyproject.toml') || matchesMarkerInDir(dir, 'pyrightconfig.json')) return 'python';
  if (matchesMarkerInDir(dir, '*.sln') || matchesMarkerInDir(dir, '*.slnx') || matchesMarkerInDir(dir, '*.csproj')) return 'csharp';
  if (matchesMarkerInDir(dir, 'compile_commands.json') || matchesMarkerInDir(dir, 'CMakeLists.txt')) return 'cpp';
  return null;
}

// ---------------------------------------------------------------------------
// Windows-Safe Target & Column Parsing
// ---------------------------------------------------------------------------

export function parseFileLineCol(spec) {
  if (!spec || typeof spec !== 'string') return null;
  let m = /^(.+):(\d+):(\d+)$/.exec(spec);
  if (m) {
    return {
      file: path.resolve(m[1]),
      line: Number(m[2]),
      col: Number(m[3]),
    };
  }
  m = /^(.+):(\d+)$/.exec(spec);
  if (m) {
    return {
      file: path.resolve(m[1]),
      line: Number(m[2]),
      col: null,
    };
  }
  return null;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Resolves 0-based UTF-16 character column on a line when `:<col>` is omitted.
 * If `symbol` is specified, locates that exact identifier on the line.
 * Otherwise picks the first meaningful identifier (skipping common declaration keywords).
 */
export function resolveColumnOnLine(lineText, col1Based = null, symbolName = null) {
  if (typeof col1Based === 'number' && col1Based >= 1) {
    return { ok: true, character: Math.min(col1Based - 1, lineText.length) };
  }
  if (symbolName) {
    const escaped = escapeRegex(symbolName);
    const wordRe = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`);
    const wm = wordRe.exec(lineText);
    if (wm) return { ok: true, character: wm.index };
    const idx = lineText.indexOf(symbolName);
    if (idx !== -1) return { ok: true, character: idx };
    return {
      ok: false,
      error: `Symbol "${symbolName}" not found on line: ${lineText.trim()}`,
    };
  }

  // Strip line comments for heuristic scanning while preserving character indices
  let scanText = lineText;
  const slashComment = lineText.indexOf('//');
  if (slashComment !== -1) scanText = lineText.slice(0, slashComment);

  const identRe = /[A-Za-z_$][A-Za-z0-9_$]*/g;
  let firstIdent = null;
  let m;
  while ((m = identRe.exec(scanText)) !== null) {
    if (firstIdent === null) firstIdent = m.index;
    const word = m[0];
    if (!DECLARATION_SKIP_WORDS.has(word)) {
      return { ok: true, character: m.index };
    }
  }
  if (firstIdent !== null) return { ok: true, character: firstIdent };
  const firstNonWs = lineText.search(/\S/);
  return { ok: true, character: firstNonWs === -1 ? 0 : firstNonWs };
}

function readLineFromFile(filePath, line1Based) {
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    const lines = text.split(/\r?\n/);
    if (line1Based < 1 || line1Based > lines.length) return null;
    return lines[line1Based - 1];
  } catch {
    return null;
  }
}

export function uriToFsPath(uri) {
  if (!uri || typeof uri !== 'string') return '';
  if (uri.startsWith('file://')) {
    try {
      return path.resolve(fileURLToPath(uri));
    } catch {
      return uri;
    }
  }
  return uri;
}

// ---------------------------------------------------------------------------
// Fast Stateless Outline via Universal Ctags
// ---------------------------------------------------------------------------

export function formatOutlineLines(symbols) {
  return symbols.map((s) => {
    const loc = s.end && s.end >= s.line ? `L${s.line}-${s.end}` : `L${s.line ?? '?'}`;
    const shortKind = CTAGS_KIND_SHORT[String(s.kind || '').toLowerCase()] || String(s.kind || 'sym');
    const scopeLabel = s.scope
      ? `  (${s.scopeKind ? `${CTAGS_KIND_SHORT[String(s.scopeKind).toLowerCase()] || s.scopeKind} ` : ''}${s.scope})`
      : '';
    return `${loc.padEnd(10)} ${shortKind.padEnd(7)} ${s.name}${scopeLabel}`;
  });
}

export function runCtagsOutline(filePath, { limit = DEFAULT_OUTLINE_LIMIT } = {}) {
  const absFile = path.resolve(filePath);
  if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) {
    return { ok: false, error: `File not found: ${absFile}` };
  }
  const searchDirs = buildSearchDirs();
  // On Windows resolve strictly .exe (never .cmd/.bat) to eliminate BatBadBut risk
  const ctagsBin = resolveExecutable('ctags', searchDirs, { exeOnly: true });
  if (!ctagsBin) {
    return { ok: false, unavailable: true, error: 'ctags not found in PATH or WinGet Packages' };
  }

  const start = Date.now();
  // --options=NONE + cwd: os.tmpdir() prevents loading untrusted <repo>/.ctags.d/*.ctags
  const res = spawnSync(
    ctagsBin.command,
    [...ctagsBin.prefixArgs, '--options=NONE', '--output-format=json', '--fields=+neKS', '--sort=no', absFile],
    {
      cwd: os.tmpdir(),
      encoding: 'utf8',
      maxBuffer: 25 * 1024 * 1024,
      timeout: 8000,
      windowsHide: true,
      shell: false,
    }
  );
  const durationMs = Date.now() - start;

  if (res.error || res.status !== 0) {
    return {
      ok: false,
      error: res.error ? res.error.message : (res.stderr || `ctags exited with code ${res.status}`).trim(),
    };
  }

  const symbols = [];
  for (const line of (res.stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj._type !== 'tag') continue;
      symbols.push({
        kind: obj.kind || 'symbol',
        name: obj.name || '',
        scope: obj.scope || null,
        scopeKind: obj.scopeKind || null,
        line: typeof obj.line === 'number' ? obj.line : null,
        end: typeof obj.end === 'number' ? obj.end : null,
      });
    } catch {
      // Skip malformed line
    }
  }

  const total = symbols.length;
  const shown = limit > 0 && symbols.length > limit ? symbols.slice(0, limit) : symbols;
  return {
    ok: true,
    backend: 'ctags',
    file: absFile,
    duration_ms: durationMs,
    total_symbols: total,
    truncated: shown.length < total,
    symbols: shown,
  };
}

const SNIPPET_KIND_PRIORITY = new Set([
  'function', 'method', 'class', 'struct', 'enum', 'trait',
  'interface', 'implementation', 'module', 'namespace', 'typedef', 'type', 'macro',
]);

export function findMatchingSymbol(symbols, query) {
  const q = String(query || '').trim();
  if (!q || !Array.isArray(symbols) || symbols.length === 0) return null;
  const qLower = q.toLowerCase();

  const pickBest = (matches) => {
    if (matches.length === 0) return null;
    const preferred = matches.find((s) => SNIPPET_KIND_PRIORITY.has(String(s.kind || '').toLowerCase()));
    return preferred || matches[0];
  };

  const scopedExact = (s) => s.scope && (`${s.scope}.${s.name}` === q || `${s.scope}::${s.name}` === q);
  const scopedCi = (s) => s.scope && (`${s.scope}.${s.name}`.toLowerCase() === qLower || `${s.scope}::${s.name}`.toLowerCase() === qLower);

  return (
    pickBest(symbols.filter((s) => s.name === q)) ||
    pickBest(symbols.filter(scopedExact)) ||
    pickBest(symbols.filter((s) => String(s.name || '').toLowerCase() === qLower)) ||
    pickBest(symbols.filter(scopedCi)) ||
    null
  );
}

function scanCodeTokensForBoundaries(line, state) {
  const tokens = [];
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];

    if (state.inBlockComment) {
      if (ch === '*' && next === '/') {
        state.inBlockComment = false;
        i += 1;
      }
      continue;
    }

    if (state.inBacktick) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === '$' && next === '{') {
        state.templateExprDepths.push(0);
        state.inBacktick = false;
        i += 1;
        continue;
      }
      if (ch === '`') {
        state.inBacktick = false;
      }
      continue;
    }

    if (inSingle) {
      if (ch === '\\') i += 1;
      else if (ch === '\'') inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inDouble = false;
      continue;
    }

    if (ch === '/' && next === '/') {
      break;
    }
    if (ch === '/' && next === '*') {
      state.inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === '\'') {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '`') {
      state.inBacktick = true;
      continue;
    }

    if (state.templateExprDepths.length > 0) {
      const topIdx = state.templateExprDepths.length - 1;
      if (ch === '{') {
        state.templateExprDepths[topIdx] += 1;
        continue;
      }
      if (ch === '}') {
        if (state.templateExprDepths[topIdx] === 0) {
          state.templateExprDepths.pop();
          state.inBacktick = true;
        } else {
          state.templateExprDepths[topIdx] -= 1;
        }
        continue;
      }
    }

    tokens.push(ch);
  }

  return tokens;
}

function isDescendantOrAnonymousTag(other, sym, fullScope, fullScopeColon) {
  if (/^anonymousObject/i.test(other.name || '')) return true;
  const sc = other.scope;
  if (!sc) return false;
  if (/^anonymousObject/i.test(sc)) return true;
  if (sc === sym.name || sc === fullScope || sc === fullScopeColon) return true;
  return (
    sc.startsWith(`${sym.name}.`) ||
    sc.startsWith(`${sym.name}::`) ||
    sc.startsWith(`${fullScope}.`) ||
    sc.startsWith(`${fullScope}::`) ||
    sc.startsWith(`${fullScopeColon}.`) ||
    sc.startsWith(`${fullScopeColon}::`)
  );
}

function indentWidth(line) {
  let w = 0;
  for (const ch of line) {
    if (ch === ' ') w += 1;
    else if (ch === '\t') w += 4;
    else break;
  }
  return w;
}

export function estimateSymbolEndLine(lines, symbols, sym) {
  const startLine = sym.line;
  if (!startLine || startLine < 1 || startLine > lines.length) return lines.length;
  if (typeof sym.end === 'number' && sym.end >= startLine) {
    return Math.min(lines.length, sym.end);
  }

  const fullScope = sym.scope ? `${sym.scope}.${sym.name}` : sym.name;
  const fullScopeColon = sym.scope ? `${sym.scope}::${sym.name}` : sym.name;
  let nextSymLine = null;
  for (const other of symbols || []) {
    if (!other || typeof other.line !== 'number' || other.line <= startLine) continue;
    if (isDescendantOrAnonymousTag(other, sym, fullScope, fullScopeColon)) continue;
    nextSymLine = other.line - 1;
    break;
  }

  // 1. Brace-delimited boundary detection (ignores {} inside parameter lists / brackets)
  const scanState = { inBlockComment: false, inBacktick: false, templateExprDepths: [] };
  let parenDepth = 0;
  let bracketDepth = 0;
  let bodyBraceDepth = 0;
  let sawBodyBrace = false;

  for (let ln = startLine; ln <= lines.length; ln++) {
    if (nextSymLine && ln > nextSymLine && !sawBodyBrace && parenDepth === 0 && bracketDepth === 0) {
      break;
    }
    const tokens = scanCodeTokensForBoundaries(lines[ln - 1] || '', scanState);
    for (const ch of tokens) {
      if (ch === '(') parenDepth += 1;
      else if (ch === ')' && parenDepth > 0) parenDepth -= 1;
      else if (ch === '[') bracketDepth += 1;
      else if (ch === ']' && bracketDepth > 0) bracketDepth -= 1;
      else if (ch === '{' && parenDepth === 0 && bracketDepth === 0) {
        bodyBraceDepth += 1;
        sawBodyBrace = true;
      } else if (ch === '}' && parenDepth === 0 && bracketDepth === 0 && bodyBraceDepth > 0) {
        bodyBraceDepth -= 1;
      }
    }
    if (sawBodyBrace && bodyBraceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
      return ln;
    }
    if (!sawBodyBrace && ln > startLine && parenDepth === 0 && bracketDepth === 0) {
      const trimmed = tokens.join('').trim();
      if (trimmed && !trimmed.endsWith(',') && !trimmed.endsWith('(') && !trimmed.endsWith('->') && trimmed.endsWith(':')) {
        break;
      }
    }
  }

  // 2. Indentation / next-symbol boundary detection (Python, YAML, braceless declarations)
  const indentLimit = Math.min(lines.length, nextSymLine || lines.length);
  const baseIndent = indentWidth(lines[startLine - 1] || '');
  let hdrParenDepth = 0;
  for (const ch of lines[startLine - 1] || '') {
    if (ch === '(' || ch === '[') hdrParenDepth += 1;
    else if ((ch === ')' || ch === ']') && hdrParenDepth > 0) hdrParenDepth -= 1;
  }
  let lastNonBlank = startLine;
  for (let ln = startLine + 1; ln <= indentLimit; ln++) {
    const raw = lines[ln - 1] || '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) {
      continue;
    }
    if (hdrParenDepth > 0) {
      for (const ch of raw) {
        if (ch === '(' || ch === '[') hdrParenDepth += 1;
        else if ((ch === ')' || ch === ']') && hdrParenDepth > 0) hdrParenDepth -= 1;
      }
      lastNonBlank = ln;
      continue;
    }
    if (indentWidth(raw) <= baseIndent) {
      return lastNonBlank;
    }
    lastNonBlank = ln;
  }

  while (lastNonBlank > startLine && !(lines[lastNonBlank - 1] || '').trim()) {
    lastNonBlank -= 1;
  }
  return Math.max(startLine, Math.min(indentLimit, lastNonBlank));
}

export function runCtagsSnippet(filePath, symbolQuery, { context = 0, maxLines = DEFAULT_SNIPPET_MAX_LINES } = {}) {
  const absFile = path.resolve(filePath);
  const outline = runCtagsOutline(absFile, { limit: 0 });
  if (!outline.ok) return outline;

  const sym = findMatchingSymbol(outline.symbols, symbolQuery);
  if (!sym) {
    return {
      ok: false,
      error: `Symbol "${symbolQuery}" not found in ${absFile}`,
      file: absFile,
      available_symbols: outline.symbols.slice(0, 20).map((s) => (s.scope ? `${s.scope}.${s.name}` : s.name)),
    };
  }

  const rawText = fs.readFileSync(absFile, 'utf8');
  const lines = rawText.split(/\r?\n/);
  if (rawText.endsWith('\n') && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const safeMaxLines = Number.isFinite(maxLines) && maxLines > 0 ? Math.floor(maxLines) : DEFAULT_SNIPPET_MAX_LINES;
  const safeContext = Number.isFinite(context) && context >= 0 ? Math.floor(context) : 0;

  const startLine = Math.max(1, Math.min(lines.length || 1, sym.line || 1));
  const rawEndLine = estimateSymbolEndLine(lines, outline.symbols, { ...sym, line: startLine });
  const maxAllowedEnd = Math.min(lines.length, startLine + safeMaxLines - 1);
  const bodyEndLine = Math.max(startLine, Math.min(rawEndLine, maxAllowedEnd));
  const truncated = rawEndLine > bodyEndLine;

  const outStart = Math.max(1, startLine - safeContext);
  const outEnd = Math.min(lines.length, bodyEndLine + safeContext);

  const snippetLines = [];
  for (let ln = outStart; ln <= outEnd; ln++) {
    snippetLines.push({ line: ln, text: lines[ln - 1] ?? '' });
  }

  return {
    ok: true,
    backend: 'ctags',
    file: absFile,
    duration_ms: outline.duration_ms,
    symbol: sym,
    start_line: outStart,
    end_line: outEnd,
    symbol_start_line: startLine,
    symbol_end_line: bodyEndLine,
    context: safeContext,
    max_lines: safeMaxLines,
    truncated,
    lines: snippetLines,
    code: snippetLines.map((l) => `L${l.line}: ${l.text}`).join('\n'),
  };
}

// ---------------------------------------------------------------------------
// LSP JSON-RPC 2.0 Client (Byte-Accurate Framing)
// ---------------------------------------------------------------------------

export class LspClient {
  constructor({ command, args, workspaceRoot, lang, onUnexpectedExit }) {
    this.command = command;
    this.args = args;
    this.workspaceRoot = workspaceRoot;
    this.workspaceUri = pathToFileURL(workspaceRoot).href;
    this.lang = lang;
    this.onUnexpectedExit = onUnexpectedExit;

    this.proc = null;
    this.buffer = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.openedDocs = new Map(); // normPathKey -> { uri, version, hash }
    this.diagnostics = new Map(); // normPathKey -> { diagnostics, version, updatedAt }
    this.diagWaiters = new Map(); // normPathKey -> Set<fn>
    this.activeProgress = new Set();
    this.progressWaiters = new Set();
    this.serverCapabilities = {};
    this.initializedAt = 0;
    this.stopping = false;
    this.stderrRing = [];
  }

  start() {
    this.proc = spawn(this.command, this.args, {
      cwd: this.workspaceRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
    });

    this.proc.stdout.on('data', (chunk) => this._onStdout(chunk));
    this.proc.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      this.stderrRing.push(s);
      if (this.stderrRing.length > 30) this.stderrRing.shift();
    });
    this.proc.on('error', (err) => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(err);
      }
      this.pending.clear();
      if (!this.stopping && this.onUnexpectedExit) {
        this.onUnexpectedExit(err);
      }
    });
    this.proc.on('exit', (code, signal) => {
      const err = new Error(`LSP process exited (code=${code}, signal=${signal})`);
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(err);
      }
      this.pending.clear();
      if (!this.stopping && this.onUnexpectedExit) {
        this.onUnexpectedExit(err);
      }
    });
  }

  _sendRaw(messageObj) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error('LSP stdin is not writable');
    }
    const json = JSON.stringify(messageObj);
    const bodyBuf = Buffer.from(json, 'utf8');
    const headerBuf = Buffer.from(`Content-Length: ${bodyBuf.length}\r\n\r\n`, 'ascii');
    this.proc.stdin.write(Buffer.concat([headerBuf, bodyBuf]));
  }

  _onStdout(chunk) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    const sep = Buffer.from('\r\n\r\n', 'ascii');

    while (true) {
      const headerEnd = this.buffer.indexOf(sep);
      if (headerEnd === -1) break;

      const headerStr = this.buffer.subarray(0, headerEnd).toString('ascii');
      const m = /content-length:\s*(\d+)/i.exec(headerStr);
      if (!m) {
        // Skip corrupt frame prefix up to separator
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const contentLength = Number(m[1]);
      if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > MAX_LSP_MESSAGE_BYTES) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }

      const frameEnd = headerEnd + 4 + contentLength;
      if (this.buffer.length < frameEnd) break;

      const bodyBuf = this.buffer.subarray(headerEnd + 4, frameEnd);
      this.buffer = this.buffer.subarray(frameEnd);

      let msg;
      try {
        msg = JSON.parse(bodyBuf.toString('utf8'));
      } catch {
        continue;
      }
      this._handleMessage(msg);
    }
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    // 1. Server-to-client request (has BOTH id and method)
    if (msg.id !== undefined && msg.method !== undefined) {
      this._handleServerRequest(msg);
      return;
    }

    // 2. Response to our request
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || `LSP error ${msg.error.code}`);
        err.code = msg.error.code;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 3. Server notification
    if (msg.method !== undefined) {
      this._handleNotification(msg.method, msg.params);
    }
  }

  _handleServerRequest(msg) {
    let result = null;
    switch (msg.method) {
      case 'window/workDoneProgress/create':
      case 'client/registerCapability':
      case 'client/unregisterCapability':
        result = null;
        break;
      case 'workspace/configuration':
        result = Array.isArray(msg.params?.items) ? msg.params.items.map(() => ({})) : [];
        break;
      case 'workspace/workspaceFolders':
        result = [{ uri: this.workspaceUri, name: path.basename(this.workspaceRoot) }];
        break;
      case 'workspace/applyEdit':
        result = { applied: false, failureReason: 'lsp-ctl is a read-only client' };
        break;
      default:
        result = null;
        break;
    }
    try {
      this._sendRaw({ jsonrpc: '2.0', id: msg.id, result });
    } catch {
      // Ignore if shutting down
    }
  }

  _handleNotification(method, params) {
    if (method === '$/progress' && params) {
      const tokenKey = String(params.token);
      const kind = params.value?.kind;
      if (kind === 'begin') {
        this.activeProgress.add(tokenKey);
      } else if (kind === 'end') {
        this.activeProgress.delete(tokenKey);
        if (this.activeProgress.size === 0) {
          for (const fn of this.progressWaiters) fn();
          this.progressWaiters.clear();
        }
      }
      return;
    }

    if (method === 'textDocument/publishDiagnostics' && params?.uri) {
      const fsPath = uriToFsPath(params.uri);
      const key = normalizePathKey(fsPath);
      this.diagnostics.set(key, {
        uri: params.uri,
        version: params.version ?? null,
        diagnostics: Array.isArray(params.diagnostics) ? params.diagnostics : [],
        updatedAt: Date.now(),
      });
      const waiters = this.diagWaiters.get(key);
      if (waiters) {
        for (const fn of waiters) fn();
        waiters.clear();
        this.diagWaiters.delete(key);
      }
    }
  }

  sendRequest(method, params, timeoutMs = 20000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this._sendRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  sendNotification(method, params) {
    this._sendRaw({ jsonrpc: '2.0', method, params });
  }

  async initialize(timeoutMs = 25000) {
    const res = await this.sendRequest(
      'initialize',
      {
        processId: process.pid,
        clientInfo: { name: 'agy-lsp-ctl', version: '1.0.0' },
        rootPath: this.workspaceRoot,
        rootUri: this.workspaceUri,
        workspaceFolders: [{ uri: this.workspaceUri, name: path.basename(this.workspaceRoot) }],
        capabilities: {
          window: {
            workDoneProgress: true,
          },
          workspace: {
            workspaceFolders: true,
            configuration: true,
            symbol: { dynamicRegistration: false },
          },
          textDocument: {
            synchronization: { didSave: true, dynamicRegistration: false },
            definition: { linkSupport: true, dynamicRegistration: false },
            references: { dynamicRegistration: false },
            hover: { contentFormat: ['markdown', 'plaintext'], dynamicRegistration: false },
            documentSymbol: { hierarchicalDocumentSymbolSupport: true, dynamicRegistration: false },
            diagnostic: { dynamicRegistration: false },
            publishDiagnostics: { relatedInformation: true },
          },
        },
      },
      timeoutMs
    );
    this.serverCapabilities = res?.capabilities || {};
    this.sendNotification('initialized', {});
    this.initializedAt = Date.now();
    return res;
  }

  syncDocument(filePath) {
    const absPath = canonicalizePath(filePath);
    const key = normalizePathKey(absPath);
    const text = fs.readFileSync(absPath, 'utf8');
    const hash = crypto.createHash('sha256').update(text).digest('hex');
    const uri = pathToFileURL(absPath).href;

    const existing = this.openedDocs.get(key);
    if (!existing) {
      this.openedDocs.set(key, { uri, version: 1, hash });
      this.sendNotification('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId: getLspLanguageId(absPath, this.lang),
          version: 1,
          text,
        },
      });
      return { uri, key, absPath, changed: true, version: 1 };
    }
    if (existing.hash !== hash) {
      const nextVersion = existing.version + 1;
      existing.version = nextVersion;
      existing.hash = hash;
      this.sendNotification('textDocument/didChange', {
        textDocument: { uri: existing.uri, version: nextVersion },
        contentChanges: [{ text }],
      });
      return { uri: existing.uri, key, absPath, changed: true, version: nextVersion };
    }
    return { uri: existing.uri, key, absPath, changed: false, version: existing.version };
  }

  waitForProgressDrain(maxWaitMs) {
    if (this.activeProgress.size === 0 || maxWaitMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.progressWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, maxWaitMs);
      this.progressWaiters.add(done);
    });
  }

  waitForDiagnosticsUpdate(key, maxWaitMs) {
    if (maxWaitMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      let set = this.diagWaiters.get(key);
      if (!set) {
        set = new Set();
        this.diagWaiters.set(key, set);
      }
      const done = () => {
        clearTimeout(timer);
        set.delete(done);
        resolve();
      };
      const timer = setTimeout(done, maxWaitMs);
      set.add(done);
    });
  }

  async queryWithIndexingRetry(queryFn, isEmptyFn, timeoutMs = 25000) {
    const deadline = Date.now() + timeoutMs;
    let lastResult = null;
    let lastErr = null;
    let transientErrRetries = 0;

    while (Date.now() < deadline) {
      const remaining = Math.max(1000, deadline - Date.now());
      try {
        lastResult = await queryFn(remaining);
        lastErr = null;
        if (!isEmptyFn(lastResult)) {
          return { ok: true, result: lastResult, indexing: false };
        }
      } catch (err) {
        lastErr = err;
        const isTransient = err?.code === -32801 || err?.code === -32802;
        if (isTransient && transientErrRetries < 10) {
          transientErrRetries += 1;
          const backoff = Math.min(300, Math.max(50, deadline - Date.now()));
          if (backoff > 0) {
            await new Promise((r) => setTimeout(r, backoff));
            continue;
          }
        }
        if (!isTransient && this.activeProgress.size === 0) {
          throw err;
        }
      }

      const stillWarming = this.activeProgress.size > 0 || (Date.now() - this.initializedAt < 4000);
      if (!stillWarming) {
        break;
      }

      const sleepMs = Math.min(600, Math.max(0, deadline - Date.now()));
      if (sleepMs <= 0) break;
      if (this.activeProgress.size > 0) {
        await this.waitForProgressDrain(sleepMs);
      } else {
        await new Promise((r) => setTimeout(r, sleepMs));
      }
    }

    if (this.activeProgress.size > 0 && (!lastErr || lastErr.code === -32801 || lastErr.code === -32802)) {
      return {
        ok: false,
        indexing: true,
        result: lastResult,
        message: 'Language server is still indexing workspace; retry shortly or increase --timeout.',
      };
    }
    if (lastErr) throw lastErr;
    return { ok: true, result: lastResult, indexing: false };
  }

  async shutdown() {
    this.stopping = true;
    if (!this.proc || this.proc.killed) return;
    try {
      await this.sendRequest('shutdown', null, 3000);
    } catch {
      // Ignore shutdown error
    }
    try {
      this.sendNotification('exit', null);
    } catch {
      // Ignore
    }
    await new Promise((resolve) => {
      if (!this.proc || this.proc.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        try {
          if (process.platform === 'win32' && this.proc?.pid) {
            const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
            if (fs.existsSync(taskkill)) {
              spawnSync(taskkill, ['/T', '/F', '/PID', String(this.proc.pid)], {
                windowsHide: true,
                shell: false,
                timeout: 3000,
              });
            } else {
              this.proc.kill();
            }
          } else {
            this.proc?.kill();
          }
        } catch {
          // Ignore
        }
        resolve();
      }, 1500);
      this.proc.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

// ---------------------------------------------------------------------------
// Daemon Server (127.0.0.1 ephemeral port + Bearer token + Idle TTL)
// ---------------------------------------------------------------------------

function timingSafeBearerMatch(authHeader, expectedToken) {
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice(7);
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > MAX_HTTP_BODY_BYTES) {
        req.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw.trim() ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function writeJsonResponse(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

function atomicWriteStateFile(stateFile, data) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmpFile = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpFile, stateFile);
}

function removeOwnStateFile(stateFile, pid, token) {
  try {
    if (!fs.existsSync(stateFile)) return;
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (raw.pid === pid && raw.token === token) {
      fs.unlinkSync(stateFile);
    }
  } catch {
    // Best-effort cleanup
  }
}

export async function runDaemonProcess({ workspaceRoot, lang, stateFile, idleMins = DEFAULT_IDLE_MINS }) {
  const serverInfo = resolveLanguageServer(lang, workspaceRoot);
  if (!serverInfo) {
    process.exit(2);
  }

  const token = crypto.randomBytes(32).toString('hex');
  const startedAt = Date.now();
  const idleTtlMs = Math.max(500, Number(idleMins) * 60 * 1000);
  let lastActivityAt = Date.now();
  let shuttingDown = false;
  let httpServer = null;
  let idleTimer = null;

  const client = new LspClient({
    command: serverInfo.command,
    args: serverInfo.args,
    workspaceRoot,
    lang,
    onUnexpectedExit: () => {
      void gracefulShutdown(1);
    },
  });

  async function gracefulShutdown(exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    if (idleTimer) clearInterval(idleTimer);
    removeOwnStateFile(stateFile, process.pid, token);
    if (httpServer) {
      try {
        httpServer.close();
      } catch {
        // Ignore
      }
    }
    try {
      await client.shutdown();
    } catch {
      // Ignore
    }
    process.exit(exitCode);
  }

  client.start();
  try {
    await client.initialize(DAEMON_INIT_TIMEOUT_MS);
  } catch {
    await gracefulShutdown(3);
    return;
  }

  httpServer = http.createServer(async (req, res) => {
    if (!timingSafeBearerMatch(req.headers.authorization, token)) {
      writeJsonResponse(res, 401, { ok: false, error: 'Unauthorized' });
      return;
    }

    if (req.method === 'GET' && req.url === '/health') {
      const now = Date.now();
      writeJsonResponse(res, 200, {
        ok: true,
        pid: process.pid,
        port: httpServer.address()?.port,
        workspace: workspaceRoot,
        lang,
        serverCmd: serverInfo.display,
        startedAt,
        uptimeMs: now - startedAt,
        idleRemainingMs: Math.max(0, idleTtlMs - (now - lastActivityAt)),
        activeProgressCount: client.activeProgress.size,
        openedDocs: client.openedDocs.size,
      });
      return;
    }

    if (req.method === 'POST' && req.url === '/stop') {
      writeJsonResponse(res, 200, { ok: true, stopping: true });
      setImmediate(() => void gracefulShutdown(0));
      return;
    }

    if (req.method === 'POST' && req.url === '/rpc') {
      lastActivityAt = Date.now();
      let body;
      try {
        body = await readJsonBody(req);
      } catch (e) {
        writeJsonResponse(res, 400, { ok: false, error: `Invalid JSON: ${e.message}` });
        return;
      }

      const timeoutMs = Math.max(2000, Math.min(120000, Number(body.timeoutMs) || DEFAULT_TIMEOUT_SECS * 1000));
      try {
        const result = await handleDaemonAction(client, body, timeoutMs);
        lastActivityAt = Date.now();
        writeJsonResponse(res, 200, result);
      } catch (err) {
        writeJsonResponse(res, 500, { ok: false, error: err.message || String(err) });
      }
      return;
    }

    writeJsonResponse(res, 404, { ok: false, error: 'Not found' });
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => resolve());
  });

  const { port } = httpServer.address();
  atomicWriteStateFile(stateFile, {
    pid: process.pid,
    port,
    token,
    workspace: workspaceRoot,
    lang,
    serverCmd: serverInfo.display,
    startedAt,
    idleTtlMs,
  });

  const checkIntervalMs = Math.min(15000, Math.max(100, Math.floor(idleTtlMs / 4)));
  idleTimer = setInterval(() => {
    if (Date.now() - lastActivityAt >= idleTtlMs) {
      void gracefulShutdown(0);
    }
  }, checkIntervalMs);
  idleTimer.unref?.();

  process.on('SIGINT', () => void gracefulShutdown(0));
  process.on('SIGTERM', () => void gracefulShutdown(0));
}

async function handleDaemonAction(client, body, timeoutMs) {
  const action = body.action;

  if (action === 'def') {
    const doc = client.syncDocument(body.file);
    const params = {
      textDocument: { uri: doc.uri },
      position: { line: body.line0, character: body.character },
    };
    const q = await client.queryWithIndexingRetry(
      (rem) => client.sendRequest('textDocument/definition', params, rem),
      (res) => !res || (Array.isArray(res) && res.length === 0),
      timeoutMs
    );
    return q;
  }

  if (action === 'refs') {
    const doc = client.syncDocument(body.file);
    const params = {
      textDocument: { uri: doc.uri },
      position: { line: body.line0, character: body.character },
      context: { includeDeclaration: body.includeDeclaration !== false },
    };
    const q = await client.queryWithIndexingRetry(
      (rem) => client.sendRequest('textDocument/references', params, rem),
      (res) => !res || (Array.isArray(res) && res.length === 0),
      timeoutMs
    );
    return q;
  }

  if (action === 'hover') {
    const doc = client.syncDocument(body.file);
    const params = {
      textDocument: { uri: doc.uri },
      position: { line: body.line0, character: body.character },
    };
    const q = await client.queryWithIndexingRetry(
      (rem) => client.sendRequest('textDocument/hover', params, rem),
      (res) => !res || !res.contents,
      timeoutMs
    );
    return q;
  }

  if (action === 'symbols') {
    const params = { query: String(body.query ?? '') };
    const q = await client.queryWithIndexingRetry(
      (rem) => client.sendRequest('workspace/symbol', params, rem),
      (res) => !res || (Array.isArray(res) && res.length === 0),
      timeoutMs
    );
    return q;
  }

  if (action === 'documentSymbol') {
    const doc = client.syncDocument(body.file);
    const params = { textDocument: { uri: doc.uri } };
    const q = await client.queryWithIndexingRetry(
      (rem) => client.sendRequest('textDocument/documentSymbol', params, rem),
      (res) => !res || (Array.isArray(res) && res.length === 0),
      timeoutMs
    );
    return q;
  }

  if (action === 'diag') {
    const syncStartedAt = Date.now();
    const doc = client.syncDocument(body.file);
    const waitMs = Math.max(200, Math.min(timeoutMs, Number(body.waitMs) || 2500));

    // Wait for indexing first if active
    if (client.activeProgress.size > 0) {
      await client.waitForProgressDrain(Math.min(timeoutMs, 10000));
    }

    // 1. Prefer pull diagnostics if server advertises diagnosticProvider
    if (client.serverCapabilities?.diagnosticProvider) {
      try {
        const pullRes = await client.sendRequest(
          'textDocument/diagnostic',
          { textDocument: { uri: doc.uri } },
          Math.min(timeoutMs, 10000)
        );
        if (pullRes && Array.isArray(pullRes.items)) {
          return { ok: true, source: 'pull', result: pullRes.items };
        }
      } catch {
        // Fall back to publishDiagnostics
      }
    }

    // 2. Whenever document just changed/opened (or cached entry is older than doc.version / >1s),
    // wait for a fresh publishDiagnostics update so immediate post-edit diag never returns stale errors!
    const existing = client.diagnostics.get(doc.key);
    const isStaleForEdit =
      doc.changed &&
      (!existing ||
        existing.updatedAt < syncStartedAt ||
        (existing.version !== null && existing.version < doc.version));
    if (!existing || isStaleForEdit || Date.now() - existing.updatedAt > 1000) {
      await client.waitForDiagnosticsUpdate(doc.key, waitMs);
    }
    const latest = client.diagnostics.get(doc.key);
    return {
      ok: true,
      source: 'publishDiagnostics',
      indexing: client.activeProgress.size > 0,
      result: latest ? latest.diagnostics : [],
    };
  }

  return { ok: false, error: `Unknown daemon action: ${action}` };
}

// ---------------------------------------------------------------------------
// Daemon HTTP Client & Lifecycle Manager
// ---------------------------------------------------------------------------

function httpJsonRequest({ port, token, method, urlPath, body = null, timeoutMs = 30000 }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const headers = { Authorization: `Bearer ${token}` };
    if (payload !== null) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode, data: raw ? JSON.parse(raw) : null });
          } catch (e) {
            reject(new Error(`Invalid JSON from daemon (HTTP ${res.statusCode}): ${e.message}`));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`Daemon HTTP request timed out after ${timeoutMs}ms`));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== 'number') return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readStateFile(stateFile) {
  try {
    if (!fs.existsSync(stateFile)) return null;
    const obj = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (obj && typeof obj.port === 'number' && typeof obj.token === 'string' && typeof obj.pid === 'number') {
      return obj;
    }
  } catch {
    // Corrupted or mid-cleanup
  }
  return null;
}

async function probeDaemon(state) {
  if (!state) return null;
  try {
    const res = await httpJsonRequest({
      port: state.port,
      token: state.token,
      method: 'GET',
      urlPath: '/health',
      timeoutMs: 1500,
    });
    if (res.status === 200 && res.data?.ok) {
      return res.data;
    }
  } catch {
    // Dead or unreachable
  }
  return null;
}

function readLockPid(lockPath) {
  try {
    const firstLine = fs.readFileSync(lockPath, 'utf8').split(/\r?\n/)[0]?.trim();
    const pid = Number(firstLine);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function acquireSpawnLock(lockPath) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  try {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeSync(fd, `${process.pid}\n${Date.now()}\n`);
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if (err?.code !== 'EEXIST') return false;
    try {
      const stat = fs.statSync(lockPath);
      const lockPid = readLockPid(lockPath);
      const ownerDead = lockPid !== null && !isPidAlive(lockPid);
      if (ownerDead || Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
        fs.unlinkSync(lockPath);
        const fd = fs.openSync(lockPath, 'wx');
        fs.writeSync(fd, `${process.pid}\n${Date.now()}\n`);
        fs.closeSync(fd);
        return true;
      }
    } catch {
      // Another process took it
    }
    return false;
  }
}

function releaseOwnSpawnLock(lockPath) {
  try {
    if (readLockPid(lockPath) === process.pid) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // Ignore
  }
}

export async function ensureDaemon(workspaceRoot, lang, { idleMins = DEFAULT_IDLE_MINS } = {}) {
  const serverInfo = resolveLanguageServer(lang, workspaceRoot);
  if (!serverInfo) {
    const hint = LANGUAGE_REGISTRY[lang]?.installHint || `Install a language server for ${lang}`;
    return {
      ok: false,
      error: `No language server found for "${lang}". Install with: ${hint}\n(Tip: \`lsp-ctl outline <file>\` still works immediately via Universal Ctags without an LSP server.)`,
    };
  }

  const stateFile = stateFilePathFor(workspaceRoot, lang);
  const existing = readStateFile(stateFile);
  if (existing) {
    const health = await probeDaemon(existing);
    if (health) return { ok: true, state: existing, health };
    // Stale state file cleanup
    if (!isPidAlive(existing.pid)) {
      try {
        fs.unlinkSync(stateFile);
      } catch {
        // Ignore
      }
    }
  }

  const lockPath = `${stateFile}.lock`;
  const gotLock = acquireSpawnLock(lockPath);

  if (!gotLock) {
    // Another invocation is starting the daemon; wait for it up to SPAWN_WAIT_TIMEOUT_MS
    const deadline = Date.now() + SPAWN_WAIT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      const st = readStateFile(stateFile);
      if (st) {
        const health = await probeDaemon(st);
        if (health) return { ok: true, state: st, health };
      }
      if (!fs.existsSync(lockPath)) break;
    }
    return { ok: false, error: 'Timed out waiting for another lsp-ctl daemon startup.' };
  }

  try {
    // Re-check after acquiring lock
    const recheck = readStateFile(stateFile);
    if (recheck) {
      const health = await probeDaemon(recheck);
      if (health) return { ok: true, state: recheck, health };
    }

    const scriptPath = fileURLToPath(import.meta.url);
    const child = spawn(
      process.execPath,
      [
        scriptPath,
        '--_daemon',
        '--workspace',
        workspaceRoot,
        '--lang',
        lang,
        '--state-file',
        stateFile,
        '--idle-mins',
        String(idleMins),
      ],
      {
        cwd: workspaceRoot,
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env: process.env,
      }
    );
    const childPid = child.pid;
    child.unref();

    const deadline = Date.now() + SPAWN_WAIT_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 120));
      const st = readStateFile(stateFile);
      if (st) {
        const health = await probeDaemon(st);
        if (health) return { ok: true, state: st, health };
      }
      // Fail fast if daemon exited prematurely instead of waiting the full 30s
      if (childPid && !isPidAlive(childPid)) {
        return {
          ok: false,
          error: `LSP daemon for "${lang}" (${serverInfo.display}) exited prematurely during startup.`,
        };
      }
    }

    // Terminate hung daemon on startup timeout so we don't leak background processes
    if (childPid && isPidAlive(childPid)) {
      try {
        process.kill(childPid);
      } catch {
        // Ignore
      }
    }
    return {
      ok: false,
      error: `Failed to start LSP daemon for "${lang}" (${serverInfo.display}) within ${SPAWN_WAIT_TIMEOUT_MS / 1000}s.`,
    };
  } finally {
    releaseOwnSpawnLock(lockPath);
  }
}

export async function listDaemons() {
  const dir = getStateDir();
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  const active = [];
  for (const name of entries) {
    const file = path.join(dir, name);
    const state = readStateFile(file);
    if (!state) {
      try {
        fs.unlinkSync(file);
      } catch {
        // Ignore
      }
      continue;
    }
    const health = await probeDaemon(state);
    if (health) {
      active.push({ stateFile: file, state, health });
    } else if (!isPidAlive(state.pid)) {
      try {
        fs.unlinkSync(file);
      } catch {
        // Ignore
      }
    }
  }
  return active;
}

export async function stopDaemons({ all = false, workspace = null, lang = null } = {}) {
  const dir = getStateDir();
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir).filter((n) => n.endsWith('.json'));
  const normTargetWs = workspace ? normalizePathKey(workspace) : null;
  const stopped = [];

  for (const name of entries) {
    const file = path.join(dir, name);
    const state = readStateFile(file);
    if (!state) continue;
    if (!all) {
      if (normTargetWs && normalizePathKey(state.workspace) !== normTargetWs) continue;
      if (lang && state.lang !== lang) continue;
    }
    let stoppedCleanly = false;
    let connRefused = false;
    try {
      const res = await httpJsonRequest({
        port: state.port,
        token: state.token,
        method: 'POST',
        urlPath: '/stop',
        body: {},
        timeoutMs: 3000,
      });
      stoppedCleanly = res.status === 200;
    } catch (err) {
      if (err?.code === 'ECONNREFUSED') {
        connRefused = true;
      }
    }
    if (connRefused) {
      // Daemon HTTP server is not listening on state.port — treat state file as stale
      // and do NOT blindly process.kill(state.pid), preventing Windows PID-reuse kills.
      try {
        fs.unlinkSync(file);
      } catch {
        // Ignore
      }
      continue;
    }
    if (!stoppedCleanly && isPidAlive(state.pid)) {
      try {
        process.kill(state.pid);
      } catch {
        // Ignore
      }
    }
    // Wait briefly for state file to disappear, otherwise remove it
    const waitUntil = Date.now() + 2000;
    while (fs.existsSync(file) && Date.now() < waitUntil) {
      await new Promise((r) => setTimeout(r, 80));
    }
    if (fs.existsSync(file) && !isPidAlive(state.pid)) {
      try {
        fs.unlinkSync(file);
      } catch {
        // Ignore
      }
    }
    stopped.push({
      workspace: state.workspace,
      lang: state.lang,
      pid: state.pid,
      port: state.port,
    });
  }
  return stopped;
}

// ---------------------------------------------------------------------------
// Output Formatting Helpers
// ---------------------------------------------------------------------------

function normalizeLocations(result) {
  if (!result) return [];
  const list = Array.isArray(result) ? result : [result];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.targetUri) {
      const range = item.targetSelectionRange || item.targetRange;
      out.push({
        file: uriToFsPath(item.targetUri),
        line: (range?.start?.line ?? 0) + 1,
        col: (range?.start?.character ?? 0) + 1,
      });
    } else if (item.uri) {
      const range = item.range;
      out.push({
        file: uriToFsPath(item.uri),
        line: (range?.start?.line ?? 0) + 1,
        col: (range?.start?.character ?? 0) + 1,
      });
    }
  }
  return out;
}

function formatHoverContents(contents) {
  if (!contents) return '';
  if (typeof contents === 'string') return contents.trim();
  if (Array.isArray(contents)) {
    return contents.map(formatHoverContents).filter(Boolean).join('\n\n').trim();
  }
  if (typeof contents === 'object') {
    if (typeof contents.value === 'string') {
      if (contents.language) {
        return `\`\`\`${contents.language}\n${contents.value.trim()}\n\`\`\``;
      }
      return contents.value.trim();
    }
  }
  return '';
}

function flattenLspDocumentSymbols(items, parentName = null, out = []) {
  if (!Array.isArray(items)) return out;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const range = item.range || item.location?.range;
    const line = range ? range.start.line + 1 : null;
    const end = range ? range.end.line + 1 : null;
    out.push({
      kind: LSP_SYMBOL_KIND_NAMES[item.kind] || String(item.kind || 'sym'),
      name: item.name || '',
      scope: parentName || item.containerName || null,
      scopeKind: null,
      line,
      end,
    });
    if (Array.isArray(item.children) && item.children.length > 0) {
      flattenLspDocumentSymbols(item.children, item.name, out);
    }
  }
  return out;
}

function formatDurationMs(ms) {
  const secs = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(secs / 60);
  const s = secs % 60;
  return m > 0 ? `${m}m${s}s` : `${s}s`;
}

function printUsage() {
  console.log(`lsp-ctl — Polyglot Fast Outline (ctags) + Background-Daemon LSP CLI

Commands:
  outline <file> [--lsp] [--limit <n>] [--json]
      Fast stateless symbol outline via Universal Ctags (<50ms, no daemon).
      Pass --lsp to use LSP textDocument/documentSymbol instead.

  snippet <file> <symbol> [--context <n>] [--max-lines <n>] [--json]
      Fast stateless symbol body extraction via Universal Ctags (<50ms, no daemon).
      Matches exact name or scope.name (case-insensitive fallback), capped at 160 lines.

  def <file>:<line>[:<col>] [--symbol <name>] [--timeout <secs>] [--idle-mins <n>] [--json]
      Jump to definition (textDocument/definition).

  refs <file>:<line>[:<col>] [--symbol <name>] [--limit <n>] [--no-decl] [--timeout <secs>] [--json]
      Find all references grouped by file (textDocument/references).

  hover <file>:<line>[:<col>] [--symbol <name>] [--timeout <secs>] [--json]
      Get inferred type signature and docs (textDocument/hover).

  symbols <query> [--workspace <dir>] [--lang <lang>] [--limit <n>] [--timeout <secs>] [--json]
      Workspace-wide symbol search (workspace/symbol).

  diag <file> [--wait <ms>] [--timeout <secs>] [--json]
      Fetch diagnostics for a file (pull or publishDiagnostics).

  status [--json]
      List active background LSP daemons.

  stop [--all | --workspace <dir> [--lang <lang>]]
      Cleanly stop background LSP daemon(s).`);
}

// ---------------------------------------------------------------------------
// CLI Argument Parser & Main Dispatch
// ---------------------------------------------------------------------------

export function parseCliArgs(argv) {
  const args = argv.slice(2);
  const flags = {
    json: false,
    lsp: false,
    all: false,
    noDecl: false,
    symbol: null,
    workspace: null,
    lang: null,
    limit: null,
    context: 0,
    maxLines: DEFAULT_SNIPPET_MAX_LINES,
    timeout: DEFAULT_TIMEOUT_SECS,
    idleMins: DEFAULT_IDLE_MINS,
    waitMs: 2500,
    isDaemon: false,
    stateFile: null,
  };
  const positional = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--_daemon') flags.isDaemon = true;
    else if (a === '--json') flags.json = true;
    else if (a === '--lsp') flags.lsp = true;
    else if (a === '--all') flags.all = true;
    else if (a === '--no-decl') flags.noDecl = true;
    else if (a === '--symbol' && args[i + 1] !== undefined) flags.symbol = args[++i];
    else if (a === '--workspace' && args[i + 1] !== undefined) flags.workspace = args[++i];
    else if (a === '--lang' && args[i + 1] !== undefined) flags.lang = args[++i];
    else if (a === '--limit' && args[i + 1] !== undefined) flags.limit = Number(args[++i]);
    else if (a === '--context' && args[i + 1] !== undefined) {
      const n = Number(args[++i]);
      if (Number.isFinite(n) && n >= 0) flags.context = Math.floor(n);
    } else if (a === '--max-lines' && args[i + 1] !== undefined) {
      const n = Number(args[++i]);
      if (Number.isFinite(n) && n > 0) flags.maxLines = Math.floor(n);
    }
    else if (a === '--timeout' && args[i + 1] !== undefined) flags.timeout = Number(args[++i]) || DEFAULT_TIMEOUT_SECS;
    else if (a === '--idle-mins' && args[i + 1] !== undefined) flags.idleMins = Number(args[++i]) || DEFAULT_IDLE_MINS;
    else if (a === '--wait' && args[i + 1] !== undefined) flags.waitMs = Number(args[++i]) || 2500;
    else if (a === '--state-file' && args[i + 1] !== undefined) flags.stateFile = args[++i];
    else if (a === '--help' || a === '-h') flags.help = true;
    else positional.push(a);
  }

  return { command: positional[0] || null, positional: positional.slice(1), flags };
}

function normalizeLangFlag(raw) {
  if (!raw) return null;
  return LANG_ALIASES[String(raw).toLowerCase()] || null;
}

async function resolveFileTarget(spec, flags) {
  const parsed = parseFileLineCol(spec);
  if (!parsed) {
    return { ok: false, error: `Invalid target "${spec}". Expected <file>:<line>[:<col>].` };
  }
  if (!fs.existsSync(parsed.file) || !fs.statSync(parsed.file).isFile()) {
    return { ok: false, error: `File not found: ${parsed.file}` };
  }
  const lineText = readLineFromFile(parsed.file, parsed.line);
  if (lineText === null) {
    return { ok: false, error: `Line ${parsed.line} out of range in ${parsed.file}` };
  }
  const colRes = resolveColumnOnLine(lineText, parsed.col, flags.symbol);
  if (!colRes.ok) return colRes;

  const lang = normalizeLangFlag(flags.lang) || detectLanguageFromFile(parsed.file);
  if (!lang) {
    return { ok: false, error: `Unsupported file extension for LSP: ${path.extname(parsed.file)}` };
  }
  const workspaceRoot = flags.workspace ? canonicalizePath(flags.workspace) : detectWorkspaceRoot(parsed.file, lang);
  return {
    ok: true,
    file: canonicalizePath(parsed.file),
    line: parsed.line,
    line0: parsed.line - 1,
    character: colRes.character,
    lang,
    workspaceRoot,
  };
}

async function main() {
  const { command, positional, flags } = parseCliArgs(process.argv);

  if (flags.isDaemon) {
    await runDaemonProcess({
      workspaceRoot: canonicalizePath(flags.workspace),
      lang: flags.lang,
      stateFile: flags.stateFile,
      idleMins: flags.idleMins,
    });
    return;
  }

  if (flags.help || !command) {
    printUsage();
    process.exit(0);
  }

  // 1. outline (stateless ctags by default, zero daemon!)
  if (command === 'outline') {
    const targetFile = positional[0];
    if (!targetFile) {
      console.error('Usage: lsp-ctl outline <file> [--lsp] [--limit <n>] [--json]');
      process.exit(1);
    }
    const limit = flags.limit !== null && Number.isFinite(flags.limit) ? flags.limit : DEFAULT_OUTLINE_LIMIT;

    if (!flags.lsp) {
      const ctagsRes = runCtagsOutline(targetFile, { limit });
      if (ctagsRes.ok) {
        if (flags.json) {
          console.log(JSON.stringify(ctagsRes, null, 2));
        } else {
          console.log(`# ${ctagsRes.file} (${ctagsRes.total_symbols} symbols via ctags in ${ctagsRes.duration_ms}ms)`);
          for (const line of formatOutlineLines(ctagsRes.symbols)) {
            console.log(line);
          }
          if (ctagsRes.truncated) {
            console.log(`... [${ctagsRes.total_symbols - ctagsRes.symbols.length} more symbols omitted; pass --limit 0 for all]`);
          }
        }
        return;
      }
      if (!ctagsRes.unavailable) {
        console.error(`Error: ${ctagsRes.error}`);
        process.exit(1);
      }
      // If ctags is unavailable, fall through to LSP documentSymbol
    }

    const absFile = canonicalizePath(targetFile);
    if (!fs.existsSync(absFile)) {
      console.error(`Error: File not found: ${absFile}`);
      process.exit(1);
    }
    const lang = normalizeLangFlag(flags.lang) || detectLanguageFromFile(absFile);
    if (!lang) {
      console.error(`Error: Unsupported language for LSP outline: ${absFile}`);
      process.exit(1);
    }
    const workspaceRoot = flags.workspace ? canonicalizePath(flags.workspace) : detectWorkspaceRoot(absFile, lang);
    const daemon = await ensureDaemon(workspaceRoot, lang, { idleMins: flags.idleMins });
    if (!daemon.ok) {
      console.error(`Error: ${daemon.error}`);
      process.exit(1);
    }
    const rpc = await httpJsonRequest({
      port: daemon.state.port,
      token: daemon.state.token,
      method: 'POST',
      urlPath: '/rpc',
      body: { action: 'documentSymbol', file: absFile, timeoutMs: flags.timeout * 1000 },
      timeoutMs: flags.timeout * 1000 + 5000,
    });
    if (!rpc.data?.ok) {
      console.error(`Error: ${rpc.data?.message || rpc.data?.error || 'documentSymbol failed'}`);
      process.exit(1);
    }
    const flat = flattenLspDocumentSymbols(rpc.data.result || []);
    const shown = limit > 0 && flat.length > limit ? flat.slice(0, limit) : flat;
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, backend: 'lsp', file: absFile, total_symbols: flat.length, truncated: shown.length < flat.length, symbols: shown }, null, 2));
    } else {
      console.log(`# ${absFile} (${flat.length} symbols via LSP/${lang})`);
      for (const line of formatOutlineLines(shown)) {
        console.log(line);
      }
      if (shown.length < flat.length) {
        console.log(`... [${flat.length - shown.length} more symbols omitted; pass --limit 0 for all]`);
      }
    }
    return;
  }

  // 1b. snippet (stateless ctags symbol body extraction, zero daemon!)
  if (command === 'snippet') {
    const targetFile = positional[0];
    const symbolQuery = positional[1] || flags.symbol;
    if (!targetFile || !symbolQuery) {
      console.error('Usage: lsp-ctl snippet <file> <symbol> [--context <n>] [--max-lines <n>] [--json]');
      process.exit(1);
    }
    const snip = runCtagsSnippet(targetFile, symbolQuery, {
      context: flags.context,
      maxLines: flags.maxLines,
    });
    if (!snip.ok) {
      if (flags.json) console.log(JSON.stringify(snip, null, 2));
      else console.error(`Error: ${snip.error}`);
      process.exit(1);
    }
    if (flags.json) {
      console.log(JSON.stringify(snip, null, 2));
    } else {
      const symLabel = snip.symbol.scope ? `${snip.symbol.scope}.${snip.symbol.name}` : snip.symbol.name;
      const truncNote = snip.truncated ? `, truncated to ${snip.max_lines} lines` : '';
      console.log(`# ${snip.file} :: ${symLabel} (L${snip.start_line}-${snip.end_line} via ctags in ${snip.duration_ms}ms${truncNote})`);
      console.log(snip.code);
    }
    return;
  }

  // 2. status
  if (command === 'status') {
    const active = await listDaemons();
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, daemons: active.map((d) => d.health) }, null, 2));
      return;
    }
    if (active.length === 0) {
      console.log('No active lsp-ctl daemons.');
      return;
    }
    for (const { health } of active) {
      console.log(
        `[${health.lang}] pid=${health.pid} port=${health.port} uptime=${formatDurationMs(health.uptimeMs)} idle_left=${formatDurationMs(health.idleRemainingMs)} workspace=${health.workspace} server=${health.serverCmd}`
      );
    }
    return;
  }

  // 3. stop
  if (command === 'stop') {
    const lang = normalizeLangFlag(flags.lang);
    if (flags.lang && !lang) {
      console.error(`Error: Unknown language "${flags.lang}". Supported: rust, typescript, python, go, cpp, csharp.`);
      process.exit(1);
    }
    const all = flags.all || (!flags.workspace && !lang);
    const stopped = await stopDaemons({ all, workspace: flags.workspace, lang });
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, stopped }, null, 2));
    } else if (stopped.length === 0) {
      console.log('No matching lsp-ctl daemons running.');
    } else {
      for (const s of stopped) {
        console.log(`Stopped [${s.lang}] pid=${s.pid} workspace=${s.workspace}`);
      }
    }
    return;
  }

  // 4. def / refs / hover
  if (command === 'def' || command === 'refs' || command === 'hover') {
    const spec = positional[0];
    if (!spec) {
      console.error(`Usage: lsp-ctl ${command} <file>:<line>[:<col>] [--symbol <name>]`);
      process.exit(1);
    }
    const target = await resolveFileTarget(spec, flags);
    if (!target.ok) {
      console.error(`Error: ${target.error}`);
      process.exit(1);
    }
    const daemon = await ensureDaemon(target.workspaceRoot, target.lang, { idleMins: flags.idleMins });
    if (!daemon.ok) {
      console.error(`Error: ${daemon.error}`);
      process.exit(1);
    }

    const rpc = await httpJsonRequest({
      port: daemon.state.port,
      token: daemon.state.token,
      method: 'POST',
      urlPath: '/rpc',
      body: {
        action: command,
        file: target.file,
        line0: target.line0,
        character: target.character,
        includeDeclaration: !flags.noDecl,
        timeoutMs: flags.timeout * 1000,
      },
      timeoutMs: flags.timeout * 1000 + 5000,
    });

    if (!rpc.data?.ok) {
      if (flags.json) console.log(JSON.stringify(rpc.data, null, 2));
      else console.error(rpc.data?.message || rpc.data?.error || `${command} failed`);
      process.exit(1);
    }

    if (command === 'hover') {
      const text = formatHoverContents(rpc.data.result?.contents);
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, file: target.file, line: target.line, col: target.character + 1, hover: text, raw: rpc.data.result }, null, 2));
      } else if (!text) {
        console.log('No hover information.');
      } else {
        console.log(text);
      }
      return;
    }

    const locs = normalizeLocations(rpc.data.result);
    if (command === 'def') {
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, definitions: locs }, null, 2));
      } else if (locs.length === 0) {
        console.log('No definition found.');
      } else {
        for (const loc of locs) {
          const preview = (readLineFromFile(loc.file, loc.line) || '').trim();
          console.log(`${loc.file}:${loc.line}:${loc.col}  ${preview}`);
        }
      }
      return;
    }

    // refs: grouped by file with preview, capped by --limit (default 50)
    const limit = flags.limit !== null && Number.isFinite(flags.limit) ? flags.limit : DEFAULT_REFS_LIMIT;
    const shown = limit > 0 && locs.length > limit ? locs.slice(0, limit) : locs;
    const grouped = new Map();
    for (const loc of shown) {
      if (!grouped.has(loc.file)) grouped.set(loc.file, []);
      grouped.get(loc.file).push({
        line: loc.line,
        col: loc.col,
        preview: (readLineFromFile(loc.file, loc.line) || '').trim(),
      });
    }
    if (flags.json) {
      console.log(JSON.stringify({
        ok: true,
        total: locs.length,
        shown: shown.length,
        truncated: shown.length < locs.length,
        by_file: Object.fromEntries(grouped),
      }, null, 2));
    } else if (locs.length === 0) {
      console.log('No references found.');
    } else {
      console.log(`# ${locs.length} reference(s)${shown.length < locs.length ? ` (showing first ${shown.length})` : ''}`);
      for (const [file, items] of grouped.entries()) {
        console.log(file);
        for (const it of items) {
          console.log(`  L${it.line}:${it.col}  ${it.preview}`);
        }
      }
    }
    return;
  }

  // 5. symbols
  if (command === 'symbols') {
    const query = positional[0] ?? '';
    const workspaceRoot = canonicalizePath(flags.workspace || process.cwd());
    const lang = normalizeLangFlag(flags.lang) || detectLanguageFromWorkspace(workspaceRoot);
    if (!lang) {
      console.error(`Error: Could not auto-detect language in ${workspaceRoot}. Specify --lang <rust|typescript|python|go|cpp|csharp>.`);
      process.exit(1);
    }
    const daemon = await ensureDaemon(workspaceRoot, lang, { idleMins: flags.idleMins });
    if (!daemon.ok) {
      console.error(`Error: ${daemon.error}`);
      process.exit(1);
    }
    const rpc = await httpJsonRequest({
      port: daemon.state.port,
      token: daemon.state.token,
      method: 'POST',
      urlPath: '/rpc',
      body: { action: 'symbols', query, timeoutMs: flags.timeout * 1000 },
      timeoutMs: flags.timeout * 1000 + 5000,
    });
    if (!rpc.data?.ok) {
      if (flags.json) console.log(JSON.stringify(rpc.data, null, 2));
      else console.error(rpc.data?.message || rpc.data?.error || 'symbols failed');
      process.exit(1);
    }
    const rawItems = Array.isArray(rpc.data.result) ? rpc.data.result : [];
    const limit = flags.limit !== null && Number.isFinite(flags.limit) ? flags.limit : DEFAULT_SYMBOLS_LIMIT;
    const mapped = rawItems.slice(0, limit > 0 ? limit : rawItems.length).map((s) => ({
      name: s.name,
      kind: LSP_SYMBOL_KIND_NAMES[s.kind] || String(s.kind || 'sym'),
      container: s.containerName || null,
      file: s.location?.uri ? uriToFsPath(s.location.uri) : null,
      line: s.location?.range ? s.location.range.start.line + 1 : null,
    }));
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, total: rawItems.length, shown: mapped.length, symbols: mapped }, null, 2));
    } else if (mapped.length === 0) {
      console.log(`No workspace symbols matching "${query}".`);
    } else {
      console.log(`# ${rawItems.length} symbol(s) matching "${query}"${mapped.length < rawItems.length ? ` (showing ${mapped.length})` : ''}`);
      for (const s of mapped) {
        const loc = s.file ? `${s.file}${s.line ? `:${s.line}` : ''}` : '';
        const ctr = s.container ? ` (${s.container})` : '';
        console.log(`${s.kind.padEnd(7)} ${s.name}${ctr}  ${loc}`);
      }
    }
    return;
  }

  // 6. diag
  if (command === 'diag') {
    const targetFile = positional[0];
    if (!targetFile) {
      console.error('Usage: lsp-ctl diag <file> [--wait <ms>] [--timeout <secs>] [--json]');
      process.exit(1);
    }
    const absFile = canonicalizePath(targetFile);
    if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) {
      console.error(`Error: File not found: ${absFile}`);
      process.exit(1);
    }
    const lang = normalizeLangFlag(flags.lang) || detectLanguageFromFile(absFile);
    if (!lang) {
      console.error(`Error: Unsupported file extension for LSP diagnostics: ${absFile}`);
      process.exit(1);
    }
    const workspaceRoot = flags.workspace ? canonicalizePath(flags.workspace) : detectWorkspaceRoot(absFile, lang);
    const daemon = await ensureDaemon(workspaceRoot, lang, { idleMins: flags.idleMins });
    if (!daemon.ok) {
      console.error(`Error: ${daemon.error}`);
      process.exit(1);
    }
    const rpc = await httpJsonRequest({
      port: daemon.state.port,
      token: daemon.state.token,
      method: 'POST',
      urlPath: '/rpc',
      body: {
        action: 'diag',
        file: absFile,
        waitMs: flags.waitMs,
        timeoutMs: flags.timeout * 1000,
      },
      timeoutMs: flags.timeout * 1000 + 5000,
    });
    if (!rpc.data?.ok) {
      if (flags.json) console.log(JSON.stringify(rpc.data, null, 2));
      else console.error(rpc.data?.message || rpc.data?.error || 'diag failed');
      process.exit(1);
    }
    const diags = (rpc.data.result || []).map((d) => ({
      severity: LSP_SEVERITY_NAMES[d.severity] || 'INFO',
      line: (d.range?.start?.line ?? 0) + 1,
      col: (d.range?.start?.character ?? 0) + 1,
      code: d.code ?? null,
      source: d.source ?? null,
      message: String(d.message || '').replace(/\r?\n/g, ' '),
    }));
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, file: absFile, source: rpc.data.source, count: diags.length, diagnostics: diags }, null, 2));
    } else if (diags.length === 0) {
      console.log(`No diagnostics for ${absFile}`);
    } else {
      console.log(`# ${diags.length} diagnostic(s) in ${absFile}`);
      for (const d of diags) {
        const tag = [d.source, d.code].filter(Boolean).join(':');
        console.log(`${d.severity.padEnd(5)} L${d.line}:${d.col}${tag ? ` [${tag}]` : ''}  ${d.message}`);
      }
    }
    return;
  }

  console.error(`Unknown command: ${command}`);
  printUsage();
  process.exit(1);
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
  main().catch((err) => {
    console.error(`lsp-ctl fatal error: ${err.message || err}`);
    process.exit(1);
  });
}
