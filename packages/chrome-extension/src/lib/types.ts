import type { SerializedError } from './errors';

// Declared next to the error it belongs to; exported from both entries with
// the other public types.
export type { IdentityUnavailableReason } from './errors';

/** The signed-in user (with its `id`), or `null` when nobody is signed in. */
export type IdentityAnswer = (User & { id: string | number }) | null;

export interface PushSubscriptionOptions {
  /**
   * A push-api key. Use a key with no permissions: it ships in the extension.
   * A missing or empty one is a configuration error (see `apiBaseUrl`),
   * except with `enabled: false`.
   */
  apiKey: string;
  /** Icon used for every notification; wins over the payload's `data.icon`. */
  defaultNotificationIcon?: string;
  /**
   * push-api host, without `/v1` (the SDK appends it). Overrides the host the
   * package was built with. Must be an `https:` URL with no query or fragment;
   * `http:` is accepted for loopback hosts only (`localhost`, `*.localhost`,
   * `127.0.0.1`, `[::1]`), because the key travels in a header. Anything else
   * is a configuration error: the constructor logs it with `console.error`,
   * every method rejects with it, and no request is made.
   */
  apiBaseUrl?: string;
  /**
   * The platform's VAPID public key (base64url). When omitted the SDK reads
   * it from `GET /v1/vapid-key` before every registration it sends, and
   * keeps what it read for up to 24 hours to check, without a request, that
   * nothing changed: a call that resolves `unchanged` reads no key.
   */
  vapidPublicKey?: string;
  /**
   * `false` makes the SDK send no request to the Push To API at all: no
   * registration, no feedback, no unsubscription, no test notification, and
   * no VAPID key read. Nothing is registered, so the browser receives nothing
   * new. Use it for development builds. Default `true`, also for an unpacked
   * extension. Must be a boolean: any other value (for example the string
   * `"false"` from an environment variable) is a configuration error, and then
   * no request is made either. With `enabled: false`, `apiKey` may be empty.
   */
  enabled?: boolean;
  /**
   * Who is signed in to your extension. With this option the SDK registers
   * this browser by itself: your worker needs no `identify` / `reset` call.
   *
   * The SDK calls it whenever it is about to register on its own: after the
   * worker starts, when the permission is granted, on a retry after a failed
   * registration, on `subscribe()` and on `identityChanged()`.
   *
   * By itself (the first three) the SDK does not call it while a
   * registration under 24 hours old, made with the same `apiKey`,
   * `apiBaseUrl` and `vapidPublicKey`, covers the identity it already knows,
   * while the user is opted out (`unsubscribe()`), while the extension lacks
   * the `notifications` permission, or with `enabled: false`. The time a
   * failed attempt set for the next one holds back the call at a worker
   * start, and the call for a grant that one of your pages reports (the
   * message `requestNotificationPermission()` sends). It does not hold back
   * the call for a grant that Chrome reports (`chrome.permissions.onAdded`).
   * Your own calls go further:
   * `subscribe()` ends the opt-out and then calls it, also without the
   * permission, unless such a registration covers the identity or the SDK
   * has `enabled: false`; `identityChanged()` always calls it.
   *
   * It is first called after your worker script has finished running, so it
   * may use anything the script defines after the constructor.
   *
   * Return the signed-in user with its `id`, and its `hash` when identity
   * verification is on, or `null` when nobody is signed in. A plain value or
   * a promise. If you cannot produce the hash yet, throw: never return the
   * `id` without it. When there is no hash, leave `hash` out, or
   * `undefined`: any other `hash` that is not a non-empty string (`null`,
   * `''`, only whitespace, a number) is refused like a bad `id`. Throwing,
   * rejecting, returning anything else, or not settling within 10 seconds
   * is a failure: nothing is registered, the SDK tries again after 1
   * minute, 5 minutes, 30 minutes and then every 6 hours, and
   * `getState().registrationError` says why.
   *
   * Do not cache inside the callback: the SDK asks again whenever it is
   * about to register. Of an answer it keeps only the `id`, and whether
   * there was more than the `id`, in `chrome.storage.local`, to know
   * whether a registration is needed and whether the user changed; the
   * `hash` and the other fields are sent with the registration and stored
   * nowhere.
   *
   * The callback alone does not notice a sign-in or a sign-out: call
   * `identityChanged()` when one happens.
   */
  identity?: () => IdentityAnswer | Promise<IdentityAnswer>;
}

export interface User {
  /**
   * Your own id for the signed-in user; sent as push-api's `external_id` (a
   * number as its decimal string). Required by `identify`. Without it the
   * subscriber is anonymous.
   *
   * A number is accepted only when it is a safe integer
   * (`Number.isSafeInteger`); with any other number the call rejects with a
   * `TypeError`. Pass an id that can be larger than
   * `Number.MAX_SAFE_INTEGER` (a 64-bit id) as a string: as a number
   * JavaScript has already rounded it, and two users would be registered
   * under one `external_id`.
   */
  id?: string | number;
  /**
   * Identity proof (`user_hash`) for `id`, computed by **your server**:
   * `hex(HMAC-SHA256(identity_secret, id))`, over the `id` exactly as the SDK
   * sends it: a string trimmed of surrounding whitespace, a number (a safe
   * integer) as its decimal string, nothing else changed. Required when the
   * tenant has identity verification on. Without an `id` it is dropped, with
   * a `console.warn`. Never compute it in the extension: the secret must not
   * ship.
   */
  hash?: string;
  email?: string;
  name?: string;
  imageUrl?: string;
  language?: string;
}

export type RegistrationStatus =
  /** push-api was called and accepted the registration. */
  | 'registered'
  /** Nothing changed since a registration under 24 hours old: no request. */
  | 'unchanged'
  /**
   * The extension does not hold the `notifications` permission, so nothing
   * was subscribed or sent. The identity is remembered, and the SDK registers
   * by itself when the permission is granted. The exception, without the
   * `identity` option only: an identity given with more than an `id` (`hash`,
   * `email`, …) after the browser has restarted. Those fields are kept for
   * the browser session only, so the SDK does not register without them; the
   * application's `identify` at startup does. With the `identity` option
   * there is no exception: at the grant the SDK asks the callback and
   * registers its answer.
   */
  | 'permission_required'
  /**
   * `unsubscribe()` was called and `subscribe()` not since. Nothing was
   * subscribed or sent; the identity is remembered for `subscribe()`.
   */
  | 'unsubscribed'
  /**
   * The SDK was constructed with `enabled: false`: the identity was
   * remembered, but nothing was subscribed or sent.
   */
  | 'disabled';

export interface RegistrationResult {
  status: RegistrationStatus;
  /**
   * push-api's id of the user. Absent for `permission_required`,
   * `unsubscribed` and `disabled`.
   */
  userId?: number;
  /** push-api's id of this browser's endpoint. Absent for the same three. */
  endpointId?: number;
  /** The external id registered or asked for: the user's id, or `anon:<anonymousId>`. */
  externalId: string;
}

/** One value meant to drive UI; see `PushState.status`. */
export type NotificationStatus =
  | 'on'
  | 'pending'
  | 'off'
  | 'permission_required';

/** The last registration attempt that failed; see `PushState.registrationError`. */
export interface RegistrationError {
  /** `PushToApiError.code`, or the error's `name` for a browser failure (for example `AbortError`). */
  code: string;
  /** HTTP status, `0` when no response was received or the SDK failed itself. */
  status: number;
  /** ISO 8601 time of the failure. */
  at: string;
  /**
   * ISO 8601 time of the next automatic attempt (only with the `identity`
   * option). While an attempt is under way, the time of the one after it,
   * should this one not end.
   */
  retryAt?: string;
}

/** What `getState()` resolves to. Read locally: no request is made. */
export interface PushState {
  /**
   * One value for UI, read locally like the rest:
   * - `on`: notifications are displayed. Stays `on` across the 24-hour
   *   refresh, also while a refresh is failing.
   * - `pending`: turned on but not confirmed yet. The first registration,
   *   or a sign-in or sign-out, has not been confirmed by the API
   *   (`registrationError` says why when it is failing), or the last
   *   registration was made with another `apiKey`, `apiBaseUrl` or
   *   `vapidPublicKey` than this build has. Show the switch on.
   * - `off`: `unsubscribe()` was called and `subscribe()` not since.
   * - `permission_required`: the extension does not hold `notifications`.
   *   `enableNotifications()` from a page asks for it.
   */
  status: NotificationStatus;
  /** Whether the extension holds the `notifications` permission right now. */
  permission: 'granted' | 'missing';
  /** The browser has a push subscription (`pushManager.getSubscription()`). */
  subscribed: boolean;
  /**
   * Kept for compatibility; do not drive UI from it, use `status`. True only
   * while the last registration is under 24 hours old and was made for the
   * browser's current push subscription. It turns false every 24 hours until
   * the next registration, although notifications keep arriving. It is what
   * this browser remembers, not a question to the server.
   */
  registered: boolean;
  /** `unsubscribe()` was called and `subscribe()` not since. */
  optedOut: boolean;
  /** `false` when the SDK was constructed with `enabled: false`. */
  enabled: boolean;
  /**
   * The last registration attempt that failed, whichever call made it;
   * absent once a registration succeeds, and after `unsubscribe()`. An
   * attempt that is under way, or that the service worker did not live to
   * finish, is not a failure and is not reported here. With the `identity`
   * option the SDK makes an unfinished one again by itself: a registration
   * it started itself after 1 minute (then 5 minutes, 30 minutes, 6 hours),
   * for which an alarm wakes the worker; one that a call of yours started,
   * or that could not be written down because storage is full, when the
   * service worker next starts.
   */
  registrationError?: RegistrationError;
  /**
   * Set while a push that arrives is not displayed: `opted_out` from the
   * `unsubscribe()` call on; `identity_change_pending` while the identity
   * last asked for (`identify` / `reset`) is not the one the API last
   * confirmed. That is a sign-out or a switch of user the API has not
   * confirmed, and also an identity whose first registration has not
   * succeeded yet (as with `status: 'permission_required'`); it lasts until
   * the `notifications` permission is granted and a registration of the
   * identity asked for succeeds. It is also set from an `identityChanged()`
   * call until the `identity` callback has answered it and the answer could
   * be stored. Absent when notifications are displayed normally.
   */
  deliveryBlocked?: 'opted_out' | 'identity_change_pending';
  /** push-api's ids from the last registration; only when `registered`. */
  userId?: number;
  endpointId?: number;
  /**
   * The external id of the last registration when `registered`; otherwise
   * the one last asked for, if any.
   */
  externalId?: string;
  /** The random id this browser registers under when no user is given. */
  anonymousId: string;
  /** ISO 8601 time of the last registration; only when `registered`. */
  registeredAt?: string;
  /** The API root in use, ending in `/v1`. */
  apiBaseUrl: string;
  sdkVersion: string;
}

/** What `getState()` from `@push-to/chrome-extension/page` resolves to. */
export type PageState = PushState | UnavailableState;

/** No SDK in the service worker could answer the page. */
export interface UnavailableState {
  status: 'unavailable';
  /**
   * - `sdk_unavailable`: nothing answered. The worker does not construct the
   *   SDK, runs a version older than 1.2.0, or does not know the call.
   * - `configuration_error`: the SDK in the worker could not start;
   *   `message` is the error it logged.
   * - `sender_not_allowed`: this is not a page of the extension.
   * - Anything else: the worker's `getState()` failed.
   */
  error: { code: string; message: string };
}

/** The worker methods a page of the extension can call. */
export type PageMethod =
  | 'getState'
  | 'subscribe'
  | 'unsubscribe'
  | 'identityChanged';

/**
 * What a function of `@push-to/chrome-extension/page` sends to the service
 * worker with `chrome.runtime.sendMessage`. Only this exact `type` and
 * `pushto:permission-granted` are the SDK's: it leaves every other message
 * alone, whatever its prefix.
 */
export interface PageCallMessage {
  type: 'pushto:call';
  /** The version of this protocol. */
  v: 1;
  method: PageMethod;
}

/**
 * What the SDK in the service worker answers. `pushto: 1` tells the page
 * that the SDK wrote the reply, and not another `onMessage` listener of the
 * extension.
 */
export type PageReply =
  | { pushto: 1; ok: true; value?: unknown }
  | { pushto: 1; ok: false; error: SerializedError };

export interface NotificationBadge {
  text: string;
  color?: string;
}

export interface NotificationAutoDismiss {
  behavior: 'timed';
  dismiss_time_ms: number;
}

/**
 * What the SDK reads from a notification's `data`. Every member is optional,
 * and one of the wrong type is ignored. Other members are left alone.
 */
export interface NotificationDisplayData {
  /** Opened in a new tab on click. Only `http:` and `https:` URLs are opened. */
  url?: string;
  /** `https:` URL of the notification icon. */
  icon?: string;
  context_message?: string;
  /** Toolbar badge set when the notification is shown, cleared on click. */
  badge?: NotificationBadge;
  /** A new notification replaces the ones on screen with the same tag. */
  tag?: string;
  auto_dismiss?: NotificationAutoDismiss;
  [key: string]: unknown;
}

/** The push message push-api sends. */
export interface PushApiPayload {
  title: string;
  body: string | null;
  data: NotificationDisplayData;
  notification_id: number;
}

/**
 * The push message of the backend before push-api. Still displayed, so that
 * subscriptions it holds keep working during the cutover, but never tracked.
 */
export interface LegacyPushPayload {
  title: string;
  options: {
    body?: string;
    icon?: string;
    contextMessage?: string;
    data: {
      /** A number is shown under its decimal string. */
      correlationId: string | number;
      link?: string;
      badge?: NotificationBadge;
      tag?: string;
      autoDismissOptions?: { behavior?: string; dismissTimeMS?: number };
    };
  };
}

export type PushPayload = PushApiPayload | LegacyPushPayload;

export type FeedbackEventType =
  | 'delivered'
  | 'opened'
  | 'clicked'
  | 'dismissed'
  | 'session_started'
  | 'opt_out';

/** Body of `POST /v1/feedback`. */
export interface FeedbackEvent {
  notification_id: number;
  event_type: FeedbackEventType;
  /**
   * RFC 3339. The SDK leaves it out, so push-api stamps the event with its
   * own clock: a device whose clock is off would have its events refused.
   */
  occurred_at?: string;
}

/** The user part of the `POST /v1/subscriptions` body. */
export interface SubscriptionUserFields {
  external_id: string;
  /** Only with an identified `external_id`; see `User.hash`. */
  user_hash?: string;
  email?: string;
  first_name?: string;
  last_name?: string;
}

/** `PushSubscription.toJSON()`. push-api ignores `expirationTime`. */
export interface SubscriptionJson {
  endpoint: string;
  expirationTime: number | null;
  keys: { p256dh: string; auth: string };
}

/** Body of `POST /v1/subscriptions`, as far as the SDK fills it. */
export interface RegisterSubscriptionBody extends SubscriptionUserFields {
  subscription: SubscriptionJson;
  metadata: Record<string, string>;
}

/** Body of `DELETE /v1/subscriptions` and `POST /v1/subscriptions/test`. */
export interface SubscriptionOnlyBody {
  subscription: SubscriptionJson;
}

/**
 * Both payload shapes reduced to what the SDK acts on. This is also what is
 * persisted for a notification on screen.
 */
export interface NormalizedNotification {
  /** Marks the persisted shape; entries without it were written by 0.0.x. */
  v: 2;
  /** The `chrome.notifications` id. */
  id: string;
  /** push-api's id. Absent for a legacy payload, which is never tracked. */
  notificationId?: number;
  title: string;
  message: string;
  icon?: string;
  contextMessage?: string;
  /** Already checked to be `http:` or `https:`. */
  url?: string;
  badge?: NotificationBadge;
  tag?: string;
  autoDismissMs?: number;
  requireInteraction?: boolean;
}
