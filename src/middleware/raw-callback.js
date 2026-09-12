const express = require('express');
const crypto = require('node:crypto');
const settings = require('../config/settings');
const { errors } = require('../errors/app-error');
const { verifyHmac } = require('../utils/crypto');

function signedCallback(secret, limit = settings.api.mediaCallbackLimit) {
  const raw = express.raw({ type: 'application/json', limit });
  return [
    raw,
    (req, _res, next) => {
      const timestamp = req.headers['x-callback-timestamp'];
      const signature = req.headers['x-callback-signature'];
      if (
        !Buffer.isBuffer(req.body) ||
        !verifyHmac(req.body, signature, timestamp, secret, settings.callbacks.maxSkewSeconds)
      ) {
        return next(errors.unauthorized('CALLBACK_SIGNATURE_INVALID', 'Неверная подпись callback'));
      }
      req.rawBody = req.body;
      try {
        req.body = JSON.parse(req.rawBody.toString('utf8'));
      } catch {
        return next(errors.badRequest('JSON_INVALID', 'Некорректный JSON'));
      }
      return next();
    },
  ];
}

function legacyPasswordCallback(secret, limit = settings.api.mediaCallbackLimit) {
  return [
    express.json({ type: 'application/json', limit }),
    (req, _res, next) => {
      const supplied = typeof req.body?.pass === 'string' ? Buffer.from(req.body.pass) : Buffer.alloc(0);
      const expected = Buffer.from(secret ?? '');
      if (!expected.length || supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) {
        return next(errors.unauthorized('CALLBACK_PASSWORD_INVALID', 'Неверный пароль callback'));
      }
      return next();
    },
  ];
}

module.exports = { signedCallback, legacyPasswordCallback };
