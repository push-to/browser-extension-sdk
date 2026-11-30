export { PushNotifications } from './lib/pushto-chrome-extension';
export { PushToApiError } from './lib/errors';
// Also at `@push-to/chrome-extension/page`, which is the import for a popup
// or options page. The other functions of that entry are not exported here:
// they send the service worker a message, and the worker has the methods.
export { requestNotificationPermission } from './page';
export type {
  FeedbackEvent,
  FeedbackEventType,
  IdentityAnswer,
  IdentityUnavailableReason,
  LegacyPushPayload,
  NotificationAutoDismiss,
  NotificationBadge,
  NotificationDisplayData,
  NotificationStatus,
  PageState,
  PushApiPayload,
  PushPayload,
  PushState,
  PushSubscriptionOptions,
  RegistrationError,
  RegistrationResult,
  RegistrationStatus,
  UnavailableState,
  User,
} from './lib/types';
