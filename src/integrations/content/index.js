const settings = require('../../config/settings');
const { errors } = require('../../errors/app-error');
const { requestJson } = require('../http-client');
const { getServiceToken } = require('../identity-service-token');

class ContentAdapter {
  async catalogTags() {
    const tags = await requestJson(settings.integrations.contentBaseUrl, '/api/v1/library/tags', {
      timeoutMs: settings.integrations.timeoutMs,
    });
    if (!Array.isArray(tags)) throw errors.unavailable('DEPENDENCY_CONTENT_UNAVAILABLE', 'Справочник тегов недоступен');
    return tags;
  }

  async prayerCategorySnapshot(prayerCategoryId) {
    let categories;
    try {
      categories = await requestJson(settings.integrations.contentBaseUrl, '/api/v1/prayer-categories', {
        timeoutMs: settings.integrations.timeoutMs,
      });
    } catch (error) {
      if (error.dependencyStatus === 404)
        throw errors.badRequest('PRAYER_CATEGORY_INVALID', 'Опубликованная категория молитв не найдена');
      throw error;
    }
    const category = Array.isArray(categories)
      ? categories.find((item) => String(item.id) === String(prayerCategoryId))
      : null;
    if (!category?.id || !category.name)
      throw errors.badRequest('PRAYER_CATEGORY_INVALID', 'Опубликованная категория молитв не найдена');
    return {
      prayerCategoryId: BigInt(String(category.id)),
      prayerCategoryNameSnapshot: category.name,
    };
  }

  async prayerSnapshot(prayerTextId, prayerCategoryId, { withTags = false } = {}) {
    let data;
    try {
      data = await requestJson(settings.integrations.contentBaseUrl, `/api/v1/prayers/${prayerTextId}`, {
        timeoutMs: settings.integrations.timeoutMs,
      });
    } catch (error) {
      if (error.dependencyStatus === 404)
        throw errors.badRequest('PRAYER_TEXT_INVALID', 'Опубликованный текст молитвы не найден');
      throw error;
    }
    if (!data?.name || !data.body)
      throw errors.badRequest('PRAYER_TEXT_INVALID', 'Опубликованный текст молитвы не найден');
    if (prayerCategoryId && String(data.category?.id) !== String(prayerCategoryId)) {
      throw errors.badRequest('PRAYER_CATEGORY_INVALID', 'Категория не соответствует тексту');
    }
    return {
      prayerTextId: BigInt(String(data.id)),
      prayerCategoryId: data.category?.id ? BigInt(String(data.category.id)) : null,
      ...(withTags ? { tagIds: data.tagIds ?? [] } : {}),
      prayerNameSnapshot: data.name,
      prayerTextSnapshot: data.body,
      prayerCategoryNameSnapshot: data.category?.name ?? null,
    };
  }
  async template(code) {
    return requestJson(settings.integrations.contentBaseUrl, `/api/v1/internal/email-templates/${code}`, {
      token: settings.auth.identityServicePrivateKey
        ? getServiceToken(settings.integrations.contentAudience, ['content.email-templates.read'])
        : settings.integrations.contentToken,
      timeoutMs: settings.integrations.timeoutMs,
    });
  }
}
module.exports = { ContentAdapter, content: new ContentAdapter() };
