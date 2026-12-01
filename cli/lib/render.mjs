import fs from 'node:fs';
import path from 'node:path';

/**
 * Replace hardcoded development-machine paths in markdown rules/bodies with resolved runtime paths.
 */
export function resolvePortableText(text, ctx) {
  const repoFwd = ctx.repoRoot.replace(/\\/g, '/');
  const memFwd = ctx.memoryDecisionsPath.replace(/\\/g, '/');
  return text
    .replace(/C:\\Users\\Pedro\\agent-kit/g, ctx.repoRoot)
    .replace(/C:\/Users\/Pedro\/agent-kit/g, repoFwd)
    .replace(/C:\\Users\\Pedro\\.agent-memory\\memory-decisions\.jsonl/g, ctx.memoryDecisionsPath)
    .replace(/C:\/Users\/Pedro\/\.agent-memory\/memory-decisions\.jsonl/g, memFwd)
    .replace(/D:\\Development\\opengrep-rules/g, ctx.opengrepRulesDir)
    .replace(/D:\\Development\\postgresql-19\.0-1-windows-x64-binaries\\pgsql\\bin/g, ctx.postgresBinDir || 'psql');
}

export function readAgentBody(ctx, name) {
  const bodyPath = path.join(ctx.repoRoot, 'core', 'agents', `${name}.body.md`);
  const raw = fs.readFileSync(bodyPath, 'utf8');
  return resolvePortableText(raw, ctx);
}

/**
 * Strip YAML frontmatter (`--- ... ---`) from a rules markdown file and return trimmed body.
 */
function stripFrontmatter(md) {
  const normalized = md.replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n[\s\S]*?\n---\n*/);
  return (match ? normalized.slice(match[0].length) : normalized).trim();
}

export function renderCombinedRules(ctx) {
  const rulesDir = path.join(ctx.repoRoot, 'core', 'rules');
  const files = fs
    .readdirSync(rulesDir)
    .filter((f) => f.endsWith('.md'))
    .sort();
  const sections = files.map((file) => {
    const raw = fs.readFileSync(path.join(rulesDir, file), 'utf8');
    return resolvePortableText(stripFrontmatter(raw), ctx);
  });
  return sections.join('\n\n---\n\n');
}

export function tomlString(str) {
  return JSON.stringify(String(str));
}

export function tomlStringArray(arr) {
  return `[${arr.map((v) => tomlString(v)).join(', ')}]`;
}

export function yamlDoubleQuoted(str) {
  return JSON.stringify(String(str));
}
