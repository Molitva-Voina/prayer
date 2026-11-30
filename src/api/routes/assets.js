const express = require('express');
const settings = require('../../config/settings');
const asyncHandler = require('../../utils/async-handler');
const { assetService } = require('../../services/asset-service');
const { multipartFile } = require('../../middleware/multipart');
const { requireAuth } = require('../../middleware/auth');
const { send } = require('../controllers/respond');
const { publicReadRateLimits } = require('../../middleware/public-read-rate-limit');

const router = express.Router();
router.post(
  '/upload-sessions',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await assetService.createUploadSession(req.body, req.auth))),
);
router.post(
  '/upload-sessions/:uploadSessionId/complete',
  requireAuth,
  asyncHandler(async (req, res) =>
    send(req, res, await assetService.completeUploadSession(req.params.uploadSessionId, req.auth)),
  ),
);
if (settings.runtime.legacyDirectAssetUploadEnabled) {
  router.post(
    '/',
    requireAuth,
    multipartFile({ limit: settings.runtime.assetLimitBytes }),
    asyncHandler(async (req, res) =>
      send(req, res, await assetService.upload(req.file, req.auth, req.headers['idempotency-key'])),
    ),
  );
}
router.get(
  '/:assetId/url',
  ...publicReadRateLimits,
  asyncHandler(async (req, res) => send(req, res, await assetService.url(req.params.assetId, req.auth))),
);
module.exports = router;
