import fs from 'node:fs';
import path from 'node:path';
import {
  ensureDirLink,
  removeOwnedLink,
  removePathIfExists,
  syncManagedBlock,
  writeJsonMerged,
  writeTextIfChanged,
} from '../lib/fs-safe.mjs';
import { readAgentBody, renderCombinedRules, yamlDoubleQuoted } from '../lib/render.mjs';

const LEGACY_DESIGN_SKILLS = ['figma', 'toolcraft', 'ui-audit'];

const CLAUDE_AGENT_META = {
  dev: {
    description: 'Specialist subagent for software development, computer science, algorithms, architecture, security auditing, structural refactoring, performance benchmarking, and debugging.',
    tools: ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep', 'WebSearch', 'Skill'],
  },
  reviewer: {
    description: 'Dedicated read-only adversarial code reviewer subagent using deterministic SAST/secrets/diff analysis and cross-file caller verification.',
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

  // 1. Preserve ~/.claude/settings.json `env` block and user keys while merging hooks
  const sessionStartCmd = `node "${path.join(ctx.repoRoot, 'core', 'hooks', 'session_start.mjs').replace(/\\/g, '/')}"`;
  const stopHygieneCmd = `node "${path.join(ctx.repoRoot, 'core', 'hooks', 'stop_hygiene.mjs').replace(/\\/g, '/')}"`;
  results.push(
    writeJsonMerged(
      path.join(claudeDir, 'settings.json'),
      (existing) => ({
        ...existing,
        hooks: {
          ...(existing.hooks || {}),
          SessionStart: [
            {
              hooks: [{ type: 'command', command: sessionStartCmd, timeout: 8 }],
            },
          ],
          Stop: [
            {
              hooks: [{ type: 'command', command: stopHygieneCmd, timeout: 8 }],
            },
          ],
        },
      }),
      opts,
    ),
  );

  // 2. Link core/skills/* -> ~/.claude/skills/* and clean up legacy design-only skill links
  const skillsSrcDir = path.join(ctx.repoRoot, 'core', 'skills');
  for (const legacySkill of LEGACY_DESIGN_SKILLS) {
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

  // 5. Merge mcpServers into ~/.claude.json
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
      (existing) => ({
        ...existing,
        mcpServers: {
          ...(existing.mcpServers || {}),
          'codebase-memory-mcp': {
            command: ctx.codebaseMemoryBin,
            args: ['--tool-profile=analysis'],
            enabledTools: ['get_architecture', 'search_graph'],
          },
          'memory-decisions': {
            command: ctx.npxCmd,
            args: ['-y', '@modelcontextprotocol/server-memory'],
            env: {
              MEMORY_FILE_PATH: ctx.memoryDecisionsPath,
            },
          },
          context7: context7Config,
        },
      }),
      opts,
    ),
  );

  return { harness: 'claude', results, warnings };
}
