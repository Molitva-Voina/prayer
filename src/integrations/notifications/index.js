const settings = require('../../config/settings');
const { requestJson } = require('../http-client');
const { getServiceToken } = require('../identity-service-token');

const templateCodes = Object.freeze({
  'prayer.notification.reminder': 'prayer.session-reminder',
  'prayer.notification.session_changed': 'prayer.session-changed',
  'prayer.notification.approval_requested': 'prayer.approval-requested',
  'prayer.notification.approval_decided': 'prayer.approval-decided',
});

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
        locale: event.deliveryTarget.locale ?? 'ru',
        variables: event.payload,
        requestedBy: 'prayer',
      },
      timeoutMs: settings.integrations.timeoutMs,
      expectedStatuses: [200, 202],
    });
  }
}
module.exports = { NotificationAdapter, notifications: new NotificationAdapter(), templateCodes, emailFromTarget };
