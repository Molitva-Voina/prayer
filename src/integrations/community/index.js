const settings = require('../../config/settings');
const { errors } = require('../../errors/app-error');
const { requestJson } = require('../http-client');

const { getServiceToken } = require('../identity-service-token');

class CommunityAdapter {
  async fulfillmentNotices(requestIds) {
    const path = '/internal/v1/prayer-fulfillments' + (requestIds ? '/ack' : '');
    return requestJson(settings.integrations.communityBaseUrl, path, {
      token: getServiceToken(settings.integrations.communityAudience, ['community.prayer-fulfillments.deliver']),
      timeoutMs: settings.integrations.timeoutMs,
      ...(requestIds ? { method: 'POST', body: { requestIds } } : {}),
    });
  }

  async listAutomaticPrayerSchedules(groupId) {
    if (!settings.integrations.communityBaseUrl) {
      throw errors.unavailable('DEPENDENCY_COMMUNITY_UNAVAILABLE', 'Community Service не настроен');
    }
    const path =
      '/internal/v1/automatic-prayer-schedules' + (groupId == null ? '' : '?groupId=' + encodeURIComponent(groupId));
    const schedules = await requestJson(settings.integrations.communityBaseUrl, path, {
      token: getServiceToken(settings.integrations.communityAudience, ['community.schedules.read']),
      timeoutMs: settings.integrations.timeoutMs,
    });
    if (!Array.isArray(schedules))
      throw errors.unavailable('DEPENDENCY_COMMUNITY_UNAVAILABLE', 'Некорректный ответ сервиса сообществ');
    return schedules;
  }

  async assertPrayerCreator(groupId, auth) {
    if (!settings.integrations.communityBaseUrl) {
      throw errors.unavailable('DEPENDENCY_COMMUNITY_UNAVAILABLE', 'Community Service не настроен');
    }
    if (!auth?.accessToken) throw errors.unauthorized();
    let group;
    let membership;
    try {
      [group, membership] = await Promise.all([
        requestJson(settings.integrations.communityBaseUrl, `/v1/groups/${groupId}`, {
          token: auth.accessToken,
          timeoutMs: settings.integrations.timeoutMs,
        }),
        requestJson(settings.integrations.communityBaseUrl, `/v1/groups/${groupId}/membership`, {
          token: auth.accessToken,
          timeoutMs: settings.integrations.timeoutMs,
        }),
      ]);
    } catch (error) {
      if (error.dependencyStatus === 404) {
        throw errors.forbidden(
          'COMMUNITY_PRAYER_PERMISSION_REQUIRED',
          'Создавать молитвы может владелец сообщества или назначенный им ведущий',
        );
      }
      throw error;
    }
    const allowed =
      membership?.status === 'ACTIVE' && (membership.role === 'OWNER' || membership.canCreatePrayer === true);
    if (!group || !membership || !allowed) {
      throw errors.forbidden(
        'COMMUNITY_PRAYER_PERMISSION_REQUIRED',
        'Создавать молитвы может владелец сообщества или назначенный им ведущий',
      );
    }
    return membership;
  }

  async assertPrayerRequestCommunity(groupId, auth) {
    if (!settings.integrations.communityBaseUrl) {
      throw errors.unavailable('DEPENDENCY_COMMUNITY_UNAVAILABLE', 'Community Service не настроен');
    }
    if (!auth?.accessToken) throw errors.unauthorized();
    try {
      const [group, membership] = await Promise.all([
        requestJson(settings.integrations.communityBaseUrl, `/v1/groups/${groupId}`, {
          token: auth.accessToken,
          timeoutMs: settings.integrations.timeoutMs,
        }),
        requestJson(settings.integrations.communityBaseUrl, `/v1/groups/${groupId}/membership`, {
          token: auth.accessToken,
          timeoutMs: settings.integrations.timeoutMs,
        }),
      ]);
      if (!group || membership?.status !== 'ACTIVE') throw errors.forbidden();
      return membership;
    } catch (error) {
      if ([403, 404].includes(error.dependencyStatus)) {
        throw errors.forbidden('COMMUNITY_MEMBERSHIP_REQUIRED', 'Выберите сообщество, в котором вы состоите');
      }
      throw error;
    }
  }

  async canCreatePrayer(groupId, auth) {
    try {
      await this.assertPrayerCreator(groupId, auth);
      return true;
    } catch (error) {
      if (error.statusCode === 403 || [403, 404].includes(error.dependencyStatus)) return false;
      throw error;
    }
  }

  async canReviewPrayer(groupId, auth) {
    if (!settings.integrations.communityBaseUrl || !auth?.accessToken) return false;
    try {
      const result = await requestJson(
        settings.integrations.communityBaseUrl,
        `/v1/groups/${groupId}/prayer-review-access`,
        { token: auth.accessToken, timeoutMs: settings.integrations.timeoutMs },
      );
      return result?.allowed === true;
    } catch (error) {
      if ([403, 404].includes(error.dependencyStatus)) return false;
      throw error;
    }
  }

  async assertOwner(groupId, auth) {
    const membership = await this.assertPrayerCreator(groupId, auth);
    if (membership.role !== 'OWNER') {
      throw errors.forbidden('COMMUNITY_OWNER_REQUIRED', 'Требуются права владельца сообщества');
    }
    return membership;
  }

  async isOwner(groupId, auth) {
    if (!settings.integrations.communityBaseUrl || !auth?.accessToken) return false;
    try {
      const membership = await requestJson(settings.integrations.communityBaseUrl, `/v1/groups/${groupId}/membership`, {
        token: auth.accessToken,
        timeoutMs: settings.integrations.timeoutMs,
      });
      return membership?.status === 'ACTIVE' && membership.role === 'OWNER';
    } catch (error) {
      if ([403, 404].includes(error.dependencyStatus)) return false;
      throw error;
    }
  }
}

module.exports = { CommunityAdapter, community: new CommunityAdapter() };
