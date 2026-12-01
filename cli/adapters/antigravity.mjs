import fs from 'node:fs';
import path from 'node:path';
import {
  ensureDirLink,
  isPathInsideOrEqual,
  lstatSafe,
  readLinkTargetResolved,
  removeOwnedLink,
  removePathIfExists,
  writeJsonMerged,
  writeTextIfChanged,
} from '../lib/fs-safe.mjs';
import { readAgentBody, resolvePortableText, yamlDoubleQuoted } from '../lib/render.mjs';

const OBSOLETE_RULES = ['dev-issues.md', 'dev-reviewer.md', 'dev-tooling.md', 'memory-routing.md'];
const LEGACY_SKILLS = ['beads', 'perf-bench', 'postgres-cli', 'figma', 'toolcraft', 'ui-audit'];

const PLUGIN_MANIFESTS = {
  dev: {
    name: 'dev',
    displayName: 'Dev Engineer',
    version: '2.0.0',
    description:
      'Polyglot software engineering subagent with Context7 MCP and local static/navigation skills (Trivy, Opengrep, ast-grep, ctags lsp-cli).',
    suggestedPrompts: [
      'Planeje e implemente esta funcionalidade respeitando a arquitetura existente, os requisitos e os padrões do repositório.',
      'Investigue este problema, formule hipóteses, encontre a causa raiz e proponha uma correção segura e verificável.',
      'Revise este código considerando corretude, segurança, concorrência, manutenibilidade e convenções do projeto.',
    ],
  },
  reviewer: {
    name: 'reviewer',
    displayName: 'Code Reviewer',
    version: '2.0.0',
    description:
      'Read-only adversarial code & PR auditor using collect_review_context.mjs (Opengrep SAST, Trivy, ctags, compiler checks) and Context7 MCP.',
    suggestedPrompts: [
      'Peça ao subagente reviewer para auditar minhas alterações locais (working tree) focando em bugs reais, segurança e regressões.',
      'Peça ao subagente reviewer para revisar o diff desta branch contra main com análise cross-file de callers e filtro de falsos positivos.',
      'Peça ao subagente reviewer para auditar o PR #N no GitHub usando o harness determinístico (Opengrep + Trivy) e validação de APIs via Context7.',
    ],
  },
};

const BACKUP_ENTRY_RE = /\.bak\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z(?:\.\d+)?$/;

function cleanupOwnedSkillDir(dirPath, skillsSrcDir, opts = {}) {
  const { dryRun = false } = opts;
  const removed = [];
  const rootStat = lstatSafe(dirPath);
  if (!rootStat) return removed;

  if (rootStat.isSymbolicLink()) {
    try {
      const target = readLinkTargetResolved(dirPath);
      if (isPathInsideOrEqual(skillsSrcDir, target)) {
        if (!dryRun) fs.unlinkSync(dirPath);
        removed.push({ path: dirPath, status: 'removed', backupPath: null });
      }
    } catch { /* ignore */ }
    return removed;
  }
  if (!rootStat.isDirectory()) return removed;

  let remaining = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const entryPath = path.join(dirPath, entry.name);
    const res = removeOwnedLink(entryPath, skillsSrcDir, opts) ||
      (BACKUP_ENTRY_RE.test(entry.name) ? removePathIfExists(entryPath, opts) : null);
    if (res) removed.push(res);
    else remaining++;
  }
  if (remaining === 0) {
    if (!dryRun) fs.rmdirSync(dirPath);
    removed.push({ path: dirPath, status: 'removed', backupPath: null });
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
  return lines.join('\n');
}

function renderAntigravityAgentMd(ctx, name) {
  const mcpBlock = renderMcpFrontmatterBlock(ctx);

  if (name === 'dev') {
    const frontmatter = [
      '---',
      'name: dev',
      'description: "Polyglot software engineering subagent with Context7 MCP and local static/navigation skills (Trivy, Opengrep, ast-grep, ctags)."',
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
      '  - invoke_subagent',
      '  - manage_subagents',
      mcpBlock,
      '---',
    ].join('\n');
    const body = readAgentBody(ctx, 'dev');
    return `${frontmatter}\n\n${body.trimEnd()}\n`;
  }

  if (name === 'reviewer') {
    const frontmatter = [
      '---',
      'name: reviewer',
      'description: "Read-only adversarial code & PR auditor using deterministic SAST/secrets/diff analysis and Context7 MCP."',
      'mainAgent: false',
      'subagent: true',
      'inheritCustomizations: true',
      'inheritMcp: false',
      'excludeDefaultComponents: false',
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
    warnings.push('CONTEXT7_API_KEY is not set in .env; Context7 Authorization header omitted in Antigravity config.');
  }

  // 1. Merge ~/.gemini/config/mcp_config.json (enable context7, strip codebase-memory-mcp & memory-decisions)
  const context7Server = {
    serverUrl: 'https://mcp.context7.com/mcp',
    ...(ctx.context7ApiKey ? { headers: { Authorization: `Bearer ${ctx.context7ApiKey}` } } : {}),
  };
  results.push(
    writeJsonMerged(
      path.join(geminiConfigDir, 'mcp_config.json'),
      (existing) => {
        const nextServers = { ...(existing.mcpServers || {}) };
        delete nextServers['codebase-memory-mcp'];
        delete nextServers['memory-decisions'];
        nextServers.context7 = context7Server;
        return { ...existing, mcpServers: nextServers };
      },
      opts,
    ),
  );

  // 2. Wire global SessionStart hook in ~/.gemini/config/hooks.json for Main Agent + subagents
  const sessionStartCmd = `node "${path.join(ctx.repoRoot, 'core', 'hooks', 'session_start.mjs').replace(/\\/g, '/')}"`;
  results.push(
    writeJsonMerged(
      path.join(geminiConfigDir, 'hooks.json'),
      (existing) => {
        const next = { ...existing };
        delete next['dev-session-snapshot'];
        delete next['dev-stop-hygiene'];
        next['agent-kit-session-snapshot'] = {
          SessionStart: [{ type: 'command', command: sessionStartCmd, timeout: 8 }],
        };
        return next;
      },
      opts,
    ),
  );

  // 3. Sync core/rules/*.md -> ~/.gemini/config/rules/*.md and remove obsolete rules
  const rulesSrcDir = path.join(ctx.repoRoot, 'core', 'rules');
  const rulesTargetDir = path.join(geminiConfigDir, 'rules');
  for (const obsolete of OBSOLETE_RULES) {
    const removed = removePathIfExists(path.join(rulesTargetDir, obsolete), opts);
    if (removed) results.push(removed);
  }
  for (const file of fs.readdirSync(rulesSrcDir).filter((f) => f.endsWith('.md')).sort()) {
    const raw = fs.readFileSync(path.join(rulesSrcDir, file), 'utf8');
    const resolved = resolvePortableText(raw, ctx);
    results.push(writeTextIfChanged(path.join(rulesTargetDir, file), resolved, opts));
  }

  // 4. Expose core/skills/* globally in ~/.agents/skills/* (remove direct skills root junction or legacy links)
  const skillsSrcDir = path.join(ctx.repoRoot, 'core', 'skills');
  const rootSkillStat = lstatSafe(agentsSkillsDir);
  if (rootSkillStat?.isSymbolicLink()) {
    try {
      if (isPathInsideOrEqual(skillsSrcDir, readLinkTargetResolved(agentsSkillsDir))) {
        if (!opts.dryRun) fs.unlinkSync(agentsSkillsDir);
        results.push({ path: agentsSkillsDir, status: 'removed', backupPath: null });
      }
    } catch { /* ignore */ }
  }
  for (const legacy of LEGACY_SKILLS) {
    const removed = removeOwnedLink(path.join(agentsSkillsDir, legacy), skillsSrcDir, opts);
    if (removed) results.push(removed);
  }
  const skillNames = fs
    .readdirSync(skillsSrcDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  for (const skill of skillNames) {
    results.push(ensureDirLink(path.join(skillsSrcDir, skill), path.join(agentsSkillsDir, skill), opts));
  }

  // 5. Clean up legacy `design` plugin and zombie per-plugin hooks/scripts/skills links
  for (const legacyPath of [
    path.join(geminiConfigDir, 'plugins', 'design'),
    path.join(ctx.homeDir, '.gemini', 'antigravity', 'plugin_data', 'design'),
  ]) {
    const removed = removePathIfExists(legacyPath, opts);
    if (removed) results.push(removed);
  }

  const devAgentsDir = path.join(geminiConfigDir, 'plugins', 'dev', 'agents');
  for (const p of [
    path.join(devAgentsDir, 'hooks'),
    path.join(devAgentsDir, 'scripts'),
    path.join(devAgentsDir, 'hooks.json'),
  ]) {
    const removed = removePathIfExists(p, opts);
    if (removed) results.push(removed);
  }
  results.push(...cleanupOwnedSkillDir(path.join(devAgentsDir, 'skills'), skillsSrcDir, opts));
  const reviewerAgentsDir = path.join(geminiConfigDir, 'plugins', 'reviewer', 'agents');
  results.push(...cleanupOwnedSkillDir(path.join(reviewerAgentsDir, 'skills'), skillsSrcDir, opts));

  // 6. Render plugins/{dev,reviewer}/plugin.json and agents/*.md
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
