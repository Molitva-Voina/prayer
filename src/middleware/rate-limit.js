const { prisma } = require('../api/models');
const { errors } = require('../errors/app-error');

function databaseRateLimit({ name, limit, windowSeconds, key, onRejected, errorCode, errorMessage }) {
  return async (req, res, next) => {
    try {
      const identity = key(req);
      if (!identity) return next();
      const bucketStartMs = Math.floor(Date.now() / (windowSeconds * 1000)) * windowSeconds * 1000;
      const windowStart = new Date(bucketStartMs);
      const expiresAt = new Date(bucketStartMs + windowSeconds * 2000);
      const bucketKey = `${name}:${identity}:${windowStart.toISOString()}`;
      const bucket = await prisma.rateLimitBucket.upsert({
        where: { bucketKey },
        create: { bucketKey, windowStart, expiresAt, count: 1 },
        update: { count: { increment: 1 } },
      });
      if (bucket.count > limit) {
        onRejected?.(req);
        const remainingMs = windowStart.getTime() + windowSeconds * 1000 - Date.now();
        const retryAfter = Math.max(1, Math.ceil(remainingMs / 1000));
        res.set('Retry-After', String(retryAfter));
        throw errors.tooMany(errorCode, errorMessage);
      }
      return next();
    } catch (error) {
      return next(error);
    }
  };
}
module.exports = { databaseRateLimit };
