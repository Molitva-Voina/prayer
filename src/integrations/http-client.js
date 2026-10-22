const { errors } = require('../errors/app-error');
const settings = require('../config/settings');
const { recordDependencyError } = require('../middleware/metrics');

function dependencyFor(baseUrl) {
  if (!baseUrl) return 'unknown';
  if (baseUrl === settings.auth.identityBaseUrl) return 'identity';
  if (baseUrl === settings.integrations.contentBaseUrl) return 'content';
  if (baseUrl === settings.integrations.communityBaseUrl) return 'community';
  if (baseUrl === settings.integrations.nameValidatorBaseUrl) return 'name_validator';
  if (baseUrl === settings.integrations.mediaBaseUrl) return 'media';
  if (baseUrl === settings.integrations.notificationsBaseUrl) return 'notifications';
  if (baseUrl === settings.integrations.guestChallengeUrl) return 'guest_challenge';
  if (baseUrl === settings.runtime.storageUrl) return 'storage';
  return 'unknown';
}

const dependencyLabel = (dependency) =>
  ({
    identity: 'Identity',
    content: 'Content',
    community: 'Community',
    name_validator: 'Проверка имени',
    media: 'Media',
    notifications: 'Notifications',
    guest_challenge: 'Guest Challenge',
    storage: 'Storage',
  })[dependency] ?? 'Внутренний сервис';

function unavailable(baseUrl, cause, upstreamStatus = null, upstreamRequestId = null) {
  const dependency = dependencyFor(baseUrl);
  const code = `DEPENDENCY_${dependency.toUpperCase()}_UNAVAILABLE`;
  const error = errors.unavailable(code, `${dependencyLabel(dependency)} временно недоступен`);
  error.dependency = dependency;
  error.dependencyCause = cause;
  error.dependencyStatus = upstreamStatus;
  error.dependencyRequestId = upstreamRequestId;
  return error;
}

async function requestJson(
  baseUrl,
  path,
  { method = 'GET', token, headers = {}, body, timeoutMs = 5000, expectedStatuses } = {},
) {
  if (!baseUrl) throw unavailable(baseUrl, 'not_configured');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(new URL(path, baseUrl), {
      method,
      signal: controller.signal,
      headers: {
        accept: 'application/json',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = response.status === 204 ? null : await response.json().catch(() => null);
    if (!response.ok || (expectedStatuses && !expectedStatuses.includes(response.status))) {
      throw unavailable(baseUrl, 'upstream_rejected', response.status, response.headers.get('x-request-id'));
    }
    return payload?.data ?? payload;
  } catch (error) {
    recordDependencyError(dependencyFor(baseUrl));
    if (error.statusCode) throw error;
    throw unavailable(baseUrl, error?.name === 'AbortError' ? 'timeout' : 'network_error');
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { requestJson };
