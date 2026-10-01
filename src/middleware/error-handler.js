const { AppError } = require('../errors/app-error');
const { recordDatabaseError } = require('./metrics');

const notFoundHandler = (_req, _res, next) => {
  next(new AppError(404, 'RESOURCE_NOT_FOUND', 'Маршрут не найден'));
};

const errorHandler = (err, req, res, _next) => {
  if (res.headersSent) return;

  res.vary('Authorization');
  res.set('Cache-Control', 'private, no-store');

  let safe = err;
  const prismaFailure = /^P\d{4}$/.test(String(err?.code ?? ''));
  const databaseFailure = prismaFailure && !['P2002', 'P2003', 'P2004', 'P2010', 'P2025', 'P2034'].includes(err.code);
  if (databaseFailure) recordDatabaseError();
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    safe = new AppError(400, 'JSON_INVALID', 'Некорректный JSON');
  } else if (err?.type === 'entity.too.large') {
    safe = new AppError(413, 'PAYLOAD_TOO_LARGE', 'Слишком большой запрос');
  } else if (err?.code === 'P2002') {
    safe = new AppError(409, 'RESOURCE_CONFLICT', 'Ресурс уже существует');
  } else if (err?.code === 'P2025') {
    safe = new AppError(404, 'RESOURCE_NOT_FOUND', 'Ресурс не найден');
  } else if (err?.code === 'P2003') {
    safe = new AppError(409, 'STATE_CONFLICT', 'Связанный ресурс не существует');
  } else if (['P2004', 'P2010', 'P2034'].includes(err?.code)) {
    safe = new AppError(409, 'STATE_CONFLICT', 'Операция противоречит текущему состоянию');
  } else if (prismaFailure) {
    safe = new AppError(503, 'DATABASE_UNAVAILABLE', 'База данных временно недоступна');
  } else if (
    !(err instanceof AppError) &&
    Number.isInteger(err.statusCode) &&
    err.statusCode >= 400 &&
    err.statusCode < 500
  ) {
    safe = new AppError(err.statusCode, err.code ?? 'VALIDATION_FAILED', err.message ?? 'Запрос отклонён');
  } else if (!(err instanceof AppError)) {
    safe = new AppError(500, 'INTERNAL_ERROR', 'Внутренняя ошибка');
  }
  if (safe.code === 'DATABASE_UNAVAILABLE' && !databaseFailure) {
    recordDatabaseError();
  }

  const log = safe.statusCode >= 500 ? req.log?.error.bind(req.log) : req.log?.warn.bind(req.log);
  log?.(
    {
      errorType: String(err?.name ?? 'Error').slice(0, 64),
      errorCode: /^P\d{4}$/.test(String(err?.code ?? '')) ? err.code : undefined,
      code: safe.code,
      dependency: typeof err?.dependency === 'string' ? err.dependency.slice(0, 64) : undefined,
      dependencyCause: typeof err?.dependencyCause === 'string' ? err.dependencyCause.slice(0, 64) : undefined,
      dependencyStatus: Number.isInteger(err?.dependencyStatus) ? err.dependencyStatus : undefined,
      dependencyRequestId:
        typeof err?.dependencyRequestId === 'string' ? err.dependencyRequestId.slice(0, 128) : undefined,
      requestId: req.id,
    },
    'Request failed',
  );

  res.status(safe.statusCode).json({
    error: {
      code: safe.code,
      message: safe.message,
      details: safe.details ?? [],
      requestId: req.id,
    },
  });
};

module.exports = { notFoundHandler, errorHandler };
