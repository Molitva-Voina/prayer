const { errors } = require('../errors/app-error');

function encodeCursor(value) {
  if (!value) return null;
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}
function decodeCursor(value) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    throw errors.badRequest('VALIDATION_FAILED', 'Некорректный cursor');
  }
}
function limit(value, fallback = 20) {
  if (value === undefined) return fallback;
  const result = Number(value);
  if (!Number.isInteger(result) || result < 1 || result > 100) {
    throw errors.badRequest('VALIDATION_FAILED', 'limit должен быть от 1 до 100');
  }
  return result;
}
module.exports = { encodeCursor, decodeCursor, limit };
