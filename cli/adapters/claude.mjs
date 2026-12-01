import fs from 'node:fs';
import path from 'node:path';
import { ensureDirLink, syncManagedBlock, writeJsonMerged, writeTextIfChanged } from '../lib/fs-safe.mjs';
import { readAgentBody, renderCombinedRules, yamlDoubleQuoted } from '../lib/render.mjs';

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
  design: {
    description: 'Specialist subagent for UI/UX design, design systems, visual hierarchy, accessibility (WCAG), responsive styling, and front-end UI engineering.',
    tools: ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep', 'WebSearch', 'Skill'],
  },
};

function renderClaudeAgentMd(ctx, name) {
  const meta = CLAUDE_AGENT_META[name];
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

  // 2. Link core/skills/* -> ~/.claude/skills/*
  const skillsSrcDir = path.join(ctx.repoRoot, 'core', 'skills');
  const skillNames = fs
    .readdirSync(skillsSrcDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  for (const skill of skillNames) {
    results.push(ensureDirLink(path.join(skillsSrcDir, skill), path.join(claudeDir, 'skills', skill), opts));
  }

  // 3. Render ~/.claude/agents/{dev,reviewer,design}.md
  for (const name of ['dev', 'reviewer', 'design']) {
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
