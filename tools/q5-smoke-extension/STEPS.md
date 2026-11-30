# Real-Chrome smoke: manual steps

A real-Chrome check of what the mocked tests
(`packages/chrome-extension/src/lib/__tests__/`) cannot prove: what Chrome
itself does with service workers, messages, permissions and alarms, and the
round trip through push-api (`core/apps/push-api`).

## Which steps to run

| For                                                                                                 | Steps                                   | Needs                                 |
| --------------------------------------------------------------------------------------------------- | --------------------------------------- | ------------------------------------- |
| **1.2.0**: the `identity` option, the page API, `enabled: false`, the constructor that never throws | **0, then 14 to 21** (about 15 minutes) | the browser key and the push-api host |
| Older open points that still have no recorded result                                                | 10 to 13                                | both keys                             |
| Regression of the 1.0 / 1.1 behaviour (push-api round trip, MV3 wake events)                        | 1 to 9                                  | both keys                             |

Steps 14 to 21 need no sending key, no identity secret and no `curl`: the
harness shows every result as text on its own pages. Step 19 is the only one
that needs a person to answer a Chrome prompt; it is also the one whose
outcome is least known.

## Keys

Keep these in your shell, never in a file in this repo:

```sh
export PUSH_API_URL=...            # push-api host, no /v1 and no trailing slash
export PUSHTO_BROWSER_KEY=...      # a key with NO permissions: goes in the extension
export PUSHTO_SENDING_KEY=...      # steps 1 to 13 only. A key with the `sending` permission: curl only
```

The sending key must never reach the extension: everything in an extension is
readable by whoever installs it. `make.mjs` (step 0) refuses to run when both
variables hold the same key.

## 0. Build the SDK and the harness

```sh
bun run build                                 # from the repo root
node tools/q5-smoke-extension/make.mjs
```

`bun run build` needs `PUSHTO_CORE_URL` (in `packages/chrome-extension/.env`,
see `.env.example` there); which host it names does not matter here, because
`make.mjs` passes `PUSH_API_URL` to the SDK as `apiBaseUrl`.

`make.mjs` copies the built SDK (`packages/chrome-extension/dist/index.js` and
`dist/page.js`) and the harness files into one loadable extension per
**variant**, under `tools/q5-smoke-extension/build/`:

| Folder under `build/` | Worker                                                                       | `notifications` | Steps            |
| --------------------- | ---------------------------------------------------------------------------- | --------------- | ---------------- |
| `identity-required`   | the `identity` option (a callback that returns `null`), no registration call | required        | 14, 17, 20, 21   |
| `identity-optional`   | the same                                                                     | optional        | 19               |
| `disabled-optional`   | the same, with `enabled: false`                                              | optional        | 16               |
| `bad-url-required`    | the same, with an `apiBaseUrl` the SDK refuses                               | required        | 15               |
| `old-worker-required` | SDK 1.1.0 from npm in the worker, this branch in the pages                   | required        | 18               |
| `no-sdk-required`     | no SDK in the worker, this branch in the pages                               | required        | 18               |
| `classic-required`    | the application calls `registerPushSubscription` itself                      | required        | 1 to 9, 11 to 13 |
| `classic-optional`    | the same                                                                     | optional        | 10               |

A variant is `<worker>-<required|optional>`. That is the switch between the
required and the optional permission: any other combination is built by
naming it, for example `node tools/q5-smoke-extension/make.mjs disabled-required`.

**The browser key is never committed.** `make.mjs` reads it from
`PUSHTO_BROWSER_KEY` and writes it only into `build/<variant>/config.js` of the
variants that register (`identity-*` and `classic-*`). `build/` is ignored by
git (`tools/q5-smoke-extension/.gitignore`). No tracked file ever holds a key,
and no step asks you to edit one: wherever a step says to edit
`background.js` or `manifest.json`, edit the copy in the folder you loaded,
then click the reload icon on its card. Running `make.mjs` again overwrites
those copies.

Read what `make.mjs` prints: it says whether the key and the host were set,
and warns when `dist/` is older than the source. This folder
(`tools/q5-smoke-extension/`) itself is not loadable; load the folders under
`build/`.

Two things to know about a build of this branch:

- `getState().sdkVersion` reads `1.1.0` until the release bumps the package
  version. The harness pages name the SDK each side runs ("SDK in the
  worker"); only a 1.2.0 state has `status` and `enabled`.
- Every variant with pages injects a content script into
  `https://example.com/*` (step 17), so that page shows one box per variant
  you have loaded.

### The harness page (steps 14 to 21)

The popup (toolbar icon), the options page (the card on `chrome://extensions`
→ **Details** → **Extension options**) and the side panel are the same page.
Top to bottom it shows:

- a header: the variant, the Chrome version, whether `notifications` is
  required or optional and whether it is held right now, the alarms that are
  set, and **requests the worker made since install** (the worker counts every
  `fetch` it makes);
- **getState() from this page**: one summary line, then the full answer of
  the page API's `getState()`;
- one button per page-API function, each called first in its click handler;
- the **log**: one line per event, written by the worker (`[worker]`), each
  page (`[popup]`, `[options page]`, `[side panel]`) and the content script.
  It is kept in `chrome.storage.local`, so it shows what happened before any
  DevTools was open, in a popup that has since closed, and in a worker that
  has since stopped.

**copy the record** puts the header, the state and the log on the clipboard:
paste it into your notes for each step. It contains the Chrome version and no
key.

## 1. Load the extension and register

1. `chrome://extensions` → enable **Developer mode** → **Load unpacked** →
   select `tools/q5-smoke-extension/build/classic-required/`.
2. Click **service worker** on the extension's card to open its DevTools.
3. Expect `[PT-Q5] registerPushSubscription OK` in the console, followed by
   the result (`{ status: "registered", userId, endpointId, externalId:
   "anon:<uuid>" }`), and, in the Network tab, in this order:
   - `GET  $PUSH_API_URL/v1/vapid-key` → `200`
   - `POST $PUSH_API_URL/v1/subscriptions` → `201` (`200` if this user already
     had the subscription). Body: `external_id: "anon:<uuid>"`, the harness's
     `email`, `subscription: { endpoint, expirationTime, keys }` and
     `metadata.channel: "extension"`; no `user_hash`.

   There must be **no** request to `/v1/users` or `/v1/users/<id>/endpoints`:
   a browser key gets `403 insufficient_permissions` there.

   This proves `pushManager.subscribe()` works in an MV3 background worker with
   only the `notifications` / `alarms` / `storage` permissions, and that
   push-api's CORS lets the worker call it with no `host_permissions`.
4. Read the push-api user id, which the sends below need: it is `userId` in
   the logged result (and `user_id` in the response of
   `POST /v1/subscriptions`), or `(await pushTo.getState()).userId` in the
   service worker console.

   ```sh
   export PUSHTO_USER_ID=<that number>
   ```
5. **Re-registration is skipped.** Reload the extension (or stop the worker,
   step 2, and wake it). `registerPushSubscription OK` is logged again, now
   with `status: "unchanged"` and the same ids, and the
   Network tab shows **no request at all**: the registration and the VAPID key
   are both remembered for 24 hours.
6. **It expires.** In the service worker console, age the stored registration,
   then reload the extension: both requests of step 1.3 are sent again.

   ```js
   const { pt_registration } = await chrome.storage.local.get('pt_registration');
   await chrome.storage.local.set({
     pt_registration: { ...pt_registration, registeredAt: Date.now() - 25 * 3600e3 },
   });
   ```

7. **Identity (optional).** In `build/classic-required/background.js`, pass
   `{ id: 'q5-user', email: ... }` to `registerPushSubscription` and reload:
   one `POST /v1/subscriptions` with `external_id: "q5-user"` and a different
   `user_id` in the response (use that one for the sends below). Add
   the real `hash` for that id (computed with the tenant's identity secret,
   on your machine, never in the extension) and reload again: the same
   request with `user_hash`, still `2xx`. Change one digit of the hash and
   reload: `403 invalid_user_hash`, exactly one request (no retry), logged by
   the harness as a failed registration and sent again on the next reload
   (nothing is cached). If the tenant has no identity secret yet, any hash
   answers that `403`.
   Remove the `User` argument and reload: the subscription moves back to the
   `anon:<uuid>` user.

## 2. Killing the service worker

Every step that needs a genuinely fresh worker (no listeners left over from the
one that showed the notification) uses this:

1. Open `chrome://serviceworker-internals`.
2. Find this extension's worker (`chrome-extension://<extension-id>/`; the id
   is on its `chrome://extensions` card).
3. Click **Stop**.
4. Cross-check on `chrome://extensions`: the card's "service worker" flips to
   *Inactive*; the next event (click, alarm, push) starts it again.

## 3. Send a notification

```sh
curl -i "$PUSH_API_URL/v1/notifications" \
  -H "Authorization: Bearer $PUSHTO_SENDING_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "user_id": '"$PUSHTO_USER_ID"',
    "title": "Q5 smoke",
    "body": "click me",
    "data": {
      "url": "https://example.com/deep-link",
      "badge": { "text": "1", "color": "#ff0000" }
    }
  }'
```

Expect a `2xx` whose body lists the notification(s) created (one per active
endpoint of the user). The id of each is the `notification_id` of its feedback
events and the id of the Chrome notification.

Variants used below — replace `data` with:

```jsonc
// auto-dismiss, under Chrome's 30 s alarm floor
{ "url": "https://example.com/deep-link", "auto_dismiss": { "behavior": "timed", "dismiss_time_ms": 10000 } }
// auto-dismiss, alarm only
{ "url": "https://example.com/deep-link", "auto_dismiss": { "behavior": "timed", "dismiss_time_ms": 65000 } }
// tag replacement: send twice
{ "tag": "q5", "context_message": "replaces the previous one" }
// unsafe click target: must open nothing
{ "url": "javascript:alert(1)" }
// icon from the payload (only if the loaded background.js sets no defaultNotificationIcon)
{ "icon": "https://www.google.com/favicon.ico" }
```

To read back what was recorded (sending key only):

```sh
curl -s "$PUSH_API_URL/v1/users/$PUSHTO_USER_ID/feedback" \
  -H "Authorization: Bearer $PUSHTO_SENDING_KEY"
```

## 4. Happy path — click while the worker is warm

1. Send per step 3.
2. The notification appears and the toolbar badge shows `1`. Network tab:
   `POST /v1/feedback` → `202 {"accepted":true}` with
   `event_type: "delivered"` and a numeric `notification_id` (no `occurred_at`:
   push-api stamps the time).
3. Click the notification. Expect: the link opens in a new tab, the badge
   clears, and two more `POST /v1/feedback`: `clicked`, then `opened`. **No**
   `dismissed`.

## 5. Click AFTER the worker is killed

1. Send per step 3. Let it render, then kill the worker (step 2).
2. Click the still-visible notification.
3. Expected: the link opens, the badge clears, and `clicked` + `opened` appear
   in the Network tab of the freshly started worker. The notification's state
   came from `chrome.storage.local`, and the click reached a listener
   registered at top-level startup.
4. If this fails on real Chrome while the mocked tests are green, that is a
   finding in its own right (mock/reality divergence in MV3 wake-event
   dispatch): capture the exact repro and escalate.

## 6. Close by the user

1. Send per step 3 and close the notification with its ✕ (do not click it).
2. Expected: one `POST /v1/feedback` with `event_type: "dismissed"`.
3. Repeat with the worker killed before closing. Record whether Chrome wakes
   the worker for `onClosed` and whether `dismissed` is sent — this path has
   not been verified on a real device.
4. **`byUser`.** The SDK sends `dismissed` only when `onClosed` reports
   `byUser === true`. For each way of getting rid of a notification on this OS
   (✕ on the banner, clearing it from the notification centre, "clear all",
   letting the banner time out, Do Not Disturb), record whether `dismissed` is
   sent. To see the raw value, add in the service worker console:

   ```js
   chrome.notifications.onClosed.addListener((id, byUser) => console.log('[PT-Q5] onClosed', id, byUser));
   ```

   Run this on macOS and Windows: it decides whether `byUser` can be relied
   on.

## 7. Auto-dismiss durability

**`< 30 s` (hybrid `setTimeout` + alarm):**
1. Send the `10000` ms variant and leave the worker alone: the notification
   goes away at ~10 s.
2. Send it again and kill the worker at once. The `setTimeout` dies with the
   worker; the notification should go away at ~30 s through the clamped alarm.
   Note the actual time.

**`>= 60 s` (alarm only):**
1. Send the `65000` ms variant and kill the worker at once.
2. At ~65 s the notification goes away although the worker was dead.

In all three cases **no** feedback is sent for the dismissal: the only event
for the notification is `delivered`.

## 8. Tag replacement, unsafe URL, icon

- **Tag.** Send the `tag` variant twice. The first notification disappears
  when the second arrives; each has a `delivered` and neither a `dismissed`.
- **Unsafe URL.** Send the `javascript:` variant and click it: no tab opens,
  `clicked` is sent, `opened` is not.
- **Icon.** Remove the `defaultNotificationIcon` line from
  `build/classic-required/background.js` (the default icon wins over
  `data.icon`) and reload the extension. Then send the
  `icon` variant and record whether the notification shows that icon or falls
  back to the built-in one: the harness has no `host_permissions` for the
  icon's host, so Chrome loading it is not guaranteed. Either way the
  notification must appear. Send one with no icon: the harness manifest
  declares no `icons`, so the built-in transparent icon is used and the
  notification must still appear.

## 9. Tenant isolation sanity

With the sending key of **another** tenant, `GET
/v1/users/$PUSHTO_USER_ID/feedback` must answer `404`, and a `POST
/v1/feedback` for one of the notification ids above must answer `404`.

## 10. Optional `notifications` permission

This is the flow for an extension that already has users. None of what Chrome
does here is documented in full, so **record what you see at every step**,
with the Chrome version; each "record" below is an open question.

1. Load `tools/q5-smoke-extension/build/classic-optional/`: the same worker,
   with `"notifications"` under `"optional_permissions"`. If it was loaded
   before, remove it and load it again, so it starts without the grant.
2. Service worker console. Expected: no error from the top-level
   `new PushNotifications(...)`, and
   `registerPushSubscription OK { status: "permission_required", externalId: "anon:…" }`.
   Network tab: **no request**.
   - Record: `typeof chrome.notifications` (expected `"undefined"`).
   - `await pushTo.getState()` → `permission: "missing"`, `subscribed: false`,
     `registered: false`, `externalId: "anon:…"`.
   - `await chrome.storage.local.get('pt_identity')` →
     `{ pt_identity: { details: true } }` only; the harness's email is in
     `await chrome.storage.session.get('pt_identity')`.
3. Open `chrome-extension://<extension-id>/permission.html` in a tab and
   click **Enable notifications**. Accept Chrome's prompt. The page shows
   `granted: true`.
4. **Without reloading the extension**, back in the service worker console
   (the worker must be the same one: check it was not restarted in
   `chrome://serviceworker-internals`):
   - Network tab: `GET /v1/vapid-key` and `POST /v1/subscriptions` → `2xx`,
     sent by the SDK on the grant. It has two triggers: its
     `permissions.onAdded` listener, and the message
     `{ type: 'pushto:permission-granted' }` that `permission.js` sends
     through `requestNotificationPermission()`. **Record which arrived**:
     before step 3 add, in the service worker console,
     `chrome.runtime.onMessage.addListener((m) => console.log('[PT-Q5] message', m))`
     next to the `onAdded` logger below. Then repeat the step once with the
     message suppressed (grant with
     `chrome.permissions.request({ permissions: ['notifications'] })` typed
     into the page's console after a click on the page) to see whether
     `onAdded` alone is enough.
   - `await pushTo.getState()` → `permission: "granted"`, `subscribed: true`,
     `registered: true`, with `userId` and `endpointId`.
   - Record: whether `chrome.notifications` is now defined in this running
     worker; whether `permissions.onAdded` fired at all (add
     `chrome.permissions.onAdded.addListener((p) => console.log('[PT-Q5] onAdded', p))`
     before step 3 to see it); and, if the registration failed, the exact
     error name and message logged as
     `[PushTo] could not register after the notifications permission was granted`.
   - If nothing was registered: reload the extension. The top-level
     `registerPushSubscription` must register now. Record that this was
     needed.
5. Repeat steps 1 to 3 with the worker **stopped** (step 2 of "Killing the
   service worker") before clicking the button. Record whether the grant
   wakes the worker and the registration happens, or only the next start
   registers.
6. Send a notification (step 3 of this document) and click it: it must be
   displayed, open its link and report `delivered`, `clicked`, `opened`. Do it
   once in the worker that received the grant and once after stopping the
   worker.
7. **Removal.** In the service worker console:
   `await chrome.permissions.remove({ permissions: ['notifications'] })`.
   Expected: `pt_registration` is gone from `chrome.storage.local`, no request
   is made, `getState()` shows `permission: "missing"`. Grant again from
   `permission.html`: a full registration is sent.
8. **Update flow (the reason for all this).** Not covered by an unpacked
   extension: with a packed build installed from a store or a local update
   URL, publish an update that adds `notifications` to `optional_permissions`
   only, and confirm the extension stays enabled. Then one that adds it to
   `permissions`, and confirm Chrome disables the extension until the user
   accepts.

## 11. `sendTestNotification`

With the extension registered (step 1, or step 10.4):

1. `await pushTo.sendTestNotification()` → `{ notificationId: <number> }`,
   Network tab: `POST /v1/subscriptions/test` → `200`.
2. A notification "Test notification" / "Push notifications are working in
   this browser." appears, followed by `POST /v1/feedback` (`delivered`) →
   `202`. Click it: `clicked` → `202`, no tab opens (it has no `url`).
3. Call it again at once: it rejects with `PushToApiError`, `status: 429`,
   `code: "rate_limited"`, `details.retry_after` between 1 and 30.
4. `GET /v1/users/$PUSHTO_USER_ID/feedback` (step 3) lists no event for the
   test notification.
5. After `await pushTo.unsubscribe()` (step 13), call it again: it rejects
   with `code: "subscription_not_found"`, `status: 0`, and no request.

## 12. `identify` and `reset` (detaching a user)

1. `const a = await pushTo.identify({ id: 'q5-user' })` → `status:
   "registered"`, `externalId: "q5-user"`. Note `a.userId`.
2. Send a notification to `a.userId` (step 3): it is displayed.
3. `const b = await pushTo.reset()` → `status: "registered"`,
   `externalId: "anon:<uuid>"`, a different `userId`. Network tab: one
   `POST /v1/subscriptions` with the **same** `subscription` as in 1.
   `await chrome.storage.local.get('pt_identity')` → `{ pt_identity: {} }`,
   and `await chrome.storage.session.get('pt_identity')` → `{}`.
4. Send to `a.userId` again: the answer is `422 no_endpoints` (or lists no
   `sent` entry) and **nothing is displayed**. Send to `b.userId`: displayed.
5. `await pushTo.identify({})` rejects with a `TypeError` and makes no
   request.
6. **Screen is cleared on sign-out.** `await pushTo.identify({ id:
   'q5-user' })`, send two notifications to that user (one with the `badge`
   of step 3) and leave them on screen. Create one of your own:
   `chrome.notifications.create('mine', { type: 'basic', iconUrl:
   'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
   title: 'mine', message: 'not the SDK\'s' })`. Then `await pushTo.reset()`:
   the two Push To notifications disappear and the badge clears, with **no**
   `dismissed` in the Network tab; `mine` stays. Click `mine`: it stays on
   screen and nothing is sent. Set a badge by hand
   (`chrome.action.setBadgeText({ text: 'X' })`) and click the toolbar icon:
   it stays.

7. **Sign-out while offline.** `await pushTo.identify({ id: 'q5-user' })`,
   switch the Network tab to *Offline*, `await pushTo.reset()` (it rejects
   with `network_error`), go back online **without** calling `reset()`
   again, and send to the `q5-user` id: the API reports `sent`, **nothing is
   displayed**, no feedback is posted, and the console shows
   `[PushTo] a push message arrived while the first registration or a change of user is not yet confirmed by the API: nothing is shown`.
   Then `await pushTo.reset()` → `registered`; a send to the anonymous
   `userId` is displayed.

## 13. `unsubscribe`

1. `await pushTo.unsubscribe()`. Network tab: `DELETE /v1/subscriptions` →
   `204`, with `{ subscription: { endpoint, expirationTime, keys } }`.
2. `await pushTo.getState()` → `subscribed: false`, `registered: false`,
   `optedOut: true`. `await chrome.storage.local.get(null)` shows no
   `pt_registration` or `pt_vapidKey`.
3. Send to the user (step 3): `422 no_endpoints`, nothing displayed.
4. **It stays off.** Reload the extension, with the top-level
   `registerPushSubscription` call in place: it logs
   `{ status: "unsubscribed", externalId: … }` and makes **no request**.
   With the optional-permission manifest of step 10, remove and grant the
   permission again: no request either.
5. **Offline.** Register again (`await pushTo.subscribe()`), switch the Network
   tab to *Offline*, `await pushTo.unsubscribe()`: it resolves, logs
   `[PushTo] could not remove the subscription from the API…`, and
   `getState()` shows `subscribed: false`. Back online, send to the user: the
   API reports the endpoint as failed (`subscription gone`) and a second send
   is `422 no_endpoints`. Record whether the first send displayed anything
   (it must not).
6. `await pushTo.subscribe()` registers again (`status: "registered"`, the
   identity last given) and `optedOut` is `false`. `reset()` / `identify()`
   alone do not.

## Steps 14 to 21: what 1.2.0 assumes about Chrome

Each step names the folder under `tools/q5-smoke-extension/build/` to load
(`chrome://extensions` → **Developer mode** → **Load unpacked**), what to do,
where to look, the result that **confirms** what the SDK assumes and the
result that **contradicts** it. Fill in the **Record** line, and paste what
**copy the record** gives you on the harness page.

A **Seen** line is what one run showed on 26 November 2026 in Chrome for
Testing 151.0.7922.47 (macOS, arm64), driven without a person, with a local
stand-in for push-api. It tells you what the result looks like. It does not
replace your run in the Chrome your users have, against the real API.

"The log" is the log on the harness page; "the summary" is the line under
**getState() from this page** (see "The harness page" in step 0).

## 14. A fresh install registers by itself

Folder: `identity-required`. The worker constructs the SDK with the `identity`
option and calls nothing else.

1. Load the folder. If it was loaded before, remove it first: this step is
   about a first install.
2. For **45 seconds**, touch nothing of this extension: not its popup, not
   its options page, not its worker's DevTools. Each of them starts the worker
   or keeps it running. (Load the folders of steps 15 to 19 meanwhile.)
3. Open its options page (**Details** → **Extension options**) and read the
   log down to the first `[options page] page opened`.

- **Confirms:** these lines, in this order, all above `page opened`, and the
  summary `status: on | permission: granted | subscribed: true | registered: true | enabled: true`:

  ```
  [worker] worker script started
  [worker] the constructor returned
  [worker] the line after the constructor ran
  [worker] runtime.onInstalled: install
  [worker] identity callback asked (call 1): answering null
  [worker] request: GET <host>/v1/vapid-key -> 200
  [worker] request: POST <host>/v1/subscriptions -> 201
  ```

- **Contradicts:** no `identity callback asked` line; a request that is not
  `200` / `201`; a summary that is still not `status: on` ten seconds after
  the page opened (click `getState()` to read it again).
- **A third outcome, to record as such:** the `POST` line is missing above
  `page opened`, and below it come a second `worker script started`, a second
  `identity callback asked`, and then the `POST`. Chrome then stopped the
  worker (about 30 seconds after the install) while the browser was still
  creating the push subscription, and the registration was only made because
  your page started the worker again. Nothing failed, so the header shows
  `alarms set: none`: no retry was scheduled.
- **Seen:** confirmed in 7 of 9 first installs (the `POST` came 2.5 to 25
  seconds after the `GET`). The third outcome in the other 2: the worker was
  gone 30 seconds after the install and the registration was made only at the
  next worker start. The profile was new each time, which is when the browser
  is slowest to create a push subscription.
- **Record:** Chrome version `____` · seconds between the `GET` line and the
  `POST` line `____` · `POST` above `page opened`: yes / no · notes `____`

## 15. An `apiBaseUrl` the SDK refuses: the error is listed, the worker goes on

Folder: `bad-url-required`. The worker passes `apiBaseUrl: 'http://push-api.invalid'`
(plain http on a host that is not loopback), then logs a line.

1. Load the folder.
2. On `chrome://extensions`, look at its card for an **Errors** button and
   click it.
3. Open its options page.

- **Confirms:** the Errors page lists
  `[PushTo] PushNotifications could not start: PushNotifications: no valid API base URL. … Every method rejects with this error, and no request is made.`;
  the log has `the constructor returned` and
  `the line after the constructor ran`; the summary is
  `status: unavailable | error.code: configuration_error`; the header says
  `requests the worker made since install: 0`.
- **Contradicts:** the log has `THE CONSTRUCTOR THREW`; the card reports that
  the service worker could not be registered; there is no **Errors** button
  (first make sure Developer mode is on and click the card's reload icon:
  Chrome lists these errors for the extensions page only).
- **Seen:** confirmed. The entry is of severity "error" and names
  `vendor/index.js` as its source.
- **Record:** Chrome version `____` · error listed: yes / no · the line after
  the constructor ran: yes / no · notes `____`

## 16. `enabled: false`: no request to the API, whatever is done

Folder: `disabled-optional`. No key is written into this variant.

1. Load the folder. Click **service worker** on its card; in the DevTools
   that open, tick **Preserve log** in the **Network** tab. The **Console**
   shows `[PushTo] enabled: false: no request is made to the Push To API; nothing is registered.`
   (an "Info" line: check that level is displayed).
2. Open its options page. Summary:
   `status: permission_required | permission: missing | … | enabled: false`.
3. Click `enableNotifications()` and accept Chrome's prompt. The log shows
   `[worker] permissions.onAdded: ["notifications"]` and
   `enableNotifications() resolved` with `"status":"pending"`,
   `"permission":"granted"`, `"enabled":false`. In this build the status stays
   `pending`: nothing is ever registered.
4. Click `unsubscribe()` (summary: `status: off`), then `subscribe()`: it
   resolves with `{"status":"disabled","externalId":"anon:…"}`. Click
   `identityChanged()`: `[worker] identity callback asked`, and the same
   `"status":"disabled"`.
5. In the worker's Console: `await pushTo.sendTestNotification()`. It rejects
   with a `PushToApiError`, `code: "disabled"`, `status: 0`.
6. Look at the worker's Network tab now (the next action closes it). Then
   click the reload icon on the card, which starts the worker with the
   permission held (the moment an enabled build registers), and open the
   options page again.

- **Confirms:** the Network tab has no row for the API host; the log has no
  `[worker] request:` line; after the reload the header still says
  `requests the worker made since install: 0`.
- **Contradicts:** any row, any `request:` line, a count above 0.
- **Seen:** confirmed without the grant, which needs a person: 0 requests
  from the install through `subscribe()`, `unsubscribe()`, `subscribe()`,
  `identityChanged()`, `sendTestNotification()` (rejected with `disabled`)
  and a worker restart, in `disabled-optional` and in `disabled-required`
  (the permission held from the install).
- **Record:** Chrome version `____` · requests at the end `____` · rows in the
  Network tab `____` · notes `____`

## 17. Page calls from the options page, the popup and the side panel; a content script is refused

Folder: `identity-required`, registered by step 14 (summary `status: on`).

1. Options page: click `subscribe()`, then `identityChanged()`.
2. Popup (the toolbar icon; pin it from the puzzle-piece menu): the same two
   clicks.
3. Click **open the side panel** in either page (or use Chrome's side panel
   button and choose this extension). In the side panel: the same two clicks.
4. Click **open example.com (content script)**.

- **Confirms:** for each of `[options page]`, `[popup]` and `[side panel]`
  the log has `subscribe() resolved: {"status":"unchanged",…}` and
  `identityChanged() resolved: {"status":"unchanged",…}`, with one
  `[worker] identity callback asked` line per `identityChanged()` and no new
  `request:` line; each page's summary is `status: on`. On example.com this
  variant's box is **green** and ends
  `ALL FOUR REFUSED with sender_not_allowed`.
- **Contradicts:** a `REJECTED` line from one of the three pages; a summary
  `status: unavailable`; a **red** box (`A CALL WAS ANSWERED`).
- example.com shows one box per variant you have loaded. `identity-*`,
  `disabled-*` and `bad-url-*` are green too (the sender is checked before
  anything else). `old-worker` and `no-sdk` are **grey** (`NO SDK ANSWERED`):
  expected, they have no 1.2.0 SDK to refuse the call.
- **Seen:** confirmed for the options page, the side panel and the content
  script. The popup was not opened: Chrome refuses to open one for a window
  that does not have the focus.
- **Record:** Chrome version `____` · options page / popup / side panel: ok /
  not ok · content script box: green / red / grey · notes `____`

## 18. A 1.1.0 worker, or no SDK, with 1.2.0 pages

Folders: `old-worker-required` (the worker runs 1.1.0 from npm, which listens
for messages and never answers this one) and `no-sdk-required` (the worker
has no message listener at all).

1. Load `old-worker-required` and open its options page.
2. Click **raw sendMessage probe**. It sends the page API's message by hand,
   once with a callback and once as a promise, and logs what Chrome said.
3. Click `subscribe()`.
4. Do 1 to 3 with `no-sdk-required`.

- **Confirms:** in both, the summary is
  `status: unavailable | error.code: sdk_unavailable` (so `getState()` did not
  reject), and `subscribe() REJECTED: name=PushToApiError | instanceof PushToApiError=true | code=sdk_unavailable | status=0 | …`.
- **Contradicts:** the summary stays `not read yet` (the call never settled);
  `getState() REJECTED`; another code.
- **Seen:** confirmed. The probe lines were:
  - `old-worker`: `callback form: lastError.message = "The message port closed before a response was received." || promise form: resolved with undefined`
  - `no-sdk`: `callback form: lastError.message = "Could not establish connection. Receiving end does not exist." || promise form: rejected with message = "Could not establish connection. Receiving end does not exist."`

  Another text in another Chrome is a result to write down, not a failure:
  the SDK only needs `lastError` to be set in the callback form.
- **Record:** Chrome version `____` · probe line, `old-worker`: `____` · probe
  line, `no-sdk`: `____` · summary in both: `____`

## 19. `enableNotifications()` with an optional permission: the popup and the prompt

Folder: `identity-optional`. This is the step only a person can run: nothing
of it has been seen yet. Do **not** open DevTools on the popup: an inspected
popup stays open, which would hide the result.

A permission that was granted once changes what Chrome asks later, so the
order matters, and "load it again" below means: remove the extension, then
**Load unpacked**.

1. Load the folder and pin its toolbar icon. Its options page says
   `status: permission_required | permission: missing`; requests: 0.
2. **The popup, first prompt.** Click the toolbar icon, then
   `enableNotifications()` in the popup. Watch: does Chrome show a prompt? Is
   the popup still on screen while the prompt is? Click **Allow**. Is the
   popup still on screen now?
3. Open the options page and read the log from
   `[popup] enableNotifications() called` down.
   - The popup survived:
     `[popup] enableNotifications() resolved: {"status":"on",…}`.
   - The popup closed: `[popup] popup lost focus (blur)` or
     `[popup] page closed (pagehide)`, and no `resolved` line. The worker's
     lines then say whether the user was registered all the same:
     `[worker] permissions.onAdded: ["notifications"]`,
     `identity callback asked`, `GET … -> 200`, `POST … -> 201`.
   - **Confirms:** in both cases the summary is `status: on` and the log has
     exactly one `POST` line.
   - **Contradicts:** the popup closed and, ten seconds later, the summary is
     still `permission_required` or `pending` (click `getState()`): the user
     accepted and nothing was registered.
   - **Record:** Chrome version `____` · prompt shown: yes / no · popup on
     screen during the prompt: yes / no · after **Allow**: yes / no ·
     `resolved` line: yes / no · summary `____` · number of
     `identity callback asked` lines `____`
4. **The options page, first prompt: declined, then allowed.** Load it again.
   In the options page click `enableNotifications()` and dismiss the prompt
   (**Deny** or Esc): `enableNotifications() resolved` with
   `"status":"permission_required"` and no `request:` line. Click it again
   and **Allow**: `resolved` with `"status":"on"`.
   - **Confirms:** exactly one `POST` line. One or two
     `identity callback asked` lines (two is a known cost: the grant and the
     `subscribe()` that follows each ask).
   - **Contradicts:** `REJECTED`; two `POST` lines; none.
   - **Record:** `identity callback asked` lines `____` · `POST` lines `____`
5. **Already granted.** Click `enableNotifications()` once more.
   - **Confirms:** no prompt; `resolved` with `"status":"on"`; no new
     `request:` line.
   - **Contradicts:** a prompt appears, or `REJECTED`.
   - **Record:** prompt: yes / no · result `____`
6. **Removed, then asked again.** Click `permissions.remove(notifications)`:
   the summary goes to `status: permission_required` and the log shows
   `[worker] permissions.onRemoved: ["notifications"]`. Click
   `enableNotifications()`.
   - Expected: `resolved` with `"status":"on"` and one new `POST`. Chrome's
     reference says a removed permission is usually given back without a
     prompt; write down what happened.
   - **Record:** prompt: yes / no · result `____`
7. **Only if the popup closed in 19.2: the user who had turned notifications
   off.** Load it again. Options page: click `unsubscribe()` (summary
   `status: off`). Popup: `enableNotifications()`, **Allow**. Options page,
   `getState()`.
   - **Confirms:** the summary is still `status: off` (a grant alone does not
     end an opt-out), and a second `enableNotifications()` in the popup shows
     no prompt, leaves the popup open and resolves with `"status":"on"`.
   - **Contradicts:** the second click asks again, or does not end at `on`.
   - **Record:** after the first click `____` · after the second `____`

## 20. A failed registration is tried again by an alarm

Folder: `identity-required`, registered (summary `status: on`).

1. Click **service worker** on the card; in the **Network** tab of its
   DevTools set the throttling list to **Offline**. (Turning the machine's
   network off does the same.)
2. Options page: click `unsubscribe()` and wait for its `resolved` line
   (three `DELETE … -> FAILED` lines come first: the SDK tries three times).
   Then click `subscribe()`.
   - Expected within a few seconds: three
     `[worker] request: GET <host>/v1/vapid-key -> FAILED` lines;
     `subscribe() REJECTED: name=PushToApiError | … | code=network_error | status=0`;
     the summary `status: pending`; in the state,
     `"registrationError": { "code": "network_error", "status": 0, "at": …, "retryAt": … }`
     with `retryAt` one minute after `at`; in the header
     `alarms set: pt-retry at … (in 60 s)`.
3. Set the throttling list back to **No throttling**, then **close the
   worker's DevTools window** (an open one keeps the worker running). Stop the
   worker (section 2); its card says the service worker is inactive. Leave the
   options page open and click nothing in it.
4. Wait for the time the header gave for `pt-retry`, then click `getState()`.

- **Confirms:** at that time the log shows, with no click of yours:
  `[worker] worker script started`, `[worker] alarm fired: pt-retry`,
  `identity callback asked`, `GET … -> 200`, `POST … -> 201`. After
  `getState()`: `status: on`, no `registrationError`, `alarms set: none`.
- **Contradicts:** no `pt-retry` in the header after the failure; no
  `alarm fired` line at its time; the worker started but did not register.
- **Seen:** confirmed, with the API made unreachable by dropping its
  connections instead of DevTools. The stopped worker started at `retryAt` to
  the second, 60 seconds after the failure, and was registered half a second
  later.
- **Record:** Chrome version `____` · `pt-retry` set: yes / no · seconds from
  the failure to `alarm fired` `____` · registered by the alarm: yes / no

## 21. A page call wakes a stopped worker

Folder: `identity-required`, with its options page open and no DevTools open
on its worker.

1. Stop the worker (section 2). Its card says the service worker is inactive.
2. In the options page click `getState()`.

- **Confirms:** the log shows `[options page] getState() called`,
  `[worker] worker script started`, `[worker] the constructor returned`,
  `[worker] the line after the constructor ran`, then
  `[options page] getState() resolved: {"status":"on",…}`, all within a
  second, and the card shows the worker running again.
- **Contradicts:** the summary `status: unavailable | error.code: sdk_unavailable`
  (the message found no listener in the worker it started), or no `resolved`
  line.
- **Seen:** confirmed: the worker started 5 to 10 ms after the call, and the
  answer came within 15 ms of it.
- **Record:** Chrome version `____` · answered: yes / no · milliseconds from
  `called` to `resolved` `____`

## Reporting

For steps 1 to 13 capture: Chrome version (`chrome://version`), the console
lines, the Network tab's status codes and request bodies, and the worker's
state transitions in `chrome://serviceworker-internals` (RUNNING → STOPPED →
RUNNING).

For steps 14 to 21 capture the filled-in **Record** line and what
**copy the record** gives on the harness page (it holds the Chrome version,
the state and the log, and no key).

File findings with this document's step number as the repro.
