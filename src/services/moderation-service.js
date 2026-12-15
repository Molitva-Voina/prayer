const approvalReview = require('./approval-review');
const { approvalStartsNow, approvedSessionWindow, prepareApprovedSession, queueMediaAfterApproval } = approvalReview;

const participantModeration = require('./participant-moderation');
const reportModeration = require('./report-moderation');
const moderationQueries = require('./moderation-queries');
const integrationOperations = require('./integration-operations');

class ModerationService {
  approvalQueue(query, auth) {
    return approvalReview.approvalQueue(query, auth);
  }
  reviewSession(sessionIdValue, auth) {
    return approvalReview.reviewSession(sessionIdValue, auth);
  }
  assign(sessionIdValue, body, auth) {
    return approvalReview.assign(sessionIdValue, body, auth);
  }
  decide(sessionIdValue, body, auth, decision) {
    return approvalReview.decide(sessionIdValue, body, auth, decision);
  }
  moderateMessage(sessionIdValue, messageIdValue, body, auth) {
    return participantModeration.moderateMessage(sessionIdValue, messageIdValue, body, auth);
  }
  updateChatSettings(sessionIdValue, body, auth) {
    return participantModeration.updateChatSettings(sessionIdValue, body, auth);
  }
  changeMember(sessionIdValue, userIdValue, body, auth, action) {
    return participantModeration.changeMember(sessionIdValue, userIdValue, body, auth, action);
  }
  speakerQueue(sessionIdValue, query, auth) {
    return participantModeration.speakerQueue(sessionIdValue, query, auth);
  }
  decideSpeaker(sessionIdValue, requestIdValue, body, auth, approved) {
    return participantModeration.decideSpeaker(sessionIdValue, requestIdValue, body, auth, approved);
  }
  reports(query, auth) {
    return reportModeration.reports(query, auth);
  }
  reportDto(row) {
    return reportModeration.reportDto(row);
  }
  report(reportIdValue, auth) {
    return reportModeration.report(reportIdValue, auth);
  }
  assignReport(reportIdValue, body, auth) {
    return reportModeration.assignReport(reportIdValue, body, auth);
  }
  decideReport(reportIdValue, body, auth, dismissed) {
    return reportModeration.decideReport(reportIdValue, body, auth, dismissed);
  }
  adminSessions(query, auth) {
    return moderationQueries.adminSessions(query, auth);
  }
  audit(sessionIdValue, query, auth) {
    return moderationQueries.audit(sessionIdValue, query, auth);
  }
  mediaJobs(query, auth) {
    return integrationOperations.mediaJobs(query, auth);
  }
  retryMedia(jobIdValue, body, auth, key) {
    return integrationOperations.retryMedia(jobIdValue, body, auth, key);
  }
  outbox(query, auth) {
    return integrationOperations.outbox(query, auth);
  }
  retryOutbox(eventIdValue, body, auth, key) {
    return integrationOperations.retryOutbox(eventIdValue, body, auth, key);
  }
  reconcile(sessionIdValue, body, auth, key) {
    return integrationOperations.reconcile(sessionIdValue, body, auth, key);
  }
}
module.exports = {
  ModerationService,
  moderationService: new ModerationService(),
  approvalStartsNow,
  queueMediaAfterApproval,
  approvedSessionWindow,
  prepareApprovedSession,
};
