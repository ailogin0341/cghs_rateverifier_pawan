BEGIN;

-- ============================================================================
-- NON-DESTRUCTIVE MIGRATION: LAST 4-DIGIT BANK ACCOUNT VERIFICATION
-- Safe, idempotent, non-destructive migration wrapped in BEGIN ... COMMIT.
-- Preserves all existing database records, full account_hash values, RLS
-- policies, column-level security, and Excel upload formats.
-- ============================================================================

-- 1. Add keyed last-4 HMAC hash and masked account columns on public.medical_claims
ALTER TABLE IF EXISTS public.medical_claims
  ADD COLUMN IF NOT EXISTS account_last4_hash TEXT NOT NULL DEFAULT '';

ALTER TABLE IF EXISTS public.medical_claims
  ADD COLUMN IF NOT EXISTS masked_account TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_medical_claims_last4_lookup
  ON public.medical_claims (cisf_no_norm, account_last4_hash)
  WHERE account_last4_hash <> '';

-- 2. Add keyed last-4 HMAC hash column on public.nominal_roll (if present)
ALTER TABLE IF EXISTS public.nominal_roll
  ADD COLUMN IF NOT EXISTS account_last4_hash TEXT NOT NULL DEFAULT '';

DO $$
BEGIN
  IF to_regclass('public.nominal_roll') IS NOT NULL THEN
    EXECUTE '
      CREATE INDEX IF NOT EXISTS idx_nominal_roll_cisf_last4_hash
      ON public.nominal_roll (cisf_no, account_last4_hash)
      WHERE account_last4_hash <> ''''
    ';

    -- Preserve strict column-level SELECT security: never expose account_hash or account_last4_hash to anon/authenticated
    REVOKE SELECT ON public.nominal_roll FROM PUBLIC, anon, authenticated;
    GRANT SELECT (cisf_no, rank, full_name, masked_account, updated_by, created_at, updated_at)
      ON public.nominal_roll TO authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON public.nominal_roll TO service_role;
  END IF;
END $$;

-- 3. Non-destructive backfill: populate medical_claims.masked_account from matching Nominal Roll
--    records where CISF No. and full account_hash already match identically.
DO $$
BEGIN
  IF to_regclass('public.medical_claims') IS NOT NULL
     AND to_regclass('public.nominal_roll') IS NOT NULL THEN
    UPDATE public.medical_claims mc
    SET masked_account = nr.masked_account
    FROM public.nominal_roll nr
    WHERE COALESCE(TRIM(mc.masked_account), '') = ''
      AND COALESCE(TRIM(nr.masked_account), '') <> ''
      AND COALESCE(TRIM(mc.account_hash), '') <> ''
      AND mc.account_hash = nr.account_hash
      AND UPPER(REGEXP_REPLACE(TRIM(COALESCE(mc.cisf_no_norm, mc.cisf_no)), '\s+', '', 'g')) =
          UPPER(REGEXP_REPLACE(TRIM(nr.cisf_no), '\s+', '', 'g'));
  END IF;
END $$;

-- 4. Update public.import_medical_claims_batch to persist account_last4_hash and masked_account
CREATE OR REPLACE FUNCTION public.import_medical_claims_batch(
  p_batch_id TEXT,
  p_mode TEXT,
  p_file_name TEXT,
  p_storage_path TEXT,
  p_imported_by TEXT,
  p_total_rows INTEGER,
  p_rejected_count INTEGER,
  p_duplicate_count INTEGER,
  p_error_summary JSONB,
  p_rows JSONB,
  p_owner_user_id UUID DEFAULT NULL,
  p_owner_scope TEXT DEFAULT 'admin'
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inserted_count INTEGER := 0;
  v_updated_count INTEGER := 0;
  v_skipped_dup_count INTEGER := 0;
  v_elem JSONB;
  v_existing RECORD;
  v_changed BOOLEAN;
  v_scope TEXT := COALESCE(NULLIF(TRIM(p_owner_scope), ''), 'admin');
  v_extra_errors JSONB := '[]'::jsonb;
  v_final_rejected_count INTEGER;
  v_final_duplicate_count INTEGER;
  v_final_errors JSONB;
BEGIN
  IF p_mode NOT IN ('replace', 'update') THEN
    RAISE EXCEPTION 'Invalid import mode: %', p_mode;
  END IF;

  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'Validated claim rows array is required.';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cisf_medical_claims_import_lock'));

  IF p_mode = 'replace' THEN
    DELETE FROM public.claim_batch_snapshots;
    DELETE FROM public.medical_claims
    WHERE claim_key NOT IN (
      SELECT COALESCE(r->>'claim_key', '') FROM jsonb_array_elements(p_rows) AS r
    );
  END IF;

  FOR v_elem IN SELECT * FROM jsonb_array_elements(p_rows)
  LOOP
    SELECT *
    INTO v_existing
    FROM public.medical_claims
    WHERE claim_key = (v_elem->>'claim_key')
    LIMIT 1;

    IF NOT FOUND THEN
      INSERT INTO public.medical_claims (
        claim_key,
        sub_bill_no,
        cisf_no,
        cisf_no_norm,
        rank,
        personnel_name,
        patient_relation,
        amount_claimed,
        amount_passed,
        account_hash,
        account_last4_hash,
        masked_account,
        claim_ref,
        claim_status_override,
        remarks,
        hospital_name,
        source_row,
        batch_id,
        uploaded_by_user_id,
        owner_scope,
        amount_mismatch_approved,
        exception_approved_by,
        exception_approved_at,
        exception_reason
      )
      VALUES (
        v_elem->>'claim_key',
        COALESCE(v_elem->>'sub_bill_no', ''),
        v_elem->>'cisf_no',
        v_elem->>'cisf_no_norm',
        COALESCE(NULLIF(v_elem->>'rank', ''), '-'),
        v_elem->>'personnel_name',
        COALESCE(v_elem->>'patient_relation', ''),
        COALESCE((v_elem->>'amount_claimed')::NUMERIC(14,2), 0),
        COALESCE((v_elem->>'amount_passed')::NUMERIC(14,2), 0),
        v_elem->>'account_hash',
        COALESCE(v_elem->>'account_last4_hash', ''),
        COALESCE(v_elem->>'masked_account', ''),
        COALESCE(v_elem->>'claim_ref', ''),
        COALESCE(v_elem->>'claim_status_override', ''),
        COALESCE(v_elem->>'remarks', ''),
        COALESCE(v_elem->>'hospital_name', ''),
        COALESCE((v_elem->>'source_row')::INTEGER, 0),
        p_batch_id,
        p_owner_user_id,
        v_scope,
        COALESCE((v_elem->>'amount_mismatch_approved')::BOOLEAN, FALSE),
        COALESCE(v_elem->>'exception_approved_by', ''),
        NULLIF(TRIM(COALESCE(v_elem->>'exception_approved_at', '')), '')::TIMESTAMPTZ,
        COALESCE(v_elem->>'exception_reason', '')
      )
      ON CONFLICT (claim_key) DO NOTHING;

      v_inserted_count := v_inserted_count + 1;
    ELSE
      v_changed := (
        COALESCE(TRIM(v_existing.sub_bill_no), '') IS DISTINCT FROM COALESCE(TRIM(v_elem->>'sub_bill_no'), '')
        OR COALESCE(TRIM(v_existing.cisf_no), '') IS DISTINCT FROM COALESCE(TRIM(v_elem->>'cisf_no'), '')
        OR COALESCE(TRIM(v_existing.cisf_no_norm), '') IS DISTINCT FROM COALESCE(TRIM(v_elem->>'cisf_no_norm'), '')
        OR COALESCE(NULLIF(TRIM(v_existing.rank), ''), '-') IS DISTINCT FROM COALESCE(NULLIF(TRIM(v_elem->>'rank'), ''), '-')
        OR COALESCE(TRIM(v_existing.personnel_name), '') IS DISTINCT FROM COALESCE(TRIM(v_elem->>'personnel_name'), '')
        OR COALESCE(TRIM(v_existing.patient_relation), '') IS DISTINCT FROM COALESCE(TRIM(v_elem->>'patient_relation'), '')
        OR COALESCE(v_existing.amount_claimed, 0) IS DISTINCT FROM COALESCE((v_elem->>'amount_claimed')::NUMERIC(14,2), 0)
        OR COALESCE(v_existing.amount_passed, 0) IS DISTINCT FROM COALESCE((v_elem->>'amount_passed')::NUMERIC(14,2), 0)
        OR COALESCE(TRIM(v_existing.account_hash), '') IS DISTINCT FROM COALESCE(TRIM(v_elem->>'account_hash'), '')
        OR (
          NULLIF(TRIM(COALESCE(v_elem->>'account_last4_hash', '')), '') IS NOT NULL
          AND COALESCE(TRIM(v_existing.account_last4_hash), '') IS DISTINCT FROM TRIM(v_elem->>'account_last4_hash')
        )
        OR (
          NULLIF(TRIM(COALESCE(v_elem->>'masked_account', '')), '') IS NOT NULL
          AND COALESCE(TRIM(v_existing.masked_account), '') IS DISTINCT FROM TRIM(v_elem->>'masked_account')
        )
        OR COALESCE(TRIM(v_existing.claim_ref), '') IS DISTINCT FROM COALESCE(TRIM(v_elem->>'claim_ref'), '')
        OR COALESCE(TRIM(v_existing.claim_status_override), '') IS DISTINCT FROM COALESCE(TRIM(v_elem->>'claim_status_override'), '')
        OR COALESCE(TRIM(v_existing.remarks), '') IS DISTINCT FROM COALESCE(TRIM(v_elem->>'remarks'), '')
        OR COALESCE(TRIM(v_existing.hospital_name), '') IS DISTINCT FROM COALESCE(TRIM(v_elem->>'hospital_name'), '')
        OR COALESCE(v_existing.amount_mismatch_approved, FALSE) IS DISTINCT FROM COALESCE((v_elem->>'amount_mismatch_approved')::BOOLEAN, FALSE)
      );

      IF v_changed THEN
        IF p_mode = 'update'
          AND NULLIF(TRIM(COALESCE(v_existing.batch_id, '')), '') IS NOT NULL
          AND v_existing.batch_id IS DISTINCT FROM p_batch_id
          AND EXISTS (SELECT 1 FROM public.claim_import_history h WHERE h.id = v_existing.batch_id)
        THEN
          INSERT INTO public.claim_batch_snapshots (batch_id, claim_key, prev_batch_id, prev_row)
          VALUES (
            p_batch_id,
            v_existing.claim_key,
            v_existing.batch_id,
            jsonb_build_object(
              'sub_bill_no', v_existing.sub_bill_no,
              'cisf_no', v_existing.cisf_no,
              'cisf_no_norm', v_existing.cisf_no_norm,
              'rank', v_existing.rank,
              'personnel_name', v_existing.personnel_name,
              'patient_relation', v_existing.patient_relation,
              'amount_claimed', v_existing.amount_claimed,
              'amount_passed', v_existing.amount_passed,
              'account_hash', v_existing.account_hash,
              'account_last4_hash', v_existing.account_last4_hash,
              'masked_account', v_existing.masked_account,
              'claim_ref', v_existing.claim_ref,
              'claim_status_override', v_existing.claim_status_override,
              'remarks', v_existing.remarks,
              'hospital_name', v_existing.hospital_name,
              'source_row', v_existing.source_row,
              'uploaded_by_user_id', v_existing.uploaded_by_user_id,
              'owner_scope', v_existing.owner_scope,
              'amount_mismatch_approved', v_existing.amount_mismatch_approved,
              'exception_approved_by', v_existing.exception_approved_by,
              'exception_approved_at', v_existing.exception_approved_at,
              'exception_reason', v_existing.exception_reason
            )
          )
          ON CONFLICT (batch_id, claim_key) DO UPDATE SET
            prev_batch_id = EXCLUDED.prev_batch_id,
            prev_row = EXCLUDED.prev_row;
        END IF;

        UPDATE public.medical_claims SET
          sub_bill_no = COALESCE(v_elem->>'sub_bill_no', ''),
          cisf_no = v_elem->>'cisf_no',
          cisf_no_norm = v_elem->>'cisf_no_norm',
          rank = COALESCE(NULLIF(v_elem->>'rank', ''), '-'),
          personnel_name = v_elem->>'personnel_name',
          patient_relation = COALESCE(v_elem->>'patient_relation', ''),
          amount_claimed = COALESCE((v_elem->>'amount_claimed')::NUMERIC(14,2), 0),
          amount_passed = COALESCE((v_elem->>'amount_passed')::NUMERIC(14,2), 0),
          account_hash = v_elem->>'account_hash',
          account_last4_hash = COALESCE(NULLIF(TRIM(COALESCE(v_elem->>'account_last4_hash', '')), ''), public.medical_claims.account_last4_hash),
          masked_account = COALESCE(NULLIF(TRIM(COALESCE(v_elem->>'masked_account', '')), ''), public.medical_claims.masked_account),
          claim_ref = COALESCE(v_elem->>'claim_ref', ''),
          claim_status_override = COALESCE(v_elem->>'claim_status_override', ''),
          remarks = COALESCE(v_elem->>'remarks', ''),
          hospital_name = COALESCE(v_elem->>'hospital_name', ''),
          source_row = COALESCE((v_elem->>'source_row')::INTEGER, 0),
          batch_id = p_batch_id,
          uploaded_by_user_id = COALESCE(p_owner_user_id, public.medical_claims.uploaded_by_user_id),
          owner_scope = v_scope,
          amount_mismatch_approved = COALESCE((v_elem->>'amount_mismatch_approved')::BOOLEAN, FALSE),
          exception_approved_by = COALESCE(v_elem->>'exception_approved_by', ''),
          exception_approved_at = NULLIF(TRIM(COALESCE(v_elem->>'exception_approved_at', '')), '')::TIMESTAMPTZ,
          exception_reason = COALESCE(v_elem->>'exception_reason', ''),
          updated_at = NOW()
        WHERE id = v_existing.id;

        v_updated_count := v_updated_count + 1;
      ELSE
        IF p_mode = 'replace' THEN
          UPDATE public.medical_claims SET
            batch_id = p_batch_id,
            uploaded_by_user_id = COALESCE(p_owner_user_id, public.medical_claims.uploaded_by_user_id),
            owner_scope = v_scope,
            updated_at = NOW()
          WHERE id = v_existing.id
            AND (
              batch_id IS DISTINCT FROM p_batch_id
              OR owner_scope IS DISTINCT FROM v_scope
            );
        END IF;

        v_skipped_dup_count := v_skipped_dup_count + 1;
        IF jsonb_array_length(COALESCE(p_error_summary, '[]'::jsonb) || v_extra_errors) < 50 THEN
          v_extra_errors := v_extra_errors || jsonb_build_array(jsonb_build_object(
            'rowNumber', COALESCE((v_elem->>'source_row')::INTEGER, 0),
            'cisfNo', COALESCE(v_elem->>'cisf_no', '-'),
            'name', COALESCE(v_elem->>'personnel_name', '-'),
            'reason', 'Duplicate record — already exists in shared Claim Register (skipped)'
          ));
        END IF;
      END IF;
    END IF;
  END LOOP;

  v_final_rejected_count := COALESCE(p_rejected_count, 0) + v_skipped_dup_count;
  v_final_duplicate_count := COALESCE(p_duplicate_count, 0) + v_skipped_dup_count;
  v_final_errors := (
    SELECT COALESCE(jsonb_agg(item), '[]'::jsonb)
    FROM (
      SELECT item
      FROM jsonb_array_elements(COALESCE(p_error_summary, '[]'::jsonb) || v_extra_errors) AS item
      LIMIT 50
    ) sub
  );

  INSERT INTO public.claim_import_history (
    id,
    file_name,
    import_mode,
    storage_path,
    total_rows,
    imported_count,
    updated_count,
    rejected_count,
    duplicate_count,
    imported_by,
    uploaded_by_user_id,
    owner_scope,
    status,
    error_summary
  )
  VALUES (
    p_batch_id,
    p_file_name,
    p_mode,
    p_storage_path,
    COALESCE(p_total_rows, 0),
    v_inserted_count,
    v_updated_count,
    v_final_rejected_count,
    v_final_duplicate_count,
    COALESCE(p_imported_by, ''),
    p_owner_user_id,
    v_scope,
    CASE WHEN v_final_rejected_count > 0 THEN 'Partial' ELSE 'Success' END,
    v_final_errors
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'diff_version', 2,
    'batch_id', p_batch_id,
    'imported_count', v_inserted_count,
    'updated_count', v_updated_count,
    'rejected_count', v_final_rejected_count,
    'duplicate_count', v_final_duplicate_count
  );
END;
$$;

REVOKE ALL ON FUNCTION public.import_medical_claims_batch(
  TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, INTEGER, JSONB, JSONB, UUID, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.import_medical_claims_batch(
  TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, INTEGER, JSONB, JSONB, UUID, TEXT
) TO service_role;

-- 5. Update public.delete_claim_import_batch snapshot restoration for account_last4_hash & masked_account
CREATE OR REPLACE FUNCTION public.delete_claim_import_batch(p_batch_id TEXT)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_deleted_history_count INTEGER := 0;
  v_deleted_claims_count INTEGER := 0;
  v_restored_claims_count INTEGER := 0;
  v_orphan_claims_cleaned INTEGER := 0;
  v_remaining_history_count INTEGER := 0;
  v_snap RECORD;
BEGIN
  IF NULLIF(TRIM(COALESCE(p_batch_id, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Upload batch ID is required.';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cisf_medical_claims_import_lock'));

  DELETE FROM public.claim_import_history
  WHERE id = p_batch_id;
  GET DIAGNOSTICS v_deleted_history_count = ROW_COUNT;

  SELECT COUNT(*) INTO v_remaining_history_count
  FROM public.claim_import_history;

  DELETE FROM public.claim_batch_snapshots
  WHERE prev_batch_id = p_batch_id;

  IF v_remaining_history_count = 0 THEN
    DELETE FROM public.medical_claims;
    GET DIAGNOSTICS v_orphan_claims_cleaned = ROW_COUNT;

    DELETE FROM public.claim_batch_snapshots;

    RETURN jsonb_build_object(
      'ok', TRUE,
      'batch_id', p_batch_id,
      'deleted_history_count', v_deleted_history_count,
      'deleted_claims_count', v_orphan_claims_cleaned,
      'restored_claims_count', 0,
      'orphan_claims_cleaned', v_orphan_claims_cleaned,
      'remaining_history_count', 0,
      'register_cleared', TRUE
    );
  END IF;

  FOR v_snap IN
    SELECT s.*
    FROM public.claim_batch_snapshots s
    INNER JOIN public.claim_import_history h ON h.id = s.prev_batch_id
    WHERE s.batch_id = p_batch_id
  LOOP
    UPDATE public.medical_claims
    SET
      sub_bill_no = COALESCE(v_snap.prev_row->>'sub_bill_no', ''),
      cisf_no = COALESCE(v_snap.prev_row->>'cisf_no', cisf_no),
      cisf_no_norm = COALESCE(v_snap.prev_row->>'cisf_no_norm', cisf_no_norm),
      rank = COALESCE(NULLIF(v_snap.prev_row->>'rank', ''), '-'),
      personnel_name = COALESCE(v_snap.prev_row->>'personnel_name', personnel_name),
      patient_relation = COALESCE(v_snap.prev_row->>'patient_relation', ''),
      amount_claimed = COALESCE((v_snap.prev_row->>'amount_claimed')::NUMERIC(14,2), amount_claimed),
      amount_passed = COALESCE((v_snap.prev_row->>'amount_passed')::NUMERIC(14,2), amount_passed),
      account_hash = COALESCE(v_snap.prev_row->>'account_hash', account_hash),
      account_last4_hash = COALESCE(v_snap.prev_row->>'account_last4_hash', account_last4_hash),
      masked_account = COALESCE(v_snap.prev_row->>'masked_account', masked_account),
      claim_ref = COALESCE(v_snap.prev_row->>'claim_ref', ''),
      claim_status_override = COALESCE(v_snap.prev_row->>'claim_status_override', ''),
      remarks = COALESCE(v_snap.prev_row->>'remarks', ''),
      hospital_name = COALESCE(v_snap.prev_row->>'hospital_name', ''),
      source_row = COALESCE((v_snap.prev_row->>'source_row')::INTEGER, source_row),
      batch_id = v_snap.prev_batch_id,
      uploaded_by_user_id = COALESCE(NULLIF(v_snap.prev_row->>'uploaded_by_user_id', '')::UUID, uploaded_by_user_id),
      owner_scope = COALESCE(NULLIF(v_snap.prev_row->>'owner_scope', ''), 'admin'),
      amount_mismatch_approved = COALESCE((v_snap.prev_row->>'amount_mismatch_approved')::BOOLEAN, FALSE),
      exception_approved_by = COALESCE(v_snap.prev_row->>'exception_approved_by', ''),
      exception_approved_at = NULLIF(TRIM(COALESCE(v_snap.prev_row->>'exception_approved_at', '')), '')::TIMESTAMPTZ,
      exception_reason = COALESCE(v_snap.prev_row->>'exception_reason', ''),
      updated_at = NOW()
    WHERE claim_key = v_snap.claim_key
      AND batch_id = p_batch_id;

    IF FOUND THEN
      v_restored_claims_count := v_restored_claims_count + 1;
    END IF;
  END LOOP;

  DELETE FROM public.claim_batch_snapshots
  WHERE batch_id = p_batch_id;

  DELETE FROM public.medical_claims
  WHERE batch_id = p_batch_id;
  GET DIAGNOSTICS v_deleted_claims_count = ROW_COUNT;

  DELETE FROM public.medical_claims m
  WHERE COALESCE(TRIM(m.batch_id), '') = ''
     OR NOT EXISTS (
       SELECT 1 FROM public.claim_import_history h WHERE h.id = m.batch_id
     );
  GET DIAGNOSTICS v_orphan_claims_cleaned = ROW_COUNT;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'batch_id', p_batch_id,
    'deleted_history_count', v_deleted_history_count,
    'deleted_claims_count', v_deleted_claims_count,
    'restored_claims_count', v_restored_claims_count,
    'orphan_claims_cleaned', v_orphan_claims_cleaned,
    'remaining_history_count', v_remaining_history_count,
    'register_cleared', FALSE
  );
END;
$$;

REVOKE ALL ON FUNCTION public.delete_claim_import_batch(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.delete_claim_import_batch(TEXT) TO service_role;

-- 6. Update upsert_master_nominal_roll_batch (if nominal_roll exists) to persist account_last4_hash
DO $$
BEGIN
  IF to_regclass('public.nominal_roll') IS NOT NULL THEN
    CREATE OR REPLACE FUNCTION public.upsert_master_nominal_roll_batch(
      p_rows JSONB,
      p_updated_by TEXT DEFAULT ''
    )
    RETURNS JSONB
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public
    AS $fn$
    DECLARE
      v_elem JSONB;
      v_cisf TEXT;
      v_rank TEXT;
      v_name TEXT;
      v_acct_hash TEXT;
      v_last4_hash TEXT;
      v_masked TEXT;
      v_inserted INTEGER := 0;
      v_updated INTEGER := 0;
      v_acct_synced INTEGER := 0;
      v_reconciled_new_arrivals INTEGER := 0;
      v_existed BOOLEAN;
      v_was_new_arrival BOOLEAN;
      v_now TIMESTAMPTZ := NOW();
    BEGIN
      IF auth.role() <> 'service_role' AND NOT public.is_active_unit_staff() THEN
        RAISE EXCEPTION 'Unauthorized: Active Unit Administration or User privileges required.';
      END IF;

      IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
        RAISE EXCEPTION 'Validated Nominal Roll rows array is required.';
      END IF;

      PERFORM pg_advisory_xact_lock(hashtext('cisf_nominal_roll_write_lock'));

      FOR v_elem IN SELECT * FROM jsonb_array_elements(p_rows)
      LOOP
        v_cisf := regexp_replace(TRIM(COALESCE(v_elem->>'cisf_no', '')), '\s+', '', 'g');
        v_rank := regexp_replace(TRIM(COALESCE(v_elem->>'rank', '')), '\s+', ' ', 'g');
        v_name := regexp_replace(TRIM(COALESCE(v_elem->>'full_name', '')), '\s+', ' ', 'g');
        v_acct_hash := TRIM(COALESCE(v_elem->>'account_hash', ''));
        v_last4_hash := TRIM(COALESCE(v_elem->>'account_last4_hash', ''));
        v_masked := TRIM(COALESCE(v_elem->>'masked_account', ''));

        IF v_cisf !~ '^\d{9}$' OR v_rank = '' OR char_length(v_name) < 2 THEN
          CONTINUE;
        END IF;

        SELECT TRUE, COALESCE(is_new_arrival, FALSE)
        INTO v_existed, v_was_new_arrival
        FROM public.nominal_roll
        WHERE cisf_no = v_cisf
        LIMIT 1;

        IF NOT FOUND THEN
          INSERT INTO public.nominal_roll (
            cisf_no,
            rank,
            full_name,
            account_hash,
            account_last4_hash,
            masked_account,
            coy,
            is_new_arrival,
            updated_by,
            created_at,
            updated_at
          )
          VALUES (
            v_cisf,
            v_rank,
            v_name,
            v_acct_hash,
            v_last4_hash,
            v_masked,
            '',
            FALSE,
            COALESCE(NULLIF(TRIM(p_updated_by), ''), 'system'),
            v_now,
            v_now
          )
          ON CONFLICT (cisf_no) DO UPDATE SET
            rank = EXCLUDED.rank,
            full_name = EXCLUDED.full_name,
            account_hash = COALESCE(NULLIF(EXCLUDED.account_hash, ''), public.nominal_roll.account_hash),
            account_last4_hash = COALESCE(NULLIF(EXCLUDED.account_last4_hash, ''), public.nominal_roll.account_last4_hash),
            masked_account = COALESCE(NULLIF(EXCLUDED.masked_account, ''), public.nominal_roll.masked_account),
            is_new_arrival = FALSE,
            updated_by = EXCLUDED.updated_by,
            updated_at = v_now;

          v_inserted := v_inserted + 1;
        ELSE
          UPDATE public.nominal_roll
          SET
            rank = v_rank,
            full_name = v_name,
            account_hash = COALESCE(NULLIF(v_acct_hash, ''), public.nominal_roll.account_hash),
            account_last4_hash = COALESCE(NULLIF(v_last4_hash, ''), public.nominal_roll.account_last4_hash),
            masked_account = COALESCE(NULLIF(v_masked, ''), public.nominal_roll.masked_account),
            is_new_arrival = FALSE,
            updated_by = COALESCE(NULLIF(TRIM(p_updated_by), ''), public.nominal_roll.updated_by),
            updated_at = v_now
          WHERE cisf_no = v_cisf;

          v_updated := v_updated + 1;
          IF v_was_new_arrival THEN
            v_reconciled_new_arrivals := v_reconciled_new_arrivals + 1;
          END IF;
        END IF;

        IF v_acct_hash <> '' THEN
          v_acct_synced := v_acct_synced + 1;
        END IF;
      END LOOP;

      RETURN jsonb_build_object(
        'inserted', v_inserted,
        'updated', v_updated,
        'account_synced', v_acct_synced,
        'reconciled_new_arrivals', v_reconciled_new_arrivals
      );
    END;
    $fn$;
  END IF;
END $$;

COMMIT;
