const express = require('express');
const asyncHandler = require('../../utils/async-handler');
const { prayerService: s } = require('../../services/prayer-service');
const { moderationService } = require('../../services/moderation-service');
const { assetService } = require('../../services/asset-service');
const { send, paged, empty } = require('../controllers/respond');
const { requireAuth } = require('../../middleware/auth');
const { databaseRateLimit } = require('../../middleware/rate-limit');
const { subscribe } = require('../../realtime/sse');
const settings = require('../../config/settings');
const { guestService } = require('../../services/guest-service');
const { sha256 } = require('../../utils/crypto');
const { optionalGuestChallenge } = require('../../middleware/guest-challenge');
const guestMetrics = require('../../middleware/guest-metrics');
const { publicReadRateLimits } = require('../../middleware/public-read-rate-limit');
const { inAppNotificationService } = require('../../services/in-app-notification-service');

const router = express.Router();
const userKey = (req) => req.auth?.userId;
const sessionUserKey = (req) => `${req.auth?.userId}:${req.params.sessionId}`;
const createLimit = databaseRateLimit({
  name: 'session-create',
  limit: settings.rateLimits.sessionsPerHour,
  windowSeconds: 3600,
  key: userKey,
});
const messageLimit = databaseRateLimit({
  name: 'message',
  limit: settings.rateLimits.messagesPerMinute,
  windowSeconds: 60,
  key: sessionUserKey,
});
const mediaLimit = databaseRateLimit({
  name: 'media-token',
  limit: settings.rateLimits.mediaTokenPerMinute,
  windowSeconds: 60,
  key: sessionUserKey,
});
const reportLimit = databaseRateLimit({
  name: 'report',
  limit: settings.rateLimits.reportsPerHour,
  windowSeconds: 3600,
  key: sessionUserKey,
});
const heartbeatLimit = databaseRateLimit({
  name: 'heartbeat',
  limit: settings.rateLimits.heartbeatsPerMinute,
  windowSeconds: 60,
  key: sessionUserKey,
});
const guestIpKey = (req) => `${req.params.sessionId}:${req.ip}`;
const guestTokenKey = (req) => {
  const token = req.headers['x-guest-token'];
  return typeof token === 'string' ? `${req.params.sessionId}:${sha256(token)}` : null;
};
const guestAdmissionLimit = databaseRateLimit({
  name: 'guest-admission',
  limit: settings.rateLimits.guestAdmissionsPerMinute,
  windowSeconds: 60,
  key: guestIpKey,
  onRejected: () => guestMetrics.admission('rate_limited'),
});
const guestConnectionLimit = databaseRateLimit({
  name: 'guest-connection',
  limit: settings.rateLimits.guestConnectionsPerMinute,
  windowSeconds: 60,
  key: guestTokenKey,
  onRejected: () => guestMetrics.admission('rate_limited'),
});
const guestHeartbeatLimit = databaseRateLimit({
  name: 'guest-heartbeat',
  limit: settings.rateLimits.guestHeartbeatsPerMinute,
  windowSeconds: 60,
  key: guestTokenKey,
});
const guestMediaLimit = databaseRateLimit({
  name: 'guest-media-token',
  limit: settings.rateLimits.guestMediaTokensPerMinute,
  windowSeconds: 60,
  key: guestTokenKey,
});

router.get(
  '/',
  ...publicReadRateLimits,
  asyncHandler(async (req, res) => paged(req, res, await s.listSessions(req.query, req.auth))),
);
router.get(
  '/popular-prayers',
  ...publicReadRateLimits,
  asyncHandler(async (req, res) => send(req, res, await s.popularPrayers())),
);
router.get(
  '/mine',
  requireAuth,
  asyncHandler(async (req, res) => paged(req, res, await s.mine(req.query, req.auth))),
);
router.get(
  '/reviewers',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.listReviewers(req.query, req.auth))),
);
router.get(
  '/notifications/inbox',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await inAppNotificationService.list(req.query, req.auth))),
);
router.post(
  '/notifications/read-all',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await inAppNotificationService.markAllRead(req.auth))),
);
router.post(
  '/notifications/:notificationId/read',
  requireAuth,
  asyncHandler(async (req, res) =>
    send(req, res, await inAppNotificationService.markRead(req.params.notificationId, req.auth)),
  ),
);
router.get(
  '/:sessionId',
  ...publicReadRateLimits,
  asyncHandler(async (req, res) => send(req, res, await s.getSession(req.params.sessionId, req.auth))),
);
router.post(
  '/',
  requireAuth,
  createLimit,
  asyncHandler(async (req, res) =>
    send(req, res, await s.createSession(req.body, req.auth, req.headers['idempotency-key'])),
  ),
);
router.patch(
  '/:sessionId',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.updateSession(req.params.sessionId, req.body, req.auth))),
);
router.post(
  '/:sessionId/schedule',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.schedule(req.params.sessionId, req.body, req.auth))),
);
router.post(
  '/:sessionId/unschedule',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.unschedule(req.params.sessionId, req.body, req.auth))),
);
router.post(
  '/:sessionId/start',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.start(req.params.sessionId, req.body, req.auth))),
);
router.post(
  '/:sessionId/finish',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.finish(req.params.sessionId, req.body, req.auth))),
);
router.post(
  '/:sessionId/cancel',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.cancel(req.params.sessionId, req.body, req.auth))),
);
router.delete(
  '/:sessionId',
  requireAuth,
  asyncHandler(async (req, res) => {
    await s.removeSession(req.params.sessionId, req.body, req.auth);
    return empty(req, res);
  }),
);
router.put(
  '/:sessionId/cover',
  requireAuth,
  asyncHandler(async (req, res) =>
    send(req, res, await assetService.setCover(req.params.sessionId, req.body, req.auth)),
  ),
);
router.delete(
  '/:sessionId/cover',
  requireAuth,
  asyncHandler(async (req, res) =>
    send(req, res, await assetService.removeCover(req.params.sessionId, req.body, req.auth)),
  ),
);
router.put(
  '/:sessionId/interest',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.setInterest(req.params.sessionId, req.auth, true))),
);
router.delete(
  '/:sessionId/interest',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.setInterest(req.params.sessionId, req.auth, false))),
);
router.post(
  '/:sessionId/join',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.join(req.params.sessionId, req.auth))),
);
router.post(
  '/:sessionId/leave',
  requireAuth,
  asyncHandler(async (req, res) => {
    await s.leave(req.params.sessionId, req.auth);
    return empty(req, res);
  }),
);
router.get(
  '/:sessionId/invitations',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.listInvitations(req.params.sessionId, req.auth))),
);
router.post(
  '/:sessionId/invitations',
  requireAuth,
  asyncHandler(async (req, res) =>
    send(req, res, await s.createInvitation(req.params.sessionId, req.body, req.auth, req.headers['idempotency-key'])),
  ),
);
router.delete(
  '/:sessionId/invitations/:invitationId',
  requireAuth,
  asyncHandler(async (req, res) => {
    await s.revokeInvitation(req.params.sessionId, req.params.invitationId, req.auth);
    return empty(req, res);
  }),
);
router.get(
  '/:sessionId/members',
  requireAuth,
  asyncHandler(async (req, res) => paged(req, res, await s.listMembers(req.params.sessionId, req.query, req.auth))),
);
router.put(
  '/:sessionId/members/:userId/voice-role',
  requireAuth,
  asyncHandler(async (req, res) =>
    send(
      req,
      res,
      await moderationService.changeMember(req.params.sessionId, req.params.userId, req.body, req.auth, 'voice'),
    ),
  ),
);
router.post(
  '/:sessionId/connections',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.createConnection(req.params.sessionId, req.auth), 201)),
);
router.put(
  '/:sessionId/connections/:connectionId/heartbeat',
  requireAuth,
  heartbeatLimit,
  asyncHandler(async (req, res) =>
    send(req, res, await s.heartbeat(req.params.sessionId, req.params.connectionId, req.auth)),
  ),
);
router.delete(
  '/:sessionId/connections/:connectionId',
  requireAuth,
  asyncHandler(async (req, res) => {
    await s.closeConnection(req.params.sessionId, req.params.connectionId, req.auth);
    return empty(req, res);
  }),
);
router.post(
  '/:sessionId/connections/:connectionId/media-token',
  requireAuth,
  mediaLimit,
  asyncHandler(async (req, res) =>
    send(req, res, await s.mediaToken(req.params.sessionId, req.params.connectionId, req.auth)),
  ),
);
router.post(
  '/:sessionId/guest-access',
  guestAdmissionLimit,
  optionalGuestChallenge,
  asyncHandler(async (req, res) =>
    send(req, res, await guestService.issueAdmission(req.params.sessionId, req.auth, req.body ?? {}), 201),
  ),
);
router.post(
  '/:sessionId/guest-connections',
  guestConnectionLimit,
  asyncHandler(async (req, res) =>
    send(
      req,
      res,
      await guestService.createConnection(req.params.sessionId, guestService.token(req, { admissionAttempt: true })),
      201,
    ),
  ),
);
router.put(
  '/:sessionId/guest-connections/:connectionId/heartbeat',
  guestHeartbeatLimit,
  asyncHandler(async (req, res) =>
    send(
      req,
      res,
      await guestService.heartbeat(
        req.params.sessionId,
        req.params.connectionId,
        guestService.token(req),
        req.body ?? {},
      ),
    ),
  ),
);
router.delete(
  '/:sessionId/guest-connections/:connectionId',
  asyncHandler(async (req, res) => {
    await guestService.closeConnection(req.params.sessionId, req.params.connectionId, guestService.token(req));
    return empty(req, res);
  }),
);
router.post(
  '/:sessionId/guest-connections/:connectionId/media-token',
  guestMediaLimit,
  asyncHandler(async (req, res) =>
    send(
      req,
      res,
      await guestService.mediaToken(
        req.params.sessionId,
        req.params.connectionId,
        guestService.token(req),
        req.body ?? {},
      ),
    ),
  ),
);
router.delete(
  '/:sessionId/guest-admissions/:admissionId',
  requireAuth,
  asyncHandler(async (req, res) => {
    await guestService.revokeAdmission(req.params.sessionId, req.params.admissionId, req.body, req.auth);
    return empty(req, res);
  }),
);
router.get(
  '/:sessionId/guest-admissions',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await guestService.listAdmissions(req.params.sessionId, req.auth))),
);
router.get(
  '/:sessionId/approval',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.getApproval(req.params.sessionId, req.auth))),
);
router.post(
  '/:sessionId/approval/submit',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.submitApproval(req.params.sessionId, req.body, req.auth))),
);
router.get(
  '/:sessionId/messages',
  asyncHandler(async (req, res) => paged(req, res, await s.listMessages(req.params.sessionId, req.query, req.auth))),
);
router.post(
  '/:sessionId/messages',
  requireAuth,
  messageLimit,
  asyncHandler(async (req, res) => send(req, res, await s.createMessage(req.params.sessionId, req.body, req.auth))),
);
router.post(
  '/:sessionId/speaker-requests',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.createSpeakerRequest(req.params.sessionId, req.auth))),
);
router.get(
  '/:sessionId/speaker-requests/mine',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.mySpeakerRequests(req.params.sessionId, req.auth))),
);
router.post(
  '/:sessionId/speaker-requests/:requestId/cancel',
  requireAuth,
  asyncHandler(async (req, res) =>
    send(req, res, await s.cancelSpeakerRequest(req.params.sessionId, req.params.requestId, req.auth)),
  ),
);
router.post(
  '/:sessionId/reports',
  requireAuth,
  reportLimit,
  asyncHandler(async (req, res) =>
    send(req, res, await s.createReport(req.params.sessionId, req.body, req.auth, req.headers['idempotency-key'])),
  ),
);
router.get(
  '/:sessionId/media-jobs',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.listMediaJobs(req.params.sessionId, req.auth))),
);
router.get(
  '/:sessionId/media-jobs/:jobId/playback',
  requireAuth,
  asyncHandler(async (req, res) => send(req, res, await s.playback(req.params.sessionId, req.params.jobId, req.auth))),
);
router.get(
  '/:sessionId/media-jobs/:jobId/transcription',
  requireAuth,
  asyncHandler(async (req, res) =>
    send(req, res, await s.transcription(req.params.sessionId, req.params.jobId, req.auth)),
  ),
);
router.get('/:sessionId/events', subscribe);

module.exports = router;
