// PushTo smoke harness: the one page behind the popup, the options page and
// the side panel (STEPS.md, steps 14 to 21). It calls the page API of the
// branch build (vendor/page.js is packages/chrome-extension/dist/page.js) and
// shows every answer as text.
import {
  PushToApiError,
  enableNotifications,
  getState,
  identityChanged,
  requestNotificationPermission,
  subscribe,
  unsubscribe,
} from './vendor/page.js';
import { CONFIG } from './config.js';
import {
  clearLog,
  formatLine,
  isLogKey,
  logLine,
  readLog,
  requestCount,
} from './smoke-log.js';

const WHERE =
  {
    '/popup.html': 'popup',
    '/options.html': 'options page',
    '/sidepanel.html': 'side panel',
  }[location.pathname] ?? location.pathname;

const $ = (id) => document.getElementById(id);

const say = (text) => logLine(WHERE, text);

function describeError(error) {
  const parts = [
    `name=${error?.name}`,
    `instanceof PushToApiError=${error instanceof PushToApiError}`,
  ];
  if (error?.code !== undefined) {
    parts.push(`code=${error.code}`);
  }
  if (error?.status !== undefined) {
    parts.push(`status=${error.status}`);
  }
  if (error?.details !== undefined) {
    parts.push(`details=${JSON.stringify(error.details)}`);
  }
  parts.push(`message=${error?.message}`);
  return parts.join(' | ');
}

let lastState;

function showState(state) {
  lastState = state;
  $('summary').textContent =
    state.status === 'unavailable'
      ? `status: unavailable | error.code: ${state.error?.code}`
      : `status: ${state.status} | permission: ${state.permission} | subscribed: ${state.subscribed} | registered: ${state.registered} | enabled: ${state.enabled}`;
  $('state').textContent = JSON.stringify(state, null, 2);
}

// `getState()` never rejects; if it does, that is a finding and it is shown.
async function refreshState() {
  try {
    showState(await getState());
  } catch (error) {
    lastState = undefined;
    $('summary').textContent = 'getState() REJECTED (it must never reject)';
    $('state').textContent = describeError(error);
  }
}

async function chromeVersion() {
  try {
    const { fullVersionList, platform } =
      await navigator.userAgentData.getHighEntropyValues([
        'fullVersionList',
        'platform',
      ]);
    return `${fullVersionList
      .filter(({ brand }) => !/not.?a.?brand/i.test(brand))
      .map(({ brand, version }) => `${brand} ${version}`)
      .join(', ')} on ${platform}`;
  } catch {
    return navigator.userAgent;
  }
}

async function about() {
  const manifest = chrome.runtime.getManifest();
  const declared = manifest.permissions?.includes('notifications')
    ? 'required (permissions)'
    : manifest.optional_permissions?.includes('notifications')
      ? 'optional (optional_permissions)'
      : 'not declared';
  let held;
  try {
    held = await chrome.permissions.contains({
      permissions: ['notifications'],
    });
  } catch (error) {
    held = `could not be read: ${error?.message}`;
  }
  let alarms;
  try {
    const all = await chrome.alarms.getAll();
    alarms = all.length
      ? all
          .map(
            ({ name, scheduledTime }) =>
              `${name} at ${new Date(scheduledTime).toLocaleTimeString()} (in ${Math.round((scheduledTime - Date.now()) / 1000)} s)`,
          )
          .join(', ')
      : 'none';
  } catch (error) {
    alarms = `could not be read: ${error?.message}`;
  }
  return [
    `variant:            ${CONFIG.variant}   (this page: ${WHERE})`,
    `Chrome:             ${await chromeVersion()}`,
    `extension id:       ${chrome.runtime.id}`,
    `notifications:      ${declared}; held right now: ${held}`,
    `SDK in the worker:  ${CONFIG.workerSdk}`,
    `SDK in this page:   ${CONFIG.pageSdk}`,
    `API host:           ${CONFIG.apiBaseUrl ?? 'the one the SDK was built with'}`,
    `alarms set:         ${alarms}`,
    `requests the worker made since install: ${await requestCount()}`,
  ].join('\n');
}

async function refreshAbout() {
  $('about').textContent = await about();
}

async function refreshLog() {
  const lines = (await readLog()).map(formatLine);
  const log = $('log');
  log.textContent = lines.join('\n') || '(empty)';
  log.scrollTop = log.scrollHeight;
}

/**
 * Wires a button to a call. The call is made first and synchronously in the
 * click handler, before anything is logged or awaited:
 * `enableNotifications()` needs the click for the permission request.
 *
 * `shows` is for a call that resolves with a state: the value is displayed
 * as it is. After any other call the state is read again.
 */
function button(id, label, call, shows = false) {
  $(id).addEventListener('click', () => {
    let outcome;
    try {
      outcome = Promise.resolve(call());
    } catch (error) {
      outcome = Promise.reject(error);
    }
    void say(`${label} called`);
    outcome
      .then(
        (value) => {
          void say(
            `${label} resolved: ${value === undefined ? 'undefined' : JSON.stringify(value)}`,
          );
          return shows ? showState(value) : refreshState();
        },
        (error) => {
          void say(`${label} REJECTED: ${describeError(error)}`);
          return refreshState();
        },
      )
      .then(refreshAbout);
  });
}

// What Chrome itself says when a page sends the SDK's message, in both forms
// of `runtime.sendMessage`. Step 18 records these two lines.
function rawProbe() {
  const message = { type: 'pushto:call', v: 1, method: 'getState' };
  const withCallback = new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(message, (reply) => {
        const error = chrome.runtime.lastError;
        resolve(
          error
            ? `callback form: lastError.message = ${JSON.stringify(error.message)}`
            : `callback form: no lastError, reply = ${JSON.stringify(reply)}`,
        );
      });
    } catch (error) {
      resolve(`callback form: threw ${error?.name}: ${error?.message}`);
    }
  });
  const withPromise = (async () => {
    try {
      const reply = await chrome.runtime.sendMessage(message);
      return `promise form: resolved with ${reply === undefined ? 'undefined' : JSON.stringify(reply)}`;
    } catch (error) {
      return `promise form: rejected with message = ${JSON.stringify(error?.message)}`;
    }
  })();
  return Promise.all([withCallback, withPromise]).then((lines) =>
    lines.join(' || '),
  );
}

button('getState', 'getState()', getState, true);
button(
  'enableNotifications',
  'enableNotifications()',
  enableNotifications,
  true,
);
button('subscribe', 'subscribe()', subscribe);
button('unsubscribe', 'unsubscribe()', unsubscribe);
button('identityChanged', 'identityChanged()', identityChanged);
button(
  'requestNotificationPermission',
  'requestNotificationPermission()',
  requestNotificationPermission,
);
button('rawProbe', 'raw sendMessage probe', rawProbe);
button(
  'removePermission',
  'chrome.permissions.remove({ permissions: ["notifications"] })',
  () => chrome.permissions.remove({ permissions: ['notifications'] }),
);

let windowId;
chrome.windows
  ?.getCurrent()
  .then((current) => {
    windowId = current.id;
  })
  .catch(() => undefined);

$('openOptions').addEventListener('click', () =>
  chrome.runtime
    .openOptionsPage()
    .catch((error) => say(`openOptionsPage failed: ${error?.message}`)),
);
$('openSidePanel').addEventListener('click', () => {
  // `sidePanel.open` needs the click, so nothing is awaited before it.
  chrome.sidePanel
    .open({ windowId })
    .catch((error) => say(`sidePanel.open failed: ${error?.message}`));
});
$('openExample').addEventListener('click', () =>
  chrome.tabs.create({ url: 'https://example.com/' }),
);

$('clearLog').addEventListener('click', () => clearLog());

$('copyRecord').addEventListener('click', async () => {
  const text = [
    `PT smoke record, ${new Date().toISOString()}`,
    await about(),
    '',
    'getState() from this page:',
    lastState === undefined ? '(none)' : JSON.stringify(lastState, null, 2),
    '',
    'Log:',
    ...(await readLog()).map(formatLine),
  ].join('\n');
  try {
    await navigator.clipboard.writeText(text);
    $('copied').textContent = 'copied';
  } catch (error) {
    $('copied').textContent = `could not copy: ${error?.message}`;
  }
  setTimeout(() => {
    $('copied').textContent = '';
  }, 3000);
});

// A popup that Chrome closes while a permission prompt is open (step 19)
// leaves these lines behind; the options page shows them afterwards.
addEventListener('pagehide', () => void say('page closed (pagehide)'));
if (WHERE === 'popup') {
  addEventListener('blur', () => void say('popup lost focus (blur)'));
}

// Only the log is redrawn when storage changes: redrawing the state would
// call the worker, and step 21 needs a page that leaves a stopped worker
// alone until its button is clicked.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && Object.keys(changes).some(isLogKey)) {
    void refreshLog();
    void refreshAbout();
  }
});

$('title').textContent = `PT smoke: ${CONFIG.variant} (${WHERE})`;
document.title = `PT smoke: ${CONFIG.variant} (${WHERE})`;
void say('page opened');
void refreshAbout();
void refreshLog();
void refreshState();
