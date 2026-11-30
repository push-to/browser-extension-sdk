# @push-to/chrome-extension

Push notifications for Chrome extensions (Manifest V3) through the Push To
API. The SDK runs in your extension's background service worker: it
subscribes the browser, registers it for a user, displays the notifications
you send and reports what the user did with them. A second entry,
`@push-to/chrome-extension/page`, lets your popup or options page read the
state and turn notifications on and off.

Contents:
[Quick start](#quick-start) ·
[Identity](#identity) ·
[Identity verification](#identity-verification) ·
[Page API](#page-api) ·
[Lifecycle and deletion](#lifecycle-and-deletion) ·
[Verify your integration](#verify-your-integration) ·
[What the SDK sends](#what-the-sdk-sends) ·
[What the SDK owns in your extension](#what-the-sdk-owns-in-your-extension) ·
[Store listing and privacy policy](#store-listing-and-privacy-policy) ·
[`userVisibleOnly`](#uservisibleonly) ·
[API reference](#api-reference) ·
[Migrating](#migrating) ·
[Development](#development)

## Install

```sh
npm install @push-to/chrome-extension
```

The package has no runtime dependencies. Its type declarations do not need
`@types/chrome`.

## Quick start

You need two Push To API keys of the same tenant:

- a **browser key**: a key with **no permissions**. It ships inside your
  extension, so treat it as public. All it can do is read the VAPID public
  key, register / remove / test this browser's own subscription and report
  feedback.
- a **sending key** (permission `sending`): stays on your server. It sends
  notifications and manages users.

Which path you take depends on one thing: does your extension already have
users?

- [New extension](#path-a-a-new-extension): declare `notifications` as a
  normal permission.
- [Extension with existing users](#path-b-an-extension-that-already-has-users):
  declare it as an **optional** permission and ask for it from a button.
  Chrome shows the warning "Display notifications" for this permission, and
  when an update adds a permission with a warning, the extension is disabled
  for everyone who already installed it until they accept the new permission
  ([permission warnings](https://developer.chrome.com/docs/extensions/develop/concepts/permission-warnings),
  [Web Push in extensions](https://developer.chrome.com/docs/extensions/how-to/integrate/web-push)).
  An optional permission avoids that.

### Path A: a new extension

**1. Manifest**

```json
{
  "manifest_version": 3,
  "background": { "service_worker": "background.js" },
  "permissions": ["notifications", "alarms", "storage"],
  "action": {}
}
```

- `"type": "module"` (inside `"background"`) is what lets the service worker
  file use the `import` statement. Add it when `background.js` itself
  contains `import`; a bundler that emits one file without `import`
  statements does not need it.
- No `host_permissions` are needed: the API answers cross-origin requests
  (CORS) on every route the SDK calls.
- `"action": {}` is optional. With it the SDK can set and clear the toolbar
  badge (a notification's `data.badge`); without it badges are skipped.
- `chrome.tabs.create`, which opens a notification's link, does not need the
  `tabs` permission.

**2. Service worker**

The snippets in this guide import the package by name
(`'@push-to/chrome-extension'`), which needs a bundler (esbuild, Vite,
webpack, Rollup, …): Chrome cannot resolve a package name in an extension's
service worker or page.

Without a bundler, copy two files from the package into your extension and
import them by relative path:

- `node_modules/@push-to/chrome-extension/dist/index.js` for the service
  worker: `import { PushNotifications } from './vendor/pushto.js';`, with
  `"type": "module"` in the manifest's `"background"`;
- `node_modules/@push-to/chrome-extension/dist/page.js` for a page:
  `import { getState, enableNotifications } from './vendor/pushto-page.js';`
  in a `<script type="module">`.

Each of the two is one self-contained file.

```js
// background.js
import { PushNotifications } from '@push-to/chrome-extension';

// At the top level of the file, not inside a callback.
const pushTo = new PushNotifications({
  apiKey: 'your-browser-key',
  // Who is signed in. The SDK calls this whenever it is about to register.
  identity: async () => {
    const user = await getSignedInUser(); // your code
    if (!user) return null; // nobody is signed in
    return fetchPushIdentity(); // your code: { id, hash } from your server; throws if it fails
  },
});
```

That is the whole worker. With the `identity` option the SDK registers this
browser by itself: after the worker starts, when the permission is granted,
and again, with a growing wait, after an attempt that failed or that Chrome
cut short by stopping the worker. It asks your callback each
time it is about to register and not otherwise, so a worker start within 24
hours of the last registration calls nobody and sends nothing. See
[The `identity` option](#the-identity-option) for when the callback is
called and what it must return. An extension without a sign-in passes
`identity: () => null`.

`new PushNotifications(...)` **must run synchronously at the top level of the
service worker**, not inside `chrome.runtime.onInstalled` or another
callback: Chrome starts a terminated worker to deliver a push, an alarm or a
notification click, and only listeners that were added while the worker
script first ran receive that event. The constructor adds the listeners and
makes no request; with the `identity` option the first registration runs
after the worker script has finished. It never throws: a configuration it
cannot start with is logged with `console.error` and does not stop the rest
of your worker (see [Configuration errors](#configuration-errors)).

**Without a callback**, as in 1.1, your worker tells the SDK who is signed in
on every start:

```js
// background.js
import { PushNotifications } from '@push-to/chrome-extension';

const pushTo = new PushNotifications({
  apiKey: 'your-browser-key',
});

// On every service-worker start. Signed in: identify. Signed out: reset.
async function syncPushIdentity() {
  const user = await getSignedInUser(); // your code
  const result = user
    ? await pushTo.identify({ id: user.id, hash: user.pushToHash })
    : await pushTo.reset();
  console.log('push registration', result);
}
syncPushIdentity().catch((error) => console.warn('push registration failed', error));
```

A service worker script cannot use top-level `await`, so handle the promises
with `.then` / `.catch` or inside an `async` function.

Calling `identify` / `reset` on every start is cheap: when nothing changed in
the last 24 hours it makes no request and resolves with
`status: 'unchanged'`. It is also safe after the user turned notifications
off with `unsubscribe()`: the call registers nothing then and resolves with
`status: 'unsubscribed'`. Only `subscribe()` turns them back on.

**3. Sign-in and sign-out.** With the `identity` option, call
`identityChanged()` once your sign-in or sign-out has succeeded:
`pushTo.identityChanged()` in the worker, or `identityChanged()` from
`@push-to/chrome-extension/page` in the page that holds your sign-in form.
Without a callback, call `pushTo.identify({ id, hash })` when the user signs
in and `pushTo.reset()` when they sign out. See [Identity](#identity).

**4. A switch in one of your pages** (popup, options page, side panel).
Optional on this path, where notifications are on from the install; it is
what gives the user a way to turn them off.

```js
// options.js
import { getState, enableNotifications, unsubscribe } from '@push-to/chrome-extension/page';

// `toggle` is your <input type="checkbox">.
async function render() {
  const state = await getState(); // never rejects
  toggle.checked = state.status === 'on' || state.status === 'pending';
  toggle.disabled = state.status === 'unavailable';
}

toggle.addEventListener('change', async () => {
  try {
    // First call in the handler, with no `await` before it: turning
    // notifications on may ask for the permission, and Chrome needs the
    // click for that.
    await (toggle.checked ? enableNotifications() : unsubscribe());
  } catch (error) {
    console.warn('notifications switch', error);
  }
  await render();
});
render();
```

Each of these functions sends a message to the SDK in your service worker,
which checks that it comes from a page of your extension and runs the
method there. Your worker needs no `chrome.runtime.onMessage` code for it.
See [Page API](#page-api).

**5. Check it.** See [Verify your integration](#verify-your-integration).

### Path B: an extension that already has users

**1. Manifest**: `notifications` goes in `optional_permissions`.

```json
{
  "manifest_version": 3,
  "background": { "service_worker": "background.js" },
  "permissions": ["alarms", "storage"],
  "optional_permissions": ["notifications"],
  "action": { "default_popup": "popup.html" }
}
```

The notes of Path A apply. Check the other permissions your update adds
against Chrome's
[list of permission warnings](https://developer.chrome.com/docs/extensions/reference/permissions-list)
in the same way.

**2. Service worker**: exactly the code of Path A. Nothing has to be guarded:

- The constructor never throws because the permission is missing. It adds
  every listener it can and leaves out the `chrome.notifications` ones.
- Without the permission nothing is subscribed and nothing is sent. With the
  `identity` option the SDK does not call your callback by itself until the
  permission is there. `identify` / `reset` resolve with
  `status: 'permission_required'` instead of rejecting, and the SDK
  remembers the identity you asked for.
- When the permission is granted, the SDK in the service worker adds its
  notification listeners and registers: with the `identity` option it asks
  your callback at that moment and registers the answer; without it, it
  registers the remembered identity. It learns of the grant in two ways, and
  you write neither: `chrome.permissions.onAdded`, and a message that the
  page functions of step 3 send after the grant, which the SDK accepts from
  a page of your extension only.
  Chrome does not document whether `permissions.onAdded` is delivered to a
  service worker, and we have not yet confirmed it on a real device; the
  message is there so that the flow does not depend on it.

**3. A button in one of your pages** (popup, options page, side panel):

```js
// popup.js
import { enableNotifications } from '@push-to/chrome-extension/page';

document.querySelector('#enable-notifications').addEventListener('click', async () => {
  // First thing in the click handler, with no `await` before it.
  const state = await enableNotifications();
  showNotificationsEnabled(state.status === 'on' || state.status === 'pending'); // your code
});
```

`enableNotifications()` asks for the permission and, if the user accepts,
calls `subscribe()` in your service worker; it resolves to the state
afterwards (see [`enableNotifications()`](#enablenotifications)). Chrome
only accepts a permission request made inside a user gesture, such as a
click handler; an `await` on something else before it can lose the gesture,
which is why it must be the first call. For a switch that also turns
notifications off, use the code of Path A, step 4, unchanged: it works on
both paths.

Without `enableNotifications()`, as in 1.1, ask for the permission alone:

```js
// popup.js
import { requestNotificationPermission } from '@push-to/chrome-extension/page';

document.querySelector('#enable-notifications').addEventListener('click', async () => {
  // First thing in the click handler, with no `await` before it.
  const granted = await requestNotificationPermission();
  showNotificationsEnabled(granted); // your code
});
```

`requestNotificationPermission()` calls
`chrome.permissions.request({ permissions: ['notifications'] })` and resolves
to whether the user accepted. After a grant it sends your service worker one
message, `{ type: 'pushto:permission-granted' }`, which the SDK there handles
(your own `chrome.runtime.onMessage` listeners see it too and can ignore
it). The SDK takes that message from a page of your extension only; from a
content script it is ignored. It does not end an `unsubscribe()`: only
`subscribe()` does.

The `/page` entry contains the page functions and the error class and
nothing else, so it is safe in a page: no service-worker code is loaded.

**4. What registers if the grant does not.** Two things are not yet
confirmed on a real Chrome:

- whether `permissions.onAdded` reaches the service worker (covered by the
  message above);
- whether a service worker that is already running gets
  `chrome.notifications` and a working `pushManager` the moment the
  permission is granted, or only after it restarts. The SDK attaches its
  notification listeners wherever the API first appears.

With the `identity` option there is nothing for you to do about either: a
registration that fails on the grant, or that the worker does not live to
finish, is tried again on the [retry schedule](#retries), and every worker
start checks whether one is due. **Without a callback, keep calling
`identify` / `reset` on every
service-worker start**, as in the code of Path A: if the registration made
on the grant fails, it is logged and the call on the next worker start
makes it.

Without a callback there is one more case, after a browser restart, in
which that call is what registers: an identity given with a `hash` (or
`email`, `name`, …) that was still waiting for the permission. Those fields
are kept for the browser session only (see
[storage](#what-the-sdk-owns-in-your-extension)), so the SDK waits for your
`identify` instead of registering without them. With the `identity` option
the SDK asks your callback on the grant, so the registration carries the
hash you have then.

**5. Check it.** `getState()` shows each step:

| Moment | `status` | `permission` | `subscribed` | `registered` |
| --- | --- | --- | --- | --- |
| Before the user clicks the button | `permission_required` | `missing` | `false` | `false` |
| After the grant, until the registration has finished | `pending` | `granted` | `false`, then `true` | `false` |
| After the grant, once the registration finished | `on` | `granted` | `true` | `true` |

If the last row does not show up within a few seconds of the grant, reload
the extension once and look again: then the registration was made at the
worker start, and we would like to hear about it (with your Chrome version).
In a new browser profile the first registration can take longer, because
the browser has to create its first push subscription: see
[Retries](#retries).

## Identity

There are two ways to tell the SDK who is signed in. Both end in the same
registration, with the same rules for delivery:

- [the `identity` option](#the-identity-option): a function the SDK calls
  when it needs to know. The SDK then registers by itself, and you report a
  sign-in or sign-out with [`identityChanged()`](#identitychanged);
- [`identify` and `reset`](#identify-and-reset): your worker calls them on
  every start, on sign-in and on sign-out, and fetches, keeps and retries
  the hash itself.

### The `identity` option

```ts
interface PushSubscriptionOptions {
  // …
  identity?: () => IdentityAnswer | Promise<IdentityAnswer>;
}

/** The signed-in user (with its `id`), or `null` when nobody is signed in. */
type IdentityAnswer = (User & { id: string | number }) | null;
```

**What to return.** The signed-in user: its `id`, its `hash` when
[identity verification](#identity-verification) is on, and any of `email`,
`name`, `imageUrl`, `language`, as for `identify`. Or `null` when nobody is
signed in, which registers the anonymous subscriber as `reset()` does. A
plain value or a promise.

- **If you cannot produce the hash, throw.** Never return the `id` without
  it: the SDK would register the id with no proof, which the API refuses
  once enforcement is on (`403 user_hash_required`).
- **When there is no hash, leave `hash` out, or `undefined`.** That is an
  answer without a proof, as when verification is off. Any other `hash` that
  is not a non-empty string (`null`, `''`, only whitespace, a number) is a
  mistake in the callback and is refused like a bad `id`: nothing is
  registered.
- `undefined` is not a sign-out. A callback that forgets its `return` would
  otherwise sign the user out on the server, so only `null` means "nobody".
- The `id` is held to what `identify` accepts: a non-empty string, or a
  number that is a safe integer.
- The answer is read once, right after the callback returns: each of the
  six members a single time, also when the object has getters or is a
  `Proxy`. What was checked is what is registered.
- Do not cache inside the callback: the SDK asks again whenever it is about
  to register. Of an answer it keeps only the `id`, in
  `chrome.storage.local`, with a flag for whether there was more than the
  id; the `hash` and the other fields are sent with the registration and
  stored nowhere.

**A failure** is a callback that throws, rejects, returns anything else, or
does not settle within 10 seconds. Nothing is registered, the failure is
logged (`console.warn`; `console.error` for an answer that is not one,
which is a bug in the callback), `getState().registrationError` says why,
and the SDK tries again on the [retry schedule](#retries). What the
callback returned is never logged.

**What the callback throws is logged, and its message travels.** The error
is passed to `console.warn` as it is, and its message is copied into the
`identity_unavailable` error that `subscribe()` and `identityChanged()`
reject with, which a page that called them receives. So do not put
personal data in an error your callback throws: `new Error('no hash for ' +
email)` puts the address in the console and in the page. Only the error's
code is stored.

**When it is called.** Whenever the SDK is about to register on its own, and
on every `identityChanged()`:

| Trigger | The callback is called |
| --- | --- |
| The service worker starts | When a registration is due (see below), and not before the time the last failure, or the last attempt the worker did not live to finish, set for the next attempt. The first call comes after your worker script has finished running, so the callback may use anything the script defines after the constructor. |
| The `notifications` permission is granted, as `chrome.permissions.onAdded` reports it | When a registration is due. It does not wait for a retry time: the grant is the user's action. |
| The `notifications` permission is granted, as the message of a page reports it (`requestNotificationPermission()`) | When a registration is due, and not before a retry time, as at a worker start: a page can send that message as often as it likes. `enableNotifications()` is not held up by this, because it calls `subscribe()`. |
| The retry alarm fires | When a registration is due. |
| `subscribe()` | After it ended the opt-out, when a registration is due, also without the `notifications` permission (the answer is remembered and the result is `permission_required`). Otherwise it resolves `unchanged` without asking. |
| `identityChanged()` | Always, with a call of its own: also after `unsubscribe()`, without the permission and with `enabled: false`. |
| `identify`, `reset`, `registerPushSubscription` | Never. They register what they are given. |

A registration is **due** unless the SDK holds one that is under 24 hours
old and was made with the same `apiKey`, `apiBaseUrl` and `vapidPublicKey`,
for the identity it remembers and the browser's current push subscription,
and no `identityChanged()` is still waiting for its answer. So every worker
start within 24 hours of a registration calls nobody and sends nothing,
also after a browser restart; and a build with another key or host
registers at its first worker start.

By itself (the first four rows) the SDK does **not call** the callback:

- while no registration is due;
- after `unsubscribe()`, until `subscribe()`;
- while the extension does not hold the `notifications` permission;
- with [`enabled: false`](#a-build-that-sends-nothing-enabled-false);
- in an instance that [could not start](#configuration-errors).

Your own calls go further. `subscribe()` ends the opt-out and then asks,
also without the permission; it does not ask while no registration is due,
or with `enabled: false`. `identityChanged()` is the exception to all of
these but the last: it always asks.

Registrations the SDK starts at the same time share one call: a grant that
arrives while the one at startup is waiting for your callback costs you one
call and one request, and so does a click on a switch that grants the
permission and calls `subscribe()` (`enableNotifications()`). A retry alarm
or a `subscribe()` that comes while an `identityChanged()` is waiting for
your callback joins that call too, and if it fails, the failure is counted
once. In steady state that is one call per registration, about one a day
per install.

#### Retries

With the `identity` option a registration that failed is tried again by the
SDK. After the first failure in a row it waits 1 minute, after the second 5
minutes, after the third 30 minutes, and 6 hours after every later one.

- Every kind of failure follows this schedule: a failing callback, no
  network, a refusal by the API (`401`, `403`, `422`, `503`).
- Each attempt asks your callback again, so a hash from a rotated secret or
  a server that is back is picked up without a call from your code.
- **Only an attempt made on schedule lengthens the wait**: the first
  failure, and each attempt made when the time set for it had come. An
  attempt made before that time (a permission grant, `subscribe()`,
  `identityChanged()`, `identify`, `reset`) that fails is reported in
  `registrationError`, and leaves the count and the time of the next
  attempt as they are. So a switch that is clicked ten times while your
  server is down does not push the next attempt out to 6 hours. The count
  starts over only after a registration succeeds.
- **A registration the worker did not live to finish is retried on the same
  schedule.** Chrome can stop a service worker in the middle of one (we
  have seen it do so while the browser was still creating the push
  subscription, see below). Nothing has failed then, so there is nothing
  to record as a failure. Before the SDK starts a registration by itself,
  it therefore writes the attempt down (`pt_registrationAttempt`) and sets
  the alarm as if the attempt had failed already. When the attempt ends
  the entry is removed, and the alarm with it unless a failure was
  recorded, which sets the alarm for its own time. An attempt that never
  ends counts as one more in a row, so a
  browser whose push subscription never completes is tried after 1 minute,
  5 minutes, 30 minutes and then every 6 hours, not every minute.
  `getState()` reports no `registrationError` for an attempt that is under
  way or was cut short; a first registration shows `status: 'pending'`
  meanwhile. This covers the registrations the SDK starts by itself, not
  your own calls.
- An alarm, `pt-retry`, wakes the worker at that time. Without
  `chrome.alarms` the attempt is made by the first worker start after it.
  An alarm fires once. If it fires in a worker whose own attempt has still
  not ended (something else kept that worker alive), the SDK sets it again
  at once, for the next step of the schedule, so that a worker that stops
  after that is still woken.
- The attempt at a worker start waits for that time, and so does one
  started by the page's grant message alone
  (`requestNotificationPermission()`). A grant that
  `chrome.permissions.onAdded` reports, `subscribe()`,
  `enableNotifications()`, `identityChanged()`, `identify` and `reset` do
  not wait.
- After the first hour, an install that keeps failing makes at most 4
  scheduled attempts a day: each is one call to your callback and, if it
  answers, one registration.

`getState().registrationError` reports the last failure and, as `retryAt`,
the time of the next attempt. Without the `identity` option the SDK does not
retry by itself: your next `identify` / `reset` call makes the registration
again.

What we saw in a real Chrome (Chrome for Testing 151, a new profile for
each run): with the API unreachable, the alarm started a stopped worker at
`retryAt` and the registration was made half a second later. And on 2 of 9
fresh installs Chrome stopped the worker about 30 seconds after the install
while the browser had not yet created the push subscription; on the other 7
the registration followed the key read by 2.5 to 25 seconds. That second
observation is why the attempt is written down first. The retry of such an
interrupted attempt is covered by tests against a mocked `chrome.*`, and has
not itself been watched in a real Chrome.

#### With `identify` and `reset`

The two ways can be mixed. An explicit `identify`, `reset` or
`registerPushSubscription` still registers exactly what it is given, at
once, and an answer the callback was asked for before that call is dropped.
But the next registration the SDK makes by itself asks the callback again,
so keep the two consistent: after `reset()`, the callback must return
`null`. An explicit call that fails is retried through the callback like
any other failure. An explicit `identify` still keeps its `hash` and other
fields in `chrome.storage.session`; the next answer of the callback that
the SDK applies removes them (see
[storage](#what-the-sdk-owns-in-your-extension)).

If a later build of yours drops the `identity` option, it must call
`identify` / `reset` on every service-worker start again, from its first
start: of the callback's answers the SDK kept the `id` alone, so it treats
an identity that had a `hash` or other fields as it does after a browser
restart, and waits for your `identify` instead of registering without them
(see [Path B](#path-b-an-extension-that-already-has-users), step 4).

### `identityChanged()`

```ts
pushTo.identityChanged(): Promise<RegistrationResult>
```

The callback alone does not notice a sign-in or a sign-out. Call
`identityChanged()` once one has succeeded, or the account was switched:
from the worker, or with `identityChanged()` of
`@push-to/chrome-extension/page` from the page that holds your form. It
needs the `identity` option; without it, it rejects with a `TypeError`.

- **From the moment it is called, no push is displayed in this service
  worker** until the change is confirmed (`getState()` shows
  `status: 'pending'` and `deliveryBlocked: 'identity_change_pending'`).
- **That is also stored, with a write that starts in the call itself**, a
  mark in `pt_identity`. Once it has landed, a worker or a browser that
  restarts still holds pushes back, and asks your callback again: when it
  starts, or, while the time an earlier failed or unfinished registration
  set for the next attempt is still ahead, when that time comes (see
  [Retries](#retries)). With `enabled: false` the SDK asks nothing by
  itself: pushes stay held back until your next `identityChanged()`,
  `identify` or `reset`. A worker that stops before that one storage write
  has landed has lost the call. The write does not wait for a request that
  is still running.
- The SDK asks your callback, remembers the answer as `identify` / `reset`
  would, taking its notifications off the screen when the user is a
  different one, and registers it. For the user who is already registered
  it changes nothing and usually sends no request.
- It resolves like `identify` ([The result](#the-result)): `registered`,
  `unchanged`, `permission_required`, `unsubscribed` (it does not end an
  opt-out) or `disabled`.
- It rejects with a [`PushToApiError`](#errors): `identity_unavailable` when
  the callback failed, or the API's refusal. After a failed callback the
  SDK cannot tell who is at the browser: pushes stay held back, its
  notifications are taken off the screen, and it tries again on the
  [retry schedule](#retries) (not with `enabled: false`, where nothing
  retries: call `identityChanged()` again).
- If `identify`, `reset` or another `identityChanged()` is called before the
  callback answers, this answer is dropped and the promise settles like
  that later call.
- If `PushNotifications` is constructed again in the same worker before the
  callback answers, and no such call follows, the answer is dropped all the
  same: the promise rejects with `identity_unavailable`
  (`details.reason: 'superseded'`), the SDK's notifications are taken off
  the screen, and pushes stay held back until the next `identityChanged()`,
  `identify` or `reset`, or the registration the new instance makes by
  itself.
- If the mark, or your callback's answer, cannot be written because
  `chrome.storage.local` is full, the SDK removes its cached registration
  instead, which needs no room: pushes are then held back, in this worker
  and the next, and `status` is `pending` until a registration can be
  stored again, also when the answer was the user who was already
  registered. This rests on a removal succeeding where a write fails,
  which we have not checked in a real Chrome; if neither works, only the
  worker that received the call holds pushes back. Any other storage error
  while the SDK writes the mark or remembers your callback's answer is
  treated the same way, after one more try: if the second try fails too,
  pushes are held back until the next registration succeeds.

**Call it on sign-in and sign-out only**, not on every auth event. A token
refresh is not a change of user (an auth library's change listener often
reports those too, for example `TOKEN_REFRESHED` in Supabase), and each
call asks your callback once and holds pushes back until it has answered.

**`reset()` clears the screen sooner.** On a sign-out, `identityChanged()`
takes the previous user's notifications off the screen when your callback
answers (or fails: 10 seconds at the latest), while `reset()` takes them
off at once. Nothing new is displayed in between in either case. Where that
matters, call `pushTo.reset()` in the worker for the sign-out; your
callback must then return `null`.

### `identify` and `reset`

```ts
pushTo.identify(user: User): Promise<RegistrationResult>
pushTo.reset(): Promise<RegistrationResult>
```

Without the `identity` option these two are how the SDK learns who is
signed in. With it they are not needed, and still work (see
[above](#with-identify-and-reset)).

**`identify({ id, hash?, email?, name?, imageUrl?, language? })`** — call it
when the user signs in, and on every service-worker start while they are
signed in. `id` is your own id for the user and is required (a `TypeError`
without one). A numeric `id` must be a safe integer; pass a larger one as a
string (see [Things to know](#things-to-know)). On the server:

- The user with `external_id` = `id` is found, or created if it does not
  exist. `email` and `name` are stored **only when the call creates the
  user**; an existing user is never changed from the extension (update it
  from your server with `POST /v1/users` and the sending key).
- This browser's push subscription becomes an active endpoint of that user.
- The same subscription is **disabled for every other user of your tenant**,
  in the same transaction. A browser is active for one user at a time.

**`reset()`** — call it when the user signs out. On the server:

- The browser's push subscription is registered under the anonymous user of
  this browser, `anon:<anonymousId>` (a random UUID the SDK generates once
  and keeps in `chrome.storage.local`).
- By the rule above it is **disabled for the user who was signed in**: that
  user's notifications no longer reach this browser. Their other browsers
  are not affected.
- The previous user's row stays on the server, with this browser's endpoint
  disabled. Deleting the user is a server-side call: see
  [Lifecycle and deletion](#lifecycle-and-deletion).

In the browser, `reset()` also drops what the SDK remembered about the
previous user (`id`, `hash`, `email`, `name`, …). This is best effort: if
the browser's storage cannot be written, the failure is logged and the call
goes on.

### Shared computers

When the signed-in user changes (`reset()` after
`identify`, or `identify` for a different id), the SDK also takes the
notifications it still has on screen away, with their stored state and
auto-dismiss alarms, and clears the toolbar badge if it set it. This happens
at once, before the request and whether or not the request succeeds, and no
`dismissed` is reported for them. Notifications your extension created itself
are not touched. Calling `reset()` or `identify` again for the same user (as
on every service-worker start) clears nothing, and neither does signing in
from the anonymous subscriber. An answer of the `identity` callback is
treated the same way at the moment the SDK applies it.

Delivery is a separate matter, and this is exactly what holds:

- **Until the API has confirmed the change** (`reset()` or the new
  `identify` resolved with `registered` or `unchanged`), the server still has
  the browser registered for the previous user. During that time the SDK
  displays **nothing** that arrives and reports nothing for it: a sign-out
  made offline does not leave the previous user's notifications appearing
  for the next person. So call `reset()` as part of your sign-out and, if it
  rejects (offline), call it again on the next service-worker start; until
  it succeeds this browser shows no notifications at all. When it does
  succeed, the screen is cleared once more. With the `identity` option the
  SDK makes that later attempt itself (see [Retries](#retries)).
- **From an `identityChanged()` call until its answer is applied** nothing
  is displayed either, whoever the browser is registered for: in between,
  the SDK does not know who is at the browser. This holds for as long as
  the callback keeps failing, and across a worker or browser restart once
  the mark the call writes has landed in storage (one write, started in the
  call itself; see [`identityChanged()`](#identitychanged)). A worker that
  stops before that write has landed has lost the call: the next worker
  displays what arrives for the user who was registered.
- **From an `unsubscribe()` call** nothing is displayed, also while a
  request made before it is still running.
- **Until the first registration has succeeded** the same holds. Once you
  have called `identify` / `reset`, nothing that arrives is displayed until
  a registration for that identity has succeeded: while the call resolves
  with `permission_required`, while a first `identify` keeps being refused,
  and between `subscribe()` and its registration after an `unsubscribe()`.
  Nothing the API sends to that identity can arrive before its registration
  exists; what is held back was addressed to whoever this browser was
  registered for before. A browser updated from 1.0 is the exception: the
  registration 1.0 cached does not say whom it was for, so nothing is held
  back until the first registration made by this version.
- **What can still be displayed:** a notification the API sent to the
  previous user *before* it confirmed the change, which the push service
  delivers to this browser only afterwards (the device was asleep or
  offline; a notification is kept by the push service for up to its TTL, 24
  hours by default). This is a known limit: a push message does not name
  its recipient, so once the change is confirmed the SDK cannot tell a
  message that was already on its way to the previous user from one for the
  new user, and shows it. If that matters for your content, send with a
  short `ttl`.
- A browser that was signed out is not otherwise special: notifications sent
  to the previous user after the change go to their other browsers only.

### The result

`identify`, `reset`, `subscribe()` and `identityChanged()` resolve to:

```ts
interface RegistrationResult {
  status: 'registered' | 'unchanged' | 'permission_required' | 'unsubscribed' | 'disabled';
  userId?: number;     // Push To's id of the user
  endpointId?: number; // Push To's id of this browser's endpoint
  externalId: string;  // your id, or `anon:<anonymousId>`
}
```

| `status` | Meaning |
| --- | --- |
| `registered` | The API was called and accepted the registration. |
| `unchanged` | Nothing changed since a registration under 24 hours old: no request was made. The ids are the ones of that registration. |
| `permission_required` | The extension does not hold the `notifications` permission. Nothing was sent; `userId` and `endpointId` are absent. The SDK registers by itself when the permission is granted, with one exception, which the `identity` option does not have: an identity given with more than an `id` (`hash`, `email`, …) after the browser has restarted is registered by your `identify` at startup instead (see [Path B](#path-b-an-extension-that-already-has-users), step 4). |
| `unsubscribed` | `unsubscribe()` was called and `subscribe()` not since. Nothing was subscribed or sent; `userId` and `endpointId` are absent. The identity is remembered, and `subscribe()` registers it. |
| `disabled` | The SDK was constructed with [`enabled: false`](#a-build-that-sends-nothing-enabled-false). The identity was remembered, and nothing was subscribed or sent; `userId` and `endpointId` are absent. With `enabled: false` this is the answer in every case, also after `unsubscribe()` and without the permission. |

`userId` is the `user_id` you pass to `POST /v1/notifications` to send to
this user.

`registerPushSubscription(user?)` is the older name for the same call and
keeps working: with a `user` that has an `id` it is `identify(user)`, without
a `user` it is `reset()`. It now resolves to the same `RegistrationResult`.
Prefer `identify` and `reset`.

**`subscribe()`** registers with the identity last given to `identify` /
`reset` (the anonymous subscriber if none was), or, with the `identity`
option, with the callback's answer. It is the one call that turns
notifications back on after `unsubscribe()`; see
[Turn notifications back on](#turn-notifications-back-on-subscribe).

## Identity verification

By default the `id` alone decides which user a browser registers for.
Whoever has your browser key (it is in your extension) and knows a user's id
can register their own browser for that user and receive that user's
notifications.

**If the id is visible anywhere outside your own server and the signed-in
user themselves (a URL, a chat row, a public profile, another user's client,
an API response other users can read), turn identity verification on and
pass `hash`. A random UUID is not a secret: it only cannot be guessed, and an
id that other people can see does not need guessing.**

With verification on, your server vouches for the id with a proof the
extension cannot compute:

```
hash = lowercase_hex( HMAC-SHA256( key = identity_secret, message = id ) )
```

- `key` is the whole identity secret as issued, prefix included
  (`pt_idsec_…`), as UTF-8 bytes. Do not base64-decode it.
- `message` is the id as the SDK sends it, as UTF-8 (see *Hash exactly the
  string the SDK sends* below). The API compares byte for byte, with no
  trimming or case folding of its own.

### 1. Issue the identity secret

From your server or your terminal, with the **sending key** (here in the
environment variable `PUSHTO_SENDING_KEY`; `PUSH_API_URL` is the API host):

```sh
curl -X POST "$PUSH_API_URL/v1/identity-verification/secret" \
  -H "Authorization: Bearer $PUSHTO_SENDING_KEY"
# 201 { "secret": "pt_idsec_…", "generation": 1, "previous_generation_valid_until": null }
```

The secret is shown **only in this response**. Store it as a server-side
secret (below: `PUSHTO_IDENTITY_SECRET`). It must never ship in the
extension: whoever holds it can make a valid hash for any id.

### 2. Compute the hash on your server

Return it to the extension together with the id, from an endpoint that knows
who is signed in.

**Node**

```js
import { createHmac } from 'node:crypto';

export function pushToHash(userId) {
  return createHmac('sha256', process.env.PUSHTO_IDENTITY_SECRET)
    .update(String(userId))
    .digest('hex');
}

// In a route that has already authenticated the request:
//   res.json({ id: user.id, hash: pushToHash(user.id) });
```

Take the user from your session, never from the request: an endpoint that
hashes an id the caller names hands out a proof for anyone.

**Supabase Edge Function** (Deno, Web Crypto). It reads the signed-in user
from the request's JWT, so a caller can only get the hash of their own id.

```ts
// supabase/functions/pushto-identity/index.ts
import { createClient } from 'npm:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

async function pushToHash(secret: string, id: string): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(id));
  return Array.from(new Uint8Array(mac), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') {
    return new Response('ok', { headers: cors });
  }

  // The user is taken from the JWT the client sent, never from the body.
  const token = (request.headers.get('Authorization') ?? '').replace(/^Bearer /, '');
  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_ANON_KEY')!,
  );
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) {
    return Response.json({ error: 'not signed in' }, { status: 401, headers: cors });
  }

  const id = data.user.id;
  const hash = await pushToHash(Deno.env.get('PUSHTO_IDENTITY_SECRET')!, id);
  return Response.json({ id, hash }, { headers: cors });
});
```

```sh
supabase secrets set PUSHTO_IDENTITY_SECRET=pt_idsec_…
supabase functions deploy pushto-identity
```

In the extension's service worker, with your Supabase client:

```js
const pushTo = new PushNotifications({
  apiKey: 'your-browser-key',
  identity: async () => {
    const { data: auth } = await supabase.auth.getSession();
    if (!auth.session) return null; // nobody is signed in
    const { data, error } = await supabase.functions.invoke('pushto-identity');
    if (error) throw error; // no hash: the SDK tries again later
    return { id: data.id, hash: data.hash };
  },
});
```

Without the `identity` option, pass it to `identify` yourself, on sign-in
and on every service-worker start:

```js
const { data, error } = await supabase.functions.invoke('pushto-identity');
if (!error) {
  await pushTo.identify({ id: data.id, hash: data.hash });
}
```

Other languages:

```python
hmac.new(secret.encode(), user_id.encode(), hashlib.sha256).hexdigest()  # Python
```
```php
hash_hmac('sha256', $userId, $secret); // PHP
```
```ruby
OpenSSL::HMAC.hexdigest('SHA256', secret, user_id) # Ruby
```

To check your implementation: secret `example-secret` and id `user-123` give
`71a48035b503170a70367c1c0ee323ea2477df3d0f43241ff3451f463b87551e`.

### 3. Pass `hash` to the SDK

Return `{ id, hash }` from your [`identity` callback](#the-identity-option),
or call `pushTo.identify({ id, hash })`, on every call. Enforcement is still
off at this point, but a hash that is sent is always checked, so a mistake
shows up now as `403 invalid_user_hash`, while clients that send no hash yet
still register.

### 4. Turn enforcement on

Once every client sends a hash:

```sh
curl -X PATCH "$PUSH_API_URL/v1/identity-verification" \
  -H "Authorization: Bearer $PUSHTO_SENDING_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "required": true }'
```

`GET /v1/identity-verification` shows the current state, and
`{ "required": false }` turns it off again.

### Things to know

- **Hash exactly the string the SDK sends.** The only thing the SDK does to
  a string `id` is remove surrounding whitespace (`String.prototype.trim`);
  a numeric `id` is sent as its decimal string (`42` → `"42"`). `"User-1"`
  and `"user-1"` are two different ids with two different hashes. The safe
  rule: give the SDK and your hash function the same id, with no surrounding
  whitespace.
- **A numeric `id` must be a safe integer** (`Number.isSafeInteger`). With
  any other number (`2 ** 53` or more, a fraction, `NaN`, `Infinity`)
  `identify` and `registerPushSubscription` reject with a `TypeError`, and
  nothing is remembered or sent. Pass an id that can be larger than
  `Number.MAX_SAFE_INTEGER` (a 64-bit database id, a snowflake) as a
  string, taken as a string from your server's JSON: as a number JavaScript
  has already rounded it, so two users would be registered under one
  `external_id` and neither hash would match.
- **Enforcement is per tenant, and off by default.**
- With enforcement on, an `id` without a hash is refused
  (`403 user_hash_required`). `reset()` (the anonymous subscriber) needs no
  hash: its random `anon:<uuid>` id is known only to this browser and the
  API. `getState()` returns it to your code as `anonymousId`; treat it like a
  session token and do not publish it, because whoever knows it can register
  their own browser as that anonymous subscriber.
- **`anon:` is reserved** for ids the SDK generates. Never give an id of the
  shape `anon:<lowercase uuid>` to an identified user.
- **Rotation.** The hash does not expire. To revoke hashes, issue a new
  secret with `POST /v1/identity-verification/secret` again: the previous
  secret stays valid for 24 hours by default
  (`{ "previous_valid_for_seconds": 0 }` revokes it at once; the maximum is
  7 days). Pass the new hash to `identify` and the SDK registers again. With
  the `identity` option, return the new hash from the callback: it is sent
  with the next registration the SDK makes (the first worker start 24 hours
  or more after the previous one), or at once if you call
  `identityChanged()`.
- A `403` is not retried by the call that got it, and the refused
  registration is not cached: the next `identify` call tries again. With the
  `identity` option the SDK tries again by itself, with a new answer from
  your callback (see [Retries](#retries)).
- `503 identity_verification_unavailable` means the API deployment itself
  cannot check hashes. It is not retried; only the API's operator can fix
  it.
- **Where the SDK keeps the hash.** A `hash` your `identity` callback
  returned is stored nowhere, and neither are the `email`, `name`,
  `imageUrl` and `language` it returned: they are sent with the
  registration, and the SDK asks the callback again for the next one. The
  last `hash` you passed to `identify` (with `email`, `name`, `imageUrl`,
  `language`) is kept in
  `chrome.storage.session`, so that a registration waiting for the
  `notifications` permission can be made later in the same browser session.
  It is never written to `chrome.storage.local`: that area is readable by
  your extension's own content scripts by default and is stored on disk
  unencrypted, and the hash does not expire. Session storage is limited to
  the extension's trusted contexts by default (unless your extension itself
  widens it with `chrome.storage.session.setAccessLevel`) and is emptied when
  the browser closes; `reset()` empties it too, and so does an answer of the
  `identity` callback. This is also why you pass `hash`
  on every `identify` call.

## Page API

`@push-to/chrome-extension/page` is the entry for your extension's pages: a
popup, an options page, a side panel. It holds no service-worker code. It
exports `getState`, `enableNotifications`, `subscribe`, `unsubscribe` and
`identityChanged`, next to `requestNotificationPermission` of 1.1.

Each of the five sends one
message to the SDK in your service worker, which runs the method there and
answers; what each resolves to and rejects with is listed in the
[API reference](#page-functions). The worker must construct
`PushNotifications` (1.2.0 or later) at its top level. A message wakes a
worker that was stopped (in Chrome for Testing 151, a `getState()` from an
options page started a stopped worker and was answered within 15 ms). A
call has no timeout of its own: it takes as long
as the worker does, which for `identityChanged()` can be your callback's 10
seconds plus the registration. If the page closes first, the worker still
finishes; only the reply is lost.

The code for a switch is in the [Quick start](#path-a-a-new-extension),
step 4.

### `status`

`getState().status` is one value made to drive a control. It is read
locally, like the rest of the state, and is the same in the worker and in a
page, except for `unavailable`, which only a page can get.

| `status` | Meaning | Show |
| --- | --- | --- |
| `on` | Notifications are displayed. It stays `on` across the 24-hour refresh, also while a refresh is failing. | The switch on. |
| `pending` | Turned on, but not confirmed yet: the first registration, or a sign-in or sign-out, has not been confirmed by the API, or the last registration was made with another `apiKey`, `apiBaseUrl` or `vapidPublicKey` than this build has. `registrationError`, when present, says why it is failing. | The switch on. With a `registrationError`, for example "Could not connect; retrying". |
| `off` | `unsubscribe()` was called and `subscribe()` not since. This wins over a missing permission. | The switch off. |
| `permission_required` | The extension does not hold the `notifications` permission. `enableNotifications()` asks for it. | The switch off. |
| `unavailable` | Page only: no SDK in the service worker could answer. The state then has `status` and `error: { code, message }` and nothing else. | The switch disabled. |

`error.code` of an `unavailable` state is one of:

- `sdk_unavailable`: nothing answered. The worker does not construct the
  SDK, runs a version older than 1.2.0, or one of its own listeners
  answered instead (see [Who may call](#who-may-call));
- `configuration_error`: the SDK in the worker could not start; `message`
  is the error it logged (see [Configuration errors](#configuration-errors));
- `sender_not_allowed`: the caller is not a page of the extension;
- anything else: the code or the name of the error the worker's `getState()`
  failed with.

**Do not drive a control from `registered`.** It is true only while the last
registration is under 24 hours old, so it turns false every 24 hours until
the next registration although notifications keep arriving. It is kept for
compatibility.

With [`enabled: false`](#a-build-that-sends-nothing-enabled-false) the
status is usually `pending` and stays so, because nothing is registered
(with `deliveryBlocked: 'identity_change_pending'` once an identity was
asked for); `getState().enabled` tells that case apart.

`NotificationStatus` may gain a value in a later minor version, and so may
`error.code` of an `unavailable` state. Give a `switch` over either a
default branch that shows the control in a safe state (see
[From 1.1 to 1.2](#from-11-to-12)).

### `enableNotifications()`

Call it first in a click handler, with no `await` before it.

1. Unless your manifest lists `notifications` under `permissions`, it asks
   for the permission (`chrome.permissions.request`, called before the
   function returns). Chrome only accepts that inside a user gesture.
2. If the user declines, nothing else happens and it resolves to the
   current state.
3. Otherwise it calls `subscribe()` in the worker, which also ends an
   `unsubscribe()`, and resolves to the state afterwards.

It rejects like `subscribe()`, and with Chrome's own error when the
permission could not be asked for (outside a user gesture, or for a
permission your manifest does not name); nothing is sent to the worker
then.

So one function covers [Path A](#path-a-a-new-extension), Path B and an
opted-out user. `subscribe()` stays for a place that has no click.

### Errors in a page

`getState()` never rejects. The other functions reject with the error the
worker method rejected with, rebuilt in the page: a
[`PushToApiError`](#errors) with its `status`, `code`, `message` and
`details`, a `TypeError`, or an `Error` with the name and message of
anything else. Two codes exist only for page calls: `sdk_unavailable` and
`sender_not_allowed`.

**In a page, import `PushToApiError` from
`@push-to/chrome-extension/page`**, not from the main entry. The two entries
are built as separate files, each with its own copy of the class, and
`error instanceof PushToApiError` is true only for the copy of the entry
that threw.

```js
import { subscribe, PushToApiError } from '@push-to/chrome-extension/page';

try {
  await subscribe();
} catch (error) {
  if (error instanceof PushToApiError && error.code === 'identity_unavailable') {
    showMessage('Could not reach the server. Notifications turn on when it is back.'); // your code
  }
}
```

### Who may call

The SDK in the worker accepts a page call only from a page of your own
extension: the sender's id is the extension's, and its origin is
`chrome-extension://<your id>` (a popup, an options page, a side panel, an
offscreen document, or an extension page opened in a tab; whether the
sender has a tab is not looked at).

**A content script is refused**: it answers `sender_not_allowed` and does
nothing. A content script runs inside a web page, `subscribe()` ends a
user's opt-out and `identityChanged()` changes who is registered, so a page
that compromises your content script must not be able to call them. There
is no option to allow it in 1.2. Web pages and other extensions do not
reach the SDK at all: it does not listen to `runtime.onMessageExternal`.
In Chrome for Testing 151 a content script of the extension got
`sender_not_allowed` for each of the four calls, and the same calls from an
options page and a side panel were answered.

The grant message, `pushto:permission-granted`, is held to the same rule
since 1.2: the SDK takes it from a page of your extension and ignores it
from anything else, including a content script and a sender that shows the
extension's id but no origin or URL of the extension. (1.1 took it from any
sender with the extension's id.) Only a page can ask for the permission, so
no legitimate sender is lost.

**The sender check does not cover `chrome.storage.local`.** The SDK keeps
its state there, and your extension's own content scripts can read and
write that area by default, without sending any message. See
[what a content script can reach](#what-a-content-script-can-reach) for
what follows from that and what you can do about it.

**The page calls are not rate-limited.** Each `subscribe()` or
`identityChanged()` from a page asks your callback once when a registration
is due, and `identityChanged()` asks every time, whatever the
[retry schedule](#retries) says. Call them from the user's action (a click
on your switch, a completed sign-in or sign-out), never on page load or
from a render loop: a popup that calls `subscribe()` every time it opens
sends your server one request per opening while a registration is
failing.

**Your own `chrome.runtime.onMessage` listeners must leave the SDK's
messages unanswered.** The SDK uses two message types, `pushto:call` and
`pushto:permission-granted`, and ignores every other message, whatever its
prefix. If a listener of yours answers every message it receives, its reply
can reach the page before the SDK's: the page function then fails with
`sdk_unavailable` ("the reply is not from the SDK"), although the worker
still runs the method. Check `message.type` first, and return without
answering for a type that is not yours.

### Not yet confirmed in a real Chrome

The page API is covered by tests against a mocked `chrome.*`. Part of it
has also been run in a real Chrome: Chrome for Testing 151.0.7922.47 on
macOS, a new profile for each run, driven over the DevTools protocol
against a stand-in for the API.

Observed there:

- **A page call wakes a stopped worker** and is answered (`getState()` from
  an options page, within 15 ms of the worker's start).
- **Page calls from an options page and a side panel work**, and a content
  script gets `sender_not_allowed` for all four calls.
- **What `chrome.runtime.sendMessage` reports when no SDK answers.** With a
  1.1.0 worker, whose listener does not answer `pushto:call`, the callback
  form sets `chrome.runtime.lastError` to "The message port closed before
  a response was received.", and the promise form resolves with
  `undefined`. With no `onMessage` listener at all, both forms report
  "Could not establish connection. Receiving end does not exist.". In both
  cases `getState()` resolves to `unavailable` with `sdk_unavailable`, and
  `subscribe()` rejects with a `PushToApiError`, `sdk_unavailable`,
  `status` `0`.
- **A configuration error is listed on the Errors page** of
  `chrome://extensions`, the constructor returns and the next line of the
  worker runs (see [Configuration errors](#configuration-errors)).
- **The retry alarm starts a stopped worker**, which then registers (see
  [Retries](#retries)).
- **`enabled: false` sends nothing**: 0 requests from the install through
  `subscribe()`, `unsubscribe()`, `identityChanged()`,
  `sendTestNotification()` and a worker restart, with `notifications`
  required and optional. The permission grant in such a build needs a
  person at the prompt and was not part of the run.

These points have not yet been observed in a real Chrome, and this is what
the SDK does about each:

- **A popup as the caller.** Chrome did not open a popup for a window
  without the system's focus, so the run made no page call from one. The
  sender rule is the same for a popup as for the options page and the side
  panel that were run.
- **Whether `chrome.permissions.request` resolves `true` without a prompt
  for an optional permission that is already granted.**
  `enableNotifications()` makes the request again in that case (turning
  notifications on after an `unsubscribe()` on Path B), because whether the
  permission is held cannot be read before the first `await`. If Chrome
  answers `false` there, call `subscribe()` instead when
  `getState().permission` is `'granted'`.
- **Whether a popup stays open while the permission prompt is shown.** If
  Chrome closes it, `enableNotifications()` does not get to call
  `subscribe()`. A user who had not opted out is still registered when the
  worker learns of the grant (`permissions.onAdded`), or at the next worker
  start; an opted-out user has to use the switch once more. An options page
  or a side panel does not have this question.
- **Whether `sendResponse` throws once the page that called has closed.**
  The SDK catches it either way: the operation has finished by then, and
  only the reply is lost.
- **`chrome.storage.local.setAccessLevel`**, which
  [what a content script can reach](#what-a-content-script-can-reach)
  suggests: the SDK has not been run in an extension that calls it.

## Lifecycle and deletion

### Stop notifications for this browser: `unsubscribe()`

```ts
pushTo.unsubscribe(): Promise<void>
```

1. An opted-out flag is stored, when the call is made. From here on nothing
   registers, and a push that still arrives is not displayed or reported.
2. The notifications the SDK has on screen are taken away (silently, as on a
   sign-out) and its badge is cleared.
3. The browser's push subscription is removed
   (`PushSubscription.unsubscribe()`). This is what stops delivery: the push
   service refuses the address from then on. It does not wait for the
   network.
4. The API is told to disable the subscription (`DELETE /v1/subscriptions`,
   with the subscription as the browser serialised it before step 3:
   address, expiry and keys). Best effort: if the API cannot be reached the
   failure is logged with `console.warn`, and the API disables the endpoint
   by itself the first time the push service reports it gone; until then the
   server still lists it as active. With
   [`enabled: false`](#a-build-that-sends-nothing-enabled-false) this step
   is skipped.
5. The SDK deletes its registration cache and its VAPID key cache, and with
   them the record of a failed registration, the record of one that was
   under way, and the retry alarm.

After it resolves, this browser displays no more notifications, offline too.
The promise rejects only if the browser could not remove the subscription;
the flag of step 1 holds even then. (The one other case, in 1.1 too: if the
flag itself cannot be written to `chrome.storage.local`, the promise
rejects with the storage error and steps 2 to 5 have not happened; call it
again.)

**Step 1 does not wait for its turn.** The other steps run after the calls
made before this one have settled (see [Methods](#methods)), and one of
those can be a request that takes seconds. The flag is written when
`unsubscribe()` is called, and from that moment a push that arrives is held
back and `getState()` reports `status: 'off'`, `optedOut: true` and
`deliveryBlocked: 'opted_out'`. A worker that stops before steps 2 to 5
have happened starts opted out, with the browser's subscription still
there and the API not told: the API keeps sending, and the SDK displays
nothing. The next `unsubscribe()` or `subscribe()` settles it. A `subscribe()`
that was called before the `unsubscribe()` and is still waiting runs first,
in call order, and does not undo it.

If the `notifications` permission was removed before the call, there is no
subscription the SDK can reach (Chrome fails every `pushManager` call
without the permission), so steps 3 and 4 do not happen and the promise
still resolves. The flag is then what counts: the SDK displays nothing until
`subscribe()` is called, also if the permission is granted again.

**The opt-out survives your startup code.** While opted out, `identify`,
`reset` and `registerPushSubscription` register nothing: they remember the
identity, make no request and resolve with `status: 'unsubscribed'`. So the
Quick start's call on every service-worker start does not turn
notifications back on, and neither does a permission grant. With the
`identity` option the SDK neither asks your callback nor registers while
opted out; `identityChanged()` asks, remembers the answer and resolves with
`status: 'unsubscribed'`.

From a page, call `unsubscribe()` of `@push-to/chrome-extension/page`.

### Turn notifications back on: `subscribe()`

```ts
pushTo.subscribe(): Promise<RegistrationResult>
```

The only call that ends an opt-out. It clears the flag and registers with the
identity last given to `identify` / `reset` (also one given while opted out),
or the anonymous subscriber if none was. With the `identity` option it
registers your callback's answer, asked at that moment, and rejects with
`identity_unavailable` when the callback fails; the opt-out stays ended.

Call it from your "turn notifications on" control. From a page that is
[`enableNotifications()`](#enablenotifications), which asks for the
permission first when it has to, on both paths; the code is in the
[Quick start](#path-a-a-new-extension), step 4.

**Without the `identity` option, after a browser restart, call `identify`
before `subscribe()`.** `subscribe()` registers what the SDK remembers, and
after a browser restart that is the `id` alone: the `hash` and the other
fields are kept for the browser session only. A `subscribe()` that runs
before your startup `identify` has supplied them again sends the `id`
without its `hash`, which the API refuses once enforcement is on
(`403 user_hash_required`). This gap is in 1.1 too. Both calls run in the
order they were made, so calling `identify` first is enough; with the
`identity` option there is no gap, because `subscribe()` asks the callback.

The page functions replace a relay of your own. One written for 1.1 keeps
working:

```js
// popup.js, Path B. On Path A the message to the worker is all you need.
button.addEventListener('click', async () => {
  const granted = await requestNotificationPermission(); // first, no await before it
  if (granted) {
    await chrome.runtime.sendMessage({ type: 'my-app:enable-notifications' });
  }
});

// background.js
chrome.runtime.onMessage.addListener((message, sender) => {
  // Only from this extension's own pages, never from a content script.
  const fromOwnPage = sender.id === chrome.runtime.id && !sender.tab;
  if (fromOwnPage && message?.type === 'my-app:enable-notifications') {
    pushTo.subscribe().catch((error) => console.warn(error));
  }
});
```

In a relay of your own, check the sender as above. `subscribe()` is the only
call that ends an
opt-out, and content scripts run inside web pages: a message handler that
accepted it from one would let a page that compromises your content script
turn notifications back on. (A popup or options page has no `sender.tab`; a
page of yours opened in a tab does, so compare `sender.url` with
`chrome.runtime.getURL('')` instead if you need that.)

`unsubscribe()` and `subscribe()` are per browser. The user row and the
user's other browsers are untouched.

### Delete a user (account deletion)

This is a server-side call with the **sending key**. The SDK has no method
for it on purpose: the browser key is public and must not be able to delete
anyone.

```sh
# 1. Find the user by your own id.
PUSHTO_USER_ID=$(curl -s -G "$PUSH_API_URL/v1/users" \
  --data-urlencode "external_id=$YOUR_USER_ID" \
  -H "Authorization: Bearer $PUSHTO_SENDING_KEY" | jq '.data[0].id')

# 2. Delete it. 204 on success, 404 user_not_found if there is no such user.
curl -X DELETE "$PUSH_API_URL/v1/users/$PUSHTO_USER_ID" \
  -H "Authorization: Bearer $PUSHTO_SENDING_KEY"
```

`DELETE /v1/users/{id}` removes the user row (external id, email, names,
properties, preferences), its endpoints (push addresses and keys), and the
notifications, feedback events and decision records about it. The `userId`
that `identify` resolves with is the same id, if your server stored it.

Deleting the user on the server does not touch the browser. If the user is
still signed in there, the SDK's next full registration (at the latest 24
hours after the previous one) would create the user again. So, as part of
account deletion, call `reset()` in the extension: it forgets the identity,
and the browser goes back to its anonymous subscriber. With the `identity`
option, sign the user out first, so that your callback returns `null`, and
call `identityChanged()` (or `reset()`); a callback that still returned the
deleted user would have the SDK create it again. Also call
`unsubscribe()` if this browser should stop receiving notifications
altogether. `unsubscribe()` alone is not enough: it keeps the identity for a
later `subscribe()`.

## Verify your integration

Everything below can be run from the service worker's DevTools console
(`chrome://extensions` → your extension → **service worker**) if you expose
the instance while developing (`globalThis.pushTo = pushTo`).

**1. Look at the result of `identify` / `reset`.** `status: 'registered'`
with a `userId` and an `endpointId` means the API accepted the registration.
With the `identity` option the SDK makes that call itself, so there is no
result to look at: use step 2, or call `pushTo.identityChanged()`, which
resolves to the same result.

**2. `getState()`** reads the browser and `chrome.storage.local`; it makes no
request.

```js
await pushTo.getState();
// {
//   status: 'on',                 // 'on' | 'pending' | 'off' | 'permission_required'
//   permission: 'granted',        // or 'missing'
//   subscribed: true,             // the browser has a push subscription
//   registered: true,             // registered with the API < 24 h ago
//   optedOut: false,              // true after unsubscribe(), until subscribe()
//   enabled: true,                // false with `enabled: false`
//   // registrationError: { code: 'invalid_user_hash', status: 403, at: '…', retryAt: '…' }
//   //   after a failed registration, until one succeeds
//   // deliveryBlocked: 'opted_out' | 'identity_change_pending' when pushes are not shown
//   userId: 42, endpointId: 7,    // only when registered
//   externalId: 'user-123',       // registered, or last asked for
//   anonymousId: '0b6c…',
//   registeredAt: '2026-11-26T12:00:00.000Z',
//   apiBaseUrl: 'https://…/v1',
//   sdkVersion: '1.2.0'
// }
```

`status` is the value to drive a control from (see [`status`](#status)).
`registered` is what this browser remembers, not a question to the server,
and turns false every 24 hours until the next registration.

`registrationError` is the last registration attempt that failed, whichever
call made it: `code` is the [`PushToApiError`](#errors) code, or the name of
a browser error (for example `AbortError`); `status` is the HTTP status, `0`
when there was no response; `at` is its time. `retryAt`, the time of the
SDK's next attempt, is there only with the `identity` option; while an
attempt is under way it is the time of the one after it, should this one
not end. `registrationError` is absent once a registration succeeds, and
after `unsubscribe()`. An attempt that is under way, or that the service
worker did not live to finish, is not a failure and is not reported here.
With the `identity` option the SDK makes an unfinished one again: a
registration it started itself on the [retry schedule](#retries), one that
a call of yours started when the service worker next starts.

**3. `sendTestNotification()`** proves that a notification really displays in
this browser:

```js
await pushTo.sendTestNotification(); // { notificationId: 123 }
```

The API sends one fixed notification ("Test notification" / "Push
notifications are working in this browser.") to this browser's subscription
and to nothing else. It arrives as a normal push and is displayed, clicked
and reported like any other; the API does not count test notifications or
their feedback in your statistics. A resolved promise means the push service
accepted the message; seeing the notification is the proof.

It rejects with a [`PushToApiError`](#errors):

| `code` | Meaning |
| --- | --- |
| `subscription_not_found` | This browser is not registered (or the API disabled it). Call `identify` / `reset` first (`subscribe()` after an `unsubscribe()`) and wait for `registered`. With `status` `0` no request was made: the browser has no push subscription, or the extension does not hold the `notifications` permission (the message says which). |
| `rate_limited` (`429`) | Too many tests. `error.details.retry_after` is the number of seconds to wait, and `error.details.scope` says which limit was hit: `"address"` (one test per browser every 30 seconds) or `"tenant"` (a ceiling on test pushes for your whole tenant). |
| `subscription_gone` (`410`) | The push service no longer knows this subscription. Call `unsubscribe()` and then `subscribe()` to make a new one. |
| `push_failed` (`502`) | The push service did not accept the message; try again later. |
| `disabled` (`status` `0`) | The SDK was constructed with `enabled: false`: no request was made. |

**4. Send a real notification** from your terminal, with the sending key and
the `userId` from step 1:

```sh
curl -i "$PUSH_API_URL/v1/notifications" \
  -H "Authorization: Bearer $PUSHTO_SENDING_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "user_id": 42,
    "title": "Hello",
    "body": "From my server",
    "data": { "url": "https://example.com" }
  }'
```

The answer lists one entry per active browser of the user, each with
`status: "sent"` or `"failed"`.

**Use a separate tenant for development.** The API has no test-mode key and
no sandbox: every key reads and writes its tenant's real data, and every
browser you register while developing is a real user row. Create a second
tenant with its own browser key and sending key for development and CI, and
keep the production keys out of development builds. To clean up records you
did create, delete them with the
[delete-user call](#delete-a-user-account-deletion); for an anonymous
subscriber the id to look up is `anon:<anonymousId>` (see `getState()`).

### A build that sends nothing: `enabled: false`

```js
const pushTo = new PushNotifications({
  apiKey: 'your-browser-key',
  enabled: IS_PRODUCTION_BUILD, // your build flag; a boolean
});
```

**With `enabled: false` the SDK sends no request to the Push To API: not at
construction, not from any method, not for a push, a click or a permission
grant.** No registration, no feedback, no unsubscription, no test
notification and no VAPID key read. Nothing is registered, so the browser
receives nothing new. Every request the SDK makes goes through one function,
and that function refuses to send in such a build, so the guarantee does not
depend on each method remembering it.

The rest of the SDK works, so that your own code runs unchanged in a
development build:

| Call | With `enabled: false` |
| --- | --- |
| `identify`, `reset`, `registerPushSubscription` | Remember the identity, take the SDK's notifications off the screen on a change of user, and resolve `{ status: 'disabled', externalId }`. The `TypeError`s for a bad `id` are the same. |
| `subscribe()` | Ends the opt-out and resolves `disabled`. The `identity` callback is not asked. |
| `identityChanged()` | Asks your callback, remembers the answer and resolves `disabled`, so you can check the callback against `getState().externalId`. A failing callback rejects with `identity_unavailable`; nothing is recorded or retried. |
| The registrations the SDK makes by itself | None: the callback is not called at a worker start or on a grant, and no retry is scheduled. |
| `unsubscribe()` | Everything but the request to the API: the opt-out, the screen, the caches, and the browser's push subscription if an earlier enabled build made one in this profile. That last step talks to the browser's push service, not to Push To; the API is not told, and disables the endpoint when the push service next reports it gone. |
| `sendTestNotification()` | Rejects with a `PushToApiError`, code `disabled`, `status` `0`. |
| `getState()` and the [page API](#page-api) | Answer normally, with `enabled: false`. `status` is usually `pending`, and stays so however long the build runs, with `deliveryBlocked: 'identity_change_pending'` once an identity was asked for; it is `on` only when an earlier enabled build registered the same identity with the same key and host in this profile. |

All listeners are added. A browser that an earlier enabled build subscribed
still receives pushes, and they are displayed through the same rules as
always (a sign-out in the disabled build holds the previous user's pushes
back); nothing is reported for them, and a click opens its link.

- `enabled` must be a boolean. Anything else, for example the string
  `"false"` from an environment variable, is a
  [configuration error](#configuration-errors), and then no request is made
  either.
- The default is `true`, also for an unpacked extension: the SDK does not
  switch itself off for a development install.
- `apiKey` may be empty. The rest of the configuration must still be valid:
  an invalid `apiBaseUrl` is a configuration error here too.
- The constructor logs one `console.info` saying that no request is made.
- Nothing is written to `pt_registration`, `pt_vapidKey`,
  `pt_registrationError` or `pt_registrationAttempt`, and no `pt-retry`
  alarm is set.
- In Chrome for Testing 151 such a build made 0 requests from the install
  through `subscribe()`, `unsubscribe()`, `identityChanged()`,
  `sendTestNotification()` and a worker restart; a permission grant was not
  part of that run.

## What the SDK sends

Everything goes to one host, the Push To API (`apiBaseUrl`, or the host the
package was built with), over HTTPS, with the browser key in the
`Authorization` header. Like any HTTPS request, the API also sees the
browser's IP address, its `User-Agent` and the extension's origin
(`chrome-extension://<extension id>`). The SDK loads no remote code, and
its own requests go to no other host. A notification icon given as a remote
address (`data.icon`, `defaultNotificationIcon`) is handed to Chrome, which
loads it from that address's host if it loads it at all (see
[Icon](#notifications)).

| Request | When | What is sent |
| --- | --- | --- |
| `GET /v1/vapid-key` | On a full registration, and when a call finds no key that it read from this API host in the last 24 hours, unless `vapidPublicKey` is configured | Nothing but the key. |
| `POST /v1/subscriptions` | `identify`, `reset`, `registerPushSubscription`, `subscribe`, `identityChanged`, the automatic registration after the permission grant and, with the `identity` option, the ones after a worker start and on a [retry](#retries), when something changed or the last one is over 24 hours old | See the list below. |
| `POST /v1/feedback` | A notification was shown, clicked, opened or closed by the user | `notification_id` and `event_type` (`delivered`, `clicked`, `opened`, `dismissed`). No timestamp and no content. |
| `DELETE /v1/subscriptions` | `unsubscribe()` | The push subscription as the browser serialises it: address, expiry, keys. |
| `POST /v1/subscriptions/test` | `sendTestNotification()` | The push subscription as the browser serialises it: address, expiry, keys. |

With [`enabled: false`](#a-build-that-sends-nothing-enabled-false) nothing
in this table is sent.

`POST /v1/subscriptions` carries:

- **The push subscription** the browser created for this extension: its
  address at the browser's push service (`endpoint`), its `expirationTime`,
  its public key (`p256dh`) and its authentication secret (`auth`). The API
  needs both to encrypt a notification for this browser, and treats them as
  the proof that a later request comes from the same browser.
- **The user id**: the `id` you passed or your `identity` callback returned
  (`external_id`), or `anon:<anonymousId>` for an anonymous subscriber.
- **`user_hash`**: the `hash` you passed or returned, if any.
- **User fields you passed or returned**: `email`, and `name` split into
  `first_name` / `last_name`. Nothing if you give none.
- **Metadata about the installation**: `channel` (always `"extension"`),
  `extension_id` (`chrome.runtime.id`), `context_url` (the extension's own
  root URL, `chrome-extension://<id>/`), `browser_language`
  (`navigator.language`), `sdk_version`, `anonymous_id` (the random UUID
  generated by the SDK), and `image_url` / `language` if you passed
  `imageUrl` / `language`.

The SDK does not read or send browsing history, tab URLs, page content,
cookies, or anything else from the browser. It never sends user
`properties` or `preferences`: set those from your server.

### Steady-state traffic

The SDK does no polling. It makes a request only when your code calls it,
when the `notifications` permission is granted, when something happens to a
notification it displayed and, with the `identity` option, when a
registration is due at a worker start. Its one timer is the retry alarm of
the `identity` option, which exists only while a registration the SDK
started is under way, and while one is failing.
With the Quick start's code (the `identity` option, or `identify` / `reset`
on every service-worker start), one install on which nothing changes sends:

| Request | How many |
| --- | --- |
| `POST /v1/subscriptions` | At most 1 per 24 hours. |
| `GET /v1/vapid-key` | 1 with each of those registrations; 0 when `vapidPublicKey` is configured. |
| `POST /v1/feedback` | 1 to 3 per notification displayed: 1 when it is shown (`delivered`); then 1 if the user closes it (`dismissed`), or 1 if the user clicks it (`clicked`) and 1 more if it had a `data.url` that was opened (`opened`). |
| Any other request | 0. |

So for 10,000 installs the ceiling is 10,000 registrations and 10,000 key
reads a day, plus 1 to 3 feedback requests for each notification a browser
displays. With the `identity` option each of those registrations also
costs one call to your callback, which is usually one request to your own
server.

It is "at most" because the 24 hours count from the last successful
registration and the SDK does not wake the browser for it: the next
registration is made by the first `identify` / `reset` call after that
time (with the `identity` option, at the first worker start after it), so a
browser that stays closed for a week sends one registration when
it is opened again, not seven. An install without the `notifications`
permission, and one that called `unsubscribe()` and not `subscribe()`
since, makes none of these requests. A
notification that is not displayed (see [Notifications](#notifications)),
and one from the previous backend, is not reported.

What sends more than that:

- **A change in what is registered.** Each one is a full registration: 1
  `POST /v1/subscriptions`, and 1 `GET /v1/vapid-key` unless `vapidPublicKey`
  is configured. That is a sign-in, a sign-out or a switch of user; a
  different `hash`, `email`, `name`, `imageUrl` or `language`; a different
  `apiKey` or `apiBaseUrl`; a different browser language; an update of your
  extension that ships another SDK version; and a push subscription the
  browser replaced. Pass the same fields on every call for the same user:
  `identify({ id, hash, email })` at sign-in and `identify({ id, hash })` at
  startup are two different registrations, and alternating between them
  sends one each time. The same goes for what your `identity` callback
  returns. With the `identity` option a different `apiKey`, `apiBaseUrl` or
  configured `vapidPublicKey` is registered at the next worker start.
- **The permission grant** (Path B): 1 full registration, and 1 more if the
  permission is removed and granted again.
- **Your own calls.** `unsubscribe()`: 1 `DELETE /v1/subscriptions`.
  `subscribe()` after it: 1 full registration. `sendTestNotification()`: 1
  `POST /v1/subscriptions/test`, and the test notification is reported like
  any other. `identityChanged()`: 1 call to your callback, and a
  registration only if something changed or the last one is over 24 hours
  old.
- **Failures.** A request that fails, gets no answer within 10 seconds or is
  answered `503` is sent up to 2 more times (see [Errors](#errors) for the
  exceptions). Without the `identity` option a
  registration that failed is not retried by the SDK, so every later
  `identify` / `reset` call makes it again in full: with the Quick start's
  code that is
  every service-worker start for as long as the API refuses it (for example
  `403 invalid_user_hash`). With the `identity` option the SDK retries by
  itself, 1 minute, 5 minutes and 30 minutes after the failures in a row and
  then every 6 hours (see [Retries](#retries)): after the first hour that
  is at most 4 scheduled attempts a day for an install that keeps failing,
  and a worker start before the next attempt's time sends nothing. A
  registration of the SDK's own that the worker did not live to finish is
  made again on the same schedule; each such attempt is one call to your
  callback and at most one key read and one registration. Your own calls,
  and a permission grant that `chrome.permissions.onAdded` reports, do not
  lengthen the wait when they fail in between, and are not held back by it
  either: each is one more attempt. A
  `409 endpoint_conflict` costs one more `POST /v1/subscriptions`.
- **A device clock that was set back** to before the last registration: the
  next call registers again.
- **The update from 1.0**: one full registration (see
  [Migrating](#from-10-to-11)). The update from 1.1 is the SDK version
  change of the first item: one full registration.

These numbers count the SDK's own requests. Chrome can precede a
cross-origin request that carries an `Authorization` header with a CORS
preflight (`OPTIONS`, with no key and no body); the API answers it without
checking a key or running a route, and lets the browser reuse the answer
for one hour (`Access-Control-Max-Age: 3600`).

## What the SDK owns in your extension

The SDK acts only on what it created: its own notifications, its own badge,
its own alarms and storage keys.

**Listeners**, added once per worker by the constructor:

| Listener | What it does |
| --- | --- |
| `push` (on the service worker) | Handles **every** push message the worker receives. Push To and legacy payloads are displayed; unknown shapes are logged with `console.warn` and ignored. |
| `chrome.notifications.onClicked` | Only for a notification the SDK showed: clears it, opens `data.url` in a new tab, reports `clicked` / `opened`, and clears the SDK's badge if the notification set one. A click on a notification your extension created itself is ignored: nothing is cleared, opened or reported. |
| `chrome.notifications.onClosed` (two listeners) | Only for a notification the SDK showed: reports `dismissed` when the user closed it, and removes the SDK's stored entry and auto-dismiss alarm. For any other notification nothing is reported or stored. |
| `chrome.alarms.onAlarm` | Acts only on alarms whose name starts with `pt-dismiss:`; every other alarm is ignored. |
| `chrome.alarms.onAlarm` (a second listener, added only with the `identity` option) | Acts only on the alarm `pt-retry`: it makes the registration that is due (see [Retries](#retries)). Every other alarm is ignored. |
| `chrome.action.onClicked` | Clears the toolbar badge text **if the SDK set it** and has not cleared it since. A badge your extension set is left alone. Only when the manifest has an `action` key. Chrome's [`action` reference](https://developer.chrome.com/docs/extensions/reference/api/action#event-onClicked) says this event is not dispatched for an action that has a popup. |
| `chrome.permissions.onAdded` / `onRemoved` | Acts only when `notifications` is in the list: on a grant it adds the notification listeners and registers with the remembered identity, if one was asked for and `unsubscribe()` was not called since (with the `identity` option it asks your callback and registers the answer, without waiting for a [retry](#retries) time); on a removal it forgets its cached registration. Chrome does not document that these events reach a service worker. |
| `chrome.runtime.onMessage` (one listener) | Reacts to exactly two message types, both sent by the SDK's page functions, and both only when the sender is a page of this extension (see [Who may call](#who-may-call)). `pushto:permission-granted`: it does what a grant does, except that with the `identity` option it does not register before a [retry](#retries) time; it never answers, and from any other sender the message is ignored (1.1 took it from any sender with the extension's id, a content script included). `pushto:call`: it runs the method, keeps the channel open and answers when the method has settled; a refused call is answered at once. For every other message, whatever its prefix, it returns `undefined` at once and never calls `sendResponse`, so your own `onMessage` listeners and their replies are unaffected. Do not use these two types yourself, and do not answer them. |

The `chrome.notifications` listeners are added only while the extension
holds the `notifications` permission (see [Path B](#path-b-an-extension-that-already-has-users)).

**Messages.** What the page functions and the worker exchange, in case you
see them in a listener of your own. Use the [page functions](#page-api)
rather than sending these yourself:

| Direction | Message |
| --- | --- |
| Page → worker | `{ type: 'pushto:call', v: 1, method }`, where `method` is `'getState'`, `'subscribe'`, `'unsubscribe'` or `'identityChanged'` |
| Worker → page | `{ pushto: 1, ok: true, value }`, or `{ pushto: 1, ok: false, error: { name, message, status?, code?, details? } }` |
| Page → worker | `{ type: 'pushto:permission-granted' }`, never answered; taken from a page of the extension only |

**Which notifications are the SDK's.** The ones it created: an id it has an
entry for in `pt_notifications`, or one it created since the worker started.
Everything else belongs to your extension. Avoid creating notifications of
your own under a purely numeric id that could equal a Push To
`notification_id`.

**The toolbar badge.** The SDK sets it when a notification with `data.badge`
is shown (the text, and the colour if given) and records that in
`pt_badge`. It clears the badge only while that record exists: when that
notification is clicked, when the toolbar icon is clicked, and on a sign-out
or `unsubscribe()`. If your extension sets the badge after the SDK did, the
record is still there, so the next of those events clears it; do not send
`data.badge` if your extension uses the badge for something else.

**The push subscription.** A service worker has one push subscription. The
SDK creates it (`userVisibleOnly: true`, the platform's VAPID key), replaces
one that was made for another VAPID key, and removes it on `unsubscribe()`.
Do not use `pushManager` for another purpose in the same extension.

**Notification ids.** A Push To notification is shown under its
`notification_id` as a string (for example `"1234"`).

**Alarms.** Names start with `pt-dismiss:` (one per notification with
`data.auto_dismiss`, removed when it fires or the notification closes). With
the `identity` option there is one more, `pt-retry`: a single alarm with no
repeat. It is set when the SDK starts a registration by itself, for the
time of the next attempt should this one fail or the worker stop before it
ends, and it stays, moved to the time of the next attempt, while a
registration is failing. When it fires while the attempt it was set for is
still under way in the same worker, it is set again for the next step of
the schedule. It is removed when a registration succeeds, when
an attempt ends with nothing to retry (the user opted out meanwhile, for
example) and no earlier failure is still waiting for its time, and by
`unsubscribe()`. Chrome's
[`alarms` reference](https://developer.chrome.com/docs/extensions/reference/api/alarms#persistence)
says an alarm persists "until the extension updates" and advises making
sure important alarms exist each time the service worker starts, so a
worker start that finds an attempt still due sets the alarm again.

**Storage.** The SDK reads and writes only the keys below, and never calls
`clear()`. `chrome.storage.local` is readable and writable by your
extension's own content scripts by default (see
[What a content script can reach](#what-a-content-script-can-reach)) and is
stored on disk unencrypted, so nothing that works as a credential is put
there. The identity proof (`hash`) and the user's fields that you pass to
`identify` go to `chrome.storage.session`, which is limited to the
extension's trusted contexts by default and is emptied when the browser
closes (where a browser has no session storage they are kept in the worker's
memory only). The `hash` and the fields that your `identity` callback
returns are stored nowhere.

`chrome.storage.local`:

| Key | Content |
| --- | --- |
| `pt_anonymousId` | The random UUID of this browser's anonymous subscriber. Never deleted by the SDK. |
| `pt_registration` | The last successful registration: its time, a SHA-256 of everything that was sent (not the data itself), the ids the API answered (`userId`, `endpointId`), the external id, a SHA-256 of the subscription's address and keys, and (`configHash`, new in 1.2) a SHA-256 of the API root, the API key and the configured VAPID public key. The key itself is never stored. |
| `pt_identity` | Which identity was last asked for, by a call or by an answer of the `identity` callback: the user's `id` (absent for the anonymous subscriber) and whether more than the id was given. `{}` after `reset()`. Kept by `unsubscribe()`: it is what `subscribe()` registers. It also holds `pending: true` (new in 1.2), written when `identityChanged()` is called and removed when an identity is remembered again; while that is there, no push is displayed. |
| `pt_registrationError` | New in 1.2. The last registration attempt that failed: its code, its HTTP status, its time, how many attempts have failed in a row (with the `identity` option: how many made on the [retry schedule](#retries) have failed or gone unfinished) and, with that option, the time of the next attempt. No message, no `hash` and no user field. Removed when a registration succeeds and by `unsubscribe()`. |
| `pt_registrationAttempt` | New in 1.2; only with the `identity` option, and not with `enabled: false`. A registration the SDK is making by itself, from the moment it decides to make one until that attempt ends: three numbers (when it began, which attempt in a row it is, and when the next one is due if this one never ends). No user field. Removed when the attempt ends, whichever way, and by `unsubscribe()`; one that a stopped worker left behind is what makes the next worker try again. |
| `pt_vapidKey` | The VAPID public key read from the API, with the host and the time it was read. It is trusted for 24 hours, and stays until the next read replaces it or `unsubscribe()` deletes it. |
| `pt_optedOut` | `true` from the `unsubscribe()` call (it is written when the call is made, before the call's turn among the other methods comes), until `subscribe()`. |
| `pt_badge` | `true` while the toolbar badge is one the SDK set. |
| `pt_notifications` | The notifications currently on screen (each with its ids, title, message, icon address, context message, link, badge, tag and auto-dismiss time, and for a message of the previous backend whether it stays until the user acts), so a click can be handled by a worker that started later. Entries are removed when the notification closes. |

`chrome.storage.session`:

| Key | Content |
| --- | --- |
| `pt_identity` | The fields last passed to `identify` / `registerPushSubscription`: `id`, `hash`, `email`, `name`, `imageUrl`, `language`. Written only by those explicit calls, never for an answer of the `identity` callback. Removed by `reset()`, and by any answer of the callback the SDK applies. |
| `pt_registrationError` | The same record as in `chrome.storage.local`, kept here only when it could not be written there (the area is full), so that the time of the next attempt is not lost; where a browser has no session storage, in the worker's memory. Removed with the other one. |

**Tabs.** Clicking a notification with a `data.url` opens that URL in a new
tab (`http:` and `https:` only). The address is checked when the push
arrives and again when it is read back from `pt_notifications` for the
click; one that is no longer an `http:` or `https:` URL opens nothing.

### What a content script can reach

Chrome gives an extension's content scripts the same `chrome.storage.local`
as its service worker, to read and to write, unless the extension changes
that. The SDK's state is there, so this is part of what you rely on when
you ship a content script:

- **What it can read:** the keys of the table above. That is the signed-in
  user's `id`, the ids the API answered, the title, message and link of the
  notifications on screen, whether the user opted out, and
  `pt_anonymousId` (see [Things to know](#things-to-know) for what that id
  allows). It cannot read a `hash`: none is stored there.
- **What it can change:** code running in your content script could remove
  `pt_optedOut`, after which the SDK no longer knows that the user opted
  out and registers again at the next worker start or `identify` call;
  rewrite `pt_identity`, which can make the SDK display the pushes of a
  user whose sign-out it was still holding them back for; or change the
  link of a notification on screen to another `http:` or `https:` address.
- **What that takes:** code running in a content script of your own
  extension, for example a web page that exploits a flaw in that script.
  A web page by itself, and another extension, cannot reach this storage.
  The SDK's messages are not a way in either: see
  [Who may call](#who-may-call).

If your content scripts do not use `chrome.storage.local` themselves, you
can close the area to them, at the top level of your service worker:

```js
// background.js. `?.`: the method exists from Chrome 102.
chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' });
```

Chrome's
[`storage` reference](https://developer.chrome.com/docs/extensions/reference/api/storage#storage_areas)
says of `storage.local` that it is exposed to content scripts by default
and that "this behavior can be changed by calling" `setAccessLevel()` on
it, and its
[`StorageArea` reference](https://developer.chrome.com/docs/extensions/reference/api/storage/StorageArea#method-StorageArea-setAccessLevel)
lists the method from Chrome 102. That is as far as this advice goes: **we
have not tried it**, neither that Chrome then refuses a content script's
access to `storage.local` nor that the SDK runs unchanged in such an
extension (it should: it uses the area from the service worker only, and
the page functions do not use it). The setting covers the whole area, your
own keys included, so it is not an option for an extension whose content
scripts keep their own data there.

## Store listing and privacy policy

Adding the SDK changes two things that a store reviewer and your users are
told about: the permissions in your manifest, and the data that leaves the
browser for the Push To API. This section has texts to paste and adapt for
both. They cover the SDK's part only (add what the rest of your extension
does), they are built from [What the SDK sends](#what-the-sdk-sends) and
[What the SDK owns in your extension](#what-the-sdk-owns-in-your-extension),
and they are a starting point, not legal advice.

Text in `[square brackets]` is yours to fill in. `[ASK PUSH TO: …]` marks a
fact about the Push To service that this guide does not state: get it from
Push To before you publish.

### Privacy policy text

**An extension that only registers anonymous browsers** (you call `reset()`,
or your `identity` callback always returns `null`, and you never pass a
user):

> **Push notifications**
>
> [Product] uses Push To, a notification delivery service, to send
> notifications to this browser. While notifications are on, the extension
> sends the following to Push To's servers at `[API host]`, over HTTPS:
>
> - the push subscription your browser created for [Product]: its address
>   at your browser's push service, and the public key and the secret used
>   to encrypt notifications for this browser;
> - a random identifier that the extension generates for this installation.
>   It is not derived from your device, your browser or an account;
> - the extension's ID, your browser's language setting and the version of
>   the notification component.
>
> This is sent when notifications are set up, again when any of it changes,
> and otherwise at most once every 24 hours while you use the browser. When
> a notification is shown, and when you click or close it, the extension
> tells Push To which notification it was and which of these happened. As
> with any connection to a server, Push To's servers also receive your IP
> address and your browser's user-agent string.
>
> We use this to deliver notifications to you and to know whether they were
> delivered and acted on
> [, and to decide which notifications to send you and how often].
> Notifications travel from Push To to your browser through your browser's
> push service (for Chrome, Google's Firebase Cloud Messaging), encrypted
> for this browser.
>
> For notifications, the extension does not read or send your browsing
> history, the pages you visit or their content. On your device it stores
> the random identifier, a record of its last registration with Push To
> and of the last attempt that failed or has not finished,
> Push To's public key, your choice to turn notifications off, and the
> content of notifications while they are on screen.
>
> You can turn notifications off
> [where: your control that calls `unsubscribe()`].
> The extension then removes the push subscription from your browser and
> asks Push To to stop using it.
> [How long the record at Push To is kept: your rule.]
> [How to ask for its deletion: your contact.]

**Additions for an extension that identifies users** (you call `identify`
or return a user from your `identity` callback, or pass `email`, `name`,
`imageUrl` or `language`). Keep the lines for the fields you pass:

> When you are signed in to [Product], the extension also sends Push To:
>
> - your [Product] account ID, so that notifications for your account reach
>   this browser;
> - [your email address] [and your name];
> - [the address of your profile image]
>   [and your language setting in [Product]];
> - a verification code issued by our server, which proves to Push To that
>   the account ID is yours. Push To checks it and does not store it.
>   [Keep this line if you pass `hash`.]
>
> Push To keeps a record of your account ID [, email address and name]
> together with this browser's push subscription. When you sign out, the
> extension registers this browser under its random identifier again, and
> Push To stops sending your account's notifications to it. The record of
> your account stays at Push To until [your rule].
> [When you delete your account / When you ask us to],
> we delete that record at Push To, with its push subscriptions and its
> notification history.
>
> On your device, the extension keeps your account ID, so that it can tell
> when another user signs in. [Your email address, your name and] the
> verification code are kept only until you sign out or close the browser.
> [That last sentence is for `identify`. If you use the `identity` option
> and never call `identify`, write instead: "[Your email address, your name
> and] the verification code are not stored on your device."]

What these texts rest on, and what they leave open:

- **`[API host]`** is the one host the SDK calls: your `apiBaseUrl`, or the
  host the package was built with. `(await pushTo.getState()).apiBaseUrl`
  shows it.
- **The push service** is a second party on the way to the browser. The
  browser chooses it, not the SDK and not you: Chrome's is Firebase Cloud
  Messaging
  ([Web Push in extensions](https://developer.chrome.com/docs/extensions/how-to/integrate/web-push#push_providers_and_push_services)).
  The Push To API encrypts each notification with the keys of the browser's
  subscription (Web Push message encryption, RFC 8291) before it hands it to
  the push service.
- **"And how often"** applies if you use what the API does with feedback
  beyond recording it: `clicked` and `dismissed` events are read by its
  recommendations and by the budget that decides whether one more
  notification is sent. A direct send with `POST /v1/notifications` reads
  neither, so drop the bracket if that is the only way you send.
- **What the API stores from the SDK's requests.** A user record (the
  external id, and `email`, `first_name` and `last_name` if they were sent
  when the record was created); an endpoint record (the push address, its
  keys, the metadata listed under
  [What the SDK sends](#what-the-sdk-sends), when it was created and when
  it was last sent to); and one event per feedback request (the
  notification, the event type and the API's time). Feedback about a test
  notification is not stored. `hash` is checked and not stored. The API's
  own code does not read or store the IP address or the `User-Agent`;
  `[ASK PUSH TO: what the platform that runs the API logs, and for how long]`.
- **Turning notifications off is not deletion.** After `unsubscribe()`, and
  for the previous user after a sign-out, the endpoint record is disabled
  and stays. Records are removed by the
  [delete-user call](#delete-a-user-account-deletion) from your server,
  which removes everything the API holds about that user and keeps nothing
  in anonymised form. An anonymous subscriber is a user record too
  (`anon:<anonymousId>`) and is deleted the same way.
- **What stays on the device** is the list under
  [Storage](#what-the-sdk-owns-in-your-extension). None of it is sent
  anywhere except as listed in [What the SDK sends](#what-the-sdk-sends).
- **Not stated in this guide**, and needed for most privacy policies:
  `[ASK PUSH TO: how long records are kept when you do not delete them]`,
  `[ASK PUSH TO: the country or region where the API and its database run]`,
  `[ASK PUSH TO: the sub-processors Push To uses]` and
  `[ASK PUSH TO: whether Push To acts as your processor, and the data processing agreement]`.

### Chrome Web Store: the Privacy practices tab

The fields below are the ones Google documents in
[Fill out the privacy fields](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy).
That page and its screenshots are where the field names, the answer options
and the data categories in this section come from; if your dashboard words
one differently, go by the dashboard.

#### Permission justification

The dashboard lists the permissions declared in your manifest, with one text
field for each (1,000 characters in Google's screenshot). The SDK needs
three:

| Permission | Text |
| --- | --- |
| `notifications` | [Product] shows the user notifications that our server sends (for example [what you notify about]). The permission is needed twice: to display them with chrome.notifications, and to receive them, because Chrome only lets an extension subscribe to Web Push when it holds the notifications permission. A notification is shown only when our server sends one, and clicking it opens its link in a new tab. |
| `alarms` | Our server can set a display time for a notification, after which the extension removes it from the screen. The extension's service worker can be stopped before that time is over, so the removal is scheduled with chrome.alarms, which starts the worker again. The extension creates one alarm per such notification, with no repeat, and removes it when the notification closes. [With the `identity` option, add:] While the extension registers this browser with our notification service, and after a registration failed, it keeps one more alarm, with no repeat, so that an attempt that failed, or that was cut short because the browser stopped the service worker, is made again later. It removes the alarm when the registration succeeds. |
| `storage` | Keeps, on the user's device, the state the notification feature needs after the service worker restarts: a random identifier of this installation, the record of its last registration with our notification service and of the last attempt that failed or has not finished, the user's choice to turn notifications off, and the notifications that are on screen, so that a click on one can be handled. It uses chrome.storage.local and chrome.storage.session, not chrome.storage.sync. |

- **Path B** declares `notifications` under `optional_permissions`. If the
  dashboard asks for its justification, add to the text above: "The
  permission is optional. The extension asks for it only when the user
  clicks [your button] in [your page], and works without it until then."
  Google's page does not say whether optional permissions are listed.
- **`alarms` is used for two things**: a notification sent with
  `data.auto_dismiss`, and, with the `identity` option, the
  [retry](#retries) after a registration that failed or that the worker
  did not live to finish. Keep the sentences of the
  text above that are true for you. The SDK's code tolerates a missing
  `chrome.alarms` (the constructor does not throw, an auto-dismiss is then
  skipped with a `console.warn`, and a retry is made by the first worker
  start after its time), but an extension without the permission has not
  been run in a real Chrome.
- **No host permission** is needed, so there is none to justify. Chrome
  treats a request from an extension that has no host permission for the
  target as an ordinary cross-origin request
  ([Cross-origin network requests](https://developer.chrome.com/docs/extensions/develop/concepts/network-requests#extension-origin)),
  and the API allows those from any origin on every `/v1` route. If you add
  a host for a notification icon (see [Notifications](#notifications)),
  that one is yours to justify.
- **Nothing else is declared for the SDK.** Opening a notification's link
  uses `chrome.tabs.create`, which needs no permission (the
  [`tabs` reference](https://developer.chrome.com/docs/extensions/reference/api/tabs#perms)
  names creating a tab among the features that need none). `"action"` is a
  manifest key, not a permission.

Google's [permissions policy](https://developer.chrome.com/docs/webstore/program-policies/permissions)
asks for the narrowest permissions that implement your features; the three
above are all the SDK uses.

#### Remote Code

Answer **"No, I am not using remote code."** as far as the SDK is concerned.
The dashboard defines remote code as "any JS, Wasm, or CSS that is not
included in the extension's package", including external `<script>` files,
modules that point to external files, and strings run through `eval()`. The
SDK has none of these: each of its two entries is one self-contained file
with no runtime dependencies, and it contains no `eval`, `new Function`,
`importScripts` or dynamic `import()`. What it receives over the network is
data: the API's JSON answers (ids and the VAPID public key) and push
messages (a title, a body and the display options under
[Notifications](#notifications)), which it parses and never executes. A
notification's `data.url` is opened in a new tab and its `data.icon` is
handed to `chrome.notifications` as an image address. Google's
[Manifest V3 requirements](https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements)
allow an extension to load external data that contains no logic, and name
images as an example.

#### Data usage

The first group of checkboxes asks "What personal and sensitive data do you
plan to collect from users now or in the future?". For the SDK's traffic:

| Category | The SDK's traffic | Why |
| --- | --- | --- |
| Personally identifiable information | **Yes** if you pass `id`, `email` or `name`. For anonymous browsers, your decision. | Google's examples are "name, address, email address, age, or identification number". An account id, an email address and a name are in that list. An anonymous browser sends a random installation identifier and its push subscription: they identify the installation, not a person, and Google's pages do not say whether such an identifier belongs here. Its [User Data FAQ](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq) does ask the privacy policy to cover "persistent identifiers". Ticking the box is the cautious choice. |
| Health information | No | Nothing of the kind is read or sent. |
| Financial and payment information | No | Nothing of the kind is read or sent. |
| Authentication information | Your decision if you pass `hash`; otherwise no. | The examples are "passwords, credentials, security question, or personal identification number (PIN)". The SDK handles no password or login. `hash` is a proof your server issues for the user's id, which the SDK sends to the API; whether that is a "credential" in Google's sense is not stated anywhere. Your own sign-in usually decides this box before the SDK does. |
| Personal communications | No | The SDK sends no message content from the browser. The text of a notification travels the other way, from your server. |
| Location | Your decision. | The SDK reads no location and sends no address in any request body. Google's examples for this category include "IP address", and the API receives the connection's IP address as every server does. Whether that counts as collecting it depends on whether it is kept: see the `[ASK PUSH TO]` about logs above. |
| Web history | No | The SDK does not read tabs, history or page titles. |
| User activity | **Yes** | The examples are "network monitoring, clicks, mouse position, scroll, or keystroke logging". The SDK reports when the user clicks or closes one of your notifications (`clicked`, `opened`, `dismissed`), and that one was shown (`delivered`). It reports nothing the user does elsewhere. |
| Website content | No | The SDK does not read pages. |

The second group is three statements you certify: "I do not sell user data
to third parties", "I do not use or transfer user data for purposes that are
unrelated to my item's single purpose" and "I do not use or transfer user
data to determine creditworthiness or for lending purposes". They are about
you. What the SDK contributes is the fact that it transfers the data above
to one recipient, the Push To API, to deliver your notifications and report
on them; what Push To may do with it is set by your agreement with Push To
(`[ASK PUSH TO]` above).

The dashboard shows these disclosures to users, and Google asks that they
agree with your privacy policy.

#### Privacy policy

Google requires a privacy policy from every extension that handles any user
data, linked in this field, and it must name "all parties the user data
will be shared with"
([Privacy Policies](https://developer.chrome.com/docs/webstore/program-policies/privacy)).
With the SDK that includes Push To.

## `userVisibleOnly`

The SDK subscribes with `userVisibleOnly: true` and displays every push it
can parse with `chrome.notifications.create`. Chrome's documentation does not
say whether a `chrome.notifications` notification counts as the user-visible
notification a `userVisibleOnly: true` subscription promises, and we have not
confirmed on a real device what Chrome does (for example, whether it ever
adds a notification of its own). If you see a notification you did not send,
please report it with your Chrome version. Silent push
(`userVisibleOnly: false`) exists for extensions from Chrome 121; the SDK
does not use it.

## API reference

### `new PushNotifications(options)`

```ts
interface PushSubscriptionOptions {
  apiKey: string;
  defaultNotificationIcon?: string;
  apiBaseUrl?: string;
  vapidPublicKey?: string;
  enabled?: boolean;
  identity?: () => IdentityAnswer | Promise<IdentityAnswer>;
}

type IdentityAnswer = (User & { id: string | number }) | null;
```

| Option | Description |
| --- | --- |
| `apiKey` | Your browser key: a Push To API key **without** the `sending` / `admin` permission. A non-empty string; only `enabled: false` does without one. |
| `defaultNotificationIcon` | Icon used for every notification. Wins over the notification's own `data.icon`. |
| `apiBaseUrl` | Host of the Push To API, **without** `/v1` (the SDK appends it; a trailing slash is fine). Overrides the host the package was built with. Must be `https:` (`http:` is accepted for loopback hosts only: `localhost`, `*.localhost`, `127.0.0.1`, `[::1]`, because the key travels in a header) and have no query or fragment. |
| `vapidPublicKey` | The platform's VAPID public key (base64url). When omitted, the SDK reads it from `GET /v1/vapid-key` before every registration it sends, and keeps what it read in `chrome.storage.local` for up to 24 hours to check, without a request, that nothing changed: a call that resolves `unchanged` reads no key. |
| `enabled` | `false` makes the SDK send no request to the Push To API at all. A boolean; default `true`. See [A build that sends nothing](#a-build-that-sends-nothing-enabled-false). |
| `identity` | A function that returns the signed-in user, or `null`. With it the SDK registers by itself. See [The `identity` option](#the-identity-option). |

Must be called at the top level of the service worker. It never throws, and
never fails because the `notifications` permission is missing. Constructing
it again in the same worker adds no second listener and switches to the new
options.

**Hold one instance.** The instance constructed last is the SDK: the
listeners, the page calls and the registrations the SDK makes by itself all
go to it. An earlier instance that your code still holds is not switched
off: its methods keep working with the options it was constructed with, so
a call on it after a later `enabled: false` construction still sends
requests. Holding two instances is not supported; keep the one constructed
last and drop the others.

#### Configuration errors

A configuration the SDK cannot start with does not throw from the
constructor, so it does not stop the rest of your service worker (your
sign-in, for example). These are configuration errors:

- the constructor runs outside a service worker;
- `apiBaseUrl` is not valid, or none was passed and the package was built
  without a host;
- the options are not an object;
- `apiKey` is missing or empty (new in 1.2; not with `enabled: false`);
- `enabled` is given and is not a boolean, or `identity` is given and is
  not a function (`null` counts as given);
- one of the SDK's listeners could not be added.

Where it shows up:

| Where | What you see |
| --- | --- |
| The worker's console, and Chrome's Errors page for the extension (`chrome://extensions` → **Errors**) | One `console.error` per construction: `[PushTo] PushNotifications could not start: … Every method rejects with this error, and no request is made.` |
| Every method | Rejects with the same `PushToApiError`: `code` `configuration_error`, `status` `0`, and the reason as `message`. It comes before a method's own `TypeError`s. |
| A page | `getState()` resolves to `status: 'unavailable'` with `error.code` `configuration_error` and the message; the other page functions reject with the error. |
| Each push that arrives | One `console.warn`, and nothing is shown. |

Such an instance sends nothing, and its methods store nothing. Its
listeners are in place, so a click on a notification that an earlier worker
showed still opens its link; nothing is reported. It shows no push because
`identify` and
`reset` reject, so nothing keeps track of who is signed in. Outside a
service worker no listener is added at all, and a page call gets
`sdk_unavailable`. The error is not stored: constructing again with valid
options, in the same worker or the next, gives a normal instance.

Chrome's
[debugging guide](https://developer.chrome.com/docs/extensions/get-started/tutorial/debug)
says the Errors page records `console.error` and warnings. We have seen it
there: in Chrome for Testing 151, a worker constructed with a refused
`apiBaseUrl` had `[PushTo] PushNotifications could not start: …` listed
under Errors (as an error, with the SDK's file as its source), the
constructor returned, the next line of the worker ran, a page's
`getState()` gave `unavailable` with `configuration_error`, and no request
was made.

### Methods

| Method | Resolves to | Section |
| --- | --- | --- |
| `identify(user: User)` | `RegistrationResult` | [Identity](#identify-and-reset) |
| `reset()` | `RegistrationResult` | [Identity](#identify-and-reset) |
| `identityChanged()` | `RegistrationResult` | [Identity](#identitychanged) (needs the `identity` option) |
| `registerPushSubscription(user?: User)` | `RegistrationResult` | [Identity](#identity) (older name) |
| `getState()` | `PushState` | [Verify your integration](#verify-your-integration) |
| `sendTestNotification()` | `{ notificationId: number }` | [Verify your integration](#verify-your-integration) |
| `unsubscribe()` | `void` | [Lifecycle and deletion](#lifecycle-and-deletion) |
| `subscribe()` | `RegistrationResult` | [Lifecycle and deletion](#turn-notifications-back-on-subscribe) |

`identify`, `reset`, `registerPushSubscription`, `subscribe`, `unsubscribe`
and `sendTestNotification` run one at a time, in the order they were called, each
after the one before it has settled; one that failed does not stop the next.
So `identify` right after `reset`, or `sendTestNotification` right after
`identify`, needs no waiting or locking on your side. The `identity`
callback runs outside that queue, so a slow one does not hold up
`identify`, `reset` or `unsubscribe`; its answer is applied in the queue,
and only if no `identify`, `reset` or `identityChanged` was called since it
was asked. Two things do not wait for their turn in that queue, because a
request made earlier can hold it for seconds: `unsubscribe()` holds pushes
back and stores its flag when it is called, and `identityChanged()` holds
pushes back and stores its mark when it is called.

### Page functions

From `@push-to/chrome-extension/page` (see [Page API](#page-api)):

| Function | Resolves to | Rejects with |
| --- | --- | --- |
| `getState()` | `PageState`: the worker's `PushState`, or `{ status: 'unavailable', error: { code, message } }`. | Never. |
| `enableNotifications()` | `PageState`: the state after `subscribe()`, or the current state if the user declined. Call it first in a click handler. | What `subscribe()` rejects with, or Chrome's error if the permission could not be asked for. |
| `subscribe()` | `RegistrationResult` | What the worker's `subscribe()` rejects with, `sdk_unavailable`, `sender_not_allowed`, `configuration_error`. |
| `identityChanged()` | `RegistrationResult` | What the worker's `identityChanged()` rejects with (a `TypeError` without the `identity` option), and the same three codes. |
| `unsubscribe()` | `void` | The same three codes, or an `Error` with the browser's name and message if the browser could not remove the subscription. |
| `requestNotificationPermission()` | `boolean`: whether the user granted `notifications`. Call it first in a click handler. | Chrome's error if the permission could not be asked for. |

The entry also exports `PushToApiError` (see
[Errors in a page](#errors-in-a-page)) and the types `PageState`,
`UnavailableState`, `PushState`, `NotificationStatus`,
`RegistrationResult`, `RegistrationStatus`, `RegistrationError` and
`IdentityUnavailableReason`. Of the
functions, the main entry exports `requestNotificationPermission()` only.

`requestNotificationPermission()` also tells the worker about the grant,
with a message the SDK there takes from a page of the extension only. With
the `identity` option the worker then asks your callback and registers,
but not before a [retry](#retries) time; `enableNotifications()` and
`subscribe()` do not wait for one.

### Types

```ts
interface User {
  id?: string | number; // required by identify(); a number must be a safe
                     // integer: pass a larger id as a string
  hash?: string;     // identity proof for `id`, computed by your server
  email?: string;
  name?: string;
  imageUrl?: string;
  language?: string;
}

interface PushState {
  status: NotificationStatus; // the value for UI; see "Page API"
  permission: 'granted' | 'missing';
  subscribed: boolean;
  registered: boolean; // kept for compatibility; false every 24 hours
  optedOut: boolean;
  enabled: boolean; // false with `enabled: false`
  registrationError?: RegistrationError; // the last failed attempt
  deliveryBlocked?: 'opted_out' | 'identity_change_pending';
  userId?: number;
  endpointId?: number;
  externalId?: string;
  anonymousId: string;
  registeredAt?: string; // ISO 8601
  apiBaseUrl: string;
  sdkVersion: string;
}

type NotificationStatus = 'on' | 'pending' | 'off' | 'permission_required';

interface RegistrationError {
  code: string;     // PushToApiError.code, or a browser error's name
  status: number;   // HTTP status; 0 when there was no response
  at: string;       // ISO 8601
  retryAt?: string; // ISO 8601; only with the `identity` option
}

// `details.reason` of a PushToApiError whose code is `identity_unavailable`.
type IdentityUnavailableReason = 'error' | 'timeout' | 'invalid_answer' | 'superseded';

// What getState() of the page entry resolves to.
type PageState = PushState | UnavailableState;

interface UnavailableState {
  status: 'unavailable';
  error: { code: string; message: string };
}
```

### Registration

A registration is one call, `POST /v1/subscriptions`, with the user's
`external_id` and the browser's push subscription
(`PushSubscription.toJSON()`). The API finds the user with that
`external_id`, or creates it, and registers the subscription for it, all or
nothing.

**How `User` maps to the API**

| `User` field | Sent as |
| --- | --- |
| `id` | `external_id`: a string with surrounding whitespace trimmed, a number as its decimal string. A number must be a safe integer (`Number.isSafeInteger`); any other number is rejected with a `TypeError`, so pass a larger id as a string. Without an `id` the SDK sends `anon:<anonymousId>`, so registering again reaches the same anonymous user instead of creating a new one. |
| `hash` | `user_hash`, only when an `id` is given. A `hash` without an `id` is dropped, with one `console.warn`. See [Identity verification](#identity-verification). |
| `email` | user `email`. Must be a valid address, or the API answers `422`. |
| `name` | split on the first run of whitespace into user `first_name` and `last_name` (`"Jane van der Berg"` → `Jane` / `van der Berg`; a single word is only a `first_name`). |
| `imageUrl` | subscription `metadata.image_url` |
| `language` | subscription `metadata.language` |

Absent and empty fields are left out.

**What is skipped.** The SDK first asks the browser for its existing push
subscription and reuses it; it only subscribes again when there is none, or
when the existing one was made for a different VAPID key (that one is
unsubscribed first). After a successful registration it stores the time and
a hash of everything it sent (API host, key, user fields, `hash`, endpoint,
subscription keys, metadata). While that hash is unchanged and the
registration is less than 24 hours old, the call makes no request and
resolves with `status: 'unchanged'`.

After 24 hours the call is sent again even if nothing changed. When
`vapidPublicKey` is not configured, the VAPID key is read again then, and on
any other full registration as well. That is how a browser recovers from
what it cannot see: a subscription the API disabled, a user removed on the
server, a rotated VAPID key (a configured key that was rotated has to be
changed in your code).

**Without the `notifications` permission** nothing is subscribed or sent:
Chrome makes every `pushManager` call fail at once without it, and shows no
prompt. The call resolves with `status: 'permission_required'`.

**When the permission is removed** (`chrome.permissions.remove`), the SDK
forgets its cached registration, so the next grant registers in full.

**A subscription the API refuses.** If the API answers
`409 endpoint_conflict` (the browser's push address is already registered
with different keys, which this browser's own registrations cannot cause),
the SDK unsubscribes, subscribes again and registers the new subscription,
once. A second refusal rejects the promise.

### Notifications

The SDK shows the push message the Push To API sends:

```json
{ "title": "Goal!", "body": "Arsenal 1-0", "data": { "url": "https://example.com/match/1" }, "notification_id": 1234 }
```

`title` and `body` are the notification's title and message (`body` may be
`null`). `data` is whatever you set when sending; the SDK reads these members
from it. All are optional, and a member of the wrong type is ignored:

| `data` member | Type | Effect |
| --- | --- | --- |
| `url` | string | Opened in a new tab when the notification is clicked. Only an absolute `http:` or `https:` URL is opened; anything else (`javascript:`, `chrome:`, a relative URL…) opens nothing. |
| `icon` | string (`https:` URL) | The notification icon. |
| `context_message` | string | Secondary line of the notification (`contextMessage`). |
| `badge` | `{ "text": string, "color"?: string }` | Sets the toolbar badge when the notification is shown; cleared when it is clicked, or when the toolbar icon is clicked. |
| `tag` | string | A new notification removes the ones still on screen with the same tag. |
| `auto_dismiss` | `{ "behavior": "timed", "dismiss_time_ms": number }` | Removes the notification after that long, even if the service worker was terminated in between. A terminated worker is started again by an alarm, and the SDK sets that alarm for 30 seconds at the least, so a shorter time is exact while the worker stays alive and about 30 s otherwise. (The 30 seconds are the SDK's own floor: Chrome's [`alarms` reference](https://developer.chrome.com/docs/extensions/reference/api/alarms) states a limit of one second, and that Chrome may delay an alarm further.) |

**Icon.** The first of these that exists is used: the constructor's
`defaultNotificationIcon`, `data.icon`, the largest icon in your manifest's
`icons`, then a built-in transparent image. If Chrome cannot load an icon the
next one is tried, so the notification is still shown. Whether Chrome loads
a remote icon for an extension that has no `host_permissions` for the icon's
host has not been verified; if it does not, the fallback applies, and adding
the host to `host_permissions` (or using `defaultNotificationIcon` with a
packaged image) is the way to get your icon.

A message in the previous backend's shape is displayed too (see
[From 0.0.x](#from-00x)); one in any other shape is logged with
`console.warn` and ignored. Nothing is shown and nothing is reported either
for a message that arrives while the extension does not hold the
`notifications` permission, after `unsubscribe()`, or while the first
registration or a change of user has not been confirmed by the API, which
includes the time from an `identityChanged()` call until its answer is
applied (see [Shared computers](#shared-computers)). The same goes for a
message that arrives
while the SDK cannot read that state from `chrome.storage.local`: it is
logged with `console.warn` and not shown. An SDK that
[could not start](#configuration-errors) shows nothing either.

#### Events sent

The SDK reports what happens to each notification with `POST /v1/feedback`
(`{ notification_id, event_type }`; the API stamps the time, so a device with
a wrong clock still reports correctly):

| When | `event_type` |
| --- | --- |
| The notification is shown | `delivered` |
| The user clicks it | `clicked` |
| The tab for `data.url` has opened | `opened` |
| The user closes it | `dismissed` |
| The system closes it, it is auto-dismissed, or it is replaced by one with the same `tag` | nothing |

`dismissed` is sent only when Chrome reports the close as made by the user
(`byUser` in `chrome.notifications.onClosed`). What Chrome reports for each
way of closing a notification on each platform (for example from the macOS or
Windows notification centre) still has to be confirmed in real Chrome; where
it reports `false`, no `dismissed` is sent.

With `enabled: false` nothing is reported. Feedback is best effort: a failed
call is logged with `console.warn` and never
throws or interrupts showing the notification or opening its URL. If
`chrome.storage.local` cannot be written, the notification is still shown, but
its click opens nothing and reports nothing.

### Errors

A refused API call rejects with a `PushToApiError`:

```typescript
import { PushToApiError } from '@push-to/chrome-extension';

try {
  await pushTo.identify({ id: 'user-123', email: 'not-an-email' });
} catch (error) {
  if (error instanceof PushToApiError) {
    error.status; // 422
    error.code; // "validation_error"
    error.message; // "email must be an email address"
    error.details; // extra context, when the API gives any
  }
}
```

`status` and `code` come from the API:

| Status | `code` | When |
| --- | --- | --- |
| `401` | `unauthorized` | Missing or invalid API key. |
| `403` | `user_hash_required` | Identity verification is on and an `id` was sent without `hash`. |
| `403` | `invalid_user_hash` | The `hash` is not the one for this `id` (or no identity secret was issued). |
| `404` | `subscription_not_found` | `sendTestNotification`: the API holds no active subscription with this browser's keys. |
| `409` | `endpoint_conflict` | The subscription's address is registered with different keys, and still was after the SDK replaced it once. |
| `410` | `subscription_gone` | `sendTestNotification`: the push service no longer knows the subscription. |
| `422` | `validation_error` | A field was refused, for example an invalid `email`. |
| `422` | `endpoint_limit_reached` | The user already has 20 active subscriptions. |
| `429` | `rate_limited` | `sendTestNotification`: a test was sent to this browser less than 30 seconds ago (`details.scope: "address"`), or your tenant reached its ceiling of test pushes (`details.scope: "tenant"`). `details.retry_after` is in seconds. |
| `502` | `push_failed` | `sendTestNotification`: the push service did not accept the message. |
| `503` | `identity_verification_unavailable` | The API deployment cannot check hashes at all. Not retried. |

Codes the SDK sets itself: `network_error` (the request failed, or got no
response within 10 seconds; `status` is `0`), `http_error` (a response
without the API's error body), `invalid_response` (a success without the
expected fields), and `subscription_not_found` with `status` `0` (
`sendTestNotification` was called while the browser has no push subscription;
no request was made). The 10-second timeout applies where the browser has
`AbortSignal.timeout`; without it only a failed request is a
`network_error`. A network error and a `503` are retried twice, with a short
backoff, before the call fails; nothing else is retried, and neither is
`503 identity_verification_unavailable`, which trying again cannot fix.
`sendTestNotification` is never retried, so one call sends at most one test.
A failed registration is not cached, so the next call sends it again;
`getState().registrationError` reports it until a registration succeeds.

Codes the SDK sets itself since 1.2, all with `status` `0`, because no
request was made:

| `code` | Raised by | Meaning |
| --- | --- | --- |
| `configuration_error` | Every method, and every page function | The SDK could not start; `message` says why. See [Configuration errors](#configuration-errors). |
| `disabled` | `sendTestNotification()` | The call needs the API, and the SDK was constructed with [`enabled: false`](#a-build-that-sends-nothing-enabled-false). |
| `identity_unavailable` | `identityChanged()`, and `subscribe()` with the `identity` option | The [`identity` callback](#the-identity-option) gave no answer the SDK can use. `details.reason` says how, below. |
| `sdk_unavailable` | Page functions only | No SDK in the service worker answered: none is constructed there, it is older than 1.2.0, it does not know the call, or another listener answered first. `message` says which. |
| `sender_not_allowed` | Page functions only | The caller is not a page of this extension, for example a content script. See [Who may call](#who-may-call). |

`details.reason` of `identity_unavailable`:

| `reason` | The callback |
| --- | --- |
| `error` | threw or rejected. `message` carries the message of what it threw, so keep personal data out of the errors your callback throws. |
| `timeout` | did not settle within 10 seconds. |
| `invalid_answer` | returned something that is not an answer: neither `null` nor a user with an `id`, or a user whose `hash` is neither left out (or `undefined`) nor a non-empty string. `message` says what is wrong, and never repeats the answer. |
| `superseded` | was not at fault: `PushNotifications` was constructed again in the same worker while the answer was awaited, and no later call took its place. For `identityChanged()` the SDK's notifications are taken off the screen first, and pushes stay held back. |

The values are exported as the type `IdentityUnavailableReason`, from both
entries. `details` itself is typed `unknown`, as for every `PushToApiError`:

```ts
import { PushToApiError, type IdentityUnavailableReason } from '@push-to/chrome-extension';

try {
  await pushTo.identityChanged();
} catch (error) {
  if (error instanceof PushToApiError && error.code === 'identity_unavailable') {
    const { reason } = error.details as { reason: IdentityUnavailableReason };
    console.warn('who is signed in could not be confirmed:', reason);
  }
}
```

**A browser that shows nothing.** While `identify` keeps rejecting for a new
user (for example `403 invalid_user_hash`, or a `422`), the change of user is
never confirmed, so this browser displays no notifications at all (see
[Shared computers](#shared-computers)). The same holds while the `identity`
callback keeps failing after an `identityChanged()`. Handle the rejection,
and check
`(await pushTo.getState()).deliveryBlocked`: it is `'identity_change_pending'`
in that state, `'opted_out'` after `unsubscribe()`, and absent when
notifications are displayed normally. It is also
`'identity_change_pending'` while the identity you asked for has no
successful registration yet, which includes a browser waiting for the
`notifications` permission (`status: 'permission_required'`).
`registrationError` in the same state says what the last attempt failed
with.

`identify` rejects with a plain `TypeError` when `user.id` is missing, and
so do `identify` and `registerPushSubscription` when it is a number that is
not a safe integer. `identityChanged` rejects with a `TypeError` when the
SDK was constructed without the `identity` option.
`unsubscribe` does not reject for an API failure (see
[Lifecycle and deletion](#lifecycle-and-deletion)).

In a page, import `PushToApiError` from `@push-to/chrome-extension/page`
(see [Errors in a page](#errors-in-a-page)).

## Migrating

### From 1.1 to 1.2

An extension written for 1.1 that adopts none of the new options runs as
before, apart from the changes in behaviour listed at the end of this
section. Its TypeScript compiles unchanged except in the two cases under
"Three things can surprise". The first
`identify` / `reset` after the update sends one full registration, as after
any update that ships another SDK version.

What is new, each opt-in:

- [the `identity` option](#the-identity-option) and
  [`identityChanged()`](#identitychanged). With them you can delete your
  `identify` / `reset` calls at startup, your storage of the hash, your
  retry code and the ordering of the first registration against the
  permission grant;
- the [page API](#page-api): `getState`, `enableNotifications`, `subscribe`,
  `unsubscribe` and `identityChanged` from `@push-to/chrome-extension/page`.
  With them you can delete the `chrome.runtime.onMessage` relay between
  your pages and the worker, and its sender check;
- [`status`](#status) in `getState()`, to drive a control from instead of
  `registered`;
- [`enabled: false`](#a-build-that-sends-nothing-enabled-false) for builds
  that must not call the API.

Three things can surprise. The first two are compile errors in TypeScript
code written for 1.1; nothing changes at run time for them:

- **`RegistrationStatus` has a new value, `'disabled'`.** Only an SDK
  constructed with `enabled: false` returns it, but the type has it, so an
  exhaustive TypeScript `switch` over `result.status` no longer compiles
  until it has a case for it.
- **`PushState` has two new required members, `status` and `enabled`.**
  `getState()` always returns them, so code that reads the state is not
  affected. Code that writes an object of that type by hand is: a test
  double such as `const fake: PushState = { … }` no longer compiles until
  it has both.
- **The constructor no longer throws.** If you wrapped
  `new PushNotifications(...)` in `try` / `catch` to detect a bad
  configuration, the `catch` is no longer reached: you get an instance
  whose methods reject with `configuration_error`, and one `console.error`
  (see [Configuration errors](#configuration-errors)). The `try` / `catch`
  can go. This includes a shared module that constructed the class in a
  page inside `try` / `catch`: where it used to throw and be caught in
  silence, it now logs that `console.error` on every page load.

**These unions may gain values in a minor version:** `NotificationStatus`
(`PushState.status`), `RegistrationStatus` (`RegistrationResult.status`)
and `error.code` of an `UnavailableState`. `'disabled'` above is such an
addition. Write a `switch` over any of them with a `default` branch, and do
not rely on the list being complete.

Smaller changes in behaviour:

- A missing or empty `apiKey` is now a configuration error. In 1.1 such a
  build sent `Bearer undefined` and got a `401` on every call, and still
  displayed the pushes that reached it; in 1.2 it sends nothing and
  displays no push at all, pushes from the previous backend included.
- `getState()` has three more members (`status`, `enabled`, and
  `registrationError` after a failure). A test that compares the whole
  state has to expect them.
- A failed registration is recorded in `chrome.storage.local` under a new
  key, `pt_registrationError`, also without the `identity` option. See
  [storage](#what-the-sdk-owns-in-your-extension) for it and for the two
  new fields in existing keys.
- The SDK's `chrome.runtime.onMessage` listener now also answers one more
  message type of its own, `pushto:call`. If a listener of yours answers
  every message, see [Who may call](#who-may-call).
- **The grant message is taken from a page of the extension only.** In 1.1
  the SDK acted on `pushto:permission-granted` from any sender with the
  extension's id, a content script included; in 1.2 it ignores it from
  anything but a page of the extension. `requestNotificationPermission()`
  needs `chrome.permissions`, which a content script does not have, so a
  1.1 integration that used it as documented is not affected. Code of your
  own that sent this message from a content script no longer has an
  effect.
- `unsubscribe()` holds pushes back, and writes its opted-out flag, when it
  is called. In 1.1 both happened when its turn among the other calls
  came, so a push could still be displayed while a slow request made
  before it was running.
- A notification's link is checked again when it is read back from storage
  for a click: one that is no longer an `http:` or `https:` URL opens
  nothing.
- With the `identity` option only: a second `chrome.alarms.onAlarm`
  listener, the alarm `pt-retry` while a registration the SDK started is
  under way or failing, and the key `pt_registrationAttempt` while one is
  under way.
- A switch to another `apiKey`, `apiBaseUrl` or `vapidPublicKey` shows as
  `status: 'pending'` until the browser has registered with the new one.
- If you adopt the `identity` option on a browser that 1.1 registered: the
  first worker start asks your callback once and makes one registration
  call; `status` stays `on` meanwhile and pushes keep being displayed.

### From 1.0 to 1.1

1.1 is source compatible: code written for 1.0 compiles and runs. What
behaves differently:

- `registerPushSubscription` now resolves to a `RegistrationResult` instead
  of `void`. Prefer the new names `identify(user)` and `reset()`.
- `registerPushSubscription` no longer **rejects** without the
  `notifications` permission; it resolves with
  `status: 'permission_required'`. Code that relied on the rejection should
  check `status`.
- The first registration after the update is sent in full once (the cache
  entry written by 1.0 has no ids to answer with).
- The SDK now remembers the identity you last passed: the id in
  `chrome.storage.local` (`pt_identity`), the other fields (`hash` included)
  in `chrome.storage.session` only. 1.0 kept only a one-way hash of it.
- If you guarded the constructor for a missing `chrome.notifications`, or
  listened to `chrome.permissions.onAdded` to register, you can remove both.
- The SDK adds a `chrome.runtime.onMessage` listener that reacts only to its
  own message type, `pushto:permission-granted`.
- The SDK now ignores notifications your extension created itself (1.0
  cleared any notification of the extension on click), and clears the toolbar
  badge only if it set it (1.0 cleared it on every toolbar click). A badge
  that 1.0 set before the update is not cleared by 1.1 until the next
  notification with `data.badge`.
- When the signed-in user changes, and on `unsubscribe()`, the SDK's
  notifications still on screen are taken away. While a change of user has
  not been confirmed by the API, incoming notifications are not displayed;
  the same goes for an identity whose first registration has not succeeded
  yet. A browser that 1.0 had registered is not affected by that second
  rule: its notifications keep being displayed across the update.
- `unsubscribe()` and `subscribe()` are new. After `unsubscribe()`, only
  `subscribe()` registers again.
- `@types/chrome` and `@types/node` are no longer installed with the
  package. If your own code relied on getting them that way, add them to
  your `devDependencies`.

### From 0.0.x

Version 0.0.x talked to the previous Push To backend. Since 1.0 the SDK talks
to the Push To API (`/v1`), and that changes a few things:

- **API key.** Create a Push To API key with no permissions and use it as
  `apiKey`. Keys of the previous backend do not work.
- **Users must register again.** Subscriptions held by the previous backend are
  not carried over. Nothing to do if you already register on every
  service-worker start: the first run after the update registers the browser
  with the new API (subscribing again if the platform's VAPID key is not the
  one the old subscription was made for).
- **Registration is one call**, `POST /v1/subscriptions`. A key without
  permissions cannot call `POST /v1/users` or
  `POST /v1/users/{id}/endpoints`: those are for your server.
- **`User` fields are stored differently.** See
  [Registration](#registration): `name` becomes `first_name` / `last_name`,
  and `imageUrl` / `language` are stored on the subscription, not on the user.
- **`email` and `name` no longer update an existing user.** They are stored
  when the registration creates the user; after that, change them from your
  server.
- **`User.hash` is new.** It is needed once you turn on
  [identity verification](#identity-verification).
- **Registering without a `User` after a login is a logout**: the
  subscription moves back to the anonymous user (`reset()`).
- **Sending.** Notifications are sent with `POST /v1/notifications`
  (`{ user_id, title, body, data }`) and the display options move into `data`:
  `link` → `data.url`, `icon` → `data.icon`, `contextMessage` →
  `data.context_message`, `autoDismissOptions: { behavior: "timed", dismissTimeMS }`
  → `data.auto_dismiss: { behavior: "timed", dismiss_time_ms }`; `badge` and
  `tag` keep their names, inside `data`.
- **Click targets must be `http:` or `https:`.** A link to one of your
  extension's own pages (`chrome-extension://…`), which the previous `link`
  allowed, no longer opens. This applies to legacy notifications too.
- **`dismissed` is narrower than `closed` was.** It is sent only for a close
  made by the user; the previous version reported every close.
- **Legacy notifications are shown but not tracked.** While the previous
  backend still pushes to old subscriptions, the SDK keeps displaying its
  messages (title, body, icon, link, badge, tag, auto-dismiss), and sends no
  event for them. One gap: from your first `identify` / `reset` after the
  update until that first registration with the new API has succeeded
  (normally a moment; longer while it fails or waits for the permission),
  nothing is displayed, legacy messages included (see
  [Shared computers](#shared-computers)).
- **Tracking.** `POST /notifications/track` is replaced by `POST /v1/feedback`
  with the events [listed above](#events-sent). There is no `auto-dismissed`
  event any more.
- **`host_permissions`** for the API host are not needed.

## Browser support

Chrome, Manifest V3. Push in an extension service worker needs Chrome 88 or
later.

## Development

```sh
git clone https://github.com/push-to/browser-extension-sdk.git
cd browser-extension-sdk
bun install
```

Build the package. The build needs `PUSHTO_CORE_URL`, the default host of
the Push To API **without** `/v1` (see `packages/chrome-extension/.env.example`):

```sh
PUSHTO_CORE_URL=https://your-push-api-host bun run build
```

Run the tests (mocked `chrome.*` and a fake API; no network) from
`packages/chrome-extension`:

```sh
PUSHTO_CORE_URL=https://your-push-api-host bun test
```

`tools/q5-smoke-extension/` is a throwaway extension for checking the SDK in
a real Chrome; its `STEPS.md` lists the manual steps.

This file is the package's README on npm: it is copied into
`packages/chrome-extension` when the package is packed (`prepack`).

### Releases

Releases are automated with
[semantic-release](https://github.com/semantic-release/semantic-release).
When a commit reaches `main`, the workflow works out the next version from
the commit messages, writes it to the package, builds the bundle with that
version (`tools/prepare-release.mjs`; the bundle reports it to the API as
`sdk_version`), updates the changelog, tags, publishes to npm and creates a
GitHub release.

Commit messages follow
[Conventional Commits](https://www.conventionalcommits.org/):

| Type | Release |
| --- | --- |
| `feat:` | minor (1.0.0 → 1.1.0) |
| `fix:`, `perf:`, `docs:`, `refactor:`, `revert:` | patch (1.0.0 → 1.0.1) |
| `chore:`, `test:`, `build:`, `ci:` | none |
| any type with `!` or a `BREAKING CHANGE:` footer | major (1.0.0 → 2.0.0) |

## License

MIT
