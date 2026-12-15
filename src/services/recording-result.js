const { timestampAfter } = require('../utils/timestamp');
const { MediaJobStatus } = require('@prisma/client');
const { errors } = require('../errors/app-error');
const { ensureTranscriptionJob } = require('./transcription-job');

// The caller owns the transaction and locks the session before reading its job.
// A repeated result can repair a missing transcription request without rewriting the recording.
async function completeRecording(tx, { sessionId, session, job, provider, externalJobId, storageKey }) {
  const duplicate = job.status === MediaJobStatus.SUCCEEDED;
  if (duplicate && job.resultStorageKey && job.resultStorageKey !== storageKey) {
    throw errors.conflict('CALLBACK_RESULT_CONFLICT', 'Запись уже завершена с другой ссылкой');
  }
  if (!duplicate) {
    await tx.mediaJob.update({
      where: { id: job.id },
      data: {
        status: MediaJobStatus.SUCCEEDED,
        externalJobId: externalJobId ?? job.externalJobId,
        resultStorageKey: storageKey,
        completedAt: timestampAfter(job.createdAt),
        lastError: null,
      },
    });
  }
  if (session.transcriptionRequested) {
    await ensureTranscriptionJob(tx, {
      sessionId,
      sourceJobId: job.id,
      provider,
      externalJobId: externalJobId ?? job.externalJobId,
      recordingPath: storageKey,
    });
  }
  return duplicate;
}

module.exports = { completeRecording };
