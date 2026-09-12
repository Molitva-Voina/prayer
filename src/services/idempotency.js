const { prisma } = require('../api/models');
const { errors } = require('../errors/app-error');
const { stableJson, sha256 } = require('../utils/crypto');
const { uuid } = require('../utils/validation');
const { toJsonSafe } = require('../utils/json');

async function runIdempotent(
  { userId, operation, key, input, ttlHours = 24, persistData = (value) => value, replayResolver },
  work,
) {
  const idempotencyKey = uuid(key, 'Idempotency-Key');
  const requestHash = sha256(stableJson(input));
  const scope = {
    subjectUserId_operation_idempotencyKey: { subjectUserId: BigInt(userId), operation, idempotencyKey },
  };
  const existing = await prisma.apiCommand.findUnique({ where: scope });
  if (existing) {
    if (existing.requestHash !== requestHash)
      throw errors.conflict('IDEMPOTENCY_CONFLICT', 'Ключ уже использован с другим запросом');
    if (existing.expiresAt <= new Date())
      throw errors.conflict('IDEMPOTENCY_EXPIRED', 'Срок ключа идемпотентности истёк');
    if (existing.state === 'COMPLETED' || existing.state === 'completed') {
      return { replay: true, status: 200, data: replayResolver ? await replayResolver(existing) : existing.result };
    }
    if (existing.state === 'processing' && existing.createdAt > new Date(Date.now() - 5 * 60000)) {
      throw errors.conflict('IDEMPOTENCY_IN_PROGRESS', 'Команда уже выполняется');
    }
    await prisma.apiCommand.update({ where: scope, data: { state: 'processing', completedAt: null } });
  }
  if (!existing)
    try {
      await prisma.apiCommand.create({
        data: {
          subjectUserId: BigInt(userId),
          operation,
          idempotencyKey,
          requestHash,
          expiresAt: new Date(Date.now() + ttlHours * 3600000),
        },
      });
    } catch (error) {
      if (error.code === 'P2002')
        return runIdempotent({ userId, operation, key, input, ttlHours, persistData, replayResolver }, work);
      throw error;
    }
  try {
    const result = await work();
    const data = toJsonSafe(result.data);
    const storedData = toJsonSafe(persistData(result.data));
    await prisma.apiCommand.update({
      where: scope,
      data: {
        state: 'completed',
        responseStatus: result.status,
        result: storedData,
        resourceType: result.resourceType,
        resourceId: result.resourceId ? String(result.resourceId) : null,
        completedAt: new Date(),
      },
    });
    return { ...result, data };
  } catch (error) {
    await prisma.apiCommand.update({ where: scope, data: { state: 'failed' } }).catch(() => {});
    throw error;
  }
}
module.exports = { runIdempotent };
