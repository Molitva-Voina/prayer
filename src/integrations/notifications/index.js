const settings = require('../../config/settings');
const { requestJson } = require('../http-client');
const { getServiceToken } = require('../identity-service-token');

const templateCodes = Object.freeze({
  'prayer.notification.request_fulfilled': 'prayer.request-fulfilled',
  'prayer.notification.reminder': 'prayer.session-reminder',
  'prayer.notification.session_started': 'prayer.session-started',
  'prayer.notification.session_changed': 'prayer.session-changed',
  'prayer.notification.approval_requested': 'prayer.approval-requested',
  'prayer.notification.approval_decided': 'prayer.approval-decided',
});

const templateVariableNames = Object.freeze({
  'prayer.notification.request_fulfilled': ['groupName', 'topicName'],
  'prayer.notification.reminder': ['sessionId', 'contentRevision', 'plannedAt'],
  'prayer.notification.session_started': ['sessionId', 'contentRevision', 'startedAt'],
  'prayer.notification.session_changed': ['sessionId', 'contentRevision', 'reason'],
  'prayer.notification.approval_requested': ['sessionId', 'contentRevision', 'requestNumber'],
  'prayer.notification.approval_decided': ['sessionId', 'contentRevision', 'requestNumber', 'decision', 'reason'],
});

function templateVariablesFor(topic, payload) {
  const names = templateVariableNames[topic];
  if (!names) throw new Error('Unsupported notification topic');
  const missing = names.find((name) => payload?.[name] === undefined || payload[name] === null);
  if (missing) throw new Error(`Notification payload is missing ${missing}`);
  return Object.fromEntries(names.map((name) => [name, payload[name]]));
}

function emailFromTarget(target) {
  if (typeof target?.email === 'string') return target.email;
  const channel = target?.channels?.find((item) => item?.type === 'email' || item?.channel === 'email');
  return channel?.email ?? channel?.address ?? channel?.value ?? null;
}

class NotificationAdapter {
  deliver(event, idempotencyKey) {
    const email = emailFromTarget(event.deliveryTarget);
    if (!email) return;
    const templateCode = templateCodes[event.topic];
    if (!templateCode) throw new Error('Unsupported notification topic');
    const variables = templateVariablesFor(event.topic, event.payload);
    return requestJson(settings.integrations.notificationsBaseUrl, '/internal/v1/deliveries', {
      method: 'POST',
      token: settings.auth.identityServicePrivateKey
        ? getServiceToken(settings.integrations.notificationsAudience, [settings.integrations.notificationsScope])
        : settings.integrations.notificationsToken,
      headers: { 'Idempotency-Key': idempotencyKey, 'X-Correlation-Id': event.eventId },
      body: {
        channel: 'email',
        recipient: { email },
        templateCode,
        locale: templateCode === 'prayer.request-fulfilled' ? 'ru' : event.deliveryTarget.locale ?? 'ru',
        variables,
        requestedBy: 'prayer',
      },
      timeoutMs: settings.integrations.timeoutMs,
      expectedStatuses: [200, 202],
    });
  }
}
module.exports = {
  NotificationAdapter,
  notifications: new NotificationAdapter(),
  templateCodes,
  templateVariablesFor,
  emailFromTarget,
};
