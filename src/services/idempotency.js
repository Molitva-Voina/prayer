const { randomUUID } = require('node:crypto');
const { prisma, withActor } = require('../api/models');
const { errors } = require('../errors/app-error');
const { stableJson, sha256 } = require('../utils/crypto');
const { uuid } = require('../utils/validation');
const { toJsonSafe } = require('../utils/json');

function checkCommand(command, requestHash, ownReservation) {
  if (command.requestHash !== requestHash)
    throw errors.conflict('IDEMPOTENCY_CONFLICT', 'Ключ уже использован с другим запросом');
  if (command.expiresAt <= new Date()) throw errors.conflict('IDEMPOTENCY_EXPIRED', 'Срок ключа идемпотентности истёк');
  if (!ownReservation && command.state === 'processing' && command.createdAt > new Date(Date.now() - 5 * 60000))
    throw errors.conflict('IDEMPOTENCY_IN_PROGRESS', 'Команда уже выполняется');
}

async function runIdempotent(
  { userId, operation, key, input, ttlHours = 24, persistData = (value) => value, replayResolver, prepare },
  work,
) {
  const subjectUserId = BigInt(userId);
  const idempotencyKey = uuid(key, 'Idempotency-Key');
  const requestHash = sha256(stableJson(input));
  const scope = { subjectUserId, operation, idempotencyKey };
  const where = { subjectUserId_operation_idempotencyKey: scope };
  // Persist the binding even if the operation rolls back. Only the creator owns a fresh reservation.
  const reservationId = randomUUID();
  const reservation = await prisma.apiCommand.createMany({
    data: { id: reservationId, ...scope, requestHash, expiresAt: new Date(Date.now() + ttlHours * 3600000) },
    skipDuplicates: true,
  });
  const ownReservation = reservation.count === 1;
  let prepared;
  try {
    // External storage preparation must not hold an open transaction.
    if (prepare) {
      const current = await prisma.apiCommand.findUniqueOrThrow({ where });
      checkCommand(current, requestHash, current.id === reservationId);
      if (current.state !== 'completed') prepared = await prepare();
    }
    const result = await withActor(userId, async (tx) => {
      // Re-read after the lock, including for failed and abandoned reservations.
      await tx.$queryRaw`SELECT id FROM prayer.api_commands
        WHERE subject_user_id = ${subjectUserId} AND operation = ${operation}
          AND idempotency_key = ${idempotencyKey}::uuid FOR UPDATE`;
      const command = await tx.apiCommand.findUniqueOrThrow({ where });
      checkCommand(command, requestHash, command.id === reservationId);
      if (command.state === 'completed') {
        return { replay: true, status: 200, data: replayResolver ? await replayResolver(command, tx) : command.result };
      }
      const response = await work(tx, prepared?.value);
      const data = toJsonSafe(response.data);
      await tx.apiCommand.update({
        where: { id: command.id },
        data: {
          state: 'completed',
          responseStatus: response.status,
          result: toJsonSafe(persistData(response.data)),
          resourceType: response.resourceType,
          resourceId: response.resourceId ? String(response.resourceId) : null,
          completedAt: new Date(),
        },
      });
      return { ...response, data };
    });
    if (result.replay) await prepared?.discard();
    return result;
  } catch (error) {
    if (ownReservation)
      await prisma.apiCommand
        .updateMany({ where: { id: reservationId, state: 'processing' }, data: { state: 'failed' } })
        .catch(() => {});
    await prepared?.discard();
    throw error;
  }
}
module.exports = { runIdempotent };
