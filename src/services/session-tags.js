const { errors } = require('../errors/app-error');
const { content } = require('../integrations/content');

const validId = (id) => Number.isInteger(id) && id > 0 && id <= 2147483647;
function requireTagIds(ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 5 || !ids.every(validId) || new Set(ids).size !== ids.length)
    throw errors.unprocessable('TAG_IDS_INVALID', 'Выберите от одного до пяти разных тегов');
}

async function sessionTags(ids, existing) {
  if (ids === undefined && existing) {
    requireTagIds(existing);
    return {};
  }
  requireTagIds(ids);
  const known = new Set((await content.catalogTags()).map((tag) => tag.id));
  if (ids.some((id) => !known.has(id))) throw errors.unprocessable('TAG_NOT_FOUND', 'Выберите теги из справочника');
  return { tagIds: ids };
}

function filterByTag(tagId) {
  if (typeof tagId !== 'string' || !/^[1-9]\d{0,9}$/.test(tagId) || !validId(Number(tagId)))
    throw errors.badRequest('TAG_ID_INVALID', 'Некорректный тег');
  return { has: Number(tagId) };
}

// These IDs are supplied by the catalog and the community, never by the client.
async function automaticTags(prayerTags = [], communityTags = []) {
  const ids = [...new Set([...prayerTags, ...communityTags].filter(validId))].slice(0, 5);
  if (ids.length) return ids;
  const tag = (await content.catalogTags()).find((item) => item.name.toLowerCase() === 'по расписанию');
  if (!validId(tag?.id)) throw errors.unavailable('SCHEDULE_TAG_MISSING', 'Тег расписания недоступен');
  return [tag.id];
}

module.exports = { sessionTags, automaticTags, filterByTag, requireTagIds };
