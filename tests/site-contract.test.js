const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
test('Site contract for src/api/presenters/index.js (1)', () => {
  const presenter = readFileSync(join(__dirname, '../src/api/presenters/index.js'), 'utf8');
  assert.match(presenter, /approval: session\.approval \? \{ status: lower\(session\.approval\.status\) \} : null/);
  assert.match(presenter, /interested: Array\.isArray\(session\.likes\)/);
});
test('chat and connection commands keep the Site error codes', () => {
  assert.match(
    readFileSync(join(__dirname, '../src/services/session-messages.js'), 'utf8'),
    /PRAYER_NAME_SUBMISSION_LIMIT/,
  );
  assert.match(readFileSync(join(__dirname, '../src/services/session-connections.js'), 'utf8'), /HOST_NOT_PRESENT/);
});
test('Site contract for src/api/presenters/index.js (3)', () => {
  const presenter = readFileSync(join(__dirname, '../src/api/presenters/index.js'), 'utf8');
  assert.match(presenter, /remaining: Math\.max\(0, limit - used\)/);
});
test('Site contract for src/api/presenters/index.js (4)', () => {
  const presenter = readFileSync(join(__dirname, '../src/api/presenters/index.js'), 'utf8');
  const publicCard = presenter.slice(
    presenter.indexOf('function publicSessionCard'),
    presenter.indexOf('function publicSessionDetail'),
  );
  assert.doesNotMatch(publicCard, /ownerUserId|owner:/);
});
test('Site contract for src/workers/schedulers.js (5)', () => {
  const scheduler = readFileSync(join(__dirname, '../src/workers/schedulers.js'), 'utf8');
  assert.match(scheduler, /Date\.now\(\) \+ 5 \* 60000/);
  assert.match(scheduler, /reminder5:user:/);
  assert.match(scheduler, /session\.likes\.map/);
});
