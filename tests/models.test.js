const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Prisma, SessionStatus } = require('@prisma/client');
const { prisma, withActor } = require('../src/api/models');

const expected = {
  MetricCounter: 'metric_counters',
  LegacyInviteExport: 'legacy_invite_exports',
  Asset: 'assets',
  PrayerSession: 'prayer_sessions',
  SessionMember: 'session_members',
  SessionApproval: 'session_approvals',
  SessionInvitation: 'session_invitations',
  SessionConnection: 'session_connections',
  SpeakerRequest: 'speaker_requests',
  SessionMessage: 'session_messages',
  SessionLike: 'session_likes',
  SessionIntegration: 'session_integrations',
  MediaJob: 'media_jobs',
  Report: 'reports',
  ModerationEvent: 'moderation_events',
  OutboxEvent: 'outbox',
  ApiCommand: 'api_commands',
  InboxEvent: 'inbox_events',
  IdentitySubjectState: 'identity_subject_states',
  RateLimitBucket: 'rate_limit_buckets',
  GuestAdmission: 'guest_admissions',
  GuestConnection: 'guest_connections',
  AssetUploadSession: 'asset_upload_sessions',
  InAppNotification: 'in_app_notifications',
};
test('all runtime models match their SQL tables and only have internal relations', () => {
  const models = Prisma.dmmf.datamodel.models;
  assert.equal(models.length, Object.keys(expected).length);
  for (const model of models) {
    assert.equal(model.dbName, expected[model.name]);
    const delegate = model.name[0].toLowerCase() + model.name.slice(1);
    assert.equal(typeof prisma[delegate].findMany, 'function');
    for (const field of model.fields) {
      if (field.kind === 'object') assert.ok(expected[field.type], `External relationship: ${field.type}`);
      if (field.name === 'userId' || field.name.endsWith('UserId')) {
        assert.equal(field.type, 'BigInt');
        assert.equal(field.kind, 'scalar');
      }
    }
  }
  assert.equal(SessionStatus.LIVE, 'LIVE');
});
test('one model per file and full migration is retained', () => {
  const folder = path.join(__dirname, '../src/api/models');
  let count = 0;
  for (const file of fs.readdirSync(folder).filter((f) => f.endsWith('.prisma'))) {
    const found = fs.readFileSync(path.join(folder, file), 'utf8').match(/^model /gm) ?? [];
    assert.ok(found.length <= 1);
    count += found.length;
  }
  assert.equal(count, Object.keys(expected).length);
  const sql = fs.readFileSync(path.join(folder, 'migrations/20260904000000_init_prayer/migration.sql'), 'utf8');
  assert.doesNotMatch(sql, /REFERENCES\s+(?:identity|content)\./i);
  assert.match(sql, /DEFERRABLE INITIALLY DEFERRED/);
  assert.match(sql, /CREATE UNIQUE INDEX uq_prayer_pending_speaker[\s\S]*?WHERE status = 'pending'/);
  const runtimeSql = fs.readFileSync(
    path.join(folder, 'migrations/20260905000000_runtime_support/migration.sql'),
    'utf8',
  );
  assert.match(runtimeSql, /CREATE TABLE prayer\.api_commands/);
  assert.match(runtimeSql, /CREATE TABLE prayer\.inbox_events/);
  assert.match(runtimeSql, /source_job_id/);
  const guestSql = fs.readFileSync(path.join(folder, 'migrations/20260905010000_guest_access/migration.sql'), 'utf8');
  assert.match(guestSql, /CREATE TABLE prayer\.guest_admissions/);
  assert.match(guestSql, /CREATE TABLE prayer\.guest_connections/);
  assert.match(
    guestSql,
    /CREATE UNIQUE INDEX uq_guest_connections_active_admission[\s\S]*WHERE disconnected_at IS NULL/,
  );
  assert.match(guestSql, /REFERENCES prayer\.guest_admissions\(id, session_id\)/);
  const v7Sql = fs.readFileSync(
    path.join(folder, 'migrations/20260908000000_minio_event_bus_notifications/migration.sql'),
    'utf8',
  );
  assert.match(v7Sql, /CREATE TABLE prayer\.asset_upload_sessions/);
  assert.match(v7Sql, /DROP COLUMN result_url/);
});
test('actor rejects unsafe IDs before opening a transaction', async () => {
  for (const id of [0, 1, '-1', '0', '1; SELECT 1', '9223372036854775808']) {
    await assert.rejects(
      withActor(id, () => {}),
      /Actor ID/,
    );
  }
});
test.after(async () => {
  await prisma.$disconnect();
});
