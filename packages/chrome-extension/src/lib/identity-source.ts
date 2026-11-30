import { identityUnavailable } from './errors';
import { toStoredUser, USER_FIELDS } from './push-notification-storage';
import { IdentityAnswer, User } from './types';

/** The `identity` option: who is signed in, asked by the SDK. */
export type IdentityCallback = () => IdentityAnswer | Promise<IdentityAnswer>;

/**
 * One call of the `identity` callback, and the generation it was made in.
 * `answer` resolves to the user to register (`undefined` for the anonymous
 * subscriber, which is the callback's `null`) or rejects with a
 * `PushToApiError` whose code is `identity_unavailable`.
 */
export interface AskedIdentity {
  generation: number;
  answer: Promise<User | undefined>;
}

const TIMED_OUT = Symbol('timed out');

/**
 * The known members of what the callback returned, each read exactly once,
 * as own properties of a plain object; anything that is not an object is
 * returned as it is. The answer is the application's object: it can have
 * getters, or be a `Proxy`, and answer differently the second time it is
 * asked. Everything after this reads the copy, so what was checked is what
 * is registered.
 *
 * A member that is `undefined` is left out of the copy, like one that is
 * absent: `{ id: user.id, hash: user.hash }` is how an application whose
 * identity verification is off writes its answer, and the two mean the
 * same to it. So no key of the copy holds `undefined`, and nothing is sent
 * or stored for such a member. Any other value is copied as it is, for the
 * checks that follow.
 */
function readOnce(answer: unknown): unknown {
  if (typeof answer !== 'object' || answer === null) {
    return answer;
  }
  const copy: Record<string, unknown> = {};
  for (const field of USER_FIELDS) {
    if (field in answer) {
      const value = (answer as Record<string, unknown>)[field];
      if (value !== undefined) {
        copy[field] = value;
      }
    }
  }
  return copy;
}

/**
 * What is wrong with an answer (as `readOnce` copied it), in words that
 * never repeat it; `undefined` for one that can be registered. The `id` is
 * held to what `identify` accepts: a string that is not empty, or a safe
 * integer. A `hash` is optional, because identity verification may be off:
 * one that was left out, or was `undefined` (which `readOnce` leaves out),
 * is no hash, and the API refuses the registration itself when it needs
 * one. But a `hash` that is `null`, an empty string or only whitespace, or
 * not a string at all, is a mistake in the callback, and registering the
 * `id` without its proof would hide it.
 */
function invalidAnswer(answer: unknown): string | undefined {
  if (answer === undefined) {
    return 'it returned undefined (return null when nobody is signed in)';
  }
  if (typeof answer !== 'object' || answer === null) {
    return `it returned a ${typeof answer}, not a user object or null`;
  }
  const { id, hash } = answer as { id?: unknown; hash?: unknown };
  if (typeof id === 'string') {
    if (!id.trim()) {
      return 'the `id` it returned is an empty string';
    }
  } else if (typeof id === 'number') {
    if (!Number.isSafeInteger(id)) {
      return 'the numeric `id` it returned is not a safe integer (return it as a string)';
    }
  } else {
    return 'it returned an object without an `id` (return null when nobody is signed in)';
  }
  if ('hash' in answer && !(typeof hash === 'string' && hash.trim())) {
    return 'the `hash` it returned is not a non-empty string (leave `hash` out, or `undefined`, when there is none)';
  }
  return undefined;
}

/**
 * What the callback threw or rejected with, as text for the message of
 * `identity_unavailable`. Never throws: `String` does for a value without a
 * prototype (`Object.create(null)`), and the caller must still get
 * `identity_unavailable`.
 */
function describeRejection(error: unknown): string {
  try {
    return String(error instanceof Error ? error.message : error);
  } catch {
    return 'a value that cannot be converted to a string';
  }
}

/**
 * Calls the `identity` callback for the SDK, and keeps the one thing that
 * makes a late answer safe to drop: the generation.
 *
 * The generation is a number per worker. Every identity call (`identify`,
 * `reset`, `registerPushSubscription`, `identityChanged`, and constructing
 * the SDK again) raises it synchronously, before its first `await`. An
 * answer carries the generation it was asked in, and is applied only if
 * that is still the current one when the apply step runs in the registration
 * queue. So an answer for user A that arrives after the application moved
 * to user B is never applied. A callback's promise cannot outlive its
 * worker, which is why memory is enough.
 *
 * Every ask is a call of the callback. Registrations that overlap share one
 * a level above, by joining the run that asked: see
 * `RegisterSubscription.syncing`.
 */
export class IdentitySource {
  /**
   * How long the callback has to settle. Static so that tests can shorten
   * it, as with `ApiClient.timeoutMs`.
   */
  public static timeoutMs = 10_000;

  private static current = 0;

  public static get generation(): number {
    return this.current;
  }

  /**
   * An identity call was made: whatever the callback was asked before it is
   * no longer applied. Must be called before the caller's first `await`.
   */
  public static bump(): number {
    return ++this.current;
  }

  /**
   * Asks the callback who is signed in, with a call of its own, and notes
   * the generation it was asked in.
   *
   * The callback runs outside the registration queue: a slow one must not
   * hold up `identify`, `reset` or `unsubscribe`.
   */
  public static ask(callback: IdentityCallback): AskedIdentity {
    return { generation: this.current, answer: this.call(callback) };
  }

  /**
   * One call, with its timeout and the check of what it returned. A failure
   * is logged here, once: with
   * `console.warn` when the callback threw, rejected or timed out (the
   * application's server may be down), with `console.error` for an answer
   * that is not one (a bug in the callback). What it returned is never
   * logged: it can hold the hash.
   */
  private static async call(
    callback: IdentityCallback,
  ): Promise<User | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let answer: unknown;
    try {
      answer = await Promise.race([
        // Inside a `then`, so that a callback that throws synchronously is a
        // rejection like any other. So is an answer with a member that
        // throws when it is read.
        Promise.resolve().then(callback).then(readOnce),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(TIMED_OUT), IdentitySource.timeoutMs);
        }),
      ]);
    } catch (error) {
      if (error === TIMED_OUT) {
        const message = `The \`identity\` callback did not settle within ${IdentitySource.timeoutMs} ms.`;
        console.warn(`[PushTo] ${message} Nothing is registered.`);
        throw identityUnavailable('timeout', message);
      }
      console.warn(
        '[PushTo] the `identity` callback threw or rejected: nothing is registered',
        error,
      );
      throw identityUnavailable(
        'error',
        `The \`identity\` callback threw or rejected: ${describeRejection(error)}`,
      );
    } finally {
      clearTimeout(timer);
    }

    if (answer === null) {
      return undefined;
    }
    const problem = invalidAnswer(answer);
    if (problem) {
      const message = `The \`identity\` callback must return the signed-in user with its \`id\`, or null: ${problem}.`;
      console.error(`[PushTo] ${message} Nothing is registered.`);
      throw identityUnavailable('invalid_answer', message);
    }
    // A plain object of the known members, strings only (and the id): the
    // very one the checks above were made on.
    return toStoredUser(answer);
  }
}

/** The alarm that wakes the worker for the next automatic attempt. */
export const RETRY_ALARM = 'pt-retry';

/**
 * How long the next automatic attempt waits after the nth failure in a row:
 * 1 minute, 5 minutes, 30 minutes, then 6 hours for every failure after
 * that. One schedule for every kind of failure.
 */
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 6 * 60 * 60_000];

const MAX_RETRY_DELAY_MS = RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1];

export function retryDelayMs(failures: number): number {
  const index = Math.min(Math.max(failures, 1), RETRY_DELAYS_MS.length) - 1;
  return RETRY_DELAYS_MS[index];
}

/**
 * How long the next automatic attempt still has to wait at `now`, given the
 * time a failure set for it (`retryAt`). `0` when none is set or it has
 * come. Also `0` for a time further away than the schedule allows: this
 * clock did not set it (it was set back since), and it is not waited out.
 */
export function retryWaitMs(retryAt: number | undefined, now: number): number {
  const wait = retryAt === undefined ? 0 : retryAt - now;
  return wait > 0 && wait <= MAX_RETRY_DELAY_MS ? wait : 0;
}

/**
 * The SDK's listener for the `pt-retry` alarm. Added once per worker, at
 * top-level startup, and only by an SDK that has the `identity` option:
 * without the option nothing sets the alarm. Constructing the SDK again
 * only swaps what the listener calls.
 */
export class RetryAlarm {
  private static handler?: () => void;
  private static listening = false;

  public static initialize(handler: () => void, listen: boolean) {
    this.handler = handler;
    if (listen && !this.listening && chrome.alarms?.onAlarm) {
      this.listening = true;
      chrome.alarms.onAlarm.addListener((alarm) => {
        if (alarm.name === RETRY_ALARM) {
          this.handler?.();
        }
      });
    }
  }
}
