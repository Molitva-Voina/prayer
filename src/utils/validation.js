const { errors } = require('../errors/app-error');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ID_RE = /^[1-9]\d*$/;
const MAX_BIGINT = 9223372036854775807n;

function fail(path, message) {
  throw errors.badRequest('VALIDATION_FAILED', 'Некорректный запрос', [{ path, message }]);
}
function object(value, path = 'body') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path, 'ожидается объект');
  return value;
}
function exact(value, allowed, path = 'body') {
  object(value, path);
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) fail(path, `неизвестные поля: ${unknown.join(', ')}`);
  return value;
}
function id(value, path = 'id', optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return null;
  if (typeof value !== 'string' && typeof value !== 'bigint') fail(path, 'ожидается bigint как десятичная строка');
  const text = String(value ?? '');
  if (!ID_RE.test(text) || BigInt(text) > MAX_BIGINT) fail(path, 'ожидается положительный bigint');
  return BigInt(text);
}
function uuid(value, path = 'id', optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return null;
  if (typeof value !== 'string' || !UUID_RE.test(value)) fail(path, 'ожидается UUID');
  return value.toLowerCase();
}
function string(value, path, { min = 0, max = Infinity, optional = false, trim = true } = {}) {
  if (optional && (value === undefined || value === null)) return undefined;
  if (typeof value !== 'string') fail(path, 'ожидается строка');
  const result = trim ? value.trim() : value;
  if ([...result].length < min || [...result].length > max) fail(path, `длина должна быть от ${min} до ${max}`);
  return result;
}
function enumeration(value, values, path, optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return undefined;
  if (!values.includes(value)) fail(path, `допустимо: ${values.join(', ')}`);
  return value;
}
function boolean(value, path, optional = false) {
  if (optional && value === undefined) return undefined;
  if (typeof value !== 'boolean') fail(path, 'ожидается boolean');
  return value;
}
function date(value, path, optional = false) {
  if (optional && (value === undefined || value === null || value === '')) return null;
  if (typeof value !== 'string' || !/(?:Z|[+-]\d{2}:\d{2})$/.test(value)) fail(path, 'нужен ISO 8601 с часовым поясом');
  const result = new Date(value);
  if (Number.isNaN(result.valueOf())) fail(path, 'некорректная дата');
  return result;
}
function integer(value, path, { min = 0, max = Number.MAX_SAFE_INTEGER, optional = false } = {}) {
  if (optional && (value === undefined || value === null || value === '')) return undefined;
  const result = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(result) || result < min || result > max) fail(path, `ожидается целое ${min}..${max}`);
  return result;
}
function reason(value, path = 'reason') {
  return string(value, path, { min: 1, max: 2000 });
}

module.exports = { exact, object, id, uuid, string, enumeration, boolean, date, integer, reason, fail, UUID_RE };
