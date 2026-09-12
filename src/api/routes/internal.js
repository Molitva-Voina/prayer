const express = require('express');
const settings = require('../../config/settings');
const asyncHandler = require('../../utils/async-handler');
const { signedCallback, legacyPasswordCallback } = require('../../middleware/raw-callback');
const { callbackService } = require('../../services/callback-service');
const { send } = require('../controllers/respond');

const router = express.Router();
router.post(
  '/media/record',
  ...legacyPasswordCallback(settings.callbacks.mediaSecret),
  asyncHandler(async (req, res) => res.json(await callbackService.legacyMediaRecord(req.body))),
);
if (settings.callbacks.transcriptionSecret) {
  router.post(
    '/transcription/result',
    ...legacyPasswordCallback(settings.callbacks.transcriptionSecret, settings.api.transcriptionCallbackLimit),
    asyncHandler(async (req, res) => res.json(await callbackService.legacyTranscriptionResult(req.body))),
  );
}
router.post(
  '/media/:provider/events',
  ...signedCallback(settings.callbacks.mediaSecret),
  asyncHandler(async (req, res) => send(req, res, await callbackService.media(req.params.provider, req.body))),
);
if (settings.runtime.legacyIdentityEventsEnabled) {
  router.post(
    '/identity/events',
    ...signedCallback(settings.callbacks.identitySecret),
    asyncHandler(async (req, res) => send(req, res, await callbackService.identity(req.body))),
  );
}
module.exports = router;
