// PushTo smoke harness: the worker of STEPS.md steps 1 to 13, in which the
// application registers by itself with a call at the top level (no `identity`
// option). make.mjs copies it into build/classic-required/ and
// build/classic-optional/ as background.js.
//
// It never holds a key: the browser key reaches config.js from the
// PUSHTO_BROWSER_KEY environment variable, and config.js exists only under
// build/, which git ignores. To try something of your own (step 1.7, for
// example), edit the copy under build/, never this file.
import { PushNotifications } from './vendor/index.js';
import { CONFIG } from './config.js';

if (!CONFIG.apiKey) {
  console.log(
    '[PT-Q5] No API key set: background.js loaded and the SW registered ' +
      'correctly (top-level init did not throw), but registerPushSubscription() ' +
      'was skipped. Export PUSHTO_BROWSER_KEY and run make.mjs again. See STEPS.md.',
  );
} else {
  // Top-level, synchronous init — required by the SDK (see README): MV3 only
  // delivers wake events to listeners registered synchronously at worker
  // startup.
  const pushTo = new PushNotifications({
    apiKey: CONFIG.apiKey,
    ...(CONFIG.apiBaseUrl ? { apiBaseUrl: CONFIG.apiBaseUrl } : {}),
    defaultNotificationIcon: 'https://api.pushto.ai/favicon.ico',
  });

  // For the DevTools console of the service worker (STEPS.md): getState(),
  // sendTestNotification(), identify(), reset(), unsubscribe().
  globalThis.pushTo = pushTo;

  // Anonymous + email-only (no `id`) subscriber.
  pushTo
    .registerPushSubscription({ email: 'wave1-q5-real-device@example.com' })
    .then((result) =>
      console.log('[PT-Q5] registerPushSubscription OK', result),
    )
    .catch((e) =>
      console.log('[PT-Q5] registerPushSubscription FAILED:', e && e.message),
    );
}
