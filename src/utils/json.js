const hiddenFields = new Set(['passwordHash', 'tokenHash', 'token_hash', 'clientSecret', 'client_secret']);

const jsonReplacer = (key, value) => {
  if (hiddenFields.has(key)) return undefined;
  return typeof value === 'bigint' ? value.toString() : value;
};
const toJsonSafe = (value) => JSON.parse(JSON.stringify(value, jsonReplacer));
const success = (req, data, meta = {}) => ({
  data: toJsonSafe(data),
  meta: { requestId: req.id, ...meta },
});

module.exports = { jsonReplacer, toJsonSafe, success };
