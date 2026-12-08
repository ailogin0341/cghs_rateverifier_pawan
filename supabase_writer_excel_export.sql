-- ============================================================================
-- FINAL SAFE, NON-DESTRUCTIVE MIGRATION: MASTER EXCEL EXPORT TRACKING
-- Verified against public.profiles, public.writer_claims, and auth.users.
-- Safe to execute multiple times (idempotent, preserves all existing data).
-- ============================================================================

-- 1. Ensure public.is_active_unit_staff() exists and permits ONLY active,
--    approved Admin and User accounts (never Writers, pending/inactive, or anon).
CREATE OR REPLACE FUNCTION public.is_active_unit_staff()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE auth.uid() IS NOT NULL
      AND p.id = auth.uid()
      AND p.status = 'active'
      AND COALESCE(p.approval_status, 'approved') = 'approved'
      AND p.role IN ('admin', 'user')
  );
$$;

REVOKE ALL ON FUNCTION public.is_active_unit_staff() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_active_unit_staff() TO authenticated, service_role;

-- 2. Non-destructive backfill of any writer_claims.claim_items stored in fallback work rows
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'writer_claims' AND column_name = 'claim_items'
  ) THEN
    UPDATE public.writer_claims wc
    SET claim_items = uw.content->'claimItems'
    FROM public.user_work uw
    WHERE uw.id = ('__writer_claim_items__::' || wc.id)
      AND (wc.claim_items IS NULL OR jsonb_array_length(wc.claim_items) = 0)
      AND jsonb_typeof(uw.content->'claimItems') = 'array'
      AND jsonb_array_length(uw.content->'claimItems') > 0;
  END IF;
END $$;

-- 3. Export Batches Table (prevents overlapping unconfirmed batches at DB level)
CREATE TABLE IF NOT EXISTS public.writer_export_batches (
  id TEXT PRIMARY KEY,
  batch_code TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_confirmation'
    CHECK (status IN ('pending_confirmation', 'confirmed')),
  record_count INTEGER NOT NULL DEFAULT 0 CHECK (record_count >= 0),
  total_amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  claim_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  exported_by TEXT NOT NULL DEFAULT '',
  exported_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  exported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  confirmed_by TEXT,
  confirmed_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  confirmed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_writer_export_batches_exported_at
  ON public.writer_export_batches (exported_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_writer_export_single_pending
  ON public.writer_export_batches ((1))
  WHERE status = 'pending_confirmation';

-- 4. Individual Exported Accepted Claims Table (immutable Claim IDs & import status)
CREATE TABLE IF NOT EXISTS public.writer_exported_claims (
  claim_id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES public.writer_claims(id) ON DELETE RESTRICT,
  item_id TEXT NOT NULL,
  batch_id TEXT NOT NULL REFERENCES public.writer_export_batches(id) ON DELETE RESTRICT,
  cisf_no TEXT NOT NULL,
  rank TEXT NOT NULL DEFAULT '',
  personnel_name TEXT NOT NULL DEFAULT '',
  hospital_name TEXT NOT NULL DEFAULT '',
  patient_relation TEXT NOT NULL DEFAULT '',
  amount_claimed NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (amount_claimed >= 0),
  import_status TEXT NOT NULL DEFAULT 'exported_pending'
    CHECK (import_status IN ('exported_pending', 'confirmed')),
  exported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  confirmed_at TIMESTAMPTZ,
  confirmed_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_writer_exported_claims_batch
  ON public.writer_exported_claims (batch_id);

CREATE INDEX IF NOT EXISTS idx_writer_exported_claims_application
  ON public.writer_exported_claims (application_id);

CREATE INDEX IF NOT EXISTS idx_writer_exported_claims_status
  ON public.writer_exported_claims (import_status);

-- Ensure application_id foreign key exists even if table was created earlier without it
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.writer_exported_claims'::regclass
      AND conname = 'writer_exported_claims_application_id_fkey'
  ) THEN
    BEGIN
      ALTER TABLE public.writer_exported_claims
        ADD CONSTRAINT writer_exported_claims_application_id_fkey
        FOREIGN KEY (application_id) REFERENCES public.writer_claims(id) ON DELETE RESTRICT NOT VALID;
      ALTER TABLE public.writer_exported_claims
        VALIDATE CONSTRAINT writer_exported_claims_application_id_fkey;
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;
END $$;

-- 5. Updated-at triggers (non-destructive)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'set_updated_at' AND pronamespace = 'public'::regnamespace) THEN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_writer_export_batches_updated_at') THEN
      CREATE TRIGGER trg_writer_export_batches_updated_at
        BEFORE UPDATE ON public.writer_export_batches
        FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_writer_exported_claims_updated_at') THEN
      CREATE TRIGGER trg_writer_exported_claims_updated_at
        BEFORE UPDATE ON public.writer_exported_claims
        FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
    END IF;
  END IF;
END $$;

-- 6. Immutability & Integrity Protection Triggers
CREATE OR REPLACE FUNCTION public.protect_writer_export_batches()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_allow_unimported_cleanup BOOLEAN :=
    COALESCE(current_setting('cisf.allow_unimported_claim_delete', true), '') = 'on';
BEGIN
  IF OLD.status = 'confirmed' THEN
    RAISE EXCEPTION 'Confirmed export batches are locked and cannot be modified.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF v_allow_unimported_cleanup AND OLD.status = 'pending_confirmation' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Export batch records cannot be deleted.';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.batch_code IS DISTINCT FROM OLD.batch_code
    OR NEW.exported_by IS DISTINCT FROM OLD.exported_by
    OR NEW.exported_at IS DISTINCT FROM OLD.exported_at
  THEN
    RAISE EXCEPTION 'Export batch identifiers, claim list, and snapshot fields are immutable.';
  END IF;

  IF (
    NEW.record_count IS DISTINCT FROM OLD.record_count
    OR NEW.total_amount IS DISTINCT FROM OLD.total_amount
    OR NEW.claim_ids IS DISTINCT FROM OLD.claim_ids
  ) AND NOT (v_allow_unimported_cleanup AND OLD.status = 'pending_confirmation' AND NEW.status = 'pending_confirmation') THEN
    RAISE EXCEPTION 'Export batch identifiers, claim list, and snapshot fields are immutable.';
  END IF;

  IF NEW.status NOT IN ('pending_confirmation', 'confirmed') THEN
    RAISE EXCEPTION 'Invalid export batch status.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_writer_export_batches_protect ON public.writer_export_batches;
CREATE TRIGGER trg_writer_export_batches_protect
  BEFORE UPDATE OR DELETE ON public.writer_export_batches
  FOR EACH ROW EXECUTE FUNCTION public.protect_writer_export_batches();

CREATE OR REPLACE FUNCTION public.enforce_writer_exported_claim_accepted()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.writer_claims wc
    WHERE wc.id = NEW.application_id
      AND wc.status = 'Accepted'
  ) THEN
    RAISE EXCEPTION 'Only Accepted medical claims can be exported.';
  END IF;

  IF NEW.import_status <> 'exported_pending' THEN
    RAISE EXCEPTION 'Newly exported claims must start with exported_pending status.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_writer_exported_claims_require_accepted ON public.writer_exported_claims;
CREATE TRIGGER trg_writer_exported_claims_require_accepted
  BEFORE INSERT ON public.writer_exported_claims
  FOR EACH ROW EXECUTE FUNCTION public.enforce_writer_exported_claim_accepted();

CREATE OR REPLACE FUNCTION public.protect_writer_exported_claims()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_allow_unimported_cleanup BOOLEAN :=
    COALESCE(current_setting('cisf.allow_unimported_claim_delete', true), '') = 'on';
BEGIN
  IF OLD.import_status = 'confirmed' THEN
    RAISE EXCEPTION 'Confirmed imported claims are locked and cannot be modified.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF v_allow_unimported_cleanup AND OLD.import_status = 'exported_pending' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Exported claim tracking records cannot be deleted.';
  END IF;

  IF NEW.claim_id IS DISTINCT FROM OLD.claim_id
    OR NEW.application_id IS DISTINCT FROM OLD.application_id
    OR NEW.item_id IS DISTINCT FROM OLD.item_id
    OR NEW.batch_id IS DISTINCT FROM OLD.batch_id
    OR NEW.cisf_no IS DISTINCT FROM OLD.cisf_no
    OR NEW.rank IS DISTINCT FROM OLD.rank
    OR NEW.personnel_name IS DISTINCT FROM OLD.personnel_name
    OR NEW.hospital_name IS DISTINCT FROM OLD.hospital_name
    OR NEW.patient_relation IS DISTINCT FROM OLD.patient_relation
    OR NEW.amount_claimed IS DISTINCT FROM OLD.amount_claimed
    OR NEW.exported_at IS DISTINCT FROM OLD.exported_at
  THEN
    RAISE EXCEPTION 'Exported Claim IDs and claim data are immutable.';
  END IF;

  IF NEW.import_status NOT IN ('exported_pending', 'confirmed') THEN
    RAISE EXCEPTION 'Invalid exported claim import status.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_writer_exported_claims_protect ON public.writer_exported_claims;
CREATE TRIGGER trg_writer_exported_claims_protect
  BEFORE UPDATE OR DELETE ON public.writer_exported_claims
  FOR EACH ROW EXECUTE FUNCTION public.protect_writer_exported_claims();

-- Protect Accepted applications in public.writer_claims from being reverted or mutated
CREATE OR REPLACE FUNCTION public.protect_accepted_writer_claims()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_allow_unimported_cleanup BOOLEAN :=
    COALESCE(current_setting('cisf.allow_unimported_claim_delete', true), '') = 'on';
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'Accepted' AND NOT v_allow_unimported_cleanup THEN
      RAISE EXCEPTION 'Accepted medical claim applications cannot be deleted.';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.status = 'Accepted' AND NOT v_allow_unimported_cleanup THEN
    IF NEW.id IS DISTINCT FROM OLD.id
      OR NEW.status IS DISTINCT FROM OLD.status
      OR NEW.claim_items IS DISTINCT FROM OLD.claim_items
      OR NEW.cisf_no IS DISTINCT FROM OLD.cisf_no
      OR NEW.rank IS DISTINCT FROM OLD.rank
      OR NEW.personnel_name IS DISTINCT FROM OLD.personnel_name
      OR NEW.hospital_name IS DISTINCT FROM OLD.hospital_name
      OR NEW.patient_relation IS DISTINCT FROM OLD.patient_relation
      OR NEW.amount_claimed IS DISTINCT FROM OLD.amount_claimed
    THEN
      RAISE EXCEPTION 'Accepted medical claim applications and Claim IDs are immutable.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_writer_claims_protect_accepted ON public.writer_claims;
CREATE TRIGGER trg_writer_claims_protect_accepted
  BEFORE UPDATE OR DELETE ON public.writer_claims
  FOR EACH ROW EXECUTE FUNCTION public.protect_accepted_writer_claims();

-- 7. Atomic Transactional RPCs for Batch Creation & Import Confirmation
CREATE OR REPLACE FUNCTION public.create_writer_excel_export_batch(
  p_batch_id TEXT,
  p_batch_code TEXT,
  p_exported_by TEXT,
  p_exported_by_user_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_pending_batch RECORD;
  v_rows JSONB := '[]'::jsonb;
  v_record_count INTEGER := 0;
  v_total_amount NUMERIC(14,2) := 0;
  v_claim_ids JSONB := '[]'::jsonb;
  v_inserted_batch JSONB;
BEGIN
  IF COALESCE(auth.role(), '') = 'anon'
    OR (auth.uid() IS NOT NULL AND NOT public.is_active_unit_staff())
    OR (COALESCE(auth.role(), '') NOT IN ('', 'service_role') AND NOT public.is_active_unit_staff())
  THEN
    RAISE EXCEPTION 'Access denied: active Admin or User privileges required.' USING ERRCODE = '42501';
  END IF;

  IF p_exported_by_user_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = p_exported_by_user_id
      AND p.status = 'active'
      AND COALESCE(p.approval_status, 'approved') = 'approved'
      AND p.role IN ('admin', 'user')
  ) THEN
    RAISE EXCEPTION 'Access denied: active Admin or User privileges required.' USING ERRCODE = '42501';
  END IF;

  IF NULLIF(TRIM(COALESCE(p_batch_id, '')), '') IS NULL
    OR NULLIF(TRIM(COALESCE(p_batch_code, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Batch ID and Batch Code are required.' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cisf_writer_excel_export_lock'));

  SELECT id, batch_code
  INTO v_pending_batch
  FROM public.writer_export_batches
  WHERE status = 'pending_confirmation'
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'PENDING_BATCH_EXISTS',
      'error', 'An unconfirmed export batch is already pending confirmation. Please re-download it or confirm it before creating a new batch.',
      'activeBatchId', v_pending_batch.id
    );
  END IF;

  WITH expanded_apps AS (
    SELECT
      wc.id AS application_id,
      COALESCE(wc.reviewed_at, wc.forwarded_at, wc.created_at) AS sort_ts,
      CASE
        WHEN jsonb_typeof(wc.claim_items) = 'array' AND jsonb_array_length(wc.claim_items) > 0
          THEN wc.claim_items
        ELSE jsonb_build_array(
          jsonb_build_object(
            'id', wc.id || '-1',
            'cisfNo', wc.cisf_no,
            'rank', wc.rank,
            'personnelName', wc.personnel_name,
            'hospitalName', wc.hospital_name,
            'patientRelation', COALESCE(NULLIF(TRIM(wc.patient_relation), ''), 'Self'),
            'amountClaimed', wc.amount_claimed
          )
        )
      END AS items_json
    FROM public.writer_claims wc
    WHERE wc.status = 'Accepted'
  ),
  flat_items AS (
    SELECT
      ea.application_id,
      ea.sort_ts,
      elem.ord::INTEGER AS item_ord,
      COALESCE(NULLIF(TRIM(elem.val->>'id'), ''), ea.application_id || '-' || elem.ord::TEXT) AS raw_item_id,
      TRIM(COALESCE(elem.val->>'cisfNo', elem.val->>'cisf_no', '')) AS cisf_no,
      TRIM(COALESCE(elem.val->>'rank', '')) AS rank,
      TRIM(COALESCE(elem.val->>'personnelName', elem.val->>'personnel_name', '')) AS personnel_name,
      TRIM(COALESCE(elem.val->>'hospitalName', elem.val->>'hospital_name', '')) AS hospital_name,
      COALESCE(
        NULLIF(TRIM(COALESCE(elem.val->>'patientRelation', elem.val->>'patient_relation', '')), ''),
        'Self'
      ) AS patient_relation,
      ROUND(
        COALESCE(
          NULLIF(TRIM(COALESCE(elem.val->>'amountClaimed', elem.val->>'amount_claimed', '')), '')::NUMERIC,
          0
        ),
        2
      ) AS amount_claimed
    FROM expanded_apps ea
    CROSS JOIN LATERAL jsonb_array_elements(ea.items_json) WITH ORDINALITY AS elem(val, ord)
  ),
  dedup_items AS (
    SELECT
      fi.*,
      ROW_NUMBER() OVER (PARTITION BY fi.application_id, fi.raw_item_id ORDER BY fi.item_ord) AS dup_rn
    FROM flat_items fi
    WHERE fi.cisf_no <> '' OR fi.personnel_name <> '' OR fi.hospital_name <> ''
  ),
  keyed_items AS (
    SELECT
      ROW_NUMBER() OVER (ORDER BY di.sort_ts ASC, di.application_id ASC, di.item_ord ASC) AS ord,
      CASE
        WHEN di.dup_rn = 1 THEN di.raw_item_id
        ELSE di.raw_item_id || '-' || di.item_ord::TEXT
      END AS item_id,
      di.application_id,
      di.cisf_no,
      di.rank,
      di.personnel_name,
      di.hospital_name,
      di.patient_relation,
      di.amount_claimed
    FROM dedup_items di
  ),
  unexported AS (
    SELECT
      ki.ord,
      ki.application_id || '::' || ki.item_id AS claim_id,
      ki.application_id,
      ki.item_id,
      ki.cisf_no,
      ki.rank,
      ki.personnel_name,
      ki.hospital_name,
      ki.patient_relation,
      ki.amount_claimed
    FROM keyed_items ki
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.writer_exported_claims ec
      WHERE ec.claim_id = (ki.application_id || '::' || ki.item_id)
    )
  )
  SELECT
    COALESCE(jsonb_agg(to_jsonb(u) ORDER BY u.ord ASC), '[]'::jsonb),
    COUNT(*)::INTEGER,
    COALESCE(ROUND(SUM(u.amount_claimed), 2), 0),
    COALESCE(jsonb_agg(u.claim_id ORDER BY u.ord ASC), '[]'::jsonb)
  INTO v_rows, v_record_count, v_total_amount, v_claim_ids
  FROM unexported u;

  IF v_record_count = 0 THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'NO_NEW_CLAIMS',
      'error', 'No new claims pending for import.'
    );
  END IF;

  INSERT INTO public.writer_export_batches (
    id,
    batch_code,
    status,
    record_count,
    total_amount,
    claim_ids,
    exported_by,
    exported_by_user_id,
    exported_at
  )
  VALUES (
    TRIM(p_batch_id),
    TRIM(p_batch_code),
    'pending_confirmation',
    v_record_count,
    v_total_amount,
    v_claim_ids,
    COALESCE(NULLIF(TRIM(p_exported_by), ''), 'Staff'),
    COALESCE(p_exported_by_user_id, auth.uid()),
    v_now
  );

  INSERT INTO public.writer_exported_claims (
    claim_id,
    application_id,
    item_id,
    batch_id,
    cisf_no,
    rank,
    personnel_name,
    hospital_name,
    patient_relation,
    amount_claimed,
    import_status,
    exported_at
  )
  SELECT
    r->>'claim_id',
    r->>'application_id',
    r->>'item_id',
    TRIM(p_batch_id),
    r->>'cisf_no',
    r->>'rank',
    r->>'personnel_name',
    r->>'hospital_name',
    r->>'patient_relation',
    ROUND((r->>'amount_claimed')::NUMERIC, 2),
    'exported_pending',
    v_now
  FROM jsonb_array_elements(v_rows) AS r;

  SELECT to_jsonb(b)
  INTO v_inserted_batch
  FROM public.writer_export_batches b
  WHERE b.id = TRIM(p_batch_id);

  RETURN jsonb_build_object(
    'ok', TRUE,
    'batch', v_inserted_batch
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_writer_excel_export_batch(TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_writer_excel_export_batch(TEXT, TEXT, TEXT, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.confirm_writer_excel_export_batch(
  p_batch_id TEXT,
  p_confirmed_by TEXT,
  p_confirmed_by_user_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_batch RECORD;
  v_updated_batch JSONB;
  v_confirmed_claims_count INTEGER := 0;
BEGIN
  IF COALESCE(auth.role(), '') = 'anon'
    OR (auth.uid() IS NOT NULL AND NOT public.is_active_unit_staff())
    OR (COALESCE(auth.role(), '') NOT IN ('', 'service_role') AND NOT public.is_active_unit_staff())
  THEN
    RAISE EXCEPTION 'Access denied: active Admin or User privileges required.' USING ERRCODE = '42501';
  END IF;

  IF p_confirmed_by_user_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = p_confirmed_by_user_id
      AND p.status = 'active'
      AND COALESCE(p.approval_status, 'approved') = 'approved'
      AND p.role IN ('admin', 'user')
  ) THEN
    RAISE EXCEPTION 'Access denied: active Admin or User privileges required.' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cisf_writer_excel_export_lock'));

  SELECT *
  INTO v_batch
  FROM public.writer_export_batches
  WHERE id = TRIM(COALESCE(p_batch_id, ''))
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'NOT_FOUND',
      'error', 'Export batch not found.'
    );
  END IF;

  IF v_batch.status = 'confirmed' THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'alreadyConfirmed', TRUE,
      'batch', to_jsonb(v_batch)
    );
  END IF;

  UPDATE public.writer_exported_claims
  SET
    import_status = 'confirmed',
    confirmed_at = v_now,
    confirmed_by = COALESCE(NULLIF(TRIM(p_confirmed_by), ''), 'Staff'),
    updated_at = v_now
  WHERE batch_id = v_batch.id
    AND import_status = 'exported_pending';

  GET DIAGNOSTICS v_confirmed_claims_count = ROW_COUNT;

  IF v_confirmed_claims_count = 0 THEN
    RAISE EXCEPTION 'Export batch % has no pending claims to confirm.', v_batch.id USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.writer_export_batches
  SET
    status = 'confirmed',
    confirmed_by = COALESCE(NULLIF(TRIM(p_confirmed_by), ''), 'Staff'),
    confirmed_by_user_id = COALESCE(p_confirmed_by_user_id, auth.uid()),
    confirmed_at = v_now,
    updated_at = v_now
  WHERE id = v_batch.id;

  SELECT to_jsonb(b)
  INTO v_updated_batch
  FROM public.writer_export_batches b
  WHERE b.id = v_batch.id;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'alreadyConfirmed', FALSE,
    'confirmedCount', v_confirmed_claims_count,
    'batch', v_updated_batch
  );
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_writer_excel_export_batch(TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_writer_excel_export_batch(TEXT, TEXT, UUID) TO authenticated, service_role;

-- 8. Row-Level Security (Admin & Active Unit Users only; blocked for Writers & Anon)
ALTER TABLE public.writer_export_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.writer_exported_claims ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS writer_export_batches_staff_select ON public.writer_export_batches;
CREATE POLICY writer_export_batches_staff_select ON public.writer_export_batches
  FOR SELECT TO authenticated
  USING (public.is_active_unit_staff());

DROP POLICY IF EXISTS writer_export_batches_staff_insert ON public.writer_export_batches;
CREATE POLICY writer_export_batches_staff_insert ON public.writer_export_batches
  FOR INSERT TO authenticated
  WITH CHECK (public.is_active_unit_staff() AND status = 'pending_confirmation');

DROP POLICY IF EXISTS writer_export_batches_staff_update ON public.writer_export_batches;
CREATE POLICY writer_export_batches_staff_update ON public.writer_export_batches
  FOR UPDATE TO authenticated
  USING (public.is_active_unit_staff() AND status = 'pending_confirmation')
  WITH CHECK (public.is_active_unit_staff());

DROP POLICY IF EXISTS writer_exported_claims_staff_select ON public.writer_exported_claims;
CREATE POLICY writer_exported_claims_staff_select ON public.writer_exported_claims
  FOR SELECT TO authenticated
  USING (public.is_active_unit_staff());

DROP POLICY IF EXISTS writer_exported_claims_staff_insert ON public.writer_exported_claims;
CREATE POLICY writer_exported_claims_staff_insert ON public.writer_exported_claims
  FOR INSERT TO authenticated
  WITH CHECK (public.is_active_unit_staff() AND import_status = 'exported_pending');

DROP POLICY IF EXISTS writer_exported_claims_staff_update ON public.writer_exported_claims;
CREATE POLICY writer_exported_claims_staff_update ON public.writer_exported_claims
  FOR UPDATE TO authenticated
  USING (public.is_active_unit_staff() AND import_status = 'exported_pending')
  WITH CHECK (public.is_active_unit_staff());

REVOKE ALL ON public.writer_export_batches FROM anon;
REVOKE ALL ON public.writer_exported_claims FROM anon;
REVOKE DELETE ON public.writer_export_batches FROM authenticated;
REVOKE DELETE ON public.writer_exported_claims FROM authenticated;
GRANT SELECT, INSERT, UPDATE ON public.writer_export_batches TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.writer_exported_claims TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.writer_export_batches TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.writer_exported_claims TO service_role;

-- 9. Protect server-managed fallback user_work keys if user_work_own_all policy exists
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'user_work' AND policyname = 'user_work_own_all'
  ) THEN
    ALTER POLICY user_work_own_all ON public.user_work
      USING (
        auth.uid() = user_id
        AND id NOT LIKE '__claim_portal__::%'
        AND id NOT LIKE '__writer_meta__::%'
        AND id NOT LIKE '__writer_claim__::%'
        AND id NOT LIKE '__writer_claim_items__::%'
        AND id NOT LIKE '__nominal_roll__::%'
        AND id NOT LIKE '__writer_export_batch__::%'
        AND id NOT LIKE '__writer_export_claim__::%'
      )
      WITH CHECK (
        auth.uid() = user_id
        AND id NOT LIKE '__claim_portal__::%'
        AND id NOT LIKE '__writer_meta__::%'
        AND id NOT LIKE '__writer_claim__::%'
        AND id NOT LIKE '__writer_claim_items__::%'
        AND id NOT LIKE '__nominal_roll__::%'
        AND id NOT LIKE '__writer_export_batch__::%'
        AND id NOT LIKE '__writer_export_claim__::%'
      );
  END IF;
END $$;
