import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const raw = fs.readFileSync(0, 'utf8').trim();
const p = raw ? JSON.parse(raw) : {};
if (p.hook_event_name !== 'SessionStart') {
  console.log('{}');
  process.exit(0);
}

const file = fileURLToPath(new URL('./session_start.mjs', import.meta.url));
const r = spawnSync(process.execPath, [file], {
  input: JSON.stringify({ cwd: p.cwd }),
  encoding: 'utf8',
  timeout: 5000,
  windowsHide: true,
});
if (r.status !== 0) process.exit(1);

const out = JSON.parse(r.stdout || '{}');
const message = out.injectSteps?.[0]?.systemMessage?.systemMessage;
console.log(
  JSON.stringify(
    message ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: message } } : {}
  )
);
