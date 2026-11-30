/**
 * The SDK's error class. This module imports nothing, so that the page entry
 * (`src/page.ts`) can include it without any of the service-worker code.
 */

/**
 * A failed push-api call, or a call the SDK refused itself. `code`, `message`
 * and `details` come from the `{ "error": { code, message, details? } }`
 * body. The other codes are the SDK's own: `http_error` (a response without
 * that body), and with `status` 0, because no response was received or no
 * request was made, `network_error`, `configuration_error` (see
 * {@link configurationError}), `disabled` (see {@link disabledError}),
 * `identity_unavailable` (see {@link identityUnavailable}) and, from
 * `@push-to/chrome-extension/page` only, `sdk_unavailable` (see
 * {@link sdkUnavailable}) and `sender_not_allowed` (see
 * {@link senderNotAllowed}).
 */
export class PushToApiError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details?: unknown;

  constructor(init: {
    status: number;
    code: string;
    message: string;
    details?: unknown;
  }) {
    super(init.message);
    this.name = 'PushToApiError';
    this.status = init.status;
    this.code = init.code;
    this.details = init.details;
  }
}

/**
 * What was thrown or rejected with, as text: the `message` of an `Error`, a
 * string as it is, and anything else through `String`. Never throws, where
 * `String` does for a value without a prototype (`Object.create(null)`) and
 * an `Error` can have a `message` getter that throws: the code that asks is
 * turning a failure into an error of its own, and must still get one.
 */
export function errorMessage(error: unknown): string {
  try {
    return String(error instanceof Error ? error.message : error);
  } catch {
    return 'a value that cannot be converted to a string';
  }
}

/**
 * The error of a `PushNotifications` instance that could not start: its
 * constructor logs it, and every method rejects with it. `message` says what
 * is wrong with the configuration.
 */
export function configurationError(message: string): PushToApiError {
  return new PushToApiError({
    status: 0,
    code: 'configuration_error',
    message,
  });
}

/**
 * The error of a call that needs the Push To API in an SDK constructed with
 * `enabled: false`. `what` names the call that was not made.
 */
export function disabledError(what: string): PushToApiError {
  return new PushToApiError({
    status: 0,
    code: 'disabled',
    message: `${what} needs the Push To API, and the SDK was constructed with \`enabled: false\`: no request is made.`,
  });
}

/**
 * `details.reason` of a `PushToApiError` whose code is
 * `identity_unavailable`: why the `identity` callback gave no answer the SDK
 * can use. It threw or rejected (`error`), did not settle within 10 seconds
 * (`timeout`), or returned something that is not an answer
 * (`invalid_answer`): neither `null` nor a user with an `id`, or a user
 * whose `hash` is neither left out (or `undefined`) nor a non-empty string.
 * `superseded` is the one case that is not the callback's doing:
 * `PushNotifications` was constructed again while the answer was awaited,
 * and no later call took its place.
 */
export type IdentityUnavailableReason =
  | 'error'
  | 'timeout'
  | 'invalid_answer'
  | 'superseded';

/**
 * The error of a call that needed an answer from the `identity` callback
 * and did not get one. `details` is `{ reason }`, an
 * {@link IdentityUnavailableReason}, which says which way it failed.
 * `message` never repeats what the callback returned.
 */
export function identityUnavailable(
  reason: IdentityUnavailableReason,
  message: string,
): PushToApiError {
  return new PushToApiError({
    status: 0,
    code: 'identity_unavailable',
    message,
    details: { reason },
  });
}

/**
 * The error of a page call that no SDK in the service worker answered: none
 * was constructed there, the one there is older than 1.2.0, or it does not
 * know the call. `message` says which.
 */
export function sdkUnavailable(message: string): PushToApiError {
  return new PushToApiError({
    status: 0,
    code: 'sdk_unavailable',
    message,
  });
}

/**
 * The answer to a page call that did not come from a page of this
 * extension. The SDK in the service worker did nothing.
 */
export function senderNotAllowed(): PushToApiError {
  return new PushToApiError({
    status: 0,
    code: 'sender_not_allowed',
    message:
      'Only a page of this extension (a popup, an options page, a side panel) may call the SDK in the service worker. A content script, a web page or another extension may not.',
  });
}

/**
 * An error as it travels in a `chrome.runtime` message, which carries JSON
 * and no class: what {@link serializeError} writes in the service worker and
 * {@link rebuildError} reads in the page.
 */
export interface SerializedError {
  name: string;
  message: string;
  /** Only for a `PushToApiError`, like `code` and `details`. */
  status?: number;
  code?: string;
  details?: unknown;
}

export function serializeError(error: unknown): SerializedError {
  if (error instanceof PushToApiError) {
    return {
      name: 'PushToApiError',
      message: error.message,
      status: error.status,
      code: error.code,
      // From the API's JSON or written by the SDK, so it survives the trip.
      ...(error.details === undefined ? {} : { details: error.details }),
    };
  }
  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }
  return { name: 'Error', message: errorMessage(error) };
}

/**
 * The error a page rejects with: a `PushToApiError` with its `status`,
 * `code`, `message` and `details`, a `TypeError`, or an `Error` that keeps
 * the name and the message of anything else. The stack is the page's.
 */
export function rebuildError(serialized: unknown): Error {
  const from = (
    typeof serialized === 'object' && serialized !== null ? serialized : {}
  ) as { [key in keyof SerializedError]?: unknown };
  const message =
    typeof from.message === 'string' ? from.message : 'unknown error';
  if (
    from.name === 'PushToApiError' &&
    typeof from.status === 'number' &&
    typeof from.code === 'string'
  ) {
    return new PushToApiError({
      status: from.status,
      code: from.code,
      message,
      details: from.details,
    });
  }
  if (from.name === 'TypeError') {
    return new TypeError(message);
  }
  const error = new Error(message);
  if (typeof from.name === 'string' && from.name !== '') {
    error.name = from.name;
  }
  return error;
}
