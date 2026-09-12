const test = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = 'postgresql://prayer:example@localhost:5432/prayer?schema=prayer';

const { prisma } = require('../src/api/models');
const { CallbackService } = require('../src/services/callback-service');

test('recording completion enqueues transcription through the event bus outbox', async () => {
  const originalFindIntegration = prisma.sessionIntegration.findUnique;
  const originalTransaction = prisma.$transaction;
  let outbox;
  prisma.sessionIntegration.findUnique = async () => ({ sessionId: 77n });
  prisma.$transaction = async (work) =>
    work({
      $queryRaw: async () => [{ id: 77n }],
      prayerSession: {
        findUnique: async () => ({
          recordingRequested: true,
          transcriptionRequested: true,
          startedAt: new Date('2026-09-10T10:00:00.000Z'),
        }),
      },
      mediaJob: {
        upsert: async () => ({
          id: 'e6c49318-7bf6-4666-baa7-d09e9b7a3210',
          status: 'SUCCEEDED',
          resultStorageKey: '/getRecord/hash-314',
        }),
        findFirst: async () => null,
        create: async () => ({ id: '319438c7-e901-4e5d-a8ec-c0d27d097e18' }),
        update: async () => assert.fail('completed recording must not be rewritten'),
      },
      outboxEvent: {
        upsert: async (operation) => {
          outbox = operation;
          return operation.create;
        },
      },
    });
  try {
    await new CallbackService().legacyMediaRecord({
      type: 'mediaserver',
      pass: 'not-used-after-middleware',
      method: 'reportSaveMediaTranslation',
      data: { roomID: 314, mediaUrl: '/getRecord/hash-314' },
    });
    assert.equal(outbox.create.topic, 'prayer.transcription.requested.v1');
    assert.equal(outbox.create.payload.jobId, '319438c7-e901-4e5d-a8ec-c0d27d097e18');
    assert.equal(outbox.create.payload.sessionId, '77');
    assert.equal(outbox.create.payload.recordingPath, '/getRecord/hash-314');
  } finally {
    prisma.sessionIntegration.findUnique = originalFindIntegration;
    prisma.$transaction = originalTransaction;
  }
});

test('Transcriber result is stored as text and completes the transcription job', async () => {
  const originalFindIntegration = prisma.sessionIntegration.findUnique;
  const originalTransaction = prisma.$transaction;
  let update;
  prisma.sessionIntegration.findUnique = async () => ({ sessionId: 77n });
  prisma.$transaction = async (work) =>
    work({
      $queryRaw: async () => [{ id: 77n }],
      mediaJob: {
        findFirst: async ({ where }) =>
          where.kind === 'RECORDING'
            ? { id: 'e6c49318-7bf6-4666-baa7-d09e9b7a3210', completedAt: new Date() }
            : {
                id: '319438c7-e901-4e5d-a8ec-c0d27d097e18',
                status: 'RUNNING',
                sourceJobId: null,
                externalJobId: null,
                startedAt: new Date(),
              },
        update: async (operation) => {
          update = operation;
          return operation.data;
        },
        create: async () => assert.fail('existing job must be updated'),
      },
    });
  try {
    const result = await new CallbackService().legacyTranscriptionResult({
      type: 'transcribation',
      pass: 'not-used-after-middleware',
      method: 'reportSaveMediaTranscribation',
      data: { roomID: 314, transcribation: '  Итоговый текст  ' },
    });
    assert.equal(result.result, 'success');
    assert.equal(update.where.id, '319438c7-e901-4e5d-a8ec-c0d27d097e18');
    assert.equal(update.data.status, 'SUCCEEDED');
    assert.equal(update.data.transcriptionText, 'Итоговый текст');
    assert.equal(update.data.externalJobId, '314');
  } finally {
    prisma.sessionIntegration.findUnique = originalFindIntegration;
    prisma.$transaction = originalTransaction;
  }
});

test('an identical completed Transcriber callback is idempotent', async () => {
  const originalFindIntegration = prisma.sessionIntegration.findUnique;
  const originalTransaction = prisma.$transaction;
  prisma.sessionIntegration.findUnique = async () => ({ sessionId: 77n });
  prisma.$transaction = async (work) =>
    work({
      $queryRaw: async () => [{ id: 77n }],
      mediaJob: {
        findFirst: async ({ where }) =>
          where.kind === 'RECORDING'
            ? { id: 'e6c49318-7bf6-4666-baa7-d09e9b7a3210' }
            : { status: 'SUCCEEDED', transcriptionText: 'Итоговый текст' },
        update: async () => assert.fail('duplicate callback must not update the job'),
        create: async () => assert.fail('duplicate callback must not create a job'),
      },
    });
  try {
    const result = await new CallbackService().legacyTranscriptionResult({
      type: 'transcribation',
      pass: 'not-used-after-middleware',
      method: 'reportSaveMediaTranscribation',
      data: { roomID: 314, transcribation: 'Итоговый текст' },
    });
    assert.equal(result.result, 'success');
    assert.match(result.description, /уже сохранён/);
  } finally {
    prisma.sessionIntegration.findUnique = originalFindIntegration;
    prisma.$transaction = originalTransaction;
  }
});
