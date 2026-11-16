const assert = require('node:assert/strict');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

const source = async () =>
  (
    await Promise.all([
      readFile(path.join(__dirname, '../src/api/models/migrations/20260904000000_init_prayer/migration.sql'), 'utf8'),
      readFile(
        path.join(
          __dirname,
          '../src/api/models/migrations/20260921190000_allow_soft_delete_cover_detach/migration.sql',
        ),
        'utf8',
      ),
    ])
  ).join('\n');
(async () => {
  const db = new PGlite();
  let passed = 0;
  async function test(name, fn) {
    await fn();
    console.log(`PASS ${++passed}: ${name}`);
  }
  async function reject(sql, pattern) {
    await db.exec('BEGIN');
    try {
      let failure;
      try {
        await db.exec(`${sql}; SET CONSTRAINTS ALL IMMEDIATE`);
      } catch (error) {
        failure = error;
      }
      assert.ok(failure, 'Expected database to reject the transaction');
      assert.match(failure.message, pattern);
    } finally {
      await db.exec('ROLLBACK');
    }
  }
  async function one(sql) {
    return (await db.query(sql)).rows[0];
  }
  async function create(extra = '') {
    const row = await one(`INSERT INTO prayer.prayer_sessions
    (created_by_user_id, name, prayer_source, prayer_name_snapshot, prayer_text_snapshot ${extra ? ', ' + extra.split('=')[0] : ''})
    VALUES (1, 'Prayer test', 'custom', 'Prayer name', 'Original text' ${extra ? ', ' + extra.substring(extra.indexOf('=') + 1) : ''}) RETURNING id`);
    return Number(row.id);
  }
  async function submit(id) {
    await db.exec(
      `UPDATE prayer.session_approvals SET status='pending', requested_by_user_id=1 WHERE session_id=${id}`,
    );
  }
  async function approve(id) {
    await db.exec(
      `UPDATE prayer.session_approvals SET status='approved', reviewed_at=clock_timestamp(), reviewed_by_user_id=2 WHERE session_id=${id}`,
    );
  }
  async function schedule(id) {
    await db.exec(
      `UPDATE prayer.prayer_sessions SET status='scheduled', planned_at=now()-interval '1 minute', planned_end_at=now()+interval '3 hours' WHERE id=${id}`,
    );
  }
  async function room(id) {
    await db.exec(
      `INSERT INTO prayer.session_integrations(session_id,provider,media_room_external_id,status) VALUES (${id},'test','room-${id}','ready')`,
    );
  }
  async function start(id) {
    await db.exec(`UPDATE prayer.prayer_sessions SET status='live',started_at=clock_timestamp() WHERE id=${id}`);
  }

  try {
    await test('fresh standalone DDL executes', async () => {
      await db.exec(await source('prayer_schema_v3.sql'));
      const row = await one(
        "SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema='prayer' AND table_type='BASE TABLE'",
      );
      assert.equal(row.count, 14);
    });
    const id = await create();
    await test('soft deletion may detach a scheduled session cover', async () => {
      const asset = await one(`INSERT INTO prayer.assets
        (uploaded_by_user_id,storage_key,mime_type,byte_size)
        VALUES (1,'covers/delete-regression.webp','image/webp',1024) RETURNING id`);
      const deletedId = await create(`cover_asset_id=${asset.id}`);
      await schedule(deletedId);
      await db.exec(`UPDATE prayer.prayer_sessions
        SET status='cancelled',cancelled_at=now(),cancellation_reason='moderation'
        WHERE id=${deletedId}`);
      await db.exec(`UPDATE prayer.prayer_sessions
        SET deleted_at=now(),deleted_by_user_id=1,deletion_reason='moderation',cover_asset_id=NULL
        WHERE id=${deletedId}`);
      const deleted = await one(
        `SELECT deleted_at,cover_asset_id,content_revision FROM prayer.prayer_sessions WHERE id=${deletedId}`,
      );
      assert.ok(deleted.deleted_at);
      assert.equal(deleted.cover_asset_id, null);
      assert.equal(deleted.content_revision, 2);
    });
    await test('creator becomes host and current approval is initialized', async () => {
      const row = await one(
        `SELECT m.role,m.voice_role,a.status FROM prayer.session_members m JOIN prayer.session_approvals a USING(session_id) WHERE session_id=${id}`,
      );
      assert.deepEqual(row, { role: 'host', voice_role: 'speaker', status: 'not_requested' });
    });
    await test('family prayer cannot be publicly listed', () =>
      reject(`UPDATE prayer.prayer_sessions SET format='family' WHERE id=${id}`, /check constraint/));
    await test('live without scheduling is rejected', () =>
      reject(
        `UPDATE prayer.prayer_sessions SET status='live',started_at=now() WHERE id=${id}`,
        /Invalid session transition/,
      ));
    await schedule(id);
    await test('scheduled start requires approval', () =>
      reject(`UPDATE prayer.prayer_sessions SET status='live',started_at=now() WHERE id=${id}`, /requires approval/));
    await submit(id);
    await approve(id);
    await test('approved start still requires ready media room', () =>
      reject(`UPDATE prayer.prayer_sessions SET status='live',started_at=now() WHERE id=${id}`, /ready media room/));
    await test('editing approved content invalidates decision and keeps history', async () => {
      const old = await one(`SELECT content_revision FROM prayer.prayer_sessions WHERE id=${id}`);
      await db.exec(`UPDATE prayer.prayer_sessions SET prayer_text_snapshot='Changed text' WHERE id=${id}`);
      const row = await one(
        `SELECT a.status,s.content_revision FROM prayer.session_approvals a JOIN prayer.prayer_sessions s ON s.id=a.session_id WHERE s.id=${id}`,
      );
      assert.equal(row.status, 'not_requested');
      assert.equal(row.content_revision, old.content_revision + 1);
      assert.ok(
        Number(
          (
            await one(
              `SELECT count(*) AS n FROM prayer.moderation_events WHERE session_id=${id} AND before_data->>'status'='approved'`,
            )
          ).n,
        ) > 0,
      );
    });
    await submit(id);
    await approve(id);
    await room(id);
    await start(id);
    await test('live session cannot lose its approval without finishing', () =>
      reject(
        `UPDATE prayer.session_approvals SET status='revoked',reason='Violation',reviewed_at=clock_timestamp() WHERE session_id=${id}`,
        /requires approval/,
      ));
    await test('live content is frozen', () =>
      reject(`UPDATE prayer.prayer_sessions SET name='Changed live title' WHERE id=${id}`, /only change before/));
    await test('host cannot disappear', () =>
      reject(`DELETE FROM prayer.session_members WHERE session_id=${id} AND user_id=1`, /active host/));
    await test('ready media room cannot silently become closed while live', () =>
      reject(`UPDATE prayer.session_integrations SET status='closed' WHERE session_id=${id}`, /ready media room/));
    await db.exec(`INSERT INTO prayer.session_members(session_id,user_id,joined_at) VALUES (${id},3,now())`);
    await test('chat rejects nonmembers', () =>
      reject(`INSERT INTO prayer.session_messages(session_id,user_id,body) VALUES (${id},4,'Hello')`, /active member/));
    await test('multiple device connections survive independently', async () => {
      await db.exec(`INSERT INTO prayer.session_connections(session_id,user_id) VALUES (${id},3),(${id},3)`);
      assert.equal(
        (
          await one(
            `SELECT count(DISTINCT user_id)::int AS n FROM prayer.session_connections WHERE session_id=${id} AND disconnected_at IS NULL`,
          )
        ).n,
        1,
      );
      await db.exec(
        `UPDATE prayer.session_connections SET disconnected_at=now(),disconnect_reason='left' WHERE id=(SELECT id FROM prayer.session_connections WHERE session_id=${id} LIMIT 1)`,
      );
      assert.equal(
        (
          await one(
            `SELECT count(*)::int AS n FROM prayer.session_connections WHERE session_id=${id} AND disconnected_at IS NULL`,
          )
        ).n,
        1,
      );
    });
    await test('repeat speaker requests preserve completed requests', async () => {
      await db.exec(`INSERT INTO prayer.speaker_requests(session_id,user_id) VALUES (${id},3)`);
      await reject(
        `INSERT INTO prayer.speaker_requests(session_id,user_id) VALUES (${id},3)`,
        /uq_prayer_pending_speaker/,
      );
      await db.exec(
        `UPDATE prayer.speaker_requests SET status='rejected',reviewed_at=now(),reviewed_by_user_id=1 WHERE session_id=${id}`,
      );
      await db.exec(`INSERT INTO prayer.speaker_requests(session_id,user_id) VALUES (${id},3)`);
      assert.equal((await one(`SELECT count(*)::int AS n FROM prayer.speaker_requests WHERE session_id=${id}`)).n, 2);
    });
    await test('ban changes media token version and blocks chat/new connections', async () => {
      await db.exec(
        `UPDATE prayer.session_members SET status='banned',banned_at=now(),banned_by_user_id=1,ban_reason='Spam' WHERE session_id=${id} AND user_id=3`,
      );
      assert.equal(
        Number(
          (await one(`SELECT media_access_version FROM prayer.session_members WHERE session_id=${id} AND user_id=3`))
            .media_access_version,
        ),
        2,
      );
      await reject(
        `INSERT INTO prayer.session_messages(session_id,user_id,body) VALUES (${id},3,'Spam')`,
        /active member/,
      );
      await reject(`INSERT INTO prayer.session_connections(session_id,user_id) VALUES (${id},3)`, /active member/);
    });
    await test('unban retains audit and allows participation again', async () => {
      await db.exec(
        `UPDATE prayer.session_members SET status='active',banned_at=NULL,banned_by_user_id=NULL,ban_reason=NULL WHERE session_id=${id} AND user_id=3`,
      );
      await db.exec(`INSERT INTO prayer.session_messages(session_id,user_id,body) VALUES (${id},3,'Hello')`);
      assert.ok(
        Number(
          (
            await one(
              `SELECT count(*) AS n FROM prayer.moderation_events WHERE session_id=${id} AND before_data->>'status'='banned'`,
            )
          ).n,
        ) > 0,
      );
    });
    await test('reports cannot target a message in another session', async () => {
      const other = await create();
      const msg = await one(`SELECT id FROM prayer.session_messages WHERE session_id=${id} LIMIT 1`);
      await reject(
        `INSERT INTO prayer.reports(session_id,reported_by_user_id,target_message_id,reason) VALUES (${other},1,${msg.id},'test')`,
        /foreign key constraint/,
      );
    });
    await test('moderation requires reason and keeps audit immutable', async () => {
      await reject(`UPDATE prayer.session_messages SET status='deleted' WHERE session_id=${id}`, /check constraint/);
      await db.exec(
        `UPDATE prayer.session_messages SET status='deleted',moderated_at=now(),moderated_by_user_id=1,moderation_reason='test' WHERE session_id=${id}`,
      );
      await reject(`DELETE FROM prayer.moderation_events WHERE session_id=${id}`, /append-only/);
    });
    await test('invitation cannot exceed usage limit', async () => {
      await db.exec(
        `INSERT INTO prayer.session_invitations(session_id,created_by_user_id,token_hash,expires_at,max_uses) VALUES (${id},1,repeat('a',64),now()+interval '1 hour',1)`,
      );
      await reject(`UPDATE prayer.session_invitations SET use_count=2 WHERE session_id=${id}`, /check constraint/);
    });
    await test('outbox rejects duplicate delivery intent', async () => {
      await db.exec(
        `INSERT INTO prayer.outbox(session_id,recipient_user_id,topic,deduplication_key,payload) VALUES (${id},3,'reminder','reminder-test','{}')`,
      );
      await reject(
        `INSERT INTO prayer.outbox(topic,deduplication_key,payload) VALUES ('reminder','reminder-test','{}')`,
        /unique constraint/,
      );
    });
    await test('failed jobs can be retried and successful recording requires output', async () => {
      await db.exec(
        `INSERT INTO prayer.media_jobs(session_id,kind,provider,idempotency_key) VALUES (${id},'recording','test','recording-test')`,
      );
      await reject(
        `UPDATE prayer.media_jobs SET status='succeeded',completed_at=now() WHERE idempotency_key='recording-test'`,
        /check constraint/,
      );
      await db.exec(
        `UPDATE prayer.media_jobs SET status='failed',completed_at=now(),last_error='timeout' WHERE idempotency_key='recording-test'`,
      );
      await db.exec(
        `UPDATE prayer.media_jobs SET status='queued',completed_at=NULL,attempt_count=1 WHERE idempotency_key='recording-test'`,
      );
      await db.exec(
        `UPDATE prayer.media_jobs SET status='succeeded',completed_at=now(),result_storage_key='recording/test.ogg' WHERE idempotency_key='recording-test'`,
      );
    });
    await test('revocation and forced finish are atomic', async () => {
      await db.exec(`BEGIN;
      UPDATE prayer.prayer_sessions SET status='finished',ended_at=clock_timestamp() WHERE id=${id};
      UPDATE prayer.session_approvals SET status='revoked',reviewed_at=clock_timestamp(),reason='Violation' WHERE session_id=${id};
      UPDATE prayer.session_integrations SET status='closing' WHERE session_id=${id};
      COMMIT;`);
    });
    await test('approval resubmission increments round and cannot expire early', async () => {
      const s = await create();
      await submit(s);
      await db.exec(
        `UPDATE prayer.session_approvals SET status='rejected',reviewed_at=clock_timestamp(),reviewed_by_user_id=2,reason='Revise' WHERE session_id=${s}`,
      );
      await submit(s);
      assert.equal(
        (await one(`SELECT request_number FROM prayer.session_approvals WHERE session_id=${s}`)).request_number,
        2,
      );
      await reject(
        `UPDATE prayer.session_approvals SET status='expired',reviewed_at=clock_timestamp(),reason='timeout' WHERE session_id=${s}`,
        /not expired/,
      );
    });
    await test('SOS can retain an explicitly unspecified text', async () => {
      await db.exec(
        `INSERT INTO prayer.prayer_sessions(created_by_user_id,name,urgency,prayer_source) VALUES (1,'SOS','sos','unspecified')`,
      );
      await reject(
        `INSERT INTO prayer.prayer_sessions(created_by_user_id,name,prayer_source) VALUES (1,'Normal','unspecified')`,
        /check constraint/,
      );
    });
    await test('late approval cannot race past the review deadline', async () => {
      const s = await create();
      await submit(s);
      await db.exec(
        `UPDATE prayer.session_approvals SET requested_at=now()-interval '7 hours',expires_at=now()-interval '1 hour' WHERE session_id=${s}`,
      );
      await reject(
        `UPDATE prayer.session_approvals SET status='approved',reviewed_at=clock_timestamp(),reviewed_by_user_id=2 WHERE session_id=${s}`,
        /Expired approval request/,
      );
      await db.exec(
        `UPDATE prayer.session_approvals SET status='expired',reviewed_at=clock_timestamp(),reason='approval_timeout' WHERE session_id=${s}`,
      );
    });
    await test('standalone service has no foreign references to users or content', async () => {
      const refs = await db.query(
        "SELECT c.confrelid::regclass::text AS target FROM pg_constraint c JOIN pg_namespace n ON n.oid=c.connamespace WHERE n.nspname='prayer' AND c.contype='f'",
      );
      assert.ok(refs.rows.every((r) => r.target.startsWith('prayer.')));
      const s = await create();
      await db.exec(`INSERT INTO prayer.session_likes(session_id,user_id) VALUES (${s},99999)`);
      const namespaces = await one(
        "SELECT count(*)::int AS n FROM pg_namespace WHERE nspname IN ('identity','content')",
      );
      assert.equal(namespaces.n, 0);
    });
    console.log(`\n${passed} checks passed. Engine: ${(await one('SELECT version() AS version')).version}`);
  } finally {
    await db.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
