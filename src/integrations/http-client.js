const { errors } = require('../errors/app-error');
const settings = require('../config/settings');
const { recordDependencyError } = require('../middleware/metrics');

function dependencyFor(baseUrl) {
  if (baseUrl === settings.auth.identityBaseUrl) return 'identity';
  if (baseUrl === settings.integrations.contentBaseUrl) return 'content';
  if (baseUrl === settings.integrations.communityBaseUrl) return 'community';
  if (baseUrl === settings.integrations.mediaBaseUrl) return 'media';
  if (baseUrl === settings.integrations.notificationsBaseUrl) return 'notifications';
  if (baseUrl === settings.integrations.guestChallengeUrl) return 'guest_challenge';
  if (baseUrl === settings.runtime.storageUrl) return 'storage';
  return 'unknown';
}

async function requestJson(
  baseUrl,
  path,
  { method = 'GET', token, headers = {}, body, timeoutMs = 5000, expectedStatuses } = {},
) {
  if (!baseUrl) throw errors.unavailable();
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
      const error = errors.unavailable('DEPENDENCY_UNAVAILABLE', 'Обязательный сервис временно недоступен');
      error.dependencyStatus = response.status;
      throw error;
    }
    return payload?.data ?? payload;
  } catch (error) {
    recordDependencyError(dependencyFor(baseUrl));
    if (error.statusCode) throw error;
    throw errors.unavailable('DEPENDENCY_UNAVAILABLE', 'Обязательный сервис временно недоступен');
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { requestJson };
