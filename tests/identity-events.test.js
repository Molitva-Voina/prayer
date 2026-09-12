const test = require('node:test');
const assert = require('node:assert/strict');

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL ??= 'postgresql://unused:unused@localhost:5432/unused?schema=prayer';

const { IDENTITY_TYPES, nextIdentityState } = require('../src/services/callback-service');

test('Identity event contract supports block, delete, unblock and restore transitions', () => {
  assert.ok(IDENTITY_TYPES.includes('account.restored'));
  assert.deepEqual(nextIdentityState('account.blocked', null), { blocked: true, deleted: false });
  assert.deepEqual(nextIdentityState('account.deleted', { blocked: true, deleted: false }), {
    blocked: true,
    deleted: true,
  });
  assert.deepEqual(nextIdentityState('account.unblocked', { blocked: true, deleted: false }), {
    blocked: false,
    deleted: false,
  });
  assert.deepEqual(nextIdentityState('account.unblocked', { blocked: true, deleted: true }), {
    blocked: true,
    deleted: true,
  });
  assert.deepEqual(nextIdentityState('account.restored', { blocked: true, deleted: true }), {
    blocked: false,
    deleted: false,
  });
});
