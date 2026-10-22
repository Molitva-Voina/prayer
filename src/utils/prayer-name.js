const { errors } = require('../errors/app-error');

const MAX_NAME_LENGTH = 120;
const NAME_PATTERN = /^\p{L}+(?:[-'’]\p{L}+)*(?: \p{L}+(?:[-'’]\p{L}+)*){0,3}$/u;
const NON_NAME_WORDS = new Set([
  'болен',
  'болеет',
  'больна',
  'выздоровление',
  'за',
  'здравие',
  'здравии',
  'и',
  'исцеление',
  'молитесь',
  'молитва',
  'об',
  'пожалуйста',
  'помолитесь',
  'помолиться',
  'про',
  'упокоение',
  'упокоении',
]);

function normalizePrayerName(value) {
  if (typeof value !== 'string') return '';
  return value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
}

function validatePrayerNameShape(value) {
  const normalized = normalizePrayerName(value);
  const words = normalized.toLocaleLowerCase('ru-RU').split(' ');
  if (
    !normalized ||
    [...normalized].length > MAX_NAME_LENGTH ||
    !NAME_PATTERN.test(normalized) ||
    words.some((word) => NON_NAME_WORDS.has(word))
  ) {
    throw errors.unprocessable(
      'NAME_ONLY_REQUIRED',
      'Укажите только имя одного человека — без просьб, символов и комментариев',
      [{ field: 'text', message: 'Допустимы имя, отчество и фамилия' }],
    );
  }
  return normalized;
}

module.exports = { MAX_NAME_LENGTH, normalizePrayerName, validatePrayerNameShape };
