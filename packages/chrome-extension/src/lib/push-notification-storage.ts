import { User } from './types';

/** What the last successful registration sent; see `RegisterSubscription`. */
export interface StoredRegistration {
  /** SHA-256 of everything the registration call depends on. */
  fingerprint: string;
  /** `Date.now()` of that registration. */
  registeredAt: number;
  /**
   * What push-api answered, the external id sent, and the SHA-256 of the
   * subscription's address and both of its keys. An entry written by 1.0.0
   * has none of them.
   */
  userId?: number;
  endpointId?: number;
  externalId?: string;
  subscriptionHash?: string;
  /**
   * SHA-256 of the configuration the registration was made with: the API
   * root, the API key and the configured VAPID public key. Only the hash:
   * the key itself is never stored. An entry written before 1.2.0 has none,
   * and so does not say which configuration it was made with.
   */
  configHash?: string;
}

/**
 * The identity last asked for with `identify` / `reset` /
 * `registerPushSubscription`. It is kept in two places:
 *
 * - `chrome.storage.local` holds the external id only (none for the
 *   anonymous subscriber) and whether more than the id was given. That is
 *   what the user-change check and the delivery gate need, and it has to
 *   survive a browser restart.
 * - `chrome.storage.session` holds the fields themselves (`hash`, `email`,
 *   `name`, `imageUrl`, `language`). `storage.local` is readable by the
 *   extension's content scripts and is written to disk unencrypted, and the
 *   hash is a proof that does not expire; `storage.session` is for trusted
 *   contexts only by default, survives a worker restart and is gone when the
 *   browser closes. Where it does not exist the fields are kept in memory.
 *
 * The fields of an answer of the `identity` callback are kept nowhere: the
 * SDK asks the callback again for every registration, so it would never
 * read them. Only the id, and whether there was more than the id, are
 * stored for such an answer (see `replaceIdentity`).
 */
export interface RememberedIdentity {
  /** The external id of an identified user; absent for the anonymous one. */
  id?: string;
  /** The user to register for it: everything that is still known. */
  user?: User;
  /**
   * More than the id was given, and it is gone (the browser was restarted
   * since). A registration made now could be refused for the missing hash,
   * or create the user without its email: only an explicit call makes it.
   */
  detailsLost: boolean;
  /**
   * `identityChanged()` was called and no identity has been remembered
   * since: who is signed in is not known. Kept in `chrome.storage.local`
   * next to the id, so that it survives the worker; while it is there no
   * push is displayed (see `deliveryBlock`).
   */
  pending?: true;
}

/**
 * The last registration attempt that failed. It holds no message, no hash
 * and no field of the user: `chrome.storage.local` is readable by the
 * extension's content scripts.
 */
export interface StoredRegistrationError {
  /** `PushToApiError.code`, or the error's `name` for a browser failure. */
  code: string;
  /** HTTP status; `0` when there was no response. */
  status: number;
  /** `Date.now()` of the failure. */
  at: number;
  /** How many attempts have failed in a row, this one included. */
  failures: number;
  /**
   * `Date.now()` of the next automatic attempt. Only written by an SDK that
   * has the `identity` option, which is the one that retries by itself.
   */
  retryAt?: number;
}

/**
 * A registration the SDK is making by itself (only with the `identity`
 * option), from the moment it decides to make one until that attempt ends.
 * Chrome can stop the worker in between, while `pushManager.subscribe()`
 * has not answered for instance, and then nothing has failed and nothing
 * was recorded: this entry, with the `pt-retry` alarm set for `retryAt`, is
 * what makes the next worker try again. It is removed when the attempt
 * ends, whichever way. It holds no field of the user.
 */
export interface StoredRegistrationAttempt {
  /** `Date.now()` when the attempt began. */
  at: number;
  /**
   * Which attempt in a row without a success this one is, the failed ones
   * and the ones the worker did not live to finish alike. A failure of this
   * attempt is recorded with this count, not one more.
   */
  failures: number;
  /** `Date.now()` of the next attempt, if this one never ends. */
  retryAt: number;
}

/** The VAPID public key last read from `GET /v1/vapid-key`. */
export interface StoredVapidKey {
  publicKey: string;
  /** The API it was read from (ends in `/v1`). */
  baseUrl: string;
  fetchedAt: number;
}

const ANONYMOUS_ID_KEY = 'pt_anonymousId';
const REGISTRATION_KEY = 'pt_registration';
const VAPID_KEY = 'pt_vapidKey';
const IDENTITY_KEY = 'pt_identity';
const OPTED_OUT_KEY = 'pt_optedOut';
const REGISTRATION_ERROR_KEY = 'pt_registrationError';
const REGISTRATION_ATTEMPT_KEY = 'pt_registrationAttempt';

/** Why a push that arrives now is not displayed; see `deliveryBlock`. */
export type DeliveryBlock = 'opted_out' | 'identity_change_pending';

function sameUser(a: User | undefined, b: User | undefined) {
  return USER_FIELDS.every((field) => a?.[field] === b?.[field]);
}

/** The members of `User`: everything the SDK reads from one. */
export const USER_FIELDS = [
  'id',
  'hash',
  'email',
  'name',
  'imageUrl',
  'language',
] as const;

/**
 * Only the known members, and only strings (or a numeric id that is a safe
 * integer; see `assertSafeId`).
 */
export function toStoredUser(user: unknown): User | undefined {
  if (!user || typeof user !== 'object') {
    return undefined;
  }
  const stored: Record<string, unknown> = {};
  for (const field of USER_FIELDS) {
    const value = (user as Record<string, unknown>)[field];
    if (
      typeof value === 'string' ||
      (field === 'id' && Number.isSafeInteger(value))
    ) {
      stored[field] = value;
    }
  }
  return Object.keys(stored).length > 0 ? (stored as User) : undefined;
}

/**
 * The external id an identified `User` is registered under: a string `id`
 * with its surrounding whitespace removed, a safe integer as its decimal
 * string. `undefined` for an anonymous subscriber.
 */
export function identifiedId(user: User | undefined): string | undefined {
  const id: unknown = user?.id;
  if (Number.isSafeInteger(id)) {
    return String(id);
  }
  return typeof id === 'string' && id.trim() ? id.trim() : undefined;
}

/**
 * Throws a `TypeError` for a numeric `id` that is not a safe integer. That
 * is a caller error, not an anonymous subscriber: a number above
 * `Number.MAX_SAFE_INTEGER` was rounded before the SDK saw it, so two users
 * would share one external id, and the decimal string of any other
 * (`"1.5"`, `"1e+21"`, `"NaN"`) is not an id the integrator's server signed.
 * Every registration with a `User` from the caller checks this first, so
 * `identifiedId` and `toStoredUser` never meet such a number.
 */
export function assertSafeId(user: User | undefined): void {
  const id: unknown = user?.id;
  if (typeof id === 'number' && !Number.isSafeInteger(id)) {
    throw new TypeError(
      'PushNotifications: a numeric `user.id` must be a safe integer (Number.isSafeInteger). Pass the id as a string: JavaScript has already rounded a larger number, so two users could be registered under the same id.',
    );
  }
}

/** A record as it was read back: only the known members, of the right type. */
function toRegistrationError(
  value: unknown,
): StoredRegistrationError | undefined {
  const record = value as Partial<StoredRegistrationError> | undefined;
  if (
    typeof record?.code !== 'string' ||
    typeof record.status !== 'number' ||
    typeof record.at !== 'number'
  ) {
    return undefined;
  }
  const error: StoredRegistrationError = {
    code: record.code,
    status: record.status,
    at: record.at,
    failures:
      typeof record.failures === 'number' && record.failures > 0
        ? record.failures
        : 1,
  };
  if (typeof record.retryAt === 'number') {
    error.retryAt = record.retryAt;
  }
  return error;
}

/** `chrome.storage.session`, where the runtime has it. */
function sessionArea(): chrome.storage.StorageArea | undefined {
  return (chrome.storage as { session?: chrome.storage.StorageArea }).session;
}

export class PushNotificationStorage {
  /** Stands in for `chrome.storage.session` where that does not exist. */
  private static memoryDetails?: User;

  /**
   * `identityChanged()` calls whose turn in the registration queue has not
   * come yet (see `markIdentityPending`). That turn can be behind a request
   * in flight, and the delivery gate must be closed from the call itself, so
   * the gate reads this too. While it is not zero, the registration calls
   * that run are ones made before such a call: `replaceIdentity` leaves the
   * mark in place for them.
   */
  private static markersNotYetWritten = 0;

  /**
   * `unsubscribe()` calls whose turn in the registration queue has not come
   * yet: the same, for the opt-out. See `optOutStarted`.
   */
  private static optOutsNotYetQueued = 0;

  /**
   * While that count is not zero: the opted-out flag as the calls that are
   * ahead of those `unsubscribe()` calls in the queue must see it. The flag
   * in storage is already `true` then, written when `unsubscribe()` was
   * called, and those calls were made before it: they run in call order, as
   * if it were not there yet. See `isOptedOutInQueue`.
   */
  private static optedOutInQueue?: boolean;

  // The opted-out flag is written outside the registration queue too
  // (`optOutStarted`), so its reads and writes run one at a time here.
  private static optOutWrites: Promise<unknown> = Promise.resolve();

  private static serializeOptOut<T>(task: () => Promise<T>): Promise<T> {
    const result = this.optOutWrites.then(task, task);
    this.optOutWrites = result.catch(() => undefined);
    return result;
  }

  /**
   * Stands in for the mark in `pt_identity` when it could not be written
   * (see `markIdentityPending`): for this worker the gate stays closed all
   * the same, until an identity is remembered again.
   */
  private static memoryPending = false;

  /**
   * Stands in for `pt_registrationError` when the record could not be
   * written and there is no `chrome.storage.session` to keep it in (see
   * `setRegistrationError`): for this worker the time of the next automatic
   * attempt is still known.
   */
  private static memoryRegistrationError?: StoredRegistrationError;

  // `pt_identity` is read, changed and written back. The mark of
  // `identityChanged()` is written outside the registration queue, so these
  // run one at a time here: neither write can undo the other.
  private static identityWrites: Promise<unknown> = Promise.resolve();

  private static serializeIdentity<T>(task: () => Promise<T>): Promise<T> {
    const result = this.identityWrites.then(task, task);
    this.identityWrites = result.catch(() => undefined);
    return result;
  }

  // Memoised per worker: two first calls at the same time would otherwise
  // each generate an id, and one of them would register a user this device
  // never uses again.
  private static anonymousId?: Promise<string>;

  public static getAnonymousId(): Promise<string> {
    if (!this.anonymousId) {
      const pending = this.readOrCreateAnonymousId();
      this.anonymousId = pending;
      // A failed read is not remembered.
      pending.catch(() => {
        if (this.anonymousId === pending) {
          this.anonymousId = undefined;
        }
      });
    }
    return this.anonymousId;
  }

  private static async readOrCreateAnonymousId(): Promise<string> {
    const stored = await chrome.storage.local.get(ANONYMOUS_ID_KEY);
    const existing = stored[ANONYMOUS_ID_KEY];
    if (typeof existing === 'string' && existing) {
      return existing;
    }

    const anonymousId = globalThis.crypto.randomUUID();
    await chrome.storage.local.set({ [ANONYMOUS_ID_KEY]: anonymousId });
    return anonymousId;
  }

  public static async getRegistration(): Promise<
    StoredRegistration | undefined
  > {
    const stored = await chrome.storage.local.get(REGISTRATION_KEY);
    const value = stored[REGISTRATION_KEY] as
      | Partial<StoredRegistration>
      | undefined;
    if (
      typeof value?.fingerprint !== 'string' ||
      typeof value.registeredAt !== 'number'
    ) {
      return undefined;
    }
    const registration: StoredRegistration = {
      fingerprint: value.fingerprint,
      registeredAt: value.registeredAt,
    };
    if (typeof value.userId === 'number') {
      registration.userId = value.userId;
    }
    if (typeof value.endpointId === 'number') {
      registration.endpointId = value.endpointId;
    }
    if (typeof value.externalId === 'string') {
      registration.externalId = value.externalId;
    }
    if (typeof value.subscriptionHash === 'string') {
      registration.subscriptionHash = value.subscriptionHash;
    }
    if (typeof value.configHash === 'string') {
      registration.configHash = value.configHash;
    }
    return registration;
  }

  public static async setRegistration(
    registration: StoredRegistration,
  ): Promise<void> {
    await chrome.storage.local.set({ [REGISTRATION_KEY]: registration });
  }

  public static async getVapidKey(): Promise<StoredVapidKey | undefined> {
    const stored = await chrome.storage.local.get(VAPID_KEY);
    const value = stored[VAPID_KEY] as Partial<StoredVapidKey> | undefined;
    return typeof value?.publicKey === 'string' &&
      typeof value.baseUrl === 'string' &&
      typeof value.fetchedAt === 'number'
      ? {
          publicKey: value.publicKey,
          baseUrl: value.baseUrl,
          fetchedAt: value.fetchedAt,
        }
      : undefined;
  }

  public static async setVapidKey(key: StoredVapidKey): Promise<void> {
    await chrome.storage.local.set({ [VAPID_KEY]: key });
  }

  /** Forgets the registration, so the next call registers in full. */
  public static async clearRegistration(): Promise<void> {
    await chrome.storage.local.remove(REGISTRATION_KEY);
  }

  /** Both caches in one call, so that one cannot go without the other. */
  public static async clearRegistrationAndVapidKey(): Promise<void> {
    await chrome.storage.local.remove([REGISTRATION_KEY, VAPID_KEY]);
  }

  /**
   * The record as it was last kept: in memory or in `chrome.storage.session`
   * when it could not be written to `chrome.storage.local` (such a copy is
   * newer than whatever `storage.local` still holds), else the stored one.
   */
  public static async getRegistrationError(): Promise<
    StoredRegistrationError | undefined
  > {
    if (this.memoryRegistrationError) {
      return { ...this.memoryRegistrationError };
    }
    try {
      const kept = await sessionArea()?.get(REGISTRATION_ERROR_KEY);
      const error = toRegistrationError(kept?.[REGISTRATION_ERROR_KEY]);
      if (error) {
        return error;
      }
    } catch {
      // not readable: the stored one answers
    }
    const stored = await chrome.storage.local.get(REGISTRATION_ERROR_KEY);
    return toRegistrationError(stored[REGISTRATION_ERROR_KEY]);
  }

  /**
   * Never rejects. When the record cannot be written to
   * `chrome.storage.local` (the quota is used up), it is kept where it
   * still can be, so that the time it sets for the next automatic attempt
   * is not lost with the write:
   *
   * - in `chrome.storage.session`, which has a quota of its own and lasts
   *   as long as the browser stays open: the workers that start until then
   *   find it;
   * - where that does not exist or fails too, in memory, for this worker.
   *
   * Resolves to `failure`, what `storage.local` threw, if it did, and to
   * `outlivesWorker`: false only for the copy in memory.
   */
  public static async setRegistrationError(
    error: StoredRegistrationError,
  ): Promise<{ outlivesWorker: boolean; failure?: unknown }> {
    try {
      await chrome.storage.local.set({ [REGISTRATION_ERROR_KEY]: error });
    } catch (failure) {
      try {
        const session = sessionArea();
        if (session) {
          await session.set({ [REGISTRATION_ERROR_KEY]: error });
          this.memoryRegistrationError = undefined;
          return { outlivesWorker: true, failure };
        }
      } catch {
        // kept in memory, below
      }
      this.memoryRegistrationError = { ...error };
      return { outlivesWorker: false, failure };
    }
    // An older copy, of a write that failed, no longer says anything.
    await this.forgetKeptRegistrationError();
    return { outlivesWorker: true };
  }

  public static async clearRegistrationError(): Promise<void> {
    await this.forgetKeptRegistrationError();
    await chrome.storage.local.remove(REGISTRATION_ERROR_KEY);
  }

  /** Removes the copies `setRegistrationError` keeps outside `storage.local`. */
  private static async forgetKeptRegistrationError(): Promise<void> {
    this.memoryRegistrationError = undefined;
    try {
      await sessionArea()?.remove(REGISTRATION_ERROR_KEY);
    } catch {
      // nothing to remove it from
    }
  }

  public static async getRegistrationAttempt(): Promise<
    StoredRegistrationAttempt | undefined
  > {
    const stored = await chrome.storage.local.get(REGISTRATION_ATTEMPT_KEY);
    const value = stored[REGISTRATION_ATTEMPT_KEY] as
      | Partial<StoredRegistrationAttempt>
      | undefined;
    return typeof value?.at === 'number' &&
      typeof value.failures === 'number' &&
      value.failures > 0 &&
      typeof value.retryAt === 'number'
      ? { at: value.at, failures: value.failures, retryAt: value.retryAt }
      : undefined;
  }

  public static async setRegistrationAttempt(
    attempt: StoredRegistrationAttempt,
  ): Promise<void> {
    await chrome.storage.local.set({ [REGISTRATION_ATTEMPT_KEY]: attempt });
  }

  public static async clearRegistrationAttempt(): Promise<void> {
    await chrome.storage.local.remove(REGISTRATION_ATTEMPT_KEY);
  }

  private static async readDetails(): Promise<User | undefined> {
    const session = sessionArea();
    if (!session) {
      return this.memoryDetails;
    }
    try {
      const stored = await session.get(IDENTITY_KEY);
      return toStoredUser(
        (stored[IDENTITY_KEY] as { user?: unknown } | undefined)?.user,
      );
    } catch {
      return this.memoryDetails;
    }
  }

  private static async writeDetails(user: User | undefined): Promise<void> {
    this.memoryDetails = user;
    const session = sessionArea();
    if (!session) {
      return;
    }
    try {
      if (user) {
        await session.set({ [IDENTITY_KEY]: { user } });
      } else {
        await session.remove(IDENTITY_KEY);
      }
    } catch {
      // kept in memory for this worker
    }
  }

  /** `undefined`: no registration was ever asked for. */
  public static async getIdentity(): Promise<RememberedIdentity | undefined> {
    const stored = await chrome.storage.local.get(IDENTITY_KEY);
    const value = stored[IDENTITY_KEY] as
      | { id?: unknown; details?: unknown; pending?: unknown }
      | undefined;
    if (!value || typeof value !== 'object') {
      return undefined;
    }
    const id = typeof value.id === 'string' && value.id ? value.id : undefined;
    const identity: RememberedIdentity = { detailsLost: false };
    if (value.pending === true || this.memoryPending) {
      identity.pending = true;
    }
    if (id !== undefined) {
      identity.id = id;
      identity.user = { id };
    }
    if (value.details === true) {
      const details = await this.readDetails();
      // Details of another identity are not this one's.
      if (details && identifiedId(details) === id) {
        identity.user = details;
      } else {
        identity.detailsLost = true;
      }
    }
    return identity;
  }

  /**
   * Marks the remembered identity as no longer known to be the one at this
   * browser: `identityChanged()` was called. The id and the fields stay as
   * they are (the id is what the user-change check compares the answer
   * with), and `deliveryBlock` holds every push back until an identity is
   * remembered again, which is what removes the mark (`replaceIdentity`).
   *
   * `identityChanged()` does three things, in this order:
   *
   * 1. {@link identityChangeStarted}, synchronously: the gate is closed in
   *    memory.
   * 2. {@link markIdentityPendingAtOnce}: the mark is written without
   *    waiting for the registration queue, so that it is in storage before
   *    a request that holds the queue has finished.
   * 3. This call, in the registration queue: the mark is written again (a
   *    no-op when it is there), and the count of step 1 is lowered. The
   *    registration calls that run before this turn were made before
   *    `identityChanged()`, and `replaceIdentity` leaves the mark for them.
   *
   * Rejects when the mark cannot be written; see `writePendingMark`.
   */
  public static async markIdentityPending(): Promise<void> {
    try {
      await this.writePendingMark();
    } finally {
      this.markersNotYetWritten = Math.max(0, this.markersNotYetWritten - 1);
    }
  }

  /**
   * Step 2 of `markIdentityPending`. Never rejects: the write is made again
   * in the queue, and that one reports a failure.
   */
  public static markIdentityPendingAtOnce(): Promise<void> {
    return this.writePendingMark().catch(() => undefined);
  }

  /**
   * Writes the mark, a second time if the first try fails: one read or
   * write that failed is not a storage that cannot be written. When that
   * fails too, this worker holds the gate closed in memory, and the cached
   * registration is removed, which needs no room in storage: without it
   * `deliveryBlock` holds every push back in the next worker too, and the
   * SDK's registration at startup asks the `identity` callback again. If
   * that removal fails as well, only this worker knows of the change.
   */
  private static writePendingMark(): Promise<void> {
    const write = async () => {
      const stored = await chrome.storage.local.get(IDENTITY_KEY);
      const raw = stored[IDENTITY_KEY] as
        | { id?: unknown; details?: unknown; pending?: unknown }
        | undefined;
      if (raw?.pending === true) {
        return;
      }
      // Only the known members, as `replaceIdentity` writes them.
      const value: { id?: string; details?: true; pending: true } = {
        pending: true,
      };
      if (typeof raw?.id === 'string' && raw.id) {
        value.id = raw.id;
      }
      if (raw?.details === true) {
        value.details = true;
      }
      await chrome.storage.local.set({ [IDENTITY_KEY]: value });
    };
    return this.serializeIdentity(async () => {
      try {
        await write().catch(write);
      } catch (error) {
        // Not stored: held in memory, so that this worker fails closed.
        this.memoryPending = true;
        await this.clearRegistration().catch(() => undefined);
        throw error;
      }
    });
  }

  /**
   * Closes the delivery gate at once, until the `markIdentityPending` call
   * that must follow has run.
   */
  public static identityChangeStarted(): void {
    this.markersNotYetWritten++;
  }

  /**
   * Stores the identity, writing only what changed. Resolves to the
   * identity that was stored before. A mark left by `identityChanged()` is
   * a change: the key is written again without it, also when the id and the
   * fields are the ones already stored. If that were skipped the mark would
   * stay, and no push would be displayed again.
   *
   * The one case in which the mark stays: an `identityChanged()` call is
   * still waiting for its turn in the registration queue. The call that
   * runs now was made before it, so who is at this browser is not known
   * yet.
   *
   * `keepFields: false` is for an answer of the `identity` callback: its
   * fields (`hash`, `email`, …) are not written anywhere, and fields an
   * earlier call left are removed. `chrome.storage.local` still says that
   * there was more than the id, which is what a later reader needs to know.
   */
  public static replaceIdentity(
    user: User | undefined,
    keepFields = true,
  ): Promise<RememberedIdentity | undefined> {
    return this.serializeIdentity(async () => {
      const next = toStoredUser(user);
      const id = identifiedId(next);
      const details =
        next !== undefined &&
        USER_FIELDS.some(
          (field) => field !== 'id' && next[field] !== undefined,
        );

      const stored = await chrome.storage.local.get(IDENTITY_KEY);
      const raw = stored[IDENTITY_KEY] as
        | { id?: unknown; details?: unknown; pending?: unknown }
        | undefined;
      const previous = await this.getIdentity();

      // The fields first: if this fails nothing was changed.
      if (!details || !keepFields) {
        if ((await this.readDetails()) !== undefined) {
          await this.writeDetails(undefined);
        }
      } else if (!sameUser(await this.readDetails(), next)) {
        await this.writeDetails(next);
      }
      // Read here, after everything that was awaited: an `identityChanged()`
      // call made meanwhile counts.
      const keepMark = this.markersNotYetWritten > 0;
      if (
        !previous ||
        previous.id !== id ||
        (raw?.details === true) !== details ||
        (raw?.pending === true) !== keepMark
      ) {
        const value: { id?: string; details?: true; pending?: true } = {};
        if (id !== undefined) {
          value.id = id;
        }
        if (details) {
          value.details = true;
        }
        if (keepMark) {
          value.pending = true;
        }
        await chrome.storage.local.set({ [IDENTITY_KEY]: value });
      }
      // Only here, after the writes: an identity that could not be stored
      // leaves the gate as it was.
      if (!keepMark) {
        this.memoryPending = false;
      }
      return previous;
    });
  }

  /**
   * Whether a push that arrives now must not be displayed:
   *
   * - `opted_out`: `unsubscribe()` was called and `subscribe()` not since.
   * - `identity_change_pending`: the identity asked for is not the one the
   *   API last confirmed. Either a sign-out or a switch of user is still
   *   waiting for the API, or there is no cached registration at all: the
   *   first one has not succeeded yet, or the cache was deleted
   *   (`unsubscribe()`, a removed permission) and no registration has
   *   succeeded since. In both cases what arrives is addressed to whoever
   *   was registered before: nothing for the identity asked for can arrive
   *   before its registration succeeds. Not applied when a side is unknown:
   *   no identity was ever asked for, or the registration was cached by
   *   1.0.0, which did not store whom it was for. Also from an
   *   `identityChanged()` call until an identity is remembered again: who is
   *   at this browser is not known in between, whatever was registered.
   *
   * Both hold from the call itself (`unsubscribe()`, `identityChanged()`),
   * also while it is still waiting for its turn in the registration queue:
   * see `isOptedOut` and `identityChangeStarted`.
   */
  public static async deliveryBlock(): Promise<DeliveryBlock | undefined> {
    if (await this.isOptedOut()) {
      return 'opted_out';
    }
    if (this.markersNotYetWritten > 0 || this.memoryPending) {
      return 'identity_change_pending';
    }
    const [identity, registration] = await Promise.all([
      this.getIdentity(),
      this.getRegistration(),
    ]);
    if (!identity) {
      return undefined;
    }
    if (identity.pending) {
      return 'identity_change_pending';
    }
    if (!registration) {
      return 'identity_change_pending';
    }
    if (registration.externalId === undefined) {
      return undefined;
    }
    const wanted = identity.id ?? `anon:${await this.getAnonymousId()}`;
    return wanted === registration.externalId
      ? undefined
      : 'identity_change_pending';
  }

  private static async readOptedOut(): Promise<boolean> {
    const stored = await chrome.storage.local.get(OPTED_OUT_KEY);
    return stored[OPTED_OUT_KEY] === true;
  }

  /**
   * Whether the user's last word is the opt-out: `unsubscribe()` was called
   * and `subscribe()` not since. True from the `unsubscribe()` call itself,
   * also while its turn in the registration queue has not come. This is
   * what the delivery gate and `getState()` go by.
   */
  public static async isOptedOut(): Promise<boolean> {
    return this.optOutsNotYetQueued > 0 || (await this.readOptedOut());
  }

  /**
   * The opt-out as a call sees it when its turn in the registration queue
   * comes: the calls run in call order, so one that was made before an
   * `unsubscribe()` whose turn has not come does not see that opt-out yet.
   * Without such an `unsubscribe()` this is the stored flag.
   */
  public static isOptedOutInQueue(): Promise<boolean> {
    return this.serializeOptOut(async () =>
      this.optOutsNotYetQueued > 0 && this.optedOutInQueue !== undefined
        ? this.optedOutInQueue
        : this.readOptedOut(),
    );
  }

  /**
   * Called in the registration queue. `false` is `subscribe()` ending the
   * opt-out. While an `unsubscribe()` made after that `subscribe()` is
   * waiting for its turn, the stored flag is that later call's and stays:
   * the opt-out ends for the calls in the queue only.
   */
  public static setOptedOut(optedOut: boolean): Promise<void> {
    return this.serializeOptOut(async () => {
      if (optedOut) {
        await chrome.storage.local.set({ [OPTED_OUT_KEY]: true });
      } else if (this.optOutsNotYetQueued > 0) {
        this.optedOutInQueue = false;
      } else {
        await chrome.storage.local.remove(OPTED_OUT_KEY);
      }
    });
  }

  /**
   * `unsubscribe()` was called. Synchronously, the delivery gate closes in
   * memory. Then the flag is written at once, without waiting for the
   * registration queue, which can be behind a request in flight: a worker
   * that stops before the turn of that `unsubscribe()` comes starts opted
   * out. The {@link optOutQueued} call must follow, in the queue.
   *
   * Rejects when the flag could not be read or written; the write in the
   * queue is made all the same.
   */
  public static optOutStarted(): Promise<void> {
    this.optOutsNotYetQueued++;
    return this.serializeOptOut(async () => {
      // Read before the first write: what the calls ahead in the queue see.
      this.optedOutInQueue ??= await this.readOptedOut();
      await chrome.storage.local.set({ [OPTED_OUT_KEY]: true });
    });
  }

  /**
   * The turn of that `unsubscribe()` in the registration queue: the flag is
   * written (again), and from here on the queue reads it like everyone
   * else. Rejects when it cannot be written.
   */
  public static optOutQueued(): Promise<void> {
    return this.serializeOptOut(async () => {
      try {
        await chrome.storage.local.set({ [OPTED_OUT_KEY]: true });
      } finally {
        this.optOutsNotYetQueued = Math.max(0, this.optOutsNotYetQueued - 1);
        // Another `unsubscribe()` may still wait: the calls between the two
        // were made after this one.
        this.optedOutInQueue = this.optOutsNotYetQueued > 0 ? true : undefined;
      }
    });
  }
}
