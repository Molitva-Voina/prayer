class AppError extends Error {
  constructor(statusCode, code, message, details = []) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

const errors = {
  badRequest: (code = 'VALIDATION_FAILED', message = 'Некорректный запрос', details) =>
    new AppError(400, code, message, details),
  unprocessable: (code = 'UNPROCESSABLE_ENTITY', message = 'Данные не прошли проверку', details) =>
    new AppError(422, code, message, details),
  unauthorized: (code = 'AUTH_REQUIRED', message = 'Требуется авторизация') => new AppError(401, code, message),
  forbidden: (code = 'ACCESS_DENIED', message = 'Недостаточно прав') => new AppError(403, code, message),
  payloadTooLarge: () => new AppError(413, 'PAYLOAD_TOO_LARGE', 'Слишком большой запрос'),
  unsupportedMedia: () => new AppError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Неподдерживаемый тип файла'),
  notFound: (code = 'RESOURCE_NOT_FOUND', message = 'Ресурс не найден') => new AppError(404, code, message),
  conflict: (code = 'RESOURCE_CONFLICT', message = 'Конфликт состояния') => new AppError(409, code, message),
  tooMany: (code = 'RATE_LIMIT_EXCEEDED', message = 'Слишком много запросов') => new AppError(429, code, message),
  unavailable: (code = 'DEPENDENCY_UNAVAILABLE', message = 'Сервис временно недоступен') =>
    new AppError(503, code, message),
};

module.exports = { AppError, errors };
