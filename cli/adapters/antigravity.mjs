import fs from 'node:fs';
import path from 'node:path';
import { ensureDirLink, writeJsonMerged, writeTextIfChanged } from '../lib/fs-safe.mjs';
import { readAgentBody, resolvePortableText, yamlDoubleQuoted } from '../lib/render.mjs';

const ANTIGRAVITY_DEV_SUBAGENT_SECTION = `- **\`invoke_subagent\` / \`manage_subagents\` (Single-Owner Review Gate & Handoff):**
  - **\`reviewer\` (mandatory adversarial audit on non-trivial code changes):** Always invoke \`reviewer\` over the **complete final task scope** (\`working\`, \`branch\`, or \`range <base>..<head>\`—never a partial subset). Keep the **Handoff Packet neutral ("blind review")**: pass only exact repo path, scope/SHA range, active Bead ID (if tracked via \`bd\`), and requirement/acceptance criteria—**do not** frame conclusions persuasively ("all edge cases covered", "100% safe") so \`reviewer\` audits independently without anchoring bias.
  - **Batching & scope discipline:** Avoid dumping > 3–4 unrelated PRs or > 15–20 modified files into a single \`reviewer\` pass; split large multi-PR batches by logical group (or run a dedicated conflict-resolution audit for large merges).
  - If \`reviewer\` returns \`REQUEST CHANGES\` or \`BLOCK\`, fix all confirmed defects, re-verify, and **reuse the exact same \`reviewer\` via \`send_message\`** (never spawn a second fresh \`reviewer\`) until reaching \`APPROVE\` or \`APPROVE WITH MINOR NOTES\` (cap at 2 review cycles; escalate unresolved blockers to the main agent).
  - Always include the **Reviewer Audit Block** in your Final Report (\`Reviewer Conversation ID\`, \`Audited Scope / Final SHA\`, \`Verdict\`, \`Summary\`) so the main agent can verify coverage without running a redundant second review.`;

function adaptDevBodyForAntigravity(body) {
  return body
    .replace(
      /^- \*\*Handoff for isolated review:\*\*.*$/m,
      ANTIGRAVITY_DEV_SUBAGENT_SECTION,
    )
    .replace(
      /^- \*\*Handoff Packet:\*\*.*$/m,
      '- **Reviewer Audit Block (mandatory for non-trivial code changes):** `Reviewer Conversation ID`, `Audited Scope / Final SHA`, `Verdict` (`APPROVE` | `APPROVE WITH MINOR NOTES`), and concise summary of checks/resolved findings.',
    );
}

function isPathInsideOrEqual(baseDir, candidatePath) {
  const normBase = path.resolve(baseDir).replace(/^\\\\\?\\/, '').toLowerCase();
  const normCandidate = path.resolve(candidatePath).replace(/^\\\\\?\\/, '').toLowerCase();
  return normCandidate === normBase || normCandidate.startsWith(normBase + path.sep);
}

function readLinkTargetResolved(linkPath) {
  const rawTarget = fs.readlinkSync(linkPath).replace(/^\\\\\?\\/, '');
  return path.resolve(path.dirname(linkPath), rawTarget);
}

function cleanupOwnedSkillsLinks(skillsSrcDir, agentsSkillsDir, opts = {}) {
  const { dryRun = false } = opts;
  const removed = [];
  let rootStat;
  try {
    rootStat = fs.lstatSync(agentsSkillsDir);
  } catch {
    return removed;
  }

  if (rootStat.isSymbolicLink()) {
    try {
      const target = readLinkTargetResolved(agentsSkillsDir);
      if (isPathInsideOrEqual(skillsSrcDir, target)) {
        if (!dryRun) fs.unlinkSync(agentsSkillsDir);
        removed.push({ path: agentsSkillsDir, status: 'removed', backupPath: null });
      }
    } catch {
      // Ignore unreadable links
    }
    return removed;
  }

  if (!rootStat.isDirectory()) return removed;

  for (const entry of fs.readdirSync(agentsSkillsDir, { withFileTypes: true })) {
    const entryPath = path.join(agentsSkillsDir, entry.name);
    let entryStat;
    try {
      entryStat = fs.lstatSync(entryPath);
    } catch {
      continue;
    }
    if (!entryStat.isSymbolicLink()) continue;
    try {
      const target = readLinkTargetResolved(entryPath);
      if (isPathInsideOrEqual(skillsSrcDir, target)) {
        if (!dryRun) fs.unlinkSync(entryPath);
        removed.push({ path: entryPath, status: 'removed', backupPath: null });
      }
    } catch {
      // Ignore unreadable links
    }
  }

  return removed;
}

function renderMcpFrontmatterBlock(ctx, { includeShadcn = false, includeCodebaseMemory = true } = {}) {
  const lines = ['mcpServers:'];
  if (includeShadcn) {
    lines.push(
      '  - name: shadcn',
      '    command: "cmd"',
      '    args:',
      '      - "/c"',
      '      - "npx"',
      '      - "-y"',
      '      - "shadcn@latest"',
      '      - "mcp"',
    );
  }
  lines.push(
    '  - name: context7',
    '    url: "https://mcp.context7.com/mcp"',
  );
  if (ctx.context7ApiKey) {
    lines.push(
      '    headers:',
      `      Authorization: ${yamlDoubleQuoted(`Bearer ${ctx.context7ApiKey}`)}`,
    );
  }
  if (includeCodebaseMemory) {
    lines.push(
      `  - name: codebase-memory-mcp`,
      `    command: ${yamlDoubleQuoted(ctx.codebaseMemoryBin)}`,
      '    args: ["--tool-profile=analysis"]',
      '    enabledTools: [trace_path, search_graph, get_code_snippet, detect_changes, get_architecture]',
    );
  }
  lines.push(
    '  - name: memory-decisions',
    `    command: ${yamlDoubleQuoted(ctx.npxCmd)}`,
    '    args: ["-y", "@modelcontextprotocol/server-memory"]',
    '    env:',
    `      MEMORY_FILE_PATH: ${yamlDoubleQuoted(ctx.memoryDecisionsPath)}`,
    '    enabledTools: [read_graph, search_nodes, open_nodes]',
  );
  return lines.join('\n');
}

function renderAntigravityAgentMd(ctx, name) {
  const mcpBlock = renderMcpFrontmatterBlock(ctx, {
    includeShadcn: name === 'design',
    includeCodebaseMemory: name !== 'design',
  });

  if (name === 'dev') {
    const frontmatter = [
      '---',
      'name: dev',
      'description: "Specialist subagent for software development, computer science, algorithms, architecture, security auditing (Trivy + Opengrep), structural refactoring (ast-grep), performance benchmarking (hyperfine + k6), PostgreSQL analysis (psql), and debugging, with an exclusive Context7 MCP for up-to-date code and documentation lookup."',
      'mainAgent: false',
      'subagent: true',
      'inheritCustomizations: true',
      'inheritMcp: false',
      'excludeDefaultComponents: false',
      'skills:',
      '  - ./skills',
      'hooks:',
      '  - ./hooks.json',
      'tools:',
      '  - read_file',
      '  - edit_file',
      '  - write_file',
      '  - run_command',
      '  - manage_task',
      '  - search_web',
      '  - invoke_subagent',
      '  - manage_subagents',
      mcpBlock,
      '---',
    ].join('\n');
    const body = adaptDevBodyForAntigravity(readAgentBody(ctx, 'dev'));
    return `${frontmatter}\n\n${body.trimEnd()}\n`;
  }

  if (name === 'reviewer') {
    const frontmatter = [
      '---',
      'name: reviewer',
      'description: "Dedicated read-only adversarial code reviewer subagent using a deterministic multi-stage harness (Opengrep SAST, Trivy secrets/SCA/IaC, ast-grep/rg cross-file caller analysis, Git/gh diff inspection, and exclusive Context7 MCP) with a strict false-positive verification gate."',
      'mainAgent: false',
      'subagent: true',
      'inheritCustomizations: true',
      'inheritMcp: false',
      'excludeDefaultComponents: false',
      'skills:',
      '  - ./skills',
      'tools:',
      '  - read_file',
      '  - run_command',
      '  - manage_task',
      '  - search_web',
      mcpBlock,
      '---',
    ].join('\n');
    const body = readAgentBody(ctx, 'reviewer');
    return `${frontmatter}\n\n${body.trimEnd()}\n`;
  }

  const frontmatter = [
    '---',
    'name: design',
    'description: "Specialist subagent for UI/UX design, design systems, visual hierarchy, accessibility (WCAG), responsive styling, micro-interactions, and front-end UI engineering, equipped with Figma (via Marketplace plugin), shadcn MCP, Context7 MCP, Toolcraft workflows, and image generation."',
    'mainAgent: false',
    'subagent: true',
    'inheritCustomizations: true',
    'inheritMcp: false',
    'excludeDefaultComponents: false',
    'tools:',
    '  - read_file',
    '  - edit_file',
    '  - write_file',
    '  - run_command',
    '  - manage_task',
    '  - search_web',
    '  - generate_image',
    mcpBlock,
    '---',
  ].join('\n');
  const body = readAgentBody(ctx, 'design');
  return `${frontmatter}\n\n${body.trimEnd()}\n`;
}

export function installAntigravity(ctx, opts = {}) {
  const geminiConfigDir = opts.geminiConfigDir || path.join(ctx.homeDir, '.gemini', 'config');
  const agentsSkillsDir = opts.agentsSkillsDir || path.join(ctx.homeDir, '.agents', 'skills');
  const results = [];
  const warnings = [];

  if (!ctx.context7ApiKey) {
    warnings.push('CONTEXT7_API_KEY is not set in .env; Context7 Authorization header omitted in Antigravity agents.');
  }

  // 1. Merge ~/.gemini/config/mcp_config.json
  results.push(
    writeJsonMerged(
      path.join(geminiConfigDir, 'mcp_config.json'),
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
        },
      }),
      opts,
    ),
  );

  // 2. Sync core/rules/*.md -> ~/.gemini/config/rules/*.md
  const rulesSrcDir = path.join(ctx.repoRoot, 'core', 'rules');
  const rulesTargetDir = path.join(geminiConfigDir, 'rules');
  for (const file of fs.readdirSync(rulesSrcDir).filter((f) => f.endsWith('.md')).sort()) {
    const raw = fs.readFileSync(path.join(rulesSrcDir, file), 'utf8');
    const resolved = resolvePortableText(raw, ctx);
    results.push(writeTextIfChanged(path.join(rulesTargetDir, file), resolved, opts));
  }

  // 3. Remove any agent-kit-owned skill links from ~/.agents/skills (skills are scoped per-plugin)
  const skillsSrcDir = path.join(ctx.repoRoot, 'core', 'skills');
  const skillNames = fs
    .readdirSync(skillsSrcDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  results.push(...cleanupOwnedSkillsLinks(skillsSrcDir, agentsSkillsDir, opts));

  // 4. Link plugin hooks/scripts/skills & render plugins/{dev,reviewer,design}/agents/*.md + hooks.json
  const devAgentsDir = path.join(geminiConfigDir, 'plugins', 'dev', 'agents');
  results.push(ensureDirLink(path.join(ctx.repoRoot, 'core', 'hooks'), path.join(devAgentsDir, 'hooks'), opts));
  results.push(ensureDirLink(path.join(ctx.repoRoot, 'core', 'scripts'), path.join(devAgentsDir, 'scripts'), opts));
  for (const skill of skillNames.filter((s) => s !== 'pr-review')) {
    results.push(ensureDirLink(path.join(skillsSrcDir, skill), path.join(devAgentsDir, 'skills', skill), opts));
  }

  const hooksJson = {
    'dev-session-snapshot': {
      SessionStart: [
        {
          type: 'command',
          command: 'node ./hooks/session_start.mjs',
          timeout: 8,
        },
      ],
    },
    'dev-stop-hygiene': {
      Stop: [
        {
          type: 'command',
          command: 'node ./hooks/stop_hygiene.mjs',
          timeout: 8,
        },
      ],
    },
  };
  results.push(
    writeTextIfChanged(
      path.join(devAgentsDir, 'hooks.json'),
      JSON.stringify(hooksJson, null, 2) + '\n',
      opts,
    ),
  );

  const reviewerAgentsDir = path.join(geminiConfigDir, 'plugins', 'reviewer', 'agents');
  results.push(
    ensureDirLink(
      path.join(skillsSrcDir, 'pr-review'),
      path.join(reviewerAgentsDir, 'skills', 'pr-review'),
      opts,
    ),
  );

  for (const agentName of ['dev', 'reviewer', 'design']) {
    const agentPath = path.join(geminiConfigDir, 'plugins', agentName, 'agents', `${agentName}.md`);
    results.push(writeTextIfChanged(agentPath, renderAntigravityAgentMd(ctx, agentName), opts));
  }

  return { harness: 'antigravity', results, warnings };
}
