const { errors } = require('../errors/app-error');
const { identity } = require('../integrations/identity');

function bearer(req) {
  const header = req.headers.authorization;
  const match = typeof header === 'string' && header.match(/^Bearer\s+(.+)$/i);
  return match?.[1] ?? null;
}
function optionalAuth(adapter = identity) {
  return async (req, _res, next) => {
    try {
      const token = bearer(req);
      req.auth = token ? await adapter.verifyAccessToken(token, req) : null;
      if (req.auth && token) {
        Object.defineProperty(req.auth, 'accessToken', { value: token, enumerable: false });
      }
      next();
    } catch (error) {
      if (bearer(req) && error?.statusCode === 401)
        return next(errors.unauthorized('AUTH_INVALID', 'Токен недействителен'));
      return next(error);
    }
  };
}
function requireAuth(req, _res, next) {
  if (!req.auth) return next(errors.unauthorized());
  return next();
}
function requirePermission(permission) {
  return (req, _res, next) =>
    req.auth?.permissions?.has('*') || req.auth?.permissions?.has(permission) ? next() : next(errors.forbidden());
}
module.exports = { optionalAuth, requireAuth, requirePermission };
