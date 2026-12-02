import fs from 'node:fs';
import path from 'node:path';
import {
  ensureDirLink,
  isAgentKitHookCommand,
  mergeHookEventGroups,
  mergeTomlSections,
  removeOwnedLink,
  removePathIfExists,
  syncManagedBlock,
  writeJsonMerged,
  writeTextIfChanged,
} from '../lib/fs-safe.mjs';
import { readAgentBody, renderCombinedRules, tomlString } from '../lib/render.mjs';

const LEGACY_SKILLS = ['beads', 'perf-bench', 'postgres-cli', 'figma', 'toolcraft', 'ui-audit'];

const AGENT_DESCRIPTIONS = {
  dev: 'Polyglot software engineering subagent with Context7 MCP and local static/navigation skills (Trivy, Opengrep, ast-grep, ctags).',
  reviewer: 'Read-only adversarial code & PR auditor using collect_review_context.mjs (Opengrep SAST, Trivy, ctags, compiler checks) and Context7 MCP.',
};

function renderCodexAgentToml(ctx, name) {
  if (!Object.prototype.hasOwnProperty.call(AGENT_DESCRIPTIONS, name)) {
    throw new Error(`Unknown Codex agent: ${name}`);
  }
  const body = readAgentBody(ctx, name).trimEnd();
  const lines = [
    `name = ${tomlString(name)}`,
    `description = ${tomlString(AGENT_DESCRIPTIONS[name])}`,
    `developer_instructions = ${tomlString(body)}`,
  ];

  if (name === 'reviewer') {
    lines.push('sandbox_mode = "read-only"', 'approval_policy = "never"');
  }

  lines.push(
    '',
    '[mcp_servers.context7]',
    'bearer_token_env_var = "CONTEXT7_API_KEY"',
    'url = "https://mcp.context7.com/mcp"',
    'enabled = true',
  );

  return lines.join('\n') + '\n';
}

function buildCodexTomlSections() {
  return {
    'mcp_servers.context7': {
      defaultEnabled: true,
      render: (enabled) => [
        '[mcp_servers.context7]',
        'bearer_token_env_var = "CONTEXT7_API_KEY"',
        'url = "https://mcp.context7.com/mcp"',
        `enabled = ${enabled}`,
      ].join('\n'),
    },
  };
}

export function installCodex(ctx, opts = {}) {
  const codexDir = opts.codexDir || path.join(ctx.homeDir, '.codex');
  const results = [];
  const warnings = [];

  // 1. Merge ~/.codex/config.toml preserving user settings & stripping legacy MCPs
  const configTomlPath = path.join(codexDir, 'config.toml');
  const existingToml = fs.existsSync(configTomlPath) ? fs.readFileSync(configTomlPath, 'utf8') : '';
  const mergedToml = mergeTomlSections(existingToml, buildCodexTomlSections(), {
    removeSections: ['mcp_servers.shadcn', 'mcp_servers.codebase-memory-mcp', 'mcp_servers.memory-decisions'],
  });
  results.push(writeTextIfChanged(configTomlPath, mergedToml, opts));

  // 2. Merge ~/.codex/hooks.json non-destructively: preserve user hooks while upserting SessionStart & removing only legacy agent-kit SubagentStart/SubagentStop hooks
  const codexHookCmd = `node "${path.join(ctx.repoRoot, 'core', 'hooks', 'codex.mjs').replace(/\\/g, '/')}"`;
  const hookDef = { type: 'command', command: codexHookCmd, timeout: 8 };
  const isOwnedHook = (cmd) => isAgentKitHookCommand(cmd, ctx.repoRoot);
  results.push(
    writeJsonMerged(
      path.join(codexDir, 'hooks.json'),
      (existing) => {
        const nextHooks = mergeHookEventGroups(
          existing.hooks,
          {
            removeOwnedFrom: ['SubagentStart', 'SubagentStop'],
            upsert: {
              SessionStart: { hooks: [hookDef] },
            },
          },
          isOwnedHook,
        );
        return { ...existing, hooks: nextHooks };
      },
      opts,
    ),
  );

  // 3. Clean up legacy `design` files if present
  for (const legacyPath of [
    path.join(codexDir, 'agents', 'design.toml'),
    path.join(codexDir, 'design.config.toml'),
  ]) {
    const removed = removePathIfExists(legacyPath, opts);
    if (removed) results.push(removed);
  }

  // 4. Link core/skills/* -> ~/.codex/skills/* and clean up legacy skill links
  const skillsSrcDir = path.join(ctx.repoRoot, 'core', 'skills');
  const codexSkillsDir = path.join(codexDir, 'skills');
  for (const legacySkill of LEGACY_SKILLS) {
    const removed = removeOwnedLink(path.join(codexSkillsDir, legacySkill), skillsSrcDir, opts);
    if (removed) results.push(removed);
  }
  const skillNames = fs
    .readdirSync(skillsSrcDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  for (const skill of skillNames) {
    results.push(ensureDirLink(path.join(skillsSrcDir, skill), path.join(codexSkillsDir, skill), opts));
  }

  // 5. Render ~/.codex/agents/{dev,reviewer}.toml
  for (const name of ['dev', 'reviewer']) {
    results.push(writeTextIfChanged(path.join(codexDir, 'agents', `${name}.toml`), renderCodexAgentToml(ctx, name), opts));
  }

  // 6. Sync ~/.codex/AGENTS.md with managed markers
  const agentsMdPath = path.join(codexDir, 'AGENTS.md');
  const existingAgentsMd = fs.existsSync(agentsMdPath) ? fs.readFileSync(agentsMdPath, 'utf8') : '';
  const nextAgentsMd = syncManagedBlock(existingAgentsMd, renderCombinedRules(ctx));
  results.push(writeTextIfChanged(agentsMdPath, nextAgentsMd, opts));

  return { harness: 'codex', results, warnings };
}
