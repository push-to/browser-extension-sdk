import { NotificationStatus } from './types';

/** What `notificationStatus` decides from; all of it is read locally. */
export interface StatusInput {
  /** `unsubscribe()` was called and `subscribe()` not since. */
  optedOut: boolean;
  /** The extension holds the `notifications` permission. */
  permissionGranted: boolean;
  /** What the delivery gate answers; see `PushNotificationStorage.deliveryBlock`. */
  deliveryBlocked?: 'opted_out' | 'identity_change_pending';
  /**
   * A cached registration of any age covers the identity asked for, on the
   * browser's current push subscription, and was not made with another API
   * key or host; see `covers` and `madeWithThisConfiguration` in
   * register-subscription.ts.
   */
  covered: boolean;
}

/**
 * `PushState.status`: one value for UI. The rules are checked in this order
 * and the first that matches wins.
 *
 * 1. Opted out is `off`, also without the permission: the user's own "off"
 *    is the more useful label. So is a delivery gate that holds pushes back
 *    for an opt-out: `getState()` reads the opt-out before the gate, and an
 *    `unsubscribe()` in between must not give `on`.
 * 2. Without the permission, `permission_required`.
 * 3. While the delivery gate holds pushes back for a change of identity,
 *    `pending`. This comes before rule 4 because a change that is waiting
 *    for its answer leaves the old registration covering the old identity.
 * 4. A registration that covers the identity asked for is `on`, whatever its
 *    age: that is what keeps the value still across the 24-hour refresh.
 * 5. Anything else is `pending`: nothing is registered yet, the browser
 *    replaced its subscription and the new one is not registered, or the
 *    registration was made with another API key or host.
 */
export function notificationStatus(input: StatusInput): NotificationStatus {
  if (input.optedOut || input.deliveryBlocked === 'opted_out') {
    return 'off';
  }
  if (!input.permissionGranted) {
    return 'permission_required';
  }
  if (input.deliveryBlocked === 'identity_change_pending') {
    return 'pending';
  }
  return input.covered ? 'on' : 'pending';
}
