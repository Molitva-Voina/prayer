// PostgreSQL stores microseconds. The Date returned by Prisma can be slightly
// earlier than the original value. The next millisecond is the safe lower bound.
const timestampAfter = (previous) => (previous ? new Date(Math.max(Date.now(), previous.getTime() + 1)) : new Date());

module.exports = { timestampAfter };
