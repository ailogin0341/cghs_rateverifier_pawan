BEGIN;

-- ============================================================================
-- FINAL VALIDATED MIGRATION: UNIFIED PUBLIC MEDICAL CLAIM STATUS
-- Safe, idempotent, non-destructive migration wrapped in BEGIN ... COMMIT.
-- Preserves all existing auth functions, RLS policies, Master Register upload/
-- delete/replace workflows, financial calculations, and Excel formats.
-- ============================================================================

-- 1. Enhance public.nominal_roll for Column D (Account No) via keyed HMAC-SHA256
--    Never stores raw Account Numbers; account_hash is hidden from Writers and public clients.
ALTER TABLE IF EXISTS public.nominal_roll
  ADD COLUMN IF NOT EXISTS account_hash TEXT NOT NULL DEFAULT '';

ALTER TABLE IF EXISTS public.nominal_roll
  ADD COLUMN IF NOT EXISTS masked_account TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_nominal_roll_cisf_account_hash
  ON public.nominal_roll (cisf_no, account_hash)
  WHERE account_hash <> '';

-- Enforce column-level SELECT protection on public.nominal_roll without altering existing RLS policies.
-- Writers are already blocked by nominal_roll_staff_select (is_active_unit_staff()); this also ensures
-- account_hash cannot be read via any authenticated or public SELECT query (only server service_role).
REVOKE SELECT ON public.nominal_roll FROM PUBLIC, anon, authenticated;
GRANT SELECT (cisf_no, rank, full_name, masked_account, updated_by, created_at, updated_at)
  ON public.nominal_roll TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.nominal_roll TO service_role;

-- 2. Non-destructive lookup indexes on public.writer_claims for CISF-scoped Unified Status queries
CREATE INDEX IF NOT EXISTS idx_writer_claims_cisf_status
  ON public.writer_claims (cisf_no, status);

CREATE INDEX IF NOT EXISTS idx_writer_claims_items_gin
  ON public.writer_claims USING GIN (claim_items jsonb_path_ops);

-- 3. Persistent 1-to-1 backend reconciliation table (only verified 1-to-1 or staff-confirmed links)
CREATE TABLE IF NOT EXISTS public.writer_claim_reconciliations (
  claim_id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES public.writer_claims(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  cisf_no_norm TEXT NOT NULL,
  medical_claim_key TEXT NOT NULL UNIQUE REFERENCES public.medical_claims(claim_key) ON DELETE CASCADE,
  medical_batch_id TEXT NOT NULL DEFAULT '',
  writer_anchor_ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  match_method TEXT NOT NULL DEFAULT 'auto_one_to_one'
    CHECK (match_method IN ('auto_one_to_one', 'staff_confirmed')),
  reconciled_by TEXT NOT NULL,
  reconciled_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  reconciled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_writer_claim_reconciliations_app
  ON public.writer_claim_reconciliations (application_id);

CREATE INDEX IF NOT EXISTS idx_writer_claim_reconciliations_cisf
  ON public.writer_claim_reconciliations (cisf_no_norm);

CREATE INDEX IF NOT EXISTS idx_writer_claim_reconciliations_batch
  ON public.writer_claim_reconciliations (medical_batch_id);

-- 4. Staff confirmation queue for uncertain, ambiguous, or historical-update candidate matches
CREATE TABLE IF NOT EXISTS public.writer_claim_reconciliation_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_id TEXT NOT NULL,
  application_id TEXT NOT NULL REFERENCES public.writer_claims(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  cisf_no_norm TEXT NOT NULL,
  medical_claim_key TEXT NOT NULL REFERENCES public.medical_claims(claim_key) ON DELETE CASCADE,
  medical_batch_id TEXT NOT NULL DEFAULT '',
  uncertainty_reason TEXT NOT NULL
    CHECK (
      uncertainty_reason IN (
        'hospital_missing_in_master',
        'multiple_writer_candidates',
        'multiple_master_candidates',
        'both_sides_ambiguous',
        'historical_record_updated'
      )
    ),
  review_status TEXT NOT NULL DEFAULT 'pending_staff_confirmation'
    CHECK (review_status IN ('pending_staff_confirmation', 'confirmed', 'dismissed')),
  resolution_note TEXT NOT NULL DEFAULT '',
  resolved_by TEXT,
  resolved_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (claim_id, medical_claim_key)
);

CREATE INDEX IF NOT EXISTS idx_writer_claim_recon_reviews_status
  ON public.writer_claim_reconciliation_reviews (review_status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_writer_claim_recon_reviews_claim
  ON public.writer_claim_reconciliation_reviews (claim_id);

CREATE INDEX IF NOT EXISTS idx_writer_claim_recon_reviews_master
  ON public.writer_claim_reconciliation_reviews (medical_claim_key);

-- 5. Updated-at triggers (uses existing public.set_updated_at if present)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_proc
    WHERE proname = 'set_updated_at'
      AND pronamespace = 'public'::regnamespace
  ) THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_trigger
      WHERE tgname = 'trg_writer_claim_reconciliations_updated_at'
        AND tgrelid = 'public.writer_claim_reconciliations'::regclass
    ) THEN
      CREATE TRIGGER trg_writer_claim_reconciliations_updated_at
        BEFORE UPDATE ON public.writer_claim_reconciliations
        FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_trigger
      WHERE tgname = 'trg_writer_claim_recon_reviews_updated_at'
        AND tgrelid = 'public.writer_claim_reconciliation_reviews'::regclass
    ) THEN
      CREATE TRIGGER trg_writer_claim_recon_reviews_updated_at
        BEFORE UPDATE ON public.writer_claim_reconciliation_reviews
        FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
    END IF;
  END IF;
END $$;

-- 6. Strict RLS & table privileges (no anon access; no direct client INSERT/UPDATE/DELETE)
ALTER TABLE public.writer_claim_reconciliations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.writer_claim_reconciliation_reviews ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS writer_claim_reconciliations_staff_select
  ON public.writer_claim_reconciliations;
CREATE POLICY writer_claim_reconciliations_staff_select
  ON public.writer_claim_reconciliations
  FOR SELECT TO authenticated
  USING (public.is_active_unit_staff());

DROP POLICY IF EXISTS writer_claim_recon_reviews_staff_select
  ON public.writer_claim_reconciliation_reviews;
CREATE POLICY writer_claim_recon_reviews_staff_select
  ON public.writer_claim_reconciliation_reviews
  FOR SELECT TO authenticated
  USING (public.is_active_unit_staff());

REVOKE ALL ON public.writer_claim_reconciliations FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE ON public.writer_claim_reconciliations FROM authenticated;
GRANT SELECT ON public.writer_claim_reconciliations TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.writer_claim_reconciliations TO service_role;

REVOKE ALL ON public.writer_claim_reconciliation_reviews FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE ON public.writer_claim_reconciliation_reviews FROM authenticated;
GRANT SELECT ON public.writer_claim_reconciliation_reviews TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.writer_claim_reconciliation_reviews TO service_role;

-- 7. Keep reconciliation synchronized across Master Excel updates, rollbacks, and re-uploads.
--    Runs as SECURITY DEFINER so Master import/delete workflows never fail on table privileges
--    on writer_claim_reconciliations / writer_claim_reconciliation_reviews, and references only
--    guaranteed schema columns in medical_claims & claim_import_history.
CREATE OR REPLACE FUNCTION public.sync_writer_reconciliation_on_master_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_core_changed BOOLEAN;
  v_batch_changed BOOLEAN;
  v_batch_valid BOOLEAN := FALSE;
  v_batch_ts TIMESTAMPTZ;
  v_new_batch_id TEXT := NULLIF(TRIM(COALESCE(NEW.batch_id, '')), '');
BEGIN
  v_core_changed := (
    UPPER(REGEXP_REPLACE(TRIM(COALESCE(OLD.cisf_no_norm, OLD.cisf_no, '')), '\s+', '', 'g'))
      IS DISTINCT FROM UPPER(REGEXP_REPLACE(TRIM(COALESCE(NEW.cisf_no_norm, NEW.cisf_no, '')), '\s+', '', 'g'))
    OR ROUND(COALESCE(OLD.amount_claimed, 0)::NUMERIC, 2)
      IS DISTINCT FROM ROUND(COALESCE(NEW.amount_claimed, 0)::NUMERIC, 2)
    OR LOWER(REGEXP_REPLACE(COALESCE(NULLIF(TRIM(OLD.patient_relation), ''), 'Self'), '\s+', ' ', 'g'))
      IS DISTINCT FROM LOWER(REGEXP_REPLACE(COALESCE(NULLIF(TRIM(NEW.patient_relation), ''), 'Self'), '\s+', ' ', 'g'))
    OR LOWER(REGEXP_REPLACE(TRIM(COALESCE(OLD.hospital_name, '')), '\s+', ' ', 'g'))
      IS DISTINCT FROM LOWER(REGEXP_REPLACE(TRIM(COALESCE(NEW.hospital_name, '')), '\s+', ' ', 'g'))
  );

  v_batch_changed := COALESCE(OLD.batch_id, '') IS DISTINCT FROM COALESCE(NEW.batch_id, '');

  IF NOT v_core_changed AND NOT v_batch_changed THEN
    RETURN NEW;
  END IF;

  IF v_new_batch_id IS NOT NULL THEN
    SELECT TRUE, cih.created_at
    INTO v_batch_valid, v_batch_ts
    FROM public.claim_import_history cih
    WHERE cih.id = v_new_batch_id
    LIMIT 1;
  END IF;

  IF v_core_changed OR NOT COALESCE(v_batch_valid, FALSE) THEN
    DELETE FROM public.writer_claim_reconciliations
    WHERE medical_claim_key = NEW.claim_key;

    DELETE FROM public.writer_claim_reconciliation_reviews
    WHERE medical_claim_key = NEW.claim_key
      AND review_status = 'pending_staff_confirmation';

    RETURN NEW;
  END IF;

  -- If delete_claim_import_batch restored this row to an older snapshot batch whose timestamp
  -- predates the Writer claim lifecycle anchor, remove the reconciliation so the Writer claim
  -- reappears cleanly in Unified Public Claim Status.
  DELETE FROM public.writer_claim_reconciliations wcr
  WHERE wcr.medical_claim_key = NEW.claim_key
    AND COALESCE(v_batch_ts, NEW.created_at) < wcr.writer_anchor_ts;

  UPDATE public.writer_claim_reconciliations
  SET
    medical_batch_id = COALESCE(NEW.batch_id, ''),
    updated_at = NOW()
  WHERE medical_claim_key = NEW.claim_key
    AND medical_batch_id IS DISTINCT FROM COALESCE(NEW.batch_id, '');

  UPDATE public.writer_claim_reconciliation_reviews
  SET
    medical_batch_id = COALESCE(NEW.batch_id, ''),
    updated_at = NOW()
  WHERE medical_claim_key = NEW.claim_key
    AND review_status = 'pending_staff_confirmation'
    AND medical_batch_id IS DISTINCT FROM COALESCE(NEW.batch_id, '');

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_sync_writer_reconciliation_on_master_update ON public.medical_claims;
CREATE TRIGGER trg_sync_writer_reconciliation_on_master_update
  AFTER UPDATE ON public.medical_claims
  FOR EACH ROW EXECUTE FUNCTION public.sync_writer_reconciliation_on_master_update();

-- Remove any older draft overload
DROP FUNCTION IF EXISTS public.reconcile_writer_claims_with_master(TEXT, UUID);

-- 8. Caller-verified automatic 1-to-1 reconciliation + staff-confirmation queueing RPC.
--    No current_user bypass; verifies auth.role(), auth.uid(), and public.is_active_unit_staff(),
--    and derives audit identity strictly from public.profiles.
CREATE OR REPLACE FUNCTION public.reconcile_writer_claims_with_master(
  p_staff_user_id UUID DEFAULT NULL,
  p_target_batch_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_role TEXT := COALESCE(auth.role(), '');
  v_actor_user_id UUID;
  v_actor_name TEXT;
  v_batch_filter TEXT := NULLIF(TRIM(COALESCE(p_target_batch_id, '')), '');
  v_auto_reconciled_count INTEGER := 0;
  v_queued_uncertain_count INTEGER := 0;
BEGIN
  IF v_role = 'authenticated' THEN
    IF auth.uid() IS NULL OR NOT public.is_active_unit_staff() THEN
      RAISE EXCEPTION 'Access denied: active Admin or User privileges required.' USING ERRCODE = '42501';
    END IF;

    SELECT
      p.id,
      COALESCE(NULLIF(TRIM(p.username), ''), NULLIF(TRIM(p.full_name), ''), p.email)
    INTO v_actor_user_id, v_actor_name
    FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.status = 'active'
      AND COALESCE(p.approval_status, 'approved') = 'approved'
      AND p.role IN ('admin', 'user');
  ELSIF v_role = 'service_role' THEN
    IF p_staff_user_id IS NULL THEN
      RAISE EXCEPTION 'Access denied: verified active staff user ID is required.' USING ERRCODE = '42501';
    END IF;

    SELECT
      p.id,
      COALESCE(NULLIF(TRIM(p.username), ''), NULLIF(TRIM(p.full_name), ''), p.email)
    INTO v_actor_user_id, v_actor_name
    FROM public.profiles p
    WHERE p.id = p_staff_user_id
      AND p.status = 'active'
      AND COALESCE(p.approval_status, 'approved') = 'approved'
      AND p.role IN ('admin', 'user');
  ELSE
    RAISE EXCEPTION 'Access denied: active Admin or User privileges required.' USING ERRCODE = '42501';
  END IF;

  IF v_actor_user_id IS NULL OR NULLIF(TRIM(COALESCE(v_actor_name, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Access denied: verified active Admin or User profile not found.' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cisf_writer_claim_reconciliation_lock'));

  -- Remove pending review items already superseded by finalized reconciliations
  DELETE FROM public.writer_claim_reconciliation_reviews r
  WHERE r.review_status = 'pending_staff_confirmation'
    AND (
      EXISTS (SELECT 1 FROM public.writer_claim_reconciliations wcr WHERE wcr.claim_id = r.claim_id)
      OR EXISTS (SELECT 1 FROM public.writer_claim_reconciliations wcr WHERE wcr.medical_claim_key = r.medical_claim_key)
    );

  WITH expanded_apps AS (
    SELECT
      wc.id AS application_id,
      GREATEST(wc.created_at, COALESCE(wc.forwarded_at, wc.created_at)) AS app_anchor_ts,
      CASE
        WHEN jsonb_typeof(wc.claim_items) = 'array' AND jsonb_array_length(wc.claim_items) > 0
          THEN wc.claim_items
        ELSE jsonb_build_array(
          jsonb_build_object(
            'id', wc.id || '-1',
            'cisfNo', wc.cisf_no,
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
      ea.app_anchor_ts,
      elem.ord::INTEGER AS item_ord,
      COALESCE(NULLIF(TRIM(elem.val->>'id'), ''), ea.application_id || '-' || elem.ord::TEXT) AS raw_item_id,
      UPPER(REGEXP_REPLACE(TRIM(COALESCE(elem.val->>'cisfNo', elem.val->>'cisf_no', '')), '\s+', '', 'g')) AS cisf_no_norm,
      LOWER(REGEXP_REPLACE(TRIM(COALESCE(elem.val->>'hospitalName', elem.val->>'hospital_name', '')), '\s+', ' ', 'g')) AS hospital_norm,
      LOWER(REGEXP_REPLACE(COALESCE(NULLIF(TRIM(COALESCE(elem.val->>'patientRelation', elem.val->>'patient_relation', '')), ''), 'Self'), '\s+', ' ', 'g')) AS patient_norm,
      ROUND(
        CASE
          WHEN TRIM(COALESCE(elem.val->>'amountClaimed', elem.val->>'amount_claimed', '')) ~ '^[0-9]+(\.[0-9]+)?$'
            THEN TRIM(COALESCE(elem.val->>'amountClaimed', elem.val->>'amount_claimed', ''))::NUMERIC
          ELSE 0
        END,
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
    WHERE fi.cisf_no_norm <> '' AND fi.amount_claimed > 0
  ),
  keyed_writer AS (
    SELECT
      di.application_id,
      CASE
        WHEN di.dup_rn = 1 THEN di.raw_item_id
        ELSE di.raw_item_id || '-' || di.item_ord::TEXT
      END AS item_id,
      di.application_id || '::' || CASE
        WHEN di.dup_rn = 1 THEN di.raw_item_id
        ELSE di.raw_item_id || '-' || di.item_ord::TEXT
      END AS claim_id,
      di.cisf_no_norm,
      di.hospital_norm,
      di.patient_norm,
      di.amount_claimed,
      di.app_anchor_ts
    FROM dedup_items di
  ),
  unreconciled_writer AS (
    SELECT
      kw.claim_id,
      kw.application_id,
      kw.item_id,
      kw.cisf_no_norm,
      kw.hospital_norm,
      kw.patient_norm,
      kw.amount_claimed,
      GREATEST(kw.app_anchor_ts, COALESCE(ec.exported_at, kw.app_anchor_ts)) AS min_master_import_ts
    FROM keyed_writer kw
    LEFT JOIN public.writer_exported_claims ec
      ON ec.claim_id = kw.claim_id
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.writer_claim_reconciliations wcr
      WHERE wcr.claim_id = kw.claim_id
    )
  ),
  unreconciled_master AS (
    SELECT
      mc.claim_key,
      mc.batch_id AS medical_batch_id,
      UPPER(REGEXP_REPLACE(TRIM(COALESCE(mc.cisf_no_norm, mc.cisf_no, '')), '\s+', '', 'g')) AS cisf_no_norm,
      LOWER(REGEXP_REPLACE(TRIM(COALESCE(mc.hospital_name, '')), '\s+', ' ', 'g')) AS hospital_norm,
      LOWER(REGEXP_REPLACE(COALESCE(NULLIF(TRIM(mc.patient_relation), ''), 'Self'), '\s+', ' ', 'g')) AS patient_norm,
      ROUND(COALESCE(mc.amount_claimed, 0)::NUMERIC, 2) AS amount_claimed,
      mc.created_at AS original_created_ts,
      COALESCE(cih.created_at, mc.created_at) AS import_ts
    FROM public.medical_claims mc
    INNER JOIN public.claim_import_history cih
      ON cih.id = mc.batch_id
    WHERE NULLIF(TRIM(COALESCE(mc.batch_id, '')), '') IS NOT NULL
      AND (v_batch_filter IS NULL OR mc.batch_id = v_batch_filter)
      AND NOT EXISTS (
        SELECT 1
        FROM public.writer_claim_reconciliations wcr
        WHERE wcr.medical_claim_key = mc.claim_key
      )
  ),
  raw_candidates AS (
    SELECT
      uw.claim_id,
      uw.application_id,
      uw.item_id,
      uw.cisf_no_norm,
      uw.min_master_import_ts,
      um.claim_key AS medical_claim_key,
      um.medical_batch_id,
      (uw.hospital_norm <> '' AND um.hospital_norm <> '' AND um.hospital_norm = uw.hospital_norm) AS hospital_verified,
      (
        um.original_created_ts >= uw.min_master_import_ts
        AND NOT EXISTS (
          SELECT 1
          FROM public.claim_batch_snapshots s
          INNER JOIN public.claim_import_history ph
            ON ph.id = s.prev_batch_id
          WHERE s.claim_key = um.claim_key
            AND ph.created_at < uw.min_master_import_ts
        )
      ) AS is_new_master_record
    FROM unreconciled_writer uw
    INNER JOIN unreconciled_master um
      ON um.cisf_no_norm = uw.cisf_no_norm
     AND um.patient_norm = uw.patient_norm
     AND um.amount_claimed = uw.amount_claimed
     AND um.import_ts >= uw.min_master_import_ts
     AND (
       uw.hospital_norm = ''
       OR um.hospital_norm = ''
       OR um.hospital_norm = uw.hospital_norm
     )
     AND NOT EXISTS (
       SELECT 1
       FROM public.writer_claim_reconciliation_reviews r_dis
       WHERE r_dis.claim_id = uw.claim_id
         AND r_dis.medical_claim_key = um.claim_key
         AND r_dis.review_status = 'dismissed'
     )
  ),
  scored_candidates AS (
    SELECT
      rc.*,
      COUNT(*) OVER (PARTITION BY rc.claim_id) AS writer_match_count,
      COUNT(*) OVER (PARTITION BY rc.medical_claim_key) AS master_match_count
    FROM raw_candidates rc
  ),
  auto_one_to_one AS (
    INSERT INTO public.writer_claim_reconciliations (
      claim_id,
      application_id,
      item_id,
      cisf_no_norm,
      medical_claim_key,
      medical_batch_id,
      writer_anchor_ts,
      match_method,
      reconciled_by,
      reconciled_by_user_id,
      reconciled_at
    )
    SELECT
      sc.claim_id,
      sc.application_id,
      sc.item_id,
      sc.cisf_no_norm,
      sc.medical_claim_key,
      sc.medical_batch_id,
      sc.min_master_import_ts,
      'auto_one_to_one',
      v_actor_name,
      v_actor_user_id,
      v_now
    FROM scored_candidates sc
    WHERE sc.writer_match_count = 1
      AND sc.master_match_count = 1
      AND sc.hospital_verified = TRUE
      AND sc.is_new_master_record = TRUE
    ON CONFLICT DO NOTHING
    RETURNING claim_id, medical_claim_key
  ),
  uncertain_queue AS (
    INSERT INTO public.writer_claim_reconciliation_reviews (
      claim_id,
      application_id,
      item_id,
      cisf_no_norm,
      medical_claim_key,
      medical_batch_id,
      uncertainty_reason,
      review_status
    )
    SELECT
      sc.claim_id,
      sc.application_id,
      sc.item_id,
      sc.cisf_no_norm,
      sc.medical_claim_key,
      sc.medical_batch_id,
      CASE
        WHEN sc.writer_match_count > 1 AND sc.master_match_count > 1 THEN 'both_sides_ambiguous'
        WHEN sc.writer_match_count > 1 THEN 'multiple_master_candidates'
        WHEN sc.master_match_count > 1 THEN 'multiple_writer_candidates'
        WHEN NOT sc.is_new_master_record THEN 'historical_record_updated'
        ELSE 'hospital_missing_in_master'
      END,
      'pending_staff_confirmation'
    FROM scored_candidates sc
    WHERE NOT (
      sc.writer_match_count = 1
      AND sc.master_match_count = 1
      AND sc.hospital_verified = TRUE
      AND sc.is_new_master_record = TRUE
    )
      AND NOT EXISTS (
        SELECT 1
        FROM auto_one_to_one a
        WHERE a.claim_id = sc.claim_id OR a.medical_claim_key = sc.medical_claim_key
      )
    ON CONFLICT (claim_id, medical_claim_key) DO NOTHING
    RETURNING id
  )
  SELECT
    (SELECT COUNT(*)::INTEGER FROM auto_one_to_one),
    (SELECT COUNT(*)::INTEGER FROM uncertain_queue)
  INTO v_auto_reconciled_count, v_queued_uncertain_count;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'autoReconciledCount', v_auto_reconciled_count,
    'queuedForConfirmationCount', v_queued_uncertain_count,
    'reconciledAt', v_now
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_writer_claims_with_master(UUID, TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.reconcile_writer_claims_with_master(UUID, TEXT) TO authenticated, service_role;

-- 9. Staff Confirmation / Dismissal RPC for uncertain, ambiguous, or dismissed candidate matches
CREATE OR REPLACE FUNCTION public.resolve_writer_claim_reconciliation(
  p_review_id UUID,
  p_decision TEXT,
  p_staff_user_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_role TEXT := COALESCE(auth.role(), '');
  v_actor_user_id UUID;
  v_actor_name TEXT;
  v_clean_decision TEXT := LOWER(TRIM(COALESCE(p_decision, '')));
  v_review RECORD;
  v_anchor_ts TIMESTAMPTZ := v_now;
BEGIN
  IF v_role = 'authenticated' THEN
    IF auth.uid() IS NULL OR NOT public.is_active_unit_staff() THEN
      RAISE EXCEPTION 'Access denied: active Admin or User privileges required.' USING ERRCODE = '42501';
    END IF;

    SELECT
      p.id,
      COALESCE(NULLIF(TRIM(p.username), ''), NULLIF(TRIM(p.full_name), ''), p.email)
    INTO v_actor_user_id, v_actor_name
    FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.status = 'active'
      AND COALESCE(p.approval_status, 'approved') = 'approved'
      AND p.role IN ('admin', 'user');
  ELSIF v_role = 'service_role' THEN
    IF p_staff_user_id IS NULL THEN
      RAISE EXCEPTION 'Access denied: verified active staff user ID is required.' USING ERRCODE = '42501';
    END IF;

    SELECT
      p.id,
      COALESCE(NULLIF(TRIM(p.username), ''), NULLIF(TRIM(p.full_name), ''), p.email)
    INTO v_actor_user_id, v_actor_name
    FROM public.profiles p
    WHERE p.id = p_staff_user_id
      AND p.status = 'active'
      AND COALESCE(p.approval_status, 'approved') = 'approved'
      AND p.role IN ('admin', 'user');
  ELSE
    RAISE EXCEPTION 'Access denied: active Admin or User privileges required.' USING ERRCODE = '42501';
  END IF;

  IF v_actor_user_id IS NULL OR NULLIF(TRIM(COALESCE(v_actor_name, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Access denied: verified active Admin or User profile not found.' USING ERRCODE = '42501';
  END IF;

  IF v_clean_decision NOT IN ('confirm', 'dismiss') THEN
    RAISE EXCEPTION 'Decision must be confirm or dismiss.' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cisf_writer_claim_reconciliation_lock'));

  SELECT *
  INTO v_review
  FROM public.writer_claim_reconciliation_reviews
  WHERE id = p_review_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'NOT_FOUND',
      'error', 'Reconciliation review item not found.'
    );
  END IF;

  IF v_review.review_status = 'confirmed' THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'ALREADY_CONFIRMED',
      'error', 'This reconciliation candidate has already been confirmed.'
    );
  END IF;

  IF v_clean_decision = 'dismiss' THEN
    IF v_review.review_status = 'dismissed' THEN
      RETURN jsonb_build_object(
        'ok', TRUE,
        'alreadyDismissed', TRUE,
        'decision', 'dismissed',
        'reviewId', v_review.id
      );
    END IF;

    UPDATE public.writer_claim_reconciliation_reviews
    SET
      review_status = 'dismissed',
      resolution_note = 'Dismissed by authorized unit staff',
      resolved_by = v_actor_name,
      resolved_by_user_id = v_actor_user_id,
      resolved_at = v_now
    WHERE id = v_review.id;

    RETURN jsonb_build_object(
      'ok', TRUE,
      'alreadyDismissed', FALSE,
      'decision', 'dismissed',
      'reviewId', v_review.id
    );
  END IF;

  -- Confirming a candidate match (authorized staff can also explicitly confirm a previously dismissed candidate)
  IF NOT EXISTS (
    SELECT 1
    FROM public.writer_claims wc
    WHERE wc.id = v_review.application_id
      AND wc.status = 'Accepted'
  ) THEN
    RAISE EXCEPTION 'Only Accepted Writer medical claims can be reconciled.' USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.medical_claims mc
    WHERE mc.claim_key = v_review.medical_claim_key
  ) THEN
    RAISE EXCEPTION 'Target Master Register claim record no longer exists.' USING ERRCODE = 'P0001';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.writer_claim_reconciliations
    WHERE claim_id = v_review.claim_id OR medical_claim_key = v_review.medical_claim_key
  ) THEN
    RAISE EXCEPTION 'Either this Writer claim or Master Register entry is already reconciled.' USING ERRCODE = '23505';
  END IF;

  SELECT GREATEST(
    wc.created_at,
    COALESCE(wc.forwarded_at, wc.created_at),
    COALESCE(ec.exported_at, wc.created_at)
  )
  INTO v_anchor_ts
  FROM public.writer_claims wc
  LEFT JOIN public.writer_exported_claims ec
    ON ec.claim_id = v_review.claim_id
  WHERE wc.id = v_review.application_id;

  INSERT INTO public.writer_claim_reconciliations (
    claim_id,
    application_id,
    item_id,
    cisf_no_norm,
    medical_claim_key,
    medical_batch_id,
    writer_anchor_ts,
    match_method,
    reconciled_by,
    reconciled_by_user_id,
    reconciled_at
  )
  VALUES (
    v_review.claim_id,
    v_review.application_id,
    v_review.item_id,
    v_review.cisf_no_norm,
    v_review.medical_claim_key,
    v_review.medical_batch_id,
    COALESCE(v_anchor_ts, v_now),
    'staff_confirmed',
    v_actor_name,
    v_actor_user_id,
    v_now
  );

  UPDATE public.writer_claim_reconciliation_reviews
  SET
    review_status = 'confirmed',
    resolution_note = 'Confirmed 1-to-1 match by authorized unit staff',
    resolved_by = v_actor_name,
    resolved_by_user_id = v_actor_user_id,
    resolved_at = v_now
  WHERE id = v_review.id;

  UPDATE public.writer_claim_reconciliation_reviews
  SET
    review_status = 'dismissed',
    resolution_note = 'Superseded by staff-confirmed reconciliation',
    resolved_by = v_actor_name,
    resolved_by_user_id = v_actor_user_id,
    resolved_at = v_now
  WHERE id <> v_review.id
    AND review_status = 'pending_staff_confirmation'
    AND (claim_id = v_review.claim_id OR medical_claim_key = v_review.medical_claim_key);

  RETURN jsonb_build_object(
    'ok', TRUE,
    'decision', 'confirmed',
    'reviewId', v_review.id,
    'claimId', v_review.claim_id,
    'medicalClaimKey', v_review.medical_claim_key
  );
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_writer_claim_reconciliation(UUID, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.resolve_writer_claim_reconciliation(UUID, TEXT, UUID) TO authenticated, service_role;

COMMIT;
