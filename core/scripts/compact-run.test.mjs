import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  compactOutput,
  parseCompactRunArgs,
  resolveCommandForSpawn,
  runCompactCommand,
  stripAnsi,
} from './compact-run.mjs';

const SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'compact-run.mjs');

describe('compact-run unit tests', () => {
  it('parseCompactRunArgs parses wrapper flags strictly before `--` without colliding with target command args', () => {
    const parsed = parseCompactRunArgs([
      'node',
      'compact-run.mjs',
      '--max-lines',
      '80',
      '--max-chars',
      '4000',
      '--',
      'pytest',
      '--max-lines',
      '10',
      '-q',
    ]);
    assert.equal(parsed.maxLines, 80);
    assert.equal(parsed.maxChars, 4000);
    assert.equal(parsed.command, 'pytest');
    assert.deepEqual(parsed.cmdArgs, ['--max-lines', '10', '-q']);
  });

  it('stripAnsi strips CSI/OSC escapes and collapses carriage-return spinner frames', () => {
    const input = '\x1b[32mPASS\x1b[0m\nspinner 10%\rspinner 100%\n\x1b]0;title\x07done\n';
    assert.equal(stripAnsi(input), 'PASS\nspinner 100%\ndone\n');
  });

  it('compactOutput collapses verbose passing runs while preserving errors, warnings, and summaries without creating temp logs', () => {
    const lines = [];
    for (let i = 1; i <= 50; i++) lines.push(`✔ test case ${i} (1.2ms)`);
    lines.push('✖ test case 51 failed');
    lines.push('  AssertionError: expected 1 to equal 2');
    lines.push('    at test.mjs:42:5');
    for (let i = 52; i <= 70; i++) lines.push(`✔ test case ${i} (0.9ms)`);
    lines.push('ℹ tests 70');
    lines.push('ℹ pass 69');
    lines.push('ℹ fail 1');

    const res = compactOutput(lines.join('\n'), { maxLines: 120, maxChars: 8000 });
    assert.equal(res.truncated, false);
    assert.equal(res.collapsedCount, 69);
    assert.ok(res.text.includes('[50 passing/verbose lines collapsed]'));
    assert.ok(res.text.includes('✖ test case 51 failed'));
    assert.ok(res.text.includes('AssertionError: expected 1 to equal 2'));
    assert.ok(res.text.includes('at test.mjs:42:5'));
    assert.ok(res.text.includes('[19 passing/verbose lines collapsed]'));
    assert.ok(res.text.includes('ℹ fail 1'));
  });

  it('compactOutput enforces <= maxLines and <= maxChars when output remains huge', () => {
    const huge = Array.from({ length: 300 }, (_, i) => `ERROR line ${i + 1}: ${'x'.repeat(60)}`).join('\n');
    const res = compactOutput(huge, { maxLines: 120, maxChars: 8000, logPathPlaceholder: 'C:/tmp/test.log' });
    assert.equal(res.truncated, true);
    assert.ok(res.text.split('\n').length <= 120, `lines=${res.text.split('\n').length}`);
    assert.ok(res.text.length <= 8000, `chars=${res.text.length}`);
    assert.ok(res.text.includes('C:/tmp/test.log'));
  });

  it('runCompactCommand avoids temp log when not truncated, saves temp log only when truncated, and preserves exit code', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-run-test-'));
    try {
      const okRes = runCompactCommand(
        process.execPath,
        ['-e', 'for (let i = 0; i < 20; i++) console.log("✔ ok " + i); console.log("ℹ pass 20");'],
        { tmpDir },
      );
      assert.equal(okRes.exitCode, 0);
      assert.equal(okRes.truncated, false);
      assert.equal(okRes.logPath, null);
      assert.equal(fs.readdirSync(tmpDir).length, 0);
      assert.ok(okRes.output.includes('[20 passing/verbose lines collapsed]'));

      const failRes = runCompactCommand(
        process.execPath,
        ['-e', 'for (let i = 0; i < 180; i++) console.error("ERROR item " + i); process.exit(2);'],
        { tmpDir, maxLines: 40, maxChars: 2000 },
      );
      assert.equal(failRes.exitCode, 2);
      assert.equal(failRes.truncated, true);
      assert.ok(failRes.logPath && fs.existsSync(failRes.logPath));
      assert.ok(failRes.output.split('\n').length <= 40);
      assert.ok(failRes.output.length <= 2000);
      assert.ok(fs.readFileSync(failRes.logPath, 'utf8').includes('ERROR item 179'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('blocks shell injection metacharacters when target is a batch wrapper on Windows and passes args literally to executables', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compact-run-sec-'));
    try {
      // Literal argument containing `&` passed to node.exe is NOT interpreted by shell
      const marker = path.join(tmpDir, 'pwned.txt');
      const cliRes = spawnSync(
        process.execPath,
        [SCRIPT_PATH, '--', process.execPath, '-e', 'console.log(process.argv[1])', `safe&echo_no>${marker}`],
        { encoding: 'utf8', shell: false },
      );
      assert.equal(cliRes.status, 0, cliRes.stderr);
      assert.equal(fs.existsSync(marker), false);
      assert.ok(cliRes.stdout.includes('safe&echo_no'));

      if (process.platform === 'win32') {
        const batPath = path.join(tmpDir, 'demo.cmd');
        fs.writeFileSync(batPath, '@echo off\r\necho %1\r\n', 'utf8');
        const blocked = resolveCommandForSpawn(batPath, ['a&calc.exe']);
        assert.equal(blocked.ok, false);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
