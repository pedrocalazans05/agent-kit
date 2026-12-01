#!/usr/bin/env node
/**
 * Compact stdout/stderr wrapper for verbose test/build commands.
 * Zero third-party dependencies (Node.js stdlib only).
 *
 * Usage:
 *   compact-run [--max-lines <n>] [--max-chars <n>] -- <command> [args...]
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_MAX_LINES = 120;
const DEFAULT_MAX_CHARS = 8000;
const CMD_METACHAR_RE = /[&|<>^%!\r\n"]/;

export function parseCompactRunArgs(argv) {
  const args = argv.slice(2);
  let maxLines = DEFAULT_MAX_LINES;
  let maxChars = DEFAULT_MAX_CHARS;
  let help = false;
  let command = null;
  let cmdArgs = [];

  const sepIdx = args.indexOf('--');
  const flagSlice = sepIdx === -1 ? args : args.slice(0, sepIdx);
  const restSlice = sepIdx === -1 ? [] : args.slice(sepIdx + 1);

  const positional = [];
  for (let i = 0; i < flagSlice.length; i++) {
    const a = flagSlice[i];
    if ((a === '--max-lines' || a === '-l') && flagSlice[i + 1] !== undefined) {
      const n = Number(flagSlice[++i]);
      if (Number.isFinite(n) && n > 0) maxLines = Math.floor(n);
    } else if ((a === '--max-chars' || a === '-c') && flagSlice[i + 1] !== undefined) {
      const n = Number(flagSlice[++i]);
      if (Number.isFinite(n) && n > 0) maxChars = Math.floor(n);
    } else if (a === '--help' || a === '-h') {
      help = true;
    } else {
      positional.push(a);
    }
  }

  if (sepIdx !== -1) {
    command = restSlice[0] || null;
    cmdArgs = restSlice.slice(1);
  } else if (positional.length > 0) {
    command = positional[0];
    cmdArgs = positional.slice(1);
  }

  return { help, maxLines, maxChars, command, cmdArgs };
}

export function stripAnsi(text) {
  if (!text) return '';
  const withoutEsc = String(text)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '');

  return withoutEsc
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line;
      const segments = line.split('\r');
      // Keep the last non-empty carriage-return frame (handles progress spinners)
      for (let i = segments.length - 1; i >= 0; i--) {
        if (segments[i].length > 0) return segments[i];
      }
      return '';
    })
    .join('\n');
}

function isDiagnosticOrFailureLine(line) {
  if (/:\d+(?::\d+)?:\s*(?:error|warning|fatal|note)\b/i.test(line)) return true;
  if (/\b(?:error|failed|failure|fail|panic|panicked|fatal|exception|traceback|warn|warning|err!|assertionerror|typeerror|referenceerror|syntaxerror|not ok)\b/i.test(line)) {
    // Avoid misclassifying summary "0 failed, 0 errors, 0 warnings" as a failure context trigger
    if (/^\s*(?:ℹ\s+fail\s+0|0\s+failed|Tests:\s+.*\b0\s+failed)\b/i.test(line)) return false;
    return true;
  }
  return /^\s*(?:[✖✗✘×]|!!|E\s+|>\s+|\+\s+|-\s+|Expected\b|Received\b|Actual\b|at\s+.+:\d+(?::\d+)?|\d+\s*\|)/.test(line);
}

function isSummaryLine(line) {
  return (
    /^ℹ\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/.test(line) ||
    /^\s*(?:Test Files|Tests|Snapshots|Start at|Duration|Time|Summary\s+\[|test result:|Passed!?|Failed!?|Total tests|Build succeeded|Build FAILED|Finished\b)/.test(line) ||
    /^=+\s+.*\s+=+$/.test(line) ||
    /\b\d+\s+(?:passing|failing|passed|failed|skipped|warnings?|errors?)\b/i.test(line) ||
    /^(?:ok|PASS|FAIL)\s+\S+/.test(line)
  );
}

function isVerbosePassingLine(line) {
  if (!line || !line.trim()) return false;
  if (isDiagnosticOrFailureLine(line) || isSummaryLine(line)) return false;
  return (
    /^\s*(?:[✔✓√]|ok\s+\d+\b)/.test(line) ||
    /^\s*(?:PASS|PASSED)\b/.test(line) ||
    /\.\.\.\s*ok\s*$/.test(line) ||
    /^\s*(?:Compiling|Downloading|Fetching|Updating|Checking|Fresh|Restoring)\s+/.test(line)
  );
}

function capHeadTail(lines, maxLines, maxChars, buildNoticeLine) {
  const safeMaxLines = Math.max(3, maxLines);
  const safeMaxChars = Math.max(200, maxChars);

  const renderWithBudget = (headCount, tailCount, notice) => {
    const head = lines.slice(0, headCount);
    const tail = tailCount > 0 ? lines.slice(lines.length - tailCount) : [];
    const combined = [...head, notice, ...tail];
    return combined;
  };

  let headCount = Math.max(1, Math.floor((safeMaxLines - 1) * 0.35));
  let tailCount = Math.max(1, safeMaxLines - 1 - headCount);
  if (headCount + tailCount >= lines.length) {
    headCount = Math.max(1, Math.floor((lines.length - 1) * 0.35));
    tailCount = Math.max(1, lines.length - 1 - headCount);
  }

  let omitted = Math.max(0, lines.length - headCount - tailCount);
  let notice = buildNoticeLine(omitted);
  let resultLines = renderWithBudget(headCount, tailCount, notice);

  // Enforce maxChars strictly while keeping notice + as much tail/head as fits
  while (resultLines.join('\n').length > safeMaxChars && (headCount > 1 || tailCount > 1)) {
    if (headCount > 1 && headCount >= Math.floor(tailCount * 0.5)) {
      headCount -= 1;
    } else if (tailCount > 1) {
      tailCount -= 1;
    } else {
      headCount -= 1;
    }
    omitted = Math.max(0, lines.length - headCount - tailCount);
    notice = buildNoticeLine(omitted);
    resultLines = renderWithBudget(headCount, tailCount, notice);
  }

  let text = resultLines.join('\n');
  if (text.length > safeMaxChars) {
    // Edge case: a single massive line exceeds safeMaxChars; hard-slice tail/notice safely
    const suffix = `\n${notice}`;
    const room = Math.max(0, safeMaxChars - suffix.length);
    text = text.slice(0, room) + suffix;
    if (text.length > safeMaxChars) {
      text = text.slice(0, safeMaxChars);
    }
  }

  return text;
}

export function compactOutput(rawText, { maxLines = DEFAULT_MAX_LINES, maxChars = DEFAULT_MAX_CHARS, logPathPlaceholder = '<temp-log>' } = {}) {
  const cleanText = stripAnsi(rawText);
  const rawLines = cleanText.split('\n');
  if (cleanText.endsWith('\n') && rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const out = [];
  let passingRun = [];
  let collapsedCount = 0;
  let diagContext = 0;
  let blankRun = 0;

  const flushPassingRun = () => {
    if (passingRun.length === 0) return;
    if (passingRun.length >= 4) {
      collapsedCount += passingRun.length;
      out.push(`... [${passingRun.length} passing/verbose lines collapsed]`);
    } else {
      out.push(...passingRun);
    }
    passingRun = [];
  };

  for (const line of rawLines) {
    if (!line.trim()) {
      flushPassingRun();
      blankRun += 1;
      if (blankRun <= 1) out.push('');
      if (diagContext > 0) diagContext = Math.min(diagContext, 2);
      continue;
    }
    blankRun = 0;

    if (isDiagnosticOrFailureLine(line)) {
      flushPassingRun();
      diagContext = 8;
      out.push(line);
      continue;
    }

    if (diagContext > 0 && !isVerbosePassingLine(line) && !isSummaryLine(line)) {
      flushPassingRun();
      diagContext -= 1;
      out.push(line);
      continue;
    }
    diagContext = 0;

    if (isSummaryLine(line)) {
      flushPassingRun();
      out.push(line);
      continue;
    }

    if (isVerbosePassingLine(line)) {
      passingRun.push(line);
      continue;
    }

    flushPassingRun();
    out.push(line);
  }
  flushPassingRun();

  const compressedText = out.join('\n');
  if (out.length <= maxLines && compressedText.length <= maxChars) {
    return {
      cleanText,
      text: compressedText,
      truncated: false,
      collapsedCount,
      originalLineCount: rawLines.length,
      finalLineCount: out.length,
    };
  }

  const cappedText = capHeadTail(
    out,
    maxLines,
    maxChars,
    (omitted) => `... [TRUNCATED ${omitted} lines; full output (${rawLines.length} lines) saved to: ${logPathPlaceholder}]`,
  );

  return {
    cleanText,
    text: cappedText,
    truncated: true,
    collapsedCount,
    originalLineCount: rawLines.length,
    finalLineCount: cappedText.split('\n').length,
  };
}

function tryUnwrapNpmCmdShim(cmdFilePath) {
  try {
    const text = fs.readFileSync(cmdFilePath, 'utf8');
    const m = /"%?~?dp0%?[\\/]+([^"\r\n]+\.(?:m?c?js))"/i.exec(text);
    if (m) {
      const target = path.resolve(path.dirname(cmdFilePath), m[1]);
      if (fs.existsSync(target) && fs.statSync(target).isFile()) {
        return target;
      }
    }
  } catch {
    // Ignore
  }
  return null;
}

export function resolveCommandForSpawn(cmd, cmdArgs, env = process.env) {
  if (process.platform !== 'win32') {
    return { ok: true, command: cmd, args: cmdArgs };
  }

  const resolveCandidate = (candidate) => {
    const ext = path.extname(candidate).toLowerCase();
    if (ext === '.cmd' || ext === '.bat') {
      const jsTarget = tryUnwrapNpmCmdShim(candidate);
      if (jsTarget) {
        return { ok: true, command: process.execPath, args: [jsTarget, ...cmdArgs] };
      }
      if (CMD_METACHAR_RE.test(candidate) || cmdArgs.some((a) => CMD_METACHAR_RE.test(String(a)))) {
        return {
          ok: false,
          error: `Refusing to pass cmd metacharacters to batch wrapper: ${candidate}`,
        };
      }
      return {
        ok: true,
        command: env.ComSpec || 'cmd.exe',
        args: ['/d', '/c', candidate, ...cmdArgs],
      };
    }
    return { ok: true, command: candidate, args: cmdArgs };
  };

  if (path.isAbsolute(cmd) || cmd.includes('\\') || cmd.includes('/')) {
    const abs = path.resolve(cmd);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      return resolveCandidate(abs);
    }
  }

  const pathDirs = (env.Path || env.PATH || '').split(';').filter(Boolean);
  const exts = ['.exe', '.cmd', '.bat', ''];
  for (const dir of pathDirs) {
    if (!path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, cmd.toLowerCase().endsWith(ext) && ext ? cmd : `${cmd}${ext}`);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          return resolveCandidate(candidate);
        }
      } catch {
        // Continue
      }
    }
  }

  return { ok: true, command: cmd, args: cmdArgs };
}

export function runCompactCommand(command, cmdArgs, opts = {}) {
  const { maxLines = DEFAULT_MAX_LINES, maxChars = DEFAULT_MAX_CHARS, cwd = process.cwd(), env = process.env, tmpDir = os.tmpdir() } = opts;

  const resolved = resolveCommandForSpawn(command, cmdArgs, env);
  if (!resolved.ok) {
    return { exitCode: 1, output: `compact-run error: ${resolved.error}`, logPath: null, truncated: false };
  }

  const res = spawnSync(resolved.command, resolved.args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 50 * 1024 * 1024,
    windowsHide: true,
    shell: false,
  });

  if (res.error && res.status === null) {
    const errText = `compact-run spawn error (${command}): ${res.error.message}`;
    return { exitCode: 1, output: errText, logPath: null, truncated: false };
  }

  const combinedRaw = [res.stdout || '', res.stderr || ''].filter(Boolean).join('\n');
  const logPath = path.join(tmpDir, `compact-run-${Date.now()}-${process.pid}.log`);
  const compacted = compactOutput(combinedRaw, { maxLines, maxChars, logPathPlaceholder: logPath });

  let savedLogPath = null;
  if (compacted.truncated) {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.writeFileSync(logPath, compacted.cleanText, { encoding: 'utf8', mode: 0o600 });
    savedLogPath = logPath;
  }

  return {
    exitCode: typeof res.status === 'number' ? res.status : 1,
    output: compacted.text,
    logPath: savedLogPath,
    truncated: compacted.truncated,
    collapsedCount: compacted.collapsedCount,
  };
}

function main() {
  const parsed = parseCompactRunArgs(process.argv);
  if (parsed.help) {
    console.log('Usage: compact-run [--max-lines <n>] [--max-chars <n>] -- <command> [args...]');
    process.exit(0);
  }
  if (!parsed.command) {
    console.error('Usage: compact-run [--max-lines <n>] [--max-chars <n>] -- <command> [args...]');
    process.exit(1);
  }

  const result = runCompactCommand(parsed.command, parsed.cmdArgs, {
    maxLines: parsed.maxLines,
    maxChars: parsed.maxChars,
  });
  if (result.output) {
    console.log(result.output);
  }
  process.exit(result.exitCode);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const entryPath = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

if (isMainModule()) {
  main();
}
