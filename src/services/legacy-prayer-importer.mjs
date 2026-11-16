import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import {
  buildLegacyMessageImportPath,
  normalizeLegacyApproval,
  normalizeLegacySession,
} from './legacy-prayer-normalization.mjs';

async function transaction(pool, callback) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

const digest = (value) => createHash('sha256').update(value).digest('hex');

function seal(value, secret, prefix = false) {
  if (!secret || [...secret].length < 32)
    throw new Error('A 32+ character encryption secret is required for legacy prayer credentials');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update(secret).digest(), iv);
  const plain = typeof value === 'string' ? value : JSON.stringify(value);
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [
    ...(prefix ? ['v1'] : []),
    iv.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
    encrypted.toString('base64url'),
  ].join('.');
}

async function mappedUser(registry, legacyId) {
  if (!legacyId || Number(legacyId) === 0) return null;
  return registry.targetId('users', legacyId, 'identity');
}

async function mappedInsert({
  pools,
  registry,
  sourceEntity,
  targetEntity,
  targetTable,
  row,
  sql,
  values,
  metadata,
  existingId,
}) {
  const reservation = await registry.reserve({
    sourceEntity,
    legacyId: row.id,
    targetService: 'prayer',
    targetEntity,
    targetTable,
    row,
    existingId,
  });
  if (!reservation.unchanged) await pools.prayer.query(sql, [reservation.targetId, ...values]);
  await registry.complete({
    sourceEntity,
    legacyId: row.id,
    targetService: 'prayer',
    checksum: reservation.checksum,
    metadata,
  });
  return { id: reservation.targetId, unchanged: reservation.unchanged };
}

export async function importPrayer({ pools, registry, tables, uploads, environment = process.env }) {
  const stats = { insertedOrUpdated: 0, unchanged: 0, skipped: 0 };
  const uploadByPath = new Map(uploads.files.map((file) => [file.path, file]));
  const sourcePrayers = new Map(tables.prayers_texts.map((row) => [Number(row.id), row]));
  const sourceCategories = new Map(tables.prayers_category.map((row) => [Number(row.id), row]));
  const blessings = new Map(tables.translations_blessed.map((row) => [Number(row.translation_id), row]));
  const chatsBySession = new Map();
  for (const chat of tables.translations_chats) {
    const sessionId = Number(chat.translation_id);
    chatsBySession.set(sessionId, [...(chatsBySession.get(sessionId) ?? []), chat]);
  }
  for (const row of tables.translations) {
    const ownerId = await mappedUser(registry, row.owner_id);
    if (!ownerId) {
      stats.skipped += 1;
      continue;
    }
    const categoryId =
      Number(row.prayers_category_id) === 0
        ? null
        : await registry.targetId('prayers_category', row.prayers_category_id, 'content');
    const prayerTextId =
      Number(row.prayers_texts_id) === 0
        ? null
        : await registry.targetId('prayers_texts', row.prayers_texts_id, 'content');

    let coverAssetId = null;
    const cover = [...uploadByPath.values()].find((file) =>
      file.path.match(new RegExp(`^translations/${row.id}/logo\\.[^.]+$`)),
    );
    if (cover) {
      const asset = await registry.reserve({
        sourceEntity: 'translation_covers',
        legacyId: row.id,
        targetService: 'prayer',
        targetEntity: 'asset',
        targetTable: 'prayer.assets',
        row: cover,
      });
      await pools.prayer.query(
        `INSERT INTO prayer.assets (id,uploaded_by_user_id,storage_key,mime_type,byte_size,sha256,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz)
         ON CONFLICT (id) DO UPDATE SET storage_key=EXCLUDED.storage_key,mime_type=EXCLUDED.mime_type,
          byte_size=EXCLUDED.byte_size,sha256=EXCLUDED.sha256`,
        [
          asset.targetId,
          ownerId,
          `legacy/${cover.path}`,
          cover.mimeType,
          cover.sizeBytes,
          cover.checksumSha256,
          row.date_add,
        ],
      );
      await registry.complete({
        sourceEntity: 'translation_covers',
        legacyId: row.id,
        targetService: 'prayer',
        checksum: asset.checksum,
      });
      coverAssetId = asset.targetId;
    }
    const sourcePrayer = sourcePrayers.get(Number(row.prayers_texts_id));
    const sourceCategory = sourceCategories.get(Number(row.prayers_category_id));
    const normalized = normalizeLegacySession(row, {
      prayerText: sourcePrayer && prayerTextId ? { ...sourcePrayer, targetId: prayerTextId } : null,
      category: sourceCategory && categoryId ? { ...sourceCategory, targetId: categoryId } : null,
    });
    let existingSessionId = null;
    if (row.invite) {
      const existing = await pools.prayer.query(
        'SELECT session_id::text AS id FROM prayer.session_invitations WHERE token_hash=$1',
        [digest(row.invite)],
      );
      existingSessionId = existing.rows[0]?.id ?? null;
    }
    const reservation = await registry.reserve({
      sourceEntity: 'translations',
      legacyId: row.id,
      targetService: 'prayer',
      targetEntity: 'prayer_session',
      targetTable: 'prayer.prayer_sessions',
      row,
      existingId: existingSessionId,
    });
    const blessing = blessings.get(Number(row.id));
    const reviewerId = blessing ? await mappedUser(registry, blessing.bless_user_id) : null;
    if (blessing && !reviewerId) {
      stats.skipped += 1;
      continue;
    }
    const approval = normalizeLegacyApproval(row, blessing, ownerId, reviewerId);
    const chatImports = [];
    for (const chat of chatsBySession.get(Number(row.id)) ?? []) {
      const memberId = await mappedUser(registry, chat.user_id);
      if (!memberId) {
        stats.skipped += 1;
        continue;
      }
      const chatReservation = await registry.reserve({
        sourceEntity: 'translations_chats',
        legacyId: chat.id,
        targetService: 'prayer',
        targetEntity: 'session_message',
        targetTable: 'prayer.session_messages',
        row: chat,
      });
      if (chatReservation.unchanged) {
        stats.unchanged += 1;
        continue;
      }
      const present = await pools.prayer.query('SELECT 1 FROM prayer.session_messages WHERE id=$1', [
        chatReservation.targetId,
      ]);
      chatImports.push({ row: chat, memberId, reservation: chatReservation, needsInsert: present.rowCount === 0 });
    }
    const newChatImports = chatImports.filter((item) => item.needsInsert);
    const sessionPresent = await pools.prayer.query('SELECT 1 FROM prayer.prayer_sessions WHERE id=$1', [
      reservation.targetId,
    ]);
    if (newChatImports.length && sessionPresent.rowCount) {
      throw new Error(
        `Cannot append legacy chats to already imported final session ${row.id}; rebuild the populated clone`,
      );
    }
    const importPath = buildLegacyMessageImportPath(normalized, newChatImports.length > 0);
    const imported = importPath.initial;
    await transaction(pools.prayer, async (db) => {
      await db.query(
        `INSERT INTO prayer.prayer_sessions (
        id,created_by_user_id,visibility,format,urgency,status,name,description,cover_asset_id,
        prayer_source,prayer_text_id,prayer_category_id,prayer_name_snapshot,prayer_text_snapshot,prayer_category_name_snapshot,
        approval_required,recording_requested,transcription_requested,planned_at,planned_end_at,started_at,ended_at,
        cancelled_at,cancellation_reason,deleted_at,deleted_by_user_id,deletion_reason,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,TRUE,$16,$17,$18::timestamptz,
        $19::timestamptz,$20::timestamptz,$21::timestamptz,$22::timestamptz,$23,$24::timestamptz,$25,$26,
        $27::timestamptz,$27::timestamptz)
       ON CONFLICT (id) DO UPDATE SET visibility=EXCLUDED.visibility,format=EXCLUDED.format,
        urgency=EXCLUDED.urgency,status=EXCLUDED.status,name=EXCLUDED.name,
        description=EXCLUDED.description,cover_asset_id=EXCLUDED.cover_asset_id,prayer_source=EXCLUDED.prayer_source,
        prayer_text_id=EXCLUDED.prayer_text_id,prayer_category_id=EXCLUDED.prayer_category_id,
        prayer_name_snapshot=EXCLUDED.prayer_name_snapshot,prayer_text_snapshot=EXCLUDED.prayer_text_snapshot,
        prayer_category_name_snapshot=EXCLUDED.prayer_category_name_snapshot,
        recording_requested=EXCLUDED.recording_requested,transcription_requested=EXCLUDED.transcription_requested,
        planned_at=EXCLUDED.planned_at,planned_end_at=EXCLUDED.planned_end_at,started_at=EXCLUDED.started_at,
        ended_at=EXCLUDED.ended_at,cancelled_at=EXCLUDED.cancelled_at,cancellation_reason=EXCLUDED.cancellation_reason,
        deleted_at=EXCLUDED.deleted_at,deleted_by_user_id=EXCLUDED.deleted_by_user_id,
        deletion_reason=EXCLUDED.deletion_reason,updated_at=CURRENT_TIMESTAMP`,
        [
          reservation.targetId,
          ownerId,
          imported.visibility,
          imported.format,
          imported.urgency,
          imported.status,
          row.name,
          row.description,
          coverAssetId,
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
          imported.deletedAt,
          imported.deletedByUserId,
          imported.deletionReason,
          imported.createdAt,
        ],
      );
      await db.query(
        `INSERT INTO prayer.session_members
        (session_id,user_id,role,voice_role,status,joined_at,created_at,updated_at)
       VALUES ($1,$2,'host','speaker','active',$3::timestamptz,$3::timestamptz,$3::timestamptz)
       ON CONFLICT (session_id,user_id) DO UPDATE SET role='host',voice_role='speaker',status='active',updated_at=CURRENT_TIMESTAMP`,
        [reservation.targetId, ownerId, imported.createdAt],
      );
      await db.query(
        `INSERT INTO prayer.session_likes (session_id,user_id,created_at)
       VALUES ($1,$2,$3::timestamptz) ON CONFLICT (session_id,user_id) DO NOTHING`,
        [reservation.targetId, ownerId, imported.createdAt],
      );
      await db.query('DELETE FROM prayer.session_approvals WHERE session_id=$1', [reservation.targetId]);
      await db.query(
        `INSERT INTO prayer.session_approvals
          (session_id,content_revision,request_number,status,requested_by_user_id,assigned_to_user_id,
           reviewed_by_user_id,requested_at,expires_at,reviewed_at,reason,updated_at)
         VALUES ($1,1,$2,$3,$4,$5,$5,$6::timestamptz,$7::timestamptz,$8::timestamptz,$9,CURRENT_TIMESTAMP)`,
        [
          reservation.targetId,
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
      if (Number(row.roomID) !== 0) {
        const credentials = seal(
          {
            roomID: String(row.roomID),
            listenerPin: String(row.listener_pin),
            speakerPin: String(row.speaker_pin),
            coturnUser: String(row.coturn_user),
            coturnPass: String(row.coturn_pass),
          },
          environment.MEDIA_CREDENTIAL_SECRET,
          true,
        );
        await db.query(
          `INSERT INTO prayer.session_integrations (session_id,provider,media_room_external_id,media_credentials,status,updated_at)
           VALUES ($1,'legacy-php',$2,$3,$4,CURRENT_TIMESTAMP)
           ON CONFLICT (session_id) DO UPDATE SET media_room_external_id=EXCLUDED.media_room_external_id,
            media_credentials=EXCLUDED.media_credentials,status=EXCLUDED.status,updated_at=CURRENT_TIMESTAMP`,
          [
            reservation.targetId,
            String(row.roomID),
            credentials,
            importPath.requiresLiveTransition
              ? 'ready'
              : ['finished', 'cancelled'].includes(normalized.status)
                ? 'closed'
                : 'ready',
          ],
        );
      }
      for (const chat of newChatImports) {
        await db.query(
          `INSERT INTO prayer.session_members
            (session_id,user_id,role,voice_role,status,joined_at,created_at,updated_at)
           VALUES ($1,$2,'member','listener','active',$3::timestamptz,$3::timestamptz,$3::timestamptz)
           ON CONFLICT (session_id,user_id) DO UPDATE SET status='active',left_at=NULL,updated_at=CURRENT_TIMESTAMP`,
          [reservation.targetId, chat.memberId, chat.row.date_add],
        );
      }
      if (importPath.requiresLiveTransition) {
        await db.query("UPDATE prayer.prayer_sessions SET status='live',started_at=$2::timestamptz WHERE id=$1", [
          reservation.targetId,
          normalized.startedAt,
        ]);
      }
      for (const chat of chatImports) {
        if (chat.needsInsert) {
          await db.query(
            `INSERT INTO prayer.session_messages (id,session_id,user_id,body,status,created_at)
             VALUES ($1,$2,$3,$4,'published',$5::timestamptz)`,
            [chat.reservation.targetId, reservation.targetId, chat.memberId, chat.row.message, chat.row.date_add],
          );
        } else {
          await db.query("UPDATE prayer.session_messages SET user_id=$2,body=$3,status='published' WHERE id=$1", [
            chat.reservation.targetId,
            chat.memberId,
            chat.row.message,
          ]);
        }
      }
      if (importPath.requiresLiveTransition) {
        await db.query(
          `UPDATE prayer.prayer_sessions SET status='finished',started_at=$2::timestamptz,
             ended_at=$3::timestamptz WHERE id=$1`,
          [reservation.targetId, normalized.startedAt, normalized.endedAt],
        );
        if (Number(row.roomID) !== 0) {
          await db.query("UPDATE prayer.session_integrations SET status='closed' WHERE session_id=$1", [
            reservation.targetId,
          ]);
        }
      }
    });
    await registry.complete({
      sourceEntity: 'translations',
      legacyId: row.id,
      targetService: 'prayer',
      checksum: reservation.checksum,
      metadata: { normalizedStatus: normalized.status, legacyStatusId: row.status_id },
    });
    for (const chat of chatImports) {
      await registry.complete({
        sourceEntity: 'translations_chats',
        legacyId: chat.row.id,
        targetService: 'prayer',
        checksum: chat.reservation.checksum,
      });
      stats.insertedOrUpdated += 1;
    }
    const result = { id: reservation.targetId, unchanged: reservation.unchanged };
    if (row.invite) {
      const invitationHash = digest(row.invite);
      const existingInvitation = await pools.prayer.query(
        'SELECT id::text AS id FROM prayer.session_invitations WHERE token_hash=$1',
        [invitationHash],
      );
      const invitation = await registry.reserve({
        sourceEntity: 'translation_invitations',
        legacyId: `${row.id}:legacy`,
        targetService: 'prayer',
        targetEntity: 'session_invitation',
        targetTable: 'prayer.session_invitations',
        row: { translation_id: row.id, invite: row.invite },
        existingId: existingInvitation.rows[0]?.id ?? null,
      });
      await pools.prayer.query(
        `INSERT INTO prayer.session_invitations
          (id,session_id,created_by_user_id,token_hash,token_ciphertext,legacy_permanent,expires_at,max_uses,created_at)
         VALUES ($1,$2,$3,$4,$5,TRUE,'9999-12-31T23:59:59Z'::timestamptz,NULL,$6::timestamptz)
         ON CONFLICT (id) DO UPDATE SET token_hash=EXCLUDED.token_hash,token_ciphertext=EXCLUDED.token_ciphertext,
          legacy_permanent=TRUE,revoked_at=NULL`,
        [
          invitation.targetId,
          result.id,
          ownerId,
          invitationHash,
          seal(row.invite, environment.PRAYER_INVITATION_ENCRYPTION_KEY),
          row.date_add,
        ],
      );
      await registry.complete({
        sourceEntity: 'translation_invitations',
        legacyId: `${row.id}:legacy`,
        targetService: 'prayer',
        checksum: invitation.checksum,
      });
    }
    let recordingJobId = null;
    if (row.saveMediaTranslationUrl) {
      const recording = await pools.prayer.query(
        `INSERT INTO prayer.media_jobs
          (session_id,kind,provider,idempotency_key,status,attempt_count,result_storage_key,created_at,completed_at,updated_at)
         VALUES ($1,'recording','legacy-php',$2,'succeeded',1,$3,$4::timestamptz,$4::timestamptz,$4::timestamptz)
         ON CONFLICT (idempotency_key) DO UPDATE SET result_storage_key=EXCLUDED.result_storage_key,status='succeeded'
         RETURNING id::text`,
        [
          result.id,
          `legacy-translation-${row.id}-recording`,
          row.saveMediaTranslationUrl,
          row.saveMediaTranslation_date_add ?? row.date_end ?? row.date_add,
        ],
      );
      recordingJobId = recording.rows[0].id;
    }
    if (row.transcribation) {
      if (!recordingJobId) throw new Error(`Legacy transcription ${row.id} has no recording source`);
      await pools.prayer.query(
        `INSERT INTO prayer.media_jobs
          (session_id,kind,provider,idempotency_key,status,attempt_count,source_job_id,
           transcription_text,created_at,completed_at,updated_at)
         VALUES ($1,'transcription','legacy-php',$2,'succeeded',1,$3,$4,$5::timestamptz,$5::timestamptz,$5::timestamptz)
         ON CONFLICT (idempotency_key) DO UPDATE SET source_job_id=EXCLUDED.source_job_id,
          transcription_text=EXCLUDED.transcription_text,status='succeeded'`,
        [
          result.id,
          `legacy-translation-${row.id}-transcription`,
          recordingJobId,
          row.transcribation,
          row.transcribation_date_add ?? row.date_add,
        ],
      );
    }
    if (blessing)
      await registry.bindComposite({
        sourceEntity: 'translations_blessed',
        legacyId: blessing.id,
        targetService: 'prayer',
        targetEntity: 'session_approval',
        targetId: result.id,
        row: blessing,
      });
    stats[result.unchanged ? 'unchanged' : 'insertedOrUpdated'] += 1;
  }

  for (const row of tables.translations_users) {
    const sessionId = await registry.targetId('translations', row.translation_id, 'prayer');
    const memberId = await mappedUser(registry, row.user_id);
    if (!sessionId || !memberId) {
      stats.skipped += 1;
      continue;
    }
    const sourceSession = tables.translations.find((session) => Number(session.id) === Number(row.translation_id));
    const ownerId = sourceSession ? await mappedUser(registry, sourceSession.owner_id) : null;
    const active = memberId === ownerId || Boolean(Number(row.active));
    const leftAt = active ? null : (row.date_update ?? row.date_add);
    await pools.prayer.query(
      `INSERT INTO prayer.session_members (session_id,user_id,role,voice_role,status,joined_at,left_at,created_at,updated_at)
       VALUES ($1,$2,'member','listener',$3,$4::timestamptz,$5::timestamptz,$4::timestamptz,COALESCE($5::timestamptz,$4::timestamptz))
       ON CONFLICT (session_id,user_id) DO UPDATE SET status=EXCLUDED.status,joined_at=EXCLUDED.joined_at,
        left_at=EXCLUDED.left_at,updated_at=EXCLUDED.updated_at`,
      [sessionId, memberId, active ? 'active' : 'left', row.date_add, leftAt],
    );
    await registry.bindComposite({
      sourceEntity: 'translations_users',
      legacyId: row.id,
      targetService: 'prayer',
      targetEntity: 'session_member',
      targetId: `${sessionId}:${memberId}`,
      row,
    });
    stats.insertedOrUpdated += 1;
  }

  for (const row of tables.translations_users_likes) {
    const sessionId = await registry.targetId('translations', row.translation_id, 'prayer');
    const likerId = await mappedUser(registry, row.user_id);
    if (!sessionId || !likerId) {
      stats.skipped += 1;
      continue;
    }
    await pools.prayer.query(
      `INSERT INTO prayer.session_likes (session_id,user_id,created_at) VALUES ($1,$2,$3::timestamptz)
       ON CONFLICT (session_id,user_id) DO NOTHING`,
      [sessionId, likerId, row.date_add],
    );
    await registry.bindComposite({
      sourceEntity: 'translations_users_likes',
      legacyId: row.id,
      targetService: 'prayer',
      targetEntity: 'session_like',
      targetId: `${sessionId}:${likerId}`,
      row,
    });
    stats.insertedOrUpdated += 1;
  }

  return stats;
}
