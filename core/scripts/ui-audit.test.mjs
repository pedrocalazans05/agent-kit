import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  computeContrastRatio,
  formatUiAuditReport,
  parseCssColor,
  parseUiAuditArgs,
  parseViewports,
  resolvePackageEntry,
  runUiAudit,
  sanitizeAuditText,
  validateAuditUrl,
} from './ui-audit.mjs';

describe('ui-audit unit tests', () => {
  it('parseUiAuditArgs parses viewports, --axe, --max-chars, --json and validates URLs', () => {
    const opts = parseUiAuditArgs([
      'node',
      'ui-audit.mjs',
      'http://127.0.0.1:3000/dashboard',
      '--viewports',
      '375x812,1440x900',
      '--axe',
      '--max-chars',
      '2500',
      '--json',
    ]);
    assert.equal(opts.url, 'http://127.0.0.1:3000/dashboard');
    assert.equal(opts.viewports.length, 2);
    assert.deepEqual(opts.viewports[0], { width: 375, height: 812, label: '375x812' });
    assert.equal(opts.axe, true);
    assert.equal(opts.maxChars, 2500);
    assert.equal(opts.json, true);

    assert.throws(() => validateAuditUrl('file:///C:/Windows/win.ini'), /protocol/i);
    assert.throws(() => validateAuditUrl('javascript:alert(1)'), /protocol/i);
    assert.throws(() => parseViewports('100x100'), /out of range/i);
    assert.throws(() => parseViewports('bad'), /Invalid viewport/i);
  });

  it('computes WCAG contrast ratios accurately including alpha compositing', () => {
    assert.equal(computeContrastRatio('#000000', '#ffffff'), 21);
    assert.equal(computeContrastRatio('#ffffff', '#ffffff'), 1);
    const low = computeContrastRatio('#999999', '#ffffff');
    assert.ok(low < 4.5, `Expected < 4.5, got ${low}`);
    const semi = computeContrastRatio('rgba(0, 0, 0, 0.5)', 'rgb(255, 255, 255)');
    assert.ok(semi > 3.5 && semi < 4.5, `Unexpected semi-transparent contrast: ${semi}`);
    assert.deepEqual(parseCssColor('#abc'), { r: 170, g: 187, b: 204, a: 1 });
  });

  it('resolvePackageEntry locates local node_modules packages', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-audit-pkg-'));
    try {
      const pkgDir = path.join(tmp, 'node_modules', 'playwright');
      fs.mkdirSync(pkgDir, { recursive: true });
      const idx = path.join(pkgDir, 'index.mjs');
      fs.writeFileSync(idx, 'export const chromium = {};\n', 'utf8');
      assert.equal(resolvePackageEntry('playwright', { cwd: tmp, env: {} }), idx);
      assert.equal(resolvePackageEntry('nonexistent-pkg-xyz', { cwd: tmp, env: {} }), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('formatUiAuditReport sanitizes untrusted page text and enforces <= maxChars', () => {
    const report = {
      ok: true,
      url: 'http://localhost:3000',
      title: 'Shop\u202E\tHome',
      viewports: [
        {
          viewport: '375x812',
          overflowPx: 42,
          overflowing: ['div.hero(+42px)'],
          landmarks: ['main'],
          headingCount: 2,
          headingIssues: ['skip:h1->h3'],
          interactiveCount: 10,
          positiveTabindex: 1,
          unlabeledInteractive: ['button.icon'],
          unlabeledInputs: [],
          smallTargets: ['a.tiny(16x16)'],
          missingAlt: [],
          contrastChecked: 5,
          contrastFailures: ['p.muted "Save" 2.80:1<4.5'],
          axeRan: false,
          axeViolations: [],
          ariaSnapshot: '- main:\n' + '  - button "Click"\n'.repeat(200),
        },
      ],
    };

    const text = formatUiAuditReport(report, { maxChars: 1200, json: false });
    assert.ok(text.length <= 1200, `Expected <= 1200, got ${text.length}`);
    assert.ok(!text.includes('\u202E'));
    assert.ok(text.includes('Overflow: FAIL +42px'));
    assert.ok(text.includes('skip:h1->h3'));
    assert.ok(text.includes('Contrast (5 sampled): FAIL'));

    const jsonText = formatUiAuditReport(report, { maxChars: 1200, json: true });
    assert.ok(jsonText.length <= 1200);
    assert.equal(sanitizeAuditText('a\u202E\nb', 20), 'a b');
  });

  it('audits a local HTTP page when Playwright + Chromium are available', async (t) => {
    const pwEntry = resolvePackageEntry('playwright') || resolvePackageEntry('playwright-core');
    if (!pwEntry) {
      t.skip('Playwright not installed');
      return;
    }

    const html = `<!doctype html>
<html lang="en">
<head><title>Audit Test</title></head>
<body style="background:#ffffff;color:#111111;margin:0;">
  <main>
    <h1>Welcome</h1>
    <button type="button" style="min-width:44px;min-height:44px;background:#111111;color:#ffffff;">Continue</button>
    <p style="color:#bbbbbb;background:#ffffff;">Low contrast text</p>
  </main>
</body>
</html>`;
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const report = await runUiAudit({
        url: `http://127.0.0.1:${port}/`,
        viewports: [{ width: 375, height: 812, label: '375x812' }],
        axe: false,
        timeoutMs: 10000,
      });
      assert.equal(report.ok, true);
      assert.equal(report.title, 'Audit Test');
      assert.equal(report.viewports[0].overflowPx, 0);
      assert.ok(report.viewports[0].landmarks.includes('main'));
      assert.ok(report.viewports[0].contrastFailures.length >= 1);
    } catch (err) {
      if (/Failed to launch Chromium|browser binaries|Executable doesn't exist/i.test(err.message)) {
        t.skip('Chromium browser binary not installed for Playwright');
        return;
      }
      throw err;
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
