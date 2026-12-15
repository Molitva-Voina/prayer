const { SessionVisibility, SessionFormat, SessionUrgency, SessionStatus, MediaRoomStatus } = require('@prisma/client');
const settings = require('../config/settings');
const { prisma } = require('../api/models');
const { errors } = require('../errors/app-error');
const v = require('../utils/validation');
const { randomToken, sha256 } = require('../utils/crypto');
const { encryptInvitationToken } = require('../utils/invitation-token');
const presenters = require('../api/presenters');
const { community } = require('../integrations/community');
const { identity } = require('../integrations/identity');
const { enqueue, enqueueDomainEvent } = require('./outbox');
const { runIdempotent } = require('./idempotency');
const {
  asId,
  now,
  LEGACY_SESSION_DURATION_MS,
  sessionInclude,
  shouldPrepareImmediately,
  assertSessionCreator,
  assertLegacySessionType,
} = require('./session-rules');
const { presentInitialInvitation, loadReplayInvitation } = require('./session-invitations');
const { creatorAutoApproved, requestApproval, autoApprove } = require('./session-approval');
const { prayerData, normalizeSessionBody } = require('./session-input');

async function createSession(body, auth, key) {
  if (body.website) throw errors.unprocessable('BOT_DETECTED', 'Запрос отклонён');
  const parsed = normalizeSessionBody(body);
  const startImmediately = body.startImmediately === true;
  assertSessionCreator(auth);
  if (parsed.communityId) await community.assertPrayerRequestCommunity(String(parsed.communityId), auth);
  if (startImmediately && (body.plannedAt !== undefined || body.plannedEndAt !== undefined)) {
    throw errors.badRequest('VALIDATION_FAILED', 'Для немедленного запуска время определяет сервер');
  }
  if (startImmediately) {
    const plannedAt = now();
    parsed.plannedAt = plannedAt;
    parsed.plannedEndAt = new Date(plannedAt.getTime() + LEGACY_SESSION_DURATION_MS);
  }
  if (!startImmediately && !parsed.plannedAt) {
    throw errors.badRequest('PLANNED_AT_REQUIRED', 'Укажите plannedAt либо startImmediately=true');
  }
  const scheduledOnCreate = Boolean(parsed.plannedAt && parsed.plannedEndAt);
  if (scheduledOnCreate && parsed.plannedEndAt <= parsed.plannedAt) {
    throw errors.badRequest('VALIDATION_FAILED', 'plannedEndAt должен быть позже plannedAt');
  }
  const clientRequestKey = v.uuid(body.clientRequestKey, 'clientRequestKey');
  if (key?.toLowerCase() !== clientRequestKey)
    throw errors.badRequest('VALIDATION_FAILED', 'Idempotency-Key и clientRequestKey должны совпадать');
  const assignedToUserId = body.assignedToUserId ? asId(body.assignedToUserId, 'assignedToUserId') : null;
  if (assignedToUserId) await identity.assertReviewer(assignedToUserId);
  const format = parsed.format ?? SessionFormat.REGULAR;
  const urgency = parsed.urgency ?? SessionUrgency.NORMAL;
  const visibility =
    parsed.visibility ?? (format === SessionFormat.FAMILY ? SessionVisibility.INVITE_ONLY : SessionVisibility.PUBLIC);
  assertLegacySessionType(format, urgency, visibility);
  if (format !== SessionFormat.REGULAR || urgency !== SessionUrgency.NORMAL) {
    throw errors.badRequest('VALIDATION_FAILED', 'Новые запросы доступны только для обычной молитвы');
  }
  const snapshot = await prayerData({ ...body, urgency: urgency.toLowerCase() }, auth);
  if (parsed.coverAssetId) {
    const asset = await prisma.asset.findUnique({ where: { id: parsed.coverAssetId } });
    if (!asset || String(asset.uploadedByUserId) !== auth.userId)
      throw errors.badRequest('ASSET_INVALID', 'Обложка недоступна');
  }
  const approvalRequired = true;
  const autoApproved = creatorAutoApproved(auth);
  const approvalReviewerId = !autoApproved && scheduledOnCreate ? assignedToUserId : null;
  return runIdempotent(
    {
      userId: auth.userId,
      operation: 'session.create',
      key,
      input: body,
      persistData: (data) => ({
        sessionId: data.id,
        initialInvitationId: data.initialInvitation?.id ?? null,
      }),
      replayResolver: async (command, tx) => {
        const current = await tx.prayerSession.findUnique({
          where: { id: BigInt(command.result.sessionId) },
          include: sessionInclude,
        });
        if (!current) throw errors.conflict('STATE_CONFLICT', 'Созданная сессия больше недоступна');
        let initialInvitation = command.result.initialInvitation ?? null;
        if (command.result.initialInvitationId) {
          const invitation = await loadReplayInvitation(tx, current.id, command.result.initialInvitationId);
          initialInvitation = presentInitialInvitation(invitation);
        }
        return {
          ...presenters.sessionDetail(current, auth),
          initialInvitation,
        };
      },
    },
    async (tx) => {
      let row = await tx.prayerSession.findUnique({
        where: { createdByUserId_clientRequestKey: { createdByUserId: BigInt(auth.userId), clientRequestKey } },
        include: sessionInclude,
      });
      let initialInvitation = null;
      if (!row) {
        const created = await tx.prayerSession.create({
          data: {
            createdByUserId: BigInt(auth.userId),
            clientRequestKey,
            ...parsed,
            ...snapshot,
            format,
            visibility,
            approvalRequired,
            ...(scheduledOnCreate ? { status: SessionStatus.SCHEDULED } : {}),
          },
        });
        await tx.sessionLike.create({
          data: { sessionId: created.id, userId: BigInt(auth.userId) },
        });
        if (visibility === SessionVisibility.INVITE_ONLY) {
          const token = randomToken();
          const saved = await tx.sessionInvitation.create({
            data: {
              sessionId: created.id,
              createdByUserId: BigInt(auth.userId),
              tokenHash: sha256(token),
              tokenCiphertext: encryptInvitationToken(token),
              legacyPermanent: true,
              expiresAt: created.plannedEndAt,
              maxUses: null,
            },
          });
          initialInvitation = presentInitialInvitation(saved, token);
        }
        if (autoApproved) {
          await autoApprove(tx, created, auth);
        } else if (approvalRequired && scheduledOnCreate) {
          await requestApproval(tx, created, auth, approvalReviewerId);
        } else if (approvalReviewerId) {
          await tx.sessionApproval.update({
            where: { sessionId: created.id },
            data: { assignedToUserId: approvalReviewerId },
          });
        }
        if (shouldPrepareImmediately(startImmediately, approvalRequired)) {
          await tx.sessionIntegration.upsert({
            where: { sessionId: created.id },
            create: {
              sessionId: created.id,
              provider: settings.integrations.mediaProvider,
              status: MediaRoomStatus.CREATING,
            },
            update: {
              provider: settings.integrations.mediaProvider,
              status: MediaRoomStatus.CREATING,
              lastError: null,
            },
          });
          await enqueue(tx, {
            sessionId: created.id,
            topic: 'prayer.media.prepare',
            key: `session:${created.id}:revision:${created.contentRevision}:prepare`,
            payload: {
              sessionId: String(created.id),
              contentRevision: created.contentRevision,
              plannedAt: created.plannedAt,
              plannedEndAt: created.plannedEndAt,
            },
          });
        }
        if (scheduledOnCreate)
          await enqueueDomainEvent(
            tx,
            created,
            'prayer.session.scheduled.v1',
            `event:session:${created.id}:revision:${created.contentRevision}:scheduled`,
            { plannedAt: created.plannedAt, plannedEndAt: created.plannedEndAt },
          );
        row = await tx.prayerSession.findUniqueOrThrow({ where: { id: created.id }, include: sessionInclude });
      }
      return {
        status: 201,
        data: { ...presenters.sessionDetail(row, auth), initialInvitation },
        resourceType: 'session',
        resourceId: row.id,
      };
    },
  );
}
module.exports = { createSession };
