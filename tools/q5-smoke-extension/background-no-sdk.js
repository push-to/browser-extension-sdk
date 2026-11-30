// PushTo smoke harness: a worker with no SDK and no `runtime.onMessage`
// listener at all, while the extension's pages run the branch build
// (STEPS.md, step 18). make.mjs copies it into build/no-sdk-required/ as
// background.js.
import { CONFIG } from './config.js';
import { logLine } from './smoke-log.js';

const text = 'worker script started (no SDK, no onMessage listener)';
console.log(`[PT-SMOKE ${CONFIG.variant}] ${text}`);
void logLine('worker', text);
