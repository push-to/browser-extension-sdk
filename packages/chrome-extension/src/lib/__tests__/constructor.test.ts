/**
 * The constructor never throws (1.2.0). A configuration it cannot start with
 * is logged once with `console.error`, and the instance is `failed`: every
 * method rejects with that error, nothing is sent, and a push shows nothing.
 * Mocked environment in ./test-env.ts; no network.
 *
 * Run: bun test src/lib/__tests__/constructor.test.ts
 * (run from packages/chrome-extension)
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import * as publicApi from '../../index';
import { PushToApiError } from '../api-client';
import * as constants from '../constants';
import * as errorsModule from '../errors';
import { PushNotifications } from '../pushto-chrome-extension';
import {
  API_BASE_URL,
  installMocks,
  resetSingletons,
  sleep,
  TestEnv,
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

afterEach(() => {
  console.warn = originalWarn;
  console.error = originalError;
  process.off('unhandledRejection', onUnhandled);
  expect(unhandled).toEqual([]);
});

/** Built without the types in the way: these tests pass what they forbid. */
function construct(options: unknown): PushNotifications {
  return new (PushNotifications as any)(options);
}

function init(options: Record<string, unknown> = {}) {
  return construct({
    apiKey: 'browser-key',
    apiBaseUrl: API_BASE_URL,
    ...options,
  });
}

const SERVICE_WORKER_TEXT =
  "PushNotifications must be initialized in a Service Worker context. Ensure this code is running in your extension's service worker file.";

const NO_LISTENERS = {
  push: 0,
  notificationClicked: 0,
  notificationClosed: 0,
  alarm: 0,
  actionClicked: 0,
  permissionAdded: 0,
  permissionRemoved: 0,
  message: 0,
};

/** One of each; `onClosed` has two (PushNotificationEvents and Dismiss). */
const ONE_SET_OF_LISTENERS = {
  push: 1,
  notificationClicked: 1,
  notificationClosed: 2,
  alarm: 1,
  actionClicked: 1,
  permissionAdded: 1,
  permissionRemoved: 1,
  message: 1,
};

/**
 * Every public method of 1.2.0. The arguments of the second half are ones
 * that reject with a `TypeError` in an instance that started, as does
 * `identityChanged` in one without the `identity` option.
 */
const METHODS: Record<string, (sdk: PushNotifications) => Promise<unknown>> = {
  identify: (sdk) => sdk.identify({ id: 'user-1' }),
  reset: (sdk) => sdk.reset(),
  registerPushSubscription: (sdk) =>
    sdk.registerPushSubscription({ id: 'user-1' }),
  subscribe: (sdk) => sdk.subscribe(),
  unsubscribe: (sdk) => sdk.unsubscribe(),
  sendTestNotification: (sdk) => sdk.sendTestNotification(),
  getState: (sdk) => sdk.getState(),
  identityChanged: (sdk) => sdk.identityChanged(),
  'identify without an id': (sdk) => sdk.identify({} as any),
  'registerPushSubscription with an unsafe id': (sdk) =>
    sdk.registerPushSubscription({ id: 1.5 }),
};

/**
 * Every method rejects (it does not throw) with one and the same
 * `configuration_error`. Resolves to that error.
 */
async function expectEveryMethodRejects(sdk: PushNotifications) {
  let first: unknown;
  for (const [name, call] of Object.entries(METHODS)) {
    let promise: Promise<unknown>;
    try {
      promise = call(sdk);
    } catch (error) {
      throw new Error(`${name} threw instead of rejecting: ${error}`);
    }
    const error = await promise.then(
      () => {
        throw new Error(`${name} resolved`);
      },
      (reason) => reason,
    );
    expect(error).toBeInstanceOf(PushToApiError);
    expect(error).toMatchObject({ status: 0, code: 'configuration_error' });
    first ??= error;
    expect(error).toBe(first);
  }
  return first as PushToApiError;
}

const push = (notificationId: number, data: object = {}) =>
  env.push({ title: 't', body: 'b', notification_id: notificationId, data });

/** A push in a `failed` instance: nothing shown, nothing sent, one warning. */
async function expectPushShowsNothing(notificationId: number) {
  const warned = warnings.length;
  const sent = env.fetchCalls.length;
  await push(notificationId, { url: 'https://example.com' });
  await sleep(5);
  expect(env.createCalls).toEqual([]);
  expect(env.active.size).toBe(0);
  expect(env.fetchCalls.length).toBe(sent);
  expect(warnings.length).toBe(warned + 1);
  expect(String(warnings[warned][0])).toContain('could not start');
}

describe('the error class', () => {
  test('lives in a module without worker code, and is the one the package exports', () => {
    expect(errorsModule.PushToApiError).toBe(PushToApiError);
    expect(publicApi.PushToApiError).toBe(PushToApiError);
    expect(errorsModule.configurationError('why')).toMatchObject({
      name: 'PushToApiError',
      status: 0,
      code: 'configuration_error',
      message: 'why',
    });
  });

  test('errorMessage turns anything thrown into text, and never throws', () => {
    const { errorMessage } = errorsModule;
    const brokenMessage = new Error('hidden');
    Object.defineProperty(brokenMessage, 'message', {
      get() {
        throw new Error('no message');
      },
    });
    const CANNOT = 'a value that cannot be converted to a string';

    expect(errorMessage(new RangeError('too far'))).toBe('too far');
    expect(errorMessage('no session')).toBe('no session');
    expect(errorMessage(42)).toBe('42');
    expect(errorMessage(null)).toBe('null');
    expect(errorMessage(Object.create(null))).toBe(CANNOT);
    expect(errorMessage(brokenMessage)).toBe(CANNOT);
  });
});

describe('outside a service worker (T34-A 1)', () => {
  test('no throw, one console.error with the 1.1.0 text, no listener, every method rejects, nothing sent or stored', async () => {
    env.outsideServiceWorker();

    let sdk!: PushNotifications;
    expect(() => {
      sdk = init();
    }).not.toThrow();

    expect(errors.length).toBe(1);
    expect(String(errors[0][0])).toContain(SERVICE_WORKER_TEXT);
    expect(env.listenerCounts()).toEqual(NO_LISTENERS);

    const error = await expectEveryMethodRejects(sdk);
    expect(error.message).toBe(SERVICE_WORKER_TEXT);

    expect(env.fetchCalls).toEqual([]);
    expect(env.pushManagerCalls).toBe(0);
    expect(env.storage).toEqual({});
    expect(env.session).toEqual({});
    expect(env.listenerCounts()).toEqual(NO_LISTENERS);
  });

  test('a valid instance constructed afterwards in a service worker is a normal one', async () => {
    env.outsideServiceWorker();
    init();
    env = installMocks();

    const sdk = init();

    expect(env.listenerCounts()).toEqual(ONE_SET_OF_LISTENERS);
    expect((await sdk.reset()).status).toBe('registered');
    expect(errors.length).toBe(1);
  });
});

describe('an invalid API base URL (T34-A 2)', () => {
  // The ones of hardening.test.ts ("base URL limits") and of push-api.test.ts
  // ("no usable host is an error").
  const INVALID = [
    'http://api.example.com',
    'http://192.168.1.10:3000',
    'http://localhost.example.com',
    'http://127.0.0.1.example.com',
    'https://api.example.com?tenant=1',
    'https://api.example.com/?tenant=1',
    'https://api.example.com/base?x=y/v1',
    'https://api.example.com#frag',
    'https://api.example.com/v1#frag',
    'https://api.test?',
    'https://api.test#',
    'https://api.test/?',
    'https://api.test/#',
    'nope',
    'ftp://x.test',
  ];

  test.each(INVALID)(
    '%s: no throw, one console.error, the listeners once, a push shows nothing, every method rejects, no request',
    async (apiBaseUrl) => {
      let sdk!: PushNotifications;
      expect(() => {
        sdk = init({ apiBaseUrl });
      }).not.toThrow();

      expect(errors.length).toBe(1);
      expect(String(errors[0][0])).toContain('apiBaseUrl');
      expect(env.listenerCounts()).toEqual(ONE_SET_OF_LISTENERS);

      await expectPushShowsNothing(1);

      const error = await expectEveryMethodRejects(sdk);
      // The 1.1.0 text, unchanged.
      expect(error.message).toMatch(
        /^PushNotifications: no valid API base URL\. Pass `apiBaseUrl` /,
      );
      expect(env.fetchCalls).toEqual([]);
      expect(env.pushManagerCalls).toBe(0);
      expect(env.storage).toEqual({});
      expect(errors.length).toBe(1);
    },
  );

  test('a package built without a host, and no `apiBaseUrl`: the same', async () => {
    // The build-time host is a module constant: it is taken away for this
    // construction only, and put back whatever happens.
    const built = { ...constants };
    mock.module('../constants', () => ({ ...built, CORE_URL: undefined }));
    let sdk!: PushNotifications;
    try {
      expect(() => {
        sdk = construct({ apiKey: 'browser-key' });
      }).not.toThrow();
    } finally {
      mock.module('../constants', () => built);
    }

    expect(errors.length).toBe(1);
    expect(String(errors[0][0])).toContain('PUSHTO_CORE_URL');
    expect(env.listenerCounts()).toEqual(ONE_SET_OF_LISTENERS);
    await expectPushShowsNothing(1);
    await expectEveryMethodRejects(sdk);
    expect(env.fetchCalls).toEqual([]);

    // With a host, the same options start. The host is given here and not
    // taken from the environment the tests run in: the release workflow runs
    // them without `PUSHTO_CORE_URL`.
    mock.module('../constants', () => ({
      ...built,
      CORE_URL: 'https://core.test',
    }));
    try {
      construct({ apiKey: 'browser-key' });
    } finally {
      mock.module('../constants', () => built);
    }
    expect(errors.length).toBe(1);
  });
});

describe('the checks that are new in 1.2.0 (T34-A 3)', () => {
  const CASES: [string, unknown, RegExp][] = [
    ['no options', undefined, /options object/],
    ['options: null', null, /options object/],
    ['options: a string', 'browser-key', /options object/],
    ['apiKey: undefined', { apiBaseUrl: API_BASE_URL }, /`apiKey` must be/],
    [
      'apiKey: ""',
      { apiKey: '', apiBaseUrl: API_BASE_URL },
      /`apiKey` must be/,
    ],
    [
      'apiKey: blank',
      { apiKey: '  ', apiBaseUrl: API_BASE_URL },
      /`apiKey` must be/,
    ],
    [
      'apiKey: a number',
      { apiKey: 42, apiBaseUrl: API_BASE_URL },
      /`apiKey` must be/,
    ],
    [
      'enabled: "false"',
      { apiKey: 'k', apiBaseUrl: API_BASE_URL, enabled: 'false' },
      /`enabled` must be true or false/,
    ],
    [
      'enabled: 1',
      { apiKey: 'k', apiBaseUrl: API_BASE_URL, enabled: 1 },
      /`enabled` must be true or false/,
    ],
    [
      'enabled: null',
      { apiKey: 'k', apiBaseUrl: API_BASE_URL, enabled: null },
      /`enabled` must be true or false/,
    ],
    [
      'identity: an object',
      { apiKey: 'k', apiBaseUrl: API_BASE_URL, identity: {} },
      /`identity` must be a function/,
    ],
  ];

  test.each(CASES)(
    '%s is a configuration error, not a throw',
    async (_name, options, message) => {
      let sdk!: PushNotifications;
      expect(() => {
        sdk = construct(options);
      }).not.toThrow();

      expect(errors.length).toBe(1);
      expect(String(errors[0][0])).toMatch(message);
      const error = await expectEveryMethodRejects(sdk);
      expect(error.message).toMatch(message);
      expect(env.listenerCounts()).toEqual(ONE_SET_OF_LISTENERS);
      expect(env.fetchCalls).toEqual([]);
    },
  );

  test('`enabled: "false"` (a string from an environment variable): a push and an identify make no request', async () => {
    const sdk = init({ enabled: 'false' });

    await expectPushShowsNothing(2);
    const error = await sdk.identify({ id: 'user-1' }).catch((e) => e);

    expect(error.code).toBe('configuration_error');
    expect(env.fetchCalls).toEqual([]);
    expect(env.pushManagerCalls).toBe(0);
    expect(env.storage).toEqual({});
  });

  test('an option whose getter throws a value without a prototype is a configuration error, not a throw', async () => {
    // `String()` throws for this value: the text of the error cannot come
    // from it.
    const options = {
      apiBaseUrl: API_BASE_URL,
      get apiKey(): string {
        throw Object.create(null);
      },
    };

    let sdk!: PushNotifications;
    expect(() => {
      sdk = construct(options);
    }).not.toThrow();

    expect(errors.length).toBe(1);
    const error = await expectEveryMethodRejects(sdk);
    expect(error.message).toBe('a value that cannot be converted to a string');
    expect(env.listenerCounts()).toEqual(ONE_SET_OF_LISTENERS);
    expect(env.fetchCalls).toEqual([]);
  });

  test('`enabled` and `identity` left out, or `undefined`, are not errors', async () => {
    init({ enabled: undefined, identity: undefined });
    init({ enabled: true });

    expect(errors).toEqual([]);
  });
});

describe('a listener that cannot be added (T34-A 4)', () => {
  test('no throw, a configuration error, a push shows nothing, and constructing again adds no duplicate', async () => {
    const action = (globalThis as any).chrome.action.onClicked;
    const addListener = action.addListener;
    action.addListener = () => {
      throw new Error('action is not available');
    };

    let sdk!: PushNotifications;
    expect(() => {
      sdk = init();
    }).not.toThrow();

    expect(errors.length).toBe(1);
    const error = await expectEveryMethodRejects(sdk);
    expect(error.message).toContain(
      'could not add its listeners: action is not available',
    );
    // Whatever was added before the failure reads the failed instance.
    expect(env.listenerCounts().push).toBe(1);
    await expectPushShowsNothing(3);
    expect(env.fetchCalls).toEqual([]);

    // The listeners added after the one that failed are in place all the
    // same: a click on a notification an earlier worker showed is handled.
    const afterFirst = env.listenerCounts();
    expect(afterFirst).toEqual({ ...ONE_SET_OF_LISTENERS, actionClicked: 0 });
    init();
    expect(env.listenerCounts()).toEqual(afterFirst);

    action.addListener = addListener;
    const valid = init();
    expect(env.listenerCounts()).toEqual(ONE_SET_OF_LISTENERS);
    expect((await valid.reset()).status).toBe('registered');
  });
});

describe('constructing again in the same worker (T34-A 5)', () => {
  test('failed, then valid: a single set of listeners, registration works, pushes display', async () => {
    const failed = init({ apiBaseUrl: 'nope' });
    await expectPushShowsNothing(4);

    const sdk = init();

    expect(env.listenerCounts()).toEqual(ONE_SET_OF_LISTENERS);
    expect((await sdk.reset()).status).toBe('registered');
    await push(5);
    expect(env.active.has('5')).toBe(true);
    expect(env.feedbackTypes(5)).toEqual(['delivered']);
    // The first instance stays what it was.
    await expectEveryMethodRejects(failed);
    expect(errors.length).toBe(1);
  });

  test('valid, then failed: the methods reject, pushes are not displayed, and a grant registers nothing', async () => {
    env.withoutNotificationsPermission();
    await init().reset();
    env.grantNotifications();
    await sleep(20);
    expect(env.fetchCalls.length).toBeGreaterThan(0);
    env.fetchCalls.length = 0;
    env.subscribeCalls.length = 0;
    env.removeNotificationsPermission();
    await sleep(5);

    const sdk = init({ apiKey: '' });

    expect(env.listenerCounts()).toMatchObject({
      push: 1,
      permissionAdded: 1,
      message: 1,
    });
    await expectEveryMethodRejects(sdk);

    // The grant only adds the notification listeners.
    env.grantNotifications();
    env.dispatchMessage({ type: 'pushto:permission-granted' });
    await sleep(20);
    expect(env.listenerCounts()).toEqual(ONE_SET_OF_LISTENERS);
    expect(env.subscribeCalls).toEqual([]);

    await expectPushShowsNothing(6);
    expect(env.fetchCalls).toEqual([]);
  });
});

describe('logging (T34-A 6)', () => {
  test('one console.error per construction, not one per call', async () => {
    const sdk = init({ apiBaseUrl: 'nope' });
    expect(errors.length).toBe(1);
    expect(String(errors[0][0])).toMatch(
      /^\[PushTo\] PushNotifications could not start: .*\. Every method rejects with this error, and no request is made\.$/,
    );
    // The message ends in a full stop of its own: it is not doubled.
    expect(String(errors[0][0])).not.toContain('..');

    await expectEveryMethodRejects(sdk);
    await expectEveryMethodRejects(sdk);
    expect(errors.length).toBe(1);

    init({ apiBaseUrl: 'nope' });
    expect(errors.length).toBe(2);
  });

  test('a configuration that starts logs nothing', () => {
    init();
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
  });
});

describe('the extension URL (T34-A 7)', () => {
  test('a failing chrome.runtime.getURL is still a rejection of the call, not of the construction', async () => {
    (globalThis as any).chrome.runtime.getURL = () => {
      throw new Error('Extension context invalidated.');
    };

    const sdk = init();
    expect(errors).toEqual([]);

    const error = await sdk.reset().catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PushToApiError);
    expect(error.message).toMatch(/^Failed to read the extension URL: /);
    await expect(sdk.subscribe()).rejects.toThrow(
      'Failed to read the extension URL',
    );
    // The calls that do not need it work.
    expect((await sdk.getState()).permission).toBe('granted');
    expect(errors).toEqual([]);
  });
});

describe('a notification left by an earlier worker (T34-A 8)', () => {
  test('a click in a failed instance opens its link and removes its entry; a close removes its entry; nothing is posted', async () => {
    await init().reset();
    await push(7, { url: 'https://example.com/seven' });
    await push(8);
    expect(Object.keys(env.storage['pt_notifications'])).toEqual(['7', '8']);

    env.restartWorker();
    init({ apiBaseUrl: 'nope' });
    env.fetchCalls.length = 0;

    env.click('7');
    env.userClose('8');
    await sleep(20);

    expect(env.tabsCreateCalls).toEqual([{ url: 'https://example.com/seven' }]);
    expect(env.active.size).toBe(0);
    expect(env.storage['pt_notifications']).toEqual({});
    expect(env.fetchCalls).toEqual([]);
  });
});
