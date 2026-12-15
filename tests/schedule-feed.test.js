const test = require('node:test');
const assert = require('node:assert/strict');
const settings = require('../src/config/settings');
const { CommunityAdapter } = require('../src/integrations/community');

test('schedule feed requires a complete ordered snapshot and rejects malformed or unrelated windows', async (t) => {
  const previous = settings.integrations.communityBaseUrl;
  settings.integrations.communityBaseUrl = 'http://community.test';
  t.after(() => {
    settings.integrations.communityBaseUrl = previous;
  });
  const adapter = new CommunityAdapter();
  const schedule = {
    groupId: '1',
    groupName: 'Группа',
    groupType: 'PUBLIC',
    ownerUserId: '8',
    timezone: 'Europe/Moscow',
    windows: [{ id: '7', weekday: 4, startMinute: 1320, endMinute: 1440 }],
  };
  const page = { items: [schedule], complete: true, next: null };
  const replies = [
    { ...page, complete: false, next: '1' },
    { ...page, items: [{ ...schedule, groupId: '2' }] },
  ];
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(url.searchParams);
    return globalThis.Response.json({ data: replies.shift() });
  });
  const list = (id) => adapter.listAutomaticPrayerSchedules(id);
  assert.deepEqual(
    (await list()).map((s) => s.groupId),
    ['1', '2'],
  );
  assert.equal(urls[0].get('paged'), '1');
  assert.equal(urls[1].get('after'), '1');
  const error = { code: 'DEPENDENCY_COMMUNITY_UNAVAILABLE' };
  for (const bad of [
    [],
    { items: [] },
    { ...page, complete: false },
    { ...page, items: [{ ...schedule, windows: [{}] }] },
    { ...page, items: [{ ...schedule, timezone: 'Invalid/Timezone' }] },
  ]) {
    replies.push(bad);
    await assert.rejects(list(), error);
  }
  replies.push(page);
  await assert.rejects(list(2n), error);
  replies.push({ ...page, complete: false, next: '1' }, { items: [], complete: false, next: '1' });
  await assert.rejects(list(), error);
});

test('incremental feed advances only after complete pages and periodically reloads unchanged schedules', async (t) => {
  const adapter = new CommunityAdapter();
  const group = (id) => ({
    groupId: String(id),
    groupName: 'Группа',
    groupType: 'PUBLIC',
    ownerUserId: '8',
    timezone: 'Europe/Moscow',
    windows: [{ id: '7', weekday: 4, startMinute: 1320, endMinute: 1440 }],
  });
  const first = Array.from({ length: 100 }, (_, i) => group(i + 1));
  const replies = [
    { items: first, removed: [], complete: false, next: '100', version: '101' },
    { items: [group(101)], removed: [], complete: true, next: null, version: '101' },
    { items: [], removed: [], complete: true, next: null, version: '101' },
    { items: [{ ...group(1), groupName: 'Обновлено' }], removed: ['2'], complete: true, next: null, version: '103' },
    { items: first, removed: [], complete: false, next: '203', version: '204' },
    { items: [], removed: [], complete: true, next: null, version: '205' },
    { items: [], removed: [], complete: true, next: null, version: '103' },
    { items: [group(1)], removed: [], complete: true, next: null, version: '205' },
  ];
  const queries = [];
  t.mock.method(adapter, 'requestSchedules', async (query) => {
    queries.push(query.toString());
    return replies.shift();
  });
  const load = () => adapter.scheduleSnapshot();
  const [a, b] = await Promise.all([load(), load()]);
  assert.equal(a, b);
  assert.equal(a.items.length, 101);
  assert.equal((await load()).changed, 0);
  const updated = await load();
  assert.equal(updated.items.length, 100);
  assert.equal(updated.items[0].groupName, 'Обновлено');
  assert.equal(updated.items[1].groupId, '3');
  await assert.rejects(load(), { code: 'DEPENDENCY_COMMUNITY_UNAVAILABLE' });
  assert.deepEqual((await load()).items, updated.items);
  adapter.schedules.refreshed -= 3600001;
  assert.equal((await load()).items.length, 1);
  assert.deepEqual(queries, [
    'since=0',
    'since=100&until=101',
    'since=101',
    'since=101',
    'since=103',
    'since=203&until=204',
    'since=103',
    'since=0',
  ]);
});
