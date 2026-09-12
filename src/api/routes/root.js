const express = require('express');
const asyncHandler = require('../../utils/async-handler');
const { prayerService: s } = require('../../services/prayer-service');
const { send, paged } = require('../controllers/respond');
const { requireAuth } = require('../../middleware/auth');
const { databaseRateLimit } = require('../../middleware/rate-limit');
const settings = require('../../config/settings');

const router = express.Router();
router.post(
  '/invitations/redeem',
  requireAuth,
  databaseRateLimit({
    name: 'invite-redeem-user',
    limit: settings.rateLimits.redeemUserPerMinute,
    windowSeconds: 60,
    key: (req) => req.auth?.userId,
  }),
  databaseRateLimit({
    name: 'invite-redeem-ip',
    limit: settings.rateLimits.redeemIpPerMinute,
    windowSeconds: 60,
    key: (req) => req.ip,
  }),
  asyncHandler(async (req, res) => send(req, res, await s.redeem(req.body, req.auth))),
);
router.get(
  '/reports/mine',
  requireAuth,
  asyncHandler(async (req, res) => paged(req, res, await s.myReports(req.query, req.auth))),
);
module.exports = router;
