import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildCompactStdoutSummary,
  collectGhIssueContext,
  collectSpecContext,
  computeRiskSummary,
  detectLanguage,
  finalizeCompilerChecks,
  parseArgs,
  parseBiomeOutput,
  parseChangedLineRanges,
  parseCtagsJsonOutput,
  parseOxlintOutput,
  parseTscOutput,
  partitionOpengrepFindings,
  redactSecretsInDiff,
  validateGhIssueNumber,
} from './collect_review_context.mjs';

const SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'collect_review_context.mjs');

function rmDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  } catch {
    // Best-effort fallback for transient Windows handle/Defender locks on temp dirs
  }
}

describe('collect_review_context unit tests', () => {
  it('parseArgs infers range mode when --range is given and honors opt-outs', () => {
    const a = parseArgs(['node', 'script', '--range', 'HEAD~2..HEAD', '--no-function-context', '--out', 'C:/tmp/r.json']);
    assert.equal(a.mode, 'range');
    assert.equal(a.range, 'HEAD~2..HEAD');
    assert.equal(a.functionContext, false);
    assert.equal(a.out, 'C:/tmp/r.json');

    const b = parseArgs(['node', 'script']);
    assert.equal(b.mode, 'working');
    assert.equal(b.functionContext, true);
    assert.equal(b.fullStdout, false);
    assert.equal(b.spec, null);
    assert.equal(b.issue, null);

    const c = parseArgs(['node', 'script', '--spec', 'docs/specs/auth.md', '--issue', '42']);
    assert.equal(c.spec, 'docs/specs/auth.md');
    assert.equal(c.issue, '42');
  });

  it('validateGhIssueNumber accepts positive integers and rejects flag injection / invalid values', () => {
    assert.equal(validateGhIssueNumber('42'), null);
    assert.equal(validateGhIssueNumber('1'), null);
    assert.match(validateGhIssueNumber('--help') || '', /flag injection/i);
    assert.notEqual(validateGhIssueNumber('abc'), null);
    assert.notEqual(validateGhIssueNumber(''), null);
  });

  it('collectSpecContext reads bounded repo spec, redacts secrets, and rejects outside traversal', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crc-spec-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crc-spec-out-'));
    try {
      fs.mkdirSync(path.join(tmpDir, 'docs', 'specs'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'docs', 'specs', 'feat.md'),
        '# Spec\nAcceptance: must reject AKIAIOSFODNN7EXAMPLE\n',
        'utf8'
      );
      const outsideFile = path.join(outsideDir, 'secret.md');
      fs.writeFileSync(outsideFile, 'outside', 'utf8');

      const okRes = collectSpecContext(tmpDir, 'docs/specs/feat.md');
      assert.equal(okRes.status, 'ok');
      assert.equal(okRes.path, 'docs/specs/feat.md');
      assert.ok(!okRes.content.includes('AKIAIOSFODNN7EXAMPLE'));
      assert.ok(okRes.content.includes('[REDACTED_SECRET]'));

      const relOutside = path.relative(tmpDir, outsideFile);
      const travRes = collectSpecContext(tmpDir, relOutside);
      assert.equal(travRes.status, 'error');
      assert.match(travRes.reason, /inside repository root/i);
    } finally {
      rmDirSafe(tmpDir);
      rmDirSafe(outsideDir);
    }
  });

  it('collectGhIssueContext degrades cleanly when gh CLI is unavailable', () => {
    const res = collectGhIssueContext(process.cwd(), '123', process.env, null);
    assert.equal(res.status, 'unavailable');
    assert.equal(res.number, 123);
    assert.match(res.note, /ignored/i);
  });

  it('computeRiskSummary detects large_diff, many_files, and cross_module signals', () => {
    const smallDiff = [
      'diff --git a/src/a.ts b/src/a.ts',
      '@@ -1,1 +1,2 @@',
      '+export const x = 1;',
    ].join('\n');
    const small = computeRiskSummary(
      [{ path: 'src/a.ts', language: 'typescript', risk_flags: [] }],
      smallDiff
    );
    assert.ok(!small.signals.includes('large_diff'));
    assert.ok(!small.signals.includes('many_files'));
    assert.ok(!small.signals.includes('cross_module'));

    const bigDiffLines = Array.from({ length: 305 }, (_, i) => `+const v${i} = ${i};`).join('\n');
    const bigDiff = `diff --git a/src/auth/a.ts b/src/auth/a.ts\n@@ -1,0 +1,305 @@\n${bigDiffLines}`;
    const big = computeRiskSummary(
      [
        { path: 'src/auth/a.ts', language: 'typescript', risk_flags: [] },
        { path: 'src/billing/b.ts', language: 'typescript', risk_flags: [] },
        { path: 'src/api/c.ts', language: 'typescript', risk_flags: [] },
        { path: 'src/api/d.ts', language: 'typescript', risk_flags: [] },
        { path: 'src/api/e.ts', language: 'typescript', risk_flags: [] },
        { path: 'src/api/e.test.ts', language: 'typescript', risk_flags: ['is_test_file'] },
      ],
      bigDiff
    );
    assert.equal(big.total_lines_changed, 305);
    assert.equal(big.modules_touched, 3);
    assert.ok(big.signals.includes('large_diff'));
    assert.ok(big.signals.includes('many_files'));
    assert.ok(big.signals.includes('cross_module'));
  });

  it('parseChangedLineRanges accurately parses -U0 hunks and ignores -W context lines', () => {
    const u0Diff = [
      'diff --git a/src/foo.rs b/src/foo.rs',
      '--- a/src/foo.rs',
      '+++ b/src/foo.rs',
      '@@ -10,0 +11,3 @@ fn a()',
      '+let x = 1;',
      '+let y = 2;',
      '+let z = 3;',
      '@@ -40,2 +43,0 @@ fn b()',
      '-old1();',
      '-old2();',
      '@@ -80 +81 @@ fn c()',
      '-old();',
      '+new();',
    ].join('\n');

    const rangesU0 = parseChangedLineRanges(u0Diff, { isZeroContext: true });
    assert.deepEqual(rangesU0.get('src/foo.rs'), [
      [11, 13],
      [43, 43],
      [81, 81],
    ]);

    // Standard unified / -W diff where lines 1..20 are context and only line 12 changed
    const contextDiff = [
      'diff --git a/src/bar.ts b/src/bar.ts',
      '--- a/src/bar.ts',
      '+++ b/src/bar.ts',
      '@@ -10,5 +10,6 @@ function big()',
      ' const a = 1;',
      ' const b = 2;',
      '+const added = 3;',
      ' const c = 4;',
      ' const d = 5;',
    ].join('\n');

    const rangesCtx = parseChangedLineRanges(contextDiff, { isZeroContext: false });
    assert.deepEqual(rangesCtx.get('src/bar.ts'), [[12, 12]]);
  });

  it('partitionOpengrepFindings splits in_diff (±3 lines, max 10/rule) vs pre_existing_summary', () => {
    const changedRanges = new Map([['src/app.rs', [[50, 52]]]]);
    const findings = [];

    // 13 findings inside changed range ±3 (lines 47..55) for same rule_id -> 10 kept, 3 truncated
    for (let i = 0; i < 13; i++) {
      findings.push({
        rule_id: 'rust.unsafe-usage',
        severity: 'WARNING',
        path: 'src/app.rs',
        start_line: 47 + (i % 9),
        end_line: 47 + (i % 9),
        message: `in-diff #${i}`,
      });
    }
    // 1 finding at exact boundary +4 (line 56) -> pre_existing
    findings.push({
      rule_id: 'rust.unsafe-usage',
      severity: 'WARNING',
      path: 'src/app.rs',
      start_line: 56,
      end_line: 56,
      message: 'just outside tolerance',
    });
    // 199 more pre-existing findings far away
    for (let i = 0; i < 199; i++) {
      findings.push({
        rule_id: 'rust.unsafe-usage',
        severity: 'WARNING',
        path: 'src/app.rs',
        start_line: 500 + i,
        end_line: 500 + i,
        message: `legacy #${i}`,
      });
    }
    // 2 pre-existing findings of another rule
    findings.push(
      { rule_id: 'rust.other-rule', severity: 'ERROR', path: 'src/app.rs', start_line: 10, end_line: 10, message: 'old' },
      { rule_id: 'rust.other-rule', severity: 'ERROR', path: 'src/app.rs', start_line: 12, end_line: 12, message: 'old' }
    );

    const part = partitionOpengrepFindings(findings, changedRanges, [{ path: 'src/app.rs', status: 'M' }]);
    assert.equal(part.in_diff_count, 13);
    assert.equal(part.in_diff.length, 10);
    assert.deepEqual(part.truncated_rules, { 'rust.unsafe-usage': 3 });
    assert.equal(part.pre_existing_summary.total, 202);
    assert.deepEqual(part.pre_existing_summary.by_rule, {
      'rust.unsafe-usage': 200,
      'rust.other-rule': 2,
    });
  });

  it('redactSecretsInDiff redacts secrets on added, context (-W), deleted (-), and post-`+++ ` hunk lines', () => {
    const diff = [
      'diff --git a/cfg.env b/cfg.env',
      '--- a/cfg.env',
      '+++ b/cfg.env',
      '@@ -1,4 +1,6 @@',
      ' AWS_KEY=AKIAIOSFODNN7EXAMPLE',
      '-OLD_SECRET=ghp_deletedSecretValue1234567890',
      ' SAFE_VAR=ok',
      '+++ [1, 2]',
      '+GH_TOKEN=ghp_1234567890abcdefghijklmnop',
      ' END=1',
    ].join('\n');

    const redacted = redactSecretsInDiff(
      diff,
      [
        { target: 'cfg.env', rule_id: 'aws-access-key-id', start_line: 1, end_line: 1 },
        { target: 'cfg.env', rule_id: 'github-pat', start_line: 4, end_line: 4 },
      ],
      [
        // Direct diff line 6 (1-based) is the deleted `-OLD_SECRET=...` line
        { rule_id: 'github-pat', start_line: 6, end_line: 6 },
      ]
    );

    assert.ok(!redacted.includes('AKIAIOSFODNN7EXAMPLE'));
    assert.ok(!redacted.includes('ghp_deletedSecretValue1234567890'));
    assert.ok(!redacted.includes('ghp_1234567890abcdefghijklmnop'));
    assert.ok(redacted.includes(' [REDACTED SECRET DETECTED BY TRIVY: aws-access-key-id]'));
    assert.ok(redacted.includes('-[REDACTED SECRET DETECTED BY TRIVY: github-pat]'));
    assert.ok(redacted.includes('+[REDACTED SECRET DETECTED BY TRIVY: github-pat]'));
    assert.ok(redacted.includes('+++ [1, 2]'));
    assert.ok(redacted.includes(' SAFE_VAR=ok'));
  });

  it('parseChangedLineRanges is immune to added lines beginning with `++ ` (rendered as `+++ `)', () => {
    const u0 = [
      'diff --git a/foo.hs b/foo.hs',
      '--- a/foo.hs',
      '+++ b/foo.hs',
      '@@ -1,0 +2,2 @@',
      '+++ [1, 2]',
      '+x = 42',
      '@@ -50,0 +52,1 @@',
      '+y = 99',
    ].join('\n');
    const ranges = parseChangedLineRanges(u0, { isZeroContext: true });
    assert.deepEqual([...ranges.entries()], [['foo.hs', [[2, 3], [52, 52]]]]);
  });

  it('parseCtagsJsonOutput parses tags and prioritizes structural kinds when capped', () => {
    const lines = [];
    for (let i = 1; i <= 150; i++) {
      lines.push(JSON.stringify({ _type: 'tag', name: `FIELD_${i}`, kind: 'field', scope: 'Big', line: i }));
    }
    lines.push(JSON.stringify({ _type: 'tag', name: 'important_fn', kind: 'function', line: 200, end: 240 }));

    const parsed = parseCtagsJsonOutput(lines.join('\n'), { maxSymbols: 10 });
    assert.equal(parsed.total_symbols, 151);
    assert.equal(parsed.truncated, true);
    assert.equal(parsed.symbols.length, 10);
    assert.ok(parsed.symbols.some((s) => s.name === 'important_fn' && s.end === 240));
  });

  it('buildCompactStdoutSummary strictly enforces <= 14500 chars even on massive reports', () => {
    const hugeDiff = 'diff --git a/a.rs b/a.rs\n' + '+const LINE = "hello \\"world\\"";\n'.repeat(12000);
    const manyFiles = Array.from({ length: 200 }, (_, i) => ({
      path: `src/module_${i}/component_${i}.rs`,
      status: 'M',
      exists: true,
      line_count: 500,
      language: 'rust',
      risk_flags: [],
    }));
    const fullReport = {
      ok: true,
      full_report_path: 'C:\\Temp\\reviewer-context-test.json',
      scope: { repo: 'D:\\repo', mode: 'range', branch: 'main', head: 'abc1234', range: 'HEAD~2..HEAD', diff_stat: '200 files changed' },
      tools: { git: { available: true }, ctags: { available: true } },
      spec_context: {
        status: 'ok',
        path: 'docs/specs/big.md',
        truncated: false,
        content: 'Spec content '.repeat(200),
      },
      risk_summary: { total_changed_files: 200, total_lines_changed: 12000, modules_touched: 5, source_files_changed: 200, test_files_changed: 0, languages: ['rust'], signals: ['large_diff', 'many_files', 'cross_module'] },
      changed_files: manyFiles,
      git_history: Object.fromEntries(manyFiles.slice(0, 15).map((f) => [f.path, ['abc123 commit']])),
      opengrep: {
        status: 'ok',
        duration_ms: 100,
        files_scanned: 50,
        in_diff_count: 20,
        in_diff: Array.from({ length: 20 }, (_, i) => ({ rule_id: 'r', path: 'a.rs', start_line: i + 1, message: 'msg'.repeat(40) })),
        truncated_rules: {},
        pre_existing_summary: { total: 300, by_rule: { 'rust.unsafe-usage': 300 } },
      },
      trivy: { status: 'ok', secrets: [], misconfigs: [], vulns: [] },
      file_outlines: {
        'src/module_0/component_0.rs': {
          total_lines: 500,
          total_symbols: 30,
          truncated: false,
          symbols: Array.from({ length: 30 }, (_, i) => ({ kind: 'function', name: `fn_${i}`, scope: null, line: i * 10 + 1, end: i * 10 + 9 })),
        },
      },
      diff_truncated: false,
      diff: hugeDiff,
    };

    const compactStr = buildCompactStdoutSummary(fullReport, { budgetChars: 14500 });
    assert.ok(compactStr.length <= 14500, `Expected <= 14500 chars, got ${compactStr.length}`);
    const parsed = JSON.parse(compactStr);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.full_report_path, fullReport.full_report_path);
    assert.equal(parsed.diff_truncated, true);
  });
});

describe('collect_review_context CLI integration on synthetic git repo', () => {
  it('supports --range, -W function context, --no-function-context, ctags outline (>400 lines), --out, and blocks flag injection', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crc-test-'));
    const outFile = path.join(tmpDir, 'out', 'report.json');
    try {
      const git = (args) => {
        const r = spawnSync('git', args, { cwd: tmpDir, encoding: 'utf8', shell: false });
        assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
      };
      git(['init']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'user.name', 'Test']);

      // Create a >420-line JS file with a multi-line function
      const filler = Array.from({ length: 410 }, (_, i) => `function helper_${i}() { return ${i}; }`).join('\n');
      const targetFn = [
        'function processOrder(order) {',
        '  const a = 1;',
        '  const b = 2;',
        '  const c = 3;',
        '  const d = 4;',
        '  const e = 5;',
        '  const f = 6;',
        '  const g = 7;',
        '  return order.total + a + b + c + d + e + f + g;',
        '}',
      ].join('\n');
      const filePath = path.join(tmpDir, 'big.js');
      fs.writeFileSync(filePath, `${filler}\n\n${targetFn}\n`, 'utf8');
      git(['add', 'big.js']);
      git(['commit', '-m', 'initial']);

      // Edit only the return line deep inside processOrder
      const updated = fs.readFileSync(filePath, 'utf8').replace('return order.total', 'return order.total * 2');
      fs.writeFileSync(filePath, updated, 'utf8');
      git(['add', 'big.js']);
      git(['commit', '-m', 'double order total']);

      // 1. Run with --range (auto-inferred mode) and default -W
      const resW = spawnSync(
        process.execPath,
        [SCRIPT_PATH, '--repo', tmpDir, '--range', 'HEAD~1..HEAD', '--out', outFile, '--skip-opengrep', '--skip-trivy'],
        { encoding: 'utf8', shell: false }
      );
      assert.equal(resW.status, 0, resW.stderr);
      assert.ok(resW.stdout.trim().length <= 14500);
      const summary = JSON.parse(resW.stdout);
      assert.equal(summary.ok, true);
      assert.equal(summary.scope.mode, 'range');
      assert.equal(summary.scope.range, 'HEAD~1..HEAD');
      assert.equal(summary.scope.function_context, true);
      assert.equal(summary.changed_files[0].line_count > 400, true);
      // -W should include enclosing function header `function processOrder(order) {` in diff!
      const fullJson = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      assert.ok(fullJson.diff.includes('function processOrder(order) {'), 'Expected -W diff to include enclosing function header');
      if (summary.tools.ctags) {
        assert.ok(fullJson.file_outlines['big.js'], 'Expected ctags outline for >400-line file');
        assert.ok(fullJson.file_outlines['big.js'].symbols.length > 0);
      }

      // 2. Run with --no-function-context
      const resNoW = spawnSync(
        process.execPath,
        [SCRIPT_PATH, '--repo', tmpDir, '--mode', 'range', '--range', 'HEAD~1..HEAD', '--no-function-context', '--out', outFile, '--skip-opengrep', '--skip-trivy'],
        { encoding: 'utf8', shell: false }
      );
      assert.equal(resNoW.status, 0, resNoW.stderr);
      const summaryNoW = JSON.parse(resNoW.stdout);
      assert.equal(summaryNoW.scope.function_context, false);

      // 3. Reject flag injection in --range and --pr
      const resBad = spawnSync(
        process.execPath,
        [SCRIPT_PATH, '--repo', tmpDir, '--range', '--output=pwned', '--skip-opengrep', '--skip-trivy'],
        { encoding: 'utf8', shell: false }
      );
      assert.notEqual(resBad.status, 0);
      const errObj = JSON.parse(resBad.stdout);
      assert.equal(errObj.ok, false);
      assert.match(errObj.error, /flag injection/i);

      const resBadPr = spawnSync(
        process.execPath,
        [SCRIPT_PATH, '--repo', tmpDir, '--mode', 'pr', '--pr', '--help', '--skip-opengrep', '--skip-trivy'],
        { encoding: 'utf8', shell: false }
      );
      assert.notEqual(resBadPr.status, 0);
      assert.match(JSON.parse(resBadPr.stdout).error, /flag injection/i);

      const resBadIssue = spawnSync(
        process.execPath,
        [SCRIPT_PATH, '--repo', tmpDir, '--range', 'HEAD~1..HEAD', '--issue', '--help', '--skip-opengrep', '--skip-trivy'],
        { encoding: 'utf8', shell: false }
      );
      assert.equal(resBadIssue.status, 0);
      assert.equal(JSON.parse(resBadIssue.stdout).issue_context.status, 'error');

      // Verify --spec attaches offline spec_context cleanly
      fs.mkdirSync(path.join(tmpDir, 'docs', 'specs'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'docs', 'specs', 'order.md'), '# Order Spec\nDouble order total.\n', 'utf8');
      const resSpec = spawnSync(
        process.execPath,
        [SCRIPT_PATH, '--repo', tmpDir, '--range', 'HEAD~1..HEAD', '--spec', 'docs/specs/order.md', '--out', outFile, '--skip-opengrep', '--skip-trivy'],
        { encoding: 'utf8', shell: false }
      );
      assert.equal(resSpec.status, 0, resSpec.stderr);
      const specSummary = JSON.parse(resSpec.stdout);
      assert.equal(specSummary.spec_context.status, 'ok');
      assert.match(specSummary.spec_context.content, /Double order total/);

      // 4. Plant decoy git.exe in repoDir -> trusted PATH resolution prevents CWD binary hijacking
      fs.writeFileSync(path.join(tmpDir, 'git.exe'), 'not a real exe', 'utf8');
      const resDecoy = spawnSync(
        process.execPath,
        [SCRIPT_PATH, '--repo', tmpDir, '--range', 'HEAD~1..HEAD', '--out', outFile, '--skip-opengrep', '--skip-trivy'],
        { encoding: 'utf8', shell: false }
      );
      assert.equal(resDecoy.status, 0, resDecoy.stderr);
      assert.equal(JSON.parse(resDecoy.stdout).ok, true);
      fs.unlinkSync(path.join(tmpDir, 'git.exe'));

      // 5. Malicious .git/config diff.external is blocked by safety preflight
      fs.appendFileSync(path.join(tmpDir, '.git', 'config'), '\n[diff]\n\texternal = calc.exe\n', 'utf8');
      const resUnsafe = spawnSync(
        process.execPath,
        [SCRIPT_PATH, '--repo', tmpDir, '--range', 'HEAD~1..HEAD', '--skip-opengrep', '--skip-trivy'],
        { encoding: 'utf8', shell: false }
      );
      assert.notEqual(resUnsafe.status, 0);
      assert.match(JSON.parse(resUnsafe.stdout).error, /safety preflight/i);
    } finally {
      rmDirSafe(tmpDir);
    }
  });

  it('detectLanguage and JS/TS/CSS compiler diagnostic parsers classify biome, oxlint, and tsc outputs accurately', () => {
    assert.equal(detectLanguage('src/styles/app.css'), 'css');
    assert.equal(detectLanguage('tsconfig.jsonc'), 'json');

    const changed = new Set(['src/app.ts', 'src/styles.css']);
    const matches = (p) => {
      const norm = p.replace(/\\/g, '/').toLowerCase();
      return [...changed].some((c) => norm.includes(c));
    };

    const biomeOut = [
      '\x1b[31msrc/app.ts:12:5 lint/correctness/noUnusedVariables ━━━\x1b[0m',
      'src/styles.css:4:1 format ━━━',
      'src/other.ts:2:1 lint/style/useConst ━━━',
    ].join('\n');
    const biomeDiags = parseBiomeOutput(biomeOut, matches);
    assert.equal(biomeDiags.length, 2);
    assert.equal(biomeDiags[0].tool, 'biome');
    assert.equal(biomeDiags[0].severity, 'error');
    assert.equal(biomeDiags[1].severity, 'warning');

    const oxlintOut = [
      'src/app.ts:8:10: `x` is never used [Warning/no-unused-vars]',
      'src/app.ts:15:3: Unreachable code [Error/no-unreachable]',
      'src/other.js:1:1: Ignored file [Warning/rule]',
    ].join('\n');
    const oxDiags = parseOxlintOutput(oxlintOut, matches);
    assert.equal(oxDiags.length, 2);
    assert.equal(oxDiags[0].severity, 'warning');
    assert.equal(oxDiags[1].severity, 'error');

    const tscOut = [
      'src/app.ts(22,7): error TS2322: Type "string" is not assignable to type "number".',
      'src/other.ts(5,1): error TS2304: Cannot find name "foo".',
    ].join('\n');
    const tscParsed = parseTscOutput(tscOut, matches);
    assert.equal(tscParsed.all.length, 2);
    assert.equal(tscParsed.inDiff.length, 1);
    assert.equal(tscParsed.inDiff[0].tool, 'tsc');
    assert.equal(tscParsed.inDiff[0].severity, 'error');

    // Cross-file compiler failure with 0 in-diff diagnostics must never report status === 'ok'
    const crossFileRes = finalizeCompilerChecks(
      [{ tool: 'tsc --noEmit', ok: false, duration_ms: 50, total_diagnostics: 1, in_diff_count: 0 }],
      [],
      [{ tool: 'tsc', severity: 'error', message: 'src/caller.ts(10,2): error TS2345: Argument mismatch' }],
    );
    assert.equal(crossFileRes.status, 'findings');
    assert.equal(crossFileRes.cross_file_diagnostics.length, 1);

    const errRes = finalizeCompilerChecks(
      [{ tool: 'cargo check --all-targets', ok: false, duration_ms: 100, total_diagnostics: 0, in_diff_count: 0 }],
      [],
      [],
    );
    assert.equal(errRes.status, 'error');
  });
});
