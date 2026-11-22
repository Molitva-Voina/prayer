const pino = require('pino');
const pinoHttp = require('pino-http');
const settings = require('./settings');

const logger = pino({
  level: settings.api.logger.level,
  base: {
    service: settings.api.serviceName,
    environment: settings.api.nodeEnv,
    version: settings.api.version,
  },
  redact: {
    paths: settings.api.logger.paths,
    censor: settings.api.logger.censor,
  },
  serializers: {
    err: (error) => ({
      type: String(error?.name ?? 'Error').slice(0, 64),
      code: /^[A-Z][A-Z0-9_]{0,63}$/.test(String(error?.code ?? '')) ? error.code : undefined,
      statusCode: Number.isInteger(error?.statusCode) ? error.statusCode : undefined,
    }),
  },
});

const requestLogger = pinoHttp({
  logger,
  autoLogging: {
    ignore: (req) => ['/health', '/ready'].includes(req.url?.split('?')[0]),
  },
  genReqId: (req) => req.id,
  serializers: {
    req: (req) => ({
      id: req.id,
      method: req.method,
      path: req.url?.split('?')[0],
    }),
    res: (res) => ({ statusCode: res.statusCode }),
  },
});

module.exports = { logger, requestLogger };
