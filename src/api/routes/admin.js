const express = require('express');
const asyncHandler = require('../../utils/async-handler');
const { moderationService: m } = require('../../services/moderation-service');
const { prayerService: s } = require('../../services/prayer-service');
const { send, paged, empty } = require('../controllers/respond');

const router = express.Router();
router.get(
  '/sessions',
  asyncHandler(async (req, res) => paged(req, res, await m.adminSessions(req.query, req.auth))),
);
router.post(
  '/sessions/:sessionId/cancel',
  asyncHandler(async (req, res) => send(req, res, await s.cancel(req.params.sessionId, req.body, req.auth, true))),
);
router.post(
  '/sessions/:sessionId/finish',
  asyncHandler(async (req, res) => send(req, res, await s.finish(req.params.sessionId, req.body, req.auth, true))),
);
router.delete(
  '/sessions/:sessionId',
  asyncHandler(async (req, res) => {
    await s.removeSession(req.params.sessionId, req.body, req.auth, true);
    return empty(req, res);
  }),
);
router.get(
  '/sessions/:sessionId/audit',
  asyncHandler(async (req, res) => paged(req, res, await m.audit(req.params.sessionId, req.query, req.auth))),
);
router.get(
  '/media-jobs',
  asyncHandler(async (req, res) => paged(req, res, await m.mediaJobs(req.query, req.auth))),
);
router.post(
  '/media-jobs/:jobId/retry',
  asyncHandler(async (req, res) =>
    send(req, res, await m.retryMedia(req.params.jobId, req.body, req.auth, req.headers['idempotency-key'])),
  ),
);
router.get(
  '/outbox',
  asyncHandler(async (req, res) => paged(req, res, await m.outbox(req.query, req.auth))),
);
router.post(
  '/outbox/:eventId/retry',
  asyncHandler(async (req, res) =>
    send(req, res, await m.retryOutbox(req.params.eventId, req.body, req.auth, req.headers['idempotency-key'])),
  ),
);
router.post(
  '/sessions/:sessionId/media/reconcile',
  asyncHandler(async (req, res) =>
    send(req, res, await m.reconcile(req.params.sessionId, req.body, req.auth, req.headers['idempotency-key'])),
  ),
);
module.exports = router;
