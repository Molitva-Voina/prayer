const test = require('node:test');
const assert = require('node:assert/strict');
const { sessionTags, automaticTags, filterByTag } = require('../src/services/session-tags');
const { content } = require('../src/integrations/content');

test('broadcasts require 1 to 5 distinct existing catalog tags even on first edit of a legacy record', async (t) => {
  const request = t.mock.method(content, 'catalogTags', async () => [1, 2, 3, 4, 5].map((id) => ({ id })));
  for (const ids of [undefined, [], [1, 1], ['2'], [0], [1, 2, 3, 4, 5, 6], [1.5], null]) {
    await assert.rejects(sessionTags(ids), { code: 'TAG_IDS_INVALID' });
  }
  await assert.rejects(sessionTags([], [1]), { code: 'TAG_IDS_INVALID' });
  await assert.rejects(sessionTags(undefined, []), { code: 'TAG_IDS_INVALID' });
  assert.deepEqual(await sessionTags(undefined, [1]), {});
  assert.equal(request.mock.calls.length, 0);
  await assert.rejects(sessionTags([8]), { code: 'TAG_NOT_FOUND' });
  for (const ids of [[1], [1, 2, 3, 4, 5]]) assert.deepEqual(await sessionTags(ids), { tagIds: ids });
  assert.deepEqual(filterByTag('5'), { has: 5 });
  for (const tag of ['0', '5x', ['3'], '4294967295']) assert.throws(() => filterByTag(tag));
});

test('scheduled broadcasts merge tags in order and fall back to the catalog entry for old schedules', async (t) => {
  const request = t.mock.method(content, 'catalogTags', async () => [{ id: 28, name: 'По расписанию' }]);
  assert.deepEqual(await automaticTags([1, 2, 3], [3, 4, 5, 6]), [1, 2, 3, 4, 5]);
  assert.deepEqual(await automaticTags([], [3]), [3]);
  assert.equal(request.mock.calls.length, 0);
  assert.deepEqual(await automaticTags(), [28]);
});
