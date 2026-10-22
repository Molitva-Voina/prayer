const settings = require('../config/settings');
const { prisma } = require('../api/models');
const { storage } = require('../integrations/storage');
const { getServiceToken } = require('../integrations/identity-service-token');
const { media: mediaAdapter } = require('../integrations/media');

const serviceToken = (audience, scope, fallback) =>
  settings.auth.identityServicePrivateKey ? getServiceToken(audience, [scope]) : fallback;

async function httpReady(baseUrl, token) {
  if (!baseUrl) return false;
  try {
    const response = await fetch(new URL('/health', baseUrl), {
      headers: token ? { authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(Math.min(settings.integrations.timeoutMs, 1000)),
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function databaseReady() {
  try {
    const rows = await prisma.$queryRaw`SELECT to_regclass('prayer.api_commands')::text AS runtime_table,
      to_regclass('prayer.guest_connections')::text AS guest_table,
      to_regclass('prayer.asset_upload_sessions')::text AS upload_table`;
    return Boolean(rows[0]?.runtime_table && rows[0]?.guest_table && rows[0]?.upload_table);
  } catch {
    return false;
  }
}

async function workerReady(metricName = 'worker_last_success') {
  if (!settings.runtime.workerRequired) return true;
  try {
    const rows = await prisma.$queryRaw`SELECT value FROM prayer.metric_counters WHERE name = ${metricName}`;
    const lastSuccess = Number(rows[0]?.value ?? 0);
    return lastSuccess > 0 && Date.now() / 1000 - lastSuccess <= settings.runtime.workerHealthMaxAgeSeconds;
  } catch {
    return false;
  }
}

async function checkReadiness() {
  const [
    database,
    worker,
    uploadWorker,
    rabbitMq,
    notificationOutbox,
    identity,
    community,
    content,
    media,
    notifications,
    nameValidator,
    objectStorage,
  ] = await Promise.all([
    databaseReady(),
    workerReady(),
    workerReady('worker_cleanup_uploads_last_success'),
    workerReady('worker_event_bus_health_last_success'),
    workerReady('worker_outbox_last_success'),
    httpReady(settings.auth.identityBaseUrl),
    httpReady(settings.integrations.communityBaseUrl),
    httpReady(
      settings.integrations.contentBaseUrl,
      serviceToken(
        settings.integrations.contentAudience,
        settings.integrations.contentScope,
        settings.integrations.contentToken,
      ),
    ),
    mediaAdapter.health().catch(() => false),
    httpReady(
      settings.integrations.notificationsBaseUrl,
      serviceToken(
        settings.integrations.notificationsAudience,
        settings.integrations.notificationsScope,
        settings.integrations.notificationsToken,
      ),
    ),
    httpReady(settings.integrations.nameValidatorBaseUrl),
    storage.health(),
  ]);
  return Object.fromEntries(
    Object.entries({
      database,
      worker,
      uploadWorker,
      rabbitMq,
      notificationOutbox,
      identity,
      community,
      content,
      media,
      notifications,
      nameValidator,
      objectStorage,
    }).map(([name, ready]) => [name, { ready }]),
  );
}

module.exports = { checkReadiness, databaseReady, httpReady, workerReady };
