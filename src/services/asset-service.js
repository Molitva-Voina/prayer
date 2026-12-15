const sharp = require('sharp');
const settings = require('../config/settings');
const { prisma, withActor } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const policy = require('../policies/session-policy');
const { storage } = require('../integrations/storage');
const { runIdempotent } = require('./idempotency');
const { lockSession, assertRevision } = require('./session-rules');
const { sha256 } = require('../utils/crypto');
const { enqueueDomainEvent, enqueueStorageDeletion } = require('./outbox');
const { recordOperationalMetric } = require('../middleware/metrics');

const uploadMimeTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);

function sniff(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png';
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString() === 'RIFF' &&
    buffer.subarray(8, 12).toString() === 'WEBP'
  )
    return 'image/webp';
  return null;
}

async function normalizeImage(buffer, declaredMimeType) {
  const detectedMimeType = sniff(buffer);
  if (!detectedMimeType || detectedMimeType !== declaredMimeType) throw errors.unsupportedMedia();
  try {
    const image = sharp(buffer, {
      animated: false,
      failOn: 'warning',
      limitInputPixels: settings.runtime.assetMaxPixels,
    });
    const input = await image.metadata();
    if (!input.width || !input.height || input.pages > 1) throw new Error('invalid image dimensions');
    const normalized = await image
      .rotate()
      .resize({
        width: settings.runtime.assetOutputMaxSize,
        height: settings.runtime.assetOutputMaxSize,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: 82 })
      .toBuffer();
    const output = await sharp(normalized).metadata();
    return { buffer: normalized, width: output.width, height: output.height, sha256: sha256(normalized) };
  } catch {
    recordOperationalMetric('normalization_errors');
    throw errors.unsupportedMedia('ASSET_IMAGE_INVALID', 'Изображение повреждено или не поддерживается');
  }
}

class AssetService {
  async createUploadSession(body, auth) {
    v.exact(body, ['mimeType', 'byteSize']);
    const mimeType = v.string(body.mimeType, 'mimeType', { min: 1, max: 100 }).toLowerCase();
    if (!uploadMimeTypes.has(mimeType)) throw errors.unsupportedMedia();
    const byteSize = v.integer(body.byteSize, 'byteSize', { min: 1, max: settings.runtime.assetLimitBytes });
    const objectKey = storage.temporaryKey();
    const expiresAt = new Date(Date.now() + settings.runtime.uploadTtlSeconds * 1000);
    const row = await prisma.assetUploadSession.create({
      data: {
        ownerUserId: BigInt(auth.userId),
        objectKey,
        expectedByteSize: BigInt(byteSize),
        expectedMimeType: mimeType,
        expiresAt,
      },
    });
    try {
      const signed = await storage.createUploadUrl(objectKey, mimeType, byteSize, settings.runtime.uploadTtlSeconds);
      return {
        status: 201,
        data: {
          uploadSessionId: row.id,
          uploadUrl: signed.url,
          expiresAt: signed.expiresAt,
          requiredHeaders: { 'content-type': mimeType, 'content-length': String(byteSize) },
        },
      };
    } catch (error) {
      await prisma.assetUploadSession.delete({ where: { id: row.id } }).catch(() => {});
      throw error;
    }
  }

  async completeUploadSession(uploadSessionId, auth) {
    const id = v.uuid(uploadSessionId, 'uploadSessionId');
    const session = await prisma.assetUploadSession.findUnique({ where: { id } });
    if (!session || String(session.ownerUserId) !== auth.userId) throw errors.notFound();
    if (session.status === 'completed') return { assetId: String(session.completedAssetId) };
    if (session.expiresAt <= new Date()) {
      await prisma.$transaction(async (tx) => {
        await tx.assetUploadSession.updateMany({ where: { id, status: 'pending' }, data: { status: 'expired' } });
        await enqueueStorageDeletion(tx, session.objectKey, `upload:${id}:expired`);
      });
      throw errors.conflict('UPLOAD_EXPIRED', 'Сессия загрузки истекла');
    }
    const claimed = await prisma.assetUploadSession.updateMany({
      where: { id, ownerUserId: BigInt(auth.userId), status: 'pending', expiresAt: { gt: new Date() } },
      data: { status: 'processing' },
    });
    if (!claimed.count) throw errors.conflict('UPLOAD_IN_PROGRESS', 'Загрузка уже обрабатывается');
    let finalKey;
    try {
      const head = await storage.head(session.objectKey);
      if (
        head.byteSize !== Number(session.expectedByteSize) ||
        head.mimeType.toLowerCase() !== session.expectedMimeType
      ) {
        throw errors.badRequest('UPLOAD_MISMATCH', 'Размер или MIME загруженного объекта не совпадает с сессией');
      }
      if (!head.byteSize || head.byteSize > settings.runtime.assetLimitBytes) throw errors.payloadTooLarge();
      const source = await storage.get(session.objectKey);
      if (source.length !== head.byteSize)
        throw errors.badRequest('UPLOAD_MISMATCH', 'Объект изменился во время проверки');
      const normalized = await normalizeImage(source, session.expectedMimeType);
      finalKey = await storage.put(normalized.buffer, 'image/webp');
      const asset = await prisma.$transaction(async (tx) => {
        const row = await tx.asset.create({
          data: {
            uploadedByUserId: session.ownerUserId,
            storageKey: finalKey,
            mimeType: 'image/webp',
            byteSize: BigInt(normalized.buffer.length),
            width: normalized.width,
            height: normalized.height,
            sha256: normalized.sha256,
          },
        });
        await tx.assetUploadSession.update({
          where: { id },
          data: { status: 'completed', completedAssetId: row.id, completedAt: new Date() },
        });
        await enqueueStorageDeletion(tx, session.objectKey, `upload:${id}:temporary`);
        return row;
      });
      return { assetId: String(asset.id) };
    } catch (error) {
      await prisma.assetUploadSession.updateMany({ where: { id, status: 'processing' }, data: { status: 'failed' } });
      if (finalKey) {
        await enqueueStorageDeletion(prisma, finalKey, `upload:${id}:failed-finalize`).catch(() => {});
      }
      recordOperationalMetric('upload_errors');
      throw error;
    }
  }

  async upload(file, auth, key) {
    if (!file || !Buffer.isBuffer(file.buffer)) throw errors.badRequest('VALIDATION_FAILED', 'Файл обязателен');
    if (!file.buffer.length || file.buffer.length > settings.runtime.assetLimitBytes) throw errors.payloadTooLarge();
    const normalized = await normalizeImage(file.buffer, file.mimeType);
    return runIdempotent(
      {
        userId: auth.userId,
        operation: 'asset.upload',
        key,
        input: { sha256: sha256(file.buffer), mimeType: file.mimeType, size: file.buffer.length },
        prepare: async () => {
          const storageKey = await storage.put(normalized.buffer, 'image/webp');
          return {
            value: storageKey,
            // A lost commit response must never remove an already linked cover.
            discard: async () => {
              const linked = await prisma.asset.count({ where: { storageKey } }).catch(() => null);
              if (linked === 0) await storage.remove(storageKey).catch(() => {});
            },
          };
        },
      },
      async (tx, storageKey) => {
        const row = await tx.asset.create({
          data: {
            uploadedByUserId: BigInt(auth.userId),
            storageKey,
            mimeType: 'image/webp',
            byteSize: BigInt(normalized.buffer.length),
            width: normalized.width,
            height: normalized.height,
            sha256: normalized.sha256,
          },
        });
        return { status: 201, data: { assetId: String(row.id) }, resourceType: 'asset', resourceId: row.id };
      },
    );
  }

  async url(assetIdValue, auth) {
    const assetId = v.id(assetIdValue, 'assetId');
    const asset = await prisma.asset.findUnique({
      where: { id: assetId },
      include: { sessions: { include: { members: true } } },
    });
    if (!asset) throw errors.notFound();
    const own = auth && String(asset.uploadedByUserId) === auth.userId;
    const linked = asset.sessions.some((session) => policy.maySeeSummary(session, auth));
    if (!own && !linked) throw errors.notFound();
    return storage.signedUrl(asset.storageKey, settings.runtime.assetUrlTtlSeconds);
  }

  async setCover(sessionIdValue, body, auth) {
    v.exact(body, ['assetId', 'expectedRevision']);
    const sessionId = v.id(sessionIdValue, 'sessionId');
    const assetId = v.id(body.assetId, 'assetId');
    const asset = await prisma.asset.findUnique({ where: { id: assetId } });
    if (!asset || String(asset.uploadedByUserId) !== auth.userId)
      throw errors.badRequest('ASSET_INVALID', 'Обложка недоступна');
    return withActor(auth.userId, async (tx) => {
      const session = await lockSession(tx, sessionId);
      policy.assertHost(session, auth);
      assertRevision(session, body.expectedRevision);
      if (!['DRAFT', 'SCHEDULED'].includes(session.status))
        throw errors.conflict('STATE_CONFLICT', 'Обложка уже заморожена');
      const row = await tx.prayerSession.update({ where: { id: sessionId }, data: { coverAssetId: assetId } });
      await enqueueDomainEvent(
        tx,
        row,
        'prayer.session.updated.v1',
        `event:session:${sessionId}:revision:${row.contentRevision}:updated`,
      );
      if (session.coverAssetId && session.coverAssetId !== assetId) {
        const previous = await tx.asset.findUnique({ where: { id: session.coverAssetId } });
        if (previous)
          await enqueueStorageDeletion(tx, previous.storageKey, `asset:${previous.id}:replaced`, previous.id);
      }
      return { assetId: String(row.coverAssetId), contentRevision: row.contentRevision };
    });
  }

  async removeCover(sessionIdValue, body, auth) {
    v.exact(body, ['expectedRevision']);
    const sessionId = v.id(sessionIdValue, 'sessionId');
    return withActor(auth.userId, async (tx) => {
      const session = await lockSession(tx, sessionId);
      policy.assertHost(session, auth);
      assertRevision(session, body.expectedRevision);
      if (!['DRAFT', 'SCHEDULED'].includes(session.status))
        throw errors.conflict('STATE_CONFLICT', 'Обложка уже заморожена');
      const row = await tx.prayerSession.update({ where: { id: sessionId }, data: { coverAssetId: null } });
      await enqueueDomainEvent(
        tx,
        row,
        'prayer.session.updated.v1',
        `event:session:${sessionId}:revision:${row.contentRevision}:updated`,
      );
      if (session.coverAssetId) {
        const previous = await tx.asset.findUnique({ where: { id: session.coverAssetId } });
        if (previous)
          await enqueueStorageDeletion(tx, previous.storageKey, `asset:${previous.id}:removed`, previous.id);
      }
      return { assetId: null, contentRevision: row.contentRevision };
    });
  }
}

module.exports = { AssetService, assetService: new AssetService(), sniff, normalizeImage, uploadMimeTypes };
