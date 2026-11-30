/**
 * `enabled: false` (1.2.0): the SDK sends no request to the Push To API, not
 * at construction, not from any method, not for a push, a click or a
 * permission grant. What is local still happens: the identity is remembered,
 * the delivery gate holds, an opt-out is kept. Mocked environment in
 * ./test-env.ts; no network.
 *
 * Run: bun test src/lib/__tests__/disabled.test.ts
 * (run from packages/chrome-extension)
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ApiClient, PushToApiError } from '../api-client';
import { PushNotifications } from '../pushto-chrome-extension';
import {
  API_BASE_URL,
  IDENTITY_SECRET,
  installMocks,
  resetSingletons,
  sleep,
  TestEnv,
  userHash,
} from './test-env';

let env: TestEnv;
let warnings: unknown[][];
let errors: unknown[][];
let infos: unknown[][];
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
  infos = [];
  unhandled = [];
  console.warn = (...args: unknown[]) => warnings.push(args);
  console.error = (...args: unknown[]) => errors.push(args);
  console.info = (...args: unknown[]) => infos.push(args);
  process.on('unhandledRejection', onUnhandled);
});

afterEach(() => {
  console.warn = originalWarn;
  console.error = originalError;
  console.info = originalInfo;
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
  expect(errors).toEqual([]);
});

function init(options: Record<string, unknown> = {}) {
  return new (PushNotifications as any)({
    apiKey: 'browser-key',
    apiBaseUrl: API_BASE_URL,
    ...options,
  }) as PushNotifications;
}

const disabled = (options: Record<string, unknown> = {}) =>
  init({ enabled: false, ...options });

const push = (notificationId: number, data: object = {}) =>
  env.push({ title: 't', body: 'b', notification_id: notificationId, data });

const ANON = /^anon:[0-9a-f-]{36}$/;

/** The worker of an enabled build registers `user`, then is terminated. */
async function registeredByAnEnabledRun(user?: { id: string; hash?: string }) {
  const sdk = init();
  const result = user ? await sdk.identify(user) : await sdk.reset();
  expect(result.status).toBe('registered');
  env.restartWorker();
  env.fetchCalls.length = 0;
  env.subscribeCalls.length = 0;
}

describe('no request to the API (T34-B 1)', () => {
  test('from construction to a browser restart: every method, a grant, a push, a click, a close and an auto-dismiss', async () => {
    const hash = await userHash(IDENTITY_SECRET, 'user-1');
    let sdk = disabled();

    // Nobody was ever identified, so nothing holds a push back.
    await push(1, {
      auto_dismiss: { behavior: 'timed', dismiss_time_ms: 60_000 },
    });
    await push(2);
    await push(3, { url: 'https://example.com/three' });
    expect([...env.active.keys()]).toEqual(['1', '2', '3']);
    env.click('3');
    env.userClose('2');
    env.fireAlarm('pt-dismiss:1');
    await sleep(20);
    expect(env.active.size).toBe(0);
    expect(env.tabsCreateCalls).toEqual([{ url: 'https://example.com/three' }]);

    const everyMethod = async () => {
      await sdk.identify({ id: 'user-1', hash, email: 'jane@example.com' });
      await sdk.reset();
      await sdk.registerPushSubscription({ id: 'user-2' });
      await sdk.subscribe();
      await sdk.getState();
      const error = await sdk.sendTestNotification().catch((e) => e);
      expect(error).toBeInstanceOf(PushToApiError);
      expect(error).toMatchObject({ status: 0, code: 'disabled' });
      await sdk.unsubscribe();
      await sdk.subscribe();
    };
    await everyMethod();

    // A grant, both ways the worker learns of it.
    env.removeNotificationsPermission();
    await sleep(5);
    await everyMethod();
    env.grantNotifications();
    env.dispatchMessage({ type: 'pushto:permission-granted' });
    await sleep(20);
    await push(4);

    env.restartWorker();
    sdk = disabled();
    await everyMethod();
    await push(5);
    env.click('5');

    env.restartBrowser();
    sdk = disabled();
    await everyMethod();
    await push(6);
    await sleep(20);

    expect(env.fetchCalls).toEqual([]);
    expect(env.subscribeCalls).toEqual([]);
  });

  test('the test notification is refused before the browser is asked for anything', async () => {
    const sdk = disabled();

    const error = await sdk.sendTestNotification().catch((e) => e);

    expect(error).toMatchObject({
      name: 'PushToApiError',
      status: 0,
      code: 'disabled',
    });
    expect(error.message).toContain('enabled: false');
    expect(env.pushManagerCalls).toBe(0);
    expect(env.fetchCalls).toEqual([]);
  });
});

describe('what a registration call resolves to (T34-B 2)', () => {
  test('`disabled`, with the external id asked for', async () => {
    const sdk = disabled();

    expect(await sdk.identify({ id: 'user-1' })).toEqual({
      status: 'disabled',
      externalId: 'user-1',
    });
    expect(await sdk.registerPushSubscription({ id: 7 })).toEqual({
      status: 'disabled',
      externalId: '7',
    });
    expect(await sdk.subscribe()).toEqual({
      status: 'disabled',
      externalId: '7',
    });
    const reset = await sdk.reset();
    expect(reset.status).toBe('disabled');
    expect(reset.externalId).toMatch(ANON);
    expect(reset.externalId).toBe(`anon:${env.storage['pt_anonymousId']}`);
    expect(await sdk.registerPushSubscription()).toEqual(reset);
    expect(env.pushManagerCalls).toBe(0);
  });

  test('`disabled` after unsubscribe() and without the permission too', async () => {
    env.withoutNotificationsPermission();
    const sdk = disabled();
    await sdk.unsubscribe();

    expect((await sdk.identify({ id: 'user-1' })).status).toBe('disabled');
    expect((await sdk.reset()).status).toBe('disabled');
    // identify / reset do not end an opt-out here either.
    expect(env.storage['pt_optedOut']).toBe(true);
  });

  test('the TypeErrors for a bad id are the ones of 1.1.0, and nothing is remembered', async () => {
    const sdk = disabled();
    const enabledSdkErrors: string[] = [];
    const calls = (target: PushNotifications) => [
      () => target.identify({} as any),
      () => target.identify({ id: '  ' }),
      () => target.identify({ id: 1.5 }),
      () => target.identify({ id: 2 ** 53 }),
      () => target.registerPushSubscription({ id: Number.NaN }),
    ];

    const messages: string[] = [];
    for (const call of calls(sdk)) {
      const error = await call().catch((e) => e);
      expect(error).toBeInstanceOf(TypeError);
      messages.push(error.message);
    }
    expect(env.storage['pt_identity']).toBeUndefined();

    const enabledSdk = init();
    for (const call of calls(enabledSdk)) {
      enabledSdkErrors.push((await call().catch((e) => e)).message);
    }
    expect(messages).toEqual(enabledSdkErrors);
    expect(env.fetchCalls).toEqual([]);
  });
});

describe('storage (T34-B 3)', () => {
  test('the id in storage.local, the hash in session storage only, no registration or VAPID cache, an anonymous id', async () => {
    const hash = await userHash(IDENTITY_SECRET, 'user-1');
    const sdk = disabled();

    await sdk.identify({ id: 'user-1', hash, email: 'jane@example.com' });
    await sdk.subscribe();
    await sdk.getState();
    await sdk.sendTestNotification().catch(() => undefined);

    expect(env.storage['pt_identity']).toEqual({ id: 'user-1', details: true });
    expect(JSON.stringify(env.session['pt_identity'])).toContain(hash);
    expect(JSON.stringify(env.storage)).not.toContain(hash);
    expect(JSON.stringify(env.storage)).not.toContain('jane@example.com');
    expect(env.storage['pt_anonymousId']).toMatch(/^[0-9a-f-]{36}$/);
    expect('pt_registration' in env.storage).toBe(false);
    expect('pt_vapidKey' in env.storage).toBe(false);
    expect('pt_registrationError' in env.storage).toBe(false);

    await sdk.unsubscribe();
    await sdk.reset();
    expect(Object.keys(env.storage).sort()).toEqual([
      'pt_anonymousId',
      'pt_identity',
      'pt_optedOut',
    ]);
    expect(env.session).toEqual({});
  });
});

describe('the delivery gate still holds (T34-B 4)', () => {
  test('registered for A by an enabled run: reset() in a disabled build clears the screen and holds the next push back, and nothing is reported', async () => {
    await registeredByAnEnabledRun({ id: 'user-a' });
    const sdk = disabled();
    await push(10);
    expect(env.active.has('10')).toBe(true);

    expect((await sdk.reset()).status).toBe('disabled');

    expect(env.active.size).toBe(0);
    await push(11);
    await sleep(5);
    expect(env.active.size).toBe(0);
    expect(env.createCalls.map((c) => c.id)).toEqual(['10']);
    expect(await sdk.getState()).toMatchObject({
      deliveryBlocked: 'identity_change_pending',
    });
    expect(env.fetchCalls).toEqual([]);
  });

  test('a switch to another user does the same', async () => {
    await registeredByAnEnabledRun({ id: 'user-a' });
    const sdk = disabled();
    await push(12);

    await sdk.identify({ id: 'user-b' });

    expect(env.active.size).toBe(0);
    await push(13);
    expect(env.active.size).toBe(0);
    expect(env.fetchCalls).toEqual([]);
  });
});

describe('unsubscribe() and subscribe() (T34-B 5)', () => {
  test('unsubscribe: the flag, the screen, the browser subscription and both caches, but no DELETE; subscribe ends the opt-out without a request', async () => {
    await registeredByAnEnabledRun();
    expect(env.subscription).not.toBeNull();
    expect('pt_vapidKey' in env.storage).toBe(true);
    const sdk = disabled();
    await push(20);
    expect(env.active.has('20')).toBe(true);

    await sdk.unsubscribe();

    expect(env.storage['pt_optedOut']).toBe(true);
    expect(env.active.size).toBe(0);
    expect(env.unsubscribeCalls).toBe(1);
    expect(env.subscription).toBeNull();
    expect('pt_registration' in env.storage).toBe(false);
    expect('pt_vapidKey' in env.storage).toBe(false);
    expect(env.fetchCalls).toEqual([]);
    await push(21);
    expect(env.active.size).toBe(0);
    expect(await sdk.getState()).toMatchObject({
      optedOut: true,
      deliveryBlocked: 'opted_out',
      subscribed: false,
      status: 'off',
    });

    const result = await sdk.subscribe();

    expect(result.status).toBe('disabled');
    expect(result.externalId).toMatch(ANON);
    expect('pt_optedOut' in env.storage).toBe(false);
    // Turned on and nothing registered: `pending`, as before a first
    // registration.
    expect(await sdk.getState()).toMatchObject({
      optedOut: false,
      status: 'pending',
    });
    expect(env.fetchCalls).toEqual([]);
    expect(env.subscribeCalls).toEqual([]);
  });

  test('unsubscribe still rejects when the browser does not remove the subscription', async () => {
    await registeredByAnEnabledRun();
    env.subscription.unsubscribe = async () => false;
    const sdk = disabled();

    await expect(sdk.unsubscribe()).rejects.toThrow(
      'the browser did not remove the push subscription',
    );
    expect(env.storage['pt_optedOut']).toBe(true);
    expect(env.fetchCalls).toEqual([]);
  });

  test('subscribe() on a browser nothing was ever asked of remembers the anonymous subscriber', async () => {
    const sdk = disabled();

    const result = await sdk.subscribe();

    expect(result.status).toBe('disabled');
    expect(result.externalId).toBe(`anon:${env.storage['pt_anonymousId']}`);
    expect(env.storage['pt_identity']).toEqual({});
  });
});

describe('a push for an earlier registration (T34-B 6)', () => {
  test('is displayed for the same identity, and `delivered` is not posted; a click and a close report nothing', async () => {
    await registeredByAnEnabledRun({ id: 'user-a' });
    const sdk = disabled();
    expect((await sdk.identify({ id: 'user-a' })).status).toBe('disabled');

    await push(30, { url: 'https://example.com/thirty' });
    await push(31);
    expect([...env.active.keys()]).toEqual(['30', '31']);
    env.click('30');
    env.userClose('31');
    await sleep(20);

    expect(env.tabsCreateCalls).toEqual([
      { url: 'https://example.com/thirty' },
    ]);
    expect(env.active.size).toBe(0);
    expect(env.storage['pt_notifications']).toEqual({});
    expect(env.fetchCalls).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

describe('getState (T34-B 7)', () => {
  test('`enabled` is false with `enabled: false`, and true by default and with `enabled: true`', async () => {
    expect((await disabled().getState()).enabled).toBe(false);
    env.restartWorker();
    expect((await init().getState()).enabled).toBe(true);
    env.restartWorker();
    expect((await init({ enabled: true }).getState()).enabled).toBe(true);
    env.restartWorker();
    expect((await init({ enabled: undefined }).getState()).enabled).toBe(true);
    expect(env.fetchCalls).toEqual([]);
  });

  test('the rest of the state is read as always', async () => {
    await registeredByAnEnabledRun({ id: 'user-a' });

    expect(await disabled().getState()).toMatchObject({
      enabled: false,
      permission: 'granted',
      subscribed: true,
      registered: true,
      optedOut: false,
      externalId: 'user-a',
      apiBaseUrl: `${API_BASE_URL}/v1`,
    });
  });
});

describe('logging (T34-B 8)', () => {
  test('one console.info per construction, and no console.error or console.warn', async () => {
    const sdk = disabled();
    expect(infos).toEqual([
      [
        '[PushTo] enabled: false: no request is made to the Push To API; nothing is registered.',
      ],
    ]);

    await sdk.identify({ id: 'user-1' });
    await sdk.getState();
    expect(infos.length).toBe(1);

    disabled();
    expect(infos.length).toBe(2);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test('an enabled instance logs nothing', () => {
    init();
    init({ enabled: true });
    expect(infos).toEqual([]);
  });
});

describe('the backstop in the API client (T34-B 9)', () => {
  test('a disabled client throws `disabled` from every call without calling fetch', async () => {
    const api = new ApiClient('k', `${API_BASE_URL}/v1`, false);
    const subscription = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/x',
      expirationTime: null,
      keys: { p256dh: 'p', auth: 'a' },
    };

    for (const call of [
      () => api.getVapidPublicKey(),
      () =>
        api.registerSubscription({
          external_id: 'u',
          subscription,
          metadata: {},
        }),
      () => api.deleteSubscription({ subscription }),
      () => api.sendTestNotification({ subscription }),
      () => api.sendFeedback({ notification_id: 1, event_type: 'delivered' }),
    ]) {
      const error = await call().catch((e) => e);
      expect(error).toBeInstanceOf(PushToApiError);
      expect(error).toMatchObject({ status: 0, code: 'disabled' });
    }
    expect(env.fetchCalls).toEqual([]);
  });

  test('a client is enabled unless told otherwise', async () => {
    const api = new ApiClient('k', `${API_BASE_URL}/v1`);
    expect(api.enabled).toBe(true);
    expect(await api.getVapidPublicKey()).toBe(env.serverVapidKey);
  });
});

describe('the options (T34-B 10)', () => {
  test('with `enabled: false` an empty or missing `apiKey` is accepted', async () => {
    for (const apiKey of ['', '   ', undefined]) {
      env.restartWorker();
      const sdk = disabled({ apiKey });
      expect((await sdk.identify({ id: 'user-1' })).status).toBe('disabled');
      expect((await sdk.getState()).enabled).toBe(false);
    }
    expect(errors).toEqual([]);
    expect(env.fetchCalls).toEqual([]);
  });

  test('the rest of the configuration must still be valid: an invalid `apiBaseUrl` is a configuration error, not a disabled instance', async () => {
    const sdk = disabled({ apiBaseUrl: 'nope' });

    const error = await sdk.getState().catch((e) => e);

    expect(error).toMatchObject({ status: 0, code: 'configuration_error' });
    expect(infos).toEqual([]);
    expect(errors.length).toBe(1);
    errors.length = 0;
  });
});

describe('the permission (disabled)', () => {
  test('a grant adds the notification listeners and registers nothing; a removal forgets the cached registration', async () => {
    env.withoutNotificationsPermission();
    const sdk = disabled();
    await sdk.identify({ id: 'user-1' });
    expect(env.listenerCounts()).toMatchObject({
      notificationClicked: 0,
      notificationClosed: 0,
    });

    env.grantNotifications();
    env.dispatchMessage({ type: 'pushto:permission-granted' });
    await sleep(20);

    expect(env.listenerCounts()).toMatchObject({
      notificationClicked: 1,
      notificationClosed: 2,
    });
    expect(env.pushManagerCalls).toBe(0);
    expect(env.fetchCalls).toEqual([]);

    env.storage['pt_registration'] = { fingerprint: 'f', registeredAt: 1 };
    env.removeNotificationsPermission();
    await sleep(5);
    expect('pt_registration' in env.storage).toBe(false);
  });
});
