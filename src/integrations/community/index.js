const settings = require('../../config/settings');
const { errors } = require('../../errors/app-error');
const { requestJson } = require('../http-client');

const { getServiceToken } = require('../identity-service-token');

const positiveId = (id) => typeof id === 'string' && /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n;
function validTimezone(timeZone) {
  if (!timeZone || typeof timeZone !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone });
    return true;
  } catch {
    return false;
  }
}
function validSchedule(item, groupId, after) {
  return (
    positiveId(item?.groupId) &&
    positiveId(item.ownerUserId) &&
    (groupId == null || item.groupId === String(groupId)) &&
    BigInt(item.groupId) > BigInt(after ?? 0) &&
    typeof item.groupName === 'string' &&
    validTimezone(item.timezone) &&
    ['PUBLIC', 'PRIVATE', 'INVITE_ONLY'].includes(item.groupType) &&
    Array.isArray(item.windows) &&
    item.windows.length > 0 &&
    item.windows.every(
      (w) =>
        positiveId(w?.id) &&
        (w.prayerTextId == null || positiveId(w.prayerTextId)) &&
        Number.isInteger(w.weekday) &&
        w.weekday >= 1 &&
        w.weekday <= 7 &&
        Number.isInteger(w.startMinute) &&
        Number.isInteger(w.endMinute) &&
        w.startMinute >= 0 &&
        w.startMinute < w.endMinute &&
        w.endMinute <= 1440,
    )
  );
}

class CommunityAdapter {
  scheduleSnapshot() {
    this.reading ??= this.readChanges().finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  async readChanges() {
    const started = Date.now();
    const cache = this.schedules;
    const full = !cache || started < cache.refreshed || started - cache.refreshed >= 3600000;
    let since = full ? '0' : cache.version;
    let version;
    const updates = new Map();
    let bytes = 0;
    const invalid = () => errors.unavailable('DEPENDENCY_COMMUNITY_UNAVAILABLE', 'Некорректная версия расписаний');
    for (;;) {
      const query = new URLSearchParams({ since });
      if (version) query.set('until', version);
      let page;
      try {
        page = await this.requestSchedules(query);
      } catch (error) {
        // A restored Community database may have an earlier high-water mark.
        if (error.dependencyStatus === 409) this.schedules = null;
        throw error;
      }
      bytes += Buffer.byteLength(JSON.stringify(page ?? null));
      if (page?.disabled === true && !version) {
        this.schedules = null;
        return { items: [], full: true, changed: 0, bytes };
      }
      if (
        !page ||
        !(page.version === '0' || positiveId(page.version)) ||
        (version && page.version !== version) ||
        BigInt(page.version) < BigInt(since) ||
        !Array.isArray(page.items) ||
        !Array.isArray(page.removed) ||
        page.items.length + page.removed.length > 100 ||
        (page.complete !== true && page.complete !== false)
      )
        throw invalid();
      version = page.version;
      for (const item of page.items) {
        if (!validSchedule(item) || updates.has(item.groupId)) throw invalid();
        updates.set(item.groupId, item);
      }
      for (const id of page.removed) {
        if (!positiveId(id) || updates.has(id)) throw invalid();
        updates.set(id, null);
      }
      if (page.complete) {
        if (page.next !== null) throw invalid();
        break;
      }
      if (
        !positiveId(page.next) ||
        BigInt(page.next) <= BigInt(since) ||
        BigInt(page.next) >= BigInt(version) ||
        page.items.length + page.removed.length !== 100
      )
        throw invalid();
      since = page.next;
    }
    // Never expose or checkpoint a partial page sequence.
    const groups = full ? new Map() : cache.groups;
    for (const [id, item] of updates) {
      if (item) groups.set(id, item);
      else groups.delete(id);
    }
    this.schedules = { groups, version, refreshed: full ? started : cache.refreshed };
    return { items: [...groups.values()], full, changed: updates.size, bytes };
  }

  requestSchedules(query) {
    return requestJson(settings.integrations.communityBaseUrl, '/internal/v1/automatic-prayer-schedules?' + query, {
      token: getServiceToken(settings.integrations.communityAudience, ['community.schedules.read']),
      timeoutMs: settings.integrations.timeoutMs,
    });
  }

  async listAutomaticPrayerSchedules(groupId) {
    if (!settings.integrations.communityBaseUrl) {
      throw errors.unavailable('DEPENDENCY_COMMUNITY_UNAVAILABLE', 'Community Service не настроен');
    }
    const schedules = [];
    let after = null;
    for (;;) {
      const query = new URLSearchParams({ paged: '1' });
      if (groupId != null) query.set('groupId', String(groupId));
      if (after) query.set('after', after);
      const page = await this.requestSchedules(query);
      if (
        !Array.isArray(page?.items) ||
        page.items.length > (groupId == null ? 100 : 1) ||
        (groupId != null && page.complete !== true) ||
        !page.items.every((item, i) => validSchedule(item, groupId, i ? page.items[i - 1].groupId : after)) ||
        (page.complete !== true &&
          (page.complete !== false ||
            !positiveId(page.next) ||
            BigInt(page.next) <= BigInt(after ?? 0) ||
            BigInt(page.next) < BigInt(page.items.at(-1)?.groupId ?? 0))) ||
        (page.complete && page.next !== null)
      )
        throw errors.unavailable('DEPENDENCY_COMMUNITY_UNAVAILABLE', 'Неполный ответ сервиса сообществ');
      schedules.push(...page.items);
      if (page.complete) return schedules;
      after = page.next;
    }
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
