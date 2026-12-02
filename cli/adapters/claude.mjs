import fs from 'node:fs';
import path from 'node:path';
import {
  ensureDirLink,
  isAgentKitHookCommand,
  mergeHookEventGroups,
  removeOwnedLink,
  removePathIfExists,
  syncManagedBlock,
  writeJsonMerged,
  writeTextIfChanged,
} from '../lib/fs-safe.mjs';
import { readAgentBody, renderCombinedRules, yamlDoubleQuoted } from '../lib/render.mjs';

const LEGACY_SKILLS = ['beads', 'perf-bench', 'postgres-cli', 'figma', 'toolcraft', 'ui-audit'];

const CLAUDE_AGENT_META = {
  dev: {
    description: 'Polyglot software engineering subagent with Context7 MCP and local static/navigation skills.',
    tools: ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep', 'WebSearch', 'Skill'],
  },
  reviewer: {
    description: 'Read-only adversarial code & PR auditor using deterministic SAST/secrets/diff analysis and Context7 MCP.',
    tools: ['Read', 'Bash', 'Glob', 'Grep', 'WebSearch', 'Skill'],
    disallowedTools: ['Edit', 'Write'],
  },
};

function renderClaudeAgentMd(ctx, name) {
  const meta = CLAUDE_AGENT_META[name];
  if (!meta) {
    throw new Error(`Unknown Claude agent: ${name}`);
  }
  const lines = [
    '---',
    `name: ${name}`,
    `description: ${yamlDoubleQuoted(meta.description)}`,
    `tools: ${meta.tools.join(', ')}`,
  ];
  if (meta.disallowedTools) {
    lines.push(`disallowedTools: ${meta.disallowedTools.join(', ')}`);
  }
  lines.push('---');
  const body = readAgentBody(ctx, name).trimEnd();
  return `${lines.join('\n')}\n\n${body}\n`;
}

export function installClaude(ctx, opts = {}) {
  const claudeDir = opts.claudeDir || path.join(ctx.homeDir, '.claude');
  const claudeJsonPath = opts.claudeJsonPath || path.join(ctx.homeDir, '.claude.json');
  const results = [];
  const warnings = [];

  if (!ctx.context7ApiKey) {
    warnings.push('CONTEXT7_API_KEY is not set in .env; Context7 Authorization header omitted in ~/.claude.json.');
  }

  // 1. Preserve ~/.claude/settings.json `env` block and existing user hooks while upserting SessionStart & removing only legacy agent-kit Stop hooks
  const sessionStartCmd = `node "${path.join(ctx.repoRoot, 'core', 'hooks', 'session_start.mjs').replace(/\\/g, '/')}"`;
  const isOwnedHook = (cmd) => isAgentKitHookCommand(cmd, ctx.repoRoot);
  results.push(
    writeJsonMerged(
      path.join(claudeDir, 'settings.json'),
      (existing) => {
        const nextHooks = mergeHookEventGroups(
          existing.hooks,
          {
            removeOwnedFrom: ['Stop'],
            upsert: {
              SessionStart: {
                hooks: [{ type: 'command', command: sessionStartCmd, timeout: 8 }],
              },
            },
          },
          isOwnedHook,
        );
        return {
          ...existing,
          hooks: nextHooks,
        };
      },
      opts,
    ),
  );

  // 2. Link core/skills/* -> ~/.claude/skills/* and clean up legacy skill links
  const skillsSrcDir = path.join(ctx.repoRoot, 'core', 'skills');
  for (const legacySkill of LEGACY_SKILLS) {
    const removed = removeOwnedLink(path.join(claudeDir, 'skills', legacySkill), skillsSrcDir, opts);
    if (removed) results.push(removed);
  }
  const skillNames = fs
    .readdirSync(skillsSrcDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  for (const skill of skillNames) {
    results.push(ensureDirLink(path.join(skillsSrcDir, skill), path.join(claudeDir, 'skills', skill), opts));
  }

  // 3. Remove legacy ~/.claude/agents/design.md if present, then render {dev,reviewer}.md
  const removedDesignAgent = removePathIfExists(path.join(claudeDir, 'agents', 'design.md'), opts);
  if (removedDesignAgent) results.push(removedDesignAgent);

  for (const name of ['dev', 'reviewer']) {
    results.push(writeTextIfChanged(path.join(claudeDir, 'agents', `${name}.md`), renderClaudeAgentMd(ctx, name), opts));
  }

  // 4. Sync ~/.claude/CLAUDE.md with managed markers
  const claudeMdPath = path.join(claudeDir, 'CLAUDE.md');
  const existingClaudeMd = fs.existsSync(claudeMdPath) ? fs.readFileSync(claudeMdPath, 'utf8') : '';
  results.push(writeTextIfChanged(claudeMdPath, syncManagedBlock(existingClaudeMd, renderCombinedRules(ctx)), opts));

  // 5. Merge mcpServers into ~/.claude.json (keep context7, remove codebase-memory-mcp & memory-decisions)
  const context7Config = {
    type: 'http',
    url: 'https://mcp.context7.com/mcp',
  };
  if (ctx.context7ApiKey) {
    context7Config.headers = {
      Authorization: `Bearer ${ctx.context7ApiKey}`,
    };
  }

  results.push(
    writeJsonMerged(
      claudeJsonPath,
      (existing) => {
        const nextServers = { ...existing.mcpServers };
        delete nextServers['codebase-memory-mcp'];
        delete nextServers['memory-decisions'];
        nextServers.context7 = context7Config;
        return {
          ...existing,
          mcpServers: nextServers,
        };
      },
      opts,
    ),
  );

  return { harness: 'claude', results, warnings };
}
