import fs from 'node:fs';
import { buildSnapshotMessage, resolveTargetDir } from './session_start.mjs';

let raw = '';
try {
  raw = fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '');
} catch {
  raw = '';
}

let p = {};
try {
  p = raw.trim() ? JSON.parse(raw) : {};
} catch {
  console.log('{}');
  process.exit(0);
}

if (!p || typeof p !== 'object' || Array.isArray(p) || p.hook_event_name !== 'SessionStart') {
  console.log('{}');
  process.exit(0);
}

const targetDir = resolveTargetDir(p);
const message = targetDir ? buildSnapshotMessage(targetDir) : null;
console.log(
  JSON.stringify(
    message ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: message } } : {},
  ),
);
