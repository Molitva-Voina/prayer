const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('public session catalog supports an exact prayer text filter', () => {
  const service = fs.readFileSync(path.resolve(__dirname, '../src/services/session-queries.js'), 'utf8');
  const specification = fs.readFileSync(path.resolve(__dirname, '../openapi.yaml'), 'utf8');
  assert.match(service, /query\.prayerTextId[\s\S]+where\.prayerTextId = asId\(query\.prayerTextId, 'prayerTextId'\)/);
  assert.match(specification, /name:\s*prayerTextId,[\s\S]+in:\s*query/);
  assert.match(specification, /finished/);
  assert.match(specification, /'live,scheduled,finished'/);
});
