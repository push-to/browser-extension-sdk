/**
 * `getState().status` and `getState().registrationError` (1.2.0): one value
 * that can drive a switch and does not flip every 24 hours, and the last
 * registration attempt that failed. Mocked environment in ./test-env.ts; no
 * network.
 *
 * Run: bun test src/lib/__tests__/status.test.ts
 * (run from packages/chrome-extension)
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { PushNotificationStorage } from '../push-notification-storage';
import { PushNotifications } from '../pushto-chrome-extension';
import { notificationStatus } from '../status';
import { PushState } from '../types';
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
let unhandled: unknown[];
const originalWarn = console.warn;
const onUnhandled = (reason: unknown) => unhandled.push(reason);

beforeEach(() => {
  env = installMocks();
  resetSingletons();
  warnings = [];
  unhandled = [];
  console.warn = (...args: unknown[]) => warnings.push(args);
  process.on('unhandledRejection', onUnhandled);
});

afterEach(() => {
  console.warn = originalWarn;
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

function init(
  options: Partial<ConstructorParameters<typeof PushNotifications>[0]> = {},
) {
  return new PushNotifications({
    apiKey: 'browser-key',
    apiBaseUrl: API_BASE_URL,
    ...options,
  });
}

const registrations = () =>
  env.fetchCalls.filter(
    (c) => c.method === 'POST' && c.path === '/v1/subscriptions',
  );
const HOUR = 60 * 60 * 1000;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** Every `POST /v1/subscriptions` is answered with this error. */
function refuseRegistrations(status: number, code: string, message = code) {
  env.intercept = (call) =>
    call.method === 'POST' && call.path === '/v1/subscriptions'
      ? jsonResponse(status, { error: { code, message } })
      : undefined;
}

/** The browser replaces the push subscription behind the SDK's back. */
async function replaceSubscription() {
  await env.subscription.unsubscribe();
  await (globalThis as any).self.registration.pushManager.subscribe({
    applicationServerKey: new Uint8Array(65),
  });
}

describe('the mapping (T34-C 1)', () => {
  const BLOCKS = [undefined, 'opted_out', 'identity_change_pending'] as const;

  test('rule 1: opted out is `off`, whatever else holds', () => {
    for (const permissionGranted of [true, false]) {
      for (const deliveryBlocked of BLOCKS) {
        for (const covered of [true, false]) {
          expect(
            notificationStatus({
              optedOut: true,
              permissionGranted,
              deliveryBlocked,
              covered,
            }),
          ).toBe('off');
        }
      }
    }
  });

  test('rule 1: a delivery gate closed by an opt-out is `off` too, whatever else holds', () => {
    // `getState()` reads the opt-out before the gate: an `unsubscribe()` in
    // between gives `optedOut: false` with the gate closed for it.
    for (const permissionGranted of [true, false]) {
      for (const covered of [true, false]) {
        expect(
          notificationStatus({
            optedOut: false,
            permissionGranted,
            deliveryBlocked: 'opted_out',
            covered,
          }),
        ).toBe('off');
      }
    }
  });

  test('rule 2: without the permission, `permission_required`', () => {
    // A gate closed by an opt-out is rule 1's.
    for (const deliveryBlocked of BLOCKS.filter((b) => b !== 'opted_out')) {
      for (const covered of [true, false]) {
        expect(
          notificationStatus({
            optedOut: false,
            permissionGranted: false,
            deliveryBlocked,
            covered,
          }),
        ).toBe('permission_required');
      }
    }
  });

  test('rule 3: a change of identity that is not confirmed is `pending`, also while the old registration still covers', () => {
    for (const covered of [true, false]) {
      expect(
        notificationStatus({
          optedOut: false,
          permissionGranted: true,
          deliveryBlocked: 'identity_change_pending',
          covered,
        }),
      ).toBe('pending');
    }
  });

  test('rule 4: a registration that covers the identity asked for is `on`', () => {
    expect(
      notificationStatus({
        optedOut: false,
        permissionGranted: true,
        covered: true,
      }),
    ).toBe('on');
  });

  test('rule 5: anything else is `pending`', () => {
    expect(
      notificationStatus({
        optedOut: false,
        permissionGranted: true,
        covered: false,
      }),
    ).toBe('pending');
  });
});

describe('across the 24-hour refresh (T34-C 2)', () => {
  test('a registration over 24 hours old: `registered` turns false, `status` stays `on`, and delivery is not held', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    expect(await pushTo.getState()).toMatchObject({
      status: 'on',
      registered: true,
    });

    env.storage['pt_registration'].registeredAt -= 25 * HOUR;

    const state = await pushTo.getState();
    expect(state.registered).toBe(false);
    expect(state.status).toBe('on');
    expect(state.deliveryBlocked).toBeUndefined();
    expect(state.registrationError).toBeUndefined();
  });
});

describe('a refresh that fails (T34-C 3)', () => {
  test('503 three times: `status` stays `on` and `registrationError` says why; the next success removes it', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    env.storage['pt_registration'].registeredAt -= 25 * HOUR;
    env.fetchCalls.length = 0;
    refuseRegistrations(503, 'service_unavailable');
    const before = Date.now();

    await expect(pushTo.identify({ id: 'user-1' })).rejects.toMatchObject({
      status: 503,
      code: 'service_unavailable',
    });

    expect(registrations().length).toBe(3);
    const state = await pushTo.getState();
    expect(state.status).toBe('on');
    expect(state.deliveryBlocked).toBeUndefined();
    expect(state.registrationError).toEqual({
      code: 'service_unavailable',
      status: 503,
      at: expect.stringMatching(ISO),
    });
    const at = Date.parse(state.registrationError!.at);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());

    env.intercept = undefined;
    expect((await pushTo.identify({ id: 'user-1' })).status).toBe('registered');

    expect((await pushTo.getState()).registrationError).toBeUndefined();
    expect('pt_registrationError' in env.storage).toBe(false);
  });

  test('a registration that is skipped (`unchanged`) removes the record too: the API holds what was asked for', async () => {
    const hash = await userHash(IDENTITY_SECRET, 'user-a');
    const pushTo = init();
    await pushTo.identify({ id: 'user-a', hash });
    await expect(
      pushTo.identify({ id: 'user-b', hash: 'not-the-hash' }),
    ).rejects.toMatchObject({ code: 'invalid_user_hash' });
    expect((await pushTo.getState()).registrationError).toBeDefined();
    env.fetchCalls.length = 0;

    expect((await pushTo.identify({ id: 'user-a', hash })).status).toBe(
      'unchanged',
    );

    expect(env.fetchCalls).toEqual([]);
    expect(await pushTo.getState()).toMatchObject({ status: 'on' });
    expect('pt_registrationError' in env.storage).toBe(false);
  });

  test('each failure in a row is counted; a failure of the browser is recorded under its name, one of the network as `network_error`', async () => {
    const pushTo = init();
    env.intercept = () => {
      throw new TypeError('Failed to fetch');
    };
    await expect(pushTo.reset()).rejects.toMatchObject({
      code: 'network_error',
    });
    expect(env.storage['pt_registrationError']).toMatchObject({
      code: 'network_error',
      status: 0,
      failures: 1,
    });

    env.intercept = undefined;
    (globalThis as any).self.registration.pushManager.subscribe = async () => {
      throw new DOMException('the push service did not answer', 'AbortError');
    };
    await expect(pushTo.reset()).rejects.toThrow(
      'the push service did not answer',
    );

    expect(env.storage['pt_registrationError']).toMatchObject({
      code: 'AbortError',
      status: 0,
      failures: 2,
    });
    expect((await pushTo.getState()).registrationError).toEqual({
      code: 'AbortError',
      status: 0,
      at: expect.stringMatching(ISO),
    });
  });

  test('an answer that attempts nothing (`permission_required`) leaves the record as it is', async () => {
    const pushTo = init();
    refuseRegistrations(503, 'service_unavailable');
    await expect(pushTo.reset()).rejects.toMatchObject({ status: 503 });
    const record = { ...env.storage['pt_registrationError'] };
    env.intercept = undefined;
    env.removeNotificationsPermission();
    await sleep(5);

    expect((await pushTo.reset()).status).toBe('permission_required');

    expect(env.storage['pt_registrationError']).toEqual(record);
  });

  test('a record that cannot be stored does not change how the call fails', async () => {
    // With the key configured and the anonymous id already stored, the
    // record is the only write the failing registration needs.
    const pushTo = init({ vapidPublicKey: env.serverVapidKey });
    await pushTo.getState();
    refuseRegistrations(503, 'service_unavailable');
    env.storageSetError = 'QUOTA_BYTES quota exceeded';

    await expect(pushTo.reset()).rejects.toMatchObject({
      status: 503,
      code: 'service_unavailable',
    });

    expect('pt_registrationError' in env.storage).toBe(false);
    expect(
      warnings.some((args) =>
        String(args[0]).includes(
          'could not store the failed registration attempt',
        ),
      ),
    ).toBe(true);
  });
});

describe('an identity the API refuses (T34-C 4)', () => {
  test('403 for user B: `pending`, delivery held, and the code; without the `identity` option no retry time and no alarm', async () => {
    const hash = await userHash(IDENTITY_SECRET, 'user-a');
    const pushTo = init();
    await pushTo.identify({ id: 'user-a', hash });
    expect((await pushTo.getState()).status).toBe('on');

    await expect(
      pushTo.identify({ id: 'user-b', hash: 'not-the-hash' }),
    ).rejects.toMatchObject({ status: 403, code: 'invalid_user_hash' });

    const state = await pushTo.getState();
    expect(state.status).toBe('pending');
    expect(state.deliveryBlocked).toBe('identity_change_pending');
    expect(state.registrationError).toEqual({
      code: 'invalid_user_hash',
      status: 403,
      at: expect.stringMatching(ISO),
    });
    expect(Object.keys(env.storage['pt_registrationError']).sort()).toEqual([
      'at',
      'code',
      'failures',
      'status',
    ]);
    expect(env.alarms.size).toBe(0);
  });
});

describe('opt-out and permission (T34-C 5)', () => {
  test('opted out is `off`, also without the permission', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    await pushTo.unsubscribe();
    expect((await pushTo.getState()).status).toBe('off');

    env.removeNotificationsPermission();
    await sleep(5);

    expect(await pushTo.getState()).toMatchObject({
      status: 'off',
      permission: 'missing',
    });
  });

  test('an unsubscribe() between the reads of getState() is `off`, not `on` with delivery held for the opt-out', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    // Once, right before getState() reads the delivery gate.
    const deliveryBlock = PushNotificationStorage.deliveryBlock;
    (PushNotificationStorage as any).deliveryBlock = async () => {
      (PushNotificationStorage as any).deliveryBlock = deliveryBlock;
      await pushTo.unsubscribe();
      return deliveryBlock.call(PushNotificationStorage);
    };

    let state: PushState;
    try {
      state = await pushTo.getState();
    } finally {
      // Also when getState() failed before it got there: later tests must
      // not find the wrapper.
      (PushNotificationStorage as any).deliveryBlock = deliveryBlock;
    }

    expect(state.optedOut).toBe(false);
    expect(state.deliveryBlocked).toBe('opted_out');
    expect(state.status).toBe('off');
  });

  test('a removed permission is `permission_required`; after a new grant `pending`, then `on` once the SDK has registered', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    expect((await pushTo.getState()).status).toBe('on');

    env.removeNotificationsPermission();
    await sleep(5);
    expect((await pushTo.getState()).status).toBe('permission_required');

    // Granted, and the worker has not heard of it yet.
    env.grantNotifications({ fireEvent: false });
    expect((await pushTo.getState()).status).toBe('pending');

    env.grantNotifications();
    await sleep(20);
    expect(await pushTo.getState()).toMatchObject({
      status: 'on',
      registered: true,
      externalId: 'user-1',
    });
  });

  test('before the first registration: `permission_required` without the permission, `pending` with it', async () => {
    env.withoutNotificationsPermission();
    const pushTo = init();
    expect((await pushTo.getState()).status).toBe('permission_required');
    expect((await pushTo.identify({ id: 'user-1' })).status).toBe(
      'permission_required',
    );
    expect((await pushTo.getState()).status).toBe('permission_required');

    env.grantNotifications({ fireEvent: false });
    expect((await pushTo.getState()).status).toBe('pending');
  });
});

describe('a subscription the browser replaced (T34-C 6)', () => {
  test('the cached registration is for another subscription: `pending`, and `on` again once the new one is registered', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    expect((await pushTo.getState()).status).toBe('on');

    await replaceSubscription();

    expect(await pushTo.getState()).toMatchObject({
      status: 'pending',
      subscribed: true,
      registered: false,
    });

    await pushTo.identify({ id: 'user-1' });
    expect((await pushTo.getState()).status).toBe('on');
  });

  test('no subscription at all is `pending`', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    env.subscription = null;

    expect(await pushTo.getState()).toMatchObject({
      status: 'pending',
      subscribed: false,
    });
  });
});

describe('a cache entry written by 1.0.0 (T34-C 7)', () => {
  /** What 1.0.0 left: a registration without ids, and no identity. */
  async function upgradedFrom10() {
    await init().reset();
    const { fingerprint, registeredAt } = env.storage['pt_registration'];
    env.storage['pt_registration'] = { fingerprint, registeredAt };
    delete env.storage['pt_identity'];
    env.restartWorker();
    return init();
  }

  test('with no identity ever asked for it is `on` while the browser is subscribed, whatever its age', async () => {
    const pushTo = await upgradedFrom10();

    expect(await pushTo.getState()).toMatchObject({
      status: 'on',
      subscribed: true,
      registered: false,
    });

    env.storage['pt_registration'].registeredAt -= 25 * HOUR;
    await replaceSubscription();
    // An entry without the hash of its subscription needs only that one
    // exists.
    expect((await pushTo.getState()).status).toBe('on');

    env.subscription = null;
    expect((await pushTo.getState()).status).toBe('pending');
  });
});

describe('unsubscribe() (T34-C 8)', () => {
  test('removes `registrationError`', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    refuseRegistrations(403, 'invalid_user_hash');
    await expect(pushTo.identify({ id: 'user-2' })).rejects.toMatchObject({
      status: 403,
    });
    expect((await pushTo.getState()).registrationError).toBeDefined();

    await pushTo.unsubscribe();

    const state = await pushTo.getState();
    expect(state.status).toBe('off');
    expect(state.registrationError).toBeUndefined();
    expect('pt_registrationError' in env.storage).toBe(false);
  });

  test('also when the browser has no subscription to remove', async () => {
    const pushTo = init();
    refuseRegistrations(503, 'service_unavailable');
    await expect(pushTo.reset()).rejects.toMatchObject({ status: 503 });
    env.subscription = null;
    expect('pt_registrationError' in env.storage).toBe(true);

    await pushTo.unsubscribe();

    expect('pt_registrationError' in env.storage).toBe(false);
  });
});

describe('nothing sensitive, nothing sent (T34-C 9)', () => {
  test('getState() makes no request, with or without a recorded failure', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    refuseRegistrations(403, 'invalid_user_hash');
    await pushTo.identify({ id: 'user-2' }).catch(() => undefined);
    env.fetchCalls.length = 0;
    const pushManagerCalls = env.subscribeCalls.length;

    const state = await pushTo.getState();

    expect(state.registrationError).toBeDefined();
    expect(env.fetchCalls).toEqual([]);
    expect(env.subscribeCalls.length).toBe(pushManagerCalls);
  });

  test('`pt_registrationError` holds the code, the status, the time and a count: no hash, no message, no field of the user', async () => {
    const hash = await userHash(IDENTITY_SECRET, 'user-secret-id');
    const pushTo = init();
    refuseRegistrations(
      403,
      'invalid_user_hash',
      `user_hash ${hash} is not valid for user-secret-id`,
    );

    await expect(
      pushTo.identify({
        id: 'user-secret-id',
        hash,
        email: 'someone@example.com',
        name: 'Some One',
        imageUrl: 'https://example.com/someone.png',
        language: 'pt-BR',
      }),
    ).rejects.toMatchObject({ code: 'invalid_user_hash' });

    const record = env.storage['pt_registrationError'];
    expect(Object.keys(record).sort()).toEqual([
      'at',
      'code',
      'failures',
      'status',
    ]);
    expect(record).toEqual({
      code: 'invalid_user_hash',
      status: 403,
      at: expect.any(Number),
      failures: 1,
    });
    const stored = JSON.stringify(record);
    for (const secret of [
      hash,
      'user-secret-id',
      'someone@example.com',
      'Some One',
      'someone.png',
      'is not valid',
    ]) {
      expect(stored).not.toContain(secret);
    }
    // The hash is nowhere in `chrome.storage.local`, as before.
    expect(JSON.stringify(env.storage)).not.toContain(hash);
    expect(
      JSON.stringify((await pushTo.getState()).registrationError),
    ).not.toContain('is not valid');
  });
});
