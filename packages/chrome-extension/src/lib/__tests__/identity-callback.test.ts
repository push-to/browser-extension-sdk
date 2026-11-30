/**
 * The `identity` option and `identityChanged()` (1.2.0): the SDK asks the
 * application who is signed in and registers by itself. What must hold
 * throughout: a push addressed to a previous user is never displayed, and
 * the hash never reaches `chrome.storage.local` or a log. Mocked environment
 * in ./test-env.ts; no network.
 *
 * Run: bun test src/lib/__tests__/identity-callback.test.ts
 * (run from packages/chrome-extension)
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { PushToApiError } from '../api-client';
import { IdentitySource } from '../identity-source';
import { PushNotificationStorage } from '../push-notification-storage';
import { PushNotifications } from '../pushto-chrome-extension';
import { RegisterSubscription } from '../register-subscription';
import { IdentityAnswer } from '../types';
import {
  API_BASE_URL,
  IDENTITY_SECRET,
  installMocks,
  jsonResponse,
  resetSingletons,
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
const onUnhandled = (reason: unknown) => unhandled.push(reason);

beforeEach(() => {
  env = installMocks();
  resetSingletons();
  warnings = [];
  errors = [];
  unhandled = [];
  console.warn = (...args: unknown[]) => warnings.push(args);
  console.error = (...args: unknown[]) => errors.push(args);
  process.on('unhandledRejection', onUnhandled);
});

afterEach(async () => {
  // Nothing an instance of this test scheduled may run in the next one.
  await sleep(5);
  console.warn = originalWarn;
  console.error = originalError;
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

/**
 * The application's side: who is signed in, and how often the SDK asked.
 * `answer` is what the callback does; replace it to sign in or out, or to
 * make it fail.
 */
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
const lastRegistration = () => registrations().slice(-1)[0]?.body;
const push = (notificationId: number) =>
  env.push({
    title: 't',
    body: 'b',
    notification_id: notificationId,
    data: {},
  });
const failure = () => env.storage['pt_registrationError'];
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const ANON = /^anon:[0-9a-f-]{36}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const hashOf = (id: string, secret = IDENTITY_SECRET) => userHash(secret, id);

/** Everything logged, errors with their message and details, as one string. */
function logged() {
  return [...warnings, ...errors]
    .flat()
    .map((arg) =>
      arg instanceof Error
        ? `${arg.name} ${arg.message} ${JSON.stringify((arg as any).details ?? null)}`
        : typeof arg === 'string'
          ? arg
          : JSON.stringify(arg),
    )
    .join('\n');
}

async function rejection(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    () => {
      throw new Error('resolved');
    },
    (reason) => reason,
  );
}

describe('no call from the application (T34-D 1)', () => {
  test('constructing with the option registers by itself: one callback call, after the worker script has run, and the request carries the hash', async () => {
    env.identityRequired = true;
    const hash = await hashOf('user-a');
    let calls = 0;

    const pushTo = init({
      identity: () => {
        calls++;
        // Declared below the constructor, as in a worker script: reading it
        // inside the constructor would throw.
        return signedIn();
      },
    });
    expect(calls).toBe(0);
    const signedIn = async () => ({ id: 'user-a', hash });
    await Promise.resolve();
    expect(calls).toBe(0);

    await settle();

    expect(calls).toBe(1);
    expect(registrations().length).toBe(1);
    expect(lastRegistration()).toMatchObject({
      external_id: 'user-a',
      user_hash: hash,
    });
    expect(await pushTo.getState()).toMatchObject({
      status: 'on',
      registered: true,
      externalId: 'user-a',
    });
    expect((await pushTo.getState()).deliveryBlocked).toBeUndefined();
    await push(1);
    expect(env.active.has('1')).toBe(true);
    expect(errors).toEqual([]);
  });

  test('an anonymous-only extension: `identity: () => null` and nothing else', async () => {
    const pushTo = init({ identity: () => null });
    await settle();

    expect(registrations().length).toBe(1);
    expect(lastRegistration().external_id).toMatch(ANON);
    expect((await pushTo.getState()).status).toBe('on');
  });
});

describe('steady state (T34-D 2)', () => {
  test('a worker start, and a browser restart, within 24 hours ask nobody and send nothing; after 24 hours one call and one registration, with the new hash', async () => {
    env.identityRequired = true;
    const hash = await hashOf('user-a');
    const app = application(() => ({ id: 'user-a', hash }));
    init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(1);
    env.fetchCalls.length = 0;

    env.restartWorker();
    init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(1);
    expect(env.fetchCalls).toEqual([]);

    // The hash is gone from session storage; nothing has to be sent.
    env.restartBrowser();
    const afterRestart = init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(1);
    expect(env.fetchCalls).toEqual([]);
    expect(env.session['pt_identity']).toBeUndefined();
    const state = await afterRestart.getState();
    expect(state.status).toBe('on');
    expect(state.deliveryBlocked).toBeUndefined();
    await push(2);
    expect(env.active.has('2')).toBe(true);

    // 24 hours later, and the secret was rotated meanwhile.
    env.storage['pt_registration'].registeredAt -= 25 * HOUR;
    env.identitySecret = 'rotated-secret';
    const rotated = await hashOf('user-a', 'rotated-secret');
    app.answer = () => ({ id: 'user-a', hash: rotated });
    env.restartWorker();
    init({ identity: app.identity });
    await settle();

    expect(app.calls).toBe(2);
    expect(registrations().length).toBe(1);
    expect(lastRegistration().user_hash).toBe(rotated);
    expect('pt_registrationError' in env.storage).toBe(false);
  });
});

describe('what the callback may return (T34-D 3)', () => {
  test('`null` registers the anonymous subscriber', async () => {
    const pushTo = init({ identity: async () => null });
    await settle();

    expect(lastRegistration().external_id).toBe(
      `anon:${env.storage['pt_anonymousId']}`,
    );
    expect(env.storage['pt_identity']).toEqual({});
    expect((await pushTo.getState()).status).toBe('on');
  });

  test('a plain value is accepted, and a numeric id that is a safe integer', async () => {
    init({ identity: () => ({ id: 'user-sync' }) });
    await settle();
    expect(lastRegistration().external_id).toBe('user-sync');

    env.restartWorker();
    const pushTo = init({ identity: () => ({ id: 7 }) });
    expect((await pushTo.identityChanged()).externalId).toBe('7');
    expect(lastRegistration().external_id).toBe('7');
  });

  const INVALID: [string, unknown][] = [
    ['undefined (a callback that forgot to return)', undefined],
    ['an object without an id', { hash: 'hash-without-an-id' }],
    ['an empty id', { id: '  ' }],
    ['a numeric id JavaScript has rounded', { id: 2 ** 53 }],
    ['a fractional id', { id: 1.5 }],
    ['a string', 'user-a'],
    ['false', false],
  ];
  for (const [name, answer] of INVALID) {
    test(`${name} is not an answer: console.error, nothing sent, identity_unavailable (invalid_answer)`, async () => {
      const pushTo = init({ identity: () => answer as IdentityAnswer });
      await settle();

      expect(env.fetchCalls).toEqual([]);
      expect(env.storage['pt_identity']).toBeUndefined();
      expect(errors.length).toBe(1);
      expect(String(errors[0][0])).toContain('`identity` callback must return');
      expect(await pushTo.getState()).toMatchObject({
        status: 'pending',
        registrationError: { code: 'identity_unavailable', status: 0 },
      });

      const error = await rejection(pushTo.identityChanged());
      expect(error).toBeInstanceOf(PushToApiError);
      expect(error).toMatchObject({
        status: 0,
        code: 'identity_unavailable',
        details: { reason: 'invalid_answer' },
      });
      expect(env.fetchCalls).toEqual([]);
      // What it returned is not repeated.
      expect(logged()).not.toContain('hash-without-an-id');
      expect(error.message).not.toContain('hash-without-an-id');
    });
  }
});

describe('a callback that fails (T34-D 4)', () => {
  const FAILING: [string, Identity, string, number][] = [
    [
      'throws',
      () => {
        throw new Error('no session yet');
      },
      'error',
      10_000,
    ],
    [
      'rejects',
      () => Promise.reject(new Error('the server did not answer')),
      'error',
      10_000,
    ],
    ['never settles', () => new Promise<never>(() => undefined), 'timeout', 20],
  ];
  for (const [name, identity, reason, timeoutMs] of FAILING) {
    test(`one that ${name}: the failure is recorded and \`pt-retry\` is set a minute later`, async () => {
      IdentitySource.timeoutMs = timeoutMs;
      const pushTo = init({ identity });
      await sleep(80);

      expect(env.fetchCalls).toEqual([]);
      expect(failure()).toEqual({
        code: 'identity_unavailable',
        status: 0,
        at: expect.any(Number),
        failures: 1,
        retryAt: failure().at + MINUTE,
      });
      expect(env.alarms.get('pt-retry')).toEqual({ when: failure().retryAt });
      expect((await pushTo.getState()).registrationError).toEqual({
        code: 'identity_unavailable',
        status: 0,
        at: expect.stringMatching(ISO),
        retryAt: new Date(failure().retryAt).toISOString(),
      });
      expect(warnings.length).toBe(1);
      expect(errors).toEqual([]);

      const error = await rejection(pushTo.identityChanged());
      expect(error).toMatchObject({
        code: 'identity_unavailable',
        details: { reason },
      });
    });
  }

  test('one that rejects with a value `String` cannot convert (no prototype) is identity_unavailable all the same; a string rejection stays readable', async () => {
    const app = application();
    const pushTo = init({ identity: app.identity });
    await settle();

    app.answer = () => Promise.reject(Object.create(null));
    const error = await rejection(pushTo.identityChanged());
    expect(error).toBeInstanceOf(PushToApiError);
    expect(error).toMatchObject({
      code: 'identity_unavailable',
      details: { reason: 'error' },
    });

    app.answer = () => Promise.reject('no session');
    const second = await rejection(pushTo.identityChanged());
    expect(second).toMatchObject({
      code: 'identity_unavailable',
      details: { reason: 'error' },
    });
    expect(second.message).toContain('no session');
  });

  test('later failures wait 5 minutes, 30 minutes, then 6 hours; a worker start before that time asks nobody, the alarm does; a success removes the record and the alarm', async () => {
    const app = application(() => {
      throw new Error('down');
    });
    init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(1);
    expect(failure().retryAt - failure().at).toBe(MINUTE);

    // A worker start before the time: the callback is left alone.
    env.restartWorker();
    init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(1);
    expect(failure().failures).toBe(1);

    const waits = [5 * MINUTE, 30 * MINUTE, 6 * HOUR, 6 * HOUR];
    for (const [index, wait] of waits.entries()) {
      // The alarm fires when its time has come.
      env.storage['pt_registrationError'].retryAt = Date.now() - 1;
      env.fireAlarm('pt-retry');
      await settle();
      expect(app.calls).toBe(index + 2);
      expect(failure().failures).toBe(index + 2);
      expect(failure().retryAt - failure().at).toBe(wait);
      expect(env.alarms.get('pt-retry')).toEqual({ when: failure().retryAt });
    }
    expect(env.fetchCalls).toEqual([]);

    app.answer = () => ({ id: 'user-a' });
    env.fireAlarm('pt-retry');
    await settle();

    expect(app.calls).toBe(6);
    expect(lastRegistration().external_id).toBe('user-a');
    expect('pt_registrationError' in env.storage).toBe(false);
    expect(env.alarms.has('pt-retry')).toBe(false);
  });

  test('without chrome.alarms the next attempt is made by the first worker start after that time', async () => {
    delete (globalThis as any).chrome.alarms;
    const app = application(() => Promise.reject(new Error('down')));
    init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(1);
    expect(failure().retryAt - failure().at).toBe(MINUTE);

    env.restartWorker();
    init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(1);

    env.storage['pt_registrationError'].retryAt = Date.now() - 1;
    app.answer = () => ({ id: 'user-a' });
    env.restartWorker();
    init({ identity: app.identity });
    await settle();

    expect(app.calls).toBe(2);
    expect(lastRegistration().external_id).toBe('user-a');
    expect('pt_registrationError' in env.storage).toBe(false);
  });

  test('a time further away than the schedule allows (the clock was set back) is not waited out', async () => {
    env.storage['pt_registrationError'] = {
      code: 'identity_unavailable',
      status: 0,
      at: Date.now() + 30 * 24 * HOUR,
      failures: 4,
      retryAt: Date.now() + 30 * 24 * HOUR + 6 * HOUR,
    };
    const app = application(() => ({ id: 'user-a' }));
    init({ identity: app.identity });
    await settle();

    expect(app.calls).toBe(1);
    expect(registrations().length).toBe(1);
  });

  test('a registration the API refuses is recorded with the next attempt too, and logged', async () => {
    env.intercept = (call) =>
      call.path === '/v1/subscriptions'
        ? jsonResponse(503, {
            error: { code: 'service_unavailable', message: 'later' },
          })
        : undefined;
    const pushTo = init({ identity: () => ({ id: 'user-a' }) });
    await settle();

    expect(failure()).toMatchObject({
      code: 'service_unavailable',
      status: 503,
      failures: 1,
    });
    expect(failure().retryAt - failure().at).toBe(MINUTE);
    expect(env.alarms.has('pt-retry')).toBe(true);
    expect(
      warnings.some((args) =>
        String(args[0]).includes('could not register by itself'),
      ),
    ).toBe(true);
    // The first registration has not succeeded: nothing is displayed yet.
    expect(await pushTo.getState()).toMatchObject({
      status: 'pending',
      deliveryBlocked: 'identity_change_pending',
    });
  });
});

describe('the first grant (T34-D 5)', () => {
  test('without the permission the callback is not called at startup; a grant through onAdded registers with the hash', async () => {
    env.identityRequired = true;
    env.withoutNotificationsPermission();
    const hash = await hashOf('user-a');
    const app = application(() => ({ id: 'user-a', hash }));
    const pushTo = init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(0);
    expect(env.fetchCalls).toEqual([]);
    expect(env.pushManagerCalls).toBe(0);
    expect((await pushTo.getState()).status).toBe('permission_required');

    env.grantNotifications();
    await settle();

    expect(app.calls).toBe(1);
    expect(registrations().length).toBe(1);
    expect(lastRegistration()).toMatchObject({
      external_id: 'user-a',
      user_hash: hash,
    });
    expect((await pushTo.getState()).status).toBe('on');
  });

  test('a grant through the page message registers with the hash too', async () => {
    env.identityRequired = true;
    env.withoutNotificationsPermission();
    const hash = await hashOf('user-a');
    const app = application(() => ({ id: 'user-a', hash }));
    init({ identity: app.identity });
    await settle();

    env.grantNotifications({ fireEvent: false });
    env.dispatchMessage({ type: 'pushto:permission-granted' });
    await settle();

    expect(app.calls).toBe(1);
    expect(registrations().map((c) => c.body.user_hash)).toEqual([hash]);
  });

  test('after a browser restart, the case 1.1.0 skipped: the grant asks the callback, and no request ever goes out with the id and without its hash', async () => {
    env.identityRequired = true;
    env.withoutNotificationsPermission();
    const hash = await hashOf('user-a');
    const app = application(() => ({ id: 'user-a', hash }));
    const first = init({ identity: app.identity });
    // The id is remembered with its fields, which the restart then loses.
    expect((await first.identityChanged()).status).toBe('permission_required');
    expect(env.storage['pt_identity']).toEqual({ id: 'user-a', details: true });
    env.restartBrowser();
    expect(env.session['pt_identity']).toBeUndefined();
    init({ identity: app.identity });
    await settle();
    expect(env.fetchCalls).toEqual([]);
    const callsBefore = app.calls;

    env.grantNotifications();
    await settle();

    expect(app.calls).toBe(callsBefore + 1);
    expect(registrations().length).toBe(1);
    for (const call of registrations()) {
      expect(call.body).toMatchObject({
        external_id: 'user-a',
        user_hash: hash,
      });
    }
  });

  test('onAdded and the message together: one callback call and one request', async () => {
    env.withoutNotificationsPermission();
    for (const answer of [
      () => ({ id: 'user-a' }),
      async () => {
        await sleep(5);
        return { id: 'user-a' };
      },
    ] as Identity[]) {
      env.restartWorker();
      env.withoutNotificationsPermission();
      await init().unsubscribe();
      delete env.storage['pt_optedOut'];
      env.fetchCalls.length = 0;
      const app = application(answer);
      init({ identity: app.identity });
      await settle();
      expect(app.calls).toBe(0);

      env.grantNotifications();
      env.dispatchMessage({ type: 'pushto:permission-granted' });
      await settle();

      expect(app.calls).toBe(1);
      expect(registrations().length).toBe(1);
    }
  });

  test('a grant does not wait for the time the last failure set', async () => {
    env.withoutNotificationsPermission();
    const app = application(() => ({ id: 'user-a' }));
    env.storage['pt_registrationError'] = {
      code: 'network_error',
      status: 0,
      at: Date.now(),
      failures: 3,
      retryAt: Date.now() + 30 * MINUTE,
    };
    init({ identity: app.identity });
    await settle();

    env.grantNotifications();
    await settle();

    expect(app.calls).toBe(1);
    expect(registrations().length).toBe(1);
    expect('pt_registrationError' in env.storage).toBe(false);
  });
});

describe('opted out (T34-D 6)', () => {
  test('the startup asks nobody; identityChanged() remembers the answer and resolves `unsubscribed`; subscribe() asks and registers', async () => {
    const app = application(() => ({ id: 'user-a' }));
    const first = init({ identity: app.identity });
    await settle();
    await first.unsubscribe();
    env.restartWorker();
    env.fetchCalls.length = 0;
    const calls = app.calls;

    const pushTo = init({ identity: app.identity });
    await settle();
    env.fireAlarm('pt-retry');
    await settle();
    expect(app.calls).toBe(calls);
    expect(env.fetchCalls).toEqual([]);

    app.answer = () => ({ id: 'user-b' });
    expect(await pushTo.identityChanged()).toEqual({
      status: 'unsubscribed',
      externalId: 'user-b',
    });
    expect(app.calls).toBe(calls + 1);
    expect(env.storage['pt_identity']).toEqual({ id: 'user-b' });
    expect(env.storage['pt_optedOut']).toBe(true);
    expect(env.fetchCalls).toEqual([]);
    expect((await pushTo.getState()).status).toBe('off');

    const result = await pushTo.subscribe();

    expect(result).toMatchObject({
      status: 'registered',
      externalId: 'user-b',
    });
    expect(app.calls).toBe(calls + 2);
    expect('pt_optedOut' in env.storage).toBe(false);
    expect(lastRegistration().external_id).toBe('user-b');
    expect((await pushTo.getState()).status).toBe('on');
  });

  test('subscribe() does not ask while a registration under 24 hours old covers the remembered identity', async () => {
    const app = application(() => ({ id: 'user-a' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    env.fetchCalls.length = 0;

    expect(await pushTo.subscribe()).toEqual({
      status: 'unchanged',
      externalId: 'user-a',
      userId: 42,
      endpointId: 7,
    });

    expect(app.calls).toBe(1);
    expect(env.fetchCalls).toEqual([]);
  });

  test('subscribe() with a failing callback rejects with identity_unavailable, schedules the next attempt, and the opt-out stays ended', async () => {
    const app = application(() => ({ id: 'user-a' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    await pushTo.unsubscribe();
    app.answer = () => {
      throw new Error('down');
    };

    const error = await rejection(pushTo.subscribe());

    expect(error).toMatchObject({
      code: 'identity_unavailable',
      details: { reason: 'error' },
    });
    expect('pt_optedOut' in env.storage).toBe(false);
    expect(failure()).toMatchObject({ code: 'identity_unavailable' });
    expect(env.alarms.has('pt-retry')).toBe(true);
  });
});

describe('identityChanged(): a sign-out, and a call that changes nothing (T34-D 7)', () => {
  test('from user A to signed out: nothing is displayed from the call on; the answer clears the screen and registers the anonymous subscriber', async () => {
    const hash = await hashOf('user-a');
    const app = application(() => ({ id: 'user-a', hash }));
    const pushTo = init({ identity: app.identity });
    await settle();
    await push(1);
    expect(env.active.has('1')).toBe(true);

    const answer = deferred<IdentityAnswer>();
    app.answer = () => answer.promise;
    const changed = pushTo.identityChanged();
    // Dispatched in the same task as the call: already held back.
    await push(2);

    expect(env.active.has('2')).toBe(false);
    expect(env.storage['pt_identity']).toEqual({
      id: 'user-a',
      details: true,
      pending: true,
    });
    expect(await pushTo.getState()).toMatchObject({
      status: 'pending',
      deliveryBlocked: 'identity_change_pending',
      registered: true,
    });
    // What user A was shown stays until the answer says who is there now.
    expect(env.active.has('1')).toBe(true);
    await push(3);
    expect(env.active.has('3')).toBe(false);

    answer.resolve(null);
    const result = await changed;

    expect(result.status).toBe('registered');
    expect(result.externalId).toBe(`anon:${env.storage['pt_anonymousId']}`);
    expect(env.active.size).toBe(0);
    expect(env.storage['pt_identity']).toEqual({});
    expect(env.session['pt_identity']).toBeUndefined();
    expect(lastRegistration().external_id).toMatch(ANON);
    expect(await pushTo.getState()).toMatchObject({ status: 'on' });
    await push(4);
    expect(env.active.has('4')).toBe(true);
  });

  test('from A to A: nothing is cleared and nothing is sent (`unchanged`), also after a browser restart', async () => {
    const hash = await hashOf('user-a');
    const app = application(() => ({ id: 'user-a', hash }));
    const pushTo = init({ identity: app.identity });
    await settle();
    await push(1);
    env.fetchCalls.length = 0;

    expect(await pushTo.identityChanged()).toEqual({
      status: 'unchanged',
      externalId: 'user-a',
      userId: 42,
      endpointId: 7,
    });

    expect(env.fetchCalls).toEqual([]);
    expect(env.active.has('1')).toBe(true);
    // The mark is gone although the id and the fields did not change.
    expect(env.storage['pt_identity']).toEqual({ id: 'user-a', details: true });
    expect((await pushTo.getState()).deliveryBlocked).toBeUndefined();

    env.restartBrowser();
    const afterRestart = init({ identity: app.identity });
    await settle();
    expect((await afterRestart.identityChanged()).status).toBe('unchanged');

    expect(env.fetchCalls).toEqual([]);
    expect(env.active.has('1')).toBe(true);
    expect(env.storage['pt_identity']).toEqual({ id: 'user-a', details: true });
    await push(2);
    expect(env.active.has('2')).toBe(true);
  });

  test('the gate closes with the call itself, also while the mark waits behind a registration in flight', async () => {
    const app = application(() => ({ id: 'user-a' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    // A slow registration holds the queue.
    const slow = deferred<undefined>();
    env.intercept = async (call) => {
      if (call.path === '/v1/subscriptions') {
        await slow.promise;
      }
      return undefined;
    };
    env.storage['pt_registration'].registeredAt -= 25 * HOUR;
    const refresh = pushTo.identify({ id: 'user-a' });
    await sleep(5);

    const changed = pushTo.identityChanged();
    await push(5);

    expect(env.active.has('5')).toBe(false);
    // The mark does not wait for the queue either: it is stored already.
    expect(env.storage['pt_identity']).toEqual({
      id: 'user-a',
      pending: true,
    });
    slow.resolve(undefined);
    await refresh;
    expect((await changed).status).toBe('unchanged');
    await push(6);
    expect(env.active.has('6')).toBe(true);
  });

  test('without the permission it remembers the answer and resolves `permission_required`', async () => {
    env.withoutNotificationsPermission();
    const pushTo = init({ identity: () => ({ id: 'user-a' }) });

    expect(await pushTo.identityChanged()).toEqual({
      status: 'permission_required',
      externalId: 'user-a',
    });

    expect(env.storage['pt_identity']).toEqual({ id: 'user-a' });
    expect(env.fetchCalls).toEqual([]);
  });
});

describe('identityChanged() with a failing callback (T34-D 8)', () => {
  test('the mark stays and pushes are held, the screen is cleared, the call rejects, and the startup asks again once the time has come', async () => {
    const hash = await hashOf('user-a');
    const app = application(() => ({ id: 'user-a', hash }));
    const pushTo = init({ identity: app.identity });
    await settle();
    await push(1);
    expect(env.active.has('1')).toBe(true);
    app.answer = () => {
      throw new Error('the session endpoint is down');
    };

    const error = await rejection(pushTo.identityChanged());

    expect(error).toBeInstanceOf(PushToApiError);
    expect(error).toMatchObject({
      status: 0,
      code: 'identity_unavailable',
      details: { reason: 'error' },
    });
    // Who is at this browser is not known: fail closed.
    expect(env.active.size).toBe(0);
    expect(env.storage['pt_identity']).toEqual({
      id: 'user-a',
      details: true,
      pending: true,
    });
    await push(2);
    expect(env.active.has('2')).toBe(false);
    expect(await pushTo.getState()).toMatchObject({
      status: 'pending',
      deliveryBlocked: 'identity_change_pending',
      registrationError: { code: 'identity_unavailable' },
    });
    expect(failure().retryAt - failure().at).toBe(MINUTE);
    expect(env.alarms.get('pt-retry')).toEqual({ when: failure().retryAt });
    const calls = app.calls;

    // A new worker before the time: nobody is asked, and the gate holds.
    env.restartWorker();
    init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(calls);
    await push(3);
    expect(env.active.has('3')).toBe(false);

    // After it: the startup asks, and user A is confirmed.
    env.storage['pt_registrationError'].retryAt = Date.now() - 1;
    app.answer = () => ({ id: 'user-a', hash });
    env.restartWorker();
    const later = init({ identity: app.identity });
    await settle();

    expect(app.calls).toBe(calls + 1);
    expect(env.storage['pt_identity']).toEqual({ id: 'user-a', details: true });
    expect('pt_registrationError' in env.storage).toBe(false);
    expect((await later.getState()).status).toBe('on');
    await push(4);
    expect(env.active.has('4')).toBe(true);
  });

  test('a failing callback at startup clears the screen while a change is waiting for its answer, and not otherwise', async () => {
    const app = application(() => ({ id: 'user-a' }));
    init({ identity: app.identity });
    await settle();
    await push(1);
    app.answer = () => Promise.reject(new Error('down'));

    // The 24-hour refresh fails: user A is still the one registered.
    env.storage['pt_registration'].registeredAt -= 25 * HOUR;
    env.restartWorker();
    const pushTo = init({ identity: app.identity });
    await settle();
    expect(env.active.has('1')).toBe(true);
    expect(await pushTo.getState()).toMatchObject({
      status: 'on',
      registrationError: { code: 'identity_unavailable' },
    });
    expect((await pushTo.getState()).deliveryBlocked).toBeUndefined();

    // A change was asked for by an earlier worker and never answered.
    env.storage['pt_identity'] = { id: 'user-a', pending: true };
    env.fireAlarm('pt-retry');
    await settle();
    expect(env.active.size).toBe(0);
    expect(env.storage['pt_identity'].pending).toBe(true);
  });

  test('identify() and reset() remove the mark a failed identityChanged() left', async () => {
    const app = application(() => ({ id: 'user-a' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    app.answer = () => {
      throw new Error('down');
    };
    await rejection(pushTo.identityChanged());
    expect(env.storage['pt_identity'].pending).toBe(true);

    // The same user, so nothing but the mark changes.
    expect((await pushTo.identify({ id: 'user-a' })).status).toBe('unchanged');

    expect(env.storage['pt_identity']).toEqual({ id: 'user-a' });
    expect((await pushTo.getState()).deliveryBlocked).toBeUndefined();
    await push(1);
    expect(env.active.has('1')).toBe(true);

    await rejection(pushTo.identityChanged());
    expect(env.storage['pt_identity'].pending).toBe(true);
    await pushTo.reset();
    expect(env.storage['pt_identity']).toEqual({});
  });
});

describe('the mark in pt_identity (design risk R4)', () => {
  test('getIdentity carries it, replaceIdentity writes the key again to remove it, and the gate reads it', async () => {
    await init().identify({ id: 'user-a' });
    expect(await PushNotificationStorage.deliveryBlock()).toBeUndefined();

    PushNotificationStorage.identityChangeStarted();
    await PushNotificationStorage.markIdentityPending();

    expect(env.storage['pt_identity']).toEqual({ id: 'user-a', pending: true });
    expect(await PushNotificationStorage.getIdentity()).toEqual({
      id: 'user-a',
      user: { id: 'user-a' },
      detailsLost: false,
      pending: true,
    });
    // The registration still covers user A: the mark alone closes the gate.
    expect(await PushNotificationStorage.deliveryBlock()).toBe(
      'identity_change_pending',
    );

    const previous = await PushNotificationStorage.replaceIdentity({
      id: 'user-a',
    });

    expect(previous?.id).toBe('user-a');
    expect(env.storage['pt_identity']).toEqual({ id: 'user-a' });
    expect(
      (await PushNotificationStorage.getIdentity())?.pending,
    ).toBeUndefined();
    expect(await PushNotificationStorage.deliveryBlock()).toBeUndefined();
  });

  test('on a browser that never had an identity the mark holds pushes back all the same', async () => {
    await init().reset();
    delete env.storage['pt_identity'];
    expect(await PushNotificationStorage.deliveryBlock()).toBeUndefined();

    PushNotificationStorage.identityChangeStarted();
    await PushNotificationStorage.markIdentityPending();

    expect(env.storage['pt_identity']).toEqual({ pending: true });
    expect(await PushNotificationStorage.deliveryBlock()).toBe(
      'identity_change_pending',
    );
  });

  test('a mark that cannot be stored is held in memory: the gate stays closed in this worker until an identity is remembered again', async () => {
    const app = application(() => ({ id: 'user-a' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    const answer = deferred<IdentityAnswer>();
    app.answer = () => answer.promise;
    env.storageSetError = 'QUOTA_BYTES quota exceeded';

    const changed = pushTo.identityChanged();
    await sleep(5);

    expect(env.storage['pt_identity']).toEqual({ id: 'user-a' });
    expect(
      warnings.some((args) =>
        String(args[0]).includes(
          'could not store that the identity is changing',
        ),
      ),
    ).toBe(true);
    await push(1);
    expect(env.active.has('1')).toBe(false);
    expect((await pushTo.getState()).deliveryBlocked).toBe(
      'identity_change_pending',
    );

    answer.resolve({ id: 'user-a' });
    expect((await changed).status).toBe('unchanged');
    await push(2);
    expect(env.active.has('2')).toBe(true);
  });

  test('the hash is not copied when the mark is written', async () => {
    const hash = await hashOf('user-a');
    const pushTo = init({ identity: () => ({ id: 'user-a', hash }) });
    await settle();
    env.storage['pt_identity'].hash = 'left-by-a-bug';

    PushNotificationStorage.identityChangeStarted();
    await PushNotificationStorage.markIdentityPending();

    expect(env.storage['pt_identity']).toEqual({
      id: 'user-a',
      details: true,
      pending: true,
    });
    await pushTo.identityChanged();
  });
});

describe('stale answers (T34-D 9, design risk R3)', () => {
  test('reset() while the callback is asked for user A: A is dropped, the browser is anonymous, and identityChanged() settles like reset()', async () => {
    const app = application(() => ({ id: 'user-a' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    const answer = deferred<IdentityAnswer>();
    app.answer = () => answer.promise;

    const changed = pushTo.identityChanged();
    await sleep(5);
    const reset = pushTo.reset();
    const resetResult = await reset;
    expect(resetResult.status).toBe('registered');
    const sent = registrations().length;

    answer.resolve({ id: 'user-a' });

    expect(await changed).toEqual(resetResult);
    await settle();
    expect(registrations().length).toBe(sent);
    expect(lastRegistration().external_id).toMatch(ANON);
    expect(env.storage['pt_identity']).toEqual({});
    expect(await pushTo.getState()).toMatchObject({
      status: 'on',
      externalId: `anon:${env.storage['pt_anonymousId']}`,
    });
  });

  test('identify(B) during the ask at startup for user A: B wins', async () => {
    const answer = deferred<IdentityAnswer>();
    const app = application(() => answer.promise);
    const pushTo = init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(1);

    expect((await pushTo.identify({ id: 'user-b' })).status).toBe('registered');
    answer.resolve({ id: 'user-a' });
    await settle();

    expect(registrations().map((c) => c.body.external_id)).toEqual(['user-b']);
    expect(env.storage['pt_identity']).toEqual({ id: 'user-b' });
    expect((await pushTo.getState()).externalId).toBe('user-b');
  });

  test('constructing again with a new callback: the new one is used, and the answer the old one was asked for is dropped', async () => {
    const old = deferred<IdentityAnswer>();
    const oldApp = application(() => old.promise);
    init({ identity: oldApp.identity });
    await settle();
    expect(oldApp.calls).toBe(1);

    const newApp = application(() => ({ id: 'user-new' }));
    const pushTo = init({ identity: newApp.identity });
    await settle();
    expect(newApp.calls).toBe(1);
    old.resolve({ id: 'user-old' });
    await settle();

    expect(oldApp.calls).toBe(1);
    expect(registrations().map((c) => c.body.external_id)).toEqual([
      'user-new',
    ]);
    expect(env.storage['pt_identity']).toEqual({ id: 'user-new' });
    expect((await pushTo.getState()).externalId).toBe('user-new');
  });

  test('an instance that another construction replaced does not register at startup', async () => {
    const oldApp = application(() => ({ id: 'user-old' }));
    const newApp = application(() => ({ id: 'user-new' }));
    init({ identity: oldApp.identity });
    init({ identity: newApp.identity });
    await settle();

    expect(oldApp.calls).toBe(0);
    expect(newApp.calls).toBe(1);
    expect(registrations().map((c) => c.body.external_id)).toEqual([
      'user-new',
    ]);
  });

  test('two identityChanged() calls: the first answer is dropped whenever it arrives, and both settle like the second', async () => {
    for (const firstAnswersFirst of [true, false]) {
      // Another pair of users each time round, so that both are new.
      const userA = `user-a-${firstAnswersFirst}`;
      const userB = `user-b-${firstAnswersFirst}`;
      env.restartWorker();
      const app = application(() => null);
      const pushTo = init({ identity: app.identity });
      await settle();
      env.fetchCalls.length = 0;
      const first = deferred<IdentityAnswer>();
      const second = deferred<IdentityAnswer>();
      const answers = [first.promise, second.promise];
      app.answer = () => answers.shift()!;

      const calls = app.calls;

      const one = pushTo.identityChanged();
      await sleep(5);
      const two = pushTo.identityChanged();
      await sleep(5);
      // Never joined: each call asked the callback itself.
      expect(app.calls).toBe(calls + 2);
      if (firstAnswersFirst) {
        first.resolve({ id: userA });
        await sleep(5);
        second.resolve({ id: userB });
      } else {
        second.resolve({ id: userB });
        await sleep(5);
        first.resolve({ id: userA });
      }

      const [resultOne, resultTwo] = await Promise.all([one, two]);
      await settle();
      expect(resultTwo).toMatchObject({
        status: 'registered',
        externalId: userB,
      });
      expect(resultOne).toEqual(resultTwo);
      expect(registrations().map((c) => c.body.external_id)).toEqual([userB]);
      expect(env.storage['pt_identity']).toEqual({ id: userB });
    }
  });

  test('a failure of the callback is dropped like an answer when a later identity call was made', async () => {
    const app = application(() => ({ id: 'user-a' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    const answer = deferred<IdentityAnswer>();
    app.answer = () => answer.promise;

    const changed = pushTo.identityChanged();
    await sleep(5);
    const identified = await pushTo.identify({ id: 'user-b' });
    answer.reject(new Error('too late to matter'));

    expect(await changed).toEqual(identified);
    await settle();
    expect('pt_registrationError' in env.storage).toBe(false);
    expect(env.storage['pt_identity']).toEqual({ id: 'user-b' });
  });

  test('constructed again with no call after it: the dropped identityChanged() rejects (superseded)', async () => {
    const answer = deferred<IdentityAnswer>();
    const first = init({ identity: () => answer.promise });
    const changed = first.identityChanged();
    await sleep(5);

    init();
    answer.resolve({ id: 'user-a' });

    expect(await rejection(changed)).toMatchObject({
      code: 'identity_unavailable',
      details: { reason: 'superseded' },
    });
    expect(env.fetchCalls).toEqual([]);
    // Nobody answered the change: the gate stays closed until identify/reset.
    expect(env.storage['pt_identity']).toEqual({ pending: true });
  });

  test('every identity call raises the generation before its first await; a call that is refused for its arguments, and the other methods, do not', async () => {
    const app = application(() => ({ id: 'user-a' }));
    const pushTo = init({ identity: app.identity });
    await settle();

    const raises: [string, () => Promise<unknown>][] = [
      ['identify', () => pushTo.identify({ id: 'user-a' })],
      ['reset', () => pushTo.reset()],
      ['registerPushSubscription', () => pushTo.registerPushSubscription()],
      ['identityChanged', () => pushTo.identityChanged()],
    ];
    for (const [name, call] of raises) {
      const before = IdentitySource.generation;
      const promise = call();
      // Synchronously: no microtask has run since the call.
      expect(`${name} ${IdentitySource.generation}`).toBe(
        `${name} ${before + 1}`,
      );
      await promise;
    }

    const before = IdentitySource.generation;
    init({ identity: app.identity });
    expect(IdentitySource.generation).toBe(before + 1);
    await settle();

    const leaves: [string, () => Promise<unknown>][] = [
      ['identify without an id', () => pushTo.identify({} as any)],
      ['an unsafe id', () => pushTo.registerPushSubscription({ id: 1.5 })],
      ['subscribe', () => pushTo.subscribe()],
      ['getState', () => pushTo.getState()],
      ['unsubscribe', () => pushTo.unsubscribe()],
    ];
    for (const [name, call] of leaves) {
      const generation = IdentitySource.generation;
      await call().catch(() => undefined);
      expect(`${name} ${IdentitySource.generation}`).toBe(
        `${name} ${generation}`,
      );
    }
  });

  test('an answer is compared with the generation inside the queue: an identity call made while the apply step waits its turn still drops it', async () => {
    const app = application(() => ({ id: 'user-a' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    // The queue is held by a slow registration when the answer arrives.
    const slow = deferred<undefined>();
    env.intercept = async (call) => {
      if (
        call.path === '/v1/subscriptions' &&
        call.body.external_id === 'user-b'
      ) {
        await slow.promise;
      }
      return undefined;
    };
    const identifiedB = pushTo.identify({ id: 'user-b' });
    await sleep(5);
    app.answer = () => ({ id: 'user-c' });
    const changed = pushTo.identityChanged();
    await sleep(5);
    // The answer for C is in, and its apply step is queued behind B's
    // registration. Now the application signs out.
    const reset = pushTo.reset();
    slow.resolve(undefined);

    await identifiedB;
    const resetResult = await reset;
    expect(await changed).toEqual(resetResult);
    expect(registrations().map((c) => c.body.external_id)).toEqual([
      'user-a',
      'user-b',
      resetResult.externalId,
    ]);
    expect(env.storage['pt_identity']).toEqual({});
  });
});

describe('the callback runs outside the queue; the opt-out and the permission are read inside it', () => {
  test('a slow callback does not hold up unsubscribe(), and its answer then respects the opt-out', async () => {
    const app = application(() => ({ id: 'user-a' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    const answer = deferred<IdentityAnswer>();
    app.answer = () => answer.promise;
    env.fetchCalls.length = 0;

    const changed = pushTo.identityChanged();
    await sleep(5);
    // Resolves while the callback has not answered.
    await pushTo.unsubscribe();
    expect(await pushTo.getState()).toMatchObject({ status: 'off' });
    answer.resolve({ id: 'user-b' });

    expect(await changed).toEqual({
      status: 'unsubscribed',
      externalId: 'user-b',
    });
    expect(registrations()).toEqual([]);
    expect(env.storage['pt_identity']).toEqual({ id: 'user-b' });
  });

  test('a permission removed while the callback ran: `permission_required`, and pushManager is not touched', async () => {
    const app = application(() => ({ id: 'user-a' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    const answer = deferred<IdentityAnswer>();
    app.answer = () => answer.promise;
    env.fetchCalls.length = 0;

    const changed = pushTo.identityChanged();
    await sleep(5);
    env.removeNotificationsPermission();
    await sleep(5);
    const pushManagerCalls = env.pushManagerCalls;
    answer.resolve({ id: 'user-b' });

    expect(await changed).toEqual({
      status: 'permission_required',
      externalId: 'user-b',
    });
    expect(env.pushManagerCalls).toBe(pushManagerCalls);
    expect(registrations()).toEqual([]);
  });

  test('an opt-out made while the startup asked: nothing is registered', async () => {
    const answer = deferred<IdentityAnswer>();
    const app = application(() => answer.promise);
    const pushTo = init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(1);

    await pushTo.unsubscribe();
    answer.resolve({ id: 'user-a' });
    await settle();

    expect(registrations()).toEqual([]);
    expect(env.storage['pt_optedOut']).toBe(true);
  });
});

describe('healing (T34-D 10)', () => {
  test('a 403 on a callback answer is tried again later through the callback, and a corrected hash succeeds', async () => {
    env.identityRequired = true;
    const hash = await hashOf('user-a');
    const app = application(() => ({ id: 'user-a', hash: 'outdated' }));
    const pushTo = init({ identity: app.identity });
    await settle();

    expect(failure()).toMatchObject({
      code: 'invalid_user_hash',
      status: 403,
      failures: 1,
    });
    expect(failure().retryAt - failure().at).toBe(MINUTE);
    expect(env.alarms.get('pt-retry')).toEqual({ when: failure().retryAt });
    expect(await pushTo.getState()).toMatchObject({
      status: 'pending',
      deliveryBlocked: 'identity_change_pending',
    });

    app.answer = () => ({ id: 'user-a', hash });
    env.fireAlarm('pt-retry');
    await settle();

    expect(app.calls).toBe(2);
    expect(lastRegistration().user_hash).toBe(hash);
    expect('pt_registrationError' in env.storage).toBe(false);
    expect(env.alarms.has('pt-retry')).toBe(false);
    expect((await pushTo.getState()).status).toBe('on');
  });

  test('a 403 on an explicit identify() is tried again later through the callback too', async () => {
    env.identityRequired = true;
    const hash = await hashOf('user-a');
    const app = application(() => null);
    const pushTo = init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(1);

    await expect(
      pushTo.identify({ id: 'user-a', hash: 'outdated' }),
    ).rejects.toMatchObject({ status: 403, code: 'invalid_user_hash' });
    expect(failure().retryAt - failure().at).toBe(MINUTE);
    expect(env.alarms.get('pt-retry')).toEqual({ when: failure().retryAt });
    expect((await pushTo.getState()).registrationError?.retryAt).toMatch(ISO);

    app.answer = () => ({ id: 'user-a', hash });
    env.fireAlarm('pt-retry');
    await settle();

    expect(app.calls).toBe(2);
    expect(lastRegistration()).toMatchObject({
      external_id: 'user-a',
      user_hash: hash,
    });
    expect('pt_registrationError' in env.storage).toBe(false);
    expect((await pushTo.getState()).status).toBe('on');
  });
});

describe('without the option, as in 1.1.0 (T34-D 11)', () => {
  test('identityChanged() rejects with a TypeError and changes nothing', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-a' });
    const storage = JSON.stringify(env.storage);
    const generation = IdentitySource.generation;
    env.fetchCalls.length = 0;

    const error = await rejection(pushTo.identityChanged());

    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe(
      'identityChanged() needs the identity option; without it call identify(user) or reset().',
    );
    expect(JSON.stringify(env.storage)).toBe(storage);
    expect(IdentitySource.generation).toBe(generation);
    expect(env.fetchCalls).toEqual([]);
    await push(1);
    expect(env.active.has('1')).toBe(true);
  });

  test('no registration at construction, no listener for the alarm, and a failure leaves no retry time and no alarm', async () => {
    const pushTo = init();
    await settle();
    expect(env.fetchCalls).toEqual([]);
    expect(env.storage).toEqual({});
    // The one of the auto-dismiss, as before.
    expect(env.alarmsOnAlarm.listeners.length).toBe(1);

    env.intercept = (call) =>
      call.path === '/v1/subscriptions'
        ? jsonResponse(503, {
            error: { code: 'service_unavailable', message: 'later' },
          })
        : undefined;
    await rejection(pushTo.identify({ id: 'user-a' }));

    expect(Object.keys(failure()).sort()).toEqual([
      'at',
      'code',
      'failures',
      'status',
    ]);
    expect(env.alarms.size).toBe(0);
    expect((await pushTo.getState()).registrationError).toEqual({
      code: 'service_unavailable',
      status: 503,
      at: expect.stringMatching(ISO),
    });

    // Nothing retries by itself: not a worker start, not an alarm.
    env.intercept = undefined;
    env.fetchCalls.length = 0;
    env.restartWorker();
    const restarted = init();
    await settle();
    env.fireAlarm('pt-retry');
    await settle();
    expect(env.fetchCalls).toEqual([]);
    expect((await restarted.getState()).registrationError).toBeDefined();
  });

  test('the grant registers the remembered identity, and skips one whose fields the browser restart lost, as in 1.1.0', async () => {
    env.withoutNotificationsPermission();
    const hash = await hashOf('user-a');
    await init().identify({ id: 'user-a', hash });
    env.restartBrowser();
    init();

    env.grantNotifications();
    await settle();

    expect(env.fetchCalls).toEqual([]);
  });

  test('a retry time left by a build that had the option is not reported, and its alarm is removed when it fires', async () => {
    const app = application(() => {
      throw new Error('down');
    });
    init({ identity: app.identity });
    await settle();
    expect(env.alarms.has('pt-retry')).toBe(true);
    expect(env.alarmsOnAlarm.listeners.length).toBe(2);

    // The same worker, constructed again without the option.
    const pushTo = init();
    expect((await pushTo.getState()).registrationError).toEqual({
      code: 'identity_unavailable',
      status: 0,
      at: expect.stringMatching(ISO),
    });
    env.fireAlarm('pt-retry');
    await settle();

    expect(app.calls).toBe(1);
    expect(env.alarms.has('pt-retry')).toBe(false);
    expect(env.fetchCalls).toEqual([]);
  });
});

describe('the hash stays out of chrome.storage.local and out of the logs (T34-D 12)', () => {
  test('through a registration, a refusal, a sign-out, a failing callback and an invalid answer', async () => {
    env.identityRequired = true;
    const hashA = await hashOf('user-a');
    const hashB = await hashOf('user-b');
    const outdated = 'c0ffee'.repeat(10) + 'beef';
    const secrets = [hashA, hashB, outdated];
    const nowhere = () => {
      const local = JSON.stringify(env.storage);
      const log = logged();
      for (const secret of secrets) {
        expect(local).not.toContain(secret);
        expect(log).not.toContain(secret);
      }
    };

    const app = application(() => ({
      id: 'user-a',
      hash: hashA,
      email: 'a@example.com',
    }));
    const pushTo = init({ identity: app.identity });
    await settle();
    expect(lastRegistration().user_hash).toBe(hashA);
    // An answer's fields are kept nowhere, session storage included.
    expect(env.session).toEqual({});
    nowhere();

    // A refused registration, by the callback's answer and by identify().
    app.answer = () => ({ id: 'user-b', hash: outdated });
    await rejection(pushTo.identityChanged());
    await rejection(pushTo.identify({ id: 'user-b', hash: outdated }));
    env.fireAlarm('pt-retry');
    await settle();
    expect(failure().code).toBe('invalid_user_hash');
    nowhere();

    // An answer that is not one, and holds a hash.
    app.answer = () => ({ hash: hashB }) as any;
    await rejection(pushTo.identityChanged());
    expect(errors.length).toBe(1);
    nowhere();

    // A callback that fails, then a timeout.
    app.answer = () => Promise.reject(new Error('the server answered 500'));
    await rejection(pushTo.identityChanged());
    IdentitySource.timeoutMs = 10;
    app.answer = () => new Promise<never>(() => undefined);
    await rejection(pushTo.identityChanged());
    await rejection(pushTo.subscribe());
    nowhere();

    // The mark, a correct answer, a browser restart, a sign-out.
    app.answer = () => ({ id: 'user-b', hash: hashB });
    expect((await pushTo.identityChanged()).status).toBe('registered');
    expect(env.session).toEqual({});
    nowhere();
    env.restartBrowser();
    const restarted = init({ identity: app.identity });
    await settle();
    app.answer = () => null;
    await restarted.identityChanged();
    nowhere();

    expect(warnings.length).toBeGreaterThan(3);
    expect(Object.keys(env.storage).sort()).toEqual([
      'pt_anonymousId',
      'pt_identity',
      'pt_registration',
      'pt_vapidKey',
    ]);
  });
});

describe('the other modes (T34-D 13)', () => {
  test('`enabled: false` with the option: the callback is never called by the SDK itself; identityChanged() calls it, remembers the answer, resolves `disabled`, and nothing is sent', async () => {
    const info = console.info;
    console.info = () => undefined;
    try {
      env.withoutNotificationsPermission();
      const hash = await hashOf('user-a');
      const app = application(() => ({ id: 'user-a', hash }));
      const pushTo = init({ enabled: false, identity: app.identity });
      await settle();
      env.grantNotifications();
      env.dispatchMessage({ type: 'pushto:permission-granted' });
      env.fireAlarm('pt-retry');
      await settle();
      expect((await pushTo.subscribe()).status).toBe('disabled');
      expect(app.calls).toBe(0);

      expect(await pushTo.identityChanged()).toEqual({
        status: 'disabled',
        externalId: 'user-a',
      });

      expect(app.calls).toBe(1);
      expect(env.storage['pt_identity']).toEqual({
        id: 'user-a',
        details: true,
      });
      // The id is remembered; the hash is not kept anywhere.
      expect(env.session).toEqual({});
      expect((await pushTo.getState()).externalId).toBe('user-a');

      // A failing callback rejects the call; nothing is recorded or retried.
      app.answer = () => {
        throw new Error('down');
      };
      expect(await rejection(pushTo.identityChanged())).toMatchObject({
        code: 'identity_unavailable',
      });
      expect('pt_registrationError' in env.storage).toBe(false);
      expect(env.alarms.size).toBe(0);
      expect(env.storage['pt_identity'].pending).toBe(true);

      expect(env.fetchCalls).toEqual([]);
      expect(env.subscribeCalls).toEqual([]);
    } finally {
      console.info = info;
    }
  });

  test('an instance that could not start, with the option: the callback is never called', async () => {
    const app = application(() => ({ id: 'user-a' }));
    const pushTo = init({ apiBaseUrl: 'nope', identity: app.identity });
    await settle();
    env.grantNotifications();
    env.fireAlarm('pt-retry');
    await settle();

    expect(await rejection(pushTo.identityChanged())).toMatchObject({
      status: 0,
      code: 'configuration_error',
    });
    expect(await rejection(pushTo.subscribe())).toMatchObject({
      code: 'configuration_error',
    });
    expect(app.calls).toBe(0);
    expect(env.fetchCalls).toEqual([]);
    expect(env.storage).toEqual({});
    expect(errors.length).toBe(1);
  });
});

describe('subscribe() joins the registration that is under way: one callback call for one "turn on"', () => {
  const GRANTED = { type: 'pushto:permission-granted' };

  /** A worker that holds no permission yet, and a user who is signed in. */
  async function beforeTheGrant() {
    env.withoutNotificationsPermission();
    const user = { id: 'user-a', hash: await hashOf('user-a') };
    const app = application(() => user);
    const pushTo = init({ identity: app.identity });
    await settle();
    // Not asked without the permission.
    expect(app.calls).toBe(0);
    return { app, pushTo, user };
  }

  test('the grant, then subscribe(): the callback is asked once and one registration is made', async () => {
    const { app, pushTo, user } = await beforeTheGrant();

    env.grantNotifications({ fireEvent: false });
    env.dispatchMessage(GRANTED);
    const result = await pushTo.subscribe();
    await settle();

    expect(result).toMatchObject({
      status: 'registered',
      externalId: 'user-a',
    });
    expect(app.calls).toBe(1);
    expect(registrations().map((c) => c.body)).toMatchObject([
      { external_id: 'user-a', user_hash: user.hash },
    ]);
    expect((await pushTo.getState()).status).toBe('on');
  });

  test('the grant reported twice, then subscribe() twice: still one call and one registration', async () => {
    const { app, pushTo } = await beforeTheGrant();

    env.grantNotifications();
    env.dispatchMessage(GRANTED);
    const results = await Promise.all([pushTo.subscribe(), pushTo.subscribe()]);
    await settle();

    expect(results.map((r) => r.status)).toEqual(['registered', 'registered']);
    expect(results[0]).toEqual(results[1]);
    expect(app.calls).toBe(1);
    expect(registrations().length).toBe(1);
  });

  test('subscribe() first, then the grant is reported: the automatic registration joins it', async () => {
    const { app, pushTo } = await beforeTheGrant();

    env.grantNotifications({ fireEvent: false });
    const subscribed = pushTo.subscribe();
    // The step of `subscribe()` is in the queue before the grant arrives.
    await Promise.resolve();
    await Promise.resolve();
    env.dispatchMessage(GRANTED);
    const result = await subscribed;
    await settle();

    expect(result.status).toBe('registered');
    expect(app.calls).toBe(1);
    expect(registrations().length).toBe(1);
  });

  test('opted out: the grant registers nothing, subscribe() ends the opt-out and makes the one registration', async () => {
    const user = { id: 'user-a', hash: await hashOf('user-a') };
    const app = application(() => user);
    const pushTo = init({ identity: app.identity });
    await settle();
    await pushTo.unsubscribe();
    env.removeNotificationsPermission();
    await settle();
    const callsBefore = app.calls;
    const registeredBefore = registrations().length;

    // The grant alone: the user is opted out, the callback is not asked.
    env.grantNotifications();
    env.dispatchMessage(GRANTED);
    const result = await pushTo.subscribe();
    await settle();

    // Never `unsubscribed`: this is the call that ends the opt-out.
    expect(result).toMatchObject({
      status: 'registered',
      externalId: 'user-a',
    });
    expect(app.calls).toBe(callsBefore + 1);
    expect(registrations().length).toBe(registeredBefore + 1);
    expect(await pushTo.getState()).toMatchObject({
      status: 'on',
      optedOut: false,
    });
  });

  test('a run that began to apply its answer while the user was opted out is not joined', async () => {
    const user = { id: 'user-a', hash: await hashOf('user-a') };
    const app = application(() => user);
    const pushTo = init({ identity: app.identity });
    await settle();
    await pushTo.unsubscribe();
    const callsBefore = app.calls;
    const registeredBefore = registrations().length;

    // The state the queue leaves when the answer of an automatic
    // registration was applied just before `subscribe()` had its turn: the
    // run read the opt-out and answers `unsubscribed`.
    (RegisterSubscription as any).syncing = {
      generation: IdentitySource.generation,
      applying: true,
      result: Promise.resolve({ status: 'unsubscribed', externalId: 'user-a' }),
    };
    const result = await pushTo.subscribe();

    expect(result.status).toBe('registered');
    expect(app.calls).toBe(callsBefore + 1);
    expect(registrations().length).toBe(registeredBefore + 1);
    expect((await pushTo.getState()).optedOut).toBe(false);
  });

  for (const fails of [false, true]) {
    test(`a run says when it begins to apply its answer: the callback ${fails ? 'fails' : 'answers'}`, async () => {
      env.withoutNotificationsPermission();
      const asked = deferred<IdentityAnswer>();
      init({ identity: () => asked.promise });
      await settle();
      env.grantNotifications({ fireEvent: false });
      env.dispatchMessage(GRANTED);
      await sleep(5);

      const run = (RegisterSubscription as any).syncing;
      expect(run).toMatchObject({
        generation: IdentitySource.generation,
        applying: false,
      });
      if (fails) {
        asked.reject(new Error('down'));
      } else {
        asked.resolve(null);
      }
      await settle();
      expect(run.applying).toBe(true);
      // And it is no longer the run to join.
      expect((RegisterSubscription as any).syncing).toBeUndefined();
    });
  }

  test('a run that has not begun to apply its answer is joined, and one from before an identity call is not', async () => {
    const app = application(() => ({ id: 'user-a' }));
    const pushTo = init({ identity: app.identity });
    await settle();
    await pushTo.unsubscribe();
    const callsBefore = app.calls;
    const joined = { status: 'registered', externalId: 'user-a', userId: 1 };

    (RegisterSubscription as any).syncing = {
      generation: IdentitySource.generation,
      applying: false,
      result: Promise.resolve(joined),
    };
    expect(await pushTo.subscribe()).toEqual(joined as any);
    expect(app.calls).toBe(callsBefore);

    // Asked in an earlier generation: its answer will be dropped.
    await pushTo.unsubscribe();
    (RegisterSubscription as any).syncing = {
      generation: IdentitySource.generation - 1,
      applying: false,
      result: Promise.resolve(joined),
    };
    expect((await pushTo.subscribe()).status).toBe('registered');
    expect(app.calls).toBe(callsBefore + 1);
  });

  test('the callback of the joined run fails: subscribe() rejects with identity_unavailable, and the failure is recorded once', async () => {
    const { app, pushTo } = await beforeTheGrant();
    const asked = deferred<IdentityAnswer>();
    app.answer = () => asked.promise;

    env.grantNotifications({ fireEvent: false });
    env.dispatchMessage(GRANTED);
    await sleep(5);
    expect(app.calls).toBe(1);
    const subscribed = rejection(pushTo.subscribe());
    asked.reject(new Error('the session server is down'));

    const error = await subscribed;
    await settle();
    expect(error).toBeInstanceOf(PushToApiError);
    expect(error.status).toBe(0);
    expect(error.code).toBe('identity_unavailable');
    expect(error.details).toEqual({ reason: 'error' });
    // One call, one failure: the next attempt is a minute away, not five.
    expect(app.calls).toBe(1);
    expect(failure()).toMatchObject({
      code: 'identity_unavailable',
      failures: 1,
      retryAt: failure().at + MINUTE,
    });
    expect(env.alarms.get('pt-retry')).toEqual({ when: failure().retryAt });
    expect(registrations().length).toBe(0);
    expect((await pushTo.getState()).optedOut).toBe(false);
  });

  test('the callback failed before subscribe() had its turn: subscribe() asks again, whatever the backoff', async () => {
    const { app, pushTo } = await beforeTheGrant();
    app.answer = () => {
      throw new Error('the session server is down');
    };
    env.grantNotifications({ fireEvent: false });
    env.dispatchMessage(GRANTED);
    await settle();
    expect(app.calls).toBe(1);
    expect(failure().failures).toBe(1);

    app.answer = () => ({ id: 'user-a' });
    expect((await pushTo.subscribe()).status).toBe('registered');
    expect(app.calls).toBe(2);
    expect('pt_registrationError' in env.storage).toBe(false);
  });

  test('identityChanged() during the joined run: its answer is dropped and subscribe() settles like identityChanged()', async () => {
    const { app, pushTo } = await beforeTheGrant();
    const forA = deferred<IdentityAnswer>();
    app.answer = () => forA.promise;

    env.grantNotifications({ fireEvent: false });
    env.dispatchMessage(GRANTED);
    await sleep(5);
    const subscribed = pushTo.subscribe();
    await sleep(5);
    expect(app.calls).toBe(1);

    // The user switched account while user A's hash was being fetched.
    const userB = { id: 'user-b', hash: await hashOf('user-b') };
    app.answer = () => userB;
    const changed = pushTo.identityChanged();
    forA.resolve({ id: 'user-a', hash: await hashOf('user-a') });

    const [fromSubscribe, fromChange] = await Promise.all([
      subscribed,
      changed,
    ]);
    await settle();
    expect(fromChange).toMatchObject({
      status: 'registered',
      externalId: 'user-b',
    });
    expect(fromSubscribe).toEqual(fromChange);
    // User A was never registered or remembered.
    expect(registrations().map((c) => c.body.external_id)).toEqual(['user-b']);
    expect(env.storage['pt_identity']).toMatchObject({ id: 'user-b' });
    expect(app.calls).toBe(2);
  });

  test('identify() during the joined run wins the same way', async () => {
    const { app, pushTo } = await beforeTheGrant();
    const forA = deferred<IdentityAnswer>();
    app.answer = () => forA.promise;

    env.grantNotifications({ fireEvent: false });
    env.dispatchMessage(GRANTED);
    await sleep(5);
    const subscribed = pushTo.subscribe();
    await sleep(5);
    const identified = pushTo.identify({ id: 'user-b' });
    forA.resolve({ id: 'user-a' });

    expect(await subscribed).toEqual(await identified);
    await settle();
    expect(registrations().map((c) => c.body.external_id)).toEqual(['user-b']);
    expect(app.calls).toBe(1);
  });
});
