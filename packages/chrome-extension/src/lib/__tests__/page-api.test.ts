/**
 * The page API and the worker bridge (1.2.0): the functions of
 * `@push-to/chrome-extension/page` send the service worker a message, and
 * the SDK there answers it. What must hold throughout: only a page of this
 * extension can make the SDK do anything, the extension's own messages are
 * left alone, and the page entry holds no worker code. Mocked environment
 * in ./test-env.ts; no network. The page and the worker share one realm
 * here: the mocked `chrome.runtime.sendMessage` is what separates them.
 *
 * Run: bun test src/lib/__tests__/page-api.test.ts
 * (run from packages/chrome-extension)
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as publicApi from '../../index';
import * as pageApi from '../../page';
import { rebuildError, serializeError } from '../errors';
import { IdentitySource } from '../identity-source';
import { PushNotifications } from '../pushto-chrome-extension';
import { IdentityAnswer } from '../types';
import {
  API_BASE_URL,
  IDENTITY_SECRET,
  installMocks,
  jsonResponse,
  NO_RESPONSE,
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
  // The one line an SDK constructed with `enabled: false` logs.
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

async function signedIn(id: string) {
  return { id, hash: await userHash(IDENTITY_SECRET, id) };
}

/** The registration at startup runs in a task of its own; this waits it out. */
const settle = () => sleep(25);

const GRANTED = { type: 'pushto:permission-granted' };
/** What a page function sends. */
const call = (method: unknown, v: unknown = 1) => ({
  type: 'pushto:call',
  v,
  method,
});
const METHODS = [
  'getState',
  'subscribe',
  'unsubscribe',
  'identityChanged',
] as const;

const registrations = () =>
  env.fetchCalls.filter(
    (c) => c.method === 'POST' && c.path === '/v1/subscriptions',
  );
const deletions = () =>
  env.fetchCalls.filter(
    (c) => c.method === 'DELETE' && c.path === '/v1/subscriptions',
  );
const sentCalls = () =>
  env.sentMessages
    .filter((m) => m?.type === 'pushto:call')
    .map((m) => m.method as string);

/**
 * Everything a call to the SDK could change or cause, without asking the
 * SDK (a `getState()` here would itself touch `pushManager`).
 */
const footprint = () =>
  JSON.stringify({
    local: env.storage,
    session: env.session,
    requests: env.fetchCalls.length,
    pushManager: env.pushManagerCalls,
    browserUnsubscribes: env.unsubscribeCalls,
    generation: (IdentitySource as any).current,
    alarms: [...env.alarms.entries()],
    onScreen: [...env.active.keys()],
  });

async function rejection(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    (value) => {
      throw new Error(`resolved with ${JSON.stringify(value)}`);
    },
    (error) => error,
  );
}

describe('round trips (T34-E 1)', () => {
  test('getState() from a page is the worker getState()', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });

    const fromPage = await pageApi.getState();
    expect(fromPage).toEqual(await pushTo.getState());
    expect(fromPage).toMatchObject({
      status: 'on',
      enabled: true,
      externalId: 'user-1',
      permission: 'granted',
    });
    expect(sentCalls()).toEqual(['getState']);
  });

  test('getState() carries registrationError as the worker reports it', async () => {
    const pushTo = init();
    env.intercept = (c) =>
      c.path === '/v1/subscriptions'
        ? jsonResponse(403, {
            error: { code: 'invalid_user_hash', message: 'no' },
          })
        : undefined;
    await pushTo.identify({ id: 'user-1', hash: 'bad' }).catch(() => undefined);

    const fromPage: any = await pageApi.getState();
    expect(fromPage).toEqual(await pushTo.getState());
    expect(fromPage.status).toBe('pending');
    expect(fromPage.registrationError).toMatchObject({
      code: 'invalid_user_hash',
      status: 403,
    });
  });

  test('unsubscribe() and subscribe() run in the worker and return its results', async () => {
    const pushTo = init();
    const registered = await pushTo.identify({ id: 'user-1' });

    expect(await pageApi.unsubscribe()).toBeUndefined();
    expect(deletions().length).toBe(1);
    expect(env.unsubscribeCalls).toBe(1);
    expect(await pushTo.getState()).toMatchObject({
      status: 'off',
      optedOut: true,
    });

    const result = await pageApi.subscribe();
    expect(result).toEqual({
      status: 'registered',
      userId: registered.userId,
      endpointId: registered.endpointId,
      externalId: 'user-1',
    });
    expect(await pushTo.getState()).toMatchObject({
      status: 'on',
      optedOut: false,
    });
    // Asked again from the worker: the same answer the page got would come.
    expect((await pushTo.subscribe()).status).toBe('unchanged');
    expect((await pageApi.subscribe()).status).toBe('unchanged');
  });

  test('identityChanged() asks the callback in the worker and returns its result', async () => {
    const app = application();
    const pushTo = init({ identity: app.identity });
    await settle();
    expect(app.calls).toBe(1);
    expect((await pushTo.getState()).externalId).toMatch(/^anon:/);

    const user = await signedIn('user-1');
    app.answer = () => user;
    const result = await pageApi.identityChanged();
    expect(result).toMatchObject({
      status: 'registered',
      externalId: 'user-1',
    });
    expect(app.calls).toBe(2);
    expect(registrations().slice(-1)[0].body).toMatchObject({
      external_id: 'user-1',
      user_hash: user.hash,
    });

    // Sign-out from the page.
    app.answer = () => null;
    expect((await pageApi.identityChanged()).externalId).toMatch(/^anon:/);
    expect((await pageApi.getState()).status).toBe('on');
  });

  test('the worker method is called before the listener returns, and the channel is kept open', async () => {
    const pushTo = init({ identity: () => null });
    await settle();

    for (const method of METHODS) {
      let calledSynchronously = false;
      (pushTo as any)[method] = () => {
        calledSynchronously = true;
        return Promise.resolve(`${method} ran`);
      };
      const { returned, responded, responses } = env.dispatchMessage(
        call(method),
        SENDERS.popup,
      );
      // Nothing was awaited in between: `identityChanged()` holds pushes
      // back from the moment it is called.
      expect(calledSynchronously).toBe(true);
      expect(returned).toEqual([true]);
      expect(responded).toBe(false);
      await sleep(2);
      expect(responses).toEqual([
        { pushto: 1, ok: true, value: `${method} ran` },
      ]);
    }
  });

  test('a push that arrives right after identityChanged() was sent from a page is held back', async () => {
    const userA = await signedIn('user-a');
    const app = application(() => userA);
    init({ identity: app.identity });
    await settle();
    expect(await env.push(notification(1))).toBe(1);
    expect(env.active.size).toBe(1);

    // The callback does not answer yet: the user is signing out.
    let answer!: (value: IdentityAnswer) => void;
    app.answer = () => new Promise<IdentityAnswer>((r) => (answer = r));
    const changed = pageApi.identityChanged();
    await env.push(notification(2));
    expect(env.createCalls.length).toBe(1);

    answer(null);
    expect((await changed).externalId).toMatch(/^anon:/);
    // The previous user's notification is off the screen.
    expect(env.active.size).toBe(0);
  });

  test('a page that is gone when the answer is ready loses the reply, and nothing else', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });

    const [listener] = env.runtimeOnMessage.listeners;
    const returned = listener(call('unsubscribe'), SENDERS.popup, () => {
      throw new Error('Attempting to use a disconnected port object');
    });
    expect(returned).toBe(true);
    await sleep(20);

    expect((await pushTo.getState()).status).toBe('off');
    expect(deletions().length).toBe(1);
  });
});

function notification(notificationId: number) {
  return { title: 't', body: 'b', notification_id: notificationId, data: {} };
}

describe('errors across the boundary (T34-E 2)', () => {
  test('a PushToApiError keeps status, code, message and details', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    await pushTo.unsubscribe();
    env.intercept = (c) =>
      c.path === '/v1/subscriptions'
        ? jsonResponse(403, {
            error: {
              code: 'invalid_user_hash',
              message: 'user_hash is not valid for this external_id',
              details: { hint: 'rotate', attempts: [1, 2] },
            },
          })
        : undefined;

    const inWorker = await rejection(pushTo.subscribe());
    const inPage = await rejection(pageApi.subscribe());

    expect(inPage).toBeInstanceOf(pageApi.PushToApiError);
    expect(inPage.name).toBe('PushToApiError');
    expect(inPage.status).toBe(403);
    expect(inPage.code).toBe('invalid_user_hash');
    expect(inPage.message).toBe('user_hash is not valid for this external_id');
    expect(inPage.details).toEqual({ hint: 'rotate', attempts: [1, 2] });
    expect({ ...inPage, message: inPage.message }).toEqual({
      ...inWorker,
      message: inWorker.message,
    });
  });

  test('identity_unavailable arrives with its details.reason', async () => {
    const app = application();
    init({ identity: app.identity });
    await settle();
    app.answer = () => {
      throw new Error('session expired');
    };

    const error = await rejection(pageApi.identityChanged());
    expect(error).toBeInstanceOf(pageApi.PushToApiError);
    expect(error.status).toBe(0);
    expect(error.code).toBe('identity_unavailable');
    expect(error.details).toEqual({ reason: 'error' });
    expect(error.message).toContain('session expired');
  });

  test('a TypeError stays a TypeError', async () => {
    const pushTo = init();
    const inWorker = await rejection(pushTo.identityChanged());
    const inPage = await rejection(pageApi.identityChanged());

    expect(inWorker).toBeInstanceOf(TypeError);
    expect(inPage).toBeInstanceOf(TypeError);
    expect(inPage).not.toBeInstanceOf(pageApi.PushToApiError);
    expect(inPage.message).toBe(inWorker.message);
    expect(inPage.message).toContain('needs the identity option');
  });

  test('any other error arrives as an Error with its name and message', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    // The browser refuses to remove the subscription.
    env.subscription.unsubscribe = async () => {
      throw new DOMException('the push service is unreachable', 'AbortError');
    };

    const error = await rejection(pageApi.unsubscribe());
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(pageApi.PushToApiError);
    expect(error).not.toBeInstanceOf(TypeError);
    expect(error.name).toBe('AbortError');
    expect(error.message).toBe('the push service is unreachable');
  });

  test('serializeError writes JSON; rebuildError reads whatever arrives', () => {
    const api = new pageApi.PushToApiError({
      status: 429,
      code: 'rate_limited',
      message: 'slow down',
      details: { retry_after: 30, scope: 'address' },
    });
    const wire = JSON.parse(JSON.stringify(serializeError(api)));
    expect(wire).toEqual({
      name: 'PushToApiError',
      message: 'slow down',
      status: 429,
      code: 'rate_limited',
      details: { retry_after: 30, scope: 'address' },
    });
    const rebuilt: any = rebuildError(wire);
    expect(rebuilt).toBeInstanceOf(pageApi.PushToApiError);
    expect({ ...rebuilt }).toEqual({ ...api });

    // No `details` key when there are none.
    expect(
      serializeError(
        new pageApi.PushToApiError({ status: 0, code: 'c', message: 'm' }),
      ),
    ).toEqual({ name: 'PushToApiError', message: 'm', status: 0, code: 'c' });
    expect(serializeError(new RangeError('too far'))).toEqual({
      name: 'RangeError',
      message: 'too far',
    });
    // Something that is not an error was thrown.
    expect(serializeError('just a string')).toEqual({
      name: 'Error',
      message: 'just a string',
    });
    expect(serializeError(undefined)).toEqual({
      name: 'Error',
      message: 'undefined',
    });
    // `String()` throws for this one: the reply is still written.
    expect(serializeError(Object.create(null))).toEqual({
      name: 'Error',
      message: 'a value that cannot be converted to a string',
    });

    const range = rebuildError({ name: 'RangeError', message: 'too far' });
    expect(range).toBeInstanceOf(Error);
    expect(range.name).toBe('RangeError');
    expect(range.message).toBe('too far');
    expect(rebuildError({ name: 'TypeError', message: 'bad' })).toBeInstanceOf(
      TypeError,
    );
    // Not a `PushToApiError` without its status and code.
    const partial = rebuildError({ name: 'PushToApiError', message: 'm' });
    expect(partial).not.toBeInstanceOf(pageApi.PushToApiError);
    expect(partial.name).toBe('PushToApiError');
    for (const garbage of [undefined, null, 42, 'text', [], {}]) {
      const error = rebuildError(garbage);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe('unknown error');
    }
  });
});

describe('the sender check (T34-E 3)', () => {
  const OWN = 'ext-test-id';
  const ACCEPTED = [
    ['a popup, with no tab', SENDERS.popup],
    ['an extension page in a tab', SENDERS.pageInTab],
    ['an offscreen document, with no tab', SENDERS.offscreen],
    // Chrome before 80 gives no `origin`.
    [
      'a page whose sender has a url and no origin',
      { id: OWN, url: `chrome-extension://${OWN}/options.html` },
    ],
  ] as const;
  const REFUSED: [string, Record<string, unknown> | null][] = [
    ['a content script (an https: url, with a tab)', SENDERS.contentScript],
    [
      'a content script whose sender has no origin',
      { id: OWN, url: 'https://example.com/', tab: { id: 8 } },
    ],
    ['a page of another extension', SENDERS.otherExtension],
    [
      "another extension's id with this extension's origin and url",
      { ...SENDERS.popup, id: 'another-extension-id' },
    ],
    ['a sender with an id and neither origin nor url', { id: OWN }],
    ['a sender with nothing', {}],
    ['a sender without an id', { ...SENDERS.popup, id: undefined }],
    [
      "this extension's id with another extension's origin",
      {
        id: OWN,
        origin: 'chrome-extension://another-extension-id',
        url: `chrome-extension://${OWN}/popup.html`,
      },
    ],
    [
      "a web origin with this extension's url",
      {
        id: OWN,
        origin: 'https://example.com',
        url: `chrome-extension://${OWN}/popup.html`,
      },
    ],
    [
      'an origin that starts with this extension id as a prefix of a longer host',
      { id: OWN, origin: `chrome-extension://${OWN}-longer` },
    ],
    [
      'a url that starts with this extension id as a prefix of a longer host',
      { id: OWN, url: `chrome-extension://${OWN}-longer/popup.html` },
    ],
    [
      'a url whose host only begins with this extension id',
      { id: OWN, url: `chrome-extension://${OWN}.example.com/popup.html` },
    ],
    [
      "a web url that contains this extension's url",
      { id: OWN, url: `https://example.com/chrome-extension://${OWN}/` },
    ],
    [
      "this extension's host under another scheme",
      { id: OWN, origin: `https://${OWN}`, url: `https://${OWN}/popup.html` },
    ],
    ['an opaque origin', { id: OWN, origin: 'null' }],
    [
      'an origin with a trailing slash',
      { id: OWN, origin: `chrome-extension://${OWN}/` },
    ],
    ['an empty origin', { id: OWN, origin: '' }],
    ['an empty url', { id: OWN, url: '' }],
  ];

  for (const [who, sender] of ACCEPTED) {
    test(`accepted: ${who}`, async () => {
      const app = application();
      const pushTo = init({ identity: app.identity });
      await settle();
      await pushTo.unsubscribe();

      expect(await env.ask(call('subscribe'), sender)).toMatchObject({
        pushto: 1,
        ok: true,
        value: { status: 'registered' },
      });
      expect(await env.ask(call('getState'), sender)).toMatchObject({
        pushto: 1,
        ok: true,
        value: { status: 'on', optedOut: false },
      });
      expect(await env.ask(call('identityChanged'), sender)).toMatchObject({
        pushto: 1,
        ok: true,
        value: { status: 'unchanged' },
      });
      expect(await env.ask(call('unsubscribe'), sender)).toEqual({
        pushto: 1,
        ok: true,
      });
      expect((await pushTo.getState()).status).toBe('off');
    });
  }

  for (const [who, sender] of REFUSED) {
    test(`refused, and nothing happens: ${who}`, async () => {
      const userA = await signedIn('user-a');
      const app = application(() => userA);
      const pushTo = init({ identity: app.identity });
      await settle();
      expect(await env.push(notification(1))).toBe(1);

      // Twice: registered (where `unsubscribe` and `identityChanged` would
      // do something), then opted out (where `subscribe` would).
      for (const optedOut of [false, true]) {
        if (optedOut) {
          await pushTo.unsubscribe();
        }
        // Signed in as someone else by now: an `identityChanged` that got
        // through would register that user.
        const userB = await signedIn('user-b');
        app.answer = () => userB;
        const callsBefore = app.calls;
        const before = footprint();

        for (const method of METHODS) {
          const { returned, responses } = env.dispatchMessage(
            call(method),
            sender,
          );
          // Answered at once, with nothing left running.
          expect(returned).toEqual([undefined]);
          expect(responses).toEqual([
            {
              pushto: 1,
              ok: false,
              error: {
                name: 'PushToApiError',
                status: 0,
                code: 'sender_not_allowed',
                message: expect.stringContaining(
                  'Only a page of this extension',
                ),
              },
            },
          ]);
        }
        await sleep(20);

        expect(footprint()).toBe(before);
        expect(app.calls).toBe(callsBefore);
        const state = await pushTo.getState();
        expect(state.externalId).toBe('user-a');
        expect(state.status).toBe(optedOut ? 'off' : 'on');
        expect(state.optedOut).toBe(optedOut);
        // The gate was not closed by the refused `identityChanged`.
        expect(state.deliveryBlocked).toBe(optedOut ? 'opted_out' : undefined);
        app.answer = () => userA;
      }
    });
  }

  test('a sender that is refused learns nothing about the call: the check comes before the version and the method', () => {
    init();
    for (const message of [call('subscribe', 2), call('noSuchMethod')]) {
      const { responses } = env.dispatchMessage(message, SENDERS.contentScript);
      expect((responses[0] as any).error.code).toBe('sender_not_allowed');
    }
  });

  test('the page functions run from a content script: every one is refused', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    await pushTo.unsubscribe();
    env.pageSender = SENDERS.contentScript;
    const before = footprint();

    for (const run of [
      pageApi.subscribe,
      pageApi.unsubscribe,
      pageApi.identityChanged,
    ]) {
      const error = await rejection(run());
      expect(error).toBeInstanceOf(pageApi.PushToApiError);
      expect(error.status).toBe(0);
      expect(error.code).toBe('sender_not_allowed');
    }
    expect(await pageApi.getState()).toEqual({
      status: 'unavailable',
      error: {
        code: 'sender_not_allowed',
        message: expect.stringContaining('Only a page of this extension'),
      },
    });
    expect(footprint()).toBe(before);

    // `enableNotifications()` from there asks for nothing it can use: the
    // worker refuses the `subscribe` that follows.
    (env.manifest as any).permissions = ['notifications'];
    expect((await rejection(pageApi.enableNotifications())).code).toBe(
      'sender_not_allowed',
    );
    expect(footprint()).toBe(before);
    expect((await pushTo.getState()).status).toBe('off');
  });

  test('an extension URL that cannot be read, or is not one, lets nobody in', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    const before = footprint();
    const runtime = (globalThis as any).chrome.runtime;
    const getURL = runtime.getURL;

    for (const broken of [
      () => '',
      () => undefined,
      () => 'chrome-extension://',
      () => {
        throw new Error('Extension context invalidated.');
      },
    ]) {
      runtime.getURL = broken;
      for (const sender of [
        SENDERS.popup,
        SENDERS.contentScript,
        { id: 'ext-test-id', url: 'https://example.com/' },
      ]) {
        const { returned, responses } = env.dispatchMessage(
          call('unsubscribe'),
          sender,
        );
        expect(returned).toEqual([undefined]);
        expect((responses[0] as any).error.code).toBe('sender_not_allowed');
      }
    }
    runtime.getURL = getURL;
    await sleep(10);
    expect(footprint()).toBe(before);
  });

  test('the grant message is taken from a page of this extension: it is never answered, and the worker registers', async () => {
    for (const sender of [
      SENDERS.popup,
      SENDERS.pageInTab,
      SENDERS.offscreen,
    ]) {
      env.restartWorker();
      env.fetchCalls.length = 0;
      delete env.storage['pt_registration'];
      env.withoutNotificationsPermission();
      const pushTo = init();
      await pushTo.identify({ id: 'user-1' });
      expect(registrations().length).toBe(0);

      env.grantNotifications({ fireEvent: false });
      const { returned, responded } = env.dispatchMessage(GRANTED, sender);
      expect(returned).toEqual([undefined]);
      expect(responded).toBe(false);
      await sleep(20);

      expect(registrations().map((c) => c.body.external_id)).toEqual([
        'user-1',
      ]);
      expect((await pushTo.getState()).status).toBe('on');
    }
  });

  // 1.1.0 took the message from any sender with the extension's id. A
  // content script has that id, and with the `identity` option the message
  // makes the SDK call the application's callback and register.
  for (const withIdentity of [false, true]) {
    test(`the grant message from anything else is ignored: a content script, a sender with only { id }, another extension (${withIdentity ? 'with' : 'without'} the identity option)`, async () => {
      env.withoutNotificationsPermission();
      const app = { calls: 0 };
      const pushTo = init(
        withIdentity
          ? {
              identity: () => {
                app.calls++;
                return { id: 'user-1' };
              },
            }
          : {},
      );
      if (!withIdentity) {
        await pushTo.identify({ id: 'user-1' });
      }
      await settle();
      env.grantNotifications({ fireEvent: false });
      const before = footprint();

      for (const sender of [
        SENDERS.contentScript,
        'ext-test-id',
        { id: 'ext-test-id', tab: { id: 8 } },
        SENDERS.otherExtension,
        {},
        null,
      ]) {
        for (let times = 0; times < 5; times++) {
          const { returned, responded } = env.dispatchMessage(GRANTED, sender);
          expect(returned).toEqual([undefined]);
          expect(responded).toBe(false);
        }
      }
      await sleep(20);

      // No callback call, no request, no change in storage.
      expect(app.calls).toBe(0);
      expect(registrations().length).toBe(0);
      expect(footprint()).toBe(before);

      // And from a page of the extension it still works.
      env.dispatchMessage(GRANTED, SENDERS.popup);
      await sleep(20);
      expect(registrations().map((c) => c.body.external_id)).toEqual([
        'user-1',
      ]);
      expect(app.calls).toBe(withIdentity ? 1 : 0);
    });
  }
});

describe('foreign messages (T34-E 4)', () => {
  const FOREIGN: unknown[] = [
    { type: 'my-app:get-state' },
    // The extension's own messages under the same prefix.
    { type: 'pushto:something' },
    { type: 'pushto:call:subscribe', v: 1, method: 'subscribe' },
    { type: 'pushto:call ', v: 1, method: 'subscribe' },
    { type: ' pushto:call', v: 1, method: 'subscribe' },
    { type: 'PUSHTO:CALL', v: 1, method: 'subscribe' },
    { type: 'pushto:calls', v: 1, method: 'subscribe' },
    { type: ['pushto:call'], v: 1, method: 'subscribe' },
    { type: { toString: () => 'pushto:call' }, v: 1, method: 'subscribe' },
    { v: 1, method: 'subscribe' },
    { type: undefined, v: 1, method: 'subscribe' },
    { pushto: 1, method: 'subscribe' },
    'pushto:call',
    'subscribe',
    null,
    undefined,
    42,
    true,
    [],
    {},
  ];

  test('the listener returns undefined and never calls sendResponse', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    await pushTo.unsubscribe();
    const before = footprint();

    for (const message of FOREIGN) {
      for (const sender of [SENDERS.popup, SENDERS.contentScript, null]) {
        const { returned, responded, responses } = env.dispatchMessage(
          message,
          sender,
        );
        expect(returned).toEqual([undefined]);
        expect(responded).toBe(false);
        await sleep(0);
        expect(responses).toEqual([]);
      }
    }
    await sleep(10);
    expect(footprint()).toBe(before);
  });

  test('also in an instance that could not start, and with enabled: false', async () => {
    for (const options of [{ apiBaseUrl: 'nope' }, { enabled: false }]) {
      env.restartWorker();
      init(options);
      for (const message of FOREIGN) {
        const { returned, responded } = env.dispatchMessage(
          message,
          SENDERS.popup,
        );
        expect(returned).toEqual([undefined]);
        expect(responded).toBe(false);
      }
    }
    await sleep(10);
    expect(env.fetchCalls).toEqual([]);
  });

  test("the extension's own listener still answers its own messages, next to the SDK's", async () => {
    init();
    env.runtimeOnMessage.addListener(
      (message: any, _sender: unknown, sendResponse: (r: unknown) => void) => {
        if (message?.type === 'pushto:something') {
          sendResponse({ mine: true });
        } else if (message?.type === 'my-app:later') {
          setTimeout(() => sendResponse({ later: true }), 5);
          return true;
        }
        return undefined;
      },
    );

    expect(await env.ask({ type: 'pushto:something' })).toEqual({ mine: true });
    expect(await env.ask({ type: 'my-app:later' })).toEqual({ later: true });
    // Nobody answers this one: the SDK did not take the channel.
    expect(await env.ask({ type: 'my-app:fire-and-forget' })).toBe(NO_RESPONSE);
    // And the page API still reaches the SDK past that listener.
    expect((await pageApi.getState()).status).toBe('pending');
  });

  test('a call the SDK in the worker does not know is answered at once with sdk_unavailable, and does nothing', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    const before = footprint();

    for (const message of [
      call('subscribe', 2),
      call('subscribe', '1'),
      call('subscribe', null),
      call('subscribe', 0),
      call('subscribe', true),
      { type: 'pushto:call', method: 'subscribe' },
      { type: 'pushto:call', v: 1 },
      { type: 'pushto:call' },
      call('sendTestNotification'),
      call('identify'),
      call('reset'),
      call('registerPushSubscription'),
      // Names every object has: not looked up on the instance.
      call('constructor'),
      call('toString'),
      call('__proto__'),
      call('pageCall'),
      call('sync'),
      call(undefined),
      call(null),
      call(['subscribe']),
      call({ toString: () => 'unsubscribe' }),
      call(' unsubscribe'),
      call('Unsubscribe'),
    ]) {
      const { returned, responses } = env.dispatchMessage(
        message,
        SENDERS.popup,
      );
      expect(returned).toEqual([undefined]);
      expect(responses.length).toBe(1);
      expect(responses[0]).toMatchObject({
        pushto: 1,
        ok: false,
        error: { name: 'PushToApiError', status: 0, code: 'sdk_unavailable' },
      });
      expect((responses[0] as any).error.message).toContain(
        'The SDK in the service worker does not support',
      );
    }
    await sleep(10);
    expect(footprint()).toBe(before);
    expect((await pushTo.getState()).status).toBe('on');
  });
});

describe('no SDK answering (T34-E 5)', () => {
  const expectUnavailable = async () => {
    const state: any = await pageApi.getState();
    expect(state.status).toBe('unavailable');
    expect(state.error.code).toBe('sdk_unavailable');
    expect(typeof state.error.message).toBe('string');
    expect(Object.keys(state)).toEqual(['status', 'error']);

    for (const run of [
      pageApi.subscribe,
      pageApi.unsubscribe,
      pageApi.identityChanged,
    ]) {
      const error = await rejection(run());
      expect(error).toBeInstanceOf(pageApi.PushToApiError);
      expect(error.status).toBe(0);
      expect(error.code).toBe('sdk_unavailable');
      expect(error.message).toContain('No Push To SDK in the service worker');
    }
    return state;
  };

  test('no SDK in the worker: no listener', async () => {
    expect(env.runtimeOnMessage.listeners.length).toBe(0);
    const state = await expectUnavailable();
    expect(state.error.message).toContain('Receiving end does not exist. The');
    expect(env.fetchCalls).toEqual([]);
  });

  test('a worker that does not receive the message', async () => {
    init();
    env.deliverMessages = false;
    await expectUnavailable();
    expect(env.fetchCalls).toEqual([]);
  });

  test('the SDK before 1.2.0: a listener that ignores the call', async () => {
    let received = 0;
    // The listener of 1.1.0, as it was in `PermissionWatcher`.
    env.runtimeOnMessage.addListener((message: any, sender: any): undefined => {
      received++;
      if (
        message?.type === 'pushto:permission-granted' &&
        sender?.id === 'ext-test-id'
      ) {
        throw new Error('not in this test');
      }
      return undefined;
    });

    const state = await expectUnavailable();
    expect(state.error.message).toContain(
      'The message port closed before a response was received. The',
    );
    expect(received).toBe(4);
  });

  test('a foreign reply: a catch-all listener of the extension answers first', async () => {
    for (const reply of [
      { ok: true },
      { ok: true, value: { status: 'on' } },
      { pushto: 2, ok: true, value: { status: 'on' } },
      { pushto: '1', ok: true },
      { pushto: 1 },
      { pushto: 1, ok: 'yes' },
      'ok',
      null,
      42,
    ]) {
      env.restartWorker();
      env.runtimeOnMessage.addListener(
        (_message: unknown, _sender: unknown, sendResponse: any) => {
          sendResponse(reply);
        },
      );
      init();
      const state = await expectUnavailable();
      expect(state.error.message).toContain('the reply is not from the SDK');
    }
  });

  test('no runtime to send with, or one that throws', async () => {
    init();
    const runtime = (globalThis as any).chrome.runtime;
    runtime.sendMessage = () => {
      throw new Error('Extension context invalidated.');
    };
    const state = await expectUnavailable();
    expect(state.error.message).toContain('Extension context invalidated. The');

    delete (globalThis as any).chrome.runtime;
    await expectUnavailable();
    delete (globalThis as any).chrome;
    await expectUnavailable();
  });

  test('a runtime that answers through the promise it returns is used too', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    const runtime = (globalThis as any).chrome.runtime;

    // The callback is never called.
    runtime.sendMessage = (message: unknown) => env.ask(message);
    expect((await pageApi.getState()).status).toBe('on');
    expect(await pageApi.unsubscribe()).toBeUndefined();
    expect((await pageApi.subscribe()).status).toBe('registered');

    runtime.sendMessage = () =>
      Promise.reject(new Error('Could not establish connection.'));
    const state = await expectUnavailable();
    expect(state.error.message).toContain(
      'Could not establish connection. The',
    );

    // Nobody answered: the promise form resolves with nothing.
    runtime.sendMessage = () => Promise.resolve(undefined);
    await expectUnavailable();
  });

  test('the promise form of the mocked sendMessage resolves to the reply, and to `undefined` when no listener answered', async () => {
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    const runtime = (globalThis as any).chrome.runtime;
    const sendMessage = runtime.sendMessage;

    expect(
      await sendMessage({ type: 'pushto:call', v: 1, method: 'getState' }),
    ).toMatchObject({ pushto: 1, ok: true, value: { status: 'on' } });
    // A listener got it and none answered: Chrome 151 resolved with
    // `undefined` (README, "Observed there").
    expect(await sendMessage({ type: 'not-for-the-sdk' })).toBeUndefined();

    // The page API through that form alone: the callback is never called.
    runtime.sendMessage = (message: unknown) => sendMessage(message);
    expect((await pageApi.getState()).status).toBe('on');
  });

  test('enableNotifications() rejects like subscribe()', async () => {
    (env.manifest as any).permissions = ['notifications'];
    const error = await rejection(pageApi.enableNotifications());
    expect(error).toBeInstanceOf(pageApi.PushToApiError);
    expect(error.code).toBe('sdk_unavailable');
  });
});

describe('the modes of the SDK in the worker (T34-E 6)', () => {
  test('enabled: false answers normally and reports enabled: false', async () => {
    const pushTo = init({ enabled: false });

    const state: any = await pageApi.getState();
    expect(state).toEqual(await pushTo.getState());
    expect(state.enabled).toBe(false);
    expect(state.status).toBe('pending');

    expect((await pageApi.subscribe()).status).toBe('disabled');
    expect(await pageApi.unsubscribe()).toBeUndefined();
    expect((await pageApi.getState()).status).toBe('off');
    expect((await pageApi.subscribe()).status).toBe('disabled');
    expect((await pageApi.enableNotifications()).status).toBe('pending');

    expect(env.fetchCalls).toEqual([]);
    expect(env.subscribeCalls).toEqual([]);
  });

  test('enabled: false with the identity option: identityChanged() from a page asks the callback and sends nothing', async () => {
    const app = application(() => ({ id: 'user-1', hash: 'h' }));
    init({ enabled: false, identity: app.identity });
    await settle();
    expect(app.calls).toBe(0);

    expect(await pageApi.identityChanged()).toEqual({
      status: 'disabled',
      externalId: 'user-1',
    });
    expect(app.calls).toBe(1);
    expect(env.fetchCalls).toEqual([]);
  });

  test('an instance that could not start: getState() is unavailable with configuration_error, every other call rejects with it', async () => {
    const pushTo = init({ apiBaseUrl: 'nope' });
    const inWorker = await rejection(pushTo.getState());
    expect(inWorker.code).toBe('configuration_error');
    expect(errors.length).toBe(1);

    expect(await pageApi.getState()).toEqual({
      status: 'unavailable',
      error: { code: 'configuration_error', message: inWorker.message },
    });
    // The message is the one the constructor logged.
    expect(String(errors[0][0])).toContain(inWorker.message.replace(/\.$/, ''));

    for (const run of [
      pageApi.subscribe,
      pageApi.unsubscribe,
      pageApi.identityChanged,
      pageApi.enableNotifications,
    ]) {
      const error = await rejection(run());
      expect(error).toBeInstanceOf(pageApi.PushToApiError);
      expect(error.status).toBe(0);
      expect(error.code).toBe('configuration_error');
      expect(error.message).toBe(inWorker.message);
    }
    expect(env.fetchCalls).toEqual([]);
    expect(env.storage).toEqual({});
    // Logged once, at construction: not once per page call.
    expect(errors.length).toBe(1);
  });

  test('a failed instance refuses a content script like any other', async () => {
    init({ apiBaseUrl: 'nope' });
    expect(
      await env.ask(call('getState'), SENDERS.contentScript),
    ).toMatchObject({ ok: false, error: { code: 'sender_not_allowed' } });
  });

  test('the instance constructed last answers, through the one listener', async () => {
    init({ apiBaseUrl: 'nope' });
    expect((await pageApi.getState()).status).toBe('unavailable');

    const pushTo = init();
    expect(env.listenerCounts().message).toBe(1);
    await pushTo.identify({ id: 'user-1' });
    expect((await pageApi.getState()).status).toBe('on');

    init({ enabled: false });
    expect(await pageApi.getState()).toMatchObject({ enabled: false });

    init({ apiKey: '' });
    expect(env.listenerCounts().message).toBe(1);
    expect(await pageApi.getState()).toMatchObject({
      status: 'unavailable',
      error: { code: 'configuration_error' },
    });
    expect((await rejection(pageApi.subscribe())).code).toBe(
      'configuration_error',
    );
  });

  test('outside a service worker no listener exists: a page gets sdk_unavailable', async () => {
    env.outsideServiceWorker();
    init();
    expect(errors.length).toBe(1);
    expect(env.listenerCounts().message).toBe(0);

    expect(await pageApi.getState()).toMatchObject({
      status: 'unavailable',
      error: { code: 'sdk_unavailable' },
    });
    expect((await rejection(pageApi.subscribe())).code).toBe('sdk_unavailable');
  });
});

describe('enableNotifications() (T34-E 7)', () => {
  const REQUEST = { permissions: ['notifications'] };
  /** `notifications` under `optional_permissions`, not granted yet. */
  const optionalPermission = () => {
    (env.manifest as any).optional_permissions = ['notifications'];
    env.withoutNotificationsPermission();
  };
  /** The user says yes: the worker has the API from then on. */
  const userGrants = (options: { fireEvent?: boolean } = {}) => {
    (globalThis as any).chrome.permissions.request = (query: any) => {
      env.permissionRequestCalls.push(query);
      env.grantNotifications({ fireEvent: options.fireEvent === true });
      return Promise.resolve(true);
    };
  };

  test('with an optional permission, chrome.permissions.request is called synchronously, before the first await', async () => {
    optionalPermission();
    init();
    userGrants();

    const pending = pageApi.enableNotifications();
    // Still inside the user gesture: nothing was awaited, nothing was sent.
    expect(env.permissionRequestCalls).toEqual([REQUEST]);
    expect(env.sentMessages).toEqual([]);
    await pending;
  });

  test('the user declines: no subscribe is sent, and it resolves to the state', async () => {
    optionalPermission();
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    env.permissionRequestAnswer = false;

    const state = await pageApi.enableNotifications();
    expect(state).toEqual(await pushTo.getState());
    expect(state.status).toBe('permission_required');
    expect(env.permissionRequestCalls).toEqual([REQUEST]);
    // Neither the grant message nor a call that changes anything.
    expect(env.sentMessages).toEqual([call('getState')]);
    expect(env.fetchCalls).toEqual([]);
  });

  test('the user grants: it sends subscribe and resolves to on', async () => {
    optionalPermission();
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    userGrants();

    const state = await pageApi.enableNotifications();
    expect(state).toEqual(await pushTo.getState());
    expect(state).toMatchObject({
      status: 'on',
      permission: 'granted',
      externalId: 'user-1',
    });
    expect(env.sentMessages).toEqual([
      GRANTED,
      call('subscribe'),
      call('getState'),
    ]);
    // The grant message and `subscribe` both reach the worker: one request.
    expect(registrations().map((c) => c.body.external_id)).toEqual(['user-1']);
  });

  for (const fireEvent of [false, true]) {
    test(`the user grants, with the identity option${fireEvent ? ' (permissions.onAdded reaches the worker too)' : ''}: the callback is asked once, one registration, with the hash`, async () => {
      optionalPermission();
      const user = await signedIn('user-1');
      const app = application(() => user);
      init({ identity: app.identity });
      await settle();
      // Not asked without the permission.
      expect(app.calls).toBe(0);
      userGrants({ fireEvent });

      const state = await pageApi.enableNotifications();
      await settle();
      expect(state.status).toBe('on');
      expect(registrations().map((c) => c.body)).toMatchObject([
        { external_id: 'user-1', user_hash: user.hash },
      ]);
      // The grant and `subscribe` both reach the worker; the second joins
      // the registration the first started.
      expect(app.calls).toBe(1);
    });
  }

  test('opted out, with the identity option: the opt-out ends, the callback is asked once, one registration', async () => {
    (env.manifest as any).optional_permissions = ['notifications'];
    const user = await signedIn('user-1');
    const app = application(() => user);
    const pushTo = init({ identity: app.identity });
    await settle();
    await pushTo.unsubscribe();
    env.removeNotificationsPermission();
    await settle();
    const callsBefore = app.calls;
    const registeredBefore = registrations().length;
    userGrants({ fireEvent: true });

    const state = await pageApi.enableNotifications();
    await settle();
    expect(state).toMatchObject({
      status: 'on',
      optedOut: false,
      externalId: 'user-1',
    });
    expect(app.calls).toBe(callsBefore + 1);
    expect(registrations().length).toBe(registeredBefore + 1);
  });

  test("with notifications in the manifest's permissions, there is no request call", async () => {
    (env.manifest as any).permissions = ['storage', 'notifications'];
    const pushTo = init();

    const state = await pageApi.enableNotifications();
    expect(env.permissionRequestCalls).toEqual([]);
    expect(state).toEqual(await pushTo.getState());
    expect(state.status).toBe('on');
    expect(env.sentMessages).toEqual([call('subscribe'), call('getState')]);
    expect(registrations().length).toBe(1);
  });

  test('listed as required and as optional: required decides', async () => {
    (env.manifest as any).permissions = ['notifications'];
    (env.manifest as any).optional_permissions = ['notifications'];
    init();
    expect((await pageApi.enableNotifications()).status).toBe('on');
    expect(env.permissionRequestCalls).toEqual([]);
  });

  test('with an opt-out and a grant, the opt-out ends', async () => {
    optionalPermission();
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    await pushTo.unsubscribe();
    expect((await pushTo.getState()).status).toBe('off');
    userGrants();

    // The grant alone leaves the opt-out in place (1.1.0, unchanged).
    expect(await pageApi.requestNotificationPermission()).toBe(true);
    await sleep(20);
    expect((await pushTo.getState()).status).toBe('off');
    expect(registrations().length).toBe(0);

    const state = await pageApi.enableNotifications();
    expect(state).toMatchObject({
      status: 'on',
      optedOut: false,
      externalId: 'user-1',
    });
    expect(registrations().length).toBe(1);
  });

  test('an optional permission that is already granted is asked for again, and the opt-out ends', async () => {
    (env.manifest as any).optional_permissions = ['notifications'];
    const pushTo = init();
    await pushTo.identify({ id: 'user-1' });
    await pushTo.unsubscribe();

    const state = await pageApi.enableNotifications();
    // Chrome answers `true` without a prompt for a permission it holds.
    expect(env.permissionRequestCalls).toEqual([REQUEST]);
    expect(state).toMatchObject({ status: 'on', optedOut: false });
  });

  test('a request Chrome refuses rejects, and nothing is sent to the worker', async () => {
    optionalPermission();
    init();
    (globalThis as any).chrome.permissions.request = () => {
      throw new Error('This function must be called during a user gesture');
    };

    const error = await rejection(pageApi.enableNotifications());
    expect(error.message).toContain('user gesture');
    expect(env.sentMessages).toEqual([]);
    expect(env.fetchCalls).toEqual([]);
  });

  test('a manifest that cannot be read, or lists the permission nowhere: the request is made', async () => {
    init();
    const runtime = (globalThis as any).chrome.runtime;

    // Nowhere in the manifest: Chrome refuses such a request, which tells
    // the developer what is missing.
    void pageApi.enableNotifications().catch(() => undefined);
    expect(env.permissionRequestCalls).toEqual([REQUEST]);

    for (const manifest of [
      () => {
        throw new Error('Extension context invalidated.');
      },
      () => undefined,
      () => ({ permissions: 'notifications' }),
      () => ({ permissions: ['notification', 'notifications '] }),
    ]) {
      env.permissionRequestCalls.length = 0;
      runtime.getManifest = manifest;
      void pageApi.enableNotifications().catch(() => undefined);
      expect(env.permissionRequestCalls).toEqual([REQUEST]);
    }
    await sleep(20);
  });
});

describe('an asleep worker (T34-E 8)', () => {
  test('after a restart and construction at top level, a page call is answered', async () => {
    await init().identify({ id: 'user-1' });

    env.restartWorker();
    expect(env.listenerCounts().message).toBe(0);
    // The message wakes the worker: its script runs, then the message is
    // dispatched.
    const pushTo = init();
    expect(env.listenerCounts().message).toBe(1);

    const state = await pageApi.getState();
    expect(state).toEqual(await pushTo.getState());
    expect(state).toMatchObject({ status: 'on', externalId: 'user-1' });
    expect(await pageApi.unsubscribe()).toBeUndefined();
    expect((await pageApi.getState()).status).toBe('off');
  });

  test('with the identity option: the call and the registration at startup do not get in each other’s way', async () => {
    const userA = await signedIn('user-a');
    const app = application(() => userA);
    init({ identity: app.identity });
    await settle();
    expect(registrations().length).toBe(1);

    // A browser restart, and the user signs out in the popup that woke the
    // worker.
    env.restartBrowser();
    init({ identity: app.identity });
    app.answer = () => null;
    const result = await pageApi.identityChanged();
    await settle();

    expect(result.externalId).toMatch(/^anon:/);
    expect(await pageApi.getState()).toMatchObject({
      status: 'on',
      externalId: result.externalId,
    });
    expect(registrations().length).toBe(2);
    expect(env.listenerCounts().message).toBe(1);
  });
});

describe('page entry contents (T34-E 9)', () => {
  const source = (relative: string) =>
    fileURLToPath(new URL(`../../${relative}`, import.meta.url));
  /** The modules a file loads when it runs: imports of types are erased. */
  const runtimeImports = (relative: string) =>
    new Bun.Transpiler({ loader: 'ts' })
      .scanImports(readFileSync(source(relative), 'utf8'))
      .map((entry) => entry.path)
      .sort();

  test('src/page.ts imports only ./lib/errors and types', () => {
    expect(runtimeImports('page.ts')).toEqual(['./lib/errors']);
    // And that module loads nothing in turn.
    expect(runtimeImports('lib/errors.ts')).toEqual([]);

    // Every module named in the file, and how it is imported.
    const code = readFileSync(source('page.ts'), 'utf8');
    const statements = [
      ...code.matchAll(
        /^(import|export)\s+(type\s+)?(?:\{[^}]*\}|\*)\s+from\s+'([^']+)';/gm,
      ),
    ].map(([, , type, path]) => ({ path, typeOnly: type !== undefined }));
    expect(statements.map((s) => s.path).sort()).toEqual([
      './lib/errors',
      './lib/types',
      './lib/types',
    ]);
    for (const statement of statements) {
      expect(statement.typeOnly).toBe(statement.path === './lib/types');
    }
    expect(code.match(/\bfrom\s+'/g)?.length).toBe(statements.length);
    expect(code).not.toMatch(/\bimport\s*\(|\brequire\s*\(/);
  });

  test('the bundled page entry contains neither pushManager nor ServiceWorkerGlobalScope', async () => {
    const bundle = async (relative: string) => {
      const built = await Bun.build({
        entrypoints: [source(relative)],
        target: 'browser',
        format: 'esm',
      });
      expect(built.success).toBe(true);
      expect(built.outputs.length).toBe(1);
      return built.outputs[0].text();
    };

    const page = await bundle('page.ts');
    expect(page).not.toContain('pushManager');
    expect(page).not.toContain('ServiceWorkerGlobalScope');
    expect(page).not.toContain('storage.local');
    expect(page).not.toContain('fetch(');
    // What it is there for.
    expect(page).toContain('pushto:call');
    expect(page).toContain('PushToApiError');

    // The same check finds both in the worker entry.
    const worker = await bundle('index.ts');
    expect(worker).toContain('pushManager');
    expect(worker).toContain('ServiceWorkerGlobalScope');
  });
});

describe('exports (T34-E 10)', () => {
  test('the page entry exports the six functions and the error class', () => {
    expect(Object.keys(pageApi).sort()).toEqual([
      'PushToApiError',
      'enableNotifications',
      'getState',
      'identityChanged',
      'requestNotificationPermission',
      'subscribe',
      'unsubscribe',
    ]);
    for (const name of [
      'enableNotifications',
      'getState',
      'identityChanged',
      'requestNotificationPermission',
      'subscribe',
      'unsubscribe',
    ] as const) {
      expect(typeof pageApi[name]).toBe('function');
    }
  });

  test('the main entry still exports requestNotificationPermission and PushToApiError, and none of the other page functions', () => {
    expect(publicApi.requestNotificationPermission).toBe(
      pageApi.requestNotificationPermission,
    );
    expect(publicApi.PushToApiError).toBe(pageApi.PushToApiError);
    expect(Object.keys(publicApi).sort()).toEqual([
      'PushNotifications',
      'PushToApiError',
      'requestNotificationPermission',
    ]);
  });
});
