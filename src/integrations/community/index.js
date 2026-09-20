const settings = require('../../config/settings');
const { errors } = require('../../errors/app-error');
const { requestJson } = require('../http-client');

class CommunityAdapter {
  async assertOwner(groupId, auth) {
    if (!settings.integrations.communityBaseUrl) {
      throw errors.unavailable('DEPENDENCY_UNAVAILABLE', 'Community Service не настроен');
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
        throw errors.forbidden('COMMUNITY_OWNER_REQUIRED', 'Трансляцию может создать только владелец сообщества');
      }
      throw error;
    }
    if (!group?.isChurchCommunity || !membership || membership.role !== 'OWNER' || membership.status !== 'ACTIVE') {
      throw errors.forbidden('COMMUNITY_OWNER_REQUIRED', 'Трансляцию может создать только владелец сообщества');
    }
    return membership;
  }
}

module.exports = { CommunityAdapter, community: new CommunityAdapter() };
