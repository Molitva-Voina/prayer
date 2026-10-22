const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizePrayerName, validatePrayerNameShape } = require('../src/utils/prayer-name');

test('prayer name normalization collapses whitespace', () => {
  assert.equal(normalizePrayerName('  Иван   Петров  '), 'Иван Петров');
});

test('prayer name shape accepts a single personal name', () => {
  assert.equal(validatePrayerNameShape('Анна-Мария Петрова'), 'Анна-Мария Петрова');
  assert.equal(validatePrayerNameShape("Д'Артаньян"), "Д'Артаньян");
});

test('prayer name shape rejects comments and symbols before the external validator', () => {
  for (const value of ['Natasha&', 'Помолитесь за Ивана', 'Иван, выздоравливай', 'Иван и Петр', '🙏 Иван']) {
    assert.throws(
      () => validatePrayerNameShape(value),
      (error) => {
        assert.equal(error.statusCode, 422);
        assert.equal(error.code, 'NAME_ONLY_REQUIRED');
        return true;
      },
    );
  }
});
