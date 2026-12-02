import fs from 'node:fs';
import path from 'node:path';

export function formatBackupTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-').slice(0, 19) + 'Z';
}

export function ensureDir(dirPath, { dryRun = false } = {}) {
  if (fs.existsSync(dirPath)) return;
  if (!dryRun) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

export function lstatSafe(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch {
    return null;
  }
}

export function isPathInsideOrEqual(baseDir, candidatePath) {
  const normBase = path.resolve(baseDir).replace(/^\\\\\?\\/, '').toLowerCase();
  const normCandidate = path.resolve(candidatePath).replace(/^\\\\\?\\/, '').toLowerCase();
  return normCandidate === normBase || normCandidate.startsWith(normBase + path.sep);
}

export function readLinkTargetResolved(linkPath) {
  const rawTarget = fs.readlinkSync(linkPath).replace(/^\\\\\?\\/, '');
  return path.resolve(path.dirname(linkPath), rawTarget);
}

/**
 * Safely remove a file, directory, or symbolic link/junction if it exists.
 */
export function removePathIfExists(targetPath, { dryRun = false } = {}) {
  const stat = lstatSafe(targetPath);
  if (!stat) return null;
  if (!dryRun) {
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(targetPath);
    } else if (stat.isDirectory()) {
      fs.rmSync(targetPath, { recursive: true, force: true });
    } else {
      fs.unlinkSync(targetPath);
    }
  }
  return { path: targetPath, status: 'removed', backupPath: null };
}

/**
 * Remove a symbolic link/junction only if its target resolves inside `ownedParentDir`.
 */
export function removeOwnedLink(linkPath, ownedParentDir, { dryRun = false } = {}) {
  const stat = lstatSafe(linkPath);
  if (!stat || !stat.isSymbolicLink()) return null;
  try {
    const target = readLinkTargetResolved(linkPath);
    if (!isPathInsideOrEqual(ownedParentDir, target)) return null;
    if (!dryRun) fs.unlinkSync(linkPath);
    return { path: linkPath, status: 'removed', backupPath: null };
  } catch {
    return null;
  }
}

export function uniqueBackupPath(targetPath, timestamp = formatBackupTimestamp()) {
  const base = `${targetPath}.bak.${timestamp}`;
  if (!lstatSafe(base)) return base;
  let i = 1;
  while (lstatSafe(`${base}.${i}`)) i++;
  return `${base}.${i}`;
}

/**
 * Create a timestamped backup of an existing non-symlink file or directory.
 */
export function backupPathIfNeeded(targetPath, { dryRun = false, noBackup = false, timestamp, move = false } = {}) {
  if (noBackup) return null;
  const stat = lstatSafe(targetPath);
  if (!stat || stat.isSymbolicLink()) return null;

  const backupPath = uniqueBackupPath(targetPath, timestamp);
  if (!dryRun) {
    if (move || stat.isDirectory()) {
      fs.renameSync(targetPath, backupPath);
    } else {
      fs.copyFileSync(targetPath, backupPath);
    }
  }
  return backupPath;
}

/**
 * Idempotently write a text file only when content differs.
 */
export function writeTextIfChanged(targetPath, content, opts = {}) {
  const { dryRun = false } = opts;
  const stat = lstatSafe(targetPath);
  const existed = Boolean(stat);

  if (stat && !stat.isSymbolicLink() && stat.isDirectory()) {
    throw new Error(`Expected file at ${targetPath}, found directory`);
  }

  if (stat && !stat.isSymbolicLink() && stat.isFile()) {
    const existing = fs.readFileSync(targetPath, 'utf8');
    if (existing === content) {
      return { path: targetPath, status: 'unchanged', backupPath: null };
    }
  }

  const backupPath = existed ? backupPathIfNeeded(targetPath, opts) : null;
  if (!dryRun) {
    ensureDir(path.dirname(targetPath), opts);
    if (stat && stat.isSymbolicLink()) {
      fs.unlinkSync(targetPath);
    }
    fs.writeFileSync(targetPath, content, 'utf8');
  }

  return {
    path: targetPath,
    status: existed ? 'updated' : 'created',
    backupPath,
  };
}

/**
 * Safely read, merge, and idempotently write a JSON file.
 */
export function writeJsonMerged(targetPath, mergeFn, opts = {}) {
  const stat = lstatSafe(targetPath);
  let readableFile = Boolean(stat && stat.isFile());
  if (!readableFile && stat && stat.isSymbolicLink()) {
    try {
      readableFile = fs.statSync(targetPath).isFile();
    } catch {
      readableFile = false;
    }
  }
  let existing = {};
  if (readableFile) {
    const raw = fs.readFileSync(targetPath, 'utf8').trim();
    if (raw.length > 0) {
      try {
        existing = JSON.parse(raw);
      } catch (err) {
        throw new Error(`Refusing to overwrite invalid JSON at ${targetPath}: ${err.message}`);
      }
    }
  }

  const next = mergeFn(structuredClone(existing));
  const serialized = JSON.stringify(next, null, 2) + '\n';
  return writeTextIfChanged(targetPath, serialized, opts);
}

/**
 * Create a directory junction (Windows) or symlink (POSIX), backing up any existing real directory.
 */
export function ensureDirLink(sourceDir, targetDir, opts = {}) {
  const { dryRun = false } = opts;
  const resolvedSource = path.resolve(sourceDir);
  if (!fs.existsSync(resolvedSource)) {
    throw new Error(`Source directory does not exist: ${resolvedSource}`);
  }

  // Guard against self-clobbering when an ancestor of targetDir is already a junction/symlink to sourceDir's parent.
  const targetParent = path.dirname(targetDir);
  if (fs.existsSync(targetParent)) {
    const realSource = fs.realpathSync(resolvedSource);
    const realViaParent = path.join(fs.realpathSync(targetParent), path.basename(targetDir));
    if (realViaParent.toLowerCase() === realSource.toLowerCase()) {
      return { path: targetDir, status: 'unchanged', backupPath: null };
    }
  }

  const stat = lstatSafe(targetDir);
  if (stat && stat.isSymbolicLink()) {
    try {
      const currentTarget = path.resolve(path.dirname(targetDir), fs.readlinkSync(targetDir));
      if (currentTarget.toLowerCase() === resolvedSource.toLowerCase()) {
        return { path: targetDir, status: 'unchanged', backupPath: null };
      }
    } catch {
      // fall through and relink
    }
    if (!dryRun) fs.unlinkSync(targetDir);
  } else if (stat) {
    const backupPath = backupPathIfNeeded(targetDir, { ...opts, move: true });
    if (!dryRun && !backupPath && stat.isDirectory()) {
      fs.rmSync(targetDir, { recursive: true, force: true });
    } else if (!dryRun && !backupPath) {
      fs.unlinkSync(targetDir);
    }
    if (!dryRun) {
      ensureDir(path.dirname(targetDir), opts);
      linkOrCopyDir(resolvedSource, targetDir);
    }
    return { path: targetDir, status: 'updated', backupPath };
  }

  if (!dryRun) {
    ensureDir(path.dirname(targetDir), opts);
    linkOrCopyDir(resolvedSource, targetDir);
  }
  return { path: targetDir, status: stat ? 'updated' : 'created', backupPath: null };
}

function linkOrCopyDir(sourceDir, targetDir) {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  try {
    fs.symlinkSync(sourceDir, targetDir, linkType);
  } catch (err) {
    if (err.code === 'EPERM' || err.code === 'EACCES') {
      fs.cpSync(sourceDir, targetDir, { recursive: true });
    } else {
      throw err;
    }
  }
}

/**
 * Replace or append a managed markdown block delimited by start/end HTML comments.
 */
export function syncManagedBlock(
  existingContent,
  managedBody,
  {
    startMarker = '<!-- agent-kit:start -->',
    endMarker = '<!-- agent-kit:end -->',
  } = {},
) {
  const normalized = existingContent.replace(/\r\n/g, '\n');
  const block = `${startMarker}\n${managedBody.trimEnd()}\n${endMarker}`;
  const startIdx = normalized.indexOf(startMarker);
  const endIdx = normalized.indexOf(endMarker);

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = normalized.slice(0, startIdx);
    const after = normalized.slice(endIdx + endMarker.length);
    const result = `${before}${block}${after}`;
    return result.endsWith('\n') ? result : `${result}\n`;
  }

  if (startIdx !== -1 || endIdx !== -1) {
    throw new Error(`Corrupted managed markers (${startMarker} / ${endMarker}); refusing to overwrite.`);
  }

  if (normalized.trim().length === 0) {
    return `${block}\n`;
  }
  return `${normalized.trimEnd()}\n\n${block}\n`;
}

/**
 * Parse a TOML document into ordered sections, preserving all unknown sections, comments, and formatting.
 * Handles multi-line triple-quoted strings so `[brackets]` inside strings are not treated as headers.
 */
export function mergeTomlSections(existingToml, desiredSections, { removeSections = [] } = {}) {
  const lines = existingToml.length > 0 ? existingToml.replace(/\r\n/g, '\n').split('\n') : [];
  const sections = [];
  let current = { name: null, lines: [] };
  let inTripleQuote = null;

  for (const line of lines) {
    if (inTripleQuote) {
      current.lines.push(line);
      if (line.includes(inTripleQuote)) {
        inTripleQuote = null;
      }
      continue;
    }

    const trimmedLine = line.trimStart();
    if (!trimmedLine.startsWith('#')) {
      const tripleMatch = line.match(/("""|''')/);
      if (tripleMatch) {
        const q = tripleMatch[1];
        const firstIdx = line.indexOf(q);
        const hashIdx = line.indexOf('#');
        if (hashIdx === -1 || firstIdx < hashIdx) {
          const secondIdx = line.indexOf(q, firstIdx + 3);
          if (secondIdx === -1) {
            inTripleQuote = q;
          }
        }
      }
    }

    const headerMatch = line.match(/^\s*\[([^[\]]+)\]\s*(?:#.*)?$/);
    if (headerMatch) {
      sections.push(current);
      current = { name: headerMatch[1].trim(), lines: [line] };
      continue;
    }

    current.lines.push(line);
  }
  sections.push(current);

  const removeSet = new Set(removeSections);
  const shouldRemove = (name) =>
    Boolean(name) && (removeSet.has(name) || removeSections.some((prefix) => name.startsWith(`${prefix}.`)));

  const seen = new Set();
  const outputSections = [];

  for (const sec of sections) {
    if (sec.name && Object.prototype.hasOwnProperty.call(desiredSections, sec.name)) {
      seen.add(sec.name);
      const spec = desiredSections[sec.name];
      const existingEnabledMatch = sec.lines.join('\n').match(/^\s*enabled\s*=\s*(true|false)\s*$/m);
      const enabled = existingEnabledMatch ? existingEnabledMatch[1] === 'true' : spec.defaultEnabled;
      const rendered = spec.render(enabled).trimEnd().split('\n');
      const hadTrailingBlank = sec.lines.length > 0 && sec.lines[sec.lines.length - 1].trim() === '';
      if (hadTrailingBlank) {
        rendered.push('');
      }
      outputSections.push(rendered);
    } else if (shouldRemove(sec.name)) {
      continue;
    } else {
      outputSections.push(sec.lines);
    }
  }

  for (const [name, spec] of Object.entries(desiredSections)) {
    if (seen.has(name)) continue;
    const rendered = spec.render(spec.defaultEnabled).trimEnd().split('\n');
    const hasContent = outputSections.some((s) => s.some((l) => l.length > 0));
    const lastSec = outputSections[outputSections.length - 1];
    const lastEndedBlank = lastSec && lastSec.length > 0 && lastSec[lastSec.length - 1].trim() === '';
    outputSections.push(!hasContent || lastEndedBlank ? rendered : ['', ...rendered]);
  }

  const joined = outputSections
    .flat()
    .join('\n')
    .replace(/\n+$/g, '');
  return joined.length > 0 ? `${joined}\n` : '';
}

const KNOWN_KIT_HOOK_RE = /(?:^|\/)core\/hooks\/(?:session_start|codex|stop_hygiene|subagent_start|subagent_stop)\.mjs(?:["'\s]|$)/i;

/**
 * Returns true if a hook command string belongs to agent-kit.
 */
export function isAgentKitHookCommand(command, repoRoot = '') {
  if (typeof command !== 'string' || !command.trim()) return false;
  const normCmd = command.replace(/\\/g, '/').toLowerCase();
  if (repoRoot) {
    const normHooksDir = `${path.resolve(repoRoot).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()}/core/hooks/`;
    if (normCmd.includes(normHooksDir)) return true;
  }
  if (normCmd.includes('agent-kit/core/hooks/')) return true;
  return KNOWN_KIT_HOOK_RE.test(normCmd);
}

function filterOwnedHookEntries(entries, isOwnedCommand) {
  if (!Array.isArray(entries)) return { kept: [], removedCount: 0 };
  const kept = [];
  let removedCount = 0;
  for (const entry of entries) {
    if (entry && typeof entry === 'object' && Array.isArray(entry.hooks)) {
      const remainingHooks = entry.hooks.filter((h) => !isOwnedCommand(h?.command));
      const removedHere = entry.hooks.length - remainingHooks.length;
      removedCount += removedHere;
      if (removedHere === 0) {
        kept.push(entry);
      } else if (remainingHooks.length > 0) {
        kept.push({ ...entry, hooks: remainingHooks });
      }
    } else if (entry && typeof entry === 'object' && typeof entry.command === 'string' && isOwnedCommand(entry.command)) {
      removedCount += 1;
    } else {
      kept.push(entry);
    }
  }
  return { kept, removedCount };
}

/**
 * Non-destructively merge agent-kit hook entries into Claude/Codex `hooks` maps:
 * preserves all user-defined hooks across SessionStart, Stop, SubagentStart, SubagentStop, etc.,
 * only updating or removing entries owned by agent-kit.
 */
export function mergeHookEventGroups(existingHooks, { upsert = {}, removeOwnedFrom = [] } = {}, isOwnedCommand) {
  const nextHooks = { ...existingHooks };

  for (const event of removeOwnedFrom) {
    if (!Array.isArray(nextHooks[event])) continue;
    const { kept, removedCount } = filterOwnedHookEntries(nextHooks[event], isOwnedCommand);
    if (removedCount > 0) {
      if (kept.length === 0) delete nextHooks[event];
      else nextHooks[event] = kept;
    }
  }

  for (const [event, desiredGroup] of Object.entries(upsert)) {
    const existingList = Array.isArray(nextHooks[event]) ? nextHooks[event] : [];
    const { kept } = filterOwnedHookEntries(existingList, isOwnedCommand);
    nextHooks[event] = [...kept, desiredGroup];
  }

  return nextHooks;
}
