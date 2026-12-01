import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildSearchDirs,
  estimateSymbolEndLine,
  findMatchingSymbol,
  formatOutlineLines,
  parseFileLineCol,
  resolveColumnOnLine,
  resolveExecutable,
  runCtagsOutline,
  runCtagsSnippet,
} from './lsp-ctl.mjs';

const SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lsp-ctl.mjs');

// Minimal self-contained mock LSP server written in pure Node.js ESM for protocol/daemon tests
const MOCK_LSP_SERVER_CODE = `
import { pathToFileURL } from 'node:url';
import path from 'node:path';

let buf = Buffer.alloc(0);
let docs = new Map();
let rootUri = '';
let shuttingDown = false;
let hoverAttempts = 0;

function send(obj) {
  const json = JSON.stringify(obj);
  const body = Buffer.from(json, 'utf8');
  const header = Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii');
  process.stdout.write(Buffer.concat([header, body]));
}

function handle(msg) {
  if (msg.method === 'initialize') {
    rootUri = msg.params?.rootUri || '';
    // Send server-to-client requests to verify client responds and never stalls!
    send({ jsonrpc: '2.0', id: 9001, method: 'window/workDoneProgress/create', params: { token: 'idx-1' } });
    send({ jsonrpc: '2.0', id: 9002, method: 'workspace/configuration', params: { items: [{ section: 'rust-analyzer' }] } });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        capabilities: {
          definitionProvider: true,
          referencesProvider: true,
          hoverProvider: true,
          workspaceSymbolProvider: true,
          documentSymbolProvider: true,
        },
      },
    });
    return;
  }
  if (msg.method === 'initialized') {
    send({ jsonrpc: '2.0', method: '$/progress', params: { token: 'idx-1', value: { kind: 'begin', title: 'Indexing' } } });
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: '$/progress', params: { token: 'idx-1', value: { kind: 'end' } } });
    }, 50);
    return;
  }
  if (msg.method === 'textDocument/didOpen') {
    const td = msg.params.textDocument;
    docs.set(td.uri, { version: td.version, text: td.text });
    // Publish a diagnostic with multi-byte UTF-8 chars to test byte-accurate framing
    send({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: {
        uri: td.uri,
        version: td.version,
        diagnostics: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
            severity: 2,
            code: 'MOCK01',
            source: 'mock-lsp',
            message: 'Test warning — café 🚀 (v' + td.version + ')',
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'textDocument/didChange') {
    const td = msg.params.textDocument;
    const text = msg.params.contentChanges?.[0]?.text ?? '';
    docs.set(td.uri, { version: td.version, text });
    send({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: {
        uri: td.uri,
        version: td.version,
        diagnostics: [
          {
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
            severity: 1,
            code: 'MOCK02',
            source: 'mock-lsp',
            message: 'Updated diagnostic v' + td.version,
          },
        ],
      },
    });
    return;
  }
  if (msg.method === 'textDocument/definition') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        {
          uri: msg.params.textDocument.uri,
          range: { start: { line: 0, character: 7 }, end: { line: 0, character: 12 } },
        },
      ],
    });
    return;
  }
  if (msg.method === 'textDocument/references') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        { uri: msg.params.textDocument.uri, range: { start: { line: 0, character: 7 }, end: { line: 0, character: 12 } } },
        { uri: msg.params.textDocument.uri, range: { start: { line: 4, character: 4 }, end: { line: 4, character: 9 } } },
      ],
    });
    return;
  }
  if (msg.method === 'textDocument/hover') {
    hoverAttempts += 1;
    // Simulate rust-analyzer transient ContentModified (-32801) on first hover attempt
    if (hoverAttempts === 1) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32801, message: 'content modified' } });
      return;
    }
    const doc = docs.get(msg.params.textDocument.uri);
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        contents: { kind: 'markdown', value: 'fn greet() -> &str // UTF-8 café ✓ (ver ' + (doc?.version ?? 0) + ')' },
      },
    });
    return;
  }
  if (msg.method === 'workspace/symbol') {
    const firstUri = [...docs.keys()][0] || rootUri;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        {
          name: 'greet',
          kind: 12,
          containerName: 'mock_mod',
          location: { uri: firstUri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } } },
        },
      ],
    });
    return;
  }
  if (msg.method === 'textDocument/documentSymbol') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        {
          name: 'greet',
          kind: 12,
          range: { start: { line: 0, character: 0 }, end: { line: 2, character: 1 } },
          selectionRange: { start: { line: 0, character: 7 }, end: { line: 0, character: 12 } },
        },
      ],
    });
    return;
  }
  if (msg.method === 'shutdown') {
    shuttingDown = true;
    send({ jsonrpc: '2.0', id: msg.id, result: null });
    return;
  }
  if (msg.method === 'exit') {
    process.exit(shuttingDown ? 0 : 1);
  }
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  const sep = Buffer.from('\\r\\n\\r\\n', 'ascii');
  while (true) {
    const idx = buf.indexOf(sep);
    if (idx === -1) break;
    const hdr = buf.subarray(0, idx).toString('ascii');
    const m = /content-length:\\s*(\\d+)/i.exec(hdr);
    if (!m) { buf = buf.subarray(idx + 4); continue; }
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const body = buf.subarray(idx + 4, idx + 4 + len).toString('utf8');
    buf = buf.subarray(idx + 4 + len);
    handle(JSON.parse(body));
  }
});
`;

function runCli(args, env) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    encoding: 'utf8',
    env,
    timeout: 20000,
    shell: false,
  });
}

function rawHttpGet(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: urlPath, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('lsp-ctl unit tests', () => {
  it('parseFileLineCol handles Windows drive colons and optional column', () => {
    const a = parseFileLineCol('D:\\Games\\xcl\\src\\main.rs:42:10');
    assert.equal(a.line, 42);
    assert.equal(a.col, 10);
    assert.match(a.file, /main\.rs$/i);

    const b = parseFileLineCol('C:/foo/bar.ts:12');
    assert.equal(b.line, 12);
    assert.equal(b.col, null);
    assert.match(b.file, /bar\.ts$/i);

    assert.equal(parseFileLineCol('no-line-number.rs'), null);
  });

  it('resolveColumnOnLine handles explicit col, --symbol, and smart identifier heuristic', () => {
    const line = 'pub async fn handle_request(req: Request) -> Response {';
    // Smart default skips pub, async, fn -> lands on handle_request (index 13)
    const smart = resolveColumnOnLine(line, null, null);
    assert.equal(smart.ok, true);
    assert.equal(line.slice(smart.character, smart.character + 14), 'handle_request');

    // --symbol locates exact identifier
    const sym = resolveColumnOnLine(line, null, 'Request');
    assert.equal(sym.ok, true);
    assert.equal(line.slice(sym.character, sym.character + 7), 'Request');

    // explicit 1-based col converts to 0-based
    const explicit = resolveColumnOnLine(line, 5, null);
    assert.equal(explicit.ok, true);
    assert.equal(explicit.character, 4);

    // missing symbol fails clearly
    const missing = resolveColumnOnLine(line, null, 'NonExistent');
    assert.equal(missing.ok, false);
  });

  it('runCtagsOutline runs stateless outline without spawning any daemon', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-ctl-outline-'));
    try {
      const sample = path.join(tmpDir, 'sample.rs');
      fs.writeFileSync(sample, 'struct Foo { x: i32 }\nimpl Foo {\n  pub fn bar(&self) -> i32 { self.x }\n}\n', 'utf8');
      const res = runCtagsOutline(sample);
      if (!res.unavailable) {
        assert.equal(res.ok, true);
        assert.equal(res.backend, 'ctags');
        assert.ok(res.symbols.some((s) => s.name === 'Foo'));
        assert.ok(res.symbols.some((s) => s.name === 'bar'));
        const formatted = formatOutlineLines(res.symbols);
        assert.ok(formatted.some((l) => l.includes('bar') && l.includes('(impl Foo)')));
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('buildSearchDirs never prepends workspace-local bins and resolveExecutable blocks BatBadBut metachars', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-ctl-sec-'));
    try {
      const wsBin = path.join(tmpDir, 'node_modules', '.bin');
      fs.mkdirSync(wsBin, { recursive: true });
      const dirsDefault = buildSearchDirs(tmpDir, { lang: 'rust' });
      assert.ok(!dirsDefault.some((d) => d.toLowerCase() === wsBin.toLowerCase()));

      if (process.platform === 'win32') {
        const fakeCmd = path.join(tmpDir, 'dummy-tool.cmd');
        fs.writeFileSync(fakeCmd, '@echo off\r\necho hi\r\n', 'utf8');
        // Must refuse cmd.exe fallback when extraArgs contain `&` or `|`
        const blocked = resolveExecutable('dummy-tool', [tmpDir], { extraArgs: ['a&echo_pwn'] });
        assert.equal(blocked, null);
        // Must refuse .cmd altogether when exeOnly is true (e.g. ctags)
        const exeOnly = resolveExecutable('dummy-tool', [tmpDir], { exeOnly: true });
        assert.equal(exeOnly, null);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('findMatchingSymbol and estimateSymbolEndLine handle exact, scope.name, case-insensitive, brace, and indent boundaries', () => {
    const syms = [
      { kind: 'struct', name: 'Foo', scope: null, line: 1, end: null },
      { kind: 'function', name: 'run', scope: 'Foo', line: 3, end: null },
      { kind: 'function', name: 'helper', scope: null, line: 8, end: null },
    ];
    assert.equal(findMatchingSymbol(syms, 'run')?.scope, 'Foo');
    assert.equal(findMatchingSymbol(syms, 'Foo.run')?.name, 'run');
    assert.equal(findMatchingSymbol(syms, 'foo.RUN')?.name, 'run');
    assert.equal(findMatchingSymbol(syms, 'missing'), null);

    // Brace boundary fallback when ctags omits end
    const rsLines = [
      'struct Foo {',
      '  x: i32',
      '  fn run(&self) {',
      '    let s = "}";',
      '    self.x',
      '  }',
      '}',
      'fn helper() { }',
    ];
    assert.equal(estimateSymbolEndLine(rsLines, syms, syms[1]), 6);

    // Indentation boundary fallback (Python) when ctags omits end
    const pyLines = [
      'def compute(a, b):',
      '    total = a + b',
      '    return total',
      '',
      'def next_fn():',
      '    pass',
    ];
    const pySyms = [
      { kind: 'function', name: 'compute', scope: null, line: 1, end: null },
      { kind: 'function', name: 'next_fn', scope: null, line: 5, end: null },
    ];
    assert.equal(estimateSymbolEndLine(pyLines, pySyms, pySyms[0]), 3);
  });

  it('runCtagsSnippet and CLI `snippet` extract numbered lines with --context, --max-lines, and --json', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-ctl-snippet-'));
    try {
      const sample = path.join(tmpDir, 'sample.rs');
      fs.writeFileSync(
        sample,
        [
          '// header comment',
          'pub struct Engine {',
          '    count: usize,',
          '}',
          'impl Engine {',
          '    pub fn process(&self) -> usize {',
          '        let a = 1;',
          '        let b = 2;',
          '        let c = 3;',
          '        self.count + a + b + c',
          '    }',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );

      const probe = runCtagsOutline(sample);
      if (probe.unavailable) return;

      // Exact scope.name + --context 1
      const snip = runCtagsSnippet(sample, 'Engine.process', { context: 1, maxLines: 160 });
      assert.equal(snip.ok, true);
      assert.equal(snip.backend, 'ctags');
      assert.equal(snip.symbol_start_line, 6);
      assert.equal(snip.symbol_end_line, 11);
      assert.equal(snip.start_line, 5);
      assert.equal(snip.end_line, 12);
      assert.equal(snip.truncated, false);
      assert.match(snip.code, /^L5: impl Engine \{/m);
      assert.match(snip.code, /^L6:     pub fn process/m);
      assert.match(snip.code, /^L12: \}/m);

      // Case-insensitive + --max-lines truncation via CLI --json
      const cliJsonRes = runCli(['snippet', sample, 'engine.PROCESS', '--max-lines', '3', '--json'], process.env);
      assert.equal(cliJsonRes.status, 0, cliJsonRes.stderr);
      const parsed = JSON.parse(cliJsonRes.stdout);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.truncated, true);
      assert.equal(parsed.symbol_start_line, 6);
      assert.equal(parsed.symbol_end_line, 8);
      assert.equal(parsed.lines.length, 3);

      // Text output format
      const cliTextRes = runCli(['snippet', sample, 'process'], process.env);
      assert.equal(cliTextRes.status, 0, cliTextRes.stderr);
      assert.match(cliTextRes.stdout, /^# .*Engine\.process \(L6-11 via ctags/m);
      assert.match(cliTextRes.stdout, /^L6:\s+pub fn process/m);

      // Missing symbol fails cleanly
      const missingRes = runCli(['snippet', sample, 'does_not_exist'], process.env);
      assert.notEqual(missingRes.status, 0);
      assert.match(missingRes.stderr, /not found/i);

      // Multi-line destructured JS parameters, nested object literals, and classes (real ctags output)
      const jsSample = path.join(tmpDir, 'complex.mjs');
      fs.writeFileSync(
        jsSample,
        [
          'export function complexFn(',
          '  target,',
          '  {',
          '    alpha = 1,',
          '    beta = 2,',
          '  } = {},',
          ') {',
          '  const cfg = {',
          '    nested: {',
          '      flag: true,',
          '    },',
          '  };',
          '  return { target, alpha, beta, cfg };',
          '}',
          '',
          'export class DemoClass {',
          '  constructor(name) {',
          '    this.name = name;',
          '    this.meta = { ok: true };',
          '  }',
          '  greet() {',
          '    return `hi ${this.name}`;',
          '  }',
          '}',
          '',
        ].join('\n'),
        'utf8',
      );

      const fnSnip = runCtagsSnippet(jsSample, 'complexFn');
      assert.equal(fnSnip.ok, true);
      assert.equal(fnSnip.symbol_start_line, 1);
      assert.equal(fnSnip.symbol_end_line, 14);
      assert.match(fnSnip.code, /^L14: \}/m);

      const clsSnip = runCtagsSnippet(jsSample, 'DemoClass');
      assert.equal(clsSnip.ok, true);
      assert.equal(clsSnip.symbol_start_line, 16);
      assert.equal(clsSnip.symbol_end_line, 24);
      assert.match(clsSnip.code, /^L24: \}/m);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('lsp-ctl background daemon protocol, auth, sync, and idle TTL tests', () => {
  it('runs def/refs/hover/symbols/diag/outline--lsp/status/stop, enforces Bearer 401, and syncs file edits', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-ctl-daemon-'));
    const stateDir = path.join(tmpRoot, 'state');
    const wsDir = path.join(tmpRoot, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });

    const mockServerPath = path.join(tmpRoot, 'mock-lsp.mjs');
    fs.writeFileSync(mockServerPath, MOCK_LSP_SERVER_CODE, 'utf8');
    fs.writeFileSync(path.join(wsDir, 'Cargo.toml'), '[package]\nname = "demo"\nversion = "0.1.0"\n', 'utf8');
    const rsFile = path.join(wsDir, 'main.rs');
    fs.writeFileSync(rsFile, 'pub fn greet() -> &str {\n    "hi"\n}\nfn main() {\n    greet();\n}\n', 'utf8');

    const env = {
      ...process.env,
      LSP_CTL_STATE_DIR: stateDir,
      LSP_CTL_SERVER_OVERRIDE: JSON.stringify({ command: process.execPath, args: [mockServerPath] }),
    };

    try {
      // 1. hover (triggers cold daemon start + UTF-8 byte framing check)
      const hover1 = runCli(['hover', `${rsFile}:5`, '--symbol', 'greet', '--json'], env);
      assert.equal(hover1.status, 0, hover1.stderr);
      const h1 = JSON.parse(hover1.stdout);
      assert.equal(h1.ok, true);
      assert.match(h1.hover, /café ✓ \(ver 1\)/);

      // 2. Verify state file exists & daemon rejects unauthenticated / wrong-token HTTP requests with 401
      const stateFiles = fs.readdirSync(stateDir).filter((f) => f.endsWith('.json'));
      assert.equal(stateFiles.length, 1);
      const stateObj = JSON.parse(fs.readFileSync(path.join(stateDir, stateFiles[0]), 'utf8'));
      assert.equal(stateObj.token.length, 64); // 32 bytes hex

      const unauth = await rawHttpGet(stateObj.port, '/health');
      assert.equal(unauth.status, 401);
      const wrongAuth = await rawHttpGet(stateObj.port, '/health', { Authorization: 'Bearer ' + '0'.repeat(64) });
      assert.equal(wrongAuth.status, 401);

      // 3. def
      const defRes = runCli(['def', `${rsFile}:5`, '--symbol', 'greet', '--json'], env);
      assert.equal(defRes.status, 0, defRes.stderr);
      const defJson = JSON.parse(defRes.stdout);
      assert.equal(defJson.definitions.length, 1);
      assert.equal(defJson.definitions[0].line, 1);

      // 4. refs
      const refsRes = runCli(['refs', `${rsFile}:1`, '--json'], env);
      assert.equal(refsRes.status, 0, refsRes.stderr);
      const refsJson = JSON.parse(refsRes.stdout);
      assert.equal(refsJson.total, 2);

      // 5. symbols
      const symRes = runCli(['symbols', 'greet', '--workspace', wsDir, '--json'], env);
      assert.equal(symRes.status, 0, symRes.stderr);
      const symJson = JSON.parse(symRes.stdout);
      assert.equal(symJson.symbols[0].name, 'greet');

      // 6. outline --lsp
      const outLsp = runCli(['outline', rsFile, '--lsp', '--json'], env);
      assert.equal(outLsp.status, 0, outLsp.stderr);
      const outJson = JSON.parse(outLsp.stdout);
      assert.equal(outJson.backend, 'lsp');
      assert.equal(outJson.symbols[0].name, 'greet');

      // 7. diag + file edit didChange sync
      const diag1 = runCli(['diag', rsFile, '--json'], env);
      assert.equal(diag1.status, 0, diag1.stderr);
      const d1 = JSON.parse(diag1.stdout);
      assert.equal(d1.count, 1);
      assert.match(d1.diagnostics[0].message, /café 🚀 \(v1\)/);

      // Modify file -> next immediate diag (within <1s) MUST return fresh v2 diagnostic, not stale v1!
      fs.appendFileSync(rsFile, '// edited\n', 'utf8');
      const diag2 = runCli(['diag', rsFile, '--json'], env);
      assert.equal(diag2.status, 0, diag2.stderr);
      const d2 = JSON.parse(diag2.stdout);
      assert.equal(d2.count, 1);
      assert.match(d2.diagnostics[0].message, /Updated diagnostic v2/);

      const hover2 = runCli(['hover', `${rsFile}:5`, '--symbol', 'greet', '--json'], env);
      assert.equal(hover2.status, 0, hover2.stderr);
      const h2 = JSON.parse(hover2.stdout);
      assert.match(h2.hover, /\(ver 2\)/);

      // 8. stop --lang <invalid> must fail cleanly and NOT stop running daemons
      const badStop = runCli(['stop', '--lang', 'invalidlang'], env);
      assert.notEqual(badStop.status, 0);
      assert.match(badStop.stderr, /Unknown language/i);

      // 9. status (daemon still running after invalid stop)
      const stRes = runCli(['status', '--json'], env);
      assert.equal(stRes.status, 0, stRes.stderr);
      const stJson = JSON.parse(stRes.stdout);
      assert.equal(stJson.daemons.length, 1);
      assert.equal(stJson.daemons[0].lang, 'rust');

      // 10. stop --all
      const stopRes = runCli(['stop', '--all', '--json'], env);
      assert.equal(stopRes.status, 0, stopRes.stderr);
      const stopJson = JSON.parse(stopRes.stdout);
      assert.equal(stopJson.stopped.length, 1);

      // Verify status is now empty
      const stAfter = runCli(['status', '--json'], env);
      assert.equal(JSON.parse(stAfter.stdout).daemons.length, 0);
    } finally {
      runCli(['stop', '--all'], env);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('automatically shuts down after idle TTL expires', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-ctl-idle-'));
    const stateDir = path.join(tmpRoot, 'state');
    const wsDir = path.join(tmpRoot, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });

    const mockServerPath = path.join(tmpRoot, 'mock-lsp.mjs');
    fs.writeFileSync(mockServerPath, MOCK_LSP_SERVER_CODE, 'utf8');
    fs.writeFileSync(path.join(wsDir, 'Cargo.toml'), '[package]\nname = "idle"\nversion = "0.1.0"\n', 'utf8');
    const rsFile = path.join(wsDir, 'main.rs');
    fs.writeFileSync(rsFile, 'pub fn greet() {}\n', 'utf8');

    const env = {
      ...process.env,
      LSP_CTL_STATE_DIR: stateDir,
      LSP_CTL_SERVER_OVERRIDE: JSON.stringify({ command: process.execPath, args: [mockServerPath] }),
    };

    try {
      // 0.02 mins = 1.2s idle TTL
      const r = runCli(['hover', `${rsFile}:1`, '--idle-mins', '0.02', '--json'], env);
      assert.equal(r.status, 0, r.stderr);

      // Wait ~2.2s for idle TTL auto-shutdown
      await new Promise((res) => setTimeout(res, 2200));

      const st = runCli(['status', '--json'], env);
      assert.equal(st.status, 0);
      assert.equal(JSON.parse(st.stdout).daemons.length, 0, 'Expected daemon to auto-exit after idle TTL');
    } finally {
      runCli(['stop', '--all'], env);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
