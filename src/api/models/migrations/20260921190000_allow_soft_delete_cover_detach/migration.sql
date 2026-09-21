CREATE OR REPLACE FUNCTION prayer.prepare_session_update() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
    content_changed BOOLEAN;
    cover_detach_for_deletion BOOLEAN;
BEGIN
    IF NEW.id <> OLD.id OR NEW.created_by_user_id <> OLD.created_by_user_id THEN
        RAISE EXCEPTION 'Session identity/creator cannot be changed';
    END IF;
    IF NEW.status <> OLD.status AND NOT (
        (OLD.status = 'draft' AND NEW.status IN ('scheduled', 'cancelled')) OR
        (OLD.status = 'scheduled' AND NEW.status IN ('draft', 'live', 'cancelled')) OR
        (OLD.status = 'live' AND NEW.status = 'finished')
    ) THEN RAISE EXCEPTION 'Invalid session transition: % -> %', OLD.status, NEW.status; END IF;

    NEW.content_revision := OLD.content_revision;
    content_changed :=
        ROW(NEW.name, NEW.description, NEW.visibility, NEW.format, NEW.urgency, NEW.cover_asset_id,
            NEW.prayer_source, NEW.prayer_name_snapshot, NEW.prayer_text_snapshot, NEW.prayer_category_name_snapshot,
            NEW.planned_at, NEW.planned_end_at, NEW.approval_required, NEW.recording_requested,
            NEW.transcription_requested)
        IS DISTINCT FROM
        ROW(OLD.name, OLD.description, OLD.visibility, OLD.format, OLD.urgency, OLD.cover_asset_id,
            OLD.prayer_source, OLD.prayer_name_snapshot, OLD.prayer_text_snapshot, OLD.prayer_category_name_snapshot,
            OLD.planned_at, OLD.planned_end_at, OLD.approval_required, OLD.recording_requested,
            OLD.transcription_requested)
        OR (NEW.prayer_text_id IS NOT NULL AND NEW.prayer_text_id IS DISTINCT FROM OLD.prayer_text_id)
        OR (NEW.prayer_category_id IS NOT NULL AND NEW.prayer_category_id IS DISTINCT FROM OLD.prayer_category_id);

    cover_detach_for_deletion :=
        OLD.deleted_at IS NULL
        AND NEW.deleted_at IS NOT NULL
        AND OLD.cover_asset_id IS NOT NULL
        AND NEW.cover_asset_id IS NULL
        AND ROW(NEW.name, NEW.description, NEW.visibility, NEW.format, NEW.urgency,
                NEW.prayer_source, NEW.prayer_text_id, NEW.prayer_category_id, NEW.prayer_name_snapshot,
                NEW.prayer_text_snapshot, NEW.prayer_category_name_snapshot, NEW.planned_at, NEW.planned_end_at,
                NEW.approval_required, NEW.recording_requested, NEW.transcription_requested)
            IS NOT DISTINCT FROM
            ROW(OLD.name, OLD.description, OLD.visibility, OLD.format, OLD.urgency,
                OLD.prayer_source, OLD.prayer_text_id, OLD.prayer_category_id, OLD.prayer_name_snapshot,
                OLD.prayer_text_snapshot, OLD.prayer_category_name_snapshot, OLD.planned_at, OLD.planned_end_at,
                OLD.approval_required, OLD.recording_requested, OLD.transcription_requested);

    IF content_changed AND NOT cover_detach_for_deletion THEN
        IF OLD.status NOT IN ('draft', 'scheduled') OR NEW.status NOT IN ('draft', 'scheduled', 'cancelled') THEN
            RAISE EXCEPTION 'Content/schedule can only change before a session starts';
        END IF;
        NEW.content_revision := OLD.content_revision + 1;
    END IF;
    NEW.updated_at := CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$;
