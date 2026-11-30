declare let self: ServiceWorkerGlobalScope;

import { ApiClient, PushToApiError } from './api-client';
import { disabledError, identityUnavailable } from './errors';
import { SDK_VERSION } from './constants';
import {
  AskedIdentity,
  IdentityCallback,
  IdentitySource,
  RETRY_ALARM,
  retryDelayMs,
  retryWaitMs,
} from './identity-source';
import { hasNotificationsPermission } from './notification-permission';
import {
  assertSafeId,
  identifiedId,
  PushNotificationStorage,
  StoredRegistration,
  StoredRegistrationAttempt,
  StoredRegistrationError,
} from './push-notification-storage';
import { clearDisplayedNotifications } from './receive-notification';
import { notificationStatus } from './status';
import {
  PushState,
  RegisterSubscriptionBody,
  RegistrationResult,
  SubscriptionJson,
  SubscriptionUserFields,
  User,
} from './types';

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * The user part of the `POST /v1/subscriptions` body for a `User`.
 *
 * `external_id` is always sent, because push-api finds or creates the user by
 * it: an anonymous subscriber gets `anon:<anonymousId>`. A string `id` is sent
 * with its surrounding whitespace removed (`String.prototype.trim`) and
 * otherwise untouched; a safe integer as its decimal string. push-api checks
 * `user_hash` against exactly that string. `user_hash` is sent
 * only next to an identified id: an anonymous id needs no proof. `name` is
 * split on its first run of whitespace. Absent and empty fields are left out
 * (push-api refuses `""`), and `properties` / `preferences` are never sent.
 */
export function toUserBody(
  user: User | undefined,
  anonymousId: string,
): SubscriptionUserFields {
  // A numeric id is still an identity, when it is a safe integer.
  const id = identifiedId(user);
  const body: SubscriptionUserFields = {
    external_id: id ?? `anon:${anonymousId}`,
  };

  const hash = id === undefined ? undefined : text(user?.hash);
  if (hash) {
    body.user_hash = hash;
  }

  const email = text(user?.email);
  if (email) {
    body.email = email;
  }

  const name = text(user?.name);
  if (name) {
    const [, firstName, lastName] = /^(\S+)\s*([\s\S]*)$/.exec(name) ?? [];
    if (firstName) {
      body.first_name = firstName;
    }
    if (lastName) {
      body.last_name = lastName;
    }
  }

  return body;
}

export function urlBase64ToUint8Array(b64: string) {
  const padding = '='.repeat((4 - (b64.length % 4)) % 4);
  const base64 = (b64 + padding).replace(/-/g, '+').replace(/_/g, '/');

  let rawData: string;
  try {
    rawData = globalThis.atob(base64);
  } catch {
    throw new Error('The VAPID public key is not valid base64url');
  }
  const outputArray = new Uint8Array(rawData.length);

  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }

  return outputArray;
}

function sameBytes(a: Uint8Array, b: Uint8Array) {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

/**
 * How long a registration, and the VAPID key read from the API, are trusted.
 * After that both are sent / read again even if nothing changed locally, so a
 * device recovers within a day from what it cannot see: an endpoint push-api
 * disabled, a user row removed, a rotated VAPID key.
 */
export const REGISTRATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** A stored time in the future (the clock was set back) is not fresh. */
function isFresh(timestamp: number, now: number) {
  const age = now - timestamp;
  return age >= 0 && age < REGISTRATION_MAX_AGE_MS;
}

const REGISTER_FIRST =
  'Register this browser first: call identify() or reset() (subscribe() after an unsubscribe()), and wait for it to resolve with status "registered" or "unchanged".';

/** `undefined` for a subscription without an address or keys. */
function toSubscriptionJson(
  subscription: PushSubscription,
): SubscriptionJson | undefined {
  const { endpoint, expirationTime, keys } = subscription.toJSON();
  if (!endpoint || !keys?.p256dh || !keys?.auth) {
    return undefined;
  }
  return {
    endpoint,
    expirationTime: expirationTime ?? null,
    keys: { p256dh: keys.p256dh, auth: keys.auth },
  };
}

/**
 * The browser's push subscription, or `null`: also when it cannot be read,
 * which is what `pushManager` does without the `notifications` permission.
 */
async function currentSubscription(): Promise<PushSubscription | null> {
  if (typeof self === 'undefined' || !self.registration) {
    return null;
  }
  try {
    return await self.registration.pushManager.getSubscription();
  } catch {
    return null;
  }
}

/**
 * What `getState()` compares with the cached registration: the address and
 * both keys, because push-api holds all three and a change of any of them
 * makes what it holds stale.
 */
function hashSubscription(subscription: SubscriptionJson): Promise<string> {
  return sha256Hex(
    JSON.stringify([
      subscription.endpoint,
      subscription.keys.p256dh,
      subscription.keys.auth,
    ]),
  );
}

/**
 * Whether the cached registration covers the identity asked for: it exists,
 * it was made for `wanted` (the user's id, or `anon:<anonymousId>`), and the
 * browser still has the push subscription it was made for. Its age does not
 * matter here.
 *
 * `wanted` is `undefined` when no identity was ever asked for: any
 * registration counts then, one written by 1.0.0 (no external id) included.
 * An entry without the hash of its subscription (1.0.0 again) only needs a
 * subscription to exist.
 *
 * Which API key and host the registration was made with is a separate
 * question; see `RegisterSubscription.madeWithThisConfiguration`.
 */
async function covers(
  registration: StoredRegistration | undefined,
  wanted: string | undefined,
  subscription: PushSubscription | null,
): Promise<boolean> {
  if (!registration || !subscription) {
    return false;
  }
  if (wanted !== undefined && registration.externalId !== wanted) {
    return false;
  }
  if (registration.subscriptionHash === undefined) {
    return true;
  }
  const current = toSubscriptionJson(subscription);
  return (
    current !== undefined &&
    registration.subscriptionHash === (await hashSubscription(current))
  );
}

/**
 * What `pt_registrationError` says of a failure: the code and the HTTP
 * status of a `PushToApiError`, the `name` of anything else. Never the
 * message, which could repeat what was sent.
 */
function failureCode(error: unknown): { code: string; status: number } {
  if (error instanceof PushToApiError) {
    return { code: error.code.slice(0, 64), status: error.status };
  }
  const name = (error as { name?: unknown } | null)?.name;
  return {
    code: typeof name === 'string' && name ? name.slice(0, 64) : 'Error',
    status: 0,
  };
}

/**
 * What makes the SDK register by itself (only with the `identity` option):
 * the worker started, `chrome.permissions.onAdded` reported the
 * `notifications` permission (`grant`), a page of the extension said it was
 * granted (`message`), or the `pt-retry` alarm fired.
 */
export type SyncTrigger = 'startup' | 'grant' | 'message' | 'alarm';

/** See `PushNotifications.identityChanged`, which checks it first. */
export const IDENTITY_OPTION_NEEDED =
  'identityChanged() needs the identity option; without it call identify(user) or reset().';

/** An answer of the `identity` callback that was not applied; see `applyAnswer`. */
const DROPPED = Symbol('dropped');

/** See `RegisterSubscription.syncing`. */
interface CallbackRun {
  /** The generation the callback was asked in. */
  generation: number;
  /**
   * True once the step that applies the answer (or records that there is
   * none) has begun in the queue. From then on the run has read the opt-out
   * as it was: see `subscribeAsking`.
   */
  applying: boolean;
  /**
   * `undefined` when the answer was dropped: an identity call was made
   * meanwhile, and that call registers. Rejects like `applyAnswer`.
   */
  result: Promise<RegistrationResult | undefined>;
}

function isEndpointConflict(error: unknown) {
  return (
    error instanceof PushToApiError &&
    error.status === 409 &&
    error.code === 'endpoint_conflict'
  );
}

export class RegisterSubscription {
  /** Per worker: the warning for a `hash` without an `id` is logged once. */
  private static warnedHashWithoutId = false;

  // One registration at a time: two that overlap (anonymous at startup, then
  // identified) could finish out of order and leave the fingerprint of the
  // earlier one, and the next call would be skipped for 24 hours. Static
  // because the SDK can be constructed more than once in a worker, and every
  // instance registers the same browser.
  private static queue: Promise<unknown> = Promise.resolve();

  /**
   * The identity call made last in this worker (`identify`, `reset`,
   * `registerPushSubscription`, `identityChanged`), with the generation it
   * raised. A call whose callback answer was dropped because a later one
   * was made settles like that later one.
   */
  private static latestIdentityCall?: {
    generation: number;
    result: Promise<RegistrationResult>;
  };

  /**
   * The registration under way that asked the `identity` callback last: an
   * automatic one (`sync`), the one of `subscribe()`, or the one of
   * `identityChanged()`, from the moment it asks the callback until its
   * answer is applied. A `sync` or a `subscribe()` that finds a
   * registration is needed meanwhile (the grant reported twice, a grant
   * during the one at startup, the `subscribe()` a page sends right after a
   * grant, the alarm during an `identityChanged()`) joins it: one callback
   * call, one request, and one record if it fails. This is the only place
   * where a call of the callback is shared.
   *
   * `identityChanged()` never joins: it always starts a run of its own, in
   * the generation it has just raised, and that run takes this place.
   */
  private static syncing?: CallbackRun;

  /**
   * The automatic attempt this worker has written down and not ended yet
   * (see `beginAttempt`), and how many `sync` calls are waiting for it to
   * end. This is what tells an attempt that is under way here from one an
   * earlier worker did not live to finish: only the second is waited out.
   */
  private static attemptUnderWay?: { at: number; holders: number };

  /** Computed once per instance; see `configHash`. */
  private configHashed?: Promise<string>;

  constructor(
    private readonly api: ApiClient,
    private readonly apiKey: string,
    private readonly vapidPublicKey?: string,
    private readonly identity?: IdentityCallback,
  ) {}

  /**
   * SHA-256 of the configuration this instance registers with: the API
   * root, the API key and the configured VAPID public key (not one read
   * from the API). It is stored with a registration, so that a build with
   * another key or another host can tell that the cached registration is
   * not its own without asking anybody. The key is only ever stored inside
   * this hash.
   *
   * This is a second hash next to `fingerprint`, not a part split off it:
   * the fingerprint also covers the user and the subscription, which are
   * not known before the `identity` callback has answered, and entries
   * written by 1.1.0 keep a fingerprint that still compares.
   */
  private configHash(): Promise<string> {
    this.configHashed ??= sha256Hex(
      JSON.stringify([
        'config',
        this.api.baseUrl,
        this.apiKey,
        this.vapidPublicKey?.trim() || null,
      ]),
    );
    return this.configHashed;
  }

  /**
   * Whether the cached registration was made with this instance's API key,
   * host and configured VAPID key. `undefined` when the entry does not say
   * (it was written before 1.2.0).
   */
  private async madeWithThisConfiguration(
    registration: StoredRegistration,
  ): Promise<boolean | undefined> {
    if (registration.configHash === undefined) {
      return undefined;
    }
    return registration.configHash === (await this.configHash());
  }

  /** Whether the SDK was constructed with the `identity` option. */
  public get asksIdentity(): boolean {
    return this.identity !== undefined;
  }

  /**
   * The SDK was constructed again in this worker. That counts as an
   * identity call: an answer the callback of the instance before was asked
   * for is not applied.
   */
  public static constructedAgain(): void {
    IdentitySource.bump();
    RegisterSubscription.latestIdentityCall = undefined;
  }

  /**
   * Every identity call goes through here, before its first `await`: the
   * generation is raised synchronously, so that an answer the callback was
   * asked for before this call is never applied after it.
   */
  private identityCall(
    run: (generation: number) => Promise<RegistrationResult>,
  ): Promise<RegistrationResult> {
    const generation = IdentitySource.bump();
    const result = run(generation);
    RegisterSubscription.latestIdentityCall = { generation, result };
    return result;
  }

  /**
   * `false` for an SDK constructed with `enabled: false`: the calls below
   * do their local part and nothing is subscribed or sent.
   */
  public get enabled(): boolean {
    return this.api.enabled;
  }

  /**
   * Everything that reads or changes the registration runs in call order,
   * each after the one before it has settled; one that failed does not stop
   * the next.
   */
  private static enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = RegisterSubscription.queue.then(task, task);
    RegisterSubscription.queue = result.catch(() => undefined);
    return result;
  }

  /**
   * Registers this browser with push-api: one `POST /v1/subscriptions`, which
   * finds or creates the user and registers the push subscription for it.
   *
   * The call is skipped (`unchanged`) when nothing it would send has changed
   * since the last successful registration and that one is under 24 hours
   * old, so this is cheap to call on every service-worker start: no request
   * at all then.
   *
   * Without the `notifications` permission nothing is subscribed or sent
   * (`permission_required`). The registration is made once the permission
   * is there: by {@link registerRemembered} without the `identity` option,
   * by {@link sync}, which asks the callback, with it.
   *
   * After `unsubscribe()` nothing is subscribed or sent either
   * (`unsubscribed`): only {@link subscribe} ends an opt-out. This matters
   * because this call is meant to run on every service-worker start, where
   * it must not undo what the user asked for.
   *
   * With `enabled: false` nothing is subscribed or sent either (`disabled`),
   * also after `unsubscribe()` and without the permission.
   *
   * In every case `user` is remembered as the identity asked for.
   *
   * Rejects with a `TypeError` for a numeric `user.id` that is not a safe
   * integer, before anything is remembered, cleared or sent.
   */
  public async registerPushSubscription(
    currentUrl: string,
    user?: User,
  ): Promise<RegistrationResult> {
    assertSafeId(user);
    // Nothing is awaited above: see `identityCall`.
    return this.identityCall(() =>
      RegisterSubscription.enqueue(() => this.apply(currentUrl, user)),
    );
  }

  /**
   * What a registration call does once it is its turn in the queue, for an
   * explicit call and for an answer of the `identity` callback alike:
   * remember the identity, then register unless the user opted out. The
   * opt-out and (in `register`) the permission are read here, inside the
   * queue, so a state that changed while the callback ran is respected.
   */
  private async apply(
    currentUrl: string,
    user?: User,
    fromCallback = false,
  ): Promise<RegistrationResult> {
    await this.remember(user, fromCallback);
    // With `enabled: false` the answer is `disabled` whether or not the
    // user opted out: `register` gives it.
    if (this.enabled && (await PushNotificationStorage.isOptedOutInQueue())) {
      return {
        status: 'unsubscribed',
        externalId: toUserBody(
          user,
          await PushNotificationStorage.getAnonymousId(),
        ).external_id,
      };
    }
    return this.register(currentUrl, user);
  }

  /**
   * Ends an opt-out and registers with the identity last asked for (the
   * anonymous subscriber when none was). The only call that ends an opt-out.
   * On a browser that is not opted out it is a registration with the
   * remembered identity. With `enabled: false` the opt-out ends all the
   * same, and nothing is registered (`disabled`).
   *
   * With the `identity` option the identity to register is the callback's
   * answer; see `subscribeAsking`.
   */
  public subscribe(currentUrl: string): Promise<RegistrationResult> {
    const identity = this.identity;
    // With `enabled: false` the callback is asked by `identityChanged()`
    // only.
    if (identity && this.enabled) {
      return this.subscribeAsking(currentUrl, identity);
    }
    return RegisterSubscription.enqueue(async () => {
      if (await PushNotificationStorage.isOptedOutInQueue()) {
        await PushNotificationStorage.setOptedOut(false);
      }
      const identity = await PushNotificationStorage.getIdentity();
      if (!identity) {
        await this.remember(undefined, false);
      }
      return this.register(currentUrl, identity?.user);
    });
  }

  /**
   * `subscribe()` with the `identity` option. The opt-out ends first. Then,
   * unless a registration under 24 hours old already covers the remembered
   * identity (`unchanged`, and the callback is not called), the callback is
   * asked and its answer registered.
   *
   * When a registration that asked the callback is already under way (a
   * page calls `subscribe()` right after the grant that started one), this
   * call joins it instead of asking the callback a second time: see
   * `syncing`.
   *
   * Rejects with `identity_unavailable` when the callback fails; the
   * failure is recorded and tried again later, and the opt-out stays ended,
   * because the user asked to turn notifications on.
   */
  private async subscribeAsking(
    currentUrl: string,
    identity: IdentityCallback,
  ): Promise<RegistrationResult> {
    const first = await RegisterSubscription.enqueue(async () => {
      if (await PushNotificationStorage.isOptedOutInQueue()) {
        await PushNotificationStorage.setOptedOut(false);
      }
      const covered = await this.coveredResult();
      if (covered) {
        return { covered };
      }
      // Decided here, inside the queue. A run that has not begun to apply
      // its answer will do so after this step, with the opt-out ended. One
      // that has begun read the opt-out as it was before: its `unsubscribed`
      // is not the answer to this call. And one that was asked before an
      // identity call was made will have its answer dropped.
      const running = RegisterSubscription.syncing;
      const joinable =
        running !== undefined &&
        !running.applying &&
        running.generation === IdentitySource.generation;
      return { run: joinable ? running : undefined };
    });
    if (first.covered) {
      return first.covered;
    }
    const run = first.run ?? this.startRun(currentUrl, identity);
    // A failure of the callback, or of the registration, is this call's too.
    const result = await run.result;
    return result ?? RegisterSubscription.settleLikeLatest(run.generation);
  }

  /**
   * Asks the callback and applies its answer, as the run the next `sync` or
   * `subscribe()` joins: see `syncing`. The caller awaits `result`.
   * `identityChanging` is true for the run of `identityChanged()`.
   */
  private startRun(
    currentUrl: string,
    identity: IdentityCallback,
    identityChanging = false,
  ): CallbackRun {
    const asked = IdentitySource.ask(identity);
    const run: CallbackRun = {
      generation: asked.generation,
      applying: false,
      result: this.applyAnswer(currentUrl, asked, identityChanging, () => {
        run.applying = true;
      }).then((result) => (result === DROPPED ? undefined : result)),
    };
    RegisterSubscription.syncing = run;
    const finished = () => {
      if (RegisterSubscription.syncing === run) {
        RegisterSubscription.syncing = undefined;
      }
    };
    run.result.then(finished, finished);
    return run;
  }

  /**
   * `identityChanged()`: who is signed in may have changed. Only with the
   * `identity` option.
   *
   * 1. The delivery gate closes at once, in memory. The mark in
   *    `pt_identity` that keeps it closed in a later worker is written at
   *    once too, without waiting for the registration queue, and again when
   *    this call's turn in the queue comes. So a worker or a browser that
   *    stops after that first write has landed starts with the gate closed
   *    and asks the callback again: at its start, or, while the time an
   *    earlier failure or unfinished attempt set is still ahead, when the
   *    alarm for that time fires (`needsSync`). With `enabled: false`
   *    nothing asks at a start: the gate stays closed until the next
   *    identity call. A worker that stops before that write (a storage
   *    write away from the call) has lost the call. Until an identity is
   *    remembered again, what arrives is for a user who may have left.
   * 2. The callback is asked with a call of its own, whatever the backoff.
   * 3. Its answer is applied as `identify` / `reset` would apply it, which
   *    removes the mark. If the callback fails, the mark stays, the SDK's
   *    notifications are taken off the screen (who is at the browser is not
   *    known), and the call rejects with `identity_unavailable`.
   *
   * If another identity call is made before the callback answers, the
   * answer is dropped and this call settles like that later one. If the SDK
   * was constructed again instead, there is no later call: the screen is
   * cleared as for a callback that failed, the mark stays, and the call
   * rejects with `identity_unavailable` (`details.reason: 'superseded'`).
   */
  public identityChanged(currentUrl: string): Promise<RegistrationResult> {
    const identity = this.identity;
    if (!identity) {
      return Promise.reject(new TypeError(IDENTITY_OPTION_NEEDED));
    }
    // Nothing is awaited above: see `identityCall`.
    return this.identityCall(async (generation) => {
      PushNotificationStorage.identityChangeStarted();
      // Not awaited: the write starts now, and the callback is asked below
      // without waiting for it.
      void PushNotificationStorage.markIdentityPendingAtOnce();
      // Queued and not awaited: the steps below queue behind it. A mark
      // that cannot be stored leaves the gate to the in-memory state above
      // and to the identity the answer brings.
      RegisterSubscription.enqueue(() =>
        PushNotificationStorage.markIdentityPending(),
      ).catch((error) =>
        console.warn(
          '[PushTo] could not store that the identity is changing',
          error,
        ),
      );
      // A run of its own, which a `sync` or a `subscribe()` made from here
      // on joins: one failure of the callback is then recorded once.
      const result = await this.startRun(currentUrl, identity, true).result;
      return result ?? RegisterSubscription.settleLikeLatest(generation, true);
    });
  }

  /**
   * The registration the SDK makes by itself, with the `identity` option:
   * it asks the callback and registers the answer. Nothing happens (and the
   * callback is not called) with `enabled: false`, after `unsubscribe()`,
   * without the `notifications` permission, or while a registration under
   * 24 hours old covers the remembered identity. At a worker start, and
   * when a page says the permission was granted, nothing happens either
   * before the time the last failure set for the next attempt. A grant that
   * `chrome.permissions.onAdded` reports is the user's action and does not
   * wait, and the alarm is that time.
   *
   * Chrome can stop the worker before the attempt ends: it runs from a
   * timer or a `chrome.*` event, which keep no worker alive, and a pending
   * `pushManager.subscribe()` does not either. So the attempt is written
   * down, with the `pt-retry` alarm, before the callback is asked: see
   * `beginAttempt`. An alarm that fires while that attempt is still under
   * way in this worker is set again at once: see
   * `keepAlarmForAttemptUnderWay`.
   *
   * Never rejects: a failure is recorded, logged, and tried again later.
   * Resolves to `undefined` when nothing was registered.
   */
  public async sync(
    trigger: SyncTrigger,
    currentUrl: string,
  ): Promise<RegistrationResult | undefined> {
    const identity = this.identity;
    if (!identity || !this.enabled) {
      if (trigger === 'alarm') {
        // Set by an SDK that had the option; this one does not retry.
        await chrome.alarms?.clear(RETRY_ALARM).catch(() => undefined);
      }
      return undefined;
    }
    if (trigger === 'alarm') {
      await this.keepAlarmForAttemptUnderWay();
    }
    let attemptAt: number | undefined;
    try {
      // One step in the queue for both: a second `sync` that had its turn
      // in between would not find the run of this one to join.
      const needed = await RegisterSubscription.enqueue(async () => {
        if (!(await this.needsSync(trigger))) {
          return false;
        }
        attemptAt = await this.beginAttempt();
        return true;
      });
      if (!needed) {
        return undefined;
      }
      // Not one whose answer an identity call made since will drop.
      const running = RegisterSubscription.syncing;
      if (running && running.generation === IdentitySource.generation) {
        // Its failure is its own to log.
        return await running.result.catch(() => undefined);
      }
      // Dropped (`undefined`): the identity call that was made meanwhile
      // registers.
      return await this.startRun(currentUrl, identity).result;
    } catch (error) {
      // A failure of the callback was logged where it was called.
      if (
        !(error instanceof PushToApiError) ||
        error.code !== 'identity_unavailable'
      ) {
        console.warn(
          '[PushTo] could not register by itself; it is tried again later',
          error,
        );
      }
      return undefined;
    } finally {
      if (attemptAt !== undefined) {
        const at = attemptAt;
        await RegisterSubscription.enqueue(() => this.endAttempt(at));
      }
    }
  }

  /**
   * Runs in the queue, once `needsSync` has decided that the SDK registers
   * by itself now, and before the first long wait (the callback, the push
   * service, the API). Makes sure something outlives the worker.
   *
   * When this attempt is on schedule (the first one, or the time the last
   * failure or the last unfinished attempt set has come), it is written to
   * `pt_registrationAttempt` as one more attempt in a row, and the
   * `pt-retry` alarm is set as if it had failed already. If the worker
   * stops, the alarm makes the next attempt, and the attempts that never
   * end are spaced like the ones that fail: 1 minute, 5 minutes, 30
   * minutes, 6 hours. Resolves to the entry's `at` then, for `endAttempt`.
   *
   * An attempt made before that time (a grant that `permissions.onAdded`
   * reports) leaves the schedule alone, like a failure made before it (see
   * `recordFailure`): the alarm for that time is only set again, in case it
   * is gone.
   *
   * A `sync` that finds the attempt of another `sync` of this worker under
   * way (it joins that run, or starts one because the SDK was constructed
   * again) shares its entry: the entry stays until the last of them ends.
   *
   * Best effort, never rejects. Without the entry no alarm is set: an alarm
   * that finds no entry would count every attempt as the first, and wake
   * the worker every minute for as long as storage is full.
   */
  private async beginAttempt(): Promise<number | undefined> {
    try {
      const previous = await this.lastAttemptOrFailure();
      const underWay = RegisterSubscription.attemptUnderWay;
      if (previous?.underWayHere && underWay) {
        underWay.holders++;
        return underWay.at;
      }
      const now = Date.now();
      if (previous && retryWaitMs(previous.retryAt, now) > 0) {
        await chrome.alarms?.create(RETRY_ALARM, { when: previous.retryAt });
        return undefined;
      }
      const failures = (previous?.failures ?? 0) + 1;
      const attempt: StoredRegistrationAttempt = {
        at: now,
        failures,
        retryAt: now + retryDelayMs(failures),
      };
      await PushNotificationStorage.setRegistrationAttempt(attempt);
      RegisterSubscription.attemptUnderWay = { at: attempt.at, holders: 1 };
      await chrome.alarms?.create(RETRY_ALARM, { when: attempt.retryAt });
      return attempt.at;
    } catch (storageError) {
      console.warn(
        '[PushTo] could not store that a registration is under way; if the service worker stops before it ends, it is made again at the next start',
        storageError,
      );
      return undefined;
    }
  }

  /**
   * The `pt-retry` alarm fired, and Chrome has removed it: an alarm without
   * a period fires once. If the attempt this worker wrote down is still
   * under way (a `pushManager.subscribe()` that does not answer holds the
   * queue, in a worker something else keeps alive), the `sync` of this
   * alarm waits in the queue behind it, where `beginAttempt` cannot set the
   * next alarm before that attempt ends. Should the worker stop first,
   * nothing would be left to wake the next one. So the alarm is set again
   * here, outside the queue, for the next step of the schedule.
   *
   * The entry is left as it is: the attempt that ends replaces or removes
   * this alarm (`clearFailure`, `recordFailure`, `endAttempt`), and the
   * next worker counts an entry it finds unfinished as one more in a row
   * (`beginAttempt`). Never rejects.
   */
  private async keepAlarmForAttemptUnderWay(): Promise<void> {
    try {
      const underWay = RegisterSubscription.attemptUnderWay;
      if (!underWay) {
        return;
      }
      const attempt = await PushNotificationStorage.getRegistrationAttempt();
      // Not one that has ended meanwhile: its record, or none, stands then.
      if (
        attempt?.at !== underWay.at ||
        RegisterSubscription.attemptUnderWay !== underWay
      ) {
        return;
      }
      await chrome.alarms?.create(RETRY_ALARM, {
        when: Date.now() + retryDelayMs(attempt.failures + 1),
      });
    } catch (error) {
      console.warn(
        '[PushTo] could not set the alarm for the next registration attempt again',
        error,
      );
    }
  }

  /**
   * Runs in the queue when the attempt `beginAttempt` wrote down has ended.
   * A success or a recorded failure has removed the entry already (see
   * `clearFailure`, `recordFailure`). It is still there when the attempt
   * ended with nothing to retry: the answer was dropped for a later
   * identity call, or the user opted out or the permission went while the
   * callback ran. The entry and its alarm are removed then. Never rejects.
   */
  private async endAttempt(at: number): Promise<void> {
    const underWay = RegisterSubscription.attemptUnderWay;
    if (underWay?.at === at) {
      // Another `sync` of this worker is still waiting for it.
      if (--underWay.holders > 0) {
        return;
      }
      RegisterSubscription.attemptUnderWay = undefined;
    }
    try {
      const attempt = await PushNotificationStorage.getRegistrationAttempt();
      // Not the one of a later attempt.
      if (attempt?.at !== at) {
        return;
      }
      await PushNotificationStorage.clearRegistrationAttempt();
      const failure = await PushNotificationStorage.getRegistrationError();
      const wait = retryWaitMs(failure?.retryAt, Date.now());
      if (failure?.retryAt !== undefined && wait > 0) {
        // The time an earlier failure set still stands.
        await chrome.alarms?.create(RETRY_ALARM, { when: failure.retryAt });
      } else {
        await chrome.alarms?.clear(RETRY_ALARM);
      }
    } catch (storageError) {
      console.warn(
        '[PushTo] could not remove the record of the registration that was under way',
        storageError,
      );
    }
  }

  /**
   * What the schedule of the automatic attempts goes by: the attempt under
   * way (or one a worker did not live to finish), else the last failure.
   * The attempt is the later of the two whenever both are there.
   */
  private async lastAttemptOrFailure(): Promise<
    | {
        failures: number;
        retryAt?: number;
        /** An attempt, not a failure. */
        unfinished: boolean;
        /** An attempt this worker began and has not ended. */
        underWayHere: boolean;
      }
    | undefined
  > {
    const attempt = await PushNotificationStorage.getRegistrationAttempt();
    if (attempt) {
      return {
        ...attempt,
        unfinished: true,
        underWayHere: RegisterSubscription.attemptUnderWay?.at === attempt.at,
      };
    }
    const failure = await PushNotificationStorage.getRegistrationError();
    return failure && { ...failure, unfinished: false, underWayHere: false };
  }

  /** Whether `sync` has a registration to make; runs in the queue. */
  private async needsSync(trigger: SyncTrigger): Promise<boolean> {
    // The message is only a page's word for the grant, and a page can send
    // it as often as it likes: it does not get past the backoff.
    if (trigger === 'startup' || trigger === 'message') {
      // The time an attempt set that a worker did not live to finish is
      // waited for like the time a failure set.
      // An attempt under way in this worker is not waited for: this call
      // joins it.
      const previous = await this.lastAttemptOrFailure();
      if (
        previous &&
        !previous.underWayHere &&
        retryWaitMs(previous.retryAt, Date.now()) > 0
      ) {
        // The alarm is what makes that attempt. Chrome drops alarms when
        // the extension is updated, so it is set again for the same time.
        await chrome.alarms
          ?.create(RETRY_ALARM, { when: previous.retryAt })
          .catch(() => undefined);
        return false;
      }
    }
    if (
      (await PushNotificationStorage.isOptedOutInQueue()) ||
      !(await hasNotificationsPermission())
    ) {
      return false;
    }
    return (await this.coveredResult()) === undefined;
  }

  /**
   * The answer of a registration that does not have to be made: one under
   * 24 hours old covers the remembered identity, it was made with the API
   * key and host this instance has, and no change of identity is waiting
   * for its answer. `undefined` otherwise, also when no identity was ever
   * remembered. This is the only use the SDK makes of a callback answer it
   * remembered: deciding that the callback need not be asked.
   *
   * An entry that does not say which configuration it was made with
   * (written before 1.2.0) is not enough: the application's `identify` on
   * every start used to compare the key and the host through the
   * fingerprint, and nothing does so here. The one registration call that
   * follows adds what is missing, with a request only if something changed.
   */
  private async coveredResult(): Promise<RegistrationResult | undefined> {
    const [identity, registration, anonymousId, granted] = await Promise.all([
      PushNotificationStorage.getIdentity(),
      PushNotificationStorage.getRegistration(),
      PushNotificationStorage.getAnonymousId(),
      hasNotificationsPermission(),
    ]);
    if (
      !identity ||
      identity.pending ||
      !registration ||
      !isFresh(registration.registeredAt, Date.now())
    ) {
      return undefined;
    }
    const wanted = identity.id ?? `anon:${anonymousId}`;
    // Without the permission pushManager only fails.
    const subscription = granted ? await currentSubscription() : null;
    if (
      !(await covers(registration, wanted, subscription)) ||
      (await this.madeWithThisConfiguration(registration)) !== true
    ) {
      return undefined;
    }
    const result: RegistrationResult = {
      status: 'unchanged',
      externalId: wanted,
    };
    if (registration.userId !== undefined) {
      result.userId = registration.userId;
    }
    if (registration.endpointId !== undefined) {
      result.endpointId = registration.endpointId;
    }
    return result;
  }

  /**
   * Waits for an answer of the `identity` callback (outside the queue) and
   * applies it (inside it), if it is still wanted: an identity call made
   * since the callback was asked raised the generation, and the answer,
   * or the failure, is then dropped (`DROPPED`). The generation is compared
   * inside the queue, where the identity calls made before this step have
   * already run.
   *
   * Rejects with `identity_unavailable` when the callback failed, after
   * `callbackFailed` has run, and with the registration's own error.
   *
   * `applying` is called when the step inside the queue begins, whichever
   * way the callback settled.
   */
  private async applyAnswer(
    currentUrl: string,
    asked: AskedIdentity,
    identityChanging: boolean,
    applying?: () => void,
  ): Promise<RegistrationResult | typeof DROPPED> {
    let user: User | undefined;
    try {
      user = await asked.answer;
    } catch (error) {
      const current = await RegisterSubscription.enqueue(async () => {
        applying?.();
        if (IdentitySource.generation !== asked.generation) {
          return false;
        }
        await this.callbackFailed(error, identityChanging);
        return true;
      });
      if (!current) {
        return DROPPED;
      }
      throw error;
    }
    return RegisterSubscription.enqueue(async () => {
      applying?.();
      if (IdentitySource.generation !== asked.generation) {
        return DROPPED;
      }
      return this.apply(currentUrl, user, true);
    });
  }

  /**
   * The callback gave no answer. The failure is recorded and the next
   * attempt scheduled (not with `enabled: false`, which records and retries
   * nothing). While a change of identity is waiting for its answer, who is
   * at this browser is not known: the SDK's notifications are taken off the
   * screen, and the mark that holds new ones back stays.
   */
  private async callbackFailed(error: unknown, identityChanging: boolean) {
    if (this.enabled) {
      await this.recordFailure(error);
    }
    let unknownUser = identityChanging;
    if (!unknownUser) {
      try {
        unknownUser =
          (await PushNotificationStorage.getIdentity())?.pending === true;
      } catch {
        // Not readable: as if it were.
        unknownUser = true;
      }
    }
    if (unknownUser) {
      await clearDisplayedNotifications();
    }
  }

  /**
   * How a call settles whose callback answer was dropped: like the identity
   * call that was made after it, with its result or its error. When there
   * is none (the SDK was constructed again, and that is what dropped the
   * answer), it rejects with `details.reason: 'superseded'`.
   *
   * For `identityChanged()` that rejection leaves the change unanswered,
   * with the mark in place: as for a callback that failed, who is at this
   * browser is not known, so the SDK's notifications are taken off the
   * screen first.
   */
  private static async settleLikeLatest(
    generation: number,
    identityChanging = false,
  ): Promise<RegistrationResult> {
    const latest = RegisterSubscription.latestIdentityCall;
    if (latest && latest.generation > generation) {
      return latest.result;
    }
    if (identityChanging) {
      await clearDisplayedNotifications();
    }
    throw identityUnavailable(
      'superseded',
      'PushNotifications was constructed again before the `identity` callback answered; the answer was dropped.',
    );
  }

  /**
   * The automatic registration, made when the `notifications` permission is
   * granted: with the identity last asked for. Resolves to `undefined`
   * without doing anything when no registration was ever asked for, after
   * `unsubscribe()`, or when the identity was given with more than an id
   * (`hash`, `email`, …) and those are gone because the browser restarted:
   * the application's own call at startup supplies them again.
   */
  public registerRemembered(
    currentUrl: string,
  ): Promise<RegistrationResult | undefined> {
    return RegisterSubscription.enqueue(async () => {
      if (await PushNotificationStorage.isOptedOutInQueue()) {
        return undefined;
      }
      const identity = await PushNotificationStorage.getIdentity();
      if (!identity || identity.detailsLost) {
        return undefined;
      }
      return this.register(currentUrl, identity.user);
    });
  }

  /**
   * Forgets the cached registration, so that the next one is sent in full.
   * For when the `notifications` permission is removed: the subscription is
   * gone or useless then, and `pushManager` must not be touched.
   */
  public static forgetRegistration(): Promise<void> {
    return RegisterSubscription.enqueue(() =>
      PushNotificationStorage.clearRegistration(),
    );
  }

  /**
   * Stops push for this browser, in this order:
   *
   * 1. The opted-out flag is stored. From here on nothing registers until
   *    {@link subscribe}, and a push that still arrives is not displayed.
   *    The flag is written at once, when the call is made, and again here,
   *    in its turn in the queue; between the two the gate is also held
   *    closed in memory. So a push is held back from the call itself, also
   *    while a request made before it holds the queue, and a worker that
   *    stops before this turn comes starts opted out (steps 2 to 5 have not
   *    happened then; the next `unsubscribe()` or `subscribe()` settles it).
   *    A `subscribe()` made before this call and still queued does not
   *    remove the flag.
   * 2. The SDK's notifications on screen are taken away.
   * 3. The browser's subscription is removed. This is what stops delivery,
   *    so it does not wait for the network.
   * 4. push-api is told to disable the subscription, with the address and
   *    keys read before step 3 (they are what proves the address is this
   *    browser's). Best effort: a failure is logged, and push-api disables
   *    the endpoint by itself when the push service next reports it gone.
   *    Skipped with `enabled: false`, which makes no request: step 3 still
   *    removes a subscription an earlier enabled run made.
   * 5. The registration and VAPID caches are deleted. The remembered
   *    identity stays: it is what `subscribe()` registers.
   *
   * Rejects when the flag of step 1 cannot be stored, before steps 2 to 5
   * are begun, and when the browser itself could not remove the
   * subscription. When the subscription cannot be read at all (the
   * `notifications` permission is missing) steps 3 and 4 cannot happen; the
   * flag of step 1 is then what keeps anything from being displayed.
   */
  public unsubscribe(): Promise<void> {
    // Before anything is awaited: the gate closes with the call. A flag
    // that cannot be written now is written in the queue below, and that
    // write is the one whose failure the caller hears of.
    PushNotificationStorage.optOutStarted().catch(() => undefined);
    return RegisterSubscription.enqueue(async () => {
      await PushNotificationStorage.optOutQueued();
      await clearDisplayedNotifications();
      try {
        const subscription = await currentSubscription();
        if (!subscription) {
          return;
        }
        const json = toSubscriptionJson(subscription);
        // A browser that refuses (`false`) or fails (throws) must not cost
        // the call to push-api, which stops the sending all the same.
        let removed = false;
        let failure: unknown;
        try {
          removed = (await subscription.unsubscribe()) !== false;
        } catch (error) {
          failure = error;
        }
        if (json && this.enabled) {
          try {
            await this.api.deleteSubscription({ subscription: json });
          } catch (error) {
            console.warn(
              '[PushTo] could not remove the subscription from the API; the API disables it by itself on its next send',
              error,
            );
          }
        }
        if (failure !== undefined) {
          throw failure;
        }
        if (!removed) {
          throw new Error(
            'PushNotifications: the browser did not remove the push subscription',
          );
        }
      } finally {
        await PushNotificationStorage.clearRegistrationAndVapidKey();
        // Nothing is being attempted any more, so nothing is failing.
        await this.clearFailure();
      }
    });
  }

  /**
   * Asks push-api to send its fixed test notification to this browser's
   * subscription. It arrives as a normal push.
   */
  public sendTestNotification(): Promise<{ notificationId: number }> {
    return RegisterSubscription.enqueue(async () => {
      // Only the API can send it, and an invented id would be a lie.
      if (!this.enabled) {
        throw disabledError('sendTestNotification()');
      }
      const subscription = await currentSubscription();
      const json = subscription ? toSubscriptionJson(subscription) : undefined;
      if (!json) {
        // The SDK's own: there is nothing to ask push-api about.
        const reason = (await hasNotificationsPermission())
          ? `This browser has no push subscription. ${REGISTER_FIRST}`
          : 'The extension does not hold the `notifications` permission, so this browser has no push subscription. Ask for the permission first (requestNotificationPermission() in a page).';
        throw new PushToApiError({
          status: 0,
          code: 'subscription_not_found',
          message: reason,
        });
      }
      try {
        return await this.api.sendTestNotification({ subscription: json });
      } catch (error) {
        if (!(error instanceof PushToApiError)) {
          throw error;
        }
        const notFound = error.code === 'subscription_not_found';
        if (notFound || error.code === 'subscription_gone') {
          // push-api does not hold this subscription as active, whatever the
          // cache says: the next registration must be sent, not skipped.
          await PushNotificationStorage.clearRegistration().catch(
            () => undefined,
          );
        }
        if (notFound) {
          throw new PushToApiError({
            status: error.status,
            code: error.code,
            message: `${error.message}. ${REGISTER_FIRST}`,
            details: error.details,
          });
        }
        throw error;
      }
    });
  }

  /** What this browser knows about its registration. No request is made. */
  public async getState(): Promise<PushState> {
    const [granted, registration, identity, optedOut, anonymousId, failure] =
      await Promise.all([
        hasNotificationsPermission(),
        PushNotificationStorage.getRegistration(),
        PushNotificationStorage.getIdentity(),
        PushNotificationStorage.isOptedOut(),
        PushNotificationStorage.getAnonymousId(),
        PushNotificationStorage.getRegistrationError(),
      ]);
    // Without the permission pushManager only fails.
    const subscription = granted ? await currentSubscription() : null;

    const state: PushState = {
      // Set below, once the delivery gate has been read.
      status: 'pending',
      permission: granted ? 'granted' : 'missing',
      subscribed: subscription !== null,
      registered: false,
      optedOut,
      enabled: this.enabled,
      anonymousId,
      apiBaseUrl: this.api.baseUrl,
      sdkVersion: SDK_VERSION,
    };

    // An entry without the hash (written by 1.0.0) is not `registered`.
    const current = subscription ? toSubscriptionJson(subscription) : undefined;
    if (
      current &&
      registration?.externalId !== undefined &&
      isFresh(registration.registeredAt, Date.now()) &&
      registration.subscriptionHash === (await hashSubscription(current))
    ) {
      state.registered = true;
      state.externalId = registration.externalId;
      state.registeredAt = new Date(registration.registeredAt).toISOString();
      if (registration.userId !== undefined) {
        state.userId = registration.userId;
      }
      if (registration.endpointId !== undefined) {
        state.endpointId = registration.endpointId;
      }
    } else if (identity) {
      state.externalId = identity.id ?? `anon:${anonymousId}`;
    }
    // The very check the push handler makes.
    const blocked = await PushNotificationStorage.deliveryBlock();
    if (blocked) {
      state.deliveryBlocked = blocked;
    }
    state.status = notificationStatus({
      optedOut,
      permissionGranted: granted,
      deliveryBlocked: blocked,
      covered:
        (await covers(
          registration,
          identity ? (identity.id ?? `anon:${anonymousId}`) : undefined,
          subscription,
        )) &&
        // A registration made with another key or host is another
        // tenant's. One that does not say (written before 1.2.0) counts:
        // an upgrade alone must not turn the switch.
        registration !== undefined &&
        (await this.madeWithThisConfiguration(registration)) !== false,
    });
    if (failure) {
      state.registrationError = {
        code: failure.code,
        status: failure.status,
        at: new Date(failure.at).toISOString(),
      };
      // Only this SDK's own promise: one without the option, or with
      // `enabled: false`, makes no automatic attempt.
      if (this.identity && this.enabled) {
        // An attempt made since that failure set the time anew.
        const retryAt =
          (await PushNotificationStorage.getRegistrationAttempt())?.retryAt ??
          failure.retryAt;
        if (retryAt !== undefined) {
          state.registrationError.retryAt = new Date(retryAt).toISOString();
        }
      }
    }
    return state;
  }

  /**
   * Stores the identity asked for, by an explicit call or by an answer of
   * the `identity` callback (`fromCallback`), and takes the notifications
   * on screen away when the identified user changes. Best effort: a storage
   * failure is logged and the call goes on. Nothing is written when nothing
   * changed, which is every service-worker start but the first.
   *
   * Of an answer of the callback only the id is stored, and whether there
   * was more: see `PushNotificationStorage.replaceIdentity`.
   *
   * An answer that cannot be stored is not allowed to be lost with the
   * worker: what is stored then still names whoever was there before, and
   * a cached registration for that user would open the gate and keep the
   * next worker from asking. So the cached registration is removed (the
   * next worker then holds pushes back and asks the callback again) and the
   * screen is cleared, since which user was stored cannot be told here.
   * That costs the user who is still signed in their notifications on
   * screen and a full registration, so the answer is first stored a second
   * time: one read or write of storage that failed is not a storage that
   * cannot be written. An explicit call is left as it was in 1.1.0: the
   * application repeats it.
   */
  private async remember(user: User | undefined, fromCallback: boolean) {
    let previousId: string | undefined;
    let unknownUser = false;
    const store = () =>
      PushNotificationStorage.replaceIdentity(user, !fromCallback);
    try {
      previousId = (await (fromCallback ? store().catch(store) : store()))?.id;
    } catch (error) {
      console.warn('[PushTo] could not store the identity asked for', error);
      if (fromCallback) {
        unknownUser = true;
        await PushNotificationStorage.clearRegistration().catch(
          () => undefined,
        );
      }
    }
    // Another person may be at this browser now: what was shown to the user
    // who was signed in is taken off the screen. Whether the registration
    // that follows succeeds does not matter for that.
    if (
      unknownUser ||
      (previousId !== undefined && previousId !== identifiedId(user))
    ) {
      await clearDisplayedNotifications();
    }
  }

  /**
   * Every registration goes through here, whichever call asked for it, so
   * that `getState().registrationError` tells of the last attempt: a failure
   * is recorded before it is thrown on, and a registration that succeeded
   * (`registered`, or `unchanged`: the API holds what was asked for) removes
   * the record. The answers that attempt nothing (`disabled`,
   * `permission_required`) leave it as it is.
   */
  private async register(
    currentUrl: string,
    user?: User,
  ): Promise<RegistrationResult> {
    // `enabled: false`: every registration ends here, before `pushManager`
    // is touched or anything is sent. The caller has remembered the
    // identity, which is all that happens.
    if (!this.enabled) {
      return {
        status: 'disabled',
        externalId: toUserBody(
          user,
          await PushNotificationStorage.getAnonymousId(),
        ).external_id,
      };
    }

    let result: RegistrationResult;
    try {
      result = await this.attemptRegistration(currentUrl, user);
    } catch (error) {
      await this.recordFailure(error);
      throw error;
    }
    if (result.status === 'registered' || result.status === 'unchanged') {
      await this.clearFailure();
    }
    return result;
  }

  /**
   * Stores what `getState().registrationError` reports. Best effort and
   * never rejects: the caller is about to throw the failure itself.
   *
   * With the `identity` option the SDK tries again by itself, so the record
   * also holds when (`retryAt`), and the `pt-retry` alarm wakes the worker
   * then. The wait grows with every failure in a row of an attempt that was
   * made on that schedule: the first one, and each one made when the time
   * set for it had come. An attempt made before that time (a grant,
   * `subscribe()`, `identityChanged()`, an explicit `identify`) is recorded
   * too, but leaves the count and the time as they are: however often it is
   * made, it cannot push the next automatic attempt out to 6 hours. The
   * count starts over only after a success. Without `chrome.alarms` the
   * attempt is made by the first worker start after that time.
   *
   * An automatic attempt was counted when it began (`beginAttempt`, which
   * wrote `pt_registrationAttempt`). A failure that finds that entry takes
   * its count as it is, sets the time anew from now, and removes the entry:
   * one attempt, one count, whether it failed or the worker stopped.
   *
   * A record that cannot be written to `chrome.storage.local` is kept in
   * `chrome.storage.session`, or failing that in memory (see
   * `PushNotificationStorage.setRegistrationError`), and logged. The alarm
   * is set only for a record the next worker will find: an alarm without
   * its record would count every failure as the first, and wake the worker
   * every minute.
   */
  private async recordFailure(error: unknown): Promise<void> {
    try {
      const retries = this.identity !== undefined && this.enabled;
      const failure = await PushNotificationStorage.getRegistrationError();
      // An attempt that was written down was counted then (`beginAttempt`).
      const attempt = retries
        ? await PushNotificationStorage.getRegistrationAttempt()
        : undefined;
      const now = Date.now();
      const early =
        retries &&
        attempt === undefined &&
        failure !== undefined &&
        retryWaitMs(failure.retryAt, now) > 0;
      const previous = attempt ?? failure;
      const record: StoredRegistrationError = {
        ...failureCode(error),
        at: now,
        failures:
          previous === undefined
            ? 1
            : attempt || early
              ? previous.failures
              : previous.failures + 1,
      };
      if (retries) {
        record.retryAt =
          early && failure.retryAt !== undefined
            ? failure.retryAt
            : now + retryDelayMs(record.failures);
      }
      const kept = await PushNotificationStorage.setRegistrationError(record);
      if (kept.failure !== undefined) {
        console.warn(
          '[PushTo] could not store the failed registration attempt',
          kept.failure,
        );
      }
      if (attempt) {
        // The failure is its record from here on.
        await PushNotificationStorage.clearRegistrationAttempt();
      }
      if (record.retryAt !== undefined && kept.outlivesWorker) {
        await chrome.alarms?.create(RETRY_ALARM, { when: record.retryAt });
      }
    } catch (storageError) {
      console.warn(
        '[PushTo] could not store the failed registration attempt',
        storageError,
      );
    }
  }

  /**
   * Removes the record of the last failed attempt and the one of the
   * attempt under way, whichever is there, and the alarm set for the next
   * attempt: nothing is written on a call that follows a success. Never
   * rejects.
   */
  private async clearFailure(): Promise<void> {
    try {
      const [failure, attempt] = await Promise.all([
        PushNotificationStorage.getRegistrationError(),
        PushNotificationStorage.getRegistrationAttempt(),
      ]);
      if (failure) {
        await PushNotificationStorage.clearRegistrationError();
      }
      if (attempt) {
        await PushNotificationStorage.clearRegistrationAttempt();
      }
      if (failure?.retryAt !== undefined || attempt) {
        await chrome.alarms?.clear(RETRY_ALARM);
      }
    } catch (storageError) {
      console.warn(
        '[PushTo] could not remove the record of the failed registration attempt',
        storageError,
      );
    }
  }

  private async attemptRegistration(
    currentUrl: string,
    user?: User,
  ): Promise<RegistrationResult> {
    // Check if Service Worker is available
    if (typeof self === 'undefined' || !self.registration) {
      throw new Error(
        'Service Worker registration is not available. Ensure this code is running in a Service Worker context and the Service Worker is properly registered.',
      );
    }
    const registration = self.registration;
    const anonymousId = await PushNotificationStorage.getAnonymousId();

    // pushManager fails at once without the permission, and there is no
    // prompt to wait for: the page has to ask for it.
    if (!(await hasNotificationsPermission())) {
      return {
        status: 'permission_required',
        externalId: toUserBody(user, anonymousId).external_id,
      };
    }

    const now = Date.now();
    const stored = await PushNotificationStorage.getRegistration();
    // An entry written by 1.0.0 has no external id (and no push-api ids to
    // answer with): it is not trusted, so one full registration replaces it.
    const previous =
      stored?.externalId !== undefined && isFresh(stored.registeredAt, now)
        ? stored
        : undefined;

    const existing = await registration.pushManager.getSubscription();

    // The stored VAPID key is good enough to confirm a subscription that is
    // already there and already registered. Anything else reads the key.
    let vapid = await this.resolveVapidKey(
      now,
      existing !== null && previous !== undefined,
    );
    let subscription = await this.subscribePush(
      registration,
      existing,
      vapid.key,
    );
    let request = await this.buildRequest(
      subscription,
      currentUrl,
      anonymousId,
      user,
    );

    const configHash = await this.configHash();
    if (previous?.fingerprint === request.fingerprint) {
      // The fingerprint says the key, the host and the subscription are the
      // ones registered. An entry that does not carry the configuration
      // hash yet (written before 1.2.0), or carries another one for the
      // same subscription, gets it here, with no request. If it cannot be
      // stored the answer is the same, and the next call tries again.
      if (previous.configHash !== configHash) {
        await PushNotificationStorage.setRegistration({
          ...previous,
          configHash,
        }).catch(() => undefined);
      }
      const unchanged: RegistrationResult = {
        status: 'unchanged',
        externalId: request.body.external_id,
      };
      if (previous.userId !== undefined) {
        unchanged.userId = previous.userId;
      }
      if (previous.endpointId !== undefined) {
        unchanged.endpointId = previous.endpointId;
      }
      return unchanged;
    }

    // A full registration never goes out on a stored key.
    if (vapid.fromCache) {
      const cachedKey = vapid.key;
      vapid = await this.resolveVapidKey(now, false);
      if (vapid.key !== cachedKey) {
        subscription = await this.subscribePush(
          registration,
          subscription,
          vapid.key,
        );
        request = await this.buildRequest(
          subscription,
          currentUrl,
          anonymousId,
          user,
        );
      }
    }

    let ids: { userId?: number; endpointId?: number };
    try {
      ids = await this.api.registerSubscription(request.body);
    } catch (error) {
      if (!isEndpointConflict(error)) {
        throw error;
      }
      // push-api holds this address with other keys, for this user or for
      // another one, which this browser's own registrations cannot cause.
      // The address is unusable here, so it is replaced, once: a second
      // refusal (of any kind) is the caller's.
      const refusedEndpoint = subscription.endpoint;
      await subscription.unsubscribe();
      subscription = await this.subscribePush(registration, null, vapid.key);
      if (subscription.endpoint === refusedEndpoint) {
        throw error;
      }
      request = await this.buildRequest(
        subscription,
        currentUrl,
        anonymousId,
        user,
      );
      ids = await this.api.registerSubscription(request.body);
    }

    const externalId = request.body.external_id;
    // The API has now moved this browser away from another identified user.
    // Their notifications were cleared when the change was asked for, and
    // none was displayed since; this catches what is on screen all the same
    // (the identity could not be stored then, so nothing was cleared or held
    // back), and a change that was asked for by an earlier call that failed.
    if (
      stored?.externalId !== undefined &&
      stored.externalId !== externalId &&
      stored.externalId !== `anon:${anonymousId}`
    ) {
      await clearDisplayedNotifications();
    }
    await PushNotificationStorage.setRegistration({
      fingerprint: request.fingerprint,
      registeredAt: now,
      ...ids,
      externalId,
      subscriptionHash: await hashSubscription(request.body.subscription),
      configHash,
    });
    return { status: 'registered', ...ids, externalId };
  }

  private async resolveVapidKey(
    now: number,
    allowCached: boolean,
  ): Promise<{ key: string; fromCache: boolean }> {
    const configured = this.vapidPublicKey?.trim();
    if (configured) {
      return { key: configured, fromCache: false };
    }

    if (allowCached) {
      const cached = await PushNotificationStorage.getVapidKey();
      if (
        cached &&
        cached.baseUrl === this.api.baseUrl &&
        isFresh(cached.fetchedAt, now)
      ) {
        return { key: cached.publicKey, fromCache: true };
      }
    }

    const key = await this.api.getVapidPublicKey();
    await PushNotificationStorage.setVapidKey({
      publicKey: key,
      baseUrl: this.api.baseUrl,
      fetchedAt: now,
    });
    return { key, fromCache: false };
  }

  private async buildRequest(
    pushSubscription: PushSubscription,
    currentUrl: string,
    anonymousId: string,
    user?: User,
  ) {
    const subscription = toSubscriptionJson(pushSubscription);
    if (!subscription) {
      throw new Error('The push subscription has no endpoint or keys');
    }

    const userFields = toUserBody(user, anonymousId);
    if (
      text(user?.hash) &&
      !userFields.user_hash &&
      !RegisterSubscription.warnedHashWithoutId
    ) {
      RegisterSubscription.warnedHashWithoutId = true;
      // The value itself is never logged.
      console.warn(
        'PushNotifications: `hash` was passed without an `id` and is not sent. An anonymous subscriber needs no hash; pass the `id` the hash was computed for.',
      );
    }

    const metadata: Record<string, string> = {
      channel: 'extension',
      extension_id: chrome.runtime.id,
      context_url: currentUrl,
      sdk_version: SDK_VERSION,
      anonymous_id: anonymousId,
    };
    const optionalMetadata = {
      browser_language:
        typeof navigator === 'undefined' ? undefined : text(navigator.language),
      image_url: text(user?.imageUrl),
      language: text(user?.language),
    };
    for (const [key, value] of Object.entries(optionalMetadata)) {
      if (value) {
        metadata[key] = value;
      }
    }

    const body: RegisterSubscriptionBody = {
      ...userFields,
      subscription,
      metadata,
    };

    // The key is part of it because another key can be another tenant, and
    // `user_hash` because a new proof has to be presented. Only the hash of
    // all of it is stored.
    const fingerprint = await sha256Hex(
      JSON.stringify([this.api.baseUrl, this.apiKey, body]),
    );
    return { body, fingerprint };
  }

  /**
   * Returns the browser's subscription for the server's VAPID key, reusing
   * `existing`. A subscription made for another key cannot receive this
   * server's pushes, so it is replaced.
   */
  private async subscribePush(
    registration: ServiceWorkerRegistration,
    existing: PushSubscription | null,
    vapidPublicKey: string,
  ): Promise<PushSubscription> {
    const serverKey = urlBase64ToUint8Array(vapidPublicKey);
    const subscribe = () =>
      registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: serverKey,
      });

    if (!existing) {
      return subscribe();
    }

    const existingKey = existing.options?.applicationServerKey;
    if (existingKey) {
      if (sameBytes(new Uint8Array(existingKey), serverKey)) {
        return existing;
      }
      await existing.unsubscribe();
      return subscribe();
    }

    // The browser does not say which key the subscription was made for.
    // subscribe() returns it if the key matches and rejects with
    // InvalidStateError if it does not. Any other failure (permission, push
    // service unreachable) says nothing about the key, and must not cost a
    // working subscription.
    try {
      return await subscribe();
    } catch (error) {
      if ((error as { name?: unknown } | null)?.name !== 'InvalidStateError') {
        throw error;
      }
      await existing.unsubscribe();
      return subscribe();
    }
  }
}
