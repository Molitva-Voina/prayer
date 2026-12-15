const { SessionVisibility, SessionFormat, SessionUrgency, PrayerSource } = require('@prisma/client');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const policy = require('../policies/session-policy');
const { content } = require('../integrations/content');
const { moderateUserText } = require('../utils/user-text');
const { enumMap, asId, LEGACY_SESSION_DURATION_MS } = require('./session-rules');

function mayUseCustomPrayerText(auth, communityAuthorized = false) {
  return (
    communityAuthorized ||
    ['layperson', 'clergy', 'church'].includes(auth?.accountType) ||
    policy.hasPermission(auth, 'prayer.custom_text.use')
  );
}

async function prayerData(body, auth, existing = null, { communityAuthorized = false } = {}) {
  const source =
    body.prayerSource === undefined
      ? (existing?.prayerSource ?? PrayerSource.CATALOG)
      : enumMap(body.prayerSource, PrayerSource, 'prayerSource');
  if (source === PrayerSource.CATALOG) {
    if (body.customPrayerName !== undefined || body.customPrayerText !== undefined)
      throw errors.badRequest('VALIDATION_FAILED', 'Собственный текст несовместим с catalog');
    const rawTextId = body.prayerTextId ?? existing?.prayerTextId;
    if (!rawTextId) {
      const urgency = body.urgency === undefined ? existing?.urgency : enumMap(body.urgency, SessionUrgency, 'urgency');
      if (urgency !== SessionUrgency.SOS)
        throw errors.badRequest('PRAYER_TEXT_REQUIRED', 'Выберите молитву либо укажите собственный текст');
      const rawCategoryId = body.prayerCategoryId ?? existing?.prayerCategoryId;
      if (!rawCategoryId) throw errors.badRequest('PRAYER_CATEGORY_REQUIRED', 'Выберите категорию молитвы');
      const category = await content.prayerCategorySnapshot(asId(rawCategoryId, 'prayerCategoryId'));
      return {
        prayerSource: PrayerSource.UNSPECIFIED,
        prayerTextId: null,
        prayerCategoryId: category.prayerCategoryId,
        prayerNameSnapshot: null,
        prayerTextSnapshot: null,
        prayerCategoryNameSnapshot: category.prayerCategoryNameSnapshot,
      };
    }
    const textId = asId(rawTextId, 'prayerTextId');
    return {
      prayerSource: source,
      ...(await content.prayerSnapshot(textId, body.prayerCategoryId ?? existing?.prayerCategoryId)),
    };
  }
  if (source === PrayerSource.CUSTOM) {
    if (body.prayerTextId !== undefined || body.prayerCategoryId !== undefined)
      throw errors.badRequest('VALIDATION_FAILED', 'Каталожные ID несовместимы с custom');
    if (!mayUseCustomPrayerText(auth, communityAuthorized)) throw errors.forbidden();
    const customName = body.customPrayerName ?? existing?.prayerNameSnapshot;
    const customText = body.customPrayerText ?? existing?.prayerTextSnapshot;
    return {
      prayerSource: source,
      prayerTextId: null,
      prayerCategoryId: null,
      prayerNameSnapshot: moderateUserText(
        v.string(customName, 'customPrayerName', { min: 1, max: 200 }),
        'customPrayerName',
      ),
      prayerTextSnapshot: moderateUserText(
        v.string(customText, 'customPrayerText', { min: 1, max: 100000 }),
        'customPrayerText',
      ),
      prayerCategoryNameSnapshot: null,
    };
  }
  const urgency = body.urgency === undefined ? existing?.urgency : enumMap(body.urgency, SessionUrgency, 'urgency');
  if (urgency !== SessionUrgency.SOS)
    throw errors.badRequest('VALIDATION_FAILED', 'unspecified разрешён только для SOS');
  const rawCategoryId = body.prayerCategoryId ?? existing?.prayerCategoryId;
  if (!rawCategoryId) throw errors.badRequest('PRAYER_CATEGORY_REQUIRED', 'Выберите категорию молитвы');
  const category = await content.prayerCategorySnapshot(asId(rawCategoryId, 'prayerCategoryId'));
  return {
    prayerSource: source,
    prayerTextId: null,
    prayerCategoryId: category.prayerCategoryId,
    prayerNameSnapshot: null,
    prayerTextSnapshot: null,
    prayerCategoryNameSnapshot: category.prayerCategoryNameSnapshot,
  };
}

function normalizeSessionBody(body, { patch = false } = {}) {
  const allowed = [
    ...(patch ? [] : ['communityId']),
    ...(patch ? [] : ['website']),
    'name',
    'description',
    'visibility',
    'format',
    'urgency',
    'prayerSource',
    'prayerTextId',
    'prayerCategoryId',
    'customPrayerName',
    'customPrayerText',
    'plannedAt',
    'plannedEndAt',
    'recordingRequested',
    'transcriptionRequested',
    'assignedToUserId',
    'coverAssetId',
    ...(patch ? [] : ['startImmediately']),
    patch ? 'expectedRevision' : 'clientRequestKey',
  ];
  v.exact(body, allowed);
  const result = {};
  if (!patch && body.communityId !== undefined && body.communityId !== null) {
    result.communityId = asId(body.communityId, 'communityId');
  }
  if (!patch && body.startImmediately !== undefined) {
    v.boolean(body.startImmediately, 'startImmediately');
  }
  if (!patch || body.name !== undefined) {
    result.name = moderateUserText(v.string(body.name, 'name', { min: 1, max: 150 }), 'name');
  }
  if (body.description !== undefined)
    result.description = moderateUserText(
      v.string(body.description, 'description', { min: 1, max: 10000 }),
      'description',
    );
  else if (!patch)
    result.description = moderateUserText(
      v.string(body.description, 'description', { min: 1, max: 10000 }),
      'description',
    );
  if (body.visibility !== undefined) {
    result.visibility =
      String(body.visibility).toLowerCase() === 'private'
        ? SessionVisibility.INVITE_ONLY
        : enumMap(body.visibility, SessionVisibility, 'visibility');
  }
  if (body.format !== undefined) result.format = enumMap(body.format, SessionFormat, 'format');
  if (body.urgency !== undefined) result.urgency = enumMap(body.urgency, SessionUrgency, 'urgency');
  if (body.recordingRequested !== undefined)
    result.recordingRequested = v.boolean(body.recordingRequested, 'recordingRequested');
  if (body.transcriptionRequested !== undefined)
    result.transcriptionRequested = v.boolean(body.transcriptionRequested, 'transcriptionRequested');
  if (result.transcriptionRequested && body.recordingRequested === false)
    throw errors.badRequest('VALIDATION_FAILED', 'Транскрибация требует запись');
  if (!patch && result.transcriptionRequested && !result.recordingRequested)
    throw errors.badRequest('VALIDATION_FAILED', 'Транскрибация требует запись');
  if (body.plannedAt !== undefined) result.plannedAt = v.date(body.plannedAt, 'plannedAt', true);
  if (body.plannedEndAt !== undefined) result.plannedEndAt = v.date(body.plannedEndAt, 'plannedEndAt', true);
  const hasPlannedAt = body.plannedAt !== undefined;
  const hasPlannedEndAt = body.plannedEndAt !== undefined;
  if (!hasPlannedAt && hasPlannedEndAt)
    throw errors.badRequest('VALIDATION_FAILED', 'plannedEndAt нельзя задать без plannedAt');
  if (hasPlannedAt && body.plannedAt === null && hasPlannedEndAt && body.plannedEndAt !== null)
    throw errors.badRequest('VALIDATION_FAILED', 'plannedEndAt должен быть null вместе с plannedAt');
  if (hasPlannedAt && body.plannedAt === null && !hasPlannedEndAt) result.plannedEndAt = null;
  if (hasPlannedAt && body.plannedAt !== null && (!hasPlannedEndAt || body.plannedEndAt === null))
    result.plannedEndAt = new Date(result.plannedAt.getTime() + LEGACY_SESSION_DURATION_MS);
  if (body.coverAssetId !== undefined) result.coverAssetId = asId(body.coverAssetId, 'coverAssetId');
  return result;
}
module.exports = { prayerData, normalizeSessionBody, mayUseCustomPrayerText };
