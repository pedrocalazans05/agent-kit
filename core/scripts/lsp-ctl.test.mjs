import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildCtagsSearchDirs,
  estimateSymbolEndLine,
  findMatchingSymbol,
  formatOutlineLines,
  parseCliArgs,
  resolveCtagsExe,
  runCtagsOutline,
  runCtagsSnippet,
} from './lsp-ctl.mjs';

const SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lsp-ctl.mjs');

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    encoding: 'utf8',
    timeout: 15000,
    shell: false,
  });
}

describe('lsp-ctl stateless ctags CLI tests', () => {
  it('parseCliArgs parses outline and snippet flags cleanly', () => {
    const o = parseCliArgs(['node', 'lsp-ctl', 'outline', 'foo.ts', '--limit', '50', '--json']);
    assert.equal(o.command, 'outline');
    assert.deepEqual(o.positional, ['foo.ts']);
    assert.equal(o.flags.limit, 50);
    assert.equal(o.flags.json, true);

    const s = parseCliArgs(['node', 'lsp-ctl', 'snippet', 'foo.ts', 'MyClass.run', '--context', '2', '--max-lines', '80']);
    assert.equal(s.command, 'snippet');
    assert.deepEqual(s.positional, ['foo.ts', 'MyClass.run']);
    assert.equal(s.flags.context, 2);
    assert.equal(s.flags.maxLines, 80);

    // Reject unknown flags and missing numeric option values cleanly while honoring -- end-of-options
    assert.throws(() => parseCliArgs(['node', 'lsp-ctl', 'outline', '--bogus', 'foo.ts']), /Unknown option: --bogus/);
    assert.throws(() => parseCliArgs(['node', 'lsp-ctl', 'outline', 'foo.ts', '--limit']), /--limit requires a numeric value/);
    assert.throws(() => parseCliArgs(['node', 'lsp-ctl', 'outline', 'foo.ts', '--limit', '--json']), /--limit requires a numeric value/);
    assert.throws(() => parseCliArgs(['node', 'lsp-ctl', 'snippet', 'foo.ts', 'fn', '--max-lines', '0']), /--max-lines requires a valid number/);
    const dashFile = parseCliArgs(['node', 'lsp-ctl', 'outline', '--', '-weird.ts']);
    assert.deepEqual(dashFile.positional, ['-weird.ts']);
    const cliBadFlag = runCli(['outline', '--bogus', 'foo.ts']);
    assert.notEqual(cliBadFlag.status, 0);
    assert.match(cliBadFlag.stderr, /Unknown option: --bogus/);
  });

  it('buildCtagsSearchDirs ignores relative paths and resolveCtagsExe rejects .cmd shims on Windows', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-ctl-sec-'));
    try {
      const dirs = buildCtagsSearchDirs({ PATH: `.${path.delimiter}${tmpDir}` });
      assert.ok(!dirs.includes('.'));

      if (process.platform === 'win32') {
        fs.writeFileSync(path.join(tmpDir, 'ctags.cmd'), '@echo off\r\n', 'utf8');
        assert.equal(resolveCtagsExe([tmpDir]), null);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runCtagsOutline runs stateless outline via ctags', () => {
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

  it('runCtagsSnippet and CLI `snippet` extract destructuring, nested scopes, --context, --max-lines, and --json', () => {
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

      const cliJsonRes = runCli(['snippet', sample, 'engine.PROCESS', '--max-lines', '3', '--json']);
      assert.equal(cliJsonRes.status, 0, cliJsonRes.stderr);
      const parsed = JSON.parse(cliJsonRes.stdout);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.truncated, true);
      assert.equal(parsed.symbol_start_line, 6);
      assert.equal(parsed.symbol_end_line, 8);
      assert.equal(parsed.lines.length, 3);

      const missingRes = runCli(['snippet', sample, 'does_not_exist']);
      assert.notEqual(missingRes.status, 0);
      assert.match(missingRes.stderr, /not found/i);

      // Multi-line destructured JS parameters, nested object literals, and classes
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

      // Reject legacy daemon commands cleanly
      const legacyRes = runCli(['hover', `${jsSample}:1`]);
      assert.notEqual(legacyRes.status, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
