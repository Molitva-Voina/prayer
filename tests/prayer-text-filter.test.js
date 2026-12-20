const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('public session catalog supports an exact prayer text filter', () => {
  const service = fs.readFileSync(path.resolve(__dirname, '../src/services/prayer-service.js'), 'utf8');
  const specification = fs.readFileSync(path.resolve(__dirname, '../openapi.yaml'), 'utf8');
  assert.match(service, /query\.prayerTextId[\s\S]+where\.prayerTextId = asId\(query\.prayerTextId, 'prayerTextId'\)/);
  assert.match(specification, /name:\s*prayerTextId,[\s\S]+in:\s*query/);
  assert.match(specification, /finished/);
  assert.match(specification, /'live,scheduled,finished'/);
});

test('search combines prayer, section, community and status without overriding visibility or the cursor', async (t) => {
  const { prisma } = require('../src/api/models');
  const { encodeCursor } = require('../src/utils/cursor');
  const { prayerService } = require('../src/services/prayer-service');
  const calls = [];
  const original = prisma.prayerSession.findMany;
  t.after(() => {
    prisma.prayerSession.findMany = original;
  });
  prisma.prayerSession.findMany = async (args) => {
    calls.push(args);
    return [];
  };
  const filters = { q: 'Семья%', categoryId: '4', communityId: '7', prayerTextId: '13', status: 'live' };
  const cursor = encodeCursor({ id: '39', plannedAt: '2026-03-01T00:00:00Z' });
  await prayerService.listSessions({ ...filters, cursor }, null);
  await prayerService.mine({ ...filters, approvalStatus: 'rejected', cursor: encodeCursor({ id: '42' }) }, { userId: '8' });
  await prayerService.listSessions({ ...filters, status: 'finished', cursor: encodeCursor({ id: '5', plannedAt: null }) }, null);

  assert.equal(calls[0].where.visibility, 'PUBLIC');
  assert.deepEqual(calls[0].where.status.in, ['LIVE']);
  assert.equal(calls[0].where.AND[0].OR[1].id.lt, 39n);
  assert.equal(calls[1].where.createdByUserId, 8n);
  assert.equal(calls[1].where.status, 'LIVE');
  assert.equal(calls[1].where.approval.status, 'REJECTED');
  assert.equal(calls[1].cursor.id, 42n);
  assert.equal(calls[1].skip, 1);
  assert.deepEqual(calls[2].where.AND[0].OR, [{ plannedAt: null, id: { lt: 5n } }, { plannedAt: { not: null } }]);
  for (const { where } of calls) {
    assert.equal(where.deletedAt, null);
    assert.equal(where.prayerCategoryId, 4n);
    assert.equal(where.communityId, 7n);
    assert.equal(where.prayerTextId, 13n);
    for (const field of ['name', 'description', 'prayerNameSnapshot', 'prayerCategoryNameSnapshot']) {
      assert.deepEqual(where.OR.find((item) => item[field])[field], { contains: 'Семья\\%', mode: 'insensitive' });
    }
  }
  await assert.rejects(() => prayerService.listSessions({ ...filters, communityId: 'x' }, null));
  assert.equal(calls.length, 3);
});
