const { createPrivateKey } = require('node:crypto');
const settings = require('./settings');
const isPlaceholder = (value) => /^(change[-_]?me|postgres)([-_].*)?$/i.test(String(value ?? ''));
const isLocalHost = (hostname) => ['localhost', '127.0.0.1', '::1'].includes(hostname);
const isDockerDnsName = (value) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(value);

function productionUrl(name, value, protocols) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be an absolute URL`);
  }
  if (!protocols.includes(parsed.protocol)) throw new Error(`${name} must use ${protocols.join(' or ')}`);
  if (isLocalHost(parsed.hostname)) throw new Error(`${name} must not use localhost in production`);
  return parsed;
}

function deploymentUrl(name, value, { publicUrl = false } = {}) {
  const protocols = publicUrl || !settings.deployment.docker ? ['https:'] : ['http:'];
  const parsed = productionUrl(name, value, protocols);
  if (settings.deployment.docker && !publicUrl && !isDockerDnsName(parsed.hostname)) {
    throw new Error(`${name} must use a Docker DNS service name when DOCKER=true`);
  }
  return parsed;
}

function validateConfiguration() {
  if (!settings.api.serviceName.trim()) {
    throw new Error('Missing or invalid configuration: API_SERVICE_NAME');
  }
  if (!['remote', 'trusted_headers'].includes(settings.auth.mode)) {
    throw new Error('AUTH_MODE must be remote or trusted_headers');
  }
  if (settings.auth.mode === 'trusted_headers' && settings.api.nodeEnv === 'production') {
    throw new Error('trusted_headers authentication is forbidden in production');
  }
  if (settings.auth.mode === 'remote' && !settings.auth.identityBaseUrl) {
    throw new Error('Missing IDENTITY_BASE_URL for remote authentication');
  }
  if (
    settings.api.nodeEnv === 'production' &&
    (!settings.callbacks.mediaSecret ||
      (settings.runtime.legacyIdentityEventsEnabled && !settings.callbacks.identitySecret))
  ) {
    throw new Error('Callback secrets are required in production');
  }
  if (!['local', 'http', 's3'].includes(settings.runtime.storageMode))
    throw new Error('STORAGE_MODE must be local, http or s3');
  if (settings.runtime.guestCapacityPerSession > 30)
    throw new Error('GUEST_CAPACITY_PER_SESSION must be between 1 and 30');
  if (settings.runtime.storageMode === 'http' && !settings.runtime.storageUrl) throw new Error('Missing STORAGE_URL');
  if (
    settings.runtime.storageMode === 's3' &&
    (!settings.runtime.s3InternalEndpoint ||
      !settings.runtime.s3PublicEndpoint ||
      !settings.runtime.s3Bucket ||
      !settings.runtime.s3AccessKey ||
      !settings.runtime.s3SecretKey)
  ) {
    throw new Error('S3 storage requires internal/public endpoints, bucket and credentials');
  }
  if (settings.integrations.guestChallengeUrl && !settings.integrations.guestChallengeToken)
    throw new Error('GUEST_CHALLENGE_SERVICE_TOKEN is required when guest challenge is enabled');
  if (settings.api.nodeEnv === 'production') {
    if (!/^(true|false)$/i.test(String(settings.deployment.dockerRaw ?? ''))) {
      throw new Error('DOCKER must be explicitly true or false in production');
    }
    const required = [
      ['PRAYER_SERVICE_PRIVATE_KEY', settings.auth.identityServicePrivateKey],
      ['PRAYER_SERVICE_KEY_ID', settings.auth.identityServiceKeyId],
      ['METRICS_BEARER_TOKEN', settings.metrics.bearerToken],
      ['CONTENT_BASE_URL', settings.integrations.contentBaseUrl],
      ['COMMUNITY_BASE_URL', settings.integrations.communityBaseUrl],
      ['NAME_VALIDATOR_BASE_URL', settings.integrations.nameValidatorBaseUrl],
      ['MEDIA_BASE_URL', settings.integrations.mediaBaseUrl],
      ['MEDIA_API_PASSWORD', settings.integrations.mediaApiPassword],
      ['MEDIA_CREDENTIAL_SECRET', settings.integrations.mediaCredentialSecret],
      ['NOTIFICATIONS_BASE_URL', settings.integrations.notificationsBaseUrl],
      ['PRAYER_S3_INTERNAL_ENDPOINT', settings.runtime.s3InternalEndpoint],
      ['PRAYER_S3_PUBLIC_ENDPOINT', settings.runtime.s3PublicEndpoint],
      ['PRAYER_S3_BUCKET', settings.runtime.s3Bucket],
      ['PRAYER_S3_ACCESS_KEY', settings.runtime.s3AccessKey],
      ['PRAYER_S3_SECRET_KEY', settings.runtime.s3SecretKey],
      ['RABBITMQ_URL', settings.runtime.rabbitMqUrl],
      ['RABBITMQ_PASSWORD_FILE', settings.runtime.rabbitMqPasswordFile],
      ['RABBITMQ_TLS_CA_FILE', settings.runtime.rabbitMqTlsCaFile],
      ['RABBITMQ_TLS_CERT_FILE', settings.runtime.rabbitMqTlsCertFile],
      ['RABBITMQ_TLS_KEY_FILE', settings.runtime.rabbitMqTlsKeyFile],
      ['PRAYER_INVITATION_ENCRYPTION_KEY', settings.invitation.encryptionKey],
    ];
    const missing = required.filter(([, value]) => !value).map(([name]) => name);
    if (missing.length) throw new Error(`Missing production configuration: ${missing.join(', ')}`);
    if ([...settings.integrations.mediaCredentialSecret].length < 32) {
      throw new Error('MEDIA_CREDENTIAL_SECRET must contain at least 32 characters');
    }
    if ([...settings.invitation.encryptionKey].length < 32) {
      throw new Error('PRAYER_INVITATION_ENCRYPTION_KEY must contain at least 32 characters');
    }
    if (settings.auth.identityServiceTtlSeconds > 300) {
      throw new Error('SERVICE_JWT_TTL_SECONDS must be <= 300');
    }
    if (settings.auth.serviceJwtMaxTtlSeconds > 300) {
      throw new Error('SERVICE_JWT_MAX_TTL_SECONDS must be <= 300');
    }
    try {
      const key = createPrivateKey(settings.auth.identityServicePrivateKey);
      if (key.asymmetricKeyType !== 'rsa') throw new Error('not RSA');
    } catch {
      throw new Error('PRAYER_SERVICE_PRIVATE_KEY must be a valid RSA private key');
    }
    if (settings.runtime.storageMode !== 's3') {
      throw new Error('Production requires Prayer-owned S3 object storage');
    }
    if (settings.runtime.s3BucketPublic) throw new Error('PRAYER_S3_BUCKET_PUBLIC must be false in production');
    if (settings.runtime.legacyDirectAssetUploadEnabled) {
      throw new Error('LEGACY_DIRECT_ASSET_UPLOAD_ENABLED must be false in production');
    }
    if (!settings.runtime.tlsRejectUnauthorized) {
      throw new Error('PRAYER_TLS_REJECT_UNAUTHORIZED must not be disabled in production');
    }
    for (const [name, value] of [
      ['PRAYER_S3_ACCESS_KEY', settings.runtime.s3AccessKey],
      ['PRAYER_S3_SECRET_KEY', settings.runtime.s3SecretKey],
      ['MEDIA_CALLBACK_SECRET', settings.callbacks.mediaSecret],
      ['MEDIA_API_PASSWORD', settings.integrations.mediaApiPassword],
      ['MEDIA_CREDENTIAL_SECRET', settings.integrations.mediaCredentialSecret],
      ['METRICS_BEARER_TOKEN', settings.metrics.bearerToken],
    ]) {
      if (isPlaceholder(value)) throw new Error(`${name} must not use a default value in production`);
    }
    if (settings.runtime.legacyIdentityEventsEnabled && isPlaceholder(settings.callbacks.identitySecret)) {
      throw new Error('IDENTITY_CALLBACK_SECRET must not use a default value in production');
    }
    deploymentUrl('IDENTITY_BASE_URL', settings.auth.identityBaseUrl);
    deploymentUrl('CONTENT_BASE_URL', settings.integrations.contentBaseUrl);
    deploymentUrl('COMMUNITY_BASE_URL', settings.integrations.communityBaseUrl);
    deploymentUrl('NAME_VALIDATOR_BASE_URL', settings.integrations.nameValidatorBaseUrl);
    deploymentUrl('MEDIA_BASE_URL', settings.integrations.mediaBaseUrl, { publicUrl: true });
    if (settings.integrations.mediaPublicBaseUrl) {
      deploymentUrl('MEDIA_PUBLIC_BASE_URL', settings.integrations.mediaPublicBaseUrl, { publicUrl: true });
    }
    deploymentUrl('NOTIFICATIONS_BASE_URL', settings.integrations.notificationsBaseUrl);
    deploymentUrl('PRAYER_S3_INTERNAL_ENDPOINT', settings.runtime.s3InternalEndpoint);
    deploymentUrl('PRAYER_S3_PUBLIC_ENDPOINT', settings.runtime.s3PublicEndpoint, { publicUrl: true });
    productionUrl('RABBITMQ_URL', settings.runtime.rabbitMqUrl, ['amqps:']);
    const rabbitUrl = new URL(settings.runtime.rabbitMqUrl);
    if (!rabbitUrl.username || rabbitUrl.username === 'guest') {
      throw new Error('RABBITMQ_URL must include a non-guest service username');
    }
    if (rabbitUrl.password) throw new Error('RABBITMQ_URL must not contain a password in production');
    let databasePassword = '';
    try {
      databasePassword = decodeURIComponent(new URL(process.env.DATABASE_URL).password);
    } catch {}
    if (['change-me', 'change_me', 'postgres'].includes(databasePassword)) {
      throw new Error('DATABASE_URL must not contain a default password in production');
    }
  }
}

module.exports = { validateConfiguration };
