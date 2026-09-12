const test = require('node:test');
const assert = require('node:assert/strict');
const v = require('../src/utils/validation');
const { stableJson, verifyHmac } = require('../src/utils/crypto');
const crypto = require('node:crypto');

test('HTTP bigint validation never converts IDs through Number', () => {
  assert.equal(v.id('9223372036854775807'), 9223372036854775807n);
  assert.throws(() => v.id('9223372036854775808'), /Некорректный запрос/);
  assert.throws(() => v.id(42), /Некорректный запрос/);
});
test('stable request hashing input is key-order independent', () => {
  assert.equal(stableJson({ b: 2, a: { d: 4, c: 3 } }), stableJson({ a: { c: 3, d: 4 }, b: 2 }));
});
test('callback HMAC includes timestamp and rejects replay window', () => {
  const raw = Buffer.from('{"ok":true}');
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto.createHmac('sha256', 'secret').update(`${timestamp}.`).update(raw).digest('hex');
  assert.equal(verifyHmac(raw, signature, timestamp, 'secret', 300), true);
  assert.equal(verifyHmac(raw, signature, String(Number(timestamp) - 1000), 'secret', 300), false);
});
