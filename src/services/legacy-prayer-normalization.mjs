const asDate = (value) => (value ? new Date(`${String(value).replace(' ', 'T')}+03:00`) : null);
const asIso = (value) => value?.toISOString() ?? null;
const maxDate = (...values) => values.filter(Boolean).sort((left, right) => right - left)[0] ?? null;

export function normalizeLegacySession(row, { prayerText = null, category = null } = {}) {
  const created = asDate(row.date_add) ?? new Date(0);
  const planned = asDate(row.date_planned) ?? created;
  let plannedEnd = asDate(row.date_end);
  if (!plannedEnd || plannedEnd <= planned) plannedEnd = new Date(planned.getTime() + 3 * 60 * 60 * 1000);
  const legacyEnded = asDate(row.date_end);
  const cancelled = Number(row.status_id) === 3 || Number(row.status_id) === 4;
  const finished = !cancelled && Boolean(legacyEnded);
  const status = cancelled ? 'cancelled' : finished ? 'finished' : row.date_planned ? 'scheduled' : 'draft';
  const custom = Number(row.prayer_optional) !== 0;
  const catalog = !custom && Boolean(prayerText);
  const unspecified = !custom && !catalog;
  const sos = Number(row.type) === 4 || unspecified;
  const started = finished ? new Date(Math.min(maxDate(created, planned).getTime(), legacyEnded.getTime())) : null;
  const ended = finished ? legacyEnded : null;
  const cancelledAt = cancelled ? (legacyEnded ?? created) : null;
  const cancellationReason = cancelled
    ? String(row.decline_reason ?? '').trim() || 'Отменено в legacy PHP; причина не указана'
    : null;
  const prayerSource = custom ? 'custom' : catalog ? 'catalog' : 'unspecified';
  return {
    visibility: sos ? 'public' : [2, 3].includes(Number(row.type)) ? 'invite_only' : 'public',
    format: sos ? 'regular' : Number(row.type) === 3 ? 'family' : 'regular',
    urgency: sos ? 'sos' : 'normal',
    status,
    prayerSource,
    prayerTextId: catalog ? prayerText.targetId : null,
    prayerCategoryId: catalog && category ? category.targetId : null,
    prayerNameSnapshot: catalog ? prayerText.name : custom ? String(row.name) : null,
    prayerTextSnapshot: catalog ? prayerText.text : String(row.prayer_optional_text || '') || null,
    prayerCategoryNameSnapshot: catalog && category ? category.name : null,
    recordingRequested: Boolean(row.saveMediaTranslation) || Boolean(row.transcribation),
    transcriptionRequested: Boolean(row.transcribation),
    plannedAt: asIso(planned),
    plannedEndAt: asIso(plannedEnd),
    startedAt: asIso(started),
    endedAt: asIso(ended),
    cancelledAt: asIso(cancelledAt),
    cancellationReason,
    deletedAt: null,
    deletedByUserId: null,
    deletionReason: null,
    createdAt: asIso(created),
  };
}

export function normalizeLegacyApproval(row, blessing, ownerId, reviewerId) {
  if (!blessing)
    return {
      status: 'not_requested',
      requestNumber: 0,
      requestedByUserId: null,
      reviewedByUserId: null,
      requestedAt: null,
      expiresAt: null,
      reviewedAt: null,
      reason: null,
    };
  const requested = asDate(row.date_add) ?? new Date(0);
  const reviewed = maxDate(
    asDate(blessing.date_bless),
    asDate(blessing.date_translation_end),
    asDate(row.date_end),
    requested,
  );
  return {
    status: Number(blessing.blessed) === 1 ? 'approved' : 'rejected',
    requestNumber: 1,
    requestedByUserId: ownerId,
    reviewedByUserId: reviewerId,
    requestedAt: asIso(requested),
    expiresAt: asIso(new Date(requested.getTime() + 6 * 60 * 60 * 1000)),
    reviewedAt: asIso(reviewed),
    reason:
      Number(blessing.blessed) === 1
        ? null
        : String(row.decline_reason ?? '').trim() || 'Отклонено благословляющим в legacy PHP',
  };
}

export function buildLegacyMessageImportPath(session, hasMessages) {
  if (!hasMessages) return { initial: session, requiresLiveTransition: false };
  if (session.status !== 'finished') {
    throw new Error(`Legacy messages require a finished session import path, received ${session.status}`);
  }
  return {
    initial: {
      ...session,
      status: 'scheduled',
      startedAt: null,
      endedAt: null,
    },
    requiresLiveTransition: true,
  };
}

export function assertLegacySessionConstraints(session) {
  const errors = [];
  const planned = session.plannedAt && new Date(session.plannedAt);
  const plannedEnd = session.plannedEndAt && new Date(session.plannedEndAt);
  const started = session.startedAt && new Date(session.startedAt);
  const ended = session.endedAt && new Date(session.endedAt);
  if (Boolean(planned) !== Boolean(plannedEnd)) errors.push('planned pair');
  if (plannedEnd && plannedEnd <= planned) errors.push('planned order');
  if (started && planned && started < planned) errors.push('started before planned');
  if (ended && (!started || ended < started)) errors.push('ended without valid start');
  if (['draft', 'scheduled', 'cancelled'].includes(session.status) && (started || ended))
    errors.push('inactive status has runtime timestamps');
  if (session.status === 'finished' && (!started || !ended)) errors.push('finished timestamps');
  if ((session.status === 'cancelled') !== Boolean(session.cancelledAt)) errors.push('cancelled timestamp');
  if (session.status === 'cancelled' && !session.cancellationReason?.trim()) errors.push('cancel reason');
  if (session.prayerSource === 'unspecified' && (session.urgency !== 'sos' || session.prayerTextId))
    errors.push('unspecified policy');
  if (session.transcriptionRequested && !session.recordingRequested) errors.push('transcription recording dependency');
  if (
    session.status !== 'draft' &&
    session.prayerSource !== 'unspecified' &&
    (!session.prayerNameSnapshot?.trim() || !session.prayerTextSnapshot?.trim())
  )
    errors.push('snapshots');
  return errors;
}
