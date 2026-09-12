function enqueue(tx, { sessionId = null, recipientUserId = null, topic, key, payload }) {
  return tx.outboxEvent.upsert({
    where: { deduplicationKey: key },
    update: {},
    create: {
      sessionId,
      recipientUserId,
      topic,
      deduplicationKey: key,
      payload: { version: 1, ...payload },
    },
  });
}
function realtime(tx, session, type, data = {}) {
  return enqueue(tx, {
    sessionId: session.id,
    topic: 'prayer.realtime.changed',
    key: `realtime:${session.id}:${type}:${Date.now()}:${Math.random().toString(36).slice(2)}`,
    payload: { type, sessionId: String(session.id), contentRevision: session.contentRevision, data },
  });
}

const domainEventTypes = new Set([
  'prayer.session.scheduled.v1',
  'prayer.session.updated.v1',
  'prayer.session.started.v1',
  'prayer.session.cancelled.v1',
  'prayer.session.ended.v1',
  'prayer.transcription.requested.v1',
]);

function enqueueDomainEvent(tx, session, topic, key, facts = {}) {
  if (!domainEventTypes.has(topic)) throw new Error(`Unsupported Prayer event type: ${topic}`);
  const sessionId = session.eventSubjectId;
  if (!sessionId) throw new Error('Session event subject UUID is required');
  let payload;
  if (topic === 'prayer.session.scheduled.v1') {
    payload = { sessionId, scheduledAt: (facts.scheduledAt ?? session.updatedAt).toISOString() };
  } else if (topic === 'prayer.session.updated.v1') {
    payload = { sessionId, updatedAt: (facts.updatedAt ?? session.updatedAt).toISOString() };
  } else if (topic === 'prayer.session.started.v1') {
    payload = { sessionId, startedAt: (facts.startedAt ?? session.startedAt).toISOString() };
  } else if (topic === 'prayer.session.cancelled.v1') {
    const allowedReasons = new Set(['host', 'moderation', 'schedule-change', 'technical', 'other']);
    payload = {
      sessionId,
      cancelledAt: (facts.cancelledAt ?? session.cancelledAt).toISOString(),
      reasonCode: allowedReasons.has(facts.reasonCode) ? facts.reasonCode : 'other',
    };
  } else {
    payload = { sessionId, endedAt: (facts.endedAt ?? session.endedAt).toISOString() };
  }
  return enqueue(tx, {
    sessionId: session.id,
    topic,
    key,
    payload,
  });
}

function enqueueStorageDeletion(tx, objectKey, key, assetId = null) {
  return enqueue(tx, {
    topic: 'prayer.storage.delete',
    key,
    payload: { objectKey, assetId: assetId == null ? null : String(assetId) },
  });
}

module.exports = { enqueue, realtime, enqueueDomainEvent, enqueueStorageDeletion, domainEventTypes };
