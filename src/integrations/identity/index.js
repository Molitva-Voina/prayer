const settings = require('../../config/settings');
const { errors } = require('../../errors/app-error');
const { requestJson } = require('../http-client');
const { getIdentityServiceToken } = require('../identity-service-token');

const identityToken = (scope) => getIdentityServiceToken([scope]);

function normalizeSubject(data) {
  const userId = String(data?.userId ?? data?.id ?? data?.claims?.sub ?? '');
  if (
    !/^[1-9]\d*$/.test(userId) ||
    data?.blocked ||
    data?.deleted ||
    data?.active === false ||
    ['BLOCKED', 'DELETED'].includes(data?.status)
  ) {
    throw errors.unauthorized('AUTH_INVALID', 'Токен недействителен');
  }
  return {
    userId,
    permissions: new Set(Array.isArray(data.permissions) ? data.permissions : []),
    accountType: String(data.accountType ?? data.accountKind ?? '').toLowerCase() || null,
    verified: Boolean(data.verified || data.reviewStatus === 'APPROVED'),
  };
}

class IdentityAdapter {
  async verifyAccessToken(token, request) {
    if (settings.auth.mode === 'trusted_headers') {
      const userId = request.headers['x-user-id'];
      if (!token || !userId) throw errors.unauthorized();
      return normalizeSubject({
        userId,
        permissions: String(request.headers['x-permissions'] ?? '')
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean),
        accountType: request.headers['x-account-type'],
        verified: request.headers['x-account-verified'] === 'true',
      });
    }
    const introspection = await requestJson(settings.auth.identityBaseUrl, settings.auth.verifyPath, {
      method: 'POST',
      token: identityToken('identity.auth.introspect'),
      body: { token },
      timeoutMs: settings.integrations.timeoutMs,
    });
    if (!introspection?.active) throw errors.unauthorized('AUTH_INVALID', 'Токен недействителен');
    const userId = introspection.claims?.sub;
    const context = await requestJson(settings.auth.identityBaseUrl, `/internal/v1/users/${userId}/context`, {
      token: identityToken('identity.users.context.read'),
      timeoutMs: settings.integrations.timeoutMs,
    });
    return normalizeSubject({ ...introspection, ...context, userId });
  }
  async profiles(ids) {
    if (!ids.length) return new Map();
    try {
      const rows = await requestJson(settings.auth.identityBaseUrl, '/internal/v1/users/context/batch', {
        method: 'POST',
        token: identityToken('identity.users.context.read'),
        body: { userIds: ids.map(String) },
        timeoutMs: settings.integrations.timeoutMs,
      });
      return new Map(
        (rows ?? []).map((row) => [
          String(row.userId ?? row.id),
          {
            userId: String(row.userId ?? row.id),
            displayName: row.displayName ?? row.profile?.displayName ?? 'Пользователь',
            avatarUrl: row.avatarUrl ?? row.profile?.avatarUrl ?? null,
            accountType: String(row.accountType ?? row.accountKind ?? '').toLowerCase() || null,
          },
        ]),
      );
    } catch {
      return new Map(
        ids.map((value) => [
          String(value),
          { userId: String(value), displayName: 'Пользователь', avatarUrl: null, accountType: null },
        ]),
      );
    }
  }
  async assertReviewer(userId) {
    let data;
    try {
      data = await requestJson(settings.auth.identityBaseUrl, `/internal/v1/users/${userId}/context`, {
        token: identityToken('identity.users.context.read'),
        timeoutMs: settings.integrations.timeoutMs,
      });
    } catch (error) {
      if (error.dependencyStatus === 404)
        throw errors.badRequest('REVIEWER_INVALID', 'Пользователь не может благословлять эту молитву');
      throw error;
    }
    if (
      data?.status !== 'ACTIVE' ||
      !data.permissions?.includes('prayer.requests.review') ||
      !['APPROVED', 'NOT_REQUIRED'].includes(data.reviewStatus)
    ) {
      throw errors.badRequest('REVIEWER_INVALID', 'Пользователь не может благословлять эту молитву');
    }
    return data;
  }
  async availableReviewers(filters = {}) {
    const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value !== undefined));
    return requestJson(
      settings.auth.identityBaseUrl,
      `${settings.auth.reviewersPath}${query.size ? `?${query}` : ''}`,
      {
        token: identityToken('identity.prayer.reviewers.read'),
        timeoutMs: settings.integrations.timeoutMs,
      },
    );
  }
  async notificationTarget(userId) {
    const target = await requestJson(
      settings.auth.identityBaseUrl,
      settings.auth.notificationPath.replace('{userId}', String(userId)),
      {
        token: identityToken('identity.notifications.target.read'),
        timeoutMs: settings.integrations.timeoutMs,
      },
    );
    return {
      enabled: Boolean(target.enabled),
      userId: String(userId),
      email: target.email ?? null,
      channels: target.channels ?? [],
      locale: target.locale,
      timezone: target.timezone,
    };
  }
}
module.exports = { IdentityAdapter, identity: new IdentityAdapter() };
