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
  DOCTOR_TOOLS,
  computeUserPathUpdate,
  ensureBinInUserPath,
  parseCliArgs,
  parseRegQueryPathOutput,
  runDoctor,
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

test('antigravity adapter merges mcp_config.json, isolates design.md, scopes skills & codebase-memory-mcp, and is idempotent', (t) => {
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
  assert.deepEqual(mcpCfg.mcpServers['codebase-memory-mcp'].enabledTools, ['get_architecture', 'search_graph']);

  const designMd = fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'design', 'agents', 'design.md'), 'utf8');
  assert.ok(designMd.includes('inheritMcp: false'));
  assert.ok(!designMd.includes('codebase-memory-mcp'));
  assert.ok(designMd.includes('name: shadcn'));
  assert.ok(designMd.includes('Bearer dummy-ctx7-key'));
  assert.ok(designMd.includes(JSON.stringify(path.join(home, '.agent-memory', 'memory-decisions.jsonl'))));
  assert.ok(!designMd.includes('.gemini\\config\\memory-decisions.jsonl'));
  assert.ok(designMd.includes('hooks:\n  - ./hooks.json'));
  assert.ok(designMd.includes('enabledTools: [search_nodes, open_nodes]'));
  assert.ok(!designMd.includes('read_graph'));

  const designHooksJson = JSON.parse(
    fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'design', 'agents', 'hooks.json'), 'utf8'),
  );
  assert.equal(
    designHooksJson['design-session-snapshot'].SessionStart[0].command,
    'node ./hooks/design_session_start.mjs',
  );
  assert.ok(
    fs.existsSync(path.join(geminiConfigDir, 'plugins', 'design', 'agents', 'hooks', 'design_session_start.mjs')),
  );

  const devMd = fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'dev', 'agents', 'dev.md'), 'utf8');
  assert.ok(devMd.includes('invoke_subagent'));
  assert.ok(devMd.includes('Tier 2 — Low Risk'));
  assert.ok(devMd.includes('Tier 3 — High Risk'));
  assert.ok(devMd.includes('`dev` never spawns `reviewer` directly'));
  assert.ok(devMd.includes('Handoff Packet'));
  assert.ok(!devMd.includes('Do not invoke an in-chat reviewer'));
  assert.equal(devMd.match(/Tier 1 — Trivial/g)?.length, 1);
  assert.equal(devMd.match(/Tier 2 — Low Risk/g)?.length, 1);
  assert.equal(devMd.match(/Tier 3 — High Risk/g)?.length, 1);
  assert.ok(devMd.includes('enabledTools: [trace_path, search_graph, get_code_snippet, detect_changes, get_architecture]'));
  assert.ok(devMd.includes('enabledTools: [search_nodes, open_nodes]'));
  assert.ok(!devMd.split('---')[1].includes('read_graph'));

  assert.ok(designMd.includes('skills:\n  - ./skills'));
  assert.ok(!designMd.includes('### 1. Figma'));
  assert.ok(!designMd.includes('### 4. Toolcraft'));
  assert.ok(!designMd.includes('composeToolcraftApp'));
  assert.ok(!designMd.includes('defineToolcraft'));

  const reviewerMd = fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'reviewer', 'agents', 'reviewer.md'), 'utf8');
  assert.ok(reviewerMd.includes('enabledTools: [trace_path, search_graph, get_code_snippet, detect_changes, get_architecture]'));
  assert.ok(reviewerMd.includes('enabledTools: [search_nodes, open_nodes]'));
  assert.ok(!reviewerMd.split('---')[1].includes('read_graph'));

  // Plugin skills strictly scoped; ~/.agents/skills cleaned of agent-kit links while preserving user skills
  const devSkills = fs.readdirSync(path.join(geminiConfigDir, 'plugins', 'dev', 'agents', 'skills')).sort();
  assert.deepEqual(devSkills, ['ast-grep', 'beads', 'lsp-cli', 'opengrep', 'perf-bench', 'postgres-cli', 'trivy']);
  assert.ok(fs.existsSync(path.join(geminiConfigDir, 'plugins', 'dev', 'agents', 'skills', 'trivy', 'SKILL.md')));
  assert.equal(fs.existsSync(path.join(geminiConfigDir, 'plugins', 'dev', 'agents', 'skills', 'pr-review')), false);
  assert.equal(fs.existsSync(path.join(geminiConfigDir, 'plugins', 'dev', 'agents', 'skills', 'figma')), false);
  assert.equal(fs.existsSync(path.join(geminiConfigDir, 'plugins', 'dev', 'agents', 'skills', 'toolcraft')), false);
  assert.equal(fs.existsSync(path.join(geminiConfigDir, 'plugins', 'dev', 'agents', 'skills', 'ui-audit')), false);

  const reviewerSkills = fs.readdirSync(path.join(geminiConfigDir, 'plugins', 'reviewer', 'agents', 'skills')).sort();
  assert.deepEqual(reviewerSkills, ['pr-review']);
  assert.ok(fs.existsSync(path.join(geminiConfigDir, 'plugins', 'reviewer', 'agents', 'skills', 'pr-review', 'SKILL.md')));
  assert.equal(fs.existsSync(path.join(geminiConfigDir, 'plugins', 'reviewer', 'agents', 'skills', 'ui-audit')), false);

  const designSkills = fs.readdirSync(path.join(geminiConfigDir, 'plugins', 'design', 'agents', 'skills')).sort();
  assert.deepEqual(designSkills, ['figma', 'toolcraft', 'ui-audit']);
  assert.ok(fs.existsSync(path.join(geminiConfigDir, 'plugins', 'design', 'agents', 'skills', 'figma', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(geminiConfigDir, 'plugins', 'design', 'agents', 'skills', 'toolcraft', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(geminiConfigDir, 'plugins', 'design', 'agents', 'skills', 'ui-audit', 'SKILL.md')));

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
  const designToml = fs.readFileSync(path.join(codexDir, 'agents', 'design.toml'), 'utf8');
  assert.ok(!designToml.includes('codebase-memory-mcp'));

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
  assert.deepEqual(claudeJson.mcpServers['codebase-memory-mcp'].enabledTools, ['get_architecture', 'search_graph']);

  const reviewerMd = fs.readFileSync(path.join(claudeDir, 'agents', 'reviewer.md'), 'utf8');
  assert.ok(reviewerMd.includes('disallowedTools: Edit, Write'));
  assert.ok(reviewerMd.includes('Skill'));
  const claudeDesignMd = fs.readFileSync(path.join(claudeDir, 'agents', 'design.md'), 'utf8');
  assert.ok(claudeDesignMd.includes('Skill'));
  assert.ok(!claudeDesignMd.includes('composeToolcraftApp'));
  assert.ok(!claudeDesignMd.includes('### 1. Figma'));
  assert.ok(fs.existsSync(path.join(claudeDir, 'skills', 'beads', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(claudeDir, 'skills', 'figma', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(claudeDir, 'skills', 'toolcraft', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(claudeDir, 'skills', 'ui-audit', 'SKILL.md')));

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
