const test = require('node:test');
const assert = require('node:assert/strict');
const { prayerService } = require('../src/services/prayer-service');

test('popularity aggregates approved public sessions only and returns no user or session details', async () => {
  const groupBy = async ({ where, by }) => {
    assert.deepEqual(by, ['prayerTextId']);
    assert.equal(where.visibility, 'PUBLIC');
    assert.equal(where.deletedAt, null);
    assert.deepEqual(where.approval.is.status.in, ['APPROVED', 'WAIVED']);
    assert.deepEqual(where.status.in, ['LIVE', 'SCHEDULED', 'FINISHED']);
    assert.ok(Math.abs(Date.now() - where.createdAt.gte.getTime() - 30 * 86400000) < 5000);
    return [{ prayerTextId: 3n, _count: { _all: 4 } }];
  };
  assert.deepEqual(await prayerService.popularPrayers({ prayerSession: { groupBy } }), [
    { prayerTextId: '3', count: 4 },
  ]);
});
