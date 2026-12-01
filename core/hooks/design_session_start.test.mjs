import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MAX_DESIGN_MESSAGE_CHARS,
  extractCssTokensSummary,
  inspectDesignContext,
  parseComponentsJson,
  parsePackageJsonDesignDeps,
} from './design_session_start.mjs';

const HOOK_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'design_session_start.mjs');

function rmDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  } catch {
    // Best-effort cleanup
  }
}

function runDesignHook(payload, envOverride = undefined) {
  const res = spawnSync(process.execPath, [HOOK_PATH], {
    input: JSON.stringify(payload),
    env: envOverride ?? process.env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 10000,
  });
  assert.equal(res.status, 0, `design_session_start hook failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

describe('design_session_start hook', () => {
  it('parses UI deps, components.json, and CSS custom-property tokens safely', () => {
    const deps = parsePackageJsonDesignDeps(
      JSON.stringify({
        dependencies: {
          react: '^19.0.0',
          next: '^15.2.0',
          '@base-ui-components/react': '^1.0.0-alpha.4',
          '@radix-ui/react-dialog': '^1.1.0',
          '@radix-ui/react-popover': '^1.1.0',
          '@radix-ui/react-tooltip': '^1.1.0',
          lodash: '^4.17.21',
        },
        devDependencies: {
          tailwindcss: '^4.0.0',
          shadcn: '^2.4.0',
        },
      }),
    );
    assert.ok(deps.includes('react@^19.0.0'));
    assert.ok(deps.includes('next@^15.2.0'));
    assert.ok(deps.includes('tailwindcss@^4.0.0'));
    assert.ok(deps.includes('@base-ui-components/react@^1.0.0-alpha.4'));
    assert.ok(deps.some((d) => d.startsWith('@radix-ui/* (3 pkgs:')));
    assert.ok(!deps.some((d) => d.includes('lodash')));

    const comp = parseComponentsJson(
      JSON.stringify({
        style: 'new-york',
        rsc: true,
        tsx: true,
        iconLibrary: 'lucide',
        tailwind: { css: 'src/app/globals.css', baseColor: 'zinc', cssVariables: true },
        aliases: { components: '@/components', utils: '@/lib/utils', ui: '@/components/ui' },
      }),
    );
    assert.equal(comp.tailwindCssPath, 'src/app/globals.css');
    assert.ok(comp.summary.includes('style=new-york'));
    assert.ok(comp.summary.includes('css=src/app/globals.css'));

    const cssSummary = extractCssTokensSummary(
      `
@import "tailwindcss";
@theme inline {
  --font-sans: var(--font-geist-sans);
  --radius-md: 0.5rem;
}
:root {
  --background: oklch(1 0 0);
  --foreground: oklch(0.145 0 0);
  --primary: oklch(0.205 0 0);
}
.dark {
  --background: oklch(0.145 0 0);
}
`,
      'src/app/globals.css',
    );
    assert.ok(cssSummary.includes('src/app/globals.css [@theme,.dark]'));
    assert.ok(cssSummary.includes('--background:'));
    assert.ok(cssSummary.includes('--primary:'));
  });

  it('injects compact <= 1400 char snapshot on UI repo via CLI and returns {} on empty non-UI dir', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dss-test-'));
    try {
      const emptyDir = path.join(tmpDir, 'empty-dir');
      fs.mkdirSync(emptyDir, { recursive: true });
      const emptyOut = runDesignHook({ cwd: emptyDir }, { ...process.env, MEMORY_DECISIONS_PATH: path.join(tmpDir, 'none.jsonl') });
      assert.deepEqual(emptyOut, {});

      const uiDir = path.join(tmpDir, 'storefront-web');
      fs.mkdirSync(path.join(uiDir, 'src', 'app'), { recursive: true });
      fs.writeFileSync(
        path.join(uiDir, 'package.json'),
        JSON.stringify({
          dependencies: { react: '19.1.0', 'lucide-react': '0.475.0' },
          devDependencies: { tailwindcss: '4.0.8' },
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(uiDir, 'components.json'),
        JSON.stringify({
          style: 'default',
          tailwind: { css: 'src/app/globals.css', cssVariables: true },
          aliases: { ui: '@/components/ui' },
        }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(uiDir, 'src', 'app', 'globals.css'),
        ':root { --background: #ffffff; --foreground: #09090b; --primary: #2563eb; }\n.dark { --background: #09090b; }\n',
        'utf8',
      );
      const memPath = path.join(tmpDir, 'mem.jsonl');
      fs.writeFileSync(
        memPath,
        JSON.stringify({
          type: 'entity',
          name: 'storefront-web design rule',
          entityType: 'design-system',
          observations: ['Use semantic tokens only; no hardcoded hex in components'],
        }) + '\n',
        'utf8',
      );

      const out = runDesignHook({ cwd: uiDir }, { ...process.env, MEMORY_DECISIONS_PATH: memPath });
      const msg = out?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
      assert.ok(msg.length > 0 && msg.length <= MAX_DESIGN_MESSAGE_CHARS, `Expected <= 1400, got ${msg.length}`);
      assert.ok(msg.includes('[design SessionStart — UI Stack & Tokens Snapshot]'));
      assert.ok(msg.includes('react@19.1.0'));
      assert.ok(msg.includes('style=default'));
      assert.ok(msg.includes('--background:#ffffff'));
      assert.ok(msg.includes('storefront-web design rule'));

      // Verify strict <= 1400 cap even with huge CSS token list
      const hugeCss = Array.from({ length: 200 }, (_, i) => `--token-${i}: #123456;`).join('\n');
      fs.writeFileSync(path.join(uiDir, 'src', 'app', 'globals.css'), `:root {\n${hugeCss}\n}\n`, 'utf8');
      const capped = inspectDesignContext(uiDir, { env: { MEMORY_DECISIONS_PATH: memPath }, maxChars: 1400 });
      assert.ok(capped && capped.length <= 1400);
    } finally {
      rmDirSafe(tmpDir);
    }
  });
});
