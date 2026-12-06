#!/usr/bin/env node
// A fake `codex`: logs its argv and CODEX_HOME, then behaves as FAKE_CODEX says. It never reaches a real Codex or a model.
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify({ argv: process.argv.slice(2), home: process.env.CODEX_HOME ?? null }) + '\n');
const mode = process.env.FAKE_CODEX ?? 'ok';
if (process.env.FAKE_CODEX_HOME && process.env.CODEX_HOME !== process.env.FAKE_CODEX_HOME || mode === 'unknown') {
  console.error('Error: failed to queue session message: thread/queue/add failed: no rollout found for thread id x (code -32603)'); process.exit(1);
}
if (mode === 'no-node') { console.error("/usr/bin/env: 'node': No such file or directory"); process.exit(127); }
if (mode === 'hang') setInterval(() => {}, 1000);
else if (mode === 'pipe-held') { spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: ['ignore', 'ignore', 2] }).unref(); } // leader exits, a descendant keeps stderr open
else if (mode === 'slow') setTimeout(() => process.exit(0), 600);
else console.log('Queued message m for thread t.');
