import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const p=JSON.parse(fs.readFileSync(0,'utf8'));
const start=p.hook_event_name==='SubagentStart';
if(p.agent_type!=='dev'||(!start&&p.hook_event_name!=='SubagentStop')||p.stop_hook_active){console.log('{}');process.exit(0);}
const file=fileURLToPath(new URL(start?'./session_start.mjs':'./stop_hygiene.mjs',import.meta.url));
const r=spawnSync(process.execPath,[file],{input:JSON.stringify({cwd:p.cwd,fullyIdle:true,terminationReason:'NO_TOOL_CALL'}),encoding:'utf8',timeout:8000,windowsHide:true});
if(r.status!==0)process.exit(1);
const out=JSON.parse(r.stdout);
const message=out.injectSteps?.[0]?.systemMessage?.systemMessage;
console.log(JSON.stringify(start&&message?{hookSpecificOutput:{hookEventName:'SubagentStart',additionalContext:message}}:out.decision==='continue'?{decision:'block',reason:out.reason}:{}));
