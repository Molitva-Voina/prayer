const settings = require('../config/settings');
const { databaseRateLimit } = require('./rate-limit');

const GUEST_SESSION_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PUBLIC_ERROR = {
  errorCode: 'PUBLIC_READ_RATE_LIMIT_EXCEEDED',
  errorMessage: 'Лимит просмотра исчерпан',
};

function ipAddress(req) {
  return req.ip ?? req.socket?.remoteAddress ?? 'unknown';
}

function guestSession(req) {
  const candidate = req.get?.('x-guest-session-id') ?? req.headers?.['x-guest-session-id'];
  return typeof candidate === 'string' && GUEST_SESSION_PATTERN.test(candidate) ? candidate.toLowerCase() : null;
}

function validPublicTarget(req) {
  return req.params?.sessionId === undefined || /^[1-9]\d*$/.test(String(req.params.sessionId));
}

function guestReadKey(req) {
  return req.auth || !validPublicTarget(req) ? null : guestSession(req) ?? `ip:${ipAddress(req)}`;
}

function guestIpKey(req) {
  return req.auth || !validPublicTarget(req) ? null : ipAddress(req);
}

function guestSearchKey(req) {
  const hasSearch = typeof req.query?.q === 'string' && req.query.q.trim();
  return !req.auth && validPublicTarget(req) && hasSearch
    ? guestSession(req) ?? `ip:${ipAddress(req)}`
    : null;
}

function authenticatedReadKey(req) {
  return validPublicTarget(req) ? req.auth?.userId ?? null : null;
}

const publicReadRateLimits = [
  databaseRateLimit({
    name: 'public-read-guest',
    limit: settings.rateLimits.publicReadsGuestPerMinute,
    windowSeconds: 60,
    key: guestReadKey,
    ...PUBLIC_ERROR,
  }),
  databaseRateLimit({
    name: 'public-read-ip',
    limit: settings.rateLimits.publicReadsIpPerMinute,
    windowSeconds: 60,
    key: guestIpKey,
    ...PUBLIC_ERROR,
  }),
  databaseRateLimit({
    name: 'public-search-guest',
    limit: settings.rateLimits.publicSearchesGuestPerMinute,
    windowSeconds: 60,
    key: guestSearchKey,
    ...PUBLIC_ERROR,
  }),
  databaseRateLimit({
    name: 'public-read-authenticated',
    limit: settings.rateLimits.publicReadsAuthenticatedPerMinute,
    windowSeconds: 60,
    key: authenticatedReadKey,
    ...PUBLIC_ERROR,
  }),
];

module.exports = {
  authenticatedReadKey,
  guestIpKey,
  guestReadKey,
  guestSearchKey,
  guestSession,
  publicReadRateLimits,
  validPublicTarget,
};
