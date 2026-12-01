import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import {
  acquireRepoCooldownLock,
  findMatchingIndexedProject,
  normalizeRepoPath,
  parseListProjectsOutput,
  resolveCodebaseMemoryExe,
  runStopReindex,
} from './stop_reindex.mjs';

describe('stop_reindex unit tests', () => {
  it('normalizeRepoPath normalizes Windows/POSIX slashes, trailing slashes, and case sensitivity', () => {
    assert.equal(normalizeRepoPath('D:\\Games\\xcl\\', { platform: 'win32' }), 'd:/games/xcl');
    assert.equal(normalizeRepoPath('d:/Games/XCL', { platform: 'win32' }), 'd:/games/xcl');
    assert.equal(normalizeRepoPath('\\\\?\\C:\\Users\\Pedro\\repo\\', { platform: 'win32' }), 'c:/users/pedro/repo');
    assert.equal(normalizeRepoPath('C:\\', { platform: 'win32' }), 'c:/');

    assert.equal(normalizeRepoPath('/Users/Pedro/Repo/', { platform: 'linux' }), '/Users/Pedro/Repo');
    assert.equal(normalizeRepoPath('/Users/Pedro/Repo', { platform: 'linux' }), '/Users/Pedro/Repo');
    assert.notEqual(
      normalizeRepoPath('/Users/Pedro/Repo', { platform: 'linux' }),
      normalizeRepoPath('/Users/pedro/repo', { platform: 'linux' }),
    );
  });

  it('parseListProjectsOutput handles JSON, MCP envelope, and tree text formats', () => {
    const jsonOut = JSON.stringify({
      projects: [
        { name: 'D-Games-xcl', root_path: 'D:/Games/xcl', branch: 'main' },
        { name: 'agent-kit', root_path: 'C:/Users/Pedro/agent-kit', branch: 'main' },
      ],
    });
    assert.equal(parseListProjectsOutput(jsonOut).length, 2);
    assert.equal(parseListProjectsOutput(jsonOut)[0].root_path, 'D:/Games/xcl');

    const envelopeOut = JSON.stringify({
      content: [
        {
          type: 'text',
          text: 'projects: 1  (cols: name root_path branch)\n  D-Games-xcl D:/Games/xcl rx580-mesh-vs-fallback\ntotal: 1\nreturned: 1\nhas_more: false\n',
        },
      ],
    });
    const fromEnvelope = parseListProjectsOutput(envelopeOut);
    assert.equal(fromEnvelope.length, 1);
    assert.equal(fromEnvelope[0].name, 'D-Games-xcl');
    assert.equal(fromEnvelope[0].root_path, 'D:/Games/xcl');
    assert.equal(fromEnvelope[0].branch, 'rx580-mesh-vs-fallback');

    const treeOut = 'projects: 1  (cols: name root_path branch)\n  My-Repo C:/My Repos/demo main\ntotal: 1\n';
    const fromTree = parseListProjectsOutput(treeOut);
    assert.equal(fromTree.length, 1);
    assert.equal(fromTree[0].root_path, 'C:/My Repos/demo');
    assert.equal(fromTree[0].branch, 'main');
  });

  it('findMatchingIndexedProject matches normalized root_path across Windows/POSIX slash & case differences', () => {
    const projects = [{ name: 'D-Games-xcl', root_path: 'D:/Games/xcl', branch: 'main' }];
    const hit = findMatchingIndexedProject(projects, 'd:\\games\\xcl\\', { platform: 'win32' });
    assert.ok(hit);
    assert.equal(hit.name, 'D-Games-xcl');
    assert.equal(findMatchingIndexedProject(projects, 'D:\\Games\\other', { platform: 'win32' }), null);
  });

  it('acquireRepoCooldownLock enforces per-repo cooldown window and allows after expiry', () => {
    const lockDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbm-lock-test-'));
    try {
      const repo = 'D:\\Games\\xcl';
      const first = acquireRepoCooldownLock(repo, { lockDir, cooldownMs: 15000, now: 100_000, platform: 'win32' });
      assert.equal(first.allowed, true);
      assert.ok(fs.existsSync(first.lockPath));

      const blocked = acquireRepoCooldownLock(repo, { lockDir, cooldownMs: 15000, now: 105_000, platform: 'win32' });
      assert.equal(blocked.allowed, false);
      assert.equal(blocked.remainingMs, 10_000);

      // Different repo is NOT blocked by first repo's lock
      const otherRepo = acquireRepoCooldownLock('D:\\Games\\other', { lockDir, cooldownMs: 15000, now: 105_000, platform: 'win32' });
      assert.equal(otherRepo.allowed, true);

      // After cooldown expires, same repo is allowed again
      const expired = acquireRepoCooldownLock(repo, { lockDir, cooldownMs: 15000, now: 116_000, platform: 'win32' });
      assert.equal(expired.allowed, true);
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
  });

  it('resolveCodebaseMemoryExe checks PATH and LOCALAPPDATA fallback without resolving CWD', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbm-exe-test-'));
    try {
      const exeName = process.platform === 'win32' ? 'codebase-memory-mcp.exe' : 'codebase-memory-mcp';
      const progDir = path.join(tmpDir, 'LocalAppData', 'Programs', 'codebase-memory-mcp');
      fs.mkdirSync(progDir, { recursive: true });
      const fakeExe = path.join(progDir, exeName);
      fs.writeFileSync(fakeExe, 'stub', 'utf8');

      const found = resolveCodebaseMemoryExe({
        env: { PATH: '.', LOCALAPPDATA: path.join(tmpDir, 'LocalAppData') },
        homeDir: tmpDir,
      });
      assert.equal(found, fakeExe);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runStopReindex skips unindexed repos, honors cooldown, and re-indexes only matching indexed repos via mock exec', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cbm-run-test-'));
    try {
      const indexedRepo = path.join(tmpDir, 'indexed-repo');
      const unindexedRepo = path.join(tmpDir, 'unindexed-repo');
      const lockDir = path.join(tmpDir, 'locks');
      fs.mkdirSync(indexedRepo, { recursive: true });
      fs.mkdirSync(unindexedRepo, { recursive: true });

      const calls = [];
      const mockExec = (exe, args) => {
        calls.push({ exe, args });
        if (args.includes('list_projects')) {
          return {
            ok: true,
            status: 0,
            stdout: JSON.stringify({
              projects: [{ name: 'idx', root_path: indexedRepo.replace(/\\/g, '/'), branch: 'main' }],
            }),
            stderr: '',
          };
        }
        return { ok: true, status: 0, stdout: '{"status":"ok"}', stderr: '' };
      };

      // 1. Unindexed repo -> list_projects called, index_repository NOT called
      const rUnindexed = runStopReindex(unindexedRepo, {
        exePath: 'C:/fake/codebase-memory-mcp.exe',
        lockDir,
        now: 10_000,
        execCmd: mockExec,
      });
      assert.equal(rUnindexed.action, 'skipped');
      assert.equal(rUnindexed.reason, 'not_indexed');
      assert.equal(calls.length, 1);

      // 2. Indexed repo -> list_projects + index_repository called
      const rIndexed = runStopReindex(indexedRepo, {
        exePath: 'C:/fake/codebase-memory-mcp.exe',
        lockDir,
        now: 10_000,
        execCmd: mockExec,
      });
      assert.equal(rIndexed.action, 'reindexed');
      assert.equal(calls.length, 3);
      assert.equal(calls[2].args[2], 'index_repository');
      assert.deepEqual(JSON.parse(calls[2].args[3]), { repo_path: indexedRepo.replace(/\\/g, '/') });

      // 3. Immediate repeat within cooldown -> zero exec calls
      const rCooldown = runStopReindex(indexedRepo, {
        exePath: 'C:/fake/codebase-memory-mcp.exe',
        lockDir,
        now: 15_000,
        cooldownMs: 15_000,
        execCmd: mockExec,
      });
      assert.equal(rCooldown.action, 'skipped');
      assert.equal(rCooldown.reason, 'cooldown');
      assert.equal(calls.length, 3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
