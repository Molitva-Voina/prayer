const { success } = require('../../utils/json');

function send(req, res, result, fallbackStatus = 200) {
  if (result?.status && Object.hasOwn(result, 'data')) return res.status(result.status).json(success(req, result.data));
  return res.status(fallbackStatus).json(success(req, result));
}
function paged(req, res, result) {
  return res.json(success(req, result.data, { nextCursor: result.nextCursor ?? null }));
}
function empty(_req, res) {
  return res.status(204).end();
}
module.exports = { send, paged, empty };
