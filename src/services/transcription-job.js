const { MediaJobKind, MediaJobStatus } = require('@prisma/client');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const { enqueue } = require('./outbox');

// Callers lock the session first, then persist the recording, job and outbox entry together.
async function ensureTranscriptionJob(tx, { sessionId, sourceJobId, provider, externalJobId, recordingPath }) {
  recordingPath = v.string(recordingPath, 'recordingPath', { min: 1, max: 2048 });
  if (!/^\/getRecord\/[^/]+$/.test(recordingPath)) {
    throw errors.badRequest('VALIDATION_FAILED', 'Некорректная ссылка на запись для транскрибации');
  }
  const existing = await tx.mediaJob.findFirst({
    where: { sessionId, kind: MediaJobKind.TRANSCRIPTION },
    orderBy: { createdAt: 'desc' },
  });
  let job;
  if (existing) {
    if (![MediaJobStatus.RUNNING, MediaJobStatus.QUEUED].includes(existing.status)) return existing;
    const delivery = await tx.outboxEvent.findUnique({
      where: { deduplicationKey: `transcription-job:${existing.id}:requested:v1` },
      select: { id: true },
    });
    if (delivery || existing.attemptCount > 0) return existing;
    job = await tx.mediaJob.update({
      where: { id: existing.id },
      data: {
        sourceJobId: existing.sourceJobId ?? sourceJobId ?? null,
        externalJobId: existing.externalJobId ?? externalJobId ?? null,
        status: MediaJobStatus.QUEUED,
        startedAt: null,
        completedAt: null,
        lastError: null,
      },
    });
  } else {
    job = await tx.mediaJob.create({
      data: {
        sessionId,
        sourceJobId: sourceJobId ?? null,
        kind: MediaJobKind.TRANSCRIPTION,
        provider,
        externalJobId: externalJobId ?? null,
        idempotencyKey: `session:${sessionId}:transcription:1`,
        status: MediaJobStatus.QUEUED,
      },
    });
  }
  await enqueue(tx, {
    sessionId,
    topic: 'prayer.transcription.requested.v1',
    key: `transcription-job:${job.id}:requested:v1`,
    payload: {
      jobId: job.id,
      sessionId: String(sessionId),
      recordingPath,
    },
  });
  return job;
}

module.exports = { ensureTranscriptionJob };
