const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

test('all 26 legacy PHP sessions and both historical chats commit under the migrated PostgreSQL constraints', async () => {
  const [{ parseDump }, { buildLegacyMessageImportPath, normalizeLegacyApproval, normalizeLegacySession }] =
    await Promise.all([import('../../parity/src/sql-dump.js'), import('../../parity/src/legacy-prayer.js')]);
  const dump = parseDump(await fs.readFile(path.join(__dirname, '../../../SQL/dump.sql'), 'utf8'), [
    'translations',
    'translations_blessed',
    'translations_chats',
    'prayers_texts',
    'prayers_category',
  ]);
  const prayers = new Map(dump.prayers_texts.map((row) => [Number(row.id), row]));
  const categories = new Map(dump.prayers_category.map((row) => [Number(row.id), row]));
  const blessings = new Map(dump.translations_blessed.map((row) => [Number(row.translation_id), row]));
  const db = new PGlite();
  try {
    const migrationsRoot = path.join(__dirname, '../src/api/models/migrations');
    const migrations = (await fs.readdir(migrationsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    for (const migration of migrations) {
      await db.exec(await fs.readFile(path.join(migrationsRoot, migration, 'migration.sql'), 'utf8'));
    }

    for (const row of dump.translations) {
      const sourcePrayer = prayers.get(Number(row.prayers_texts_id));
      const sourceCategory = categories.get(Number(row.prayers_category_id));
      const normalized = normalizeLegacySession(row, {
        prayerText: sourcePrayer ? { ...sourcePrayer, targetId: String(sourcePrayer.id) } : null,
        category: sourceCategory ? { ...sourceCategory, targetId: String(sourceCategory.id) } : null,
      });
      const blessing = blessings.get(Number(row.id));
      const approval = normalizeLegacyApproval(
        row,
        blessing,
        String(row.owner_id),
        blessing ? String(blessing.bless_user_id) : null,
      );
      const chats = dump.translations_chats.filter((chat) => Number(chat.translation_id) === Number(row.id));
      const importPath = buildLegacyMessageImportPath(normalized, chats.length > 0);
      const imported = importPath.initial;
      await db.exec('BEGIN');
      try {
        await db.query(
          `INSERT INTO prayer.prayer_sessions (
             id,created_by_user_id,visibility,format,urgency,status,name,description,prayer_source,
             prayer_text_id,prayer_category_id,prayer_name_snapshot,prayer_text_snapshot,
             prayer_category_name_snapshot,approval_required,recording_requested,transcription_requested,
             planned_at,planned_end_at,started_at,ended_at,cancelled_at,cancellation_reason,created_at,updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,TRUE,$15,$16,$17,$18,$19,$20,$21,$22,$23,$23)`,
          [
            row.id,
            row.owner_id,
            imported.visibility,
            imported.format,
            imported.urgency,
            imported.status,
            row.name,
            row.description,
            imported.prayerSource,
            imported.prayerTextId,
            imported.prayerCategoryId,
            imported.prayerNameSnapshot,
            imported.prayerTextSnapshot,
            imported.prayerCategoryNameSnapshot,
            imported.recordingRequested,
            imported.transcriptionRequested,
            imported.plannedAt,
            imported.plannedEndAt,
            imported.startedAt,
            imported.endedAt,
            imported.cancelledAt,
            imported.cancellationReason,
            imported.createdAt,
          ],
        );
        await db.query(
          `INSERT INTO prayer.session_members (session_id,user_id,role,voice_role,status,joined_at)
           VALUES ($1,$2,'host','speaker','active',$3)
           ON CONFLICT (session_id,user_id) DO UPDATE SET role='host',voice_role='speaker',status='active'`,
          [row.id, row.owner_id, imported.createdAt],
        );
        await db.query('DELETE FROM prayer.session_approvals WHERE session_id=$1', [row.id]);
        await db.query(
          `INSERT INTO prayer.session_approvals (
             session_id,content_revision,request_number,status,requested_by_user_id,assigned_to_user_id,
             reviewed_by_user_id,requested_at,expires_at,reviewed_at,reason
           ) VALUES ($1,1,$2,$3,$4,$5,$5,$6,$7,$8,$9)`,
          [
            row.id,
            approval.requestNumber,
            approval.status,
            approval.requestedByUserId,
            approval.reviewedByUserId,
            approval.requestedAt,
            approval.expiresAt,
            approval.reviewedAt,
            approval.reason,
          ],
        );
        if (importPath.requiresLiveTransition) {
          await db.query("UPDATE prayer.prayer_sessions SET status='live',started_at=$2 WHERE id=$1", [
            row.id,
            normalized.startedAt,
          ]);
          for (const chat of chats) {
            await db.query(
              `INSERT INTO prayer.session_messages (session_id,user_id,body,status,created_at)
               VALUES ($1,$2,$3,'published',$4)`,
              [row.id, chat.user_id, chat.message, chat.date_add],
            );
          }
          await db.query("UPDATE prayer.prayer_sessions SET status='finished',started_at=$2,ended_at=$3 WHERE id=$1", [
            row.id,
            normalized.startedAt,
            normalized.endedAt,
          ]);
        }
        await db.exec('SET CONSTRAINTS ALL IMMEDIATE; COMMIT');
      } catch (error) {
        await db.exec('ROLLBACK');
        assert.fail(`legacy translation ${row.id} failed PostgreSQL constraints: ${error.message}`);
      }
    }
    const count = await db.query('SELECT count(*)::int AS count FROM prayer.prayer_sessions');
    assert.equal(count.rows[0].count, 26);
    const messages = await db.query('SELECT session_id::int,body FROM prayer.session_messages ORDER BY session_id');
    assert.deepEqual(messages.rows, [
      { session_id: 5, body: 'вмымым' },
      { session_id: 8, body: 'bsjdn' },
    ]);
  } finally {
    await db.close();
  }
});

test('the production parity importer commits both chats without a finished-to-live transition', async () => {
  const [{ parseDump }, { importPrayer }] = await Promise.all([
    import('../../parity/src/sql-dump.js'),
    import('../../parity/src/import-prayer.js'),
  ]);
  const dump = parseDump(await fs.readFile(path.join(__dirname, '../../../SQL/dump.sql'), 'utf8'), [
    'translations',
    'translations_blessed',
    'translations_chats',
    'translations_users',
    'translations_users_likes',
    'prayers_texts',
    'prayers_category',
  ]);
  const db = new PGlite();
  try {
    const migrationsRoot = path.join(__dirname, '../src/api/models/migrations');
    const migrations = (await fs.readdir(migrationsRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    for (const migration of migrations) {
      await db.exec(await fs.readFile(path.join(migrationsRoot, migration, 'migration.sql'), 'utf8'));
    }

    const importedSessions = new Set();
    let invitationId = 100000;
    const registry = {
      async targetId(sourceEntity, legacyId) {
        if (sourceEntity === 'translations') {
          return importedSessions.has(String(legacyId)) ? String(legacyId) : null;
        }
        return legacyId && Number(legacyId) !== 0 ? String(legacyId) : null;
      },
      async reserve({ sourceEntity, legacyId, row }) {
        if (sourceEntity === 'translations') importedSessions.add(String(legacyId));
        return {
          targetId: sourceEntity === 'translation_invitations' ? String(invitationId++) : String(legacyId),
          checksum: JSON.stringify(row),
          unchanged: false,
        };
      },
      async complete() {},
      async bindComposite() {},
    };
    const query = async (...args) => {
      const result = await db.query(...args);
      return { ...result, rowCount: result.affectedRows ?? result.rows.length };
    };
    const client = {
      query,
      release() {},
    };
    const prayerPool = {
      query,
      connect: async () => client,
    };

    await importPrayer({
      pools: { prayer: prayerPool },
      registry,
      tables: dump,
      uploads: { files: [] },
      environment: {
        MEDIA_CREDENTIAL_SECRET: 'media-credential-secret-for-tests-123456789',
        PRAYER_INVITATION_ENCRYPTION_KEY: 'prayer-invitation-secret-for-tests-123456',
      },
    });

    const sessions = await db.query(
      'SELECT id::int,status::text FROM prayer.prayer_sessions WHERE id IN (5,8) ORDER BY id',
    );
    assert.deepEqual(sessions.rows, [
      { id: 5, status: 'finished' },
      { id: 8, status: 'finished' },
    ]);
    const messages = await db.query('SELECT session_id::int,body FROM prayer.session_messages ORDER BY session_id');
    assert.deepEqual(messages.rows, [
      { session_id: 5, body: 'вмымым' },
      { session_id: 8, body: 'bsjdn' },
    ]);
    const integrity = await db.query(
      `SELECT
         (SELECT count(*)::int FROM prayer.prayer_sessions) AS sessions,
         (SELECT count(*)::int FROM prayer.media_jobs WHERE kind='transcription') AS transcriptions,
         (SELECT count(*)::int
            FROM prayer.media_jobs transcription
            JOIN prayer.media_jobs recording ON recording.id=transcription.source_job_id
           WHERE transcription.kind='transcription' AND recording.kind='recording'
             AND recording.session_id=transcription.session_id) AS valid_transcription_sources,
         (SELECT count(*)::int FROM prayer.session_members
           WHERE role='host' AND (status<>'active' OR voice_role<>'speaker')) AS invalid_hosts`,
    );
    const expectedTranscriptions = dump.translations.filter((row) => row.transcribation).length;
    assert.deepEqual(integrity.rows[0], {
      sessions: 26,
      transcriptions: expectedTranscriptions,
      valid_transcription_sources: expectedTranscriptions,
      invalid_hosts: 0,
    });
  } finally {
    await db.close();
  }
});
