const crypto = require('node:crypto');

function normalize(value) {
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, normalize(value[key])]),
    );
  }
  return value;
}
function stableJson(value) {
  return JSON.stringify(normalize(value));
}
function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}
function randomToken() {
  return crypto.randomBytes(32).toString('base64url');
}
function safeEqualHex(left, right) {
  if (!/^[0-9a-f]{64}$/i.test(String(left)) || !/^[0-9a-f]{64}$/i.test(String(right))) return false;
  return crypto.timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}
function verifyHmac(raw, signature, timestamp, secret, maxSkewSeconds) {
  if (!secret || !signature || !timestamp) return false;
  const epoch = Number(timestamp);
  if (!Number.isFinite(epoch) || Math.abs(Date.now() / 1000 - epoch) > maxSkewSeconds) return false;
  const expected = crypto.createHmac('sha256', secret).update(`${timestamp}.`).update(raw).digest('hex');
  const given = String(signature).replace(/^sha256=/, '');
  return given.length === expected.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
module.exports = { stableJson, sha256, randomToken, safeEqualHex, verifyHmac };
