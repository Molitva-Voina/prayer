const test = require('node:test');
const assert = require('node:assert/strict');
const { encryptInvitationToken, decryptInvitationToken } = require('../src/utils/invitation-token');

test('session invite token is recoverable for the repeated PHP copy-link flow', () => {
  const token = 'permanent-legacy-session-token';
  const encrypted = encryptInvitationToken(token);
  assert.notEqual(encrypted, token);
  assert.equal(encrypted.includes(token), false);
  assert.equal(decryptInvitationToken(encrypted), token);
});

test('session invite ciphertext is authenticated', () => {
  const encrypted = encryptInvitationToken('permanent-legacy-session-token');
  assert.throws(() => decryptInvitationToken(`${encrypted.slice(0, -1)}x`));
});
