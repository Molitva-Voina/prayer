const settings = require('../../config/settings');
const { errors } = require('../../errors/app-error');
const { requestJson } = require('../http-client');

async function validate(text) {
  let result;
  try {
    result = await requestJson(settings.integrations.nameValidatorBaseUrl, '/internal/v1/names/validate', {
      method: 'POST',
      body: { text },
      timeoutMs: settings.integrations.nameValidatorTimeoutMs,
    });
  } catch (error) {
    if (error.statusCode === 503) {
      throw errors.unavailable('NAME_VALIDATION_UNAVAILABLE', 'Проверка имени временно недоступна');
    }
    throw error;
  }

  if (!result?.valid || result.normalized !== text) {
    throw errors.unprocessable(
      'NAME_ONLY_REQUIRED',
      'Укажите только имя одного человека — без просьб, символов и комментариев',
      [{ field: 'text', message: result?.reason || 'Введённый текст не распознан как имя' }],
    );
  }
  return result.normalized;
}

module.exports = { nameValidator: { validate } };
