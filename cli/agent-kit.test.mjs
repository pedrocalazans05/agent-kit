import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { installAntigravity } from './adapters/antigravity.mjs';
import { installClaude } from './adapters/claude.mjs';
import { installCodex } from './adapters/codex.mjs';
import { parseCliArgs, runDoctor } from './agent-kit.mjs';
import { parseDotEnv, resolveRuntimeContext } from './lib/env.mjs';
import { mergeTomlSections, syncManagedBlock, writeTextIfChanged } from './lib/fs-safe.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-kit-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('parseDotEnv parses comments, exports, and quoted values', () => {
  const parsed = parseDotEnv(`
# comment
CONTEXT7_API_KEY="test-key-123"
export MEMORY_DECISIONS_PATH='C:\\custom\\mem.jsonl'
EMPTY=
`);
  assert.equal(parsed.CONTEXT7_API_KEY, 'test-key-123');
  assert.equal(parsed.MEMORY_DECISIONS_PATH, 'C:\\custom\\mem.jsonl');
  assert.equal(parsed.EMPTY, '');
});

test('writeTextIfChanged creates backups on update, skips on identical content, and honors dry-run/no-backup', (t) => {
  const home = makeTempHome(t);
  const file = path.join(home, 'sample.txt');

  const dry = writeTextIfChanged(file, 'v1', { dryRun: true });
  assert.equal(dry.status, 'created');
  assert.equal(fs.existsSync(file), false);

  const created = writeTextIfChanged(file, 'v1');
  assert.equal(created.status, 'created');
  assert.equal(created.backupPath, null);

  const unchanged = writeTextIfChanged(file, 'v1');
  assert.equal(unchanged.status, 'unchanged');
  assert.equal(unchanged.backupPath, null);

  const updated = writeTextIfChanged(file, 'v2', { timestamp: '2026-12-01T00-00-00Z' });
  assert.equal(updated.status, 'updated');
  assert.ok(updated.backupPath && fs.existsSync(updated.backupPath));
  assert.equal(fs.readFileSync(updated.backupPath, 'utf8'), 'v1');

  const noBak = writeTextIfChanged(file, 'v3', { noBackup: true });
  assert.equal(noBak.status, 'updated');
  assert.equal(noBak.backupPath, null);
});

test('antigravity adapter merges mcp_config.json, fixes design.md memory path, injects key, and is idempotent', (t) => {
  const home = makeTempHome(t);
  const geminiConfigDir = path.join(home, '.gemini', 'config');
  const agentsSkillsDir = path.join(home, '.agents', 'skills');
  fs.mkdirSync(geminiConfigDir, { recursive: true });
  fs.writeFileSync(
    path.join(geminiConfigDir, 'mcp_config.json'),
    JSON.stringify({ customKey: 'keep-me', mcpServers: { other: { command: 'echo' } } }, null, 2),
  );

  const ctx = resolveRuntimeContext({
    repoRoot: REPO_ROOT,
    homeDir: home,
    env: {},
    dotEnv: { CONTEXT7_API_KEY: 'dummy-ctx7-key' },
  });

  const first = installAntigravity(ctx, { geminiConfigDir, agentsSkillsDir, timestamp: '2026-12-01T00-00-00Z' });
  assert.equal(first.warnings.length, 0);

  const mcpCfg = JSON.parse(fs.readFileSync(path.join(geminiConfigDir, 'mcp_config.json'), 'utf8'));
  assert.equal(mcpCfg.customKey, 'keep-me');
  assert.deepEqual(mcpCfg.mcpServers.other, { command: 'echo' });
  assert.equal(mcpCfg.mcpServers['memory-decisions'].env.MEMORY_FILE_PATH, path.join(home, '.agent-memory', 'memory-decisions.jsonl'));

  const designMd = fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'design', 'agents', 'design.md'), 'utf8');
  assert.ok(designMd.includes('Bearer dummy-ctx7-key'));
  assert.ok(designMd.includes(JSON.stringify(path.join(home, '.agent-memory', 'memory-decisions.jsonl'))));
  assert.ok(!designMd.includes('.gemini\\config\\memory-decisions.jsonl'));

  const devMd = fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'dev', 'agents', 'dev.md'), 'utf8');
  assert.ok(devMd.includes('invoke_subagent'));
  assert.ok(fs.existsSync(path.join(agentsSkillsDir, 'trivy', 'SKILL.md')));

  const second = installAntigravity(ctx, { geminiConfigDir, agentsSkillsDir });
  assert.ok(second.results.every((r) => r.status === 'unchanged'));
});

test('codex adapter preserves user TOML sections/enabled flags, updates hooks & AGENTS.md, and is idempotent', (t) => {
  const home = makeTempHome(t);
  const codexDir = path.join(home, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, 'config.toml'),
    `model = "gpt-6.2-sol"

[marketplaces.openai-bundled]
source_type = "local"

[desktop]
autoArchiveAfterDays = 30

[windows]
sandbox = "elevated"

[hooks.state]
enabled = true

[mcp_servers.context7]
enabled = true
url = "https://old.example"
`,
  );
  fs.writeFileSync(path.join(codexDir, 'AGENTS.md'), '# User Custom Header\n\nKeep this.\n');

  const ctx = resolveRuntimeContext({ repoRoot: REPO_ROOT, homeDir: home, env: {}, dotEnv: {} });
  installCodex(ctx, { codexDir, timestamp: '2026-12-01T00-00-00Z' });

  const toml = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
  assert.ok(toml.includes('model = "gpt-6.2-sol"'));
  assert.ok(toml.includes('[marketplaces.openai-bundled]'));
  assert.ok(toml.includes('[desktop]'));
  assert.ok(toml.includes('[windows]'));
  assert.ok(toml.includes('[hooks.state]'));
  // Preserved user's enabled = true on context7 while defaulting new MCPs to false
  assert.match(toml, /\[mcp_servers\.context7\][\s\S]*enabled = true/);
  assert.match(toml, /\[mcp_servers\.codebase-memory-mcp\][\s\S]*enabled = false/);

  const agentsMd = fs.readFileSync(path.join(codexDir, 'AGENTS.md'), 'utf8');
  assert.ok(agentsMd.startsWith('# User Custom Header\n\nKeep this.'));
  assert.ok(agentsMd.includes('<!-- agent-kit:start -->'));
  assert.ok(agentsMd.includes('<!-- agent-kit:end -->'));

  const hooksJson = JSON.parse(fs.readFileSync(path.join(codexDir, 'hooks.json'), 'utf8'));
  assert.equal(hooksJson.hooks.SubagentStart[0].matcher, '^dev$');

  const second = installCodex(ctx, { codexDir });
  assert.deepEqual(second.results.filter((r) => r.status !== 'unchanged'), []);
});

test('claude adapter preserves settings.json env and .claude.json metadata, links skills, and is idempotent', (t) => {
  const home = makeTempHome(t);
  const claudeDir = path.join(home, '.claude');
  const claudeJsonPath = path.join(home, '.claude.json');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'settings.json'),
    JSON.stringify({
      env: {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:31415',
        ANTHROPIC_AUTH_TOKEN: 'keep-local-token',
      },
      enableWorkflows: true,
    }, null, 2),
  );
  fs.writeFileSync(claudeJsonPath, JSON.stringify({ machineID: 'abc-123', firstStartTime: '2026-01-01' }, null, 2));

  const ctx = resolveRuntimeContext({
    repoRoot: REPO_ROOT,
    homeDir: home,
    env: {},
    dotEnv: { CONTEXT7_API_KEY: 'dummy-ctx7-key' },
  });

  installClaude(ctx, { claudeDir, claudeJsonPath, timestamp: '2026-12-01T00-00-00Z' });

  const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:31415');
  assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, 'keep-local-token');
  assert.equal(settings.enableWorkflows, true);
  assert.ok(Array.isArray(settings.hooks.SessionStart));

  const claudeJson = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
  assert.equal(claudeJson.machineID, 'abc-123');
  assert.equal(claudeJson.mcpServers.context7.headers.Authorization, 'Bearer dummy-ctx7-key');

  const reviewerMd = fs.readFileSync(path.join(claudeDir, 'agents', 'reviewer.md'), 'utf8');
  assert.ok(reviewerMd.includes('disallowedTools: Edit, Write'));
  assert.ok(fs.existsSync(path.join(claudeDir, 'skills', 'beads', 'SKILL.md')));

  const second = installClaude(ctx, { claudeDir, claudeJsonPath });
  assert.ok(second.results.every((r) => r.status === 'unchanged'));
});

test('repo templates and CLI contain zero hardcoded Context7 secrets', () => {
  const filesToScan = [
    path.join(REPO_ROOT, '.env.example'),
    path.join(REPO_ROOT, 'core', 'templates', 'mcp.manifest.json'),
    path.join(REPO_ROOT, 'cli', 'agent-kit.mjs'),
    path.join(REPO_ROOT, 'cli', 'adapters', 'antigravity.mjs'),
    path.join(REPO_ROOT, 'cli', 'adapters', 'codex.mjs'),
    path.join(REPO_ROOT, 'cli', 'adapters', 'claude.mjs'),
  ];
  for (const f of filesToScan) {
    const content = fs.readFileSync(f, 'utf8');
    assert.equal(/ctx7sk-[a-zA-Z0-9-]+/.test(content), false, `Secret found in ${f}`);
  }
});

test('mergeTomlSections ignores [brackets] inside triple-quoted strings', () => {
  const input = `name = "test"\ndeveloper_instructions = """\n[not.a.section]\n"""\n`;
  const out = mergeTomlSections(input, {
    'mcp_servers.context7': {
      defaultEnabled: false,
      render: (enabled) => `[mcp_servers.context7]\nenabled = ${enabled}`,
    },
  });
  assert.ok(out.includes('developer_instructions = """\n[not.a.section]\n"""'));
  assert.ok(out.includes('[mcp_servers.context7]\nenabled = false'));
});

test('syncManagedBlock throws on corrupted single marker and parseCliArgs parses flags', () => {
  assert.throws(() => syncManagedBlock('<!-- agent-kit:start -->\nbroken', 'x'), /Corrupted/);
  const parsed = parseCliArgs(['install', '--harness', 'codex,claude', '--dry-run', '--no-backup']);
  assert.equal(parsed.command, 'install');
  assert.deepEqual(parsed.flags.harnesses, ['codex', 'claude']);
  assert.equal(parsed.flags.dryRun, true);
  assert.equal(parsed.flags.noBackup, true);

  const ctx = resolveRuntimeContext({ repoRoot: REPO_ROOT, homeDir: os.tmpdir(), env: process.env, dotEnv: {} });
  const doc = runDoctor(ctx, { bootstrap: false });
  assert.equal(doc.missingRequired.length, 0);
});

test('ensureDirLink does not clobber source when target parent is already linked to source parent', async () => {
  const { ensureDirLink } = await import('./lib/fs-safe.mjs');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-kit-link-'));
  try {
    const srcParent = path.join(tmp, 'src-skills');
    const srcSkill = path.join(srcParent, 'my-skill');
    fs.mkdirSync(srcSkill, { recursive: true });
    fs.writeFileSync(path.join(srcSkill, 'SKILL.md'), 'hello', 'utf8');

    const parentLink = path.join(tmp, 'linked-skills');
    ensureDirLink(srcParent, parentLink);

    const res = ensureDirLink(srcSkill, path.join(parentLink, 'my-skill'));
    assert.equal(res.status, 'unchanged');
    assert.equal(fs.readFileSync(path.join(srcSkill, 'SKILL.md'), 'utf8'), 'hello');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
