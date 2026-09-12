const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

test('runtime migrations add durable runtime, upload-session and ownership boundaries', async () => {
  const db = new PGlite();
  try {
    const root = path.join(__dirname, '../src/api/models/migrations');
    await db.exec(await fs.readFile(path.join(root, '20260904000000_init_prayer/migration.sql'), 'utf8'));
    await db.exec(await fs.readFile(path.join(root, '20260905000000_runtime_support/migration.sql'), 'utf8'));
    await db.exec(await fs.readFile(path.join(root, '20260905010000_guest_access/migration.sql'), 'utf8'));
    await db.exec(await fs.readFile(path.join(root, '20260905020000_observability/migration.sql'), 'utf8'));
    await db.exec(
      await fs.readFile(path.join(root, '20260908000000_minio_event_bus_notifications/migration.sql'), 'utf8'),
    );
    await db.exec(await fs.readFile(path.join(root, '20260908010000_media_server_contract/migration.sql'), 'utf8'));
    await db.exec(await fs.readFile(path.join(root, '20260908020000_transcription_callback/migration.sql'), 'utf8'));
    const tables = await db.query(
      "SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema='prayer' AND table_type='BASE TABLE'",
    );
    assert.equal(tables.rows[0].count, 22);
    const mediaResultColumns = await db.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema='prayer' AND table_name='media_jobs' AND column_name IN ('result_url','transcription_text') ORDER BY column_name",
    );
    assert.deepEqual(mediaResultColumns.rows, [{ column_name: 'transcription_text' }]);
    await db.exec(
      "INSERT INTO prayer.metric_counters(name,value) VALUES ('guest_connections_expired',1) ON CONFLICT(name) DO UPDATE SET value=prayer.metric_counters.value+1",
    );
    assert.equal(
      (await db.query("SELECT value::int AS value FROM prayer.metric_counters WHERE name='guest_connections_expired'"))
        .rows[0].value,
      1,
    );
    const session = (
      await db.query("INSERT INTO prayer.prayer_sessions(created_by_user_id,name) VALUES (1,'draft') RETURNING id")
    ).rows[0];
    const recording = (
      await db.query(
        `INSERT INTO prayer.media_jobs(session_id,kind,provider,idempotency_key) VALUES (${session.id},'recording','test','r1') RETURNING id`,
      )
    ).rows[0];
    await db.exec(
      `INSERT INTO prayer.media_jobs(session_id,source_job_id,kind,provider,idempotency_key) VALUES (${session.id},'${recording.id}','transcription','test','t1')`,
    );
    await assert.rejects(
      db.exec(
        `INSERT INTO prayer.media_jobs(session_id,kind,provider,idempotency_key) VALUES (${session.id},'transcription','test','bad')`,
      ),
    );
    await assert.rejects(
      db.exec(`UPDATE prayer.media_jobs SET status='succeeded',completed_at=now() WHERE idempotency_key='t1'`),
    );
    await db.exec(
      `UPDATE prayer.media_jobs SET status='succeeded',completed_at=now(),transcription_text='Текст' WHERE idempotency_key='t1'`,
    );
    const admission = (
      await db.query(
        `INSERT INTO prayer.guest_admissions(session_id,token_hash,expires_at) VALUES (${session.id},repeat('a',64),now()+interval '1 hour') RETURNING id`,
      )
    ).rows[0];
    await db.exec(
      `INSERT INTO prayer.guest_connections(session_id,admission_id) VALUES (${session.id},'${admission.id}')`,
    );
    await assert.rejects(
      db.exec(`INSERT INTO prayer.guest_connections(session_id,admission_id) VALUES (${session.id},'${admission.id}')`),
    );
  } finally {
    await db.close();
  }
});
