#!/usr/bin/env node
/**
 * Lightweight SessionStart hook (zero subprocesses, zero raw package.json script body injection).
 * Detects project stacks & canonical verification commands and exits silently ({}) outside code repos.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_MESSAGE_CHARS = 1600;
const SCRIPT_ALLOWLIST = ['test', 'build', 'lint', 'typecheck'];

function safeReadBounded(filePath, maxBytes = 262144) {
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    const fd = fs.openSync(filePath, 'r');
    try {
      const len = Math.min(st.size, maxBytes);
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, 0);
      return buf.subarray(0, n).toString('utf8').replace(/^\uFEFF/, '');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

export function resolveTargetDir(payload) {
  const candidates = [];
  if (typeof payload?.cwd === 'string' && payload.cwd.trim()) candidates.push(payload.cwd.trim());
  if (Array.isArray(payload?.workspacePaths)) {
    for (const p of payload.workspacePaths) {
      if (typeof p === 'string' && p.trim()) candidates.push(p.trim());
    }
  }
  for (const dir of candidates) {
    try {
      if (fs.statSync(dir).isDirectory()) return path.resolve(dir);
    } catch { /* try next */ }
  }
  return null;
}

export function hasGitAncestor(startDir) {
  let cur = path.resolve(startDir);
  while (true) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return true;
    } catch {
      return false;
    }
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function formatRunnerCommand(pm, scriptKey) {
  if (scriptKey === 'test' && (pm === 'npm' || pm === 'pnpm' || pm === 'yarn' || pm === 'bun')) {
    return `${pm} test`;
  }
  if (pm === 'yarn') return `yarn ${scriptKey}`;
  return `${pm} run ${scriptKey}`;
}

export function detectProjectStacks(rootDir) {
  let entries = [];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return { stacks: [], commands: [], notes: [] };
  }

  const files = entries.filter((e) => e.isFile()).map((e) => e.name);
  const byLower = new Map(files.map((n) => [n.toLowerCase(), n]));
  const has = (lower) => byLower.has(lower);
  const get = (lower) => byLower.get(lower);

  const stacks = [];
  const commands = [];
  const notes = [];

  // 1. Node / TypeScript / JavaScript (allowlisted script keys only, never raw script bodies)
  if (has('package.json')) {
    let pm = 'npm';
    if (has('pnpm-lock.yaml')) pm = 'pnpm';
    else if (has('yarn.lock')) pm = 'yarn';
    else if (has('bun.lock') || has('bun.lockb')) pm = 'bun';

    const hasTs = files.some((n) => /^tsconfig(\..+)?\.json$/i.test(n));
    stacks.push(hasTs ? `TypeScript/Node (${pm})` : `JavaScript/Node (${pm})`);

    const raw = safeReadBounded(path.join(rootDir, get('package.json')));
    let matchedTypecheck = false;
    if (raw) {
      try {
        const pkg = JSON.parse(raw);
        const keys = pkg && typeof pkg === 'object' && pkg.scripts && typeof pkg.scripts === 'object'
          ? Object.keys(pkg.scripts)
          : [];
        for (const allow of SCRIPT_ALLOWLIST) {
          if (keys.includes(allow)) {
            commands.push(formatRunnerCommand(pm, allow));
            if (allow === 'typecheck') matchedTypecheck = true;
          }
        }
      } catch { /* ignore malformed package.json */ }
    }
    if (hasTs && !matchedTypecheck) {
      commands.push('npx tsc --noEmit');
    }
  }

  // 2. .NET / C#
  const dotnet = files.filter((n) => /\.(sln|slnx|csproj|fsproj)$/i.test(n));
  if (dotnet.length > 0) {
    stacks.push(`.NET (${dotnet.slice(0, 3).join(', ')})`);
    commands.push('dotnet build --no-restore', 'dotnet test --no-build');
  }

  // 3. Python
  if (has('pyproject.toml') || files.some((n) => /^requirements.*\.txt$/i.test(n)) || has('setup.py')) {
    const pyTools = has('uv.lock') ? ' (uv)' : has('poetry.lock') ? ' (poetry)' : '';
    stacks.push(`Python${pyTools}`);
    commands.push('uv run pytest', 'uvx ruff check .', 'uvx pyright');
    notes.push('Python on Windows: prefer `uv run` / `uvx` over the Windows Store `python` stub.');
  }

  // 4. Go
  if (has('go.mod')) {
    stacks.push('Go');
    commands.push('go vet ./...', 'go test ./...');
  }

  // 5. Rust
  if (has('cargo.toml')) {
    stacks.push('Rust (Cargo)');
    commands.push('cargo check', 'cargo nextest run', 'cargo clippy');
  }

  // 6. Java / Kotlin
  if (has('pom.xml')) {
    stacks.push('Java/Maven');
    commands.push('mvn test-compile', 'mvn test');
  } else if (has('build.gradle') || has('build.gradle.kts')) {
    stacks.push('Java/Kotlin (Gradle)');
    commands.push(has('gradlew.bat') ? '.\\gradlew.bat check' : 'gradle check');
  }

  // 7. PHP / Ruby / C-C++ / Infra
  if (has('composer.json')) stacks.push('PHP (Composer)');
  if (has('gemfile')) stacks.push('Ruby (Bundler)');
  if (has('cmakelists.txt')) stacks.push('C/C++ (CMake)');
  const infra = [];
  if (files.some((n) => /^dockerfile(\..+)?$/i.test(n))) infra.push('Docker');
  if (files.some((n) => /^docker-compose.*\.(yml|yaml)$/i.test(n))) infra.push('Compose');
  if (files.some((n) => /\.tf$/i.test(n))) infra.push('Terraform');
  if (fs.existsSync(path.join(rootDir, '.github', 'workflows'))) infra.push('GitHub Actions');
  if (infra.length > 0) stacks.push(`Infra/CI (${infra.join(', ')})`);

  return { stacks, commands: [...new Set(commands)].slice(0, 10), notes };
}

export function buildSnapshotMessage(targetDir) {
  const info = detectProjectStacks(targetDir);
  if (info.stacks.length === 0 && !hasGitAncestor(targetDir)) return null;

  const cleanDir = targetDir.replace(/[\u0000-\u001F\u007F-\u009F]/g, ' ');
  const lines = [
    '[SessionStart — Workspace Snapshot]',
    `- Workspace: ${cleanDir}`,
    `- Stacks: ${info.stacks.length ? info.stacks.join(' | ') : 'none detected at cwd (check repo root or subdirectories)'}`,
    `- Verification commands: ${info.commands.length ? info.commands.join(' ; ') : 'none auto-detected'}`,
    ...info.notes.map((n) => `- Note: ${n}`),
  ];
  const msg = lines.join('\n');
  return msg.length <= MAX_MESSAGE_CHARS ? msg : `${msg.slice(0, MAX_MESSAGE_CHARS - 16)}... [truncated]`;
}

function main() {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, ''); } catch { raw = ''; }
  let payload = {};
  try { payload = raw.trim() ? JSON.parse(raw) : {}; } catch { console.log('{}'); return; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) { console.log('{}'); return; }

  const targetDir = resolveTargetDir(payload);
  if (!targetDir) { console.log('{}'); return; }

  const message = buildSnapshotMessage(targetDir);
  if (!message) { console.log('{}'); return; }

  console.log(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: message } }] }));
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)).toLowerCase() === path.resolve(process.argv[1]).toLowerCase()) {
  main();
}
