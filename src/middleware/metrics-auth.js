const crypto = require('node:crypto');
const settings = require('../config/settings');
const { errors } = require('../errors/app-error');

function metricsAuth(req, _res, next) {
  const match = /^Bearer\s+(.+)$/i.exec(req.get('authorization') ?? '');
  if (!match || !settings.metrics.bearerToken) {
    return next(errors.unauthorized('METRICS_AUTH_REQUIRED', 'Требуется monitoring bearer token'));
  }
  const supplied = Buffer.from(match[1]);
  const expected = Buffer.from(settings.metrics.bearerToken);
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
    return next(errors.unauthorized('METRICS_TOKEN_INVALID', 'Невалидный monitoring bearer token'));
  }
  return next();
}

module.exports = metricsAuth;
