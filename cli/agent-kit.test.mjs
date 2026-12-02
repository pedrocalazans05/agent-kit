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
  buildDoctorSearchPath,
  buildUpdateForwardArgs,
  buildWingetInstallArgs,
  computeUserPathUpdate,
  DOCTOR_TOOLS,
  detectInstalledHarnesses,
  ensureBinInUserPath,
  ensureKitUserEnvVars,
  ensureSystemOneInstalled,
  ensureUserEnvVar,
  parseCliArgs,
  parseRegQueryPathOutput,
  resolveHarnesses,
  runDoctor,
  runInstall,
} from './agent-kit.mjs';
import { getEnvVar, parseDotEnv, resolveRuntimeContext } from './lib/env.mjs';
import { ensureDirLink, mergeTomlSections, syncManagedBlock, writeJsonMerged, writeTextIfChanged } from './lib/fs-safe.mjs';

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
export OPENGREP_RULES_DIR='C:\\custom\\rules'
EMPTY=
`);
  assert.equal(parsed.CONTEXT7_API_KEY, 'test-key-123');
  assert.equal(parsed.OPENGREP_RULES_DIR, 'C:\\custom\\rules');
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

test('antigravity adapter wires global skills/hooks/Context7, cleans zombie links/rules/MCPs, and is idempotent', (t) => {
  const home = makeTempHome(t);
  const geminiConfigDir = path.join(home, '.gemini', 'config');
  const agentsSkillsDir = path.join(home, '.agents', 'skills');
  fs.mkdirSync(geminiConfigDir, { recursive: true });
  fs.writeFileSync(
    path.join(geminiConfigDir, 'mcp_config.json'),
    JSON.stringify({
      customKey: 'keep-me',
      mcpServers: {
        other: { command: 'echo' },
        'codebase-memory-mcp': { command: 'old' },
        'memory-decisions': { command: 'old' },
      },
    }, null, 2),
  );
  fs.writeFileSync(
    path.join(geminiConfigDir, 'hooks.json'),
    JSON.stringify({
      'dev-session-snapshot': { SessionStart: [{ type: 'command', command: 'old' }] },
      'dev-stop-hygiene': { Stop: [{ type: 'command', command: 'old' }] },
      'user-custom-hook': { PreToolUse: [] },
    }, null, 2),
  );

  // Pre-seed obsolete rules
  const rulesDir = path.join(geminiConfigDir, 'rules');
  fs.mkdirSync(rulesDir, { recursive: true });
  for (const oldRule of ['dev-issues.md', 'dev-reviewer.md', 'dev-tooling.md', 'memory-routing.md']) {
    fs.writeFileSync(path.join(rulesDir, oldRule), '# old', 'utf8');
  }

  // Pre-seed ~/.agents/skills with a user-owned skill AND a legacy owned skill link
  const userSkillDir = path.join(agentsSkillsDir, 'my-custom-skill');
  fs.mkdirSync(userSkillDir, { recursive: true });
  fs.writeFileSync(path.join(userSkillDir, 'SKILL.md'), 'user skill', 'utf8');
  ensureDirLink(path.join(REPO_ROOT, 'core', 'skills', 'trivy'), path.join(agentsSkillsDir, 'beads'));

  // Pre-seed legacy design plugin & zombie per-plugin hooks/scripts/skills links
  const legacyDesignAgentsDir = path.join(geminiConfigDir, 'plugins', 'design', 'agents');
  fs.mkdirSync(legacyDesignAgentsDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDesignAgentsDir, 'design.md'), 'legacy design agent', 'utf8');
  ensureDirLink(path.join(REPO_ROOT, 'core', 'hooks'), path.join(legacyDesignAgentsDir, 'hooks'));
  const legacyPluginDataDir = path.join(home, '.gemini', 'antigravity', 'plugin_data', 'design');
  fs.mkdirSync(legacyPluginDataDir, { recursive: true });
  fs.writeFileSync(path.join(legacyPluginDataDir, 'cache.json'), '{}', 'utf8');

  const devAgentsDir = path.join(geminiConfigDir, 'plugins', 'dev', 'agents');
  ensureDirLink(path.join(REPO_ROOT, 'core', 'hooks'), path.join(devAgentsDir, 'hooks'));
  ensureDirLink(path.join(REPO_ROOT, 'core', 'scripts'), path.join(devAgentsDir, 'scripts'));
  fs.writeFileSync(path.join(devAgentsDir, 'hooks.json'), '{}', 'utf8');
  ensureDirLink(path.join(REPO_ROOT, 'core', 'skills', 'trivy'), path.join(devAgentsDir, 'skills', 'trivy'));
  fs.mkdirSync(path.join(devAgentsDir, 'skills', 'trivy.bak.2026-12-01T13-47-51Z'), { recursive: true });
  const revAgentsDir = path.join(geminiConfigDir, 'plugins', 'reviewer', 'agents');
  ensureDirLink(path.join(REPO_ROOT, 'core', 'skills', 'pr-review'), path.join(revAgentsDir, 'skills', 'pr-review'));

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
  assert.ok(fs.existsSync(path.join(rulesDir, 'dev-issues.md')));

  const first = installAntigravity(ctx, { geminiConfigDir, agentsSkillsDir, timestamp: '2026-12-01T00-00-00Z' });
  assert.equal(first.warnings.length, 0);
  assert.equal(fs.existsSync(path.join(geminiConfigDir, 'plugins', 'design')), false);
  assert.equal(fs.existsSync(legacyPluginDataDir), false);
  assert.equal(fs.existsSync(path.join(devAgentsDir, 'hooks')), false);
  assert.equal(fs.existsSync(path.join(devAgentsDir, 'scripts')), false);
  assert.equal(fs.existsSync(path.join(devAgentsDir, 'hooks.json')), false);
  assert.equal(fs.existsSync(path.join(devAgentsDir, 'skills')), false);
  assert.equal(fs.existsSync(path.join(revAgentsDir, 'skills')), false);
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'core', 'hooks', 'session_start.mjs')));

  // Rules updated & obsolete rules removed
  for (const oldRule of ['dev-issues.md', 'dev-reviewer.md', 'dev-tooling.md', 'memory-routing.md']) {
    assert.equal(fs.existsSync(path.join(rulesDir, oldRule)), false);
  }
  assert.ok(fs.existsSync(path.join(rulesDir, 'review-gate.md')));
  assert.ok(fs.existsSync(path.join(rulesDir, 'tooling.md')));

  // mcp_config.json has context7, strips legacy memory MCPs, preserves other
  const mcpCfg = JSON.parse(fs.readFileSync(path.join(geminiConfigDir, 'mcp_config.json'), 'utf8'));
  assert.equal(mcpCfg.customKey, 'keep-me');
  assert.deepEqual(mcpCfg.mcpServers.other, { command: 'echo' });
  assert.equal(mcpCfg.mcpServers['codebase-memory-mcp'], undefined);
  assert.equal(mcpCfg.mcpServers['memory-decisions'], undefined);
  assert.equal(mcpCfg.mcpServers.context7.serverUrl, 'https://mcp.context7.com/mcp');
  assert.equal(mcpCfg.mcpServers.context7.headers.Authorization, 'Bearer dummy-ctx7-key');

  // Global hooks.json wired to SessionStart, obsolete blocks stripped, user hooks kept
  const globalHooks = JSON.parse(fs.readFileSync(path.join(geminiConfigDir, 'hooks.json'), 'utf8'));
  assert.equal(globalHooks['dev-session-snapshot'], undefined);
  assert.equal(globalHooks['dev-stop-hygiene'], undefined);
  assert.deepEqual(globalHooks['user-custom-hook'], { PreToolUse: [] });
  assert.match(globalHooks['agent-kit-session-snapshot'].SessionStart[0].command, /core\/hooks\/session_start\.mjs/);

  const devManifest = JSON.parse(fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'dev', 'plugin.json'), 'utf8'));
  assert.equal(devManifest.name, 'dev');
  assert.equal(devManifest.version, '2.0.0');

  const reviewerManifest = JSON.parse(fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'reviewer', 'plugin.json'), 'utf8'));
  assert.equal(reviewerManifest.name, 'reviewer');
  assert.equal(reviewerManifest.version, '2.0.0');

  const devMd = fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'dev', 'agents', 'dev.md'), 'utf8');
  const devBody = devMd.split('---').slice(2).join('---');
  assert.ok(devMd.includes('Bearer dummy-ctx7-key'));
  assert.ok(!devMd.includes('codebase-memory-mcp'));
  assert.ok(!devMd.includes('memory-decisions'));
  assert.ok(!devMd.includes('./skills'));
  assert.ok(!devMd.includes('./hooks.json'));
  assert.ok(!devBody.includes('invoke_subagent'));

  const reviewerMd = fs.readFileSync(path.join(geminiConfigDir, 'plugins', 'reviewer', 'agents', 'reviewer.md'), 'utf8');
  assert.ok(reviewerMd.includes('Bearer dummy-ctx7-key'));
  assert.ok(!reviewerMd.includes('codebase-memory-mcp'));
  assert.ok(!reviewerMd.includes('memory-decisions'));
  assert.ok(!reviewerMd.includes('./skills'));

  // 5 skills exposed globally in ~/.agents/skills/*, legacy beads removed, user skill preserved
  assert.equal(fs.existsSync(path.join(agentsSkillsDir, 'beads')), false);
  for (const s of ['ast-grep', 'lsp-cli', 'opengrep', 'pr-review', 'trivy']) {
    assert.ok(fs.existsSync(path.join(agentsSkillsDir, s, 'SKILL.md')), `Missing global skill: ${s}`);
  }
  assert.equal(fs.readFileSync(path.join(userSkillDir, 'SKILL.md'), 'utf8'), 'user skill');

  const second = installAntigravity(ctx, { geminiConfigDir, agentsSkillsDir });
  assert.ok(second.results.every((r) => r.status === 'unchanged'));
});

test('antigravity adapter replaces ~/.agents/skills direct junction to core/skills with per-skill links', (t) => {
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
  assert.equal(fs.lstatSync(agentsSkillsDir).isSymbolicLink(), false);
  assert.ok(fs.existsSync(path.join(agentsSkillsDir, 'trivy', 'SKILL.md')));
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

[mcp_servers.codebase-memory-mcp]
command = "old"

[mcp_servers.memory-decisions]
command = "old"
`,
  );
  fs.writeFileSync(path.join(codexDir, 'hooks.json'), JSON.stringify({
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: 'echo user-codex-start' }] }],
      SubagentStart: [{ matcher: '^dev$', hooks: [{ type: 'command', command: `node "${path.join(REPO_ROOT, 'core', 'hooks', 'codex.mjs').replace(/\\/g, '/')}"` }] }],
      SubagentStop: [
        { matcher: '^dev$', hooks: [{ type: 'command', command: 'node "C:/old/agent-kit/core/hooks/codex.mjs"' }] },
        { matcher: '^custom$', hooks: [{ type: 'command', command: 'echo user-subagent-stop' }] },
      ],
    },
  }));
  fs.writeFileSync(path.join(codexDir, 'AGENTS.md'), '# User Custom Header\n\nKeep this.\n');
  const legacyDesignToml = path.join(codexDir, 'agents', 'design.toml');
  const legacyDesignCfg = path.join(codexDir, 'design.config.toml');
  fs.writeFileSync(legacyDesignToml, 'name = "design"\n', 'utf8');
  fs.writeFileSync(legacyDesignCfg, '# legacy\n', 'utf8');

  // Pre-seed ~/.codex/skills/.system and legacy agent-kit-owned skill links
  const systemSkillDir = path.join(codexDir, 'skills', '.system');
  fs.mkdirSync(systemSkillDir, { recursive: true });
  fs.writeFileSync(path.join(systemSkillDir, 'system.txt'), 'keep-system-dir', 'utf8');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  for (const legacySkill of ['figma', 'toolcraft', 'ui-audit', 'beads']) {
    fs.symlinkSync(
      path.join(REPO_ROOT, 'core', 'skills', 'trivy'),
      path.join(codexDir, 'skills', legacySkill),
      linkType,
    );
  }

  const ctx = resolveRuntimeContext({ repoRoot: REPO_ROOT, homeDir: home, env: {}, dotEnv: {} });

  // Dry-run must report removals without deleting files or stripping config.toml
  const dry = installCodex(ctx, { codexDir, dryRun: true });
  assert.ok(dry.results.some((r) => r.status === 'removed' && r.path === legacyDesignToml));
  assert.ok(dry.results.some((r) => r.status === 'removed' && r.path === legacyDesignCfg));
  for (const legacySkill of ['figma', 'toolcraft', 'ui-audit', 'beads']) {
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
  for (const legacySkill of ['figma', 'toolcraft', 'ui-audit', 'beads']) {
    assert.throws(() => fs.lstatSync(path.join(codexDir, 'skills', legacySkill)));
  }

  const expectedCoreSkills = fs
    .readdirSync(path.join(REPO_ROOT, 'core', 'skills'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  assert.deepEqual(expectedCoreSkills, ['ast-grep', 'lsp-cli', 'opengrep', 'pr-review', 'trivy']);
  for (const skill of expectedCoreSkills) {
    assert.ok(fs.existsSync(path.join(codexDir, 'skills', skill, 'SKILL.md')), `Missing linked Codex skill: ${skill}`);
  }
  assert.equal(fs.readFileSync(path.join(systemSkillDir, 'system.txt'), 'utf8'), 'keep-system-dir');

  const toml = fs.readFileSync(path.join(codexDir, 'config.toml'), 'utf8');
  assert.ok(toml.includes('model = "gpt-6.2-sol"'));
  assert.ok(toml.includes('[marketplaces.openai-bundled]'));
  assert.ok(toml.includes('[desktop]'));
  assert.ok(toml.includes('[windows]'));
  assert.ok(toml.includes('[hooks.state]'));
  assert.equal(toml.includes('[mcp_servers.shadcn]'), false);
  assert.equal(toml.includes('[mcp_servers.codebase-memory-mcp]'), false);
  assert.equal(toml.includes('[mcp_servers.memory-decisions]'), false);
  assert.match(toml, /\[mcp_servers\.context7\][\s\S]*enabled = true/);

  const devToml = fs.readFileSync(path.join(codexDir, 'agents', 'dev.toml'), 'utf8');
  assert.ok(devToml.includes('[mcp_servers.context7]'));
  assert.ok(devToml.includes('bearer_token_env_var = "CONTEXT7_API_KEY"'));
  assert.equal(devToml.includes('codebase-memory-mcp'), false);
  assert.equal(devToml.includes('memory-decisions'), false);
  const reviewerToml = fs.readFileSync(path.join(codexDir, 'agents', 'reviewer.toml'), 'utf8');
  assert.ok(reviewerToml.includes('[mcp_servers.context7]'));
  assert.ok(reviewerToml.includes('bearer_token_env_var = "CONTEXT7_API_KEY"'));
  assert.equal(reviewerToml.includes('codebase-memory-mcp'), false);
  assert.equal(reviewerToml.includes('memory-decisions'), false);

  const agentsMd = fs.readFileSync(path.join(codexDir, 'AGENTS.md'), 'utf8');
  assert.ok(agentsMd.startsWith('# User Custom Header\n\nKeep this.'));
  assert.ok(agentsMd.includes('<!-- agent-kit:start -->'));
  assert.ok(agentsMd.includes('<!-- agent-kit:end -->'));

  const hooksJson = JSON.parse(fs.readFileSync(path.join(codexDir, 'hooks.json'), 'utf8'));
  assert.equal(hooksJson.hooks.SubagentStart, undefined);
  assert.deepEqual(hooksJson.hooks.SubagentStop, [
    { matcher: '^custom$', hooks: [{ type: 'command', command: 'echo user-subagent-stop' }] },
  ]);
  assert.equal(hooksJson.hooks.SessionStart.length, 2);
  assert.equal(hooksJson.hooks.SessionStart[0].hooks[0].command, 'echo user-codex-start');
  assert.match(hooksJson.hooks.SessionStart[1].hooks[0].command, /core\/hooks\/codex\.mjs/);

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
      hooks: {
        SessionStart: [{ hooks: [{ type: 'command', command: 'echo user-claude-start' }] }],
        Stop: [
          { hooks: [{ type: 'command', command: 'node "C:/old/agent-kit/core/hooks/stop_hygiene.mjs"' }] },
          { hooks: [{ type: 'command', command: 'echo user-claude-stop' }] },
        ],
      },
    }, null, 2),
  );
  fs.writeFileSync(
    claudeJsonPath,
    JSON.stringify({
      machineID: 'abc-123',
      firstStartTime: '2026-01-01',
      mcpServers: {
        'codebase-memory-mcp': { command: 'old' },
        'memory-decisions': { command: 'old' },
      },
    }, null, 2),
  );

  // Pre-seed legacy design agent + agent-kit-owned skill links
  const legacyDesignMd = path.join(claudeDir, 'agents', 'design.md');
  fs.writeFileSync(legacyDesignMd, '# legacy design', 'utf8');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  for (const legacySkill of ['figma', 'toolcraft', 'ui-audit', 'beads']) {
    fs.symlinkSync(
      path.join(REPO_ROOT, 'core', 'skills', 'trivy'),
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
  for (const legacySkill of ['figma', 'toolcraft', 'ui-audit', 'beads']) {
    const linkPath = path.join(claudeDir, 'skills', legacySkill);
    assert.ok(dry.results.some((r) => r.status === 'removed' && r.path === linkPath));
    assert.ok(fs.lstatSync(linkPath).isSymbolicLink());
  }
  assert.ok(fs.existsSync(legacyDesignMd));

  const first = installClaude(ctx, { claudeDir, claudeJsonPath, timestamp: '2026-12-01T00-00-00Z' });
  assert.ok(first.results.some((r) => r.status === 'removed' && r.path === legacyDesignMd));
  assert.equal(fs.existsSync(legacyDesignMd), false);
  for (const legacySkill of ['figma', 'toolcraft', 'ui-audit', 'beads']) {
    assert.throws(() => fs.lstatSync(path.join(claudeDir, 'skills', legacySkill)));
  }

  const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
  assert.equal(settings.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:31415');
  assert.equal(settings.env.ANTHROPIC_AUTH_TOKEN, 'keep-local-token');
  assert.equal(settings.enableWorkflows, true);
  assert.equal(settings.hooks.SessionStart.length, 2);
  assert.equal(settings.hooks.SessionStart[0].hooks[0].command, 'echo user-claude-start');
  assert.match(settings.hooks.SessionStart[1].hooks[0].command, /core\/hooks\/session_start\.mjs/);
  assert.deepEqual(settings.hooks.Stop, [
    { hooks: [{ type: 'command', command: 'echo user-claude-stop' }] },
  ]);

  const claudeJson = JSON.parse(fs.readFileSync(claudeJsonPath, 'utf8'));
  assert.equal(claudeJson.machineID, 'abc-123');
  assert.equal(claudeJson.mcpServers.context7.headers.Authorization, 'Bearer dummy-ctx7-key');
  assert.equal(claudeJson.mcpServers['codebase-memory-mcp'], undefined);
  assert.equal(claudeJson.mcpServers['memory-decisions'], undefined);

  const reviewerMd = fs.readFileSync(path.join(claudeDir, 'agents', 'reviewer.md'), 'utf8');
  assert.ok(reviewerMd.includes('disallowedTools: Edit, Write'));
  assert.ok(reviewerMd.includes('Skill'));
  assert.ok(fs.existsSync(path.join(claudeDir, 'skills', 'pr-review', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(claudeDir, 'skills', 'trivy', 'SKILL.md')));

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
  assert.equal(manifest.version, 2);
  assert.deepEqual(Object.keys(manifest.servers), ['context7']);
  assert.deepEqual(manifest.servers.context7.roles, ['main', 'dev', 'reviewer']);
  assert.equal(manifest.servers.context7.defaultEnabled, true);

  const doctorNames = new Set(DOCTOR_TOOLS.map((t) => t.name));
  assert.ok(doctorNames.has('tokei'));
  assert.ok(doctorNames.has('biome'));
  assert.ok(doctorNames.has('oxlint'));
  assert.equal(doctorNames.has('bd'), false);
  assert.equal(doctorNames.has('codebase-memory-mcp'), false);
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

test('ensureSystemOneInstalled is opt-in (--with-system-one), preserved across update re-exec, and supports dry-run/clone/pull', (t) => {
  const parsedDefault = parseCliArgs(['install', '--harness', 'antigravity']);
  assert.equal(parsedDefault.flags.withSystemOne, false);
  assert.equal(buildUpdateForwardArgs(parsedDefault.flags).includes('--with-system-one'), false);

  const parsedOptIn = parseCliArgs(['update', '--harness', 'antigravity', '--with-system-one']);
  assert.equal(parsedOptIn.flags.withSystemOne, true);
  assert.ok(buildUpdateForwardArgs(parsedOptIn.flags).includes('--with-system-one'));

  const home = makeTempHome(t);
  const ctx = resolveRuntimeContext({ repoRoot: REPO_ROOT, homeDir: home, env: {}, dotEnv: {} });
  const targetDir = path.join(home, 'system-one');

  // Default (opt-in omitted) must skip without running anything
  let defaultRunnerCalled = false;
  const skippedDefault = ensureSystemOneInstalled(ctx, {
    installDir: targetDir,
    platform: 'win32',
    runner: () => {
      defaultRunnerCalled = true;
      return { status: 0 };
    },
  });
  assert.equal(skippedDefault.status, 'skipped');
  assert.equal(defaultRunnerCalled, false);

  // Non-Windows skip even with --with-system-one
  const nonWin = ensureSystemOneInstalled(ctx, { withSystemOne: true, installDir: targetDir, platform: 'linux' });
  assert.equal(nonWin.status, 'skipped');

  // Default targetDir resolves alongside agent-kit (sibling folder) when S1_HOME is unset
  const defaultDry = ensureSystemOneInstalled(ctx, {
    withSystemOne: true,
    dryRun: true,
    platform: 'win32',
    runner: () => ({ status: 0 }),
  });
  assert.equal(defaultDry.installDir, path.join(path.dirname(REPO_ROOT), 'system-one'));

  // Dry-run when directory does not exist yet
  const dry = ensureSystemOneInstalled(ctx, {
    withSystemOne: true,
    dryRun: true,
    installDir: targetDir,
    platform: 'win32',
    runner: () => ({ status: 0 }),
  });
  assert.equal(dry.status, 'would-install');
  assert.equal(dry.actions.length, 2);
  assert.match(dry.actions[0], /^git clone /);
  assert.match(dry.actions[1], /install\.ps1$/);

  // Clone + install.ps1
  const calls = [];
  const fakeCloneRunner = (cmd, args) => {
    calls.push([cmd, args]);
    if (cmd === 'git' && args[0] === 'clone') {
      fs.mkdirSync(path.join(targetDir, '.git'), { recursive: true });
      fs.writeFileSync(path.join(targetDir, 'install.ps1'), 'Write-Output "ok"\n', 'utf8');
    }
    return { status: 0 };
  };
  const installed = ensureSystemOneInstalled(ctx, {
    withSystemOne: true,
    installDir: targetDir,
    platform: 'win32',
    runner: fakeCloneRunner,
  });
  assert.equal(installed.status, 'installed');
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], 'git');
  assert.equal(calls[0][1][0], 'clone');
  assert.equal(calls[1][0], 'powershell.exe');

  // Existing repo: pull + install.ps1
  calls.length = 0;
  const updated = ensureSystemOneInstalled(ctx, {
    withSystemOne: true,
    installDir: targetDir,
    platform: 'win32',
    runner: fakeCloneRunner,
  });
  assert.equal(updated.status, 'installed');
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0], 'git');
  assert.equal(calls[0][1][2], 'pull');
  assert.equal(calls[1][0], 'powershell.exe');
});

test('skills avoid hardcoded user/drive paths and ensureKitUserEnvVars configures AGENT_KIT_HOME & OPENGREP_RULES_DIR safely', (t) => {
  for (const skill of ['lsp-cli', 'opengrep', 'pr-review']) {
    const content = fs.readFileSync(path.join(REPO_ROOT, 'core', 'skills', skill, 'SKILL.md'), 'utf8');
    assert.equal(/C:\\Users\\Pedro/i.test(content), false, `Hardcoded user path found in ${skill}/SKILL.md`);
    assert.equal(/D:\\Development/i.test(content), false, `Hardcoded drive path found in ${skill}/SKILL.md`);
  }

  const home = makeTempHome(t);
  const rulesDir = path.join(home, 'custom-opengrep-rules');
  fs.mkdirSync(rulesDir, { recursive: true });
  const ctx = resolveRuntimeContext({
    repoRoot: REPO_ROOT,
    homeDir: home,
    env: {},
    dotEnv: { OPENGREP_RULES_DIR: rulesDir },
  });

  const regState = new Map();
  const mockReg = (args) => {
    if (args[0] === 'query' && args.includes('/v')) {
      const name = args[args.indexOf('/v') + 1];
      if (!regState.has(name)) return { status: 1, stdout: '', stderr: 'not found' };
      return { status: 0, stdout: `HKEY_CURRENT_USER\\Environment\r\n    ${name}    REG_SZ    ${regState.get(name)}\r\n`, stderr: '' };
    }
    if (args[0] === 'query') return { status: 0, stdout: 'HKEY_CURRENT_USER\\Environment\r\n', stderr: '' };
    if (args[0] === 'add') {
      const name = args[args.indexOf('/v') + 1];
      const val = args[args.indexOf('/d') + 1];
      regState.set(name, val);
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: '' };
  };

  const dry = ensureKitUserEnvVars(ctx, { dryRun: true, apply: true, regRunner: mockReg, platform: 'win32' });
  assert.deepEqual(
    dry.map((r) => ({ name: r.name, status: r.status })),
    [
      { name: 'AGENT_KIT_HOME', status: 'would-set' },
      { name: 'OPENGREP_RULES_DIR', status: 'would-set' },
    ],
  );
  assert.equal(regState.size, 0);

  const applied = ensureKitUserEnvVars(ctx, { dryRun: false, apply: true, regRunner: mockReg, platform: 'win32' });
  assert.deepEqual(
    applied.map((r) => ({ name: r.name, status: r.status })),
    [
      { name: 'AGENT_KIT_HOME', status: 'updated' },
      { name: 'OPENGREP_RULES_DIR', status: 'updated' },
    ],
  );
  assert.equal(regState.get('AGENT_KIT_HOME'), REPO_ROOT);
  assert.equal(regState.get('OPENGREP_RULES_DIR'), rulesDir);

  const idempotent = ensureKitUserEnvVars(ctx, { dryRun: false, apply: true, regRunner: mockReg, platform: 'win32' });
  assert.ok(idempotent.every((r) => r.status === 'unchanged'));

  const posixSkip = ensureUserEnvVar(ctx, 'AGENT_KIT_HOME', REPO_ROOT, { platform: 'linux', regRunner: mockReg });
  assert.equal(posixSkip.status, 'skipped');

  // Stale AGENT_KIT_HOME in process env must not cause false [MISS] when Registry already matches repoRoot
  const staleCtx = resolveRuntimeContext({
    repoRoot: REPO_ROOT,
    homeDir: home,
    env: { Path: '', AGENT_KIT_HOME: path.join(home, 'old-agent-kit') },
    dotEnv: {},
  });
  const docFromReg = runDoctor(staleCtx, { bootstrap: false }, { platform: 'win32', regRunner: mockReg });
  const homeCheck = docFromReg.envChecks.find((e) => e.name === 'AGENT_KIT_HOME');
  assert.equal(homeCheck?.ok, true);
  assert.equal(homeCheck?.path, REPO_ROOT);
});

test('fs-safe and CLI regressions: dir target guard, symlink JSON merge, TOML comments with triple quotes, dead --file removal, Windows doctor PATH/re-eval', (t) => {
  const home = makeTempHome(t);

  // 1. writeTextIfChanged must reject directory targets BEFORE renaming/backing them up
  const dirTarget = path.join(home, 'existing-dir');
  fs.mkdirSync(dirTarget, { recursive: true });
  fs.writeFileSync(path.join(dirTarget, 'keep.txt'), 'safe', 'utf8');
  assert.throws(() => writeTextIfChanged(dirTarget, 'hello'), /found directory/);
  assert.ok(fs.existsSync(path.join(dirTarget, 'keep.txt')), 'directory must remain untouched in place');
  assert.equal(fs.readdirSync(home).some((n) => n.startsWith('existing-dir.bak.')), false);

  // 2. mergeTomlSections ignores triple quotes inside comments
  const commentedToml = `# """ comment with triple quotes\n[mcp_servers.context7]\nenabled = false\nurl = "https://old.example"\n\n[user.keep]\nflag = 1\n`;
  const mergedCommented = mergeTomlSections(commentedToml, {
    'mcp_servers.context7': {
      defaultEnabled: true,
      render: (enabled) => `[mcp_servers.context7]\nurl = "https://mcp.context7.com/mcp"\nenabled = ${enabled}`,
    },
  });
  assert.match(mergedCommented, /\[mcp_servers\.context7\]\nurl = "https:\/\/mcp\.context7\.com\/mcp"\nenabled = false/);
  assert.ok(mergedCommented.includes('[user.keep]\nflag = 1'));

  // 3. writeJsonMerged preserves existing keys when target is a symlink to a JSON file (when OS allows file symlinks)
  const realJson = path.join(home, 'real.json');
  const linkJson = path.join(home, 'link.json');
  fs.writeFileSync(realJson, JSON.stringify({ keepMe: true }), 'utf8');
  let symlinkCreated = false;
  try {
    fs.symlinkSync(realJson, linkJson, 'file');
    symlinkCreated = true;
  } catch (err) {
    if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
  }
  if (symlinkCreated) {
    writeJsonMerged(linkJson, (existing) => ({ ...existing, added: 1 }));
    const parsed = JSON.parse(fs.readFileSync(linkJson, 'utf8'));
    assert.deepEqual(parsed, { keepMe: true, added: 1 });
  }

  // 4. Dead --file flag is rejected
  assert.throws(() => parseCliArgs(['install', '--file', 'foo.md']), /Unknown option: --file/);

  // 5. Case-insensitive env lookup & Windows Registry PATH expansion in buildDoctorSearchPath
  assert.equal(getEnvVar({ Path: 'C:\\Tools', AppData: 'C:\\Users\\X\\AppData\\Roaming' }, 'PATH'), 'C:\\Tools');
  assert.equal(getEnvVar({ AppData: 'C:\\Users\\X\\AppData\\Roaming' }, 'APPDATA'), 'C:\\Users\\X\\AppData\\Roaming');

  const regToolsDir = path.join(home, 'reg-tools');
  fs.mkdirSync(regToolsDir, { recursive: true });
  const ctxReg = resolveRuntimeContext({
    repoRoot: REPO_ROOT,
    homeDir: home,
    env: { Path: '', UserProfile: home, AppData: path.join(home, 'Roaming') },
    dotEnv: {},
  });
  const searchPath = buildDoctorSearchPath(ctxReg, {
    platform: 'win32',
    includeRegistryPath: true,
    regRunner: (args) => {
      if (args[1] === 'HKCU\\Environment') {
        return { status: 0, stdout: `HKEY_CURRENT_USER\\Environment\r\n    Path    REG_EXPAND_SZ    %USERPROFILE%\\reg-tools\r\n`, stderr: '' };
      }
      return { status: 1, stdout: '', stderr: '' };
    },
  });
  assert.ok(searchPath.toLowerCase().includes(regToolsDir.toLowerCase()), `Expected expanded Registry PATH in: ${searchPath}`);

  // 6. buildWingetInstallArgs uses --exact --id and runDoctor --bootstrap --apply re-evaluates after install
  assert.deepEqual(buildWingetInstallArgs('winget install DuckDB.cli'), [
    'install',
    '--exact',
    '--id',
    'DuckDB.cli',
    '--accept-package-agreements',
    '--accept-source-agreements',
  ]);
  assert.equal(buildWingetInstallArgs('npm install -g oxlint'), null);

  const dynBin = path.join(home, 'dyn-bin');
  fs.mkdirSync(dynBin, { recursive: true });
  const ctxDoc = resolveRuntimeContext({
    repoRoot: REPO_ROOT,
    homeDir: home,
    env: { Path: dynBin },
    dotEnv: {},
  });
  const installedIds = [];
  const docAfter = runDoctor(
    ctxDoc,
    { bootstrap: true, apply: true, dryRun: false },
    {
      platform: 'win32',
      regRunner: () => ({ status: 1, stdout: '', stderr: '' }),
      wingetRunner: (args) => {
        const idIdx = args.indexOf('--id');
        const pkgId = idIdx !== -1 ? args[idIdx + 1] : '';
        installedIds.push(pkgId);
        if (pkgId === 'DuckDB.cli') {
          fs.writeFileSync(path.join(dynBin, 'duckdb.exe'), 'stub', 'utf8');
        }
        return { status: 0, stdout: '', stderr: '' };
      },
    },
  );
  assert.ok(installedIds.includes('DuckDB.cli'));
  const duckdbCheck = docAfter.checks.find((c) => c.name === 'duckdb');
  assert.equal(duckdbCheck?.ok, true, 'runDoctor must re-evaluate newly installed tools instead of reporting stale MISS');
  assert.equal(docAfter.missingOptional.some((c) => c.name === 'duckdb'), false);
});
