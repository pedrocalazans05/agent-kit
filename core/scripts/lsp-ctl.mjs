#!/usr/bin/env node
/**
 * Stateless Universal Ctags Outline & Snippet CLI (`lsp-ctl`).
 *   lsp-ctl outline <file> [--limit <n>] [--json]
 *   lsp-ctl snippet <file> <symbol> [--context <n>] [--max-lines <n>] [--json]
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_OUTLINE_LIMIT = 200;
const DEFAULT_SNIPPET_MAX_LINES = 160;
const KIND_SHORT = {
  function: 'fn', method: 'fn', implementation: 'impl', struct: 'struct', enum: 'enum',
  enumerator: 'variant', trait: 'trait', interface: 'iface', class: 'class', constant: 'const',
  variable: 'var', module: 'mod', namespace: 'ns', package: 'pkg', typedef: 'type',
  type: 'type', alias: 'type', macro: 'macro', field: 'field', member: 'field', property: 'prop',
};
const SNIPPET_KINDS = new Set([
  'function', 'method', 'class', 'struct', 'enum', 'trait',
  'interface', 'implementation', 'module', 'namespace', 'typedef', 'type', 'macro',
]);

export function buildCtagsSearchDirs(baseEnv = process.env) {
  const sep = process.platform === 'win32' ? ';' : ':';
  const dirs = (baseEnv.Path || baseEnv.PATH || '').split(sep).filter(Boolean);
  if (process.platform === 'win32' && baseEnv.LOCALAPPDATA) {
    dirs.push(path.join(baseEnv.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
    const pkgs = path.join(baseEnv.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
    try {
      for (const e of fs.readdirSync(pkgs, { withFileTypes: true })) {
        if (!e.isDirectory() || !/^UniversalCtags\.Ctags/i.test(e.name)) continue;
        const pkgDir = path.join(pkgs, e.name);
        dirs.push(pkgDir);
        for (const sub of fs.readdirSync(pkgDir, { withFileTypes: true })) {
          if (sub.isDirectory()) dirs.push(path.join(pkgDir, sub.name));
        }
      }
    } catch { /* ignore */ }
  }
  const seen = new Set();
  return dirs.filter((d) => {
    if (!path.isAbsolute(d)) return false;
    const key = process.platform === 'win32' ? d.toLowerCase() : d;
    if (seen.has(key) || !fs.existsSync(d)) return false;
    seen.add(key);
    return true;
  });
}

export function resolveCtagsExe(searchDirs = buildCtagsSearchDirs()) {
  const exe = process.platform === 'win32' ? 'ctags.exe' : 'ctags';
  for (const dir of searchDirs) {
    if (!path.isAbsolute(dir)) continue;
    const p = path.join(dir, exe);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch { /* continue */ }
  }
  return null;
}

export function formatOutlineLines(symbols) {
  return symbols.map((s) => {
    const loc = s.end && s.end >= s.line ? `L${s.line}-${s.end}` : `L${s.line ?? '?'}`;
    const shortKind = KIND_SHORT[String(s.kind || '').toLowerCase()] || String(s.kind || 'sym');
    const sc = s.scope ? `  (${s.scopeKind ? `${KIND_SHORT[String(s.scopeKind).toLowerCase()] || s.scopeKind} ` : ''}${s.scope})` : '';
    return `${loc.padEnd(10)} ${shortKind.padEnd(7)} ${s.name}${sc}`;
  });
}

export function runCtagsOutline(filePath, { limit = DEFAULT_OUTLINE_LIMIT } = {}) {
  const absFile = path.resolve(filePath);
  if (!fs.existsSync(absFile) || !fs.statSync(absFile).isFile()) return { ok: false, error: `File not found: ${absFile}` };
  const ctagsBin = resolveCtagsExe();
  if (!ctagsBin) return { ok: false, unavailable: true, error: 'ctags not found in PATH or WinGet Packages' };

  const start = Date.now();
  // --options=NONE + cwd: os.tmpdir() prevents loading untrusted <repo>/.ctags.d/*.ctags
  const res = spawnSync(ctagsBin, ['--options=NONE', '--output-format=json', '--fields=+neKS', '--sort=no', absFile], {
    cwd: os.tmpdir(), encoding: 'utf8', maxBuffer: 25 * 1024 * 1024, timeout: 8000, windowsHide: true, shell: false,
  });
  const durationMs = Date.now() - start;
  if (res.error || res.status !== 0) {
    return { ok: false, error: res.error ? res.error.message : (res.stderr || `ctags exited ${res.status}`).trim() };
  }

  const symbols = [];
  for (const line of (res.stdout || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (o._type === 'tag') {
        symbols.push({
          kind: o.kind || 'symbol', name: o.name || '', scope: o.scope || null,
          scopeKind: o.scopeKind || null, line: typeof o.line === 'number' ? o.line : null,
          end: typeof o.end === 'number' ? o.end : null,
        });
      }
    } catch { /* skip malformed tag line */ }
  }
  const shown = limit > 0 && symbols.length > limit ? symbols.slice(0, limit) : symbols;
  return { ok: true, backend: 'ctags', file: absFile, duration_ms: durationMs, total_symbols: symbols.length, truncated: shown.length < symbols.length, symbols: shown };
}

export function findMatchingSymbol(symbols, query) {
  const q = String(query || '').trim();
  if (!q || !Array.isArray(symbols) || !symbols.length) return null;
  const qLower = q.toLowerCase();
  const pick = (m) => m.find((s) => SNIPPET_KINDS.has(String(s.kind || '').toLowerCase())) || m[0] || null;
  const scoped = (s, ci) => {
    if (!s.scope) return false;
    const dot = `${s.scope}.${s.name}`;
    const col = `${s.scope}::${s.name}`;
    return ci ? (dot.toLowerCase() === qLower || col.toLowerCase() === qLower) : (dot === q || col === q);
  };
  return (
    pick(symbols.filter((s) => s.name === q)) ||
    pick(symbols.filter((s) => scoped(s, false))) ||
    pick(symbols.filter((s) => String(s.name || '').toLowerCase() === qLower)) ||
    pick(symbols.filter((s) => scoped(s, true)))
  );
}

function scanCodeTokens(line, state) {
  const tokens = [];
  let inS = false, inD = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i], nx = line[i + 1];
    if (state.block) { if (ch === '*' && nx === '/') { state.block = false; i++; } continue; }
    if (state.bt) {
      if (ch === '\\') { i++; continue; }
      if (ch === '$' && nx === '{') { state.tpl.push(0); state.bt = false; i++; continue; }
      if (ch === '`') state.bt = false;
      continue;
    }
    if (inS) { if (ch === '\\') i++; else if (ch === '\'') inS = false; continue; }
    if (inD) { if (ch === '\\') i++; else if (ch === '"') inD = false; continue; }
    if (ch === '/' && nx === '/') break;
    if (ch === '/' && nx === '*') { state.block = true; i++; continue; }
    if (ch === '\'') { inS = true; continue; }
    if (ch === '"') { inD = true; continue; }
    if (ch === '`') { state.bt = true; continue; }
    if (state.tpl.length > 0) {
      const top = state.tpl.length - 1;
      if (ch === '{') { state.tpl[top]++; continue; }
      if (ch === '}') { if (state.tpl[top] === 0) { state.tpl.pop(); state.bt = true; } else state.tpl[top]--; continue; }
    }
    tokens.push(ch);
  }
  return tokens;
}

export function estimateSymbolEndLine(lines, symbols, sym) {
  const start = sym.line;
  if (!start || start < 1 || start > lines.length) return lines.length;
  if (typeof sym.end === 'number' && sym.end >= start) return Math.min(lines.length, sym.end);

  const full = sym.scope ? `${sym.scope}.${sym.name}` : sym.name;
  const fullCol = sym.scope ? `${sym.scope}::${sym.name}` : sym.name;
  let nextSym = null;
  for (const o of symbols || []) {
    if (!o || typeof o.line !== 'number' || o.line <= start) continue;
    const sc = o.scope;
    if (/^anonymousObject/i.test(o.name || '') || (sc && (/^anonymousObject/i.test(sc) ||
      sc === sym.name || sc === full || sc === fullCol || sc.startsWith(`${sym.name}.`) ||
      sc.startsWith(`${sym.name}::`) || sc.startsWith(`${full}.`) || sc.startsWith(`${full}::`)))) continue;
    nextSym = o.line - 1;
    break;
  }

  const st = { block: false, bt: false, tpl: [] };
  let paren = 0, bracket = 0, brace = 0, sawBrace = false;
  for (let ln = start; ln <= lines.length; ln++) {
    if (nextSym && ln > nextSym && !sawBrace && paren === 0 && bracket === 0) break;
    const toks = scanCodeTokens(lines[ln - 1] || '', st);
    for (const ch of toks) {
      if (ch === '(') paren++; else if (ch === ')' && paren > 0) paren--;
      else if (ch === '[') bracket++; else if (ch === ']' && bracket > 0) bracket--;
      else if (ch === '{' && paren === 0 && bracket === 0) { brace++; sawBrace = true; }
      else if (ch === '}' && paren === 0 && bracket === 0 && brace > 0) brace--;
    }
    if (sawBrace && brace === 0 && paren === 0 && bracket === 0) return ln;
    if (!sawBrace && ln > start && paren === 0 && bracket === 0) {
      const t = toks.join('').trim();
      if (t && !t.endsWith(',') && !t.endsWith('(') && !t.endsWith('->') && t.endsWith(':')) break;
    }
  }

  const limit = Math.min(lines.length, nextSym || lines.length);
  const indent = (s) => { let w = 0; for (const c of s) { if (c === ' ') w++; else if (c === '\t') w += 4; else break; } return w; };
  const base = indent(lines[start - 1] || '');
  let last = start;
  for (let ln = start + 1; ln <= limit; ln++) {
    const raw = lines[ln - 1] || '', tr = raw.trim();
    if (!tr || tr.startsWith('#') || tr.startsWith('//')) continue;
    if (indent(raw) <= base) return last;
    last = ln;
  }
  return Math.max(start, Math.min(limit, last));
}

export function runCtagsSnippet(filePath, symbolQuery, { context = 0, maxLines = DEFAULT_SNIPPET_MAX_LINES } = {}) {
  const absFile = path.resolve(filePath);
  const outline = runCtagsOutline(absFile, { limit: 0 });
  if (!outline.ok) return outline;
  const sym = findMatchingSymbol(outline.symbols, symbolQuery);
  if (!sym) {
    return { ok: false, error: `Symbol "${symbolQuery}" not found in ${absFile}`, file: absFile };
  }
  const raw = fs.readFileSync(absFile, 'utf8');
  const lines = raw.split(/\r?\n/);
  if (raw.endsWith('\n') && lines[lines.length - 1] === '') lines.pop();
  const safeMax = Number.isFinite(maxLines) && maxLines > 0 ? Math.floor(maxLines) : DEFAULT_SNIPPET_MAX_LINES;
  const safeCtx = Number.isFinite(context) && context >= 0 ? Math.floor(context) : 0;
  const sStart = Math.max(1, Math.min(lines.length || 1, sym.line || 1));
  const rawEnd = estimateSymbolEndLine(lines, outline.symbols, { ...sym, line: sStart });
  const sEnd = Math.max(sStart, Math.min(rawEnd, Math.min(lines.length, sStart + safeMax - 1)));
  const outStart = Math.max(1, sStart - safeCtx), outEnd = Math.min(lines.length, sEnd + safeCtx);
  const snippetLines = [];
  for (let ln = outStart; ln <= outEnd; ln++) snippetLines.push({ line: ln, text: lines[ln - 1] ?? '' });
  return {
    ok: true, backend: 'ctags', file: absFile, duration_ms: outline.duration_ms, symbol: sym,
    start_line: outStart, end_line: outEnd, symbol_start_line: sStart, symbol_end_line: sEnd,
    context: safeCtx, max_lines: safeMax, truncated: rawEnd > sEnd, lines: snippetLines,
    code: snippetLines.map((l) => `L${l.line}: ${l.text}`).join('\n'),
  };
}

export function parseCliArgs(argv) {
  const args = argv.slice(2);
  const flags = { json: false, limit: DEFAULT_OUTLINE_LIMIT, context: 0, maxLines: DEFAULT_SNIPPET_MAX_LINES, help: false };
  const pos = [];
  let endOfOptions = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (endOfOptions) {
      pos.push(a);
      continue;
    }
    if (a === '--') { endOfOptions = true; continue; }
    if (a === '--json') flags.json = true;
    else if (a === '--help' || a === '-h') flags.help = true;
    else if (a === '--limit' || a === '--context' || a === '--max-lines') {
      const val = args[++i];
      if (val === undefined || val.startsWith('-')) {
        throw new Error(`${a} requires a numeric value`);
      }
      const n = Number(val);
      if (!Number.isFinite(n) || (a === '--max-lines' ? n <= 0 : n < 0)) {
        throw new Error(`${a} requires a valid number (got: ${val})`);
      }
      if (a === '--limit') flags.limit = Math.floor(n);
      else if (a === '--context') flags.context = Math.floor(n);
      else flags.maxLines = Math.floor(n);
    } else if (a.startsWith('-')) throw new Error(`Unknown option: ${a}`);
    else pos.push(a);
  }
  return { command: pos[0] || null, positional: pos.slice(1), flags };
}

function main() {
  let parsed;
  try {
    parsed = parseCliArgs(process.argv);
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  }
  const { command, positional, flags } = parsed;
  if (flags.help || !command) {
    console.log('Usage:\n  lsp-ctl outline <file> [--limit <n>] [--json]\n  lsp-ctl snippet <file> <symbol> [--context <n>] [--max-lines <n>] [--json]');
    process.exit(0);
  }
  if (command === 'outline') {
    if (!positional[0]) { console.error('Usage: lsp-ctl outline <file> [--limit <n>] [--json]'); process.exit(1); }
    const res = runCtagsOutline(positional[0], { limit: Number.isFinite(flags.limit) ? flags.limit : DEFAULT_OUTLINE_LIMIT });
    if (!res.ok) { if (flags.json) console.log(JSON.stringify(res, null, 2)); else console.error(`Error: ${res.error}`); process.exit(1); }
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else {
      console.log(`# ${res.file} (${res.total_symbols} symbols via ctags in ${res.duration_ms}ms)`);
      for (const line of formatOutlineLines(res.symbols)) console.log(line);
      if (res.truncated) console.log(`... [${res.total_symbols - res.symbols.length} more symbols omitted; pass --limit 0 for all]`);
    }
    return;
  }
  if (command === 'snippet') {
    if (!positional[0] || !positional[1]) { console.error('Usage: lsp-ctl snippet <file> <symbol> [--context <n>] [--max-lines <n>] [--json]'); process.exit(1); }
    const snip = runCtagsSnippet(positional[0], positional[1], { context: flags.context, maxLines: flags.maxLines });
    if (!snip.ok) { if (flags.json) console.log(JSON.stringify(snip, null, 2)); else console.error(`Error: ${snip.error}`); process.exit(1); }
    if (flags.json) console.log(JSON.stringify(snip, null, 2));
    else {
      const lbl = snip.symbol.scope ? `${snip.symbol.scope}.${snip.symbol.name}` : snip.symbol.name;
      console.log(`# ${snip.file} :: ${lbl} (L${snip.start_line}-${snip.end_line} via ctags in ${snip.duration_ms}ms${snip.truncated ? `, truncated to ${snip.max_lines} lines` : ''})`);
      console.log(snip.code);
    }
    return;
  }
  console.error(`Unknown command: ${command}`);
  process.exit(1);
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1]).toLowerCase()) {
  main();
}
