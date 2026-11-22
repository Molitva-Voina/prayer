const express = require('express');
const asyncHandler = require('../../utils/async-handler');
const { moderationService: m } = require('../../services/moderation-service');
const { prayerService: s } = require('../../services/prayer-service');
const { send, paged } = require('../controllers/respond');

const router = express.Router();
router.get(
  '/approvals',
  asyncHandler(async (req, res) => paged(req, res, await m.approvalQueue(req.query, req.auth))),
);
router.get(
  '/sessions/:sessionId',
  asyncHandler(async (req, res) => send(req, res, await m.reviewSession(req.params.sessionId, req.auth))),
);
router.put(
  '/sessions/:sessionId/approval/assignee',
  asyncHandler(async (req, res) => send(req, res, await m.assign(req.params.sessionId, req.body, req.auth))),
);
router.post(
  '/sessions/:sessionId/approval/approve',
  asyncHandler(async (req, res) =>
    send(req, res, await m.decide(req.params.sessionId, req.body, req.auth, 'APPROVED')),
  ),
);
router.post(
  '/sessions/:sessionId/approval/reject',
  asyncHandler(async (req, res) =>
    send(req, res, await m.decide(req.params.sessionId, req.body, req.auth, 'REJECTED')),
  ),
);
router.post(
  '/sessions/:sessionId/approval/revoke',
  asyncHandler(async (req, res) => send(req, res, await m.decide(req.params.sessionId, req.body, req.auth, 'REVOKED'))),
);
router.get(
  '/sessions/:sessionId/messages',
  asyncHandler(async (req, res) =>
    paged(req, res, await s.listMessages(req.params.sessionId, req.query, req.auth, true)),
  ),
);
router.patch(
  '/sessions/:sessionId/messages/:messageId',
  asyncHandler(async (req, res) =>
    send(req, res, await m.moderateMessage(req.params.sessionId, req.params.messageId, req.body, req.auth)),
  ),
);
router.patch(
  '/sessions/:sessionId/chat-settings',
  asyncHandler(async (req, res) =>
    send(req, res, await m.updateChatSettings(req.params.sessionId, req.body, req.auth)),
  ),
);
router.put(
  '/sessions/:sessionId/members/:userId/ban',
  asyncHandler(async (req, res) =>
    send(req, res, await m.changeMember(req.params.sessionId, req.params.userId, req.body, req.auth, 'ban')),
  ),
);
router.delete(
  '/sessions/:sessionId/members/:userId/ban',
  asyncHandler(async (req, res) =>
    send(req, res, await m.changeMember(req.params.sessionId, req.params.userId, req.body, req.auth, 'unban')),
  ),
);
router.put(
  '/sessions/:sessionId/members/:userId/voice-role',
  asyncHandler(async (req, res) =>
    send(req, res, await m.changeMember(req.params.sessionId, req.params.userId, req.body, req.auth, 'voice')),
  ),
);
router.put(
  '/sessions/:sessionId/members/:userId/role',
  asyncHandler(async (req, res) =>
    send(req, res, await m.changeMember(req.params.sessionId, req.params.userId, req.body, req.auth, 'role')),
  ),
);
router.get(
  '/sessions/:sessionId/speaker-requests',
  asyncHandler(async (req, res) => paged(req, res, await m.speakerQueue(req.params.sessionId, req.query, req.auth))),
);
router.post(
  '/sessions/:sessionId/speaker-requests/:requestId/approve',
  asyncHandler(async (req, res) =>
    send(req, res, await m.decideSpeaker(req.params.sessionId, req.params.requestId, req.body, req.auth, true)),
  ),
);
router.post(
  '/sessions/:sessionId/speaker-requests/:requestId/reject',
  asyncHandler(async (req, res) =>
    send(req, res, await m.decideSpeaker(req.params.sessionId, req.params.requestId, req.body, req.auth, false)),
  ),
);
router.get(
  '/reports',
  asyncHandler(async (req, res) => paged(req, res, await m.reports(req.query, req.auth))),
);
router.get(
  '/reports/:reportId',
  asyncHandler(async (req, res) => send(req, res, await m.report(req.params.reportId, req.auth))),
);
router.put(
  '/reports/:reportId/assignee',
  asyncHandler(async (req, res) => send(req, res, await m.assignReport(req.params.reportId, req.body, req.auth))),
);
router.post(
  '/reports/:reportId/resolve',
  asyncHandler(async (req, res) =>
    send(req, res, await m.decideReport(req.params.reportId, req.body, req.auth, false)),
  ),
);
router.post(
  '/reports/:reportId/dismiss',
  asyncHandler(async (req, res) => send(req, res, await m.decideReport(req.params.reportId, req.body, req.auth, true))),
);
module.exports = router;
