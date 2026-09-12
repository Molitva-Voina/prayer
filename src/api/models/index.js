require('../../config/load-env');
const { PrismaClient, Prisma } = require('@prisma/client');

// CommonJS caches this module: one client/pool per Node process.
const prisma = new PrismaClient();

/** userId must come from verified authentication, never req.body.userId. */
async function withActor(userId, work, options) {
  const value = typeof userId === 'bigint' ? userId.toString() : userId;
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) {
    throw new TypeError('Actor ID must be a positive decimal string or bigint');
  }
  if (BigInt(value) > 9223372036854775807n) {
    throw new RangeError('Actor ID exceeds PostgreSQL bigint');
  }
  if (typeof work !== 'function') throw new TypeError('Transaction callback is required');
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('prayer.actor_user_id', ${value}, true)`;
    return work(tx);
  }, options);
}

module.exports = { prisma, Prisma, withActor };
