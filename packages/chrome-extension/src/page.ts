/**
 * The SDK for the extension's pages (popup, options page, side panel).
 * Nothing here needs a service worker, and nothing from the service-worker
 * part of the SDK is imported: only the error class and types. Each call is
 * a message to the SDK in the service worker, which checks that it comes
 * from a page of this extension.
 */

import { PushToApiError, rebuildError, sdkUnavailable } from './lib/errors';
import type {
  PageCallMessage,
  PageMethod,
  PageState,
  PushState,
  RegistrationResult,
  UnavailableState,
} from './lib/types';

// The class a page call rejects with. Import it from here in a page, not
// from the main entry: the two entries are built as separate files, each
// with a copy of its own, and `instanceof` only holds for this one.
export { PushToApiError };
export type {
  IdentityUnavailableReason,
  NotificationStatus,
  PageState,
  PushState,
  RegistrationError,
  RegistrationResult,
  RegistrationStatus,
  UnavailableState,
} from './lib/types';

/** The same string as `PERMISSION_GRANTED_MESSAGE` in the worker code. */
const PERMISSION_GRANTED_MESSAGE = 'pushto:permission-granted';

const NOTIFICATIONS = 'notifications';

/**
 * The worker's `getState()`, for a page. Never rejects: when no SDK in the
 * service worker can answer, it resolves to an `UnavailableState`. Check
 * `status === 'unavailable'` first.
 */
export function getState(): Promise<PageState> {
  return callWorker<PushState>('getState').catch(unavailable);
}

/**
 * The "turn notifications on" action. Call it first in a click handler,
 * with no `await` before it: when `notifications` is an optional permission
 * it asks for it (Chrome needs the click for that), and the
 * `chrome.permissions.request` call is made synchronously, before this
 * function returns. When the manifest declares the permission as required
 * (under `permissions`), nothing is asked. If the user declines, nothing
 * else happens and it resolves to the current state. Otherwise it calls
 * `subscribe()` in the worker (which also ends an `unsubscribe()`) and
 * resolves to the state afterwards.
 *
 * Rejects like `subscribe()`, and like `requestNotificationPermission()`
 * when the permission could not be asked for.
 */
export function enableNotifications(): Promise<PageState> {
  // Nothing is awaited before this: the request needs the user gesture. It
  // is made unless the manifest says the permission is always held, so that
  // an already granted optional permission is asked for again (Chrome then
  // answers without a prompt): whether it is held cannot be read
  // synchronously.
  const asked = declaresNotificationsRequired()
    ? Promise.resolve(true)
    : requestNotificationPermission();
  return asked.then((granted) =>
    granted ? subscribe().then(getState) : getState(),
  );
}

/**
 * The worker's `subscribe()`. Does not ask for the permission: see
 * `enableNotifications()`.
 */
export function subscribe(): Promise<RegistrationResult> {
  return callWorker<RegistrationResult>('subscribe');
}

/** The worker's `unsubscribe()`. */
export function unsubscribe(): Promise<void> {
  return callWorker<void>('unsubscribe');
}

/**
 * The worker's `identityChanged()`. Call it after your sign-in or sign-out
 * form succeeded.
 */
export function identityChanged(): Promise<RegistrationResult> {
  return callWorker<RegistrationResult>('identityChanged');
}

/**
 * Asks the user for the `notifications` permission, for an extension that
 * declares it in `optional_permissions`. Resolves to whether it was granted.
 *
 * Chrome only accepts the request inside a user gesture, so call this first
 * in the click handler, before any `await`: an earlier asynchronous call can
 * lose the gesture. The `chrome.permissions.request` call is made
 * synchronously, before this function returns.
 *
 * The call is made with a callback, and a promise it returns is used too:
 * Chrome's reference dates the promise form from Chrome 96, and the callback
 * form is older. Whichever answers first decides. Rejects when the call
 * throws, when its promise rejects, or when the callback is called with
 * `chrome.runtime.lastError` set.
 *
 * Nothing else is needed from the page. After a grant this also sends the
 * extension's service worker one message, `{ type: 'pushto:permission-granted' }`,
 * which the SDK there takes as `chrome.permissions.onAdded`: it registers,
 * with the identity it was last given, or with the answer of the `identity`
 * callback when the worker has that option (not before the time a failed
 * attempt set for the next one). Without that option there is one
 * exception: after a browser restart, an identity given with more than an
 * id (`hash`, `email`, …) is not registered until the application's own
 * `identify` call at startup has given those fields again. The SDK accepts
 * the message from a page of the extension only. A failure to send it is
 * ignored.
 */
export function requestNotificationPermission(): Promise<boolean> {
  // The executor runs at once, so the request is made before this returns;
  // if the call throws, the promise is rejected with what it threw.
  return new Promise<unknown>((resolve, reject) => {
    // Typed here: no overload in @types/chrome takes a callback and returns
    // something to look at.
    const request = chrome.permissions.request as (
      query: { permissions: string[] },
      callback: (result: unknown) => void,
    ) => unknown;
    const returned = request.call(
      chrome.permissions,
      { permissions: ['notifications'] },
      (result) => {
        const error = chrome.runtime?.lastError;
        if (error) {
          reject(new Error(error.message ?? 'unknown error'));
        } else {
          resolve(result);
        }
      },
    );
    if (typeof (returned as { then?: unknown } | null)?.then === 'function') {
      (returned as PromiseLike<unknown>).then(resolve, reject);
    }
  }).then((result) => {
    const granted = result === true;
    if (granted) {
      tellServiceWorker();
    }
    return granted;
  });
}

function tellServiceWorker() {
  try {
    // Rejects when nothing listens (no SDK in the worker): not an error here.
    void Promise.resolve(
      chrome.runtime.sendMessage({ type: PERMISSION_GRANTED_MESSAGE }),
    ).catch(() => undefined);
  } catch {
    // no runtime to send to
  }
}

/** Whether the manifest lists `notifications` under `permissions`. */
function declaresNotificationsRequired(): boolean {
  try {
    const permissions: unknown = chrome.runtime.getManifest().permissions;
    return Array.isArray(permissions) && permissions.includes(NOTIFICATIONS);
  } catch {
    // No manifest to read: asking is what keeps the user gesture of use.
    return false;
  }
}

/**
 * Runs a method of the SDK in the service worker and settles like it:
 * resolves with what it resolved with, rejects with the error it rejected
 * with, rebuilt. Rejects with the code `sdk_unavailable` when no SDK
 * answered.
 *
 * The message is sent with a callback, which reads
 * `chrome.runtime.lastError`: that is how Chrome reports that nothing
 * answered. A promise the call returns is used too; whichever answers first
 * decides.
 */
function callWorker<T>(method: PageMethod): Promise<T> {
  return new Promise<unknown>((resolve, reject) => {
    const message: PageCallMessage = { type: 'pushto:call', v: 1, method };
    // Typed here: the call is made with a callback and its return value is
    // looked at as well, which no overload in @types/chrome describes.
    const send = chrome.runtime.sendMessage as (
      message: PageCallMessage,
      callback: (reply: unknown) => void,
    ) => unknown;
    const returned = send.call(chrome.runtime, message, (reply) => {
      const error = chrome.runtime?.lastError;
      if (error) {
        reject(new Error(error.message ?? 'unknown error'));
      } else {
        resolve(reply);
      }
    });
    if (typeof (returned as { then?: unknown } | null)?.then === 'function') {
      (returned as PromiseLike<unknown>).then(resolve, reject);
    }
  }).then(
    (reply) => readReply<T>(method, reply),
    // Nothing listens, the listener there does not answer, or there is no
    // runtime to send with.
    (error: unknown) => {
      throw noAnswer(
        method,
        error instanceof Error ? error.message : String(error),
      );
    },
  );
}

function readReply<T>(method: PageMethod, reply: unknown): T {
  const { pushto, ok, value, error } = (
    typeof reply === 'object' && reply !== null ? reply : {}
  ) as { pushto?: unknown; ok?: unknown; value?: unknown; error?: unknown };
  // Without the mark the reply is not the SDK's: another `onMessage`
  // listener of the extension answered first.
  if (pushto !== 1 || typeof ok !== 'boolean') {
    throw noAnswer(method, 'the reply is not from the SDK');
  }
  if (!ok) {
    throw rebuildError(error);
  }
  return value as T;
}

function noAnswer(method: PageMethod, why: string): PushToApiError {
  // Chrome's own text ends in a full stop; this sentence adds one.
  return sdkUnavailable(
    `No Push To SDK in the service worker answered \`${method}\`: ${why.replace(/\.$/, '')}. The service worker must construct \`PushNotifications\` (1.2.0 or later) at its top level, and its own \`onMessage\` listeners must leave \`pushto:call\` unanswered.`,
  );
}

function unavailable(error: unknown): UnavailableState {
  const { code, name, message } = (
    typeof error === 'object' && error !== null ? error : {}
  ) as { code?: unknown; name?: unknown; message?: unknown };
  return {
    status: 'unavailable',
    error: {
      code:
        typeof code === 'string'
          ? code
          : typeof name === 'string'
            ? name
            : 'Error',
      message: typeof message === 'string' ? message : String(error),
    },
  };
}
