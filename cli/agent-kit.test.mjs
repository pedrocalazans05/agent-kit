import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { installAntigravity } from './adapters/antigravity.mjs';
import { installClaude } from './adapters/claude.mjs';
import { installCodex } from './adapters/codex.mjs';
import {
  computeUserPathUpdate,
  DOCTOR_TOOLS,
  detectInstalledHarnesses,
  ensureBinInUserPath,
  parseCliArgs,
  parseRegQueryPathOutput,
  resolveHarnesses,
  runDoctor,
  runInstall,
} from './agent-kit.mjs';
import { parseDotEnv, resolveRuntimeContext } from './lib/env.mjs';
import { ensureDirLink, mergeTomlSections, syncManagedBlock, writeTextIfChanged } from './lib/fs-safe.mjs';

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

test('antigravity adapter merges mcp_config.json, scopes skills & codebase-memory-mcp, cleans up legacy design artifacts, and is idempotent', (t) => {
  const home = makeTempHome(t);
  const geminiConfigDir = path.join(home, '.gemini', 'config');
  const agentsSkillsDir = path.join(home, '.agents', 'skills');
  fs.mkdirSync(geminiConfigDir, { recursive: true });
  fs.writeFileSync(
    path.join(geminiConfigDir, 'mcp_config.json'),
    JSON.stringify({ customKey: 'keep-me', mcpServers: { other: { command: 'echo' } } }, null, 2),
  );

  // Pre-seed ~/.agents/skills with an agent-kit-owned link AND a user-owned skill
  const userSkillDir = path.join(agentsSkillsDir, 'my-custom-skill');
  fs.mkdirSync(userSkillDir, { recursive: true });
  fs.writeFileSync(path.join(userSkillDir, 'SKILL.md'), 'user skill', 'utf8');
  ensureDirLink(path.join(REPO_ROOT, 'core', 'skills', 'trivy'), path.join(agentsSkillsDir, 'trivy'));

  // Pre-seed legacy design plugin (including a junction to core/hooks) & plugin_data
  const legacyDesignAgentsDir = path.join(geminiConfigDir, 'plugins', 'design', 'agents');
  fs.mkdirSync(legacyDesignAgentsDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDesignAgentsDir, 'design.md'), 'legacy design agent', 'utf8');
  ensureDirLink(path.join(REPO_ROOT, 'core', 'hooks'), path.join(legacyDesignAgentsDir, 'hooks'));
  const legacyPluginDataDir = path.join(home, '.gemini', 'antigravity', 'plugin_data', 'design');
  fs.mkdirSync(legacyPluginDataDir, { recursive: true });
  fs.writeFileSync(path.join(legacyPluginDataDir, 'cache.json'), '{}', 'utf8');

  const ctx = resolveRuntimeContext({
    repoRoot: REPO_ROOT,
    homeDir: home,
    env: {},
    dotEnv: { CONTEXT7_API_KEY: 'dummy-ctx7-key' },
  });

  // Dry-run must report removals without deleting anything
  const dry = installAntigravity(ctx, { geminiConfigDir, agentsSkillsDir, dryRun: true });
  assert.ok(dry.results.some((r) => r.status === 'removed' && r.path === path.join(geminiConfigDir, 'plugins', 'design')));
  assert.ok(dry.results.some((r) => r.status === 'removed' && r.path === legacyPluginDataDir));
  assert.ok(fs.existsSync(path.join(legacyDesignAgentsDir, 'design.md')));
  assert.ok(fs.existsSync(legacyPluginDataDir));

  const first = installAntigravity(ctx, { geminiConfigDir, agentsSkillsDir, timestamp: '2026-12-01T00-00-00Z' });
  assert.equal(first.warnings.length, 0);
  assert.ok(first.results.some((r) => r.status === 'removed' && r.path === path.join(geminiConfigDir, 'plugins', 'design')));
  assert.ok(first.results.some((r) => r.status === 'removed' && r.path === legacyPluginDataDir));
  assert.equal(fs.existsSync(path.join(geminiConfigDir, 'plugins', 'design')), false);
  assert.equal(fs.existsSync(legacyPluginDataDir), false);
  // Ensure removing the junction inside plugins/design did NOT touch core/hooks
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'core', 'hooks', 'session_start.mjs')));

  const mcpCfg = JSON.parse(fs.readFileSync(path.join(geminiConfigDir, 'mcp_config.json'), 'utf8'));
  assert.equal(mcpCfg.customKey, 'keep-me');
  assert.deepEqual(mcpCfg.mcpServers.other, { command: 'echo' });
  assert.equal(mcpCfg.mcpServers['memory-decisions'].env.MEMORY_FILE_PATH, path.join(home, '.agent-memory', 'memory-decisions.jsonl'));
  assert.deepEqual(mcpCfg.mcpServers['codebase-memory-mcp'].enabledTools, ['get_architecture', 'search_graph']);

  const devManifest = JSON.parse(fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'dev', 'plugin.json'), 'utf8'));
  assert.equal(devManifest.name, 'dev');
  assert.equal(devManifest.displayName, 'Dev Engineer');
  assert.equal(devManifest.version, '1.4.0');
  assert.ok(Array.isArray(devManifest.suggestedPrompts) && devManifest.suggestedPrompts.length === 3);

  const reviewerManifest = JSON.parse(fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'reviewer', 'plugin.json'), 'utf8'));
  assert.equal(reviewerManifest.name, 'reviewer');
  assert.equal(reviewerManifest.displayName, 'Code Reviewer');
  assert.equal(reviewerManifest.version, '1.0.0');
  assert.ok(Array.isArray(reviewerManifest.suggestedPrompts) && reviewerManifest.suggestedPrompts.length === 3);

  const devMd = fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'dev', 'agents', 'dev.md'), 'utf8');
  assert.ok(devMd.includes('invoke_subagent'));
  assert.ok(devMd.includes('Tier 2 — Low Risk'));
  assert.ok(devMd.includes('Tier 3 — High Risk'));
  assert.ok(devMd.includes('`dev` never spawns `reviewer` directly'));
  assert.ok(devMd.includes('Handoff Packet'));
  assert.ok(!devMd.includes('Do not invoke an in-chat reviewer'));
  assert.ok(!devMd.includes('`research` / `browser` / `design`'));
  assert.ok(devMd.includes('`research` / `browser`'));
  assert.equal(devMd.match(/Tier 1 — Trivial/g)?.length, 1);
  assert.equal(devMd.match(/Tier 2 — Low Risk/g)?.length, 1);
  assert.equal(devMd.match(/Tier 3 — High Risk/g)?.length, 1);
  assert.ok(devMd.includes('Bearer dummy-ctx7-key'));
  assert.ok(devMd.includes(JSON.stringify(path.join(home, '.agent-memory', 'memory-decisions.jsonl'))));
  assert.ok(devMd.includes('enabledTools: [trace_path, search_graph, get_code_snippet, detect_changes, get_architecture]'));
  assert.ok(devMd.includes('enabledTools: [search_nodes, open_nodes]'));
  assert.ok(!devMd.split('---')[1].includes('read_graph'));

  const reviewerMd = fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'reviewer', 'agents', 'reviewer.md'), 'utf8');
  assert.ok(reviewerMd.includes('enabledTools: [trace_path, search_graph, get_code_snippet, detect_changes, get_architecture]'));
  assert.ok(reviewerMd.includes('enabledTools: [search_nodes, open_nodes]'));
  assert.ok(!reviewerMd.split('---')[1].includes('read_graph'));

  // Plugin skills strictly scoped; ~/.agents/skills cleaned of agent-kit links while preserving user skills
  const devSkills = fs.readdirSync(path.join(geminiConfigDir, 'plugins', 'dev', 'agents', 'skills')).sort();
  assert.deepEqual(devSkills, ['ast-grep', 'beads', 'lsp-cli', 'opengrep', 'perf-bench', 'postgres-cli', 'trivy']);
  assert.ok(fs.existsSync(path.join(geminiConfigDir, 'plugins', 'dev', 'agents', 'skills', 'trivy', 'SKILL.md')));
  assert.equal(fs.existsSync(path.join(geminiConfigDir, 'plugins', 'dev', 'agents', 'skills', 'pr-review')), false);

  const reviewerSkills = fs.readdirSync(path.join(geminiConfigDir, 'plugins', 'reviewer', 'agents', 'skills')).sort();
  assert.deepEqual(reviewerSkills, ['pr-review']);
  assert.ok(fs.existsSync(path.join(geminiConfigDir, 'plugins', 'reviewer', 'agents', 'skills', 'pr-review', 'SKILL.md')));

  assert.equal(fs.existsSync(path.join(agentsSkillsDir, 'trivy')), false);
  assert.equal(fs.existsSync(path.join(agentsSkillsDir, 'beads')), false);
  assert.equal(fs.readFileSync(path.join(userSkillDir, 'SKILL.md'), 'utf8'), 'user skill');

  const second = installAntigravity(ctx, { geminiConfigDir, agentsSkillsDir });
  assert.ok(second.results.every((r) => r.status === 'unchanged'));
});

test('antigravity adapter removes ~/.agents/skills if it is a direct junction to core/skills', (t) => {
  const home = makeTempHome(t);
  const geminiConfigDir = path.join(home, '.gemini', 'config');
  const agentsSkillsDir = path.join(home, '.agents', 'skills');
  ensureDirLink(path.join(REPO_ROOT, 'core', 'skills'), agentsSkillsDir);

  const ctx = resolveRuntimeContext({
    repoRoot: REPO_ROOT,
    homeDir: home,
    env: {},
    dotEnv: { CONTEXT7_API_KEY: 'dummy-ctx7-key' },
  });

  installAntigravity(ctx, { geminiConfigDir, agentsSkillsDir });
  assert.equal(fs.existsSync(agentsSkillsDir), false);
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'core', 'skills', 'trivy', 'SKILL.md')));
});

test('codex adapter preserves user TOML sections/enabled flags, cleans up legacy design/shadcn, updates hooks & AGENTS.md, and is idempotent', (t) => {
  const home = makeTempHome(t);
  const codexDir = path.join(home, '.codex');
  fs.mkdirSync(path.join(codexDir, 'agents'), { recursive: true });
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

[mcp_servers.shadcn]
command = "npx.cmd"
args = ["-y", "shadcn@latest", "mcp"]
enabled = true
`,
  );
  fs.writeFileSync(path.join(codexDir, 'AGENTS.md'), '# User Custom Header\n\nKeep this.\n');
  const legacyDesignToml = path.join(codexDir, 'agents', 'design.toml');
  const legacyDesignCfg = path.join(codexDir, 'design.config.toml');
  fs.writeFileSync(legacyDesignToml, 'name = "design"\n', 'utf8');
  fs.writeFileSync(legacyDesignCfg, '# legacy\n', 'utf8');

  // Pre-seed ~/.codex/skills/.system and legacy agent-kit-owned design skill links
  const systemSkillDir = path.join(codexDir, 'skills', '.system');
  fs.mkdirSync(systemSkillDir, { recursive: true });
  fs.writeFileSync(path.join(systemSkillDir, 'system.txt'), 'keep-system-dir', 'utf8');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  for (const legacySkill of ['figma', 'toolcraft', 'ui-audit']) {
    fs.symlinkSync(
      path.join(REPO_ROOT, 'core', 'skills', legacySkill),
      path.join(codexDir, 'skills', legacySkill),
      linkType,
    );
  }

  const ctx = resolveRuntimeContext({ repoRoot: REPO_ROOT, homeDir: home, env: {}, dotEnv: {} });

  // Dry-run must report removals without deleting files or stripping config.toml
  const dry = installCodex(ctx, { codexDir, dryRun: true });
  assert.ok(dry.results.some((r) => r.status === 'removed' && r.path === legacyDesignToml));
  assert.ok(dry.results.some((r) => r.status === 'removed' && r.path === legacyDesignCfg));
  for (const legacySkill of ['figma', 'toolcraft', 'ui-audit']) {
    const linkPath = path.join(codexDir, 'skills', legacySkill);
    assert.ok(dry.results.some((r) => r.status === 'removed' && r.path === linkPath));
    assert.ok(fs.lstatSync(linkPath).isSymbolicLink());
  }
  assert.ok(fs.existsSync(legacyDesignToml));
  assert.ok(fs.existsSync(legacyDesignCfg));
  assert.ok(fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8').includes('[mcp_servers.shadcn]'));

  const first = installCodex(ctx, { codexDir, timestamp: '2026-12-01T00-00-00Z' });
  assert.ok(first.results.some((r) => r.status === 'removed' && r.path === legacyDesignToml));
  assert.ok(first.results.some((r) => r.status === 'removed' && r.path === legacyDesignCfg));
  assert.equal(fs.existsSync(legacyDesignToml), false);
  assert.equal(fs.existsSync(legacyDesignCfg), false);
  for (const legacySkill of ['figma', 'toolcraft', 'ui-audit']) {
    assert.throws(() => fs.lstatSync(path.join(codexDir, 'skills', legacySkill)));
  }

  const expectedCoreSkills = fs
    .readdirSync(path.join(REPO_ROOT, 'core', 'skills'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  assert.equal(expectedCoreSkills.length, 8);
  for (const skill of expectedCoreSkills) {
    assert.ok(fs.existsSync(path.join(codexDir, 'skills', skill, 'SKILL.md')), `Missing linked Codex skill: ${skill}`);
  }
  assert.ok(fs.existsSync(path.join(codexDir, 'skills', 'ast-grep', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(codexDir, 'skills', 'pr-review', 'SKILL.md')));
  assert.equal(fs.readFileSync(path.join(systemSkillDir, 'system.txt'), 'utf8'), 'keep-system-dir');

  const toml = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
  assert.ok(toml.includes('model = "gpt-6.2-sol"'));
  assert.ok(toml.includes('[marketplaces.openai-bundled]'));
  assert.ok(toml.includes('[desktop]'));
  assert.ok(toml.includes('[windows]'));
  assert.ok(toml.includes('[hooks.state]'));
  assert.equal(toml.includes('[mcp_servers.shadcn]'), false);
  // Preserved user's enabled = true on context7 while defaulting new MCPs to false
  assert.match(toml, /\[mcp_servers\.context7\][\s\S]*enabled = true/);
  assert.match(toml, /\[mcp_servers\.codebase-memory-mcp\][\s\S]*enabled = false[\s\S]*enabled_tools = \["get_architecture", "search_graph"\]/);

  assert.match(toml, /\[mcp_servers\.memory-decisions\][\s\S]*enabled_tools = \["search_nodes", "open_nodes"\]/);
  assert.ok(!toml.includes('read_graph'));

  const devToml = fs.readFileSync(path.join(codexDir, 'agents', 'dev.toml'), 'utf8');
  assert.ok(devToml.includes('enabled_tools = ["trace_path", "search_graph", "get_code_snippet", "detect_changes", "get_architecture"]'));
  assert.ok(devToml.includes('enabled_tools = ["search_nodes", "open_nodes"]'));
  assert.ok(!/enabled_tools\s*=[^\n]*read_graph/.test(devToml));
  const reviewerToml = fs.readFileSync(path.join(codexDir, 'agents', 'reviewer.toml'), 'utf8');
  assert.ok(reviewerToml.includes('enabled_tools = ["trace_path", "search_graph", "get_code_snippet", "detect_changes", "get_architecture"]'));
  assert.ok(reviewerToml.includes('enabled_tools = ["search_nodes", "open_nodes"]'));
  assert.ok(!/enabled_tools\s*=[^\n]*read_graph/.test(reviewerToml));

  const agentsMd = fs.readFileSync(path.join(codexDir, 'AGENTS.md'), 'utf8');
  assert.ok(agentsMd.startsWith('# User Custom Header\n\nKeep this.'));
  assert.ok(agentsMd.includes('<!-- agent-kit:start -->'));
  assert.ok(agentsMd.includes('<!-- agent-kit:end -->'));

  const hooksJson = JSON.parse(fs.readFileSync(path.join(codexDir, 'hooks.json'), 'utf8'));
  assert.equal(hooksJson.hooks.SubagentStart[0].matcher, '^dev$');

  const second = installCodex(ctx, { codexDir });
  assert.deepEqual(second.results.filter((r) => r.status !== 'unchanged'), []);
});

test('claude adapter preserves settings.json env and .claude.json metadata, links skills, cleans up legacy design artifacts, and is idempotent', (t) => {
  const home = makeTempHome(t);
  const claudeDir = path.join(home, '.claude');
  const claudeJsonPath = path.join(home, '.claude.json');
  fs.mkdirSync(path.join(claudeDir, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(claudeDir, 'skills'), { recursive: true });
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

  // Pre-seed legacy design agent + agent-kit-owned dangling skill links
  const legacyDesignMd = path.join(claudeDir, 'agents', 'design.md');
  fs.writeFileSync(legacyDesignMd, '# legacy design', 'utf8');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  for (const legacySkill of ['figma', 'toolcraft', 'ui-audit']) {
    fs.symlinkSync(
      path.join(REPO_ROOT, 'core', 'skills', legacySkill),
      path.join(claudeDir, 'skills', legacySkill),
      linkType,
    );
  }

  const ctx = resolveRuntimeContext({
    repoRoot: REPO_ROOT,
    homeDir: home,
    env: {},
    dotEnv: { CONTEXT7_API_KEY: 'dummy-ctx7-key' },
  });

  // Dry-run must report removals without removing legacy links or agents/design.md
  const dry = installClaude(ctx, { claudeDir, claudeJsonPath, dryRun: true });
  assert.ok(dry.results.some((r) => r.status === 'removed' && r.path === legacyDesignMd));
  for (const legacySkill of ['figma', 'toolcraft', 'ui-audit']) {
    const linkPath = path.join(claudeDir, 'skills', legacySkill);
    assert.ok(dry.results.some((r) => r.status === 'removed' && r.path === linkPath));
    assert.ok(fs.lstatSync(linkPath).isSymbolicLink());
  }
  assert.ok(fs.existsSync(legacyDesignMd));

  const first = installClaude(ctx, { claudeDir, claudeJsonPath, timestamp: '2026-12-01T00-00-00Z' });
  assert.ok(first.results.some((r) => r.status === 'removed' && r.path === legacyDesignMd));
  assert.equal(fs.existsSync(legacyDesignMd), false);
  for (const legacySkill of ['figma', 'toolcraft', 'ui-audit']) {
    assert.throws(() => fs.lstatSync(path.join(claudeDir, 'skills', legacySkill)));
  }

  const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:31415');
  assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, 'keep-local-token');
  assert.equal(settings.enableWorkflows, true);
  assert.ok(Array.isArray(settings.hooks.SessionStart));

  const claudeJson = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
  assert.equal(claudeJson.machineID, 'abc-123');
  assert.equal(claudeJson.mcpServers.context7.headers.Authorization, 'Bearer dummy-ctx7-key');
  assert.deepEqual(claudeJson.mcpServers['codebase-memory-mcp'].enabledTools, ['get_architecture', 'search_graph']);

  const reviewerMd = fs.readFileSync(path.join(claudeDir, 'agents', 'reviewer.md'), 'utf8');
  assert.ok(reviewerMd.includes('disallowedTools: Edit, Write'));
  assert.ok(reviewerMd.includes('Skill'));
  assert.ok(fs.existsSync(path.join(claudeDir, 'skills', 'beads', 'SKILL.md')));

  const second = installClaude(ctx, { claudeDir, claudeJsonPath });
  assert.ok(second.results.every((r) => r.status === 'unchanged'));
});

test('claude adapter does not remove user-owned skill links or directories matching legacy design skill names', (t) => {
  const home = makeTempHome(t);
  const claudeDir = path.join(home, '.claude');
  const claudeJsonPath = path.join(home, '.claude.json');
  const userSkillSrc = path.join(home, 'user-skills', 'figma');
  fs.mkdirSync(userSkillSrc, { recursive: true });
  fs.writeFileSync(path.join(userSkillSrc, 'SKILL.md'), 'custom user figma skill', 'utf8');
  fs.mkdirSync(path.join(claudeDir, 'skills', 'toolcraft'), { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'skills', 'toolcraft', 'SKILL.md'), 'user dir toolcraft', 'utf8');
  ensureDirLink(userSkillSrc, path.join(claudeDir, 'skills', 'figma'));

  const ctx = resolveRuntimeContext({
    repoRoot: REPO_ROOT,
    homeDir: home,
    env: {},
    dotEnv: { CONTEXT7_API_KEY: 'dummy-ctx7-key' },
  });

  const res = installClaude(ctx, { claudeDir, claudeJsonPath });
  assert.equal(res.results.some((r) => r.status === 'removed'), false);
  assert.equal(fs.readFileSync(path.join(claudeDir, 'skills', 'figma', 'SKILL.md'), 'utf8'), 'custom user figma skill');
  assert.equal(fs.readFileSync(path.join(claudeDir, 'skills', 'toolcraft', 'SKILL.md'), 'utf8'), 'user dir toolcraft');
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

test('mergeTomlSections ignores [brackets] inside triple-quoted strings and removes specified sections cleanly', () => {
  const input = `name = "test"\ndeveloper_instructions = """\n[not.a.section]\n"""\n`;
  const out = mergeTomlSections(input, {
    'mcp_servers.context7': {
      defaultEnabled: false,
      render: (enabled) => `[mcp_servers.context7]\nenabled = ${enabled}`,
    },
  });
  assert.ok(out.includes('developer_instructions = """\n[not.a.section]\n"""'));
  assert.ok(out.includes('[mcp_servers.context7]\nenabled = false'));

  const withLegacy = `[mcp_servers.shadcn]\ncommand = "npx.cmd"\n\n[mcp_servers.shadcn.env]\nFOO = "bar"\n`;
  const stripped = mergeTomlSections(
    withLegacy,
    {
      'mcp_servers.context7': {
        defaultEnabled: false,
        render: (enabled) => `[mcp_servers.context7]\nenabled = ${enabled}`,
      },
    },
    { removeSections: ['mcp_servers.shadcn'] },
  );
  assert.equal(stripped, '[mcp_servers.context7]\nenabled = false\n');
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

  const manifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'core', 'templates', 'mcp.manifest.json'), 'utf8'));
  assert.deepEqual(manifest.memoryDecisions.subagentEnabledTools, ['search_nodes', 'open_nodes']);

  const doctorNames = new Set(DOCTOR_TOOLS.map((t) => t.name));
  assert.ok(doctorNames.has('tokei'));
  assert.ok(doctorNames.has('biome'));
  assert.ok(doctorNames.has('oxlint'));

  const memGcParsed = parseCliArgs(['memory-gc', '--apply', '--file', 'C:\\mem.jsonl']);
  assert.equal(memGcParsed.command, 'memory-gc');
  assert.equal(memGcParsed.flags.apply, true);
  assert.equal(memGcParsed.flags.file, 'C:\\mem.jsonl');
});

test('Windows User PATH registration helper is idempotent, respects dry-run, and uses mock reg runner without touching HKCU', () => {
  const regQueryOut = '\r\nHKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    C:\\Tools;%USERPROFILE%\\.dotnet\\tools\r\n';
  const parsed = parseRegQueryPathOutput(regQueryOut);
  assert.equal(parsed.type, 'REG_EXPAND_SZ');
  assert.equal(parsed.value, 'C:\\Tools;%USERPROFILE%\\.dotnet\\tools');

  const added = computeUserPathUpdate(parsed.value, 'C:\\Users\\Pedro\\agent-kit\\bin');
  assert.equal(added.changed, true);
  assert.equal(added.nextPath, 'C:\\Tools;%USERPROFILE%\\.dotnet\\tools;C:\\Users\\Pedro\\agent-kit\\bin');

  const already = computeUserPathUpdate(added.nextPath, 'c:\\users\\pedro\\agent-kit\\bin\\');
  assert.equal(already.changed, false);

  const calls = [];
  const mockReg = (args) => {
    calls.push(args);
    if (args[0] === 'query') return { status: 0, stdout: regQueryOut, stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  const ctx = { repoRoot: REPO_ROOT, homeDir: os.tmpdir() };

  const dry = ensureBinInUserPath(ctx, { dryRun: true, apply: true, regRunner: mockReg, platform: 'win32' });
  assert.equal(dry.status, 'would-add');
  assert.equal(calls.length, 1);

  const applied = ensureBinInUserPath(ctx, { dryRun: false, apply: true, regRunner: mockReg, platform: 'win32' });
  assert.equal(applied.status, 'updated');
  assert.equal(calls.length, 3);
  assert.equal(calls[2][0], 'add');
  assert.ok(calls[2].includes('REG_EXPAND_SZ'));

  // Fail-closed when reg query errors, exits with unexpected status, or returns unparseable stdout
  const failError = ensureBinInUserPath(ctx, {
    dryRun: false,
    apply: true,
    regRunner: () => ({ status: null, error: new Error('ETIMEDOUT'), stdout: '', stderr: '' }),
    platform: 'win32',
  });
  assert.equal(failError.status, 'skipped');

  let addCalledOnBadFmt = false;
  const failFormat = ensureBinInUserPath(ctx, {
    dryRun: false,
    apply: true,
    regRunner: (args) => {
      if (args[0] === 'add') addCalledOnBadFmt = true;
      return { status: 0, stdout: 'UNEXPECTED OUTPUT', stderr: '' };
    },
    platform: 'win32',
  });
  assert.equal(failFormat.status, 'skipped');
  assert.equal(addCalledOnBadFmt, false);

  // When Path is missing (status 1) and HKCU\Environment is readable (status 0), safely initialize Path
  const initCalls = [];
  const initRes = ensureBinInUserPath(ctx, {
    dryRun: false,
    apply: true,
    regRunner: (args) => {
      initCalls.push(args);
      if (args[0] === 'query' && args.includes('/v')) return { status: 1, stdout: '', stderr: 'not found' };
      if (args[0] === 'query') return { status: 0, stdout: 'HKEY_CURRENT_USER\\Environment\n', stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
    platform: 'win32',
  });
  assert.equal(initRes.status, 'updated');
  assert.equal(initCalls.length, 3);
  assert.equal(initCalls[2][0], 'add');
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

test('detectInstalledHarnesses detects only harnesses present in homeDir or envPath', (t) => {
  const home = makeTempHome(t);
  const binDir = path.join(home, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const ctx = resolveRuntimeContext({ repoRoot: REPO_ROOT, homeDir: home, env: {}, dotEnv: {} });

  // Empty home and empty PATH -> none installed
  const none = detectInstalledHarnesses(ctx, { envPath: '' });
  assert.deepEqual(
    none.map((h) => ({ name: h.name, installed: h.installed })),
    [
      { name: 'antigravity', installed: false },
      { name: 'codex', installed: false },
      { name: 'claude', installed: false },
    ],
  );

  // Only ~/.gemini present
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  const onlyAntigravity = detectInstalledHarnesses(ctx, { envPath: '' });
  assert.equal(onlyAntigravity.find((h) => h.name === 'antigravity')?.installed, true);
  assert.equal(onlyAntigravity.find((h) => h.name === 'antigravity')?.path, path.join(home, '.gemini'));
  assert.equal(onlyAntigravity.find((h) => h.name === 'codex')?.installed, false);
  assert.equal(onlyAntigravity.find((h) => h.name === 'claude')?.installed, false);

  // ~/.claude.json present without ~/.claude dir + codex executable in envPath
  fs.writeFileSync(path.join(home, '.claude.json'), '{}', 'utf8');
  const codexExe = path.join(binDir, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  fs.writeFileSync(codexExe, '@echo off\n', 'utf8');
  const withBinAndClaudeJson = detectInstalledHarnesses(ctx, { envPath: binDir });
  assert.equal(withBinAndClaudeJson.find((h) => h.name === 'antigravity')?.installed, true);
  assert.equal(withBinAndClaudeJson.find((h) => h.name === 'codex')?.installed, true);
  assert.equal(withBinAndClaudeJson.find((h) => h.name === 'codex')?.path, codexExe);
  assert.equal(withBinAndClaudeJson.find((h) => h.name === 'claude')?.installed, true);
  assert.equal(withBinAndClaudeJson.find((h) => h.name === 'claude')?.path, path.join(home, '.claude.json'));

  // agy executable in envPath detects antigravity even without ~/.gemini
  const freshHome = makeTempHome(t);
  const agyBin = path.join(freshHome, 'bin');
  fs.mkdirSync(agyBin, { recursive: true });
  const agyExe = path.join(agyBin, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  fs.writeFileSync(agyExe, '@echo off\n', 'utf8');
  const freshCtx = resolveRuntimeContext({ repoRoot: REPO_ROOT, homeDir: freshHome, env: {}, dotEnv: {} });
  const byAgy = detectInstalledHarnesses(freshCtx, { envPath: agyBin });
  assert.equal(byAgy.find((h) => h.name === 'antigravity')?.installed, true);
  assert.equal(byAgy.find((h) => h.name === 'antigravity')?.path, agyExe);
  assert.equal(byAgy.find((h) => h.name === 'codex')?.installed, false);
  assert.equal(byAgy.find((h) => h.name === 'claude')?.installed, false);
});

test('resolveHarnesses and runInstall auto-detect installed harnesses by default, respect --all/--harness, and throw when none detected', (t) => {
  const emptyHome = makeTempHome(t);
  const emptyCtx = resolveRuntimeContext({
    repoRoot: REPO_ROOT,
    homeDir: emptyHome,
    env: {},
    dotEnv: { CONTEXT7_API_KEY: 'dummy-ctx7-key' },
  });

  assert.throws(
    () => resolveHarnesses({ harnesses: [], all: false }, emptyCtx),
    /--all[\s\S]*--harness/,
  );
  assert.throws(
    () => runInstall(emptyCtx, { harnesses: [], all: false, dryRun: false, noBackup: true }),
    /--all[\s\S]*--harness/,
  );

  // Explicit --harness works even when nothing is pre-installed
  assert.deepEqual(resolveHarnesses({ harnesses: ['claude'], all: false }, emptyCtx), ['claude']);
  assert.throws(() => resolveHarnesses({ harnesses: ['unknown'], all: false }, emptyCtx), /Invalid harness/);

  // Only ~/.gemini present: default install touches only antigravity and does NOT create .codex or .claude
  const home = makeTempHome(t);
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  const ctx = resolveRuntimeContext({
    repoRoot: REPO_ROOT,
    homeDir: home,
    env: {},
    dotEnv: { CONTEXT7_API_KEY: 'dummy-ctx7-key' },
  });

  const autoReports = runInstall(ctx, { harnesses: [], all: false, dryRun: false, noBackup: true });
  assert.deepEqual(autoReports.map((r) => r.harness), ['antigravity']);
  assert.ok(fs.existsSync(path.join(home, '.gemini', 'config', 'mcp_config.json')));
  assert.equal(fs.existsSync(path.join(home, '.codex')), false);
  assert.equal(fs.existsSync(path.join(home, '.claude')), false);
  assert.equal(fs.existsSync(path.join(home, '.claude.json')), false);

  // --all installs all 3 harnesses
  const allReports = runInstall(ctx, { harnesses: [], all: true, dryRun: false, noBackup: true });
  assert.deepEqual(allReports.map((r) => r.harness), ['antigravity', 'codex', 'claude']);
  assert.ok(fs.existsSync(path.join(home, '.codex', 'config.toml')));
  assert.ok(fs.existsSync(path.join(home, '.claude', 'settings.json')));
  assert.ok(fs.existsSync(path.join(home, '.claude.json')));
});

test('runDoctor includes harnessChecks accurately for isolated homeDir and PATH', (t) => {
  const home = makeTempHome(t);
  const fakeBin = path.join(home, 'fake-bin');
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  const codexExe = path.join(fakeBin, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  fs.writeFileSync(codexExe, '@echo off\n', 'utf8');

  const ctx = resolveRuntimeContext({
    repoRoot: REPO_ROOT,
    homeDir: home,
    env: { PATH: fakeBin },
    dotEnv: {},
  });

  const doc = runDoctor(ctx, { bootstrap: false });
  assert.ok(Array.isArray(doc.harnessChecks));
  assert.deepEqual(
    doc.harnessChecks.map((h) => ({ name: h.name, ok: h.ok, path: h.path })),
    [
      { name: 'antigravity', ok: true, path: path.join(home, '.gemini') },
      { name: 'codex', ok: true, path: codexExe },
      { name: 'claude', ok: false, path: null },
    ],
  );
});
