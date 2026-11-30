// PushTo smoke harness: a worker that runs the published SDK 1.1.0, while the
// extension's pages run the branch build (STEPS.md, step 18). make.mjs copies
// it into build/old-worker-required/ as background.js, with vendor/index.js
// taken from `npm pack @push-to/chrome-extension@1.1.0`.
//
// It constructs the SDK and calls nothing: 1.1.0 makes no request until the
// application registers, so no key is needed.
import { PushNotifications } from './vendor/index.js';
import { CONFIG } from './config.js';
import { logLine, recordFetches } from './smoke-log.js';

const TAG = `[PT-SMOKE ${CONFIG.variant}]`;

function say(text) {
  console.log(`${TAG} ${text}`);
  void logLine('worker', text);
}

say('worker script started (SDK 1.1.0 from npm)');
recordFetches(say);

try {
  // 1.1.0 has one `runtime.onMessage` listener, for
  // `pushto:permission-granted`. It never answers.
  globalThis.pushTo = new PushNotifications({ apiKey: 'smoke-no-key' });
  say('SDK 1.1.0 constructed; nothing is registered');
} catch (error) {
  say(`the 1.1.0 constructor threw: ${error?.name}: ${error?.message}`);
}
