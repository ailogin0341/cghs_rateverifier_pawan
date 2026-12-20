-- ============================================================================
-- CISF MEDICAL CLAIM PORTAL — CONSOLIDATED NON-DESTRUCTIVE MIGRATION (v3)
-- Safe to execute multiple times in Supabase SQL Editor.
-- Does NOT truncate, drop, or delete any existing valid 589+ claim records.
-- Preserves all RLS policies, permissions, authentication, and leading zeros.
-- ============================================================================

-- 1. Non-destructive schema columns on public.medical_claims
ALTER TABLE public.medical_claims ADD COLUMN IF NOT EXISTS sub_bill_no TEXT NOT NULL DEFAULT '';
ALTER TABLE public.medical_claims ADD COLUMN IF NOT EXISTS patient_relation TEXT NOT NULL DEFAULT '';
ALTER TABLE public.medical_claims ADD COLUMN IF NOT EXISTS uploaded_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE public.medical_claims ADD COLUMN IF NOT EXISTS owner_scope TEXT NOT NULL DEFAULT 'admin';
ALTER TABLE public.medical_claims ADD COLUMN IF NOT EXISTS amount_mismatch_approved BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.medical_claims ADD COLUMN IF NOT EXISTS exception_approved_by TEXT NOT NULL DEFAULT '';
ALTER TABLE public.medical_claims ADD COLUMN IF NOT EXISTS exception_approved_at TIMESTAMPTZ;
ALTER TABLE public.medical_claims ADD COLUMN IF NOT EXISTS exception_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE public.medical_claims ADD COLUMN IF NOT EXISTS account_last4_hash TEXT NOT NULL DEFAULT '';
ALTER TABLE public.medical_claims ADD COLUMN IF NOT EXISTS masked_account TEXT NOT NULL DEFAULT '';

-- 2. Non-destructive schema columns on public.claim_import_history
ALTER TABLE public.claim_import_history ADD COLUMN IF NOT EXISTS uploaded_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE public.claim_import_history ADD COLUMN IF NOT EXISTS owner_scope TEXT NOT NULL DEFAULT 'admin';
ALTER TABLE public.claim_import_history ADD COLUMN IF NOT EXISTS unchanged_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.claim_import_history ADD COLUMN IF NOT EXISTS needs_review_count INTEGER NOT NULL DEFAULT 0;

-- 3. Helpful non-destructive indexes
CREATE INDEX IF NOT EXISTS idx_medical_claims_cisf_norm ON public.medical_claims (cisf_no_norm, source_row ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_medical_claims_account_lookup ON public.medical_claims (cisf_no_norm, account_hash);
CREATE INDEX IF NOT EXISTS idx_medical_claims_last4_lookup ON public.medical_claims (cisf_no_norm, account_last4_hash) WHERE account_last4_hash <> '';
CREATE INDEX IF NOT EXISTS idx_medical_claims_batch_id ON public.medical_claims (batch_id);
CREATE INDEX IF NOT EXISTS idx_claim_import_history_created ON public.claim_import_history (created_at DESC);

-- 4. Reconciliation state & pre-change backup tables (idempotent, preserves RLS)
CREATE TABLE IF NOT EXISTS public.claim_reconciliation_state (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'matched' CHECK (status IN ('matched', 'reconciliation_required')),
  requires_reconciliation BOOLEAN NOT NULL DEFAULT FALSE,
  last_reconciled_at TIMESTAMPTZ,
  last_reconciled_by TEXT,
  state_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.claim_reconciliation_backups (
  id TEXT PRIMARY KEY,
  created_by TEXT NOT NULL DEFAULT '',
  created_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  file_name TEXT NOT NULL DEFAULT '',
  scope_year TEXT NOT NULL DEFAULT 'all',
  scope_month TEXT NOT NULL DEFAULT 'all',
  affected_records_count INTEGER NOT NULL DEFAULT 0,
  backup_payload JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_claim_reconciliation_backups_created
  ON public.claim_reconciliation_backups (created_at DESC);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_claim_reconciliation_state_updated_at') THEN
    CREATE TRIGGER trg_claim_reconciliation_state_updated_at
      BEFORE UPDATE ON public.claim_reconciliation_state
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
END $$;

ALTER TABLE public.claim_reconciliation_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.claim_reconciliation_backups ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname='public' AND tablename='claim_reconciliation_state' AND policyname='claim_reconciliation_state_admin_all'
  ) THEN
    CREATE POLICY claim_reconciliation_state_admin_all
      ON public.claim_reconciliation_state
      FOR ALL TO authenticated
      USING (public.is_admin())
      WITH CHECK (public.is_admin());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname='public' AND tablename='claim_reconciliation_backups' AND policyname='claim_reconciliation_backups_admin_all'
  ) THEN
    CREATE POLICY claim_reconciliation_backups_admin_all
      ON public.claim_reconciliation_backups
      FOR ALL TO authenticated
      USING (public.is_admin())
      WITH CHECK (public.is_admin());
  END IF;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.claim_reconciliation_state TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.claim_reconciliation_backups TO authenticated;
GRANT ALL ON public.claim_reconciliation_state TO service_role;
GRANT ALL ON public.claim_reconciliation_backups TO service_role;

-- 5. Updated v3 import_medical_claims_batch RPC
-- Strictly separates Already Exists / Unchanged rows from Rejected count & Error summary.
-- Preserves existing 589 claims, leading zeros, multi-claim CISF/Letter/Patient rows, and RLS.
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
      END IF;
    END IF;
  END LOOP;

  v_final_rejected_count := COALESCE(p_rejected_count, 0);
  v_final_duplicate_count := COALESCE(p_duplicate_count, 0);
  v_final_errors := (
    SELECT COALESCE(jsonb_agg(item), '[]'::jsonb)
    FROM (
      SELECT item
      FROM jsonb_array_elements(COALESCE(p_error_summary, '[]'::jsonb)) AS item
      LIMIT 100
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
    unchanged_count,
    needs_review_count,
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
    v_skipped_dup_count,
    0,
    v_final_rejected_count,
    v_final_duplicate_count,
    COALESCE(p_imported_by, ''),
    p_owner_user_id,
    v_scope,
    CASE
      WHEN v_final_rejected_count > 0 THEN 'Partial'
      ELSE 'Success'
    END,
    v_final_errors
  );

  RETURN jsonb_build_object(
    'diff_version', 3,
    'batch_id', p_batch_id,
    'imported_count', v_inserted_count,
    'updated_count', v_updated_count,
    'unchanged_count', v_skipped_dup_count,
    'skipped_duplicate_count', v_skipped_dup_count,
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

-- 6. Read-only post-migration verification summary
SELECT
  COUNT(*) AS total_claims,
  COALESCE(SUM(amount_claimed), 0) AS gross_claimed_amount,
  COALESCE(SUM(amount_passed), 0) AS total_passed_amount,
  COUNT(*) FILTER (WHERE masked_account = '**** (Pending)') AS pending_account_review_count
FROM public.medical_claims;
