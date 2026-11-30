/**
 * Regression tests for what the security audit and the code review of 1.2.0
 * found. Each block names the finding it guards. What must hold throughout:
 * a push addressed to a previous user is never displayed, also across a
 * worker or browser restart, and nobody but a page of the extension can
 * make the SDK call the application or the API. Mocked environment in
 * ./test-env.ts; no network.
 *
 * Run: bun test src/lib/__tests__/review-fixes.test.ts
 * (run from packages/chrome-extension)
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { PushToApiError } from '../api-client';
import { IdentitySource } from '../identity-source';
import { fromStored } from '../payload';
import { PushNotificationStorage } from '../push-notification-storage';
import { PushNotifications } from '../pushto-chrome-extension';
import { IdentityAnswer } from '../types';
import {
  API_BASE_URL,
  IDENTITY_SECRET,
  installMocks,
  jsonResponse,
  resetSingletons,
  SENDERS,
  sleep,
  TestEnv,
  userHash,
} from './test-env';

let env: TestEnv;
let warnings: unknown[][];
let errors: unknown[][];
let unhandled: unknown[];
const originalWarn = console.warn;
const originalError = console.error;
const originalInfo = console.info;
const onUnhandled = (reason: unknown) => unhandled.push(reason);

beforeEach(() => {
  env = installMocks();
  resetSingletons();
  warnings = [];
  errors = [];
  unhandled = [];
  console.warn = (...args: unknown[]) => warnings.push(args);
  console.error = (...args: unknown[]) => errors.push(args);
  console.info = () => undefined;
  process.on('unhandledRejection', onUnhandled);
});

afterEach(async () => {
  // Nothing an instance of this test scheduled may run in the next one.
  await sleep(5);
  console.warn = originalWarn;
  console.error = originalError;
  console.info = originalInfo;
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

type Identity = () => IdentityAnswer | Promise<IdentityAnswer>;

function init(options: Record<string, unknown> = {}) {
  return new (PushNotifications as any)({
    apiKey: 'browser-key',
    apiBaseUrl: API_BASE_URL,
    ...options,
  }) as PushNotifications;
}

/** The application's side: who is signed in, and how often the SDK asked. */
function application(first: Identity = () => null) {
  const app = {
    calls: 0,
    answer: first,
    identity: (() => {
      app.calls++;
      return app.answer();
    }) as Identity,
  };
  return app;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** The registration at startup runs in a task of its own; this waits it out. */
const settle = () => sleep(25);

const registrations = () =>
  env.fetchCalls.filter(
    (c) => c.method === 'POST' && c.path === '/v1/subscriptions',
  );
const push = (notificationId: number, data: object = {}) =>
  env.push({ title: 't', body: 'b', notification_id: notificationId, data });
const shown = (notificationId: number) =>
  env.active.has(String(notificationId));
const failure = () => env.storage['pt_registrationError'];
const attempt = () => env.storage['pt_registrationAttempt'];
const GRANTED = { type: 'pushto:permission-granted' };
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

async function rejection(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    (value) => {
      throw new Error(`resolved with ${JSON.stringify(value)}`);
    },
    (reason) => reason,
  );
}

/**
 * A request that holds the registration queue until `release()`: the "send
 * a test notification" call, which stands for any slow request.
 */
function holdTheQueue(pushTo: PushNotifications) {
  const gate = deferred<void>();
  const before = env.intercept;
  env.intercept = async (call) => {
    if (call.path === '/v1/subscriptions/test') {
      await gate.promise;
    }
    return before?.(call);
  };
  void pushTo.sendTestNotification().catch(() => undefined);
  return { release: () => gate.resolve() };
}

/**
 * A callback that does not answer while the test runs. The SDK gives a
 * callback 10 seconds, and here a worker that "stops" leaves its timers
 * running: that timeout would fire in a later test, where the worker it
 * belonged to is long gone. `callbacksNeverTimeOut()` moves it out of reach;
 * it is called before each ask, and again after `restartWorker()`, which
 * puts the default back.
 */
const neverAnswers: Identity = () => new Promise<never>(() => undefined);
const callbacksNeverTimeOut = () => {
  IdentitySource.timeoutMs = HOUR;
};

/** The time a failure, or an unfinished attempt, set has come. */
function theTimeHasCome() {
  for (const record of [
    env.storage['pt_registrationError'],
    env.storage['pt_registrationAttempt'],
    env.session['pt_registrationError'],
  ]) {
    if (record?.retryAt !== undefined) {
      record.retryAt = Date.now() - 1;
    }
  }
}

describe('F1 / S2: the mark of identityChanged() is stored at once, not when its turn in the queue comes', () => {
  test('a browser that closes while a request holds the queue starts with the gate closed and asks the callback', async () => {
    const app = application(() => ({ id: 'alice' }));
    let pushTo = init({ identity: app.identity });
    await settle();
    expect(registrations().length).toBe(1);
    holdTheQueue(pushTo);
    await sleep(5);

    // Alice signs out.
    app.answer = () => null;
    void pushTo.identityChanged().catch(() => undefined);
    await sleep(5);

    // Held in this worker, and already in storage.
    await push(1);
    expect(shown(1)).toBe(false);
    expect(env.storage['pt_identity']).toEqual({ id: 'alice', pending: true });

    // The queue never drained: the browser is closed.
    env.intercept = undefined;
    env.restartBrowser();
    const calls = app.calls;
    const asked = deferred<IdentityAnswer>();
    app.answer = () => asked.promise;
    pushTo = init({ identity: app.identity });
    await settle();

    expect(app.calls).toBe(calls + 1);
    await push(2);
    expect(shown(2)).toBe(false);
    expect(await pushTo.getState()).toMatchObject({
      status: 'pending',
      deliveryBlocked: 'identity_change_pending',
    });

    asked.resolve(null);
    await settle();
    expect(env.storage['pt_identity']).toEqual({});
    expect((await pushTo.getState()).status).toBe('on');
  });

  test('a worker that stops while an explicit registration hangs: the next one holds the previous user’s push back', async () => {
    const hash = await userHash(IDENTITY_SECRET, 'alice');
    const app = application(() => ({ id: 'alice', hash }));
    const pushTo = init({ identity: app.identity });
    await settle();
    await push(1);
    expect(shown(1)).toBe(true);

    env.intercept = (call) =>
      call.method === 'POST' && call.path === '/v1/subscriptions'
        ? new Promise<Response>(() => undefined)
        : undefined;
    env.storage['pt_registration'].registeredAt -= 25 * HOUR;
    void pushTo.identify({ id: 'alice', hash }).catch(() => undefined);
    await sleep(5);
    app.answer = neverAnswers;
    callbacksNeverTimeOut();
    void pushTo.identityChanged().catch(() => undefined);
    await push(2);
    expect(shown(2)).toBe(false);
    await sleep(5);
    expect(env.storage['pt_identity'].pending).toBe(true);

    env.intercept = undefined;
    env.restartWorker();
    callbacksNeverTimeOut();
    init({ identity: app.identity });
    await settle();
    await push(3);
    expect(shown(3)).toBe(false);
  });

  test('until that write has landed the gate is held closed in memory, from the call itself', async () => {
    const app = application(() => ({ id: 'alice' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    // A storage that takes its time to write.
    const local = (globalThis as any).chrome.storage.local;
    const set = local.set;
    local.set = async (items: object) => {
      await sleep(20);
      return set(items);
    };
    const asked = deferred<IdentityAnswer>();
    app.answer = () => asked.promise;

    const changed = pushTo.identityChanged();
    await push(1);

    expect(shown(1)).toBe(false);
    expect(env.storage['pt_identity']).toEqual({ id: 'alice' });
    expect((await pushTo.getState()).deliveryBlocked).toBe(
      'identity_change_pending',
    );
    await sleep(30);
    expect(env.storage['pt_identity']).toEqual({ id: 'alice', pending: true });

    local.set = set;
    asked.resolve({ id: 'alice' });
    expect((await changed).status).toBe('unchanged');
    await push(2);
    expect(shown(2)).toBe(true);
  });

  test('a registration queued before the call rewrites pt_identity and keeps the mark', async () => {
    const app = application(() => ({ id: 'alice' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    const forBob = deferred<void>();
    env.intercept = async (call) => {
      if (call.method === 'POST' && call.body?.external_id === 'bob') {
        await forBob.promise;
      }
      return undefined;
    };
    const queue = holdTheQueue(pushTo);
    await sleep(5);
    // Queued behind the request, and made before the sign-out.
    void pushTo.identify({ id: 'bob' }).catch(() => undefined);
    app.answer = neverAnswers;
    callbacksNeverTimeOut();
    void pushTo.identityChanged().catch(() => undefined);
    await sleep(5);
    expect(env.storage['pt_identity']).toEqual({ id: 'alice', pending: true });

    queue.release();
    await sleep(10);

    // Bob's registration is in flight. It stored bob, and not without the
    // mark: who is at the browser is still not known.
    expect(registrations().slice(-1)[0].body.external_id).toBe('bob');
    expect(env.storage['pt_identity']).toEqual({ id: 'bob', pending: true });
    await push(1);
    expect(shown(1)).toBe(false);

    env.intercept = undefined;
    env.restartWorker();
    callbacksNeverTimeOut();
    const calls = app.calls;
    init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(calls + 1);
    await push(2);
    expect(shown(2)).toBe(false);
  });

  test('an identity call made after identityChanged() still removes the mark', async () => {
    const app = application(() => ({ id: 'alice' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    const queue = holdTheQueue(pushTo);
    await sleep(5);
    const asked = deferred<IdentityAnswer>();
    app.answer = () => asked.promise;
    const changed = pushTo.identityChanged();
    const identified = pushTo.identify({ id: 'alice' });
    await sleep(5);
    expect(env.storage['pt_identity']).toEqual({ id: 'alice', pending: true });

    queue.release();

    expect((await identified).status).toBe('unchanged');
    asked.resolve({ id: 'mallory' });
    expect(await changed).toEqual(await identified);
    expect(env.storage['pt_identity']).toEqual({ id: 'alice' });
    await push(1);
    expect(shown(1)).toBe(true);
  });

  test('an identify() that is still writing pt_identity when identityChanged() is called does not write over the mark', async () => {
    const app = application(() => ({ id: 'alice' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    await push(1);
    expect(shown(1)).toBe(true);

    // The identify() made just before the sign-out changes alice's fields,
    // so it writes pt_identity. That write is slow, and its request hangs.
    env.intercept = (call) =>
      call.method === 'POST' && call.path === '/v1/subscriptions'
        ? new Promise<Response>(() => undefined)
        : undefined;
    const local = (globalThis as any).chrome.storage.local;
    const set = local.set;
    local.set = async (items: any) => {
      if (items?.pt_identity?.details === true && !items.pt_identity.pending) {
        await sleep(20);
      }
      return set(items);
    };
    void pushTo
      .identify({ id: 'alice', email: 'alice@example.com' })
      .catch(() => undefined);
    await sleep(5);
    expect(env.storage['pt_identity']).toEqual({ id: 'alice' });

    // Alice signs out while that write is under way. The mark is written
    // after it, not under it: the two writes take their turns.
    app.answer = neverAnswers;
    callbacksNeverTimeOut();
    void pushTo.identityChanged().catch(() => undefined);
    await sleep(40);
    local.set = set;
    expect(env.storage['pt_identity']).toEqual({
      id: 'alice',
      details: true,
      pending: true,
    });

    // The worker stops before the turn of identityChanged() in the queue.
    env.intercept = undefined;
    env.restartWorker();
    callbacksNeverTimeOut();
    const calls = app.calls;
    init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(calls + 1);
    await push(2);
    expect(shown(2)).toBe(false);
  });
});

describe('F5: a change that cannot be stored removes the cached registration, so the next worker fails closed and asks again', () => {
  test('the mark cannot be written and the callback fails: the registration is removed; after a restart pushes are held and the callback is asked', async () => {
    const app = application(() => ({ id: 'alice' }));
    let pushTo = init({ identity: app.identity });
    await settle();
    expect(env.storage['pt_registration']).toBeDefined();
    app.answer = () => {
      throw new Error('offline');
    };
    env.storageFull = true;

    expect((await rejection(pushTo.identityChanged())).code).toBe(
      'identity_unavailable',
    );

    await push(1);
    expect(shown(1)).toBe(false);
    expect(env.storage['pt_identity']).toEqual({ id: 'alice' });
    expect('pt_registration' in env.storage).toBe(false);
    expect(await pushTo.getState()).toMatchObject({
      status: 'pending',
      deliveryBlocked: 'identity_change_pending',
      registrationError: { code: 'identity_unavailable' },
    });

    // Nothing loops: the failure is kept (in session storage, since
    // storage.local is full) with the time of the next attempt, and a
    // worker that starts before that time asks nobody.
    expect('pt_registrationError' in env.storage).toBe(false);
    expect(env.session['pt_registrationError']).toMatchObject({ failures: 1 });
    expect(env.alarms.get('pt-retry')).toEqual({
      when: env.session['pt_registrationError'].retryAt,
    });
    const calls = app.calls;
    env.restartWorker();
    pushTo = init({ identity: app.identity });
    await sleep(60);
    expect(app.calls).toBe(calls);
    await push(2);
    expect(shown(2)).toBe(false);

    // The browser is closed and opened again, and storage has room.
    env.storageFull = false;
    env.restartBrowser();
    const asked = deferred<IdentityAnswer>();
    app.answer = () => asked.promise;
    pushTo = init({ identity: app.identity });
    await settle();

    expect(app.calls).toBe(calls + 1);
    await push(3);
    expect(shown(3)).toBe(false);
    expect(await pushTo.getState()).toMatchObject({
      status: 'pending',
      deliveryBlocked: 'identity_change_pending',
    });

    asked.resolve({ id: 'alice' });
    await settle();
    expect((await pushTo.getState()).status).toBe('on');
    await push(4);
    expect(shown(4)).toBe(true);
    await settle();
    expect(app.calls).toBe(calls + 1);
  });

  test('a sign-out whose answer cannot be stored, with the API out of reach: the same after a restart', async () => {
    const app = application(() => ({ id: 'alice' }));
    let pushTo = init({ identity: app.identity });
    await settle();
    await push(1);
    expect(shown(1)).toBe(true);
    app.answer = () => null;
    env.storageFull = true;
    env.intercept = () => {
      throw new TypeError('Failed to fetch');
    };

    await rejection(pushTo.identityChanged());

    expect('pt_registration' in env.storage).toBe(false);
    // Which user was stored cannot be told: the screen is cleared.
    expect(env.active.size).toBe(0);
    await push(2);
    expect(shown(2)).toBe(false);

    // A worker of the same browser session holds pushes back, and waits
    // for the time the failed registration set.
    env.storageFull = false;
    env.restartWorker();
    const calls = app.calls;
    pushTo = init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(calls);
    await push(3);
    expect(shown(3)).toBe(false);

    // Then, or after a browser restart, it asks again.
    theTimeHasCome();
    env.fireAlarm('pt-retry');
    await settle();
    expect(app.calls).toBe(calls + 1);
    await push(4);
    expect(shown(4)).toBe(false);
    expect((await pushTo.getState()).deliveryBlocked).toBe(
      'identity_change_pending',
    );
  });

  test('an answer of the automatic registration that cannot be remembered does not leave the previous user registered', async () => {
    const app = application(() => ({ id: 'alice' }));
    init({ identity: app.identity });
    await settle();
    await push(1);
    expect(shown(1)).toBe(true);

    // A day later the application answers bob, and nothing can be stored.
    env.storage['pt_registration'].registeredAt -= 25 * HOUR;
    app.answer = () => ({ id: 'bob' });
    env.storageFull = true;
    env.restartWorker();
    const pushTo = init({ identity: app.identity });
    await settle();

    expect(app.calls).toBe(2);
    expect('pt_registration' in env.storage).toBe(false);
    expect(env.active.size).toBe(0);
    await push(2);
    expect(shown(2)).toBe(false);
    expect((await pushTo.getState()).deliveryBlocked).toBe(
      'identity_change_pending',
    );
  });

  test('an explicit identify() that cannot be stored is left as in 1.1.0', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'alice' });
    const registration = { ...env.storage['pt_registration'] };
    env.storageFull = true;

    await pushTo.identify({ id: 'bob' }).catch(() => undefined);

    expect(env.storage['pt_registration']).toEqual(registration);
  });

  /** The next `count` reads of pt_identity in chrome.storage.local fail. */
  function failReadsOfTheIdentity(count: number) {
    const local = (globalThis as any).chrome.storage.local;
    const get = local.get;
    let left = count;
    local.get = async (key: string) => {
      if (key === 'pt_identity' && left > 0) {
        left--;
        throw new Error('IO error: transient');
      }
      return get(key);
    };
    return { failed: () => count - left };
  }

  /**
   * Alice is registered and has a notification on screen, the API is out
   * of reach, and `identityChanged()` is waiting for the callback: its mark
   * is stored. What is left to do is remember the answer.
   */
  async function aliceConfirmedAgain() {
    const app = application(() => ({ id: 'alice' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    await push(1);
    expect(shown(1)).toBe(true);
    env.intercept = () => {
      throw new TypeError('Failed to fetch');
    };
    const asked = deferred<IdentityAnswer>();
    app.answer = () => asked.promise;
    const changed = pushTo.identityChanged();
    await sleep(5);
    expect(env.storage['pt_identity']).toEqual({ id: 'alice', pending: true });
    return { pushTo, asked, changed };
  }

  test('one read that fails while the answer for the same user is remembered is made again: the registration, the screen and the status stay, and nothing is sent', async () => {
    const { pushTo, asked, changed } = await aliceConfirmedAgain();
    const registration = { ...env.storage['pt_registration'] };
    const sent = env.fetchCalls.length;
    const reads = failReadsOfTheIdentity(1);

    asked.resolve({ id: 'alice' });

    expect((await changed).status).toBe('unchanged');
    expect(reads.failed()).toBe(1);
    expect(env.fetchCalls.length).toBe(sent);
    expect(env.storage['pt_registration']).toEqual(registration);
    expect(env.storage['pt_identity']).toEqual({ id: 'alice' });
    expect(shown(1)).toBe(true);
    const state = await pushTo.getState();
    expect(state.status).toBe('on');
    expect(state.deliveryBlocked).toBeUndefined();
    expect(state.registrationError).toBeUndefined();
    expect(warnings).toEqual([]);
    await push(2);
    expect(shown(2)).toBe(true);
  });

  test('a read that fails twice fails closed, as before: the registration is removed, the screen is cleared and pushes are held', async () => {
    const { pushTo, asked, changed } = await aliceConfirmedAgain();
    const reads = failReadsOfTheIdentity(2);

    asked.resolve({ id: 'alice' });

    expect((await rejection(changed)).code).toBe('network_error');
    expect(reads.failed()).toBe(2);
    expect(warnings.map((w) => w[0])).toContain(
      '[PushTo] could not store the identity asked for',
    );
    expect('pt_registration' in env.storage).toBe(false);
    expect(env.active.size).toBe(0);
    await push(2);
    expect(shown(2)).toBe(false);
    expect(await pushTo.getState()).toMatchObject({
      status: 'pending',
      deliveryBlocked: 'identity_change_pending',
      registrationError: { code: 'network_error' },
    });
  });

  test('the same for the mark of identityChanged(): one read that fails is made again, and the registration stays', async () => {
    const app = application(() => ({ id: 'alice' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    const registration = { ...env.storage['pt_registration'] };
    const sent = env.fetchCalls.length;
    const asked = deferred<IdentityAnswer>();
    app.answer = () => asked.promise;
    const reads = failReadsOfTheIdentity(1);

    const changed = pushTo.identityChanged();
    await sleep(5);

    expect(reads.failed()).toBe(1);
    expect(env.storage['pt_identity']).toEqual({ id: 'alice', pending: true });
    expect(env.storage['pt_registration']).toEqual(registration);
    asked.resolve({ id: 'alice' });
    expect((await changed).status).toBe('unchanged');
    expect(env.fetchCalls.length).toBe(sent);
    expect(warnings).toEqual([]);
    expect((await pushTo.getState()).status).toBe('on');
  });

  test('a mark whose read fails twice fails closed, as before: the registration is removed', async () => {
    const app = application(() => ({ id: 'alice' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    app.answer = neverAnswers;
    callbacksNeverTimeOut();
    const reads = failReadsOfTheIdentity(2);

    void pushTo.identityChanged().catch(() => undefined);
    await sleep(5);

    expect(reads.failed()).toBe(2);
    expect('pt_registration' in env.storage).toBe(false);
    await push(1);
    expect(shown(1)).toBe(false);
  });
});

describe('F7: unsubscribe() holds pushes back from the call, and its flag is stored at once', () => {
  test('behind a request that holds the queue: the push is held, the flag is stored, and a worker that stops is still opted out', async () => {
    let pushTo = init();
    await pushTo.identify({ id: 'alice' });
    holdTheQueue(pushTo);
    await sleep(5);

    void pushTo.unsubscribe().catch(() => undefined);
    await push(1);
    expect(shown(1)).toBe(false);
    await sleep(5);
    expect(env.storage['pt_optedOut']).toBe(true);
    expect(await pushTo.getState()).toMatchObject({
      status: 'off',
      optedOut: true,
      deliveryBlocked: 'opted_out',
    });

    // The unsubscribe never had its turn.
    env.intercept = undefined;
    env.restartWorker();
    pushTo = init();
    await pushTo.identify({ id: 'alice' });
    await push(2);
    expect(shown(2)).toBe(false);
    expect(await pushTo.getState()).toMatchObject({
      status: 'off',
      optedOut: true,
    });

    // And the next call settles what the stop left undone.
    await pushTo.unsubscribe();
    expect(env.subscription).toBeNull();
    expect((await pushTo.subscribe()).status).toBe('registered');
    await push(3);
    expect(shown(3)).toBe(true);
  });

  test('a subscribe() queued before it runs first, as if not opted out yet, and is followed by the opt-out', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'alice' });
    const queue = holdTheQueue(pushTo);
    await sleep(5);

    const subscribed = pushTo.subscribe();
    // The step of `subscribe()` is in the queue before the opt-out is made.
    await Promise.resolve();
    await Promise.resolve();
    const unsubscribed = pushTo.unsubscribe();
    await sleep(5);
    expect(env.storage['pt_optedOut']).toBe(true);
    queue.release();

    expect((await subscribed).status).toBe('unchanged');
    await unsubscribed;
    expect(env.storage['pt_optedOut']).toBe(true);
    expect(env.subscription).toBeNull();
    expect(await pushTo.getState()).toMatchObject({
      status: 'off',
      optedOut: true,
    });
  });

  test('on a browser that was opted out: the subscribe() queued before it registers, and the stored flag never goes', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'alice' });
    await pushTo.unsubscribe();
    let flagWhileRegistering: unknown;
    env.intercept = (call) => {
      if (call.method === 'POST' && call.path === '/v1/subscriptions') {
        flagWhileRegistering = env.storage['pt_optedOut'];
      }
      return undefined;
    };
    const queue = holdTheQueue(pushTo);
    await sleep(5);
    const sent = registrations().length;

    const subscribed = pushTo.subscribe();
    await Promise.resolve();
    await Promise.resolve();
    const unsubscribed = pushTo.unsubscribe();
    await push(1);
    queue.release();

    expect((await subscribed).status).toBe('registered');
    await unsubscribed;
    expect(registrations().length).toBe(sent + 1);
    // A worker that stops during that registration is still opted out.
    expect(flagWhileRegistering).toBe(true);
    expect(shown(1)).toBe(false);
    expect(env.storage['pt_optedOut']).toBe(true);
    expect(env.subscription).toBeNull();
  });

  test('a subscribe() queued after it still ends it', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'alice' });
    const queue = holdTheQueue(pushTo);
    await sleep(5);

    const unsubscribed = pushTo.unsubscribe();
    const subscribed = pushTo.subscribe();
    await sleep(5);
    expect(env.storage['pt_optedOut']).toBe(true);
    queue.release();

    await unsubscribed;
    expect((await subscribed).status).toBe('registered');
    expect('pt_optedOut' in env.storage).toBe(false);
    expect(await pushTo.getState()).toMatchObject({
      status: 'on',
      optedOut: false,
    });
    await push(1);
    expect(shown(1)).toBe(true);
  });

  test('with the identity option: the answer of a run asked before the opt-out is not registered', async () => {
    const app = application(() => ({ id: 'alice' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    const queue = holdTheQueue(pushTo);
    await sleep(5);
    const sent = registrations().length;

    app.answer = () => ({ id: 'bob' });
    const changed = pushTo.identityChanged();
    const unsubscribed = pushTo.unsubscribe();
    queue.release();

    await unsubscribed;
    expect(await changed).toEqual({
      status: 'unsubscribed',
      externalId: 'bob',
    });
    expect(registrations().length).toBe(sent);
    expect(env.storage['pt_optedOut']).toBe(true);
  });

  test('an identify() queued before two unsubscribe() calls sees the opt-out as it was before the first of them, and one made later sees it as they left it', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'alice' });
    const queue = holdTheQueue(pushTo);
    await sleep(5);
    const sent = registrations().length;

    // Not opted out when it was made: it registers, whatever the two calls
    // made after it have written by the time its turn comes.
    const identified = pushTo.identify({ id: 'bob' });
    const first = pushTo.unsubscribe();
    const second = pushTo.unsubscribe();
    await sleep(5);
    expect(env.storage['pt_optedOut']).toBe(true);
    queue.release();

    expect((await identified).status).toBe('registered');
    expect(registrations().length).toBe(sent + 1);
    await first;
    await second;
    expect(env.subscription).toBeNull();
    expect(await pushTo.getState()).toMatchObject({
      status: 'off',
      optedOut: true,
    });

    // Opted out when it was made: nothing is registered. What the queue
    // saw before the two calls above is not what it sees before this one.
    const later = pushTo.identify({ id: 'carol' });
    const third = pushTo.unsubscribe();
    expect((await later).status).toBe('unsubscribed');
    await third;
    expect(registrations().length).toBe(sent + 1);
    expect(env.storage['pt_optedOut']).toBe(true);
  });
});

describe('F10: an identityChanged() that ends as superseded clears the screen first', () => {
  test('constructed again without a later call: the previous user’s notifications are taken away, and the mark stays', async () => {
    const app = application(() => ({ id: 'alice' }));
    const first = init({ identity: app.identity });
    await settle();
    await push(1);
    expect(shown(1)).toBe(true);
    const asked = deferred<IdentityAnswer>();
    app.answer = () => asked.promise;

    const changed = rejection(first.identityChanged());
    await sleep(5);
    init({ enabled: false, apiKey: '' });
    asked.resolve(null);

    const error = await changed;
    expect(error).toMatchObject({
      code: 'identity_unavailable',
      details: { reason: 'superseded' },
    });
    // Cleared by the time the caller hears of it.
    expect(env.active.size).toBe(0);
    expect(env.storage['pt_identity'].pending).toBe(true);
    await push(2);
    expect(shown(2)).toBe(false);
  });
});

describe('F2: the grant message is a page’s, and it does not get past the backoff', () => {
  test('from a content script it does nothing: no callback call, no request, nothing stored, however often it is sent', async () => {
    const app = application(() => {
      throw new Error('the hash server is down');
    });
    init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(1);
    const stored = JSON.stringify(env.storage);
    const requests = env.fetchCalls.length;

    const refused = (await env.ask(
      { type: 'pushto:call', v: 1, method: 'subscribe' },
      SENDERS.contentScript,
    )) as any;
    for (let i = 0; i < 50; i++) {
      env.dispatchMessage(GRANTED, SENDERS.contentScript);
      env.dispatchMessage(GRANTED, 'ext-test-id');
    }
    await settle();

    expect(refused.error.code).toBe('sender_not_allowed');
    expect(app.calls).toBe(1);
    expect(env.fetchCalls.length).toBe(requests);
    expect(JSON.stringify(env.storage)).toBe(stored);
  });

  test('from a page, while the callback is failing: it waits for the time the failure set, and the schedule is not moved', async () => {
    const app = application(() => {
      throw new Error('the hash server is down');
    });
    init({ identity: app.identity });
    await settle();
    const record = { ...failure() };
    expect(record.failures).toBe(1);

    for (let i = 0; i < 50; i++) {
      env.dispatchMessage(GRANTED, SENDERS.popup);
      await sleep(1);
    }
    await settle();

    expect(app.calls).toBe(1);
    expect(failure()).toEqual(record);

    // Once the time has come, the message registers.
    theTimeHasCome();
    app.answer = () => ({ id: 'alice' });
    env.dispatchMessage(GRANTED, SENDERS.popup);
    await settle();
    expect(app.calls).toBe(2);
    expect(registrations().length).toBe(1);
  });

  test('from a page, while the API is refusing: no request per message', async () => {
    env.identityRequired = true;
    const wrong = await userHash('not-the-secret', 'alice');
    const app = application(() => ({ id: 'alice', hash: wrong }));
    init({ identity: app.identity });
    await settle();
    expect(failure()).toMatchObject({ code: 'invalid_user_hash', failures: 1 });
    const requests = env.fetchCalls.length;

    for (let i = 0; i < 50; i++) {
      env.dispatchMessage(GRANTED, SENDERS.popup);
      await sleep(1);
    }
    await settle();

    expect(env.fetchCalls.length).toBe(requests);
    expect(app.calls).toBe(1);
  });

  test('permissions.onAdded does not wait, and neither do the explicit calls', async () => {
    const app = application(() => {
      throw new Error('down');
    });
    const pushTo = init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(1);

    env.grantNotifications();
    await settle();
    expect(app.calls).toBe(2);
    await rejection(pushTo.subscribe());
    expect(app.calls).toBe(3);
    await rejection(pushTo.identityChanged());
    expect(app.calls).toBe(4);
  });

  test('without the identity option the message from a page registers the remembered identity, as in 1.1.0', async () => {
    env.withoutNotificationsPermission();
    const pushTo = init();
    await pushTo.identify({ id: 'alice' });
    env.storage['pt_registrationError'] = {
      code: 'network_error',
      status: 0,
      at: Date.now(),
      failures: 1,
      retryAt: Date.now() + MINUTE,
    };

    env.grantNotifications({ fireEvent: false });
    env.dispatchMessage(GRANTED, SENDERS.popup);
    await settle();

    expect(registrations().map((c) => c.body.external_id)).toEqual(['alice']);
  });
});

describe('F6: the schedule of the automatic attempts', () => {
  test('attempts made before the time (a grant, subscribe(), identityChanged(), identify()) are recorded and do not move it', async () => {
    const app = application(() => {
      throw new Error('down');
    });
    const pushTo = init({ identity: app.identity });
    await settle();
    const first = { ...failure() };
    expect(first).toMatchObject({ failures: 1, retryAt: first.at + MINUTE });

    for (let i = 0; i < 5; i++) {
      env.grantNotifications();
      await settle();
      await rejection(pushTo.subscribe());
      await rejection(pushTo.identityChanged());
    }
    env.intercept = (call) =>
      call.path === '/v1/subscriptions'
        ? jsonResponse(503, {
            error: { code: 'service_unavailable', message: 'later' },
          })
        : undefined;
    await rejection(pushTo.identify({ id: 'alice' }));

    expect(app.calls).toBe(16);
    // The last attempt is what is reported; the schedule is the first one's.
    expect(failure()).toMatchObject({
      code: 'service_unavailable',
      status: 503,
      failures: 1,
      retryAt: first.retryAt,
    });
    expect(failure().at).toBeGreaterThanOrEqual(first.at);
    expect(env.alarms.get('pt-retry')).toEqual({ when: first.retryAt });

    // The attempt made at that time is the second in a row.
    env.intercept = undefined;
    theTimeHasCome();
    env.fireAlarm('pt-retry');
    await settle();
    expect(failure()).toMatchObject({
      code: 'identity_unavailable',
      failures: 2,
      retryAt: failure().at + 5 * MINUTE,
    });
  });

  test('without the identity option every failure in a row is counted, as before', async () => {
    env.intercept = (call) =>
      call.path === '/v1/subscriptions'
        ? jsonResponse(503, {
            error: { code: 'service_unavailable', message: 'later' },
          })
        : undefined;
    const pushTo = init();
    for (let i = 1; i <= 3; i++) {
      await rejection(pushTo.identify({ id: 'alice' }));
      expect(failure().failures).toBe(i);
    }
    expect('retryAt' in failure()).toBe(false);
  });

  test('a record that cannot be written to storage.local is kept in session storage: the workers that follow wait for its time, and the schedule goes on', async () => {
    // The profile has its anonymous id; then storage fills up.
    await PushNotificationStorage.getAnonymousId();
    env.storageFull = true;
    const app = application(() => {
      throw new Error('down');
    });
    let pushTo = init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(1);
    expect('pt_registrationError' in env.storage).toBe(false);
    const kept = env.session['pt_registrationError'];
    expect(kept).toEqual({
      code: 'identity_unavailable',
      status: 0,
      at: expect.any(Number),
      failures: 1,
      retryAt: kept.at + MINUTE,
    });
    expect(env.alarms.get('pt-retry')).toEqual({ when: kept.retryAt });
    expect(
      warnings.some((args) =>
        String(args[0]).includes(
          'could not store the failed registration attempt',
        ),
      ),
    ).toBe(true);
    expect((await pushTo.getState()).registrationError).toEqual({
      code: 'identity_unavailable',
      status: 0,
      at: new Date(kept.at).toISOString(),
      retryAt: new Date(kept.retryAt).toISOString(),
    });

    // Ten worker starts before that time: nobody is asked.
    for (let i = 0; i < 10; i++) {
      env.restartWorker();
      pushTo = init({ identity: app.identity });
      env.dispatchMessage(GRANTED, SENDERS.popup);
      await settle();
    }
    expect(app.calls).toBe(1);

    // The attempt at that time is the second in a row.
    theTimeHasCome();
    env.fireAlarm('pt-retry');
    await settle();
    expect(app.calls).toBe(2);
    expect(env.session['pt_registrationError']).toMatchObject({
      failures: 2,
      retryAt: env.session['pt_registrationError'].at + 5 * MINUTE,
    });

    // A success removes it, wherever it was kept.
    env.storageFull = false;
    app.answer = () => ({ id: 'alice' });
    expect((await pushTo.identityChanged()).status).toBe('registered');
    expect(env.session).toEqual({});
    expect('pt_registrationError' in env.storage).toBe(false);
    expect((await pushTo.getState()).registrationError).toBeUndefined();
  });

  test('a later record that can be written again replaces the copy in session storage', async () => {
    await PushNotificationStorage.getAnonymousId();
    env.storageFull = true;
    const app = application(() => {
      throw new Error('down');
    });
    const pushTo = init({ identity: app.identity });
    await settle();
    expect(env.session['pt_registrationError']).toBeDefined();

    env.storageFull = false;
    await rejection(pushTo.identityChanged());

    expect(env.session).toEqual({});
    expect(failure()).toMatchObject({ code: 'identity_unavailable' });
  });

  test('without chrome.storage.session it is kept in memory for the worker, and no alarm is set for it', async () => {
    await PushNotificationStorage.getAnonymousId();
    delete (globalThis as any).chrome.storage.session;
    env.storageFull = true;
    const app = application(() => {
      throw new Error('down');
    });
    const pushTo = init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(1);
    expect('pt_registrationError' in env.storage).toBe(false);
    // An alarm that finds no record would count every failure as the first.
    expect(env.alarms.has('pt-retry')).toBe(false);
    const state = await pushTo.getState();
    expect(state.registrationError).toMatchObject({
      code: 'identity_unavailable',
      status: 0,
    });
    expect(
      Date.parse(state.registrationError!.retryAt!) -
        Date.parse(state.registrationError!.at),
    ).toBe(MINUTE);

    // The automatic triggers of this worker wait: the page's word for a
    // grant, and a registration at startup when the SDK is constructed again.
    for (let i = 0; i < 5; i++) {
      env.dispatchMessage(GRANTED, SENDERS.popup);
      init({ identity: app.identity });
      await settle();
    }
    expect(app.calls).toBe(1);

    env.storageFull = false;
    app.answer = () => ({ id: 'alice' });
    const later = init({ identity: app.identity });
    expect((await later.identityChanged()).status).toBe('registered');
    expect((await later.getState()).registrationError).toBeUndefined();
  });
});

describe('S1: one failure of the callback is recorded once, whichever calls shared it', () => {
  test('identityChanged() plus an automatic trigger with a slow failing callback: one call, failures 1, next retry in 1 minute', async () => {
    const hash = await userHash(IDENTITY_SECRET, 'alice');
    const app = application(() => ({ id: 'alice', hash }));
    const pushTo = init({ identity: app.identity });
    await settle();
    expect(failure()).toBeUndefined();
    await push(1);

    app.answer = () =>
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('down')), 40),
      );
    const changed = rejection(pushTo.identityChanged());
    // A leftover alarm, a grant or the startup timer, during the ask.
    env.fireAlarm('pt-retry');
    env.grantNotifications();

    expect((await changed).code).toBe('identity_unavailable');
    await sleep(60);
    expect(app.calls).toBe(2);
    expect(failure()).toMatchObject({
      code: 'identity_unavailable',
      failures: 1,
      retryAt: failure().at + MINUTE,
    });
    expect(env.alarms.get('pt-retry')).toEqual({ when: failure().retryAt });
    expect('pt_registrationAttempt' in env.storage).toBe(false);
    expect(env.active.size).toBe(0);
    expect(
      warnings.filter((args) =>
        String(args[0]).includes('`identity` callback threw or rejected'),
      ).length,
    ).toBe(1);
  });

  test('identityChanged() at the top level of the worker, with the registration at startup: the same', async () => {
    const app = application(
      () =>
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('down')), 40),
        ),
    );
    const pushTo = init({ identity: app.identity });

    expect((await rejection(pushTo.identityChanged())).code).toBe(
      'identity_unavailable',
    );
    await sleep(60);

    expect(app.calls).toBe(1);
    expect(failure()).toMatchObject({
      failures: 1,
      retryAt: failure().at + MINUTE,
    });
  });

  test('the same overlap with a callback that answers: one call, one request', async () => {
    const app = application(() => ({ id: 'alice' }));
    const pushTo = init({ identity: app.identity });
    await settle();

    app.answer = async () => {
      await sleep(40);
      return { id: 'bob' };
    };
    const changed = pushTo.identityChanged();
    env.fireAlarm('pt-retry');
    env.grantNotifications();

    expect(await changed).toMatchObject({
      status: 'registered',
      externalId: 'bob',
    });
    await sleep(60);
    expect(app.calls).toBe(2);
    expect(registrations().map((c) => c.body.external_id)).toEqual([
      'alice',
      'bob',
    ]);
  });

  test('subscribe() joins the run of identityChanged(): one call, the opt-out ends, and both settle alike', async () => {
    const app = application(() => ({ id: 'alice' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    await pushTo.unsubscribe();
    const asked = deferred<IdentityAnswer>();
    app.answer = () => asked.promise;
    const calls = app.calls;

    const changed = pushTo.identityChanged();
    await sleep(5);
    const subscribed = pushTo.subscribe();
    await sleep(5);
    expect(app.calls).toBe(calls + 1);
    asked.resolve({ id: 'bob' });

    const result = await changed;
    expect(result).toMatchObject({ status: 'registered', externalId: 'bob' });
    expect(await subscribed).toEqual(result);
    expect('pt_optedOut' in env.storage).toBe(false);
    expect(app.calls).toBe(calls + 1);
  });

  test('identityChanged() never joins: made during a run of the same generation, it asks the callback itself', async () => {
    env.withoutNotificationsPermission();
    const first = deferred<IdentityAnswer>();
    const second = deferred<IdentityAnswer>();
    const answers = [first.promise, second.promise];
    const app = application(() => answers.shift()!);
    const pushTo = init({ identity: app.identity });
    await settle();
    env.grantNotifications();
    await sleep(5);
    expect(app.calls).toBe(1);

    const changed = pushTo.identityChanged();
    await sleep(5);
    expect(app.calls).toBe(2);
    // The earlier answer arrives last, and is dropped.
    second.resolve({ id: 'bob' });
    expect((await changed).externalId).toBe('bob');
    first.resolve({ id: 'alice' });
    await settle();

    expect(registrations().map((c) => c.body.external_id)).toEqual(['bob']);
    expect(env.storage['pt_identity']).toEqual({ id: 'bob' });
  });
});

describe('F8: what is read back from storage for a notification is checked again', () => {
  const PLANTED = [
    'chrome-extension://ext-test-id/options.html#reset-all',
    'chrome://settings/',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html,<script>1</script>',
    '/relative',
    42,
  ];
  for (const planted of PLANTED) {
    test(`a click target rewritten in storage to ${JSON.stringify(planted)} is not opened`, async () => {
      init();
      await push(11, { url: 'https://example.com/ok' });
      expect(shown(11)).toBe(true);

      // What a content script can do: chrome.storage.local is open to it.
      const entries = env.storage['pt_notifications'];
      entries['11'] = { ...entries['11'], url: planted };
      env.click('11');
      await settle();

      expect(env.tabsCreateCalls).toEqual([]);
      // The click is handled all the same.
      expect(shown(11)).toBe(false);
      expect(env.feedbackTypes(11)).toEqual(['delivered', 'clicked']);
    });
  }

  test('an entry that was not touched opens its URL', async () => {
    init();
    await push(12, { url: 'https://example.com/ok' });
    env.click('12');
    await settle();

    expect(env.tabsCreateCalls).toEqual([{ url: 'https://example.com/ok' }]);
    expect(env.feedbackTypes(12)).toEqual(['delivered', 'clicked', 'opened']);
  });

  test('fromStored holds the URL and the icon to the rules of a payload that has just arrived', () => {
    const entry = {
      v: 2,
      id: '7',
      notificationId: 7,
      title: 't',
      message: 'm',
      tag: 'news',
    };
    expect(
      fromStored({
        ...entry,
        url: 'https://example.com/a',
        icon: 'https://example.com/i.png',
      }),
    ).toEqual({
      ...entry,
      url: 'https://example.com/a',
      icon: 'https://example.com/i.png',
    } as any);
    for (const icon of [
      'http://example.com/i.png',
      'chrome-extension://ext-test-id/i.png',
      'data:image/png;base64,AAAA',
      7,
    ]) {
      expect(fromStored({ ...entry, url: 'chrome://settings/', icon })).toEqual(
        entry as any,
      );
    }
    // An entry of the backend before push-api: its icon was any text.
    const legacy = { v: 2, id: 'c-1', title: 't', message: 'm' };
    expect(
      fromStored({ ...legacy, icon: 'icons/a.png', url: 'ftp://x/y' }),
    ).toEqual({ ...legacy, icon: 'icons/a.png' } as any);
  });
});

describe('F14: the answer of the callback is read once, and only that copy is used', () => {
  test('an answer whose members answer differently the second time: what was checked is what is registered', async () => {
    env.identityRequired = true;
    const hash = await userHash(IDENTITY_SECRET, 'alice');
    let idReads = 0;
    let hashReads = 0;
    const answer = {
      get id() {
        return ++idReads === 1 ? 'alice' : 'mallory';
      },
      get hash() {
        return ++hashReads === 1 ? hash : undefined;
      },
    } as IdentityAnswer;
    const pushTo = init({ identity: () => answer });
    await settle();

    expect(idReads).toBe(1);
    expect(hashReads).toBe(1);
    expect(registrations().map((c) => c.body)).toMatchObject([
      { external_id: 'alice', user_hash: hash },
    ]);
    expect(env.storage['pt_identity']).toEqual({ id: 'alice', details: true });
    expect((await pushTo.getState()).status).toBe('on');
  });

  test('a Proxy sees each known member read once, and nothing else is taken from it', async () => {
    const reads: Record<string, number> = {};
    const user = {
      id: 'alice',
      email: 'alice@example.com',
      name: 'Alice Liddell',
      secret: 'not-a-field-of-user',
    };
    const proxy = new Proxy(user, {
      get(target, key, receiver) {
        if (typeof key === 'string' && key !== 'then') {
          reads[key] = (reads[key] ?? 0) + 1;
        }
        return Reflect.get(target, key, receiver);
      },
    });
    init({ identity: async () => proxy as any });
    await settle();

    expect(reads).toEqual({ id: 1, email: 1, name: 1 });
    expect(registrations()[0].body).toMatchObject({
      external_id: 'alice',
      email: 'alice@example.com',
      first_name: 'Alice',
      last_name: 'Liddell',
    });
    expect(JSON.stringify(registrations()[0].body)).not.toContain('secret');
  });

  test('a member that throws when it is read is a callback that failed, not a crash', async () => {
    const pushTo = init({
      identity: () =>
        ({
          id: 'alice',
          get hash(): string {
            throw new Error('boom');
          },
        }) as IdentityAnswer,
    });
    await settle();

    expect(env.fetchCalls).toEqual([]);
    expect((await rejection(pushTo.identityChanged())).details).toEqual({
      reason: 'error',
    });
  });
});

describe('N1: a hash that is neither left out nor a non-empty string is not an answer', () => {
  const BAD: [string, unknown][] = [
    ['a number', 123],
    ['null', null],
    ['an empty string', ''],
    ['whitespace', '   '],
    ['an object', { value: 'do-not-repeat-me' }],
  ];
  for (const [name, hash] of BAD) {
    test(`${name}: console.error, nothing sent or remembered, identity_unavailable (invalid_answer)`, async () => {
      const pushTo = init({
        identity: () => ({ id: 'alice', hash }) as IdentityAnswer,
      });
      await settle();

      expect(env.fetchCalls).toEqual([]);
      expect(env.storage['pt_identity']).toBeUndefined();
      expect(errors.length).toBe(1);
      expect(String(errors[0][0])).toContain('`hash`');
      expect(String(errors[0][0])).not.toContain('do-not-repeat-me');
      expect(failure()).toMatchObject({ code: 'identity_unavailable' });

      const error = await rejection(pushTo.identityChanged());
      expect(error).toBeInstanceOf(PushToApiError);
      expect(error).toMatchObject({
        status: 0,
        code: 'identity_unavailable',
        details: { reason: 'invalid_answer' },
      });
      expect(error.message).not.toContain('do-not-repeat-me');
      expect(env.fetchCalls).toEqual([]);
    });
  }

  test('an answer without a hash member stays valid, and so does one with a hash', async () => {
    init({ identity: () => ({ id: 'alice' }) });
    await settle();
    expect(registrations().map((c) => c.body.external_id)).toEqual(['alice']);
    expect('user_hash' in registrations()[0].body).toBe(false);

    env.restartWorker();
    const hash = await userHash(IDENTITY_SECRET, 'bob');
    const pushTo = init({ identity: () => ({ id: 'bob', hash }) });
    await pushTo.identityChanged();
    expect(registrations()[1].body).toMatchObject({
      external_id: 'bob',
      user_hash: hash,
    });
    expect(errors).toEqual([]);
  });

  test('a hash that is `undefined` is a hash that was left out: the id is registered, and no hash is sent or stored', async () => {
    // What an application whose identity verification is off writes.
    const user: { id: string; hash?: string; email?: string } = { id: 'alice' };
    const pushTo = init({
      identity: () => ({ id: user.id, hash: user.hash, email: user.email }),
    });
    await settle();

    expect(errors).toEqual([]);
    expect(registrations().length).toBe(1);
    expect(registrations()[0].body.external_id).toBe('alice');
    expect('user_hash' in registrations()[0].body).toBe(false);
    expect('email' in registrations()[0].body).toBe(false);
    // Only the id: nothing says there was more.
    expect(env.storage['pt_identity']).toEqual({ id: 'alice' });
    expect(env.session).toEqual({});
    expect('pt_registrationError' in env.storage).toBe(false);
    expect((await pushTo.getState()).status).toBe('on');
    expect((await pushTo.identityChanged()).status).toBe('unchanged');
  });

  test('with verification required, a hash that is `undefined` is refused by the API, not by the SDK', async () => {
    env.identityRequired = true;
    const pushTo = init({
      identity: () => ({ id: 'alice', hash: undefined }),
    });
    await settle();

    expect(errors).toEqual([]);
    expect(registrations().length).toBe(1);
    expect('user_hash' in registrations()[0].body).toBe(false);
    expect(failure()).toMatchObject({
      code: 'user_hash_required',
      status: 403,
    });
    expect(await rejection(pushTo.identityChanged())).toMatchObject({
      status: 403,
      code: 'user_hash_required',
    });
  });
});

describe('F12: the fields of a callback answer are stored nowhere', () => {
  const fields = async () => ({
    id: 'alice',
    hash: await userHash(IDENTITY_SECRET, 'alice'),
    email: 'alice@example.com',
    name: 'Alice Liddell',
    imageUrl: 'https://img.example/a.png',
    language: 'fr',
  });

  test('they are sent with the registration, and neither chrome.storage.session nor the worker’s memory keeps them', async () => {
    const user = await fields();
    const app = application(() => user);
    const pushTo = init({ identity: app.identity });
    await settle();

    expect(registrations()[0].body).toMatchObject({
      external_id: 'alice',
      user_hash: user.hash,
      email: user.email,
    });
    expect(env.session).toEqual({});
    expect((PushNotificationStorage as any).memoryDetails).toBeUndefined();
    // What a later reader needs: the id, and that there was more.
    expect(env.storage['pt_identity']).toEqual({ id: 'alice', details: true });
    expect(await PushNotificationStorage.getIdentity()).toEqual({
      id: 'alice',
      user: { id: 'alice' },
      detailsLost: true,
    });

    // The same through identityChanged() and subscribe().
    await pushTo.identityChanged();
    await pushTo.unsubscribe();
    await pushTo.subscribe();
    expect(env.session).toEqual({});
    const everything = JSON.stringify([env.storage, env.session]);
    for (const secret of [user.hash, user.email, 'Liddell', 'img.example']) {
      expect(everything).not.toContain(secret);
    }
  });

  test('where chrome.storage.session does not exist they are not kept in memory either', async () => {
    delete (globalThis as any).chrome.storage.session;
    const user = await fields();
    init({ identity: () => user });
    await settle();

    expect(registrations().length).toBe(1);
    expect((PushNotificationStorage as any).memoryDetails).toBeUndefined();
  });

  test('an explicit identify() keeps its fields for the session as in 1.1.0, and a callback answer after it removes them', async () => {
    const user = await fields();
    const app = application(() => user);
    const pushTo = init({ identity: app.identity });
    await settle();

    await pushTo.identify(user);
    expect(env.session['pt_identity']).toEqual({ user });
    expect(env.storage['pt_identity']).toEqual({ id: 'alice', details: true });

    expect((await pushTo.identityChanged()).status).toBe('unchanged');
    expect(env.session).toEqual({});
    expect(env.storage['pt_identity']).toEqual({ id: 'alice', details: true });
  });

  test('the change of user is still noticed: another id clears the screen, the same id does not', async () => {
    const user = await fields();
    const app = application(() => user);
    const pushTo = init({ identity: app.identity });
    await settle();
    await push(1);

    await pushTo.identityChanged();
    expect(shown(1)).toBe(true);

    env.restartBrowser();
    const restarted = init({ identity: app.identity });
    await settle();
    await restarted.identityChanged();
    expect(shown(1)).toBe(true);

    app.answer = () => ({ id: 'bob' });
    await restarted.identityChanged();
    expect(env.active.size).toBe(0);
    expect(env.storage['pt_identity']).toEqual({ id: 'bob' });
  });
});

describe('item 14: an automatic registration the worker does not live to finish is made again', () => {
  test('the worker stops while pushManager.subscribe() has not answered: an alarm is in place, and makes the next attempt', async () => {
    const app = application(() => ({ id: 'alice' }));
    env.pushSubscribeHangs = true;
    let pushTo = init({ identity: app.identity });
    await settle();

    // After the key read, before the registration.
    expect(env.fetchCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /v1/vapid-key',
    ]);
    expect(attempt()).toEqual({
      at: expect.any(Number),
      failures: 1,
      retryAt: attempt().at + MINUTE,
    });
    expect(env.alarms.get('pt-retry')).toEqual({ when: attempt().retryAt });
    // Nothing has failed.
    expect('pt_registrationError' in env.storage).toBe(false);
    const during = await pushTo.getState();
    expect(during.status).toBe('pending');
    expect(during.registrationError).toBeUndefined();

    // Chrome stops the worker. The next one, started by something else
    // before the time, leaves the attempt to the alarm.
    env.pushSubscribeHangs = false;
    env.restartWorker();
    pushTo = init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(1);
    expect(registrations().length).toBe(0);
    const between = await pushTo.getState();
    expect(between.status).toBe('pending');
    expect(between.registrationError).toBeUndefined();
    expect(env.alarms.has('pt-retry')).toBe(true);

    // The alarm, in a worker of its own.
    theTimeHasCome();
    env.restartWorker();
    pushTo = init({ identity: app.identity });
    env.fireAlarm('pt-retry');
    await settle();

    expect(app.calls).toBe(2);
    expect(registrations().map((c) => c.body.external_id)).toEqual(['alice']);
    expect('pt_registrationAttempt' in env.storage).toBe(false);
    expect('pt_registrationError' in env.storage).toBe(false);
    expect(env.alarms.has('pt-retry')).toBe(false);
    expect((await pushTo.getState()).status).toBe('on');
  });

  test('repeated interruptions back off like failures: 1 minute, 5 minutes, 30 minutes, then 6 hours', async () => {
    const app = application(() => ({ id: 'alice' }));
    env.pushSubscribeHangs = true;
    const waits = [MINUTE, 5 * MINUTE, 30 * MINUTE, 6 * HOUR, 6 * HOUR];
    for (const [index, wait] of waits.entries()) {
      theTimeHasCome();
      env.restartWorker();
      const pushTo = init({ identity: app.identity });
      env.fireAlarm('pt-retry');
      await settle();

      expect(app.calls).toBe(index + 1);
      expect(attempt()).toMatchObject({
        failures: index + 1,
        retryAt: attempt().at + wait,
      });
      expect(env.alarms.get('pt-retry')).toEqual({ when: attempt().retryAt });
      expect((await pushTo.getState()).registrationError).toBeUndefined();

      // A worker start before that time asks nobody.
      env.restartWorker();
      init({ identity: app.identity });
      await settle();
      expect(app.calls).toBe(index + 1);
      expect(attempt().failures).toBe(index + 1);
    }
  });

  test('an attempt that fails after one that was interrupted is the second in a row, and its failure replaces the entry', async () => {
    const app = application(() => ({ id: 'alice' }));
    env.pushSubscribeHangs = true;
    init({ identity: app.identity });
    await settle();
    expect(attempt().failures).toBe(1);

    env.pushSubscribeHangs = false;
    app.answer = () => {
      throw new Error('down');
    };
    theTimeHasCome();
    env.restartWorker();
    const pushTo = init({ identity: app.identity });
    await settle();

    expect('pt_registrationAttempt' in env.storage).toBe(false);
    expect(failure()).toEqual({
      code: 'identity_unavailable',
      status: 0,
      at: expect.any(Number),
      failures: 2,
      retryAt: failure().at + 5 * MINUTE,
    });
    expect(env.alarms.get('pt-retry')).toEqual({ when: failure().retryAt });
    expect((await pushTo.getState()).registrationError?.code).toBe(
      'identity_unavailable',
    );
  });

  test('a failed attempt, then one that is interrupted: the failure is still what getState() reports, with the time of the next attempt', async () => {
    const app = application(() => {
      throw new Error('down');
    });
    init({ identity: app.identity });
    await settle();
    expect(failure().failures).toBe(1);

    app.answer = () => ({ id: 'alice' });
    env.pushSubscribeHangs = true;
    theTimeHasCome();
    env.restartWorker();
    const pushTo = init({ identity: app.identity });
    await settle();

    expect(attempt()).toMatchObject({
      failures: 2,
      retryAt: attempt().at + 5 * MINUTE,
    });
    expect((await pushTo.getState()).registrationError).toMatchObject({
      code: 'identity_unavailable',
      retryAt: new Date(attempt().retryAt).toISOString(),
    });
  });

  test('a call of the application that succeeds after an interrupted attempt removes the entry and its alarm', async () => {
    const app = application(() => ({ id: 'alice' }));
    env.pushSubscribeHangs = true;
    init({ identity: app.identity });
    await settle();
    expect(attempt()).toBeDefined();

    env.pushSubscribeHangs = false;
    env.restartWorker();
    const pushTo = init({ identity: app.identity });
    expect((await pushTo.subscribe()).status).toBe('registered');

    expect('pt_registrationAttempt' in env.storage).toBe(false);
    expect(env.alarms.has('pt-retry')).toBe(false);
    // The next attempt in a row is the first again.
    env.storage['pt_registration'].registeredAt -= 25 * HOUR;
    env.pushSubscribeHangs = true;
    env.subscription = null;
    env.restartWorker();
    init({ identity: app.identity });
    await settle();
    expect(attempt().failures).toBe(1);
  });

  test('the entry holds three numbers and nothing of the user', async () => {
    const hash = await userHash(IDENTITY_SECRET, 'alice');
    env.pushSubscribeHangs = true;
    init({
      identity: () => ({ id: 'alice', hash, email: 'alice@example.com' }),
    });
    await settle();

    expect(Object.keys(attempt()).sort()).toEqual([
      'at',
      'failures',
      'retryAt',
    ]);
    for (const value of Object.values(attempt())) {
      expect(typeof value).toBe('number');
    }
  });

  test('an attempt that ends with nothing to retry removes its entry and its alarm', async () => {
    // Dropped for a later identity call.
    const asked = deferred<IdentityAnswer>();
    const app = application(() => asked.promise);
    const pushTo = init({ identity: app.identity });
    await settle();
    expect(attempt()).toBeDefined();
    expect(env.alarms.has('pt-retry')).toBe(true);
    await pushTo.identify({ id: 'bob' });
    asked.resolve({ id: 'alice' });
    await settle();
    expect('pt_registrationAttempt' in env.storage).toBe(false);
    expect(env.alarms.has('pt-retry')).toBe(false);

    // The permission went while the callback ran.
    env.restartWorker();
    env.storage['pt_registration'].registeredAt -= 25 * HOUR;
    const again = deferred<IdentityAnswer>();
    app.answer = () => again.promise;
    init({ identity: app.identity });
    await settle();
    expect(attempt()).toBeDefined();
    env.removeNotificationsPermission();
    await sleep(5);
    again.resolve({ id: 'bob' });
    await settle();
    expect('pt_registrationAttempt' in env.storage).toBe(false);
    expect(env.alarms.has('pt-retry')).toBe(false);
  });

  test('a grant before the time a failure set makes its attempt and leaves the schedule alone; the alarm for that time is set again', async () => {
    env.withoutNotificationsPermission();
    const retryAt = Date.now() + 30 * MINUTE;
    env.storage['pt_registrationError'] = {
      code: 'network_error',
      status: 0,
      at: Date.now(),
      failures: 3,
      retryAt,
    };
    const app = application(() => ({ id: 'alice' }));
    env.pushSubscribeHangs = true;
    init({ identity: app.identity });
    await settle();
    // The alarm is gone, as after an update of the extension.
    env.alarms.clear();

    env.grantNotifications();
    await settle();

    expect(app.calls).toBe(1);
    expect('pt_registrationAttempt' in env.storage).toBe(false);
    expect(env.storage['pt_registrationError'].failures).toBe(3);
    expect(env.alarms.get('pt-retry')).toEqual({ when: retryAt });
  });

  test('a worker start that waits for that time sets its alarm again, in case Chrome dropped it', async () => {
    const app = application(() => {
      throw new Error('down');
    });
    init({ identity: app.identity });
    await settle();
    const retryAt = failure().retryAt;
    // Chrome removes alarms when the extension is updated.
    env.alarms.clear();

    env.restartWorker();
    init({ identity: app.identity });
    await settle();

    expect(app.calls).toBe(1);
    expect(env.alarms.get('pt-retry')).toEqual({ when: retryAt });
  });

  test('two automatic triggers at once share one entry, and a success removes it', async () => {
    env.withoutNotificationsPermission();
    const asked = deferred<IdentityAnswer>();
    const app = application(() => asked.promise);
    const pushTo = init({ identity: app.identity });
    await settle();

    env.grantNotifications();
    env.dispatchMessage(GRANTED, SENDERS.popup);
    await sleep(5);
    expect(app.calls).toBe(1);
    expect(attempt().failures).toBe(1);
    asked.resolve({ id: 'alice' });
    await settle();

    expect(registrations().length).toBe(1);
    expect('pt_registrationAttempt' in env.storage).toBe(false);
    expect(env.alarms.has('pt-retry')).toBe(false);
    expect((await pushTo.getState()).status).toBe('on');
  });

  test('nothing of this without the identity option, with enabled: false, or in an instance that could not start', async () => {
    env.pushSubscribeHangs = true;
    const app = application(() => ({ id: 'alice' }));

    // Without the option: an explicit call that never ends leaves nothing.
    void init()
      .identify({ id: 'alice' })
      .catch(() => undefined);
    await settle();
    expect(env.fetchCalls.length).toBe(1);
    expect('pt_registrationAttempt' in env.storage).toBe(false);
    expect(env.alarms.size).toBe(0);

    for (const options of [
      { enabled: false, identity: app.identity },
      { apiBaseUrl: 'nope', identity: app.identity },
    ]) {
      env.restartWorker();
      const stored = JSON.stringify(env.storage);
      init(options);
      await settle();
      env.grantNotifications();
      env.fireAlarm('pt-retry');
      await settle();
      expect(JSON.stringify(env.storage)).toBe(stored);
      expect(env.alarms.size).toBe(0);
    }
    expect(app.calls).toBe(0);
  });

  test('an entry that cannot be stored costs nothing but the protection: the registration is made, and no alarm is left', async () => {
    const app = application(() => ({ id: 'alice' }));
    const set = (globalThis as any).chrome.storage.local.set;
    (globalThis as any).chrome.storage.local.set = async (items: object) => {
      if ('pt_registrationAttempt' in items) {
        throw new Error('QUOTA_BYTES quota exceeded');
      }
      return set(items);
    };
    const pushTo = init({ identity: app.identity });
    await settle();

    expect(registrations().length).toBe(1);
    expect(env.alarms.has('pt-retry')).toBe(false);
    expect((await pushTo.getState()).status).toBe('on');
    expect(IdentitySource.generation).toBeGreaterThan(0);
  });

  test('the alarm fires in the worker whose own attempt still hangs: it is set again for the next step, so a worker that stops then is still woken', async () => {
    const app = application(() => ({ id: 'alice' }));
    env.pushSubscribeHangs = true;
    let pushTo = init({ identity: app.identity });
    await settle();
    const first = { ...attempt() };
    expect(first.failures).toBe(1);
    expect(env.alarms.get('pt-retry')).toEqual({ when: first.retryAt });

    // Something keeps the worker alive (a popup that polls getState()), and
    // a minute later the alarm fires in it. It fires once: Chrome has
    // removed it.
    await pushTo.getState();
    theTimeHasCome();
    const fired = Date.now();
    env.fireAlarm('pt-retry');
    await settle();

    // The attempt of the alarm waits in the queue behind the one that
    // hangs: nobody was asked again, and the entry is the first attempt's.
    expect(app.calls).toBe(1);
    expect(env.subscribeCalls.length).toBe(1);
    expect(attempt()).toMatchObject({ at: first.at, failures: 1 });
    // The alarm is there again, a second step of the schedule away.
    const when = env.alarms.get('pt-retry')?.when ?? 0;
    expect(when).toBeGreaterThanOrEqual(fired + 5 * MINUTE);
    expect(when).toBeLessThanOrEqual(Date.now() + 5 * MINUTE);

    // Chrome stops the worker: the alarm is what is left to wake the next.
    env.restartWorker();
    expect(env.alarms.has('pt-retry')).toBe(true);

    // It does, and that attempt is the second in a row.
    pushTo = init({ identity: app.identity });
    env.fireAlarm('pt-retry');
    await settle();
    expect(app.calls).toBe(2);
    expect(attempt()).toMatchObject({
      failures: 2,
      retryAt: attempt().at + 5 * MINUTE,
    });
    expect(env.alarms.get('pt-retry')).toEqual({ when: attempt().retryAt });
    expect((await pushTo.getState()).registrationError).toBeUndefined();
  });

  test('the same alarm in a new worker (the attempt’s own worker has stopped) makes the next attempt and sets the alarm itself', async () => {
    const app = application(() => ({ id: 'alice' }));
    env.pushSubscribeHangs = true;
    init({ identity: app.identity });
    await settle();
    expect(attempt().failures).toBe(1);

    env.restartWorker();
    theTimeHasCome();
    init({ identity: app.identity });
    env.fireAlarm('pt-retry');
    await settle();

    expect(app.calls).toBe(2);
    expect(attempt()).toMatchObject({
      failures: 2,
      retryAt: attempt().at + 5 * MINUTE,
    });
    expect(env.alarms.get('pt-retry')).toEqual({ when: attempt().retryAt });
  });

  test('an alarm that fires in a worker whose attempt has ended is not set again', async () => {
    const app = application(() => ({ id: 'alice' }));
    init({ identity: app.identity });
    await settle();
    expect(registrations().length).toBe(1);
    expect('pt_registrationAttempt' in env.storage).toBe(false);

    // A stray alarm, as one left by an earlier build.
    env.alarms.set('pt-retry', { when: Date.now() });
    env.fireAlarm('pt-retry');
    await settle();

    expect(env.alarms.has('pt-retry')).toBe(false);
    expect(app.calls).toBe(1);
    expect(registrations().length).toBe(1);
  });
});

describe('subscribe() takes its turn in the queue when it is called, as the other calls do', () => {
  const VARIANTS = [
    { name: 'without the identity option', identity: false },
    { name: 'with the identity option', identity: true },
  ];

  /**
   * Registered for alice, and that registration over 24 hours old: the
   * subscribe() below registers again (with the identity option, it asks
   * the callback), so it has something to do in its turn.
   */
  async function registeredForAlice(identity: boolean) {
    let pushTo: PushNotifications;
    if (identity) {
      pushTo = init({
        identity: application(() => ({ id: 'alice' })).identity,
      });
      await settle();
    } else {
      pushTo = init();
      await pushTo.identify({ id: 'alice' });
    }
    expect(registrations().length).toBe(1);
    env.storage['pt_registration'].registeredAt -= 25 * HOUR;
    return pushTo;
  }

  for (const variant of VARIANTS) {
    test(`${variant.name}: subscribe(); unsubscribe(); in one tick ends opted out, and nothing is registered after the opt-out`, async () => {
      const pushTo = await registeredForAlice(variant.identity);

      const subscribed = pushTo.subscribe();
      const unsubscribed = pushTo.unsubscribe();
      await subscribed;
      await unsubscribed;
      await settle();

      const removal = env.fetchCalls.findIndex(
        (c) => c.method === 'DELETE' && c.path === '/v1/subscriptions',
      );
      expect(removal).toBeGreaterThanOrEqual(0);
      expect(
        env.fetchCalls
          .slice(removal)
          .filter((c) => c.method === 'POST' && c.path === '/v1/subscriptions'),
      ).toEqual([]);
      expect(env.storage['pt_optedOut']).toBe(true);
      expect(env.subscription).toBeNull();
      expect(await pushTo.getState()).toMatchObject({
        status: 'off',
        optedOut: true,
        subscribed: false,
        registered: false,
      });
      await push(1);
      expect(shown(1)).toBe(false);
    });

    test(`${variant.name}: unsubscribe(); subscribe(); in one tick ends opted in and registered`, async () => {
      const pushTo = await registeredForAlice(variant.identity);

      const unsubscribed = pushTo.unsubscribe();
      const subscribed = pushTo.subscribe();
      await unsubscribed;
      expect((await subscribed).status).toBe('registered');
      await settle();

      expect('pt_optedOut' in env.storage).toBe(false);
      expect(await pushTo.getState()).toMatchObject({
        status: 'on',
        optedOut: false,
        subscribed: true,
        registered: true,
        externalId: 'alice',
      });
      await push(1);
      expect(shown(1)).toBe(true);
    });
  }
});
