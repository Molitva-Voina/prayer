const { errors } = require('../errors/app-error');

const LINK_PATTERN = /(?:https?:\/\/|www\.)[^\s<]+|(?:[\wа-яё-]+\.)+(?:ru|рф|com|net|org|io|me)(?:\/[^\s<]*)?/giu;
const PROFANITY_PATTERN = /\b(?:бля(?:дь|т|ха)?|хуй|хуя|хуе|пизд|еб(?:ать|ан|уч)|ёб|сука|мудак)\w*\b/iu;

function moderateUserText(value, field = 'text') {
  if (typeof value !== 'string') return value;
  if (PROFANITY_PATTERN.test(value)) {
    throw errors.unprocessable('PROFANITY_FORBIDDEN', `Поле ${field} содержит недопустимую лексику`);
  }
  return value.replace(LINK_PATTERN, '[ССЫЛКИ ЗАПРЕЩЕНЫ]');
}

module.exports = { moderateUserText };
