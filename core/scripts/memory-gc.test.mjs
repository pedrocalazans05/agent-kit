import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  analyzeAndCompactMemory,
  formatMemoryGcReport,
  inferRepoTag,
  parseMemoryGcArgs,
  runMemoryGc,
} from './memory-gc.mjs';

describe('memory-gc unit tests', () => {
  it('parseMemoryGcArgs parses --apply, --file, --prune-empty, and --json', () => {
    const opts = parseMemoryGcArgs(['node', 'memory-gc.mjs', '--apply', '--file', 'C:/tmp/mem.jsonl', '--json']);
    assert.equal(opts.apply, true);
    assert.equal(opts.file, 'C:/tmp/mem.jsonl');
    assert.equal(opts.json, true);
    assert.equal(opts.pruneEmpty, false);
  });

  it('inferRepoTag extracts repo:<name>, local repo paths, or bracket prefixes', () => {
    assert.equal(inferRepoTag({ name: 'x', entityType: 'repo:agent-kit', observations: [] }), 'agent-kit');
    assert.equal(
      inferRepoTag({ name: 'port', entityType: 'decision', observations: ['Lives at D:\\Games\\victory-rx580'] }),
      'victory-rx580',
    );
    assert.equal(inferRepoTag({ name: '[my-app] auth', entityType: 'rule', observations: [] }), 'my-app');
    assert.equal(inferRepoTag({ name: 'general', entityType: 'pref', observations: ['keep concise'] }), '(global)');
  });

  it('deduplicates entities/observations/relations and flags empty entities & orphaned relations', () => {
    const input = [
      JSON.stringify({
        type: 'entity',
        name: 'agent-kit CLI',
        entityType: 'repo:agent-kit',
        observations: ['Use --dry-run', 'Use --dry-run', '   '],
      }),
      JSON.stringify({
        type: 'entity',
        name: 'agent-kit CLI',
        entityType: 'repo:agent-kit',
        observations: ['Never push unrequested'],
      }),
      JSON.stringify({
        type: 'entity',
        name: 'empty-note',
        entityType: 'repo:agent-kit',
        observations: [],
      }),
      JSON.stringify({
        type: 'relation',
        from: 'agent-kit CLI',
        to: 'missing-entity',
        relationType: 'depends_on',
      }),
      JSON.stringify({
        type: 'relation',
        from: 'agent-kit CLI',
        to: 'missing-entity',
        relationType: 'depends_on',
      }),
      '{bad json',
    ].join('\n') + '\n';

    const res = analyzeAndCompactMemory(input);
    assert.equal(res.changed, true);
    assert.equal(res.stats.rawEntityRecords, 3);
    assert.equal(res.stats.uniqueEntities, 2);
    assert.equal(res.stats.duplicateEntitiesMerged, 1);
    assert.equal(res.stats.duplicateObservationsRemoved, 2);
    assert.equal(res.stats.uniqueRelations, 1);
    assert.equal(res.stats.duplicateRelationsRemoved, 1);
    assert.equal(res.stats.malformedLines, 1);
    assert.deepEqual(res.flags.emptyEntities, ['empty-note']);
    assert.deepEqual(res.flags.orphanedRelations, ['agent-kit CLI -[depends_on]-> missing-entity']);
    assert.ok(res.groups['agent-kit']);
    assert.equal(res.groups['agent-kit'].entities.length, 2);
  });

  it('runMemoryGc respects dry-run and writes a .bak backup before compacting with --apply', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-gc-'));
    try {
      const memFile = path.join(tmp, 'memory-decisions.jsonl');
      const original = [
        JSON.stringify({ type: 'entity', name: 'e1', entityType: 'repo:demo', observations: ['obs1', 'obs1'] }),
        JSON.stringify({ type: 'entity', name: 'e1', entityType: 'repo:demo', observations: ['obs2'] }),
      ].join('\n') + '\n';
      fs.writeFileSync(memFile, original, 'utf8');

      // Dry-run does not modify file or create backup
      const dry = runMemoryGc({ filePath: memFile, apply: false });
      assert.equal(dry.changed, true);
      assert.equal(dry.backupPath, null);
      assert.equal(fs.readFileSync(memFile, 'utf8'), original);
      const dryReport = formatMemoryGcReport(dry);
      assert.ok(dryReport.includes('Dry-run'));

      // Apply creates .bak.<timestamp> and compacts JSONL
      const applied = runMemoryGc({ filePath: memFile, apply: true, timestamp: '2026-12-01T00-00-00Z' });
      assert.equal(applied.changed, true);
      assert.ok(applied.backupPath && fs.existsSync(applied.backupPath));
      assert.equal(fs.readFileSync(applied.backupPath, 'utf8'), original);

      const compactedLines = fs.readFileSync(memFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(compactedLines.length, 1);
      assert.deepEqual(compactedLines[0].observations, ['obs1', 'obs2']);

      // Re-running is idempotent
      const second = runMemoryGc({ filePath: memFile, apply: true });
      assert.equal(second.changed, false);
      assert.equal(second.backupPath, null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
