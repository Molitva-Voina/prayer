const settings = require('../config/settings');
const { errors } = require('../errors/app-error');
const { requestJson } = require('../integrations/http-client');

async function optionalGuestChallenge(req, _res, next) {
  if (!settings.integrations.guestChallengeUrl) return next();
  try {
    const proof = req.headers['x-guest-challenge'];
    if (typeof proof !== 'string' || proof.length < 10 || proof.length > 4096) {
      throw errors.forbidden('GUEST_CHALLENGE_REQUIRED', 'Требуется подтверждение гостевого доступа');
    }
    const result = await requestJson(
      settings.integrations.guestChallengeUrl,
      settings.integrations.guestChallengePath,
      {
        method: 'POST',
        token: settings.integrations.guestChallengeToken,
        body: { proof, sessionId: String(req.params.sessionId) },
        timeoutMs: settings.integrations.timeoutMs,
      },
    );
    if (!result?.valid) throw errors.forbidden('GUEST_CHALLENGE_FAILED', 'Подтверждение гостевого доступа не пройдено');
    return next();
  } catch (error) {
    return next(error);
  }
}

module.exports = { optionalGuestChallenge };
