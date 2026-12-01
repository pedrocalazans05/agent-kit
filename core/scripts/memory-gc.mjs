#!/usr/bin/env node
/**
 * Compacts and audits ~/.agent-memory/memory-decisions.jsonl.
 * Dry-run by default: groups entities/relations by repo tag/prefix,
 * deduplicates observations/entities/relations, and flags empty/stale entries.
 * With --apply, creates a timestamped .bak backup before compacting.
 *
 * Usage:
 *   memory-gc [--apply] [--file <path>] [--prune-empty] [--json]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function defaultMemoryDecisionsPath(env = process.env) {
  if (typeof env.MEMORY_DECISIONS_PATH === 'string' && env.MEMORY_DECISIONS_PATH.trim()) {
    return path.resolve(env.MEMORY_DECISIONS_PATH.trim());
  }
  return path.join(env.USERPROFILE || env.HOME || os.homedir(), '.agent-memory', 'memory-decisions.jsonl');
}

export function parseMemoryGcArgs(argv) {
  const args = argv.slice(2);
  let apply = false;
  let file = null;
  let pruneEmpty = false;
  let json = false;
  let help = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--apply') apply = true;
    else if (a === '--prune-empty') pruneEmpty = true;
    else if (a === '--json') json = true;
    else if (a === '--help' || a === '-h') help = true;
    else if (a === '--file' && args[i + 1]) file = args[++i];
    else if (a.startsWith('--file=')) file = a.slice('--file='.length);
    else throw new Error(`Unknown option: ${a}`);
  }

  return { apply, file, pruneEmpty, json, help };
}

export function inferRepoTag(entity) {
  const fields = [
    entity.entityType || '',
    entity.name || '',
    ...(Array.isArray(entity.observations) ? entity.observations : []),
  ];

  for (const field of fields) {
    if (typeof field !== 'string') continue;
    const tagMatch = /\brepo:([A-Za-z0-9._-]+)/i.exec(field);
    if (tagMatch) return tagMatch[1];
  }

  for (const field of fields) {
    if (typeof field !== 'string') continue;
    const winPath = /(?:[A-Za-z]:\\(?:Users\\[^\\]+|Development|Games|Projects|Code|src|repos)\\)([A-Za-z0-9._-]+)/i.exec(field);
    if (winPath) return winPath[1];
    const bracket = /^\[([A-Za-z0-9._-]+)\]/.exec(field.trim());
    if (bracket) return bracket[1];
  }

  return '(global)';
}

function formatTimestamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-').slice(0, 19) + 'Z';
}

export function analyzeAndCompactMemory(rawText, { pruneEmpty = false } = {}) {
  const lines = String(rawText || '').split(/\r?\n/);
  const entityMap = new Map();
  const relations = [];
  const otherRecords = [];
  let malformedLines = 0;
  let rawEntityRecords = 0;
  let rawRelationRecords = 0;
  let rawObservations = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      malformedLines++;
      continue;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      malformedLines++;
      continue;
    }

    if (obj.type === 'entity' && typeof obj.name === 'string' && obj.name.trim()) {
      rawEntityRecords++;
      const name = obj.name.trim();
      const entityType = typeof obj.entityType === 'string' ? obj.entityType.trim() : '';
      const obsIn = Array.isArray(obj.observations) ? obj.observations : [];
      rawObservations += obsIn.length;

      let rec = entityMap.get(name);
      if (!rec) {
        rec = {
          type: 'entity',
          name,
          entityType,
          observations: [],
          _obsSeen: new Set(),
        };
        entityMap.set(name, rec);
      } else if (!rec.entityType && entityType) {
        rec.entityType = entityType;
      }

      for (const rawObs of obsIn) {
        if (typeof rawObs !== 'string') continue;
        const obs = rawObs.trim();
        if (!obs) continue;
        if (!rec._obsSeen.has(obs)) {
          rec._obsSeen.add(obs);
          rec.observations.push(obs);
        }
      }
    } else if (
      obj.type === 'relation' &&
      typeof obj.from === 'string' &&
      typeof obj.to === 'string' &&
      typeof obj.relationType === 'string'
    ) {
      rawRelationRecords++;
      relations.push({
        type: 'relation',
        from: obj.from.trim(),
        to: obj.to.trim(),
        relationType: obj.relationType.trim(),
      });
    } else {
      otherRecords.push(obj);
    }
  }

  // Deduplicate relations
  const relSeen = new Set();
  const uniqueRelations = [];
  for (const rel of relations) {
    const key = `${rel.from}\0${rel.relationType}\0${rel.to}`;
    if (!relSeen.has(key)) {
      relSeen.add(key);
      uniqueRelations.push(rel);
    }
  }

  const emptyEntities = [];
  const duplicateObservationsRemoved =
    rawObservations - [...entityMap.values()].reduce((acc, e) => acc + e.observations.length, 0);
  const duplicateEntitiesMerged = rawEntityRecords - entityMap.size;
  const duplicateRelationsRemoved = rawRelationRecords - uniqueRelations.length;

  const finalEntities = [];
  const groups = new Map();
  const entityRepoMap = new Map();

  for (const rec of entityMap.values()) {
    const cleanEntity = {
      type: 'entity',
      name: rec.name,
      entityType: rec.entityType,
      observations: rec.observations,
    };
    const isEmpty = cleanEntity.observations.length === 0;
    if (isEmpty) emptyEntities.push(cleanEntity.name);
    if (pruneEmpty && isEmpty) continue;

    finalEntities.push(cleanEntity);
    const tag = inferRepoTag(cleanEntity);
    entityRepoMap.set(cleanEntity.name, tag);
    if (!groups.has(tag)) groups.set(tag, { entities: [], relations: 0 });
    groups.get(tag).entities.push(cleanEntity.name);
  }

  const finalEntityNames = new Set(finalEntities.map((e) => e.name));
  const orphanedRelations = [];
  const finalRelations = [];
  for (const rel of uniqueRelations) {
    const isOrphan = !finalEntityNames.has(rel.from) || !finalEntityNames.has(rel.to);
    if (isOrphan) {
      orphanedRelations.push(`${rel.from} -[${rel.relationType}]-> ${rel.to}`);
    }
    finalRelations.push(rel);
    const tag = entityRepoMap.get(rel.from) || entityRepoMap.get(rel.to) || '(global)';
    if (!groups.has(tag)) groups.set(tag, { entities: [], relations: 0 });
    groups.get(tag).relations++;
  }

  const outputLines = [
    ...finalEntities.map((e) => JSON.stringify(e)),
    ...finalRelations.map((r) => JSON.stringify(r)),
    ...otherRecords.map((o) => JSON.stringify(o)),
  ];
  const compactedText = outputLines.length > 0 ? `${outputLines.join('\n')}\n` : '';
  const normalizedOriginal = String(rawText || '').replace(/\r\n/g, '\n');
  const changed = compactedText !== normalizedOriginal;

  return {
    changed,
    compactedText,
    stats: {
      rawEntityRecords,
      uniqueEntities: finalEntities.length,
      duplicateEntitiesMerged,
      rawObservations,
      uniqueObservations: finalEntities.reduce((acc, e) => acc + e.observations.length, 0),
      duplicateObservationsRemoved,
      rawRelationRecords,
      uniqueRelations: finalRelations.length,
      duplicateRelationsRemoved,
      malformedLines,
    },
    groups: Object.fromEntries([...groups.entries()].sort(([a], [b]) => a.localeCompare(b))),
    flags: {
      emptyEntities,
      orphanedRelations,
    },
  };
}

export function runMemoryGc({ filePath = null, apply = false, pruneEmpty = false, timestamp = formatTimestamp() } = {}) {
  const targetPath = path.resolve(filePath || defaultMemoryDecisionsPath());
  if (!fs.existsSync(targetPath)) {
    return {
      ok: true,
      missing: true,
      filePath: targetPath,
      apply,
      backupPath: null,
      changed: false,
      stats: null,
      groups: {},
      flags: { emptyEntities: [], orphanedRelations: [] },
    };
  }

  const stat = fs.lstatSync(targetPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Refusing to process non-regular or symlinked memory file: ${targetPath}`);
  }

  const rawText = fs.readFileSync(targetPath, 'utf8').replace(/^\uFEFF/, '');
  const analysis = analyzeAndCompactMemory(rawText, { pruneEmpty });

  let backupPath = null;
  if (apply && analysis.changed) {
    backupPath = `${targetPath}.bak.${timestamp}`;
    let idx = 1;
    while (fs.existsSync(backupPath)) {
      backupPath = `${targetPath}.bak.${timestamp}.${idx++}`;
    }
    fs.copyFileSync(targetPath, backupPath);
    fs.writeFileSync(targetPath, analysis.compactedText, 'utf8');
  }

  return {
    ok: true,
    missing: false,
    filePath: targetPath,
    apply,
    backupPath,
    changed: analysis.changed,
    stats: analysis.stats,
    groups: analysis.groups,
    flags: analysis.flags,
  };
}

export function formatMemoryGcReport(rep) {
  if (rep.missing) {
    return `[memory-gc] File not found: ${rep.filePath} (nothing to compact)`;
  }

  const s = rep.stats;
  const mode = rep.apply ? 'apply' : 'dry-run';
  const lines = [
    `[memory-gc (${mode})] ${rep.filePath}`,
    `  Entities: ${s.uniqueEntities} (merged ${s.duplicateEntitiesMerged}) | Observations: ${s.uniqueObservations} (deduped ${s.duplicateObservationsRemoved})`,
    `  Relations: ${s.uniqueRelations} (deduped ${s.duplicateRelationsRemoved}) | Malformed lines: ${s.malformedLines}`,
  ];

  const groupEntries = Object.entries(rep.groups || {});
  if (groupEntries.length > 0) {
    lines.push('  Groups:');
    for (const [tag, g] of groupEntries) {
      lines.push(`    - ${tag}: ${g.entities.length} entities, ${g.relations} relations`);
    }
  }

  if (rep.flags.emptyEntities.length > 0) {
    lines.push(`  Flagged empty entities (0 observations): ${rep.flags.emptyEntities.join(', ')}`);
  }
  if (rep.flags.orphanedRelations.length > 0) {
    lines.push(`  Flagged orphaned relations: ${rep.flags.orphanedRelations.join('; ')}`);
  }

  if (rep.apply) {
    lines.push(
      rep.changed
        ? `  Applied compaction (backup: ${rep.backupPath}).`
        : '  Already compact; no changes written.',
    );
  } else {
    lines.push(rep.changed ? '  Dry-run: run with --apply to write .bak backup and compact.' : '  Already compact.');
  }

  return lines.join('\n');
}

function main() {
  const opts = parseMemoryGcArgs(process.argv);
  if (opts.help) {
    console.log('Usage: memory-gc [--apply] [--file <path>] [--prune-empty] [--json]');
    return 0;
  }
  const report = runMemoryGc({
    filePath: opts.file,
    apply: opts.apply,
    pruneEmpty: opts.pruneEmpty,
  });
  console.log(opts.json ? JSON.stringify(report, null, 2) : formatMemoryGcReport(report));
  return 0;
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntrypoint) {
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(`memory-gc error: ${err.message}`);
    process.exitCode = 1;
  }
}
