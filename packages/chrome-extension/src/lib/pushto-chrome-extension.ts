declare let self: ServiceWorkerGlobalScope;

import { ApiClient, resolveApiBaseUrl } from './api-client';
import { configurationError, PushToApiError } from './errors';
import { IdentityCallback, RetryAlarm } from './identity-source';
import { PermissionWatcher } from './notification-permission';
import { PageBridge } from './page-bridge';
import {
  PageMethod,
  PushState,
  PushSubscriptionOptions,
  RegistrationResult,
  User,
} from './types';
import {
  IDENTITY_OPTION_NEEDED,
  RegisterSubscription,
  SyncTrigger,
} from './register-subscription';
import { ReceiveNotification } from './receive-notification';

/** What the constructor keeps of its options once they are checked. */
interface Settings {
  api: ApiClient;
  apiKey: string;
  vapidPublicKey?: string;
  defaultNotificationIcon?: string;
  identity?: IdentityCallback;
}

/**
 * Checks the options and builds the API client. Throws an `Error` whose
 * message says what is wrong; the constructor turns it into the error of a
 * `failed` instance.
 */
function readOptions(options: PushSubscriptionOptions): Settings {
  if (!options || typeof options !== 'object') {
    throw new Error(
      'PushNotifications: pass an options object with your browser key, as in `new PushNotifications({ apiKey })`.',
    );
  }
  // Read as unknown: a JavaScript caller, or a value that comes from a
  // build-time environment variable, can pass anything.
  const { apiKey, enabled, identity } = options as {
    apiKey?: unknown;
    enabled?: unknown;
    identity?: unknown;
  };
  // Not coerced: the string "false" is truthy, and a build that meant to
  // turn the SDK off must not start sending instead.
  if (enabled !== undefined && typeof enabled !== 'boolean') {
    throw new Error(
      'PushNotifications: `enabled` must be true or false (a boolean: the string "false" is not one); no request is made.',
    );
  }
  // Without this a build that lost its key sends `Bearer undefined` and
  // only learns of it from a 401 on every call.
  const hasKey = typeof apiKey === 'string' && apiKey.trim() !== '';
  if (!hasKey && enabled !== false) {
    throw new Error(
      'PushNotifications: `apiKey` must be your browser key, a non-empty string. Only `enabled: false` does without one.',
    );
  }
  if (identity !== undefined && typeof identity !== 'function') {
    throw new Error(
      'PushNotifications: `identity` must be a function that returns the signed-in user or null.',
    );
  }

  const key = typeof apiKey === 'string' ? apiKey : '';
  return {
    api: new ApiClient(
      key,
      resolveApiBaseUrl(options.apiBaseUrl),
      enabled !== false,
    ),
    apiKey: key,
    vapidPublicKey: options.vapidPublicKey,
    defaultNotificationIcon: options.defaultNotificationIcon,
    identity: identity as IdentityCallback | undefined,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class PushNotifications {
  /**
   * The instance constructed last in this worker: the one whose registration
   * at startup is still wanted when its turn comes.
   */
  private static latestInstance?: PushNotifications;

  /** Absent in an instance that could not start. */
  private readonly registration?: RegisterSubscription;

  /**
   * Why this instance could not start. With it the instance is `failed`:
   * every method rejects with this very error and nothing is sent.
   */
  private readonly failure?: PushToApiError;

  /**
   * Must run synchronously at the top level of the service worker. It adds
   * every listener the SDK needs and makes no request. With the `identity`
   * option it also schedules the SDK's own registration, which runs after
   * the worker script has finished: see `PushSubscriptionOptions.identity`.
   *
   * It does not need the `notifications` permission: when that is an optional
   * permission that has not been granted, the `chrome.notifications`
   * listeners are left out and added as soon as the permission is there.
   *
   * It never throws, so a configuration it cannot start with does not stop
   * the rest of the service worker. That is: outside a service worker, an
   * invalid `apiBaseUrl`, options that are not an object, a missing or empty
   * `apiKey`, an `enabled` that is not a boolean, an `identity` that is not a
   * function, or a listener that could not be added. The error is logged
   * once with `console.error` (Chrome lists it under Errors on
   * `chrome://extensions`) and the instance is `failed`: every method
   * rejects with it (a `PushToApiError` with the code `configuration_error`),
   * no request is made, and a push that arrives shows nothing.
   */
  constructor(options: PushSubscriptionOptions) {
    let settings: Settings | undefined;
    let failure: PushToApiError | undefined;

    if (
      typeof self === 'undefined' ||
      !('ServiceWorkerGlobalScope' in globalThis)
    ) {
      // No listener is added: in a page they would act in the wrong context
      // (a popup handling the clicks on notifications, for example).
      failure = configurationError(
        "PushNotifications must be initialized in a Service Worker context. Ensure this code is running in your extension's service worker file.",
      );
    } else {
      PushNotifications.latestInstance = this;
      // Before anything else: an answer the `identity` callback of an
      // earlier instance was asked for is not applied from here on.
      RegisterSubscription.constructedAgain();
      try {
        settings = readOptions(options);
      } catch (error) {
        failure = configurationError(messageOf(error));
      }
      // In a service worker the listeners are added whatever the options
      // were: a click on a notification an earlier worker showed is still
      // handled, and a later construction with valid options finds them in
      // place.
      try {
        this.addListeners(settings);
      } catch (error) {
        failure ??= configurationError(
          `PushNotifications could not add its listeners: ${messageOf(error)}`,
        );
        // The listeners that were added read the settings above. Once more,
        // for an instance that could not start; this also adds the ones the
        // failure kept from being added, and tries again the `push` or
        // `action.onClicked` listener whose add threw (if that throws again,
        // the next construction tries it once more).
        try {
          this.addListeners(undefined);
        } catch {
          // What could be added is in place.
        }
      }
    }

    if (!settings || failure) {
      // Never the default: `failure` is set whenever `settings` is not.
      failure ??= configurationError('PushNotifications could not start.');
      this.failure = failure;
      console.error(
        `[PushTo] PushNotifications could not start: ${failure.message.replace(/\.$/, '')}. Every method rejects with this error, and no request is made.`,
      );
      return;
    }
    this.registration = new RegisterSubscription(
      settings.api,
      settings.apiKey,
      settings.vapidPublicKey,
      settings.identity,
    );
    if (!settings.api.enabled) {
      // `info`, which Chrome keeps out of the extension's Errors page: the
      // developer chose this.
      console.info(
        '[PushTo] enabled: false: no request is made to the Push To API; nothing is registered.',
      );
    } else if (settings.identity) {
      // In a task of its own, not here: the constructor stays synchronous,
      // and the callback may use what the worker script defines after it.
      // Not for an instance that another construction has replaced.
      setTimeout(() => {
        if (PushNotifications.latestInstance === this) {
          void this.sync('startup');
        }
      }, 0);
    }
  }

  /**
   * Adds the SDK's listeners, once per worker, and makes them read this
   * instance: without `settings` (the instance could not start) a push shows
   * nothing and nothing is reported or registered. With `enabled: false` a
   * push is displayed, through the same delivery gate, and nothing is
   * reported or registered.
   */
  private addListeners(settings: Settings | undefined) {
    // `initialize` tries again, on every call, an add of its own that threw.
    // One that throws again must not keep the listeners below from being
    // added: its error is thrown once they are.
    let receiveFailure: { error: unknown } | undefined;
    try {
      ReceiveNotification.initialize({
        // No client, no feedback.
        api: settings?.api.enabled ? settings.api : undefined,
        defaultNotificationIcon: settings?.defaultNotificationIcon,
        failed: settings === undefined,
      });
    } catch (error) {
      receiveFailure = { error };
    }

    // `notifications` was granted: `permissions.onAdded` says so (`grant`),
    // and so does the message a page of the extension sends after
    // `requestNotificationPermission()` (`message`).
    const granted = (trigger: 'grant' | 'message') => {
      ReceiveNotification.attachNotificationListeners();
      if (this.mode !== 'enabled') {
        return;
      }
      // With the `identity` option the callback is asked now, so the
      // registration carries the hash the application has at this moment,
      // also after a browser restart. Chrome's own event does not wait for
      // the time a failure set for the next attempt; the message, which a
      // page can repeat, does.
      if (settings?.identity) {
        void this.sync(trigger);
        return;
      }
      // chrome.* events have no waitUntil: only make sure nothing is left
      // as an unhandled rejection. A registration that fails here is made
      // again by the next explicit call.
      this.registerRemembered().catch((error) =>
        console.warn(
          '[PushTo] could not register after the notifications permission was granted',
          error,
        ),
      );
    };

    PermissionWatcher.initialize({
      added: () => granted('grant'),
      // In every mode: the cache describes a subscription the browser no
      // longer has, and forgetting it is a local operation.
      removed: () => {
        RegisterSubscription.forgetRegistration().catch((error) =>
          console.warn('[PushTo] could not forget the registration', error),
        );
      },
    });

    // The calls of the extension's pages reach this instance, in every mode:
    // one that could not start answers each with its construction error.
    PageBridge.initialize({
      granted: () => granted('message'),
      call: (method) => this.pageCall(method),
    });

    // The listener is added only by an SDK that has the `identity` option:
    // nothing else sets the alarm. What it calls is replaced every time.
    RetryAlarm.initialize(
      () => void this.sync('alarm'),
      settings?.identity !== undefined,
    );

    if (receiveFailure) {
      throw receiveFailure.error;
    }
  }

  /**
   * Fixed by the constructor. The listeners read the mode of the instance
   * constructed last when their event arrives.
   */
  private get mode(): 'enabled' | 'disabled' | 'failed' {
    if (!this.registration) {
      return 'failed';
    }
    return this.registration.enabled ? 'enabled' : 'disabled';
  }

  /**
   * The registration calls of an instance that started. Throws the
   * construction error otherwise: every public method goes through this
   * before anything else, its own argument checks included, and inside an
   * `async` function or a `then`, so that the caller gets a rejection.
   */
  private started(): RegisterSubscription {
    if (!this.registration) {
      // Never the default: see the constructor.
      throw (
        this.failure ?? configurationError('PushNotifications could not start.')
      );
    }
    return this.registration;
  }

  /**
   * Registers this browser for the signed-in user. Call it on sign-in and on
   * every service-worker start while the user is signed in; when nothing
   * changed in the last 24 hours it makes no request (`status: 'unchanged'`).
   *
   * push-api finds or creates the user with `external_id` = `user.id` and
   * makes this browser's push subscription active for that user only: it is
   * disabled for whichever user (anonymous or not) it was registered to
   * before.
   *
   * After `unsubscribe()` it registers nothing and resolves with
   * `status: 'unsubscribed'`; without the `notifications` permission, with
   * `status: 'permission_required'`; with `enabled: false`, always with
   * `status: 'disabled'`. The identity is remembered in each case.
   *
   * Rejects with a `TypeError` when `user.id` is missing or empty, or is a
   * number that is not a safe integer (pass such an id as a string), and
   * with a `PushToApiError` when push-api refuses the call.
   *
   * With the `identity` option this call still registers exactly what it is
   * given, at once, and drops any callback answer that was asked for before
   * it.
   */
  public async identify(user: User): Promise<RegistrationResult> {
    this.started();
    const id: unknown = user?.id;
    // Which numbers are an id is checked by the registration itself, for
    // `registerPushSubscription` too: it rejects the others.
    const valid =
      (typeof id === 'string' && id.trim() !== '') || typeof id === 'number';
    if (!valid) {
      throw new TypeError(
        'PushNotifications.identify: `user.id` is required. Use reset() for a signed-out (anonymous) subscriber.',
      );
    }
    return this.register(user);
  }

  /**
   * Back to the anonymous subscriber of this browser. Call it on sign-out.
   *
   * The push subscription is registered under `anon:<anonymousId>` and
   * push-api disables it for the previous user, so that user's notifications
   * no longer reach this browser. What the SDK remembered about the previous
   * user (id, `hash`, …) is dropped, and its notifications still on screen
   * are taken away. The previous user's row stays on the server; deleting it
   * is a server-side call.
   *
   * With the `identity` option this call still registers exactly what it is
   * given, at once, and drops any callback answer that was asked for before
   * it.
   */
  public reset(): Promise<RegistrationResult> {
    return this.register(undefined);
  }

  /**
   * Turns push notifications on for this browser: ends the opt-out left by
   * `unsubscribe()` and registers with the identity last given to
   * `identify` / `reset` (the anonymous subscriber if none was). It is the
   * only call that ends an opt-out; call it from your "turn notifications
   * on" control. Without an opt-out it registers the remembered identity.
   * With `enabled: false` it ends the opt-out and registers nothing
   * (`status: 'disabled'`).
   *
   * With the `identity` option the identity it registers is the callback's
   * answer, asked now, also without the `notifications` permission (the
   * answer is remembered and the result is `permission_required`). The
   * callback is not asked when a registration under 24 hours old already
   * covers the identity the SDK remembers (`status: 'unchanged'`), nor with
   * `enabled: false`. When the callback fails, the call rejects with a
   * `PushToApiError` whose code is `identity_unavailable` (`details.reason`
   * is `'error'`, `'timeout'` or `'invalid_answer'`); the opt-out stays
   * ended. If `identify`, `reset` or `identityChanged` is called before the
   * callback answers, the answer is dropped and the promise settles like
   * that later call; if the SDK was constructed again instead, it rejects
   * with `identity_unavailable` and `details.reason: 'superseded'`.
   */
  public async subscribe(): Promise<RegistrationResult> {
    return this.started().subscribe(this.getExtensionUrl());
  }

  /**
   * `identify(user)` when `user` has an `id`, `reset()` without a `user`.
   * Kept for source compatibility; prefer those two names. A `user` without
   * an `id` registers the anonymous subscriber with the other fields given.
   * Rejects with a `TypeError` for a numeric `id` that is not a safe integer.
   *
   * With the `identity` option this call still registers exactly what it is
   * given, at once, and drops any callback answer that was asked for before
   * it.
   */
  public registerPushSubscription(user?: User): Promise<RegistrationResult> {
    return this.register(user);
  }

  /**
   * Tells the SDK that who is signed in may have changed. Call it after a
   * sign-in, a sign-out or a switch of account, from the worker or from a page
   * (`identityChanged` in `@push-to/chrome-extension/page`). Needs the
   * `identity` option: without it, it rejects with a `TypeError` (use
   * `identify` / `reset` instead).
   *
   * From the moment it is called, no push is displayed in this service
   * worker until the change is confirmed. That is also stored, with a write
   * that starts in the call itself: once it has landed, a worker or a browser
   * that restarts still holds pushes back, and asks your callback again:
   * when it starts, or, while the time an earlier failed or unfinished
   * registration set for the next attempt is still ahead, when that time
   * comes. With `enabled: false` the SDK asks nothing by itself: pushes stay
   * held back until your next `identityChanged()`, `identify` or `reset`.
   * (A worker that stops before that one write has landed has lost the
   * call.) The SDK asks your `identity` callback, remembers the
   * answer as `identify` / `reset` would (taking its notifications off the
   * screen when the user is a different one) and registers it. A call for the
   * user who is already registered changes nothing and usually sends no
   * request.
   *
   * Resolves like `identify`: `registered`, `unchanged`, `permission_required`,
   * `unsubscribed` (it does not end an opt-out) or `disabled`. Rejects with a
   * `PushToApiError`: the API's refusal, or `identity_unavailable`, whose
   * `details.reason` says why:
   *
   * - `'error'`, `'timeout'`, `'invalid_answer'`: the callback threw or
   *   rejected, did not settle within 10 seconds, or returned something that
   *   is neither a user with an `id` nor `null`. Pushes stay held back and the
   *   SDK's notifications are taken off the screen. The SDK asks again later
   *   by itself, except with `enabled: false`, where nothing retries: call
   *   `identityChanged()` again, or `identify` / `reset`.
   * - `'superseded'`: `PushNotifications` was constructed again before the
   *   callback answered, and no identity call was made after that. The answer
   *   was dropped; pushes stay held back and the SDK's notifications are
   *   taken off the screen, until the next `identityChanged()`, `identify` or
   *   `reset`, or the registration the new instance makes by itself.
   *
   * If `identify`, `reset` or another `identityChanged` is called before the
   * callback answers, this answer is dropped and the promise settles like
   * that later call.
   *
   * Call it on sign-in and sign-out only, not on every auth event (a token
   * refresh is not a change of user): each call asks your callback once.
   */
  public async identityChanged(): Promise<RegistrationResult> {
    // Nothing is awaited in here: the registration call raises the
    // generation synchronously.
    const registration = this.started();
    if (!registration.asksIdentity) {
      throw new TypeError(IDENTITY_OPTION_NEEDED);
    }
    return registration.identityChanged(this.getExtensionUrl());
  }

  /**
   * What this browser knows about its permission, subscription and
   * registration, read from the browser and `chrome.storage.local`. It makes
   * no request, so `registered` is what the SDK remembers, not what the
   * server holds.
   */
  public async getState(): Promise<PushState> {
    return this.started().getState();
  }

  /**
   * Stops push notifications for this browser until `subscribe()` is called.
   * From the moment it is called, a push that arrives is not displayed. The
   * browser's subscription is removed, push-api is told to disable it,
   * the SDK's notifications on screen are taken away, and its registration
   * and VAPID caches are deleted. `identify` / `reset` keep working (they
   * remember the identity and resolve with `status: 'unsubscribed'`) but
   * register nothing, and a push that still arrives is not displayed.
   *
   * The opt-out is stored when the call is made. The rest happens when the
   * call's turn comes, after the registration calls made before it. A
   * service worker that stops in between leaves the browser opted out, with
   * its push subscription still there and push-api not told: push-api keeps
   * sending, and the SDK displays nothing. The next `unsubscribe()` or
   * `subscribe()` settles it.
   *
   * It works offline: a failed call to push-api is logged, not thrown,
   * because removing the browser's subscription is what stops delivery.
   * Rejects if the opt-out could not be stored, before anything else is
   * done, and if the browser could not remove the subscription.
   *
   * With `enabled: false` everything but the call to push-api happens.
   */
  public async unsubscribe(): Promise<void> {
    return this.started().unsubscribe();
  }

  /**
   * Asks push-api to send its fixed test notification to this browser. It
   * arrives through the normal push path and is displayed like any other.
   *
   * Rejects with a `PushToApiError`: `subscription_not_found` when this
   * browser is not registered (register first); `rate_limited` when a test
   * was sent to it less than 30 seconds ago (`details.scope` is `"address"`)
   * or the tenant's ceiling of test pushes is reached (`"tenant"`), with
   * `details.retry_after` in seconds. The request is not retried. With
   * `enabled: false` it rejects with the code `disabled` (`status` 0).
   */
  public async sendTestNotification(): Promise<{ notificationId: number }> {
    return this.started().sendTestNotification();
  }

  /**
   * A call from one of the extension's pages, whose sender the bridge has
   * checked. The method is called at once, with nothing awaited before it,
   * and settles as it does for the worker's own code.
   */
  private pageCall(method: PageMethod): Promise<unknown> {
    switch (method) {
      case 'getState':
        return this.getState();
      case 'subscribe':
        return this.subscribe();
      case 'unsubscribe':
        return this.unsubscribe();
      case 'identityChanged':
        return this.identityChanged();
    }
  }

  private async register(user?: User): Promise<RegistrationResult> {
    return this.started().registerPushSubscription(
      this.getExtensionUrl(),
      user,
    );
  }

  private async registerRemembered() {
    return this.started().registerRemembered(this.getExtensionUrl());
  }

  /**
   * The registration the SDK makes by itself, with the `identity` option.
   * Never rejects: nothing awaits it (a timer, a `chrome.*` event), and
   * the registration call records and logs its own failures.
   */
  private async sync(trigger: SyncTrigger): Promise<void> {
    try {
      await this.registration?.sync(trigger, this.getExtensionUrl());
    } catch (error) {
      console.warn('[PushTo] could not register by itself', error);
    }
  }

  private getExtensionUrl(): string {
    try {
      return chrome.runtime.getURL('/');
    } catch (error) {
      throw new Error(
        `Failed to read the extension URL: ${error instanceof Error ? error.message : String(error)}. ` +
          'Make sure the Service Worker is properly installed and activated.',
      );
    }
  }
}
