const {
  enumMap,
  LEGACY_SESSION_DURATION_MS,
  shouldPrepareImmediately,
  lockSession,
  assertRevision,
  assertRequest,
  assertSessionCreator,
  assertLegacySessionType,
} = require('./session-rules');
const sessionApproval = require('./session-approval');
const {
  approvalWaivedForCreator,
  creatorAutoApproved,
  explicitApprovalRequired,
  approvalRequiredForSession,
  autoApprove,
} = sessionApproval;
const { mayUseCustomPrayerText, normalizeSessionBody } = require('./session-input');

const sessionQueries = require('./session-queries');
const sessionCreation = require('./session-creation');
const sessionLifecycle = require('./session-lifecycle');
const sessionMembers = require('./session-members');
const sessionInvitations = require('./session-invitations');
const sessionConnections = require('./session-connections');
const sessionMessages = require('./session-messages');

class PrayerService {
  listReviewers(query, auth) {
    return sessionQueries.listReviewers(query, auth);
  }
  listSessions(query, auth) {
    return sessionQueries.listSessions(query, auth);
  }
  mine(query, auth) {
    return sessionQueries.mine(query, auth);
  }
  getSession(sessionIdValue, auth) {
    return sessionQueries.getSession(sessionIdValue, auth);
  }
  createSession(body, auth, key) {
    return sessionCreation.createSession(body, auth, key);
  }
  updateSession(sessionIdValue, body, auth) {
    return sessionLifecycle.updateSession(sessionIdValue, body, auth);
  }
  schedule(sessionIdValue, body, auth) {
    return sessionLifecycle.schedule(sessionIdValue, body, auth);
  }
  unschedule(sessionIdValue, body, auth) {
    return sessionLifecycle.unschedule(sessionIdValue, body, auth);
  }
  start(sessionIdValue, body, auth) {
    return sessionLifecycle.start(sessionIdValue, body, auth);
  }
  finish(sessionIdValue, body, auth, admin = false) {
    return sessionLifecycle.finish(sessionIdValue, body, auth, admin);
  }
  cancel(sessionIdValue, body, auth, admin = false) {
    return sessionLifecycle.cancel(sessionIdValue, body, auth, admin);
  }
  removeSession(sessionIdValue, body, auth, _admin = false) {
    return sessionLifecycle.removeSession(sessionIdValue, body, auth, _admin);
  }
  setInterest(sessionIdValue, auth, interested) {
    return sessionMembers.setInterest(sessionIdValue, auth, interested);
  }
  join(sessionIdValue, auth) {
    return sessionMembers.join(sessionIdValue, auth);
  }
  leave(sessionIdValue, auth) {
    return sessionMembers.leave(sessionIdValue, auth);
  }
  listInvitations(sessionIdValue, auth) {
    return sessionInvitations.listInvitations(sessionIdValue, auth);
  }
  createInvitation(sessionIdValue, body, auth, key) {
    return sessionInvitations.createInvitation(sessionIdValue, body, auth, key);
  }
  revokeInvitation(sessionIdValue, invitationIdValue, auth) {
    return sessionInvitations.revokeInvitation(sessionIdValue, invitationIdValue, auth);
  }
  redeem(body, auth) {
    return sessionInvitations.redeem(body, auth);
  }
  listMembers(sessionIdValue, query, auth, moderation = false) {
    return sessionQueries.listMembers(sessionIdValue, query, auth, moderation);
  }
  createConnection(sessionIdValue, auth) {
    return sessionConnections.createConnection(sessionIdValue, auth);
  }
  heartbeat(sessionIdValue, connectionIdValue, auth) {
    return sessionConnections.heartbeat(sessionIdValue, connectionIdValue, auth);
  }
  closeConnection(sessionIdValue, connectionIdValue, auth) {
    return sessionConnections.closeConnection(sessionIdValue, connectionIdValue, auth);
  }
  mediaToken(sessionIdValue, connectionIdValue, auth) {
    return sessionConnections.mediaToken(sessionIdValue, connectionIdValue, auth);
  }
  getApproval(sessionIdValue, auth) {
    return sessionApproval.getApproval(sessionIdValue, auth);
  }
  submitApproval(sessionIdValue, body, auth) {
    return sessionApproval.submitApproval(sessionIdValue, body, auth);
  }
  listMessages(sessionIdValue, query, auth, moderation = false) {
    return sessionQueries.listMessages(sessionIdValue, query, auth, moderation);
  }
  createMessage(sessionIdValue, body, auth) {
    return sessionMessages.createMessage(sessionIdValue, body, auth);
  }
  createSpeakerRequest(sessionIdValue, auth) {
    return sessionMembers.createSpeakerRequest(sessionIdValue, auth);
  }
  mySpeakerRequests(sessionIdValue, auth) {
    return sessionMembers.mySpeakerRequests(sessionIdValue, auth);
  }
  cancelSpeakerRequest(sessionIdValue, requestIdValue, auth) {
    return sessionMembers.cancelSpeakerRequest(sessionIdValue, requestIdValue, auth);
  }
  createReport(sessionIdValue, body, auth, key) {
    return sessionMessages.createReport(sessionIdValue, body, auth, key);
  }
  myReports(query, auth) {
    return sessionQueries.myReports(query, auth);
  }
  listMediaJobs(sessionIdValue, auth) {
    return sessionQueries.listMediaJobs(sessionIdValue, auth);
  }
  playback(sessionIdValue, jobIdValue, auth) {
    return sessionQueries.playback(sessionIdValue, jobIdValue, auth);
  }
  transcription(sessionIdValue, jobIdValue, auth) {
    return sessionQueries.transcription(sessionIdValue, jobIdValue, auth);
  }
}
module.exports = {
  PrayerService,
  prayerService: new PrayerService(),
  lockSession,
  assertRevision,
  assertRequest,
  assertSessionCreator,
  explicitApprovalRequired,
  approvalWaivedForCreator,
  creatorAutoApproved,
  autoApprove,
  approvalRequiredForSession,
  shouldPrepareImmediately,
  mayUseCustomPrayerText,
  assertLegacySessionType,
  LEGACY_SESSION_DURATION_MS,
  normalizeSessionBody,
  enumMap,
};
