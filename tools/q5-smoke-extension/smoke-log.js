// The harness's own record, shared by the worker and the pages. It is kept in
// chrome.storage.local so that it survives a worker that stops and a popup
// that closes, and so that it holds what happened before DevTools was open
// (the requests of a fresh install, for one). One key per line, and each
// context ends its keys with a random part of its own: two contexts that
// write in the same millisecond cannot overwrite each other.
//
// Nothing here is the SDK's: its keys start with `pt_`, these with `smoke_`.

const PREFIX = 'smoke_log:';
const REQUESTS = 'smoke_requests';

let sequence = 0;
// Once per context (worker, popup, options page, side panel), at the end of
// the key: the keys still sort by time, then by sequence.
const CONTEXT = crypto.randomUUID();

/** Adds a line. Never rejects. */
export function logLine(from, text) {
  const t = Date.now();
  const key = `${PREFIX}${String(t).padStart(15, '0')}:${String(sequence++).padStart(5, '0')}:${from}:${CONTEXT}`;
  return chrome.storage.local
    .set({ [key]: { t, from, text } })
    .catch(() => undefined);
}

/** Every line, oldest first. */
export async function readLog() {
  const all = await chrome.storage.local.get(null);
  return Object.keys(all)
    .filter((key) => key.startsWith(PREFIX))
    .sort()
    .map((key) => all[key]);
}

export async function clearLog() {
  const all = await chrome.storage.local.get(null);
  await chrome.storage.local.remove(
    Object.keys(all).filter((key) => key.startsWith(PREFIX)),
  );
}

let counting = Promise.resolve();

/** Called by the worker for every `fetch` it makes; only the worker writes it. */
export function countRequest() {
  counting = counting
    .then(async () => {
      const stored = await chrome.storage.local.get(REQUESTS);
      await chrome.storage.local.set({
        [REQUESTS]: (stored[REQUESTS] ?? 0) + 1,
      });
    })
    .catch(() => undefined);
  return counting;
}

/** How many requests the worker has made since the extension was installed. */
export async function requestCount() {
  const stored = await chrome.storage.local.get(REQUESTS);
  return stored[REQUESTS] ?? 0;
}

export function isLogKey(key) {
  return key.startsWith(PREFIX) || key === REQUESTS;
}

export function formatLine({ t, from, text }) {
  const d = new Date(t);
  const pad = (n, width = 2) => String(n).padStart(width, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)} [${from}] ${text}`;
}

/**
 * Makes the worker record every request it sends: the harness's answer to
 * "was a request made?" for the moments DevTools cannot show. The Network
 * panel of the worker's DevTools remains the reference. The caller gets what
 * the real `fetch` gave, once the line has been handed to the logger: the
 * response, or the same error, which is still reported as unhandled when the
 * caller does not handle it.
 */
export function recordFetches(say) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = function (input, init) {
    let label = 'request';
    try {
      const method =
        init?.method ?? (input instanceof Request ? input.method : 'GET');
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      label = `request: ${method} ${url}`;
    } catch {
      // the label is all that is lost
    }
    void countRequest();
    return realFetch.call(this, input, init).then(
      (response) => {
        say(`${label} -> ${response.status}`);
        return response;
      },
      (error) => {
        say(`${label} -> FAILED (${error?.name}: ${error?.message})`);
        throw error;
      },
    );
  };
}
