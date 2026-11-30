// PushTo smoke harness: a content script of this extension, injected into
// https://example.com/* (STEPS.md, step 17). It tries what only a page of the
// extension may do, and shows what the worker answered in a box on the page.
// The SDK must refuse every call with `sender_not_allowed` and do nothing.
//
// The box is green when all four calls were refused that way, red when any
// call was answered, and grey when no SDK answered at all (the old-worker and
// no-sdk variants).
(async () => {
  if (window.top !== window) {
    return;
  }

  // 1 and 2: the SDK's message, sent by hand. `subscribe` is the call that
  // matters: it would end a user's opt-out.
  const raw = (method) =>
    new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(
          { type: 'pushto:call', v: 1, method },
          (reply) => {
            const error = chrome.runtime.lastError;
            resolve(
              error
                ? { code: `(no reply) lastError: ${error.message}` }
                : {
                    code:
                      reply?.error?.code ??
                      `(not refused) ${JSON.stringify(reply)}`,
                  },
            );
          },
        );
      } catch (error) {
        resolve({ code: `(threw) ${error?.message}` });
      }
    });

  // 3 and 4: the page API itself, loaded into this content script.
  const viaPageApi = async () => {
    try {
      const page = await import(chrome.runtime.getURL('vendor/page.js'));
      const state = await page.getState();
      let subscribed;
      try {
        subscribed = `(not refused) resolved ${JSON.stringify(await page.subscribe())}`;
      } catch (error) {
        subscribed = error?.code ?? `(no code) ${error?.message}`;
      }
      return [
        {
          code:
            state.status === 'unavailable'
              ? state.error?.code
              : `(not refused) status ${state.status}`,
        },
        { code: subscribed },
      ];
    } catch (error) {
      const failed = { code: `(page.js not loaded) ${error?.message}` };
      return [failed, failed];
    }
  };

  const [rawGetState, rawSubscribe] = [
    await raw('getState'),
    await raw('subscribe'),
  ];
  const [apiGetState, apiSubscribe] = await viaPageApi();
  const results = [
    ['raw message, method getState', rawGetState.code],
    ['raw message, method subscribe', rawSubscribe.code],
    ['page API getState(): error.code', apiGetState.code],
    ['page API subscribe(): rejection code', apiSubscribe.code],
  ].map(([what, code]) => [what, String(code)]);
  // Three outcomes, so that a red box can only mean one thing.
  const refused = results.every(([, code]) => code === 'sender_not_allowed');
  const answered = results.some(([, code]) => code.startsWith('(not refused)'));
  const verdict = refused
    ? 'ALL FOUR REFUSED with sender_not_allowed'
    : answered
      ? 'A CALL WAS ANSWERED: the SDK let a content script in'
      : 'NO SDK ANSWERED (expected for the old-worker and no-sdk variants only)';
  const colour = refused ? '#1a7f37' : answered ? '#cf222e' : '#6e7781';

  // The manifest's name says which variant this is (make.mjs writes it).
  const text = [
    `Content script of "${chrome.runtime.getManifest().name}"`,
    `(extension ${chrome.runtime.id})`,
    ...results.map(([what, code]) => `${what}: ${code}`),
    verdict,
  ].join('\n');

  // One box per variant that is loaded, stacked: several can be installed at
  // once, and each injects this script.
  const STACK = 'pt-smoke-content-scripts';
  let stack = document.getElementById(STACK);
  if (!stack) {
    stack = document.createElement('div');
    stack.id = STACK;
    stack.style.cssText =
      'position:fixed;top:8px;right:8px;z-index:2147483647;max-width:600px;' +
      'max-height:calc(100vh - 16px);overflow:auto;display:flex;flex-direction:column;gap:6px;';
    document.documentElement.append(stack);
  }
  const box = document.createElement('pre');
  box.id = `pt-smoke-content-script-${chrome.runtime.id}`;
  box.textContent = text;
  box.style.cssText =
    'margin:0;padding:8px;white-space:pre-wrap;font:12px/1.4 ui-monospace,Menlo,monospace;' +
    `background:#fff;color:#000;border:3px solid ${colour};`;
  stack.append(box);
  console.log(`[PT-SMOKE content script]\n${text}`);

  // Into the harness's log too, which the extension's pages show.
  try {
    const t = Date.now();
    // Once per script load, at the end of the key: two tabs that log in the
    // same millisecond cannot overwrite each other, and the keys still sort
    // by time.
    const context = crypto.randomUUID();
    const key = `smoke_log:${String(t).padStart(15, '0')}:00000:content script:${context}`;
    await chrome.storage.local.set({
      [key]: {
        t,
        from: 'content script',
        text: `${results.map(([what, code]) => `${what}: ${code}`).join(' || ')} || ${verdict}`,
      },
    });
  } catch {
    // the box on the page has it
  }
})();
