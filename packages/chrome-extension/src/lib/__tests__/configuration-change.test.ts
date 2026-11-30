/**
 * A build with another `apiKey`, `apiBaseUrl` or `vapidPublicKey` (1.2.0): a
 * cached registration made with the old ones is another tenant's. With the
 * `identity` option the SDK registers again by itself, without waiting out
 * the 24 hours; `getState().status` is not `on` until it has. An entry
 * written by 1.1.0 does not say what it was made with, and an upgrade alone
 * changes nothing. Mocked environment in ./test-env.ts; no network.
 *
 * Run: bun test src/lib/__tests__/configuration-change.test.ts
 * (run from packages/chrome-extension)
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { PushNotifications } from '../pushto-chrome-extension';
import { IdentityAnswer } from '../types';
import {
  API_BASE_URL,
  installMocks,
  jsonResponse,
  resetSingletons,
  sleep,
  TestEnv,
  vapidKey,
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

afterEach(async () => {
  // Nothing an instance of this test scheduled may run in the next one.
  await sleep(5);
  console.warn = originalWarn;
  console.error = originalError;
  console.info = originalInfo;
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
  expect(errors).toEqual([]);
});

type Identity = () => IdentityAnswer | Promise<IdentityAnswer>;

const FIRST = {
  apiKey: 'browser-key',
  apiBaseUrl: API_BASE_URL,
  vapidPublicKey: vapidKey(1),
};

function init(options: Record<string, unknown> = {}) {
  return new (PushNotifications as any)({
    ...FIRST,
    ...options,
  }) as PushNotifications;
}

/** The application's side: who is signed in, and how often the SDK asked. */
function application(first: Identity = () => ({ id: 'user-a' })) {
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
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** The registration at startup runs in a task of its own; this waits it out. */
const settle = () => sleep(25);

/** Everything sent but the feedback of a push a test displayed. */
const requests = () => env.fetchCalls.filter((c) => c.path !== '/v1/feedback');
const registrations = () =>
  env.fetchCalls.filter(
    (c) => c.method === 'POST' && c.path === '/v1/subscriptions',
  );
const push = (notificationId: number) =>
  env.push({
    title: 't',
    body: 'b',
    notification_id: notificationId,
    data: {},
  });
const HOUR = 60 * 60 * 1000;
const HEX = /^[0-9a-f]{64}$/;

/**
 * One value of the configuration changed, and what the registration made
 * with the new one must show.
 */
const CHANGES: [
  string,
  Record<string, unknown>,
  (call: { url: string; headers: Record<string, string> }) => void,
][] = [
  [
    'apiKey',
    { apiKey: 'production-key' },
    (call) => expect(call.headers.Authorization).toBe('Bearer production-key'),
  ],
  [
    'apiBaseUrl',
    { apiBaseUrl: 'https://production.test' },
    (call) => expect(call.url).toBe('https://production.test/v1/subscriptions'),
  ],
  [
    'vapidPublicKey',
    { vapidPublicKey: vapidKey(2) },
    // A subscription made for another key cannot receive this server's
    // pushes: the browser's is replaced, and the new one is what is sent.
    () => {
      expect(env.unsubscribeCalls).toBe(1);
      expect(env.subscribeCalls.length).toBe(2);
    },
  ],
];

/** A worker of the first build registers user A, then is terminated. */
async function registeredByTheFirstBuild(app = application()) {
  init({ identity: app.identity });
  await settle();
  expect(registrations().length).toBe(1);
  expect(app.calls).toBe(1);
  env.restartWorker();
  env.fetchCalls.length = 0;
  return app;
}

/** The same, by an application that calls `identify` itself (no option). */
async function registeredWithoutTheOption() {
  expect((await init().identify({ id: 'user-a' })).status).toBe('registered');
  env.restartWorker();
  env.fetchCalls.length = 0;
}

/** What 1.1.0, or this branch before the hash, left in the cache. */
function asWrittenBefore120() {
  delete env.storage['pt_registration'].configHash;
  expect(Object.keys(env.storage['pt_registration']).sort()).toEqual([
    'endpointId',
    'externalId',
    'fingerprint',
    'registeredAt',
    'subscriptionHash',
    'userId',
  ]);
}

describe('with the `identity` option, another configuration is registered at once (requirement 1)', () => {
  for (const [name, change, sent] of CHANGES) {
    test(`a build with another ${name}: the next worker start asks the callback and registers, well inside the 24 hours`, async () => {
      const app = await registeredByTheFirstBuild();
      const before = env.storage['pt_registration'].configHash;

      const pushTo = init({ identity: app.identity, ...change });
      await settle();

      expect(app.calls).toBe(2);
      expect(registrations().length).toBe(1);
      sent(registrations()[0]);
      expect(env.storage['pt_registration'].configHash).toMatch(HEX);
      expect(env.storage['pt_registration'].configHash).not.toBe(before);
      expect(await pushTo.getState()).toMatchObject({
        status: 'on',
        registered: true,
      });

      // And once only: the next start finds its own registration.
      env.restartWorker();
      env.fetchCalls.length = 0;
      init({ identity: app.identity, ...change });
      await settle();
      expect(app.calls).toBe(2);
      expect(requests()).toEqual([]);
    });
  }

  test('the same configuration: a worker start asks nobody and sends nothing', async () => {
    const app = await registeredByTheFirstBuild();

    init({ identity: app.identity });
    await settle();

    expect(app.calls).toBe(1);
    expect(requests()).toEqual([]);
  });

  test('the other automatic triggers too: the alarm, a grant reported again, and subscribe()', async () => {
    const triggers: [string, (pushTo: PushNotifications) => unknown][] = [
      ['alarm', () => env.fireAlarm('pt-retry')],
      // `permissions.onAdded`: the grant the backoff does not hold back.
      ['grant', () => env.grantNotifications()],
      ['subscribe', (pushTo) => pushTo.subscribe()],
    ];
    for (const [name, trigger] of triggers) {
      env.restartWorker();
      delete env.storage['pt_registration'];
      delete env.storage['pt_identity'];
      env.fetchCalls.length = 0;
      const app = await registeredByTheFirstBuild();
      // The start itself is held back, so that only the trigger registers.
      env.storage['pt_registrationError'] = {
        code: 'network_error',
        status: 0,
        at: Date.now(),
        failures: 1,
        retryAt: Date.now() + 60_000,
      };
      const pushTo = init({ identity: app.identity, apiKey: `key-${name}` });
      await settle();
      expect(`${name} ${app.calls}`).toBe(`${name} 1`);

      await trigger(pushTo);
      await settle();

      expect(`${name} ${app.calls}`).toBe(`${name} 2`);
      expect(registrations().map((c) => c.headers.Authorization)).toEqual([
        `Bearer key-${name}`,
      ]);
      expect('pt_registrationError' in env.storage).toBe(false);
    }
  });

  test('a registration with the new configuration that fails is tried again on the schedule, and `status` stays `pending`', async () => {
    const app = await registeredByTheFirstBuild();
    env.intercept = (call) =>
      call.path === '/v1/subscriptions'
        ? jsonResponse(401, {
            error: { code: 'invalid_api_key', message: 'no such key' },
          })
        : undefined;

    const pushTo = init({ identity: app.identity, apiKey: 'mistyped-key' });
    await settle();

    expect(await pushTo.getState()).toMatchObject({
      status: 'pending',
      registrationError: { code: 'invalid_api_key', status: 401 },
    });
    expect(env.alarms.has('pt-retry')).toBe(true);

    env.intercept = undefined;
    env.fireAlarm('pt-retry');
    await settle();
    expect((await pushTo.getState()).status).toBe('on');
  });
});

describe('`status` is not `on` for another configuration (requirement 2)', () => {
  for (const [name, change] of CHANGES) {
    test(`another ${name}, without the option: \`pending\` until the application registers, and the delivery gate is as it was`, async () => {
      await registeredWithoutTheOption();
      const pushTo = init(change);
      await settle();

      const state = await pushTo.getState();
      expect(state.status).toBe('pending');
      // The gate compares identities only: what the old tenant still sends
      // for this user is displayed, as in 1.1.0.
      expect(state.deliveryBlocked).toBeUndefined();
      await push(1);
      expect(env.active.has('1')).toBe(true);
      // Requirement 5: nothing registers by itself, and nothing retries.
      expect(requests()).toEqual([]);
      expect(env.alarms.has('pt-retry')).toBe(false);
      expect('pt_registrationError' in env.storage).toBe(false);

      expect((await pushTo.identify({ id: 'user-a' })).status).toBe(
        'registered',
      );
      expect((await pushTo.getState()).status).toBe('on');
    });

    test(`another ${name}, with the option: \`pending\` while the callback is asked, \`on\` once the registration succeeded`, async () => {
      const app = await registeredByTheFirstBuild();
      const answer = deferred<IdentityAnswer>();
      app.answer = () => answer.promise;

      const pushTo = init({ identity: app.identity, ...change });
      await settle();

      expect(app.calls).toBe(2);
      const state = await pushTo.getState();
      expect(state.status).toBe('pending');
      expect(state.deliveryBlocked).toBeUndefined();
      await push(1);
      expect(env.active.has('1')).toBe(true);

      answer.resolve({ id: 'user-a' });
      await settle();
      expect((await pushTo.getState()).status).toBe('on');
    });
  }

  test('going back to the first configuration is a change like any other', async () => {
    const app = await registeredByTheFirstBuild();
    init({ identity: app.identity, apiKey: 'production-key' });
    await settle();
    env.restartWorker();
    env.fetchCalls.length = 0;

    const pushTo = init();
    expect((await pushTo.getState()).status).toBe('pending');
    expect((await pushTo.identify({ id: 'user-a' })).status).toBe('registered');
    expect((await pushTo.getState()).status).toBe('on');
  });

  test('a key that is only configured now, and is the one the API gave: no request, the entry is brought up to date, and `status` is `on` again', async () => {
    // Registered with the key read from the API.
    const app = application();
    init({ identity: app.identity, vapidPublicKey: undefined });
    await settle();
    env.restartWorker();
    env.fetchCalls.length = 0;
    const before = env.storage['pt_registration'].configHash;

    // The same key, now in the options: the subscription is the same one.
    const pushTo = init({
      identity: app.identity,
      vapidPublicKey: env.serverVapidKey,
    });
    expect((await pushTo.getState()).status).toBe('pending');
    await settle();

    expect(app.calls).toBe(2);
    expect(requests()).toEqual([]);
    expect(env.storage['pt_registration'].configHash).not.toBe(before);
    expect((await pushTo.getState()).status).toBe('on');

    env.restartWorker();
    init({ identity: app.identity, vapidPublicKey: env.serverVapidKey });
    await settle();
    expect(app.calls).toBe(2);
  });
});

describe('what is stored (requirement 3)', () => {
  test('a hash inside `pt_registration`, no new key, the API key nowhere in the clear, and nothing logged', async () => {
    const app = await registeredByTheFirstBuild();
    const pushTo = init({ identity: app.identity, apiKey: 'production-key' });
    await settle();

    expect(Object.keys(env.storage).sort()).toEqual([
      'pt_anonymousId',
      'pt_identity',
      'pt_registration',
    ]);
    expect(Object.keys(env.storage['pt_registration']).sort()).toEqual([
      'configHash',
      'endpointId',
      'externalId',
      'fingerprint',
      'registeredAt',
      'subscriptionHash',
      'userId',
    ]);
    expect(env.storage['pt_registration'].configHash).toMatch(HEX);
    const stored = JSON.stringify(env.storage) + JSON.stringify(env.session);
    for (const secret of [
      'browser-key',
      'production-key',
      FIRST.vapidPublicKey,
    ]) {
      expect(stored).not.toContain(secret);
    }
    expect(JSON.stringify(await pushTo.getState())).not.toContain(
      'production-key',
    );
    expect(warnings).toEqual([]);
    expect(infos).toEqual([]);
  });

  test('unsubscribe() removes it with the registration, and so does a removed permission', async () => {
    const app = await registeredByTheFirstBuild();
    const pushTo = init({ identity: app.identity });
    await settle();
    expect(env.storage['pt_registration'].configHash).toMatch(HEX);

    env.removeNotificationsPermission();
    await sleep(5);
    expect('pt_registration' in env.storage).toBe(false);
    expect(JSON.stringify(env.storage)).not.toMatch(/configHash/);

    env.grantNotifications();
    await settle();
    expect(env.storage['pt_registration'].configHash).toMatch(HEX);
    await pushTo.unsubscribe();
    expect('pt_registration' in env.storage).toBe(false);
    expect(JSON.stringify(env.storage)).not.toMatch(/configHash/);
  });
});

describe('an entry written by 1.1.0 (requirement 4)', () => {
  /** 1.1.0 sent another `sdk_version`, so its fingerprint is another one. */
  function byAnotherSdkVersion() {
    env.storage['pt_registration'].fingerprint = 'f'.repeat(64);
  }

  test("without the option: `status` stays `on`, pushes are displayed, nothing happens by itself; the application's identify() makes the one registration of an SDK change", async () => {
    await registeredWithoutTheOption();
    asWrittenBefore120();
    byAnotherSdkVersion();
    const entry = { ...env.storage['pt_registration'] };

    const pushTo = init();
    await settle();

    const state = await pushTo.getState();
    expect(state.status).toBe('on');
    expect(state.deliveryBlocked).toBeUndefined();
    await push(1);
    expect(env.active.has('1')).toBe(true);
    expect(requests()).toEqual([]);
    expect(env.storage['pt_registration']).toEqual(entry);

    expect((await pushTo.identify({ id: 'user-a' })).status).toBe('registered');
    expect(registrations().length).toBe(1);
    expect(env.storage['pt_registration'].configHash).toMatch(HEX);
    expect((await pushTo.identify({ id: 'user-a' })).status).toBe('unchanged');
    expect(registrations().length).toBe(1);
    expect((await pushTo.getState()).status).toBe('on');
  });

  test('with the option: `status` stays `on` and pushes are displayed; the first worker start asks once and makes that one registration, the second does nothing', async () => {
    const app = await registeredByTheFirstBuild();
    asWrittenBefore120();
    byAnotherSdkVersion();

    const pushTo = init({ identity: app.identity });
    // Before the registration at startup has run.
    const state = await pushTo.getState();
    expect(state.status).toBe('on');
    expect(state.deliveryBlocked).toBeUndefined();
    await push(1);
    expect(env.active.has('1')).toBe(true);
    expect(requests()).toEqual([]);

    await settle();

    expect(app.calls).toBe(2);
    expect(registrations().length).toBe(1);
    expect(env.storage['pt_registration'].configHash).toMatch(HEX);
    expect((await pushTo.getState()).status).toBe('on');
    await push(2);
    expect(env.active.has('2')).toBe(true);

    env.restartWorker();
    env.fetchCalls.length = 0;
    init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(2);
    expect(requests()).toEqual([]);
  });

  test('an entry of this branch before the hash (the same SDK version): no request at all; the hash is added by the first registration call', async () => {
    // With the option: the start asks once, sends nothing, and adds it.
    const app = await registeredByTheFirstBuild();
    asWrittenBefore120();
    const pushTo = init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(2);
    expect(requests()).toEqual([]);
    expect(env.storage['pt_registration'].configHash).toMatch(HEX);
    expect((await pushTo.getState()).status).toBe('on');
    env.restartWorker();
    init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(2);

    // Without it: the application's own call does.
    env.restartWorker();
    asWrittenBefore120();
    const explicit = init();
    await settle();
    expect('configHash' in env.storage['pt_registration']).toBe(false);
    expect((await explicit.identify({ id: 'user-a' })).status).toBe(
      'unchanged',
    );
    expect(requests()).toEqual([]);
    expect(env.storage['pt_registration'].configHash).toMatch(HEX);
  });

  test('with the option, a registration at the upgrade that fails: `status` stays `on`, pushes are displayed, and it is tried again on the schedule', async () => {
    const app = await registeredByTheFirstBuild();
    asWrittenBefore120();
    byAnotherSdkVersion();
    env.intercept = (call) =>
      call.path === '/v1/subscriptions'
        ? jsonResponse(503, {
            error: { code: 'service_unavailable', message: 'later' },
          })
        : undefined;

    const pushTo = init({ identity: app.identity });
    await settle();

    const state = await pushTo.getState();
    expect(state.status).toBe('on');
    expect(state.deliveryBlocked).toBeUndefined();
    expect(state.registrationError?.code).toBe('service_unavailable');
    await push(1);
    expect(env.active.has('1')).toBe(true);
    expect(env.alarms.has('pt-retry')).toBe(true);
  });

  test('an entry over 24 hours old is refreshed as before, with or without the hash', async () => {
    const app = await registeredByTheFirstBuild();
    asWrittenBefore120();
    env.storage['pt_registration'].registeredAt -= 25 * HOUR;

    const pushTo = init({ identity: app.identity });
    expect((await pushTo.getState()).status).toBe('on');
    await settle();

    expect(app.calls).toBe(2);
    expect(registrations().length).toBe(1);
    expect(env.storage['pt_registration'].configHash).toMatch(HEX);
  });
});

describe('`enabled: false` writes nothing new (requirement 6)', () => {
  test('an entry without the hash stays as it is through every call, and one with it is not rewritten', async () => {
    for (const legacy of [true, false]) {
      env.restartWorker();
      delete env.storage['pt_registration'];
      const app = await registeredByTheFirstBuild();
      if (legacy) {
        asWrittenBefore120();
      }
      const entry = { ...env.storage['pt_registration'] };

      const pushTo = init({ enabled: false, identity: app.identity });
      await settle();
      await pushTo.identify({ id: 'user-a' });
      await pushTo.subscribe();
      await pushTo.identityChanged();
      await pushTo.getState();

      expect(env.storage['pt_registration']).toEqual(entry);
      expect(requests()).toEqual([]);
      expect((await pushTo.getState()).status).toBe('on');
    }
  });

  test("a build with `enabled: false` and another key reports `pending`: the registration is not this configuration's", async () => {
    const app = await registeredByTheFirstBuild();
    const entry = { ...env.storage['pt_registration'] };

    const pushTo = init({ enabled: false, apiKey: '' });
    await settle();

    expect((await pushTo.getState()).status).toBe('pending');
    expect(env.storage['pt_registration']).toEqual(entry);
    expect(requests()).toEqual([]);
    expect(app.calls).toBe(1);
  });
});
