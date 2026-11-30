// PushTo smoke harness: the 1.2.0 worker (STEPS.md, steps 14 to 21).
//
// This file is a template. tools/q5-smoke-extension/make.mjs copies it into
// build/<variant>/ next to the built SDK (vendor/index.js, which is
// packages/chrome-extension/dist/index.js) and a config.js that says which
// variant this is:
//
//   identity   the `identity` option, and no registration call of the app's
//   disabled   the same, with `enabled: false`
//   bad-url    the same, with an `apiBaseUrl` the SDK refuses
//
// It never holds a key: the browser key reaches config.js from the
// PUSHTO_BROWSER_KEY environment variable, and config.js exists only under
// build/, which git ignores.
import { PushNotifications } from './vendor/index.js';
import { CONFIG } from './config.js';
import { logLine, recordFetches } from './smoke-log.js';

const TAG = `[PT-SMOKE ${CONFIG.variant}]`;

// To the console of the worker's DevTools and to the harness's own log,
// which the popup, the options page and the side panel show.
function say(text) {
  console.log(`${TAG} ${text}`);
  void logLine('worker', text);
}

say('worker script started');
recordFetches(say);

// Plain http on a host that is not loopback: the SDK refuses it when it is
// constructed, so nothing is ever sent to it.
const REFUSED_API_BASE_URL = 'http://push-api.invalid';

let identityCalls = 0;

const options = {
  apiKey: CONFIG.apiKey,
  // Nobody is ever signed in, so no identity secret is needed: the SDK
  // registers the anonymous subscriber.
  identity: () => {
    identityCalls += 1;
    say(`identity callback asked (call ${identityCalls}): answering null`);
    return null;
  },
};
if (CONFIG.apiBaseUrl) {
  options.apiBaseUrl = CONFIG.apiBaseUrl;
}
if (CONFIG.mode === 'disabled') {
  options.enabled = false;
}
if (CONFIG.mode === 'bad-url') {
  // With a key that is not empty, so that the URL is the one thing wrong.
  options.apiKey = 'smoke-no-key';
  options.apiBaseUrl = REFUSED_API_BASE_URL;
}

// Top-level and synchronous, as the SDK requires. 1.2.0 says it never throws:
// the try is here to make the opposite unmistakable.
let pushTo;
try {
  pushTo = new PushNotifications(options);
  say('the constructor returned');
} catch (error) {
  say(
    `THE CONSTRUCTOR THREW (1.2.0 says it never does): ${error?.name}: ${error?.message}`,
  );
}
say('the line after the constructor ran');

// For the console of the worker's DevTools: pushTo.getState(),
// pushTo.sendTestNotification(), ...
globalThis.pushTo = pushTo;

// The harness's own listeners, added at the top level like the SDK's. They
// only write down what Chrome reported. No `runtime.onMessage` listener is
// added: the SDK's must be the only one that answers.
chrome.runtime.onInstalled.addListener((details) =>
  say(`runtime.onInstalled: ${details.reason}`),
);
chrome.alarms.onAlarm.addListener((alarm) => say(`alarm fired: ${alarm.name}`));
chrome.permissions.onAdded.addListener((added) =>
  say(`permissions.onAdded: ${JSON.stringify(added.permissions)}`),
);
chrome.permissions.onRemoved.addListener((removed) =>
  say(`permissions.onRemoved: ${JSON.stringify(removed.permissions)}`),
);
