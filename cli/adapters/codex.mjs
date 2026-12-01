import fs from 'node:fs';
import path from 'node:path';
import { mergeTomlSections, syncManagedBlock, writeJsonMerged, writeTextIfChanged } from '../lib/fs-safe.mjs';
import { readAgentBody, renderCombinedRules, tomlString, tomlStringArray } from '../lib/render.mjs';

const AGENT_DESCRIPTIONS = {
  dev: 'Specialist subagent for software development, computer science, algorithms, architecture, security auditing (Trivy + Opengrep), structural refactoring (ast-grep), performance benchmarking (hyperfine + k6), PostgreSQL analysis (psql), and debugging, with an exclusive Context7 MCP for up-to-date code and documentation lookup.',
  reviewer: 'Dedicated read-only adversarial code reviewer subagent using a deterministic multi-stage harness (Opengrep SAST, Trivy secrets/SCA/IaC, ast-grep/rg cross-file caller analysis, Git/gh diff inspection, and exclusive Context7 MCP) with a strict false-positive verification gate.',
  design: 'Specialist subagent for UI/UX design, design systems, visual hierarchy, accessibility (WCAG), responsive styling, micro-interactions, and front-end UI engineering, equipped with Figma (via Marketplace plugin), shadcn MCP, Context7 MCP, Toolcraft workflows, and image generation.',
};

function renderCodexAgentToml(ctx, name) {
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
    'url = "https://mcp.context7.com/mcp"',
    'enabled = true',
  );

  if (name === 'design') {
    lines.push(
      '',
      '[mcp_servers.shadcn]',
      `command = ${tomlString(ctx.npxCmd)}`,
      'args = ["-y", "shadcn@latest", "mcp"]',
      'enabled = true',
    );
  } else {
    lines.push(
      '',
      '[mcp_servers.codebase-memory-mcp]',
      `command = ${tomlString(ctx.codebaseMemoryBin)}`,
      'args = ["--tool-profile=analysis"]',
      'enabled_tools = ["trace_path", "search_graph", "get_code_snippet", "detect_changes", "get_architecture"]',
      '',
      '[mcp_servers.memory-decisions]',
      `command = ${tomlString(ctx.npxCmd)}`,
      'args = ["-y", "@modelcontextprotocol/server-memory"]',
      `env = { MEMORY_FILE_PATH = ${tomlString(ctx.memoryDecisionsPath)} }`,
      'enabled_tools = ["read_graph", "search_nodes", "open_nodes"]',
    );
  }

  return lines.join('\n') + '\n';
}

function buildCodexTomlSections(ctx) {
  return {
    'mcp_servers.codebase-memory-mcp': {
      defaultEnabled: false,
      render: (enabled) => [
        '[mcp_servers.codebase-memory-mcp]',
        `enabled = ${enabled}`,
        'enabled_tools = ["get_architecture", "search_graph"]',
        `command = ${tomlString(ctx.codebaseMemoryBin)}`,
        'args = ["--tool-profile=analysis"]',
      ].join('\n'),
    },
    'mcp_servers.memory-decisions': {
      defaultEnabled: false,
      render: (enabled) => [
        '[mcp_servers.memory-decisions]',
        `enabled = ${enabled}`,
        'enabled_tools = ["read_graph", "search_nodes", "open_nodes"]',
        `command = ${tomlString(ctx.npxCmd)}`,
        'args = ["-y", "@modelcontextprotocol/server-memory"]',
        `env = { MEMORY_FILE_PATH = ${tomlString(ctx.memoryDecisionsPath)} }`,
      ].join('\n'),
    },
    'mcp_servers.context7': {
      defaultEnabled: false,
      render: (enabled) => [
        '[mcp_servers.context7]',
        'bearer_token_env_var = "CONTEXT7_API_KEY"',
        'url = "https://mcp.context7.com/mcp"',
        `enabled = ${enabled}`,
      ].join('\n'),
    },
    'mcp_servers.shadcn': {
      defaultEnabled: false,
      render: (enabled) => [
        '[mcp_servers.shadcn]',
        `command = ${tomlString(ctx.npxCmd)}`,
        `args = ${tomlStringArray(['-y', 'shadcn@latest', 'mcp'])}`,
        `enabled = ${enabled}`,
      ].join('\n'),
    },
  };
}

function upsertMatcherHook(existingList = [], matcher, hookEntry) {
  const list = Array.isArray(existingList) ? existingList.filter((item) => item?.matcher !== matcher) : [];
  return [...list, { matcher, hooks: [hookEntry] }];
}

export function installCodex(ctx, opts = {}) {
  const codexDir = opts.codexDir || path.join(ctx.homeDir, '.codex');
  const results = [];
  const warnings = [];

  // 1. Merge ~/.codex/config.toml preserving user settings and existing enabled flags
  const configTomlPath = path.join(codexDir, 'config.toml');
  const existingToml = fs.existsSync(configTomlPath) ? fs.readFileSync(configTomlPath, 'utf8') : '';
  const mergedToml = mergeTomlSections(existingToml, buildCodexTomlSections(ctx));
  results.push(writeTextIfChanged(configTomlPath, mergedToml, opts));

  // 2. Merge ~/.codex/hooks.json
  const codexHookCmd = `node "${path.join(ctx.repoRoot, 'core', 'hooks', 'codex.mjs').replace(/\\/g, '/')}"`;
  const hookDef = { type: 'command', command: codexHookCmd, timeout: 12 };
  results.push(
    writeJsonMerged(
      path.join(codexDir, 'hooks.json'),
      (existing) => ({
        ...existing,
        hooks: {
          ...(existing.hooks || {}),
          SubagentStart: upsertMatcherHook(existing.hooks?.SubagentStart, '^dev$', hookDef),
          SubagentStop: upsertMatcherHook(existing.hooks?.SubagentStop, '^dev$', hookDef),
        },
      }),
      opts,
    ),
  );

  // 3. Render ~/.codex/agents/{dev,reviewer,design}.toml
  for (const name of ['dev', 'reviewer', 'design']) {
    results.push(writeTextIfChanged(path.join(codexDir, 'agents', `${name}.toml`), renderCodexAgentToml(ctx, name), opts));
  }

  // 4. Sync ~/.codex/AGENTS.md with managed markers
  const agentsMdPath = path.join(codexDir, 'AGENTS.md');
  const existingAgentsMd = fs.existsSync(agentsMdPath) ? fs.readFileSync(agentsMdPath, 'utf8') : '';
  const nextAgentsMd = syncManagedBlock(existingAgentsMd, renderCombinedRules(ctx));
  results.push(writeTextIfChanged(agentsMdPath, nextAgentsMd, opts));

  return { harness: 'codex', results, warnings };
}
