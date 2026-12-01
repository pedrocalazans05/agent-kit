import fs from 'node:fs';
import path from 'node:path';
import {
  ensureDirLink,
  isPathInsideOrEqual,
  readLinkTargetResolved,
  removeOwnedLink,
  removePathIfExists,
  writeJsonMerged,
  writeTextIfChanged,
} from '../lib/fs-safe.mjs';
import { readAgentBody, resolvePortableText, yamlDoubleQuoted } from '../lib/render.mjs';

const DEV_SKILLS = ['ast-grep', 'beads', 'lsp-cli', 'opengrep', 'perf-bench', 'postgres-cli', 'trivy'];
const REVIEWER_SKILLS = ['pr-review'];

const PLUGIN_MANIFESTS = {
  dev: {
    name: 'dev',
    displayName: 'Dev Engineer',
    version: '1.4.0',
    description:
      'Subagente poliglota de engenharia de software e ciência da computação com Context7 MCP exclusivo, hooks de contexto/higiene (SessionStart + Stop) e CLIs/skills locais (Trivy, Opengrep, ast-grep, hyperfine, k6, PostgreSQL, uv, rg e jq).',
    suggestedPrompts: [
      'Planeje e implemente esta funcionalidade respeitando a arquitetura existente, os requisitos e os padrões do repositório.',
      'Investigue este problema, formule hipóteses, encontre a causa raiz e proponha uma correção segura e verificável.',
      'Revise este código considerando corretude, segurança, desempenho, concorrência, manutenibilidade e convenções do projeto.',
    ],
  },
  reviewer: {
    name: 'reviewer',
    displayName: 'Code Reviewer',
    version: '1.0.0',
    description:
      'Subagente adversarial somente-leitura para revisão de código e PRs com harness determinístico (Opengrep SAST, Trivy, ast-grep, rg, Git/gh) e Context7 MCP exclusivo.',
    suggestedPrompts: [
      'Peça ao subagente reviewer para auditar minhas alterações locais (working tree) focando em bugs reais, segurança e regressões.',
      'Peça ao subagente reviewer para revisar o diff desta branch contra main com análise cross-file de callers e filtro de falsos positivos.',
      'Peça ao subagente reviewer para auditar o PR #N no GitHub usando o harness determinístico (Opengrep + Trivy) e validação de APIs via Context7.',
    ],
  },
};

const ANTIGRAVITY_DEV_SUBAGENT_SECTION = `- **\`invoke_subagent\` / \`manage_subagents\` (Tiered Risk-Based Review Gate):**
  - **Tier 1 — Trivial (\`<= 20\` changed lines, single local fix/config/docs, no new contracts or security surface):** Verify directly with targeted checks; no \`reviewer\` subagent needed.
  - **Tier 2 — Low Risk (\`<= 3\` modified files, all relevant tests/typechecks pass, and zero critical \`risk_signals\` from \`collect_review_context.mjs\` — i.e., no auth/security, secrets, SQL/migrations, lockfiles/manifests, IaC/Docker, concurrency/crypto, or public API breaking changes):** Self-verify using \`node C:\\Users\\Pedro\\agent-kit\\core\\skills\\pr-review\\scripts\\collect_review_context.mjs --repo . --mode working\` + native checks/tests and report \`Review Tier: Low Risk (self-verified)\` with observed evidence; no \`reviewer\` subagent needed.
  - **Tier 3 — High Risk (Main-Orchestrated \`reviewer\` mandatory):** Any change with \`> 3\` files, \`> 150\` lines in core logic, any critical \`risk_signal\`, public contract/schema change, or explicit user audit request. **\`dev\` never spawns \`reviewer\` directly** (do NOT invoke \`reviewer\` nested inside \`dev\`'s accumulated context). Instead, \`dev\` runs tests/checks and returns a compact factual **Handoff Packet** (repo path, scope/SHA range, Bead ID if tracked via \`bd\`, touched symbols, acceptance criteria, and observed checks) to the **Main Agent**.
  - **Main-Agent Single-Owner Review Loop (Tier 3):** The **Main Agent** (clean context) invokes \`reviewer\` (\`TypeName: "reviewer"\`) over the **complete final task scope** (\`working\`, \`branch\`, or \`range <base>..<head>\`) with the neutral Handoff Packet. If \`reviewer\` returns \`REQUEST CHANGES\` or \`BLOCK\`, the **Main Agent** wakes \`dev\` via \`send_message\` to fix confirmed defects, and after fixes \`dev\` returns an updated Handoff Packet so the Main Agent reuses the same \`reviewer\` via \`send_message\`.
  - Use \`invoke_subagent\` only for \`research\` / \`browser\` when genuinely needed (skip subagents for small/direct tasks, and **never** spawn \`reviewer\` from \`dev\`).`;

function adaptDevBodyForAntigravity(body, ctx) {
  return body
    .replace(
      /^- \*\*Handoff for isolated review:\*\*[^\r\n]*(?:\r?\n[ \t]+[^\r\n]+)*/m,
      resolvePortableText(ANTIGRAVITY_DEV_SUBAGENT_SECTION, ctx),
    )
    .replace(
      /^- \*\*Handoff Packet:\*\*.*$/m,
      '- **Handoff Packet:** For Tier 1–2, report `Review Tier: Trivial` or `Review Tier: Low Risk (self-verified)` with `collect_review_context.mjs` signals and observed checks. For Tier 3 (High Risk), `dev` never spawns `reviewer` directly—return a compact factual **Handoff Packet** (`Repo`, `Scope / SHA range`, `Bead ID`, `Touched symbols`, `Acceptance criteria`, `Observed checks`) to the Main Agent so it invokes `reviewer` from clean context.',
    );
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
    const res = removeOwnedLink(path.join(agentsSkillsDir, entry.name), skillsSrcDir, opts);
    if (res) removed.push(res);
  }

  return removed;
}

function renderMcpFrontmatterBlock(ctx) {
  const lines = [
    'mcpServers:',
    '  - name: context7',
    '    url: "https://mcp.context7.com/mcp"',
  ];
  if (ctx.context7ApiKey) {
    lines.push(
      '    headers:',
      `      Authorization: ${yamlDoubleQuoted(`Bearer ${ctx.context7ApiKey}`)}`,
    );
  }
  lines.push(
    '  - name: codebase-memory-mcp',
    `    command: ${yamlDoubleQuoted(ctx.codebaseMemoryBin)}`,
    '    args: ["--tool-profile=analysis"]',
    '    enabledTools: [trace_path, search_graph, get_code_snippet, detect_changes, get_architecture]',
    '  - name: memory-decisions',
    `    command: ${yamlDoubleQuoted(ctx.npxCmd)}`,
    '    args: ["-y", "@modelcontextprotocol/server-memory"]',
    '    env:',
    `      MEMORY_FILE_PATH: ${yamlDoubleQuoted(ctx.memoryDecisionsPath)}`,
    '    enabledTools: [search_nodes, open_nodes]',
  );
  return lines.join('\n');
}

function renderAntigravityAgentMd(ctx, name) {
  const mcpBlock = renderMcpFrontmatterBlock(ctx);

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
    const body = adaptDevBodyForAntigravity(readAgentBody(ctx, 'dev'), ctx);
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

  throw new Error(`Unknown Antigravity agent: ${name}`);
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

  // 4. Clean up legacy `design` plugin and plugin_data if present
  for (const legacyPath of [
    path.join(geminiConfigDir, 'plugins', 'design'),
    path.join(ctx.homeDir, '.gemini', 'antigravity', 'plugin_data', 'design'),
  ]) {
    const removed = removePathIfExists(legacyPath, opts);
    if (removed) results.push(removed);
  }

  // 5. Link plugin hooks/scripts/skills & render plugins/{dev,reviewer}/agents/*.md + hooks.json
  const availableSkills = new Set(skillNames);
  const devAgentsDir = path.join(geminiConfigDir, 'plugins', 'dev', 'agents');
  results.push(ensureDirLink(path.join(ctx.repoRoot, 'core', 'hooks'), path.join(devAgentsDir, 'hooks'), opts));
  results.push(ensureDirLink(path.join(ctx.repoRoot, 'core', 'scripts'), path.join(devAgentsDir, 'scripts'), opts));
  for (const skill of DEV_SKILLS) {
    if (availableSkills.has(skill)) {
      results.push(ensureDirLink(path.join(skillsSrcDir, skill), path.join(devAgentsDir, 'skills', skill), opts));
    }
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
  for (const skill of REVIEWER_SKILLS) {
    if (availableSkills.has(skill)) {
      results.push(ensureDirLink(path.join(skillsSrcDir, skill), path.join(reviewerAgentsDir, 'skills', skill), opts));
    }
  }

  for (const agentName of ['dev', 'reviewer']) {
    const pluginDir = path.join(geminiConfigDir, 'plugins', agentName);
    const manifest = PLUGIN_MANIFESTS[agentName];
    results.push(
      writeJsonMerged(
        path.join(pluginDir, 'plugin.json'),
        (existing) => ({
          ...existing,
          ...manifest,
          suggestedPrompts: [...manifest.suggestedPrompts],
        }),
        opts,
      ),
    );
    const agentPath = path.join(pluginDir, 'agents', `${agentName}.md`);
    results.push(writeTextIfChanged(agentPath, renderAntigravityAgentMd(ctx, agentName), opts));
  }

  return { harness: 'antigravity', results, warnings };
}
