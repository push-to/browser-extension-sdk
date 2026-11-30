/**
 * The SDK's side of the messages its page entry (`src/page.ts`) sends to the
 * service worker: the calls of the page API, and the grant message of
 * `requestNotificationPermission()`.
 */

import { sdkUnavailable, senderNotAllowed, serializeError } from './errors';
import { PERMISSION_GRANTED_MESSAGE } from './notification-permission';
import { PageCallMessage, PageMethod, PageReply } from './types';

const PAGE_CALL_MESSAGE: PageCallMessage['type'] = 'pushto:call';
const PAGE_CALL_VERSION: PageCallMessage['v'] = 1;
const PAGE_METHODS: readonly PageMethod[] = [
  'getState',
  'subscribe',
  'unsubscribe',
  'identityChanged',
];

interface BridgeHandlers {
  /** A page of this extension says `notifications` was granted. */
  granted: () => void;
  /**
   * Runs a page call on the SDK. Called synchronously when the message
   * arrives: `identityChanged()` holds pushes back from the moment it is
   * called, and anything awaited before it would move that moment.
   */
  call: (method: PageMethod) => Promise<unknown>;
}

/**
 * Whether a message comes from a page of this extension (a popup, an
 * options page, a side panel, an offscreen document, an extension page in a
 * tab). `subscribe` ends a user's opt-out and `identityChanged` changes who
 * is registered, so nothing else may call them: a content script of this
 * extension has the extension's id too, but its `origin` and `url` are the
 * web page's. `sender.tab` says nothing: an extension page in a tab has one.
 * The grant message is held to the same rule: only a page of the extension
 * can ask for the permission, and the message makes the SDK ask the
 * application's `identity` callback and register.
 *
 * Strings are compared, not `new URL(...).origin`: for `chrome-extension:`
 * that is `"null"` outside a browser.
 */
function isOwnPage(sender: chrome.runtime.MessageSender | undefined): boolean {
  try {
    if (!sender || sender.id !== chrome.runtime.id) {
      return false;
    }
    // "chrome-extension://<id>/"
    const base: unknown = chrome.runtime.getURL('');
    // Anything else cannot be compared with: every URL starts with an empty
    // string.
    if (
      typeof base !== 'string' ||
      !/^[a-z][a-z0-9+.-]*:\/\/[^/]+\/$/.test(base)
    ) {
      return false;
    }
    const { origin, url } = sender as { origin?: unknown; url?: unknown };
    // The origin decides when there is one. The trailing slash of `base` is
    // what keeps a longer host that starts with this extension's id out.
    if (typeof origin === 'string') {
      return `${origin}/` === base;
    }
    return typeof url === 'string' && url.startsWith(base);
  } catch {
    // A sender that cannot be checked is not let in.
    return false;
  }
}

/**
 * The SDK's single `chrome.runtime.onMessage` listener. Added once per
 * worker, at top-level startup like every other listener; constructing the
 * SDK again only swaps what it calls, so a call is answered by the instance
 * constructed last.
 */
export class PageBridge {
  private static handlers?: BridgeHandlers;
  private static listening = false;

  public static initialize(handlers: BridgeHandlers) {
    this.handlers = handlers;
    if (this.listening) {
      return;
    }
    this.listening = true;
    chrome.runtime?.onMessage?.addListener(
      (
        message: unknown,
        sender: chrome.runtime.MessageSender,
        sendResponse: (response?: unknown) => void,
      ) => this.receive(message, sender, sendResponse),
    );
  }

  /**
   * Only the SDK's two messages, by their exact `type`. For any other it
   * returns `undefined` and never answers, so the extension's own
   * `onMessage` listeners and their response channels are unaffected, also
   * for a message of its own that starts with `pushto:`.
   */
  private static receive(
    message: unknown,
    sender: chrome.runtime.MessageSender | undefined,
    sendResponse: (response?: unknown) => void,
  ): true | undefined {
    const type = (message as { type?: unknown } | null)?.type;
    if (type === PERMISSION_GRANTED_MESSAGE) {
      // Never answered, as in 1.1.0. From a page of this extension only
      // (1.1.0 took it from any sender with the extension's id, a content
      // script included).
      if (isOwnPage(sender)) {
        this.handlers?.granted();
      }
      return undefined;
    }
    if (type !== PAGE_CALL_MESSAGE) {
      return undefined;
    }

    const answer = (reply: PageReply) => {
      try {
        sendResponse(reply);
      } catch {
        // The page is gone (a popup that closed): only the reply is lost.
      }
    };
    const refuse = (error: unknown) =>
      answer({ pushto: 1, ok: false, error: serializeError(error) });

    // Before the message is read any further: a caller that is not let in
    // learns nothing else, and nothing at all is done for it.
    if (!isOwnPage(sender)) {
      refuse(senderNotAllowed());
      return undefined;
    }
    const { v, method } = message as { v?: unknown; method?: unknown };
    const known =
      v === PAGE_CALL_VERSION && PAGE_METHODS.includes(method as PageMethod);
    const handlers = this.handlers;
    if (!known || !handlers) {
      // A page built with a later version of the SDK than this worker.
      refuse(
        sdkUnavailable(
          `The SDK in the service worker does not support the page call \`${String(method)}\` (version ${String(v)}).`,
        ),
      );
      return undefined;
    }

    let outcome: Promise<unknown>;
    try {
      outcome = Promise.resolve(handlers.call(method as PageMethod));
    } catch (error) {
      outcome = Promise.reject(error);
    }
    outcome.then((value) => answer({ pushto: 1, ok: true, value }), refuse);
    // The answer comes later: this keeps the channel to the page open.
    return true;
  }
}
