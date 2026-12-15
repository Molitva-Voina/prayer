const { timestampAfter } = require('../utils/timestamp');
const v = require('../utils/validation');
const { encodeCursor } = require('../utils/cursor');

const now = () => new Date();

const include = { approval: true, integration: true, members: true, _count: { select: { likes: true } } };

const id = (value, path) => v.id(value, path);

const reason = (body) => v.reason(body.reason);

const status = (value) => (typeof value === 'string' ? value.toLowerCase() : value);

function page(rows, take, fn) {
  const more = rows.length > take;
  const kept = rows.slice(0, take);
  return { data: kept.map(fn), nextCursor: more ? encodeCursor({ id: String(kept.at(-1).id) }) : null };
}
// One pending request per listener, protected by the session lock.
async function reviewPendingSpeaker(tx, { where, data }) {
  const request = await tx.speakerRequest.findFirst({ where, select: { id: true, requestedAt: true } });
  if (!request) return;
  await tx.speakerRequest.update({
    where: { id: request.id, status: where.status },
    data: { ...data, reviewedAt: timestampAfter(request.requestedAt) },
  });
}

module.exports = { reviewPendingSpeaker, now, include, id, reason, status, page };
