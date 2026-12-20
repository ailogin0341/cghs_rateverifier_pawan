-- ============================================================================
-- CISF MEDICAL CLAIM PORTAL — SAFE TRANSACTIONAL MIGRATION (v3.1)
-- Hardened non-destructive schema & RPC migration for production deployment.
--
-- SAFETY GUARANTEES:
--   1. Preserves ALL existing public.medical_claims records & claim_key IDs.
--   2. Zero DELETE / TRUNCATE / DROP TABLE statements on claim data.
--   3. Temporarily disables 'replace' mode in import_medical_claims_batch
--      until reconciliation is verified; supports safe 'update' (Update & Merge) only.
--   4. Legacy-to-new claim matching never duplicates existing rows and flags
--      ambiguous candidates as Needs Review instead of auto-merging.
--   5. Verifies prerequisites, drops ambiguous RPC overloads, preserves RLS,
--      and reports any invalid financial records without silently ignoring them.
--
-- HOW TO RUN IN SUPABASE SQL EDITOR:
--   Step 1: Run Section A (Pre-Migration Read-Only Verification) and review output.
--   Step 2: Run Section B (Transactional Migration: BEGIN ... COMMIT).
--   Step 3: Run Section C (Post-Migration Read-Only Verification).
-- ============================================================================


-- ============================================================================
-- [SECTION A] PRE-MIGRATION READ-ONLY VERIFICATION QUERIES
-- (Safe SELECT-only diagnostics; run BEFORE executing Section B)
-- ============================================================================
/*
-- A1. Baseline claim counts, financial totals, and key-format breakdown
SELECT
  COUNT(*) AS existing_total_claims,
  COALESCE(SUM(amount_claimed), 0) AS existing_gross_claimed_amount,
  COALESCE(SUM(amount_passed), 0) AS existing_total_passed_amount,
  COUNT(*) FILTER (WHERE claim_key LIKE 'U:%') AS legacy_u_keys,
  COUNT(*) FILTER (WHERE claim_key LIKE 'ROW:%') AS legacy_row_keys,
  COUNT(*) FILTER (WHERE claim_key LIKE 'CLM:%') AS canonical_clm_keys,
  COUNT(*) FILTER (WHERE claim_key LIKE 'REF:%') AS legacy_ref_keys,
  COUNT(*) FILTER (WHERE COALESCE(masked_account, '') = '**** (Pending)' OR COALESCE(account_hash, '') LIKE 'PENDING:%') AS pending_account_rows
FROM public.medical_claims;

-- A2. Inspect any existing invalid or unapproved financial exception rows
SELECT
  id,
  claim_key,
  cisf_no,
  personnel_name,
  amount_claimed,
  amount_passed,
  amount_mismatch_approved,
  exception_approved_by,
  batch_id,
  source_row
FROM public.medical_claims
WHERE amount_claimed < 0
   OR amount_passed < 0
   OR (amount_passed > amount_claimed AND COALESCE(amount_mismatch_approved, FALSE) = FALSE)
ORDER BY source_row ASC, created_at ASC;

-- A3. Inspect existing import_medical_claims_batch RPC overloads & prerequisite helpers
SELECT
  n.nspname AS schema_name,
  p.proname AS function_name,
  pg_get_function_identity_arguments(p.oid) AS identity_args,
  p.prosecdef AS is_security_definer
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN ('import_medical_claims_batch', 'is_admin', 'set_updated_at')
ORDER BY p.proname, identity_args;

-- A4. Check prerequisite tables and RLS state
SELECT
  c.relname AS table_name,
  c.relrowsecurity AS rls_enabled
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'public'
  AND c.relname IN (
    'profiles',
    'medical_claims',
    'claim_import_history',
    'claim_batch_snapshots',
    'claim_exception_approvals',
    'claim_reconciliation_state',
    'claim_reconciliation_backups'
  )
ORDER BY c.relname;
*/


-- ============================================================================
-- [SECTION B] ATOMIC TRANSACTIONAL MIGRATION (BEGIN ... COMMIT)
-- Failure at any step rolls back cleanly with no partial schema state.
-- ============================================================================
BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ----------------------------------------------------------------------------
-- 1. Verify prerequisite tables, core columns, and required helper functions
-- ----------------------------------------------------------------------------
DO $mig$
DECLARE
  v_missing_cols TEXT[];
BEGIN
  IF to_regclass('public.profiles') IS NULL THEN
    RAISE EXCEPTION 'Prerequisite table public.profiles does not exist. Initialize base authentication schema first.';
  END IF;

  IF to_regclass('public.medical_claims') IS NULL THEN
    RAISE EXCEPTION 'Prerequisite table public.medical_claims does not exist. Initialize base schema before migrating.';
  END IF;

  IF to_regclass('public.claim_import_history') IS NULL THEN
    RAISE EXCEPTION 'Prerequisite table public.claim_import_history does not exist. Initialize base schema before migrating.';
  END IF;

  -- Verify core columns on public.medical_claims
  SELECT ARRAY_AGG(req_col)
  INTO v_missing_cols
  FROM unnest(ARRAY[
    'id', 'claim_key', 'cisf_no', 'cisf_no_norm', 'rank', 'personnel_name',
    'amount_claimed', 'amount_passed', 'account_hash', 'claim_ref',
    'claim_status_override', 'remarks', 'hospital_name', 'source_row',
    'batch_id', 'created_at', 'updated_at'
  ]) AS req_col
  WHERE NOT EXISTS (
    SELECT 1
    FROM information_schema.columns c
    WHERE c.table_schema = 'public'
      AND c.table_name = 'medical_claims'
      AND c.column_name = req_col
  );

  IF v_missing_cols IS NOT NULL AND array_length(v_missing_cols, 1) > 0 THEN
    RAISE EXCEPTION 'public.medical_claims is missing required core column(s): %', array_to_string(v_missing_cols, ', ');
  END IF;

  -- Verify core columns on public.claim_import_history
  SELECT ARRAY_AGG(req_col)
  INTO v_missing_cols
  FROM unnest(ARRAY[
    'id', 'file_name', 'import_mode', 'storage_path', 'total_rows',
    'imported_count', 'updated_count', 'rejected_count', 'duplicate_count',
    'imported_by', 'status', 'error_summary', 'created_at'
  ]) AS req_col
  WHERE NOT EXISTS (
    SELECT 1
    FROM information_schema.columns c
    WHERE c.table_schema = 'public'
      AND c.table_name = 'claim_import_history'
      AND c.column_name = req_col
  );

  IF v_missing_cols IS NOT NULL AND array_length(v_missing_cols, 1) > 0 THEN
    RAISE EXCEPTION 'public.claim_import_history is missing required core column(s): %', array_to_string(v_missing_cols, ', ');
  END IF;

  -- Verify or safely initialize public.set_updated_at() trigger helper
  IF NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'set_updated_at'
      AND pg_get_function_result(p.oid) = 'trigger'
  ) THEN
    EXECUTE $fn$
      CREATE FUNCTION public.set_updated_at()
      RETURNS TRIGGER
      LANGUAGE plpgsql
      AS $trg$
      BEGIN
        NEW.updated_at = NOW();
        RETURN NEW;
      END;
      $trg$;
    $fn$;
  END IF;

  -- Verify public.is_admin() exists and returns boolean
  IF NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'is_admin'
      AND p.pronargs = 0
      AND pg_get_function_result(p.oid) = 'boolean'
  ) THEN
    RAISE EXCEPTION 'Required security function public.is_admin() returning BOOLEAN is missing. Run base RLS schema first.';
  END IF;
END $mig$;

-- ----------------------------------------------------------------------------
-- 2. Non-destructive schema columns on public.medical_claims & claim_import_history
-- ----------------------------------------------------------------------------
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

ALTER TABLE public.claim_import_history ADD COLUMN IF NOT EXISTS uploaded_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE public.claim_import_history ADD COLUMN IF NOT EXISTS owner_scope TEXT NOT NULL DEFAULT 'admin';
ALTER TABLE public.claim_import_history ADD COLUMN IF NOT EXISTS unchanged_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.claim_import_history ADD COLUMN IF NOT EXISTS needs_review_count INTEGER NOT NULL DEFAULT 0;

-- Ensure unique constraint/index on public.medical_claims(claim_key)
DO $mig$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_index i
    JOIN pg_class t ON t.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(i.indkey)
    WHERE n.nspname = 'public'
      AND t.relname = 'medical_claims'
      AND i.indisunique = TRUE
      AND i.indnatts = 1
      AND a.attname = 'claim_key'
  ) THEN
    ALTER TABLE public.medical_claims ADD CONSTRAINT medical_claims_claim_key_key UNIQUE (claim_key);
  END IF;
END $mig$;

-- Ensure updated_at trigger exists on public.medical_claims
DO $mig$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_medical_claims_updated_at'
      AND tgrelid = 'public.medical_claims'::regclass
      AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_medical_claims_updated_at
      BEFORE UPDATE ON public.medical_claims
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
END $mig$;

-- ----------------------------------------------------------------------------
-- 3. Supporting audit, snapshot, reconciliation & backup tables + indexes
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.claim_exception_approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id TEXT NOT NULL DEFAULT '',
  claim_key TEXT NOT NULL,
  source_row INTEGER NOT NULL DEFAULT 0,
  cisf_no TEXT NOT NULL DEFAULT '',
  sub_bill_no TEXT NOT NULL DEFAULT '',
  personnel_name TEXT NOT NULL DEFAULT '',
  amount_claimed NUMERIC(14,2) NOT NULL DEFAULT 0,
  amount_passed NUMERIC(14,2) NOT NULL DEFAULT 0,
  difference_amount NUMERIC(14,2) NOT NULL DEFAULT 0,
  rejection_reason TEXT NOT NULL DEFAULT '',
  approved_by TEXT NOT NULL,
  approved_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.claim_batch_snapshots (
  batch_id TEXT NOT NULL,
  claim_key TEXT NOT NULL,
  prev_batch_id TEXT NOT NULL DEFAULT '',
  prev_row JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (batch_id, claim_key)
);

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

CREATE INDEX IF NOT EXISTS idx_medical_claims_cisf_norm ON public.medical_claims (cisf_no_norm, source_row ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_medical_claims_account_lookup ON public.medical_claims (cisf_no_norm, account_hash);
CREATE INDEX IF NOT EXISTS idx_medical_claims_last4_lookup ON public.medical_claims (cisf_no_norm, account_last4_hash) WHERE account_last4_hash <> '';
CREATE INDEX IF NOT EXISTS idx_medical_claims_batch_id ON public.medical_claims (batch_id);
CREATE INDEX IF NOT EXISTS idx_medical_claims_owner_uid ON public.medical_claims (uploaded_by_user_id, owner_scope);
CREATE INDEX IF NOT EXISTS idx_claim_import_history_created ON public.claim_import_history (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_claim_import_history_owner_uid ON public.claim_import_history (uploaded_by_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_claim_exception_approvals_batch ON public.claim_exception_approvals (batch_id);
CREATE INDEX IF NOT EXISTS idx_claim_exception_approvals_key ON public.claim_exception_approvals (claim_key, approved_at DESC);
CREATE INDEX IF NOT EXISTS idx_claim_exception_approvals_approved_at ON public.claim_exception_approvals (approved_at DESC);
CREATE INDEX IF NOT EXISTS idx_claim_batch_snapshots_prev_batch ON public.claim_batch_snapshots (prev_batch_id);
CREATE INDEX IF NOT EXISTS idx_claim_reconciliation_backups_created ON public.claim_reconciliation_backups (created_at DESC);

DO $mig$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_claim_reconciliation_state_updated_at'
      AND tgrelid = 'public.claim_reconciliation_state'::regclass
      AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_claim_reconciliation_state_updated_at
      BEFORE UPDATE ON public.claim_reconciliation_state
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
END $mig$;

-- ----------------------------------------------------------------------------
-- 4. Financial integrity constraints & explicit reporting of invalid records
--    NEVER silently ignore check_violation!
-- ----------------------------------------------------------------------------
DO $mig$
DECLARE
  v_invalid_count INTEGER := 0;
  v_invalid_rows JSONB := '[]'::jsonb;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.medical_claims'::regclass
      AND conname = 'medical_claims_amount_passed_integrity_check'
  ) THEN
    ALTER TABLE public.medical_claims DROP CONSTRAINT medical_claims_amount_passed_integrity_check;
  END IF;

  -- Enforce integrity rule for all subsequent writes
  ALTER TABLE public.medical_claims
    ADD CONSTRAINT medical_claims_amount_passed_integrity_check
    CHECK (
      amount_claimed >= 0
      AND amount_passed >= 0
      AND (amount_passed <= amount_claimed OR amount_mismatch_approved = TRUE)
    ) NOT VALID;

  -- Inspect existing rows before validating so failures are explicitly reported & logged
  SELECT
    COUNT(*),
    COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'id', m.id,
          'claim_key', m.claim_key,
          'cisf_no', m.cisf_no,
          'personnel_name', m.personnel_name,
          'amount_claimed', m.amount_claimed,
          'amount_passed', m.amount_passed,
          'amount_mismatch_approved', m.amount_mismatch_approved,
          'exception_approved_by', m.exception_approved_by,
          'batch_id', m.batch_id,
          'source_row', m.source_row
        )
        ORDER BY m.source_row ASC, m.created_at ASC
      ),
      '[]'::jsonb
    )
  INTO v_invalid_count, v_invalid_rows
  FROM public.medical_claims m
  WHERE m.amount_claimed < 0
     OR m.amount_passed < 0
     OR (m.amount_passed > m.amount_claimed AND COALESCE(m.amount_mismatch_approved, FALSE) = FALSE);

  IF v_invalid_count = 0 THEN
    ALTER TABLE public.medical_claims VALIDATE CONSTRAINT medical_claims_amount_passed_integrity_check;
  ELSE
    -- Record exact invalid rows in reconciliation state for mandatory admin review; do NOT auto-approve
    INSERT INTO public.claim_reconciliation_state (
      id,
      status,
      requires_reconciliation,
      state_payload,
      updated_at
    )
    VALUES (
      'primary_register',
      'reconciliation_required',
      TRUE,
      jsonb_build_object(
        'migration_constraint_status', 'validation_pending_manual_review',
        'invalid_financial_records_count', v_invalid_count,
        'invalid_financial_records', v_invalid_rows,
        'detected_at', NOW()
      ),
      NOW()
    )
    ON CONFLICT (id) DO UPDATE SET
      status = 'reconciliation_required',
      requires_reconciliation = TRUE,
      state_payload = COALESCE(public.claim_reconciliation_state.state_payload, '{}'::jsonb) || jsonb_build_object(
        'migration_constraint_status', 'validation_pending_manual_review',
        'invalid_financial_records_count', v_invalid_count,
        'invalid_financial_records', v_invalid_rows,
        'detected_at', NOW()
      ),
      updated_at = NOW();

    RAISE WARNING
      'ACTION REQUIRED: % existing medical_claims record(s) violate amount_passed <= amount_claimed without authorized approval (or have negative amounts). Constraint medical_claims_amount_passed_integrity_check remains NOT VALID for legacy rows and details are saved in public.claim_reconciliation_state until reviewed and approved by an authorized admin.',
      v_invalid_count;
  END IF;
END $mig$;

-- ----------------------------------------------------------------------------
-- 5. Preserve & harden RLS policies and role grants across all claim tables
-- ----------------------------------------------------------------------------
ALTER TABLE public.medical_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.claim_import_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.claim_batch_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.claim_exception_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.claim_reconciliation_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.claim_reconciliation_backups ENABLE ROW LEVEL SECURITY;

DO $mig$
BEGIN
  DROP POLICY IF EXISTS medical_claims_admin_only ON public.medical_claims;
  CREATE POLICY medical_claims_admin_only ON public.medical_claims
    FOR SELECT TO authenticated
    USING (public.is_admin());

  DROP POLICY IF EXISTS claim_import_history_admin_only ON public.claim_import_history;
  CREATE POLICY claim_import_history_admin_only ON public.claim_import_history
    FOR SELECT TO authenticated
    USING (public.is_admin() OR uploaded_by_user_id = auth.uid());

  DROP POLICY IF EXISTS claim_exception_approvals_admin_only ON public.claim_exception_approvals;
  CREATE POLICY claim_exception_approvals_admin_only ON public.claim_exception_approvals
    FOR SELECT TO authenticated
    USING (public.is_admin());

  DROP POLICY IF EXISTS claim_reconciliation_state_admin_all ON public.claim_reconciliation_state;
  CREATE POLICY claim_reconciliation_state_admin_all ON public.claim_reconciliation_state
    FOR ALL TO authenticated
    USING (public.is_admin())
    WITH CHECK (public.is_admin());

  DROP POLICY IF EXISTS claim_reconciliation_backups_admin_all ON public.claim_reconciliation_backups;
  CREATE POLICY claim_reconciliation_backups_admin_all ON public.claim_reconciliation_backups
    FOR ALL TO authenticated
    USING (public.is_admin())
    WITH CHECK (public.is_admin());
END $mig$;

REVOKE ALL ON public.medical_claims FROM PUBLIC, anon;
REVOKE ALL ON public.claim_import_history FROM PUBLIC, anon;
REVOKE ALL ON public.claim_batch_snapshots FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.claim_exception_approvals FROM PUBLIC, anon;
REVOKE ALL ON public.claim_reconciliation_state FROM PUBLIC, anon;
REVOKE ALL ON public.claim_reconciliation_backups FROM PUBLIC, anon;

REVOKE INSERT, UPDATE, DELETE ON public.medical_claims FROM authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.claim_import_history FROM authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.claim_exception_approvals FROM authenticated;

GRANT SELECT ON public.medical_claims TO authenticated;
GRANT SELECT ON public.claim_import_history TO authenticated;
GRANT SELECT ON public.claim_exception_approvals TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.claim_reconciliation_state TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.claim_reconciliation_backups TO authenticated;

GRANT ALL ON public.medical_claims TO service_role;
GRANT ALL ON public.claim_import_history TO service_role;
GRANT ALL ON public.claim_batch_snapshots TO service_role;
GRANT ALL ON public.claim_exception_approvals TO service_role;
GRANT ALL ON public.claim_reconciliation_state TO service_role;
GRANT ALL ON public.claim_reconciliation_backups TO service_role;

-- ----------------------------------------------------------------------------
-- 6. Remove all stale/ambiguous overloads of import_medical_claims_batch
--    and deploy single canonical backend-compatible v3.1 RPC
-- ----------------------------------------------------------------------------
DO $mig$
DECLARE
  v_fn RECORD;
BEGIN
  FOR v_fn IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'import_medical_claims_batch'
  LOOP
    EXECUTE format('DROP FUNCTION IF EXISTS %s;', v_fn.sig);
  END LOOP;
END $mig$;

CREATE FUNCTION public.import_medical_claims_batch(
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
AS $rpc$
DECLARE
  v_inserted_count INTEGER := 0;
  v_updated_count INTEGER := 0;
  v_skipped_dup_count INTEGER := 0;
  v_skipped_review_count INTEGER := 0;
  v_needs_review_count INTEGER := 0;
  v_extra_rejected_count INTEGER := 0;
  v_extra_duplicate_count INTEGER := 0;
  v_extra_errors JSONB := '[]'::jsonb;

  v_seen_keys TEXT[] := ARRAY[]::TEXT[];
  v_reserved_ids UUID[] := ARRAY[]::UUID[];
  v_matched_ids UUID[] := ARRAY[]::UUID[];

  v_elem JSONB;
  v_existing RECORD;
  v_found_existing BOOLEAN;
  v_match_count INTEGER;
  v_row_count INTEGER;

  -- Parsed & validated incoming fields
  v_claim_key TEXT;
  v_cisf_no TEXT;
  v_cisf_no_norm TEXT;
  v_personnel_name TEXT;
  v_patient_relation TEXT;
  v_sub_bill_no TEXT;
  v_rank TEXT;
  v_claim_ref TEXT;
  v_status_override TEXT;
  v_remarks TEXT;
  v_hospital_name TEXT;
  v_source_row INTEGER;
  v_amount_claimed_txt TEXT;
  v_amount_passed_txt TEXT;
  v_amount_claimed NUMERIC(14,2);
  v_amount_passed NUMERIC(14,2);
  v_claimed_paise BIGINT;
  v_account_hash TEXT;
  v_account_last4_hash TEXT;
  v_masked_account TEXT;
  v_is_pending_account BOOLEAN;

  -- Normalized legacy-matching keys
  v_name_norm TEXT;
  v_rel_norm TEXT;
  v_sub_norm TEXT;
  v_ref_norm TEXT;

  -- Financial exception approval verification
  v_inc_exc_approved BOOLEAN;
  v_inc_exc_by TEXT;
  v_inc_exc_at_txt TEXT;
  v_inc_exc_at TIMESTAMPTZ;
  v_inc_exc_reason TEXT;
  v_approval_verified BOOLEAN;

  -- Preserved/resolved target values on UPDATE
  v_eff_sub_bill_no TEXT;
  v_eff_rank TEXT;
  v_eff_patient_rel TEXT;
  v_eff_account_hash TEXT;
  v_eff_last4_hash TEXT;
  v_eff_masked_account TEXT;
  v_eff_claim_ref TEXT;
  v_eff_hospital TEXT;
  v_eff_owner_uid UUID;
  v_eff_owner_scope TEXT;
  v_eff_exc_approved BOOLEAN;
  v_eff_exc_by TEXT;
  v_eff_exc_at TIMESTAMPTZ;
  v_eff_exc_reason TEXT;
  v_changed BOOLEAN;

  -- Reconciliation & final accounting
  v_scope TEXT := COALESCE(NULLIF(TRIM(COALESCE(p_owner_scope, '')), ''), 'admin');
  v_payload_count INTEGER := 0;
  v_expected_incoming INTEGER := 0;
  v_prefiltered_unchanged INTEGER := 0;
  v_db_total_count INTEGER := 0;
  v_total_unchanged INTEGER := 0;
  v_final_rejected_count INTEGER := 0;
  v_final_duplicate_count INTEGER := 0;
  v_final_errors JSONB;
  v_accounted_total INTEGER := 0;
  v_validation_reason TEXT;
BEGIN
  -- 1. Enforce server-side / admin caller authorization
  IF NOT (
    COALESCE(current_setting('request.jwt.claim.role', true), '') = 'service_role'
    OR current_user IN ('service_role', 'postgres', 'supabase_admin')
    OR public.is_admin()
  ) THEN
    RAISE EXCEPTION 'Unauthorized: medical claim import RPC is restricted to authorized backend service_role or active admin.';
  END IF;

  -- 2. Temporarily disable destructive Replace mode; enforce safe Update & Merge only
  IF p_mode = 'replace' THEN
    RAISE EXCEPTION 'Replace mode is temporarily disabled until data reconciliation is completed. Use safe Update & Merge (update) mode.';
  END IF;

  IF p_mode <> 'update' THEN
    RAISE EXCEPTION 'Invalid import mode: %. Only update mode is supported.', COALESCE(p_mode, '<NULL>');
  END IF;

  IF NULLIF(TRIM(COALESCE(p_batch_id, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Import batch_id is required.';
  END IF;

  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'Validated claim rows array (p_rows) is required.';
  END IF;

  v_payload_count := jsonb_array_length(p_rows);
  IF COALESCE(p_total_rows, 0) < 0 OR COALESCE(p_rejected_count, 0) < 0 OR COALESCE(p_duplicate_count, 0) < 0 THEN
    RAISE EXCEPTION 'Import counts (total_rows, rejected_count, duplicate_count) must be non-negative.';
  END IF;

  -- Serialize concurrent imports at transaction level
  PERFORM pg_advisory_xact_lock(hashtext('cisf_medical_claims_import_lock'));

  -- Pre-reserve exact claim_key matches so legacy fallback matching cannot steal another row's claim
  SELECT COALESCE(ARRAY_AGG(m.id), ARRAY[]::UUID[])
  INTO v_reserved_ids
  FROM public.medical_claims m
  WHERE m.claim_key IN (
    SELECT NULLIF(TRIM(COALESCE(r->>'claim_key', '')), '')
    FROM jsonb_array_elements(p_rows) AS r
  );
  v_matched_ids := COALESCE(v_reserved_ids, ARRAY[]::UUID[]);

  -- Process each incoming row with full validation before writing
  FOR v_elem IN SELECT * FROM jsonb_array_elements(p_rows)
  LOOP
    v_validation_reason := NULL;

    IF jsonb_typeof(v_elem) <> 'object' THEN
      v_extra_rejected_count := v_extra_rejected_count + 1;
      v_extra_errors := v_extra_errors || jsonb_build_array(
        jsonb_build_object(
          'rowNumber', 0,
          'reason', 'Invalid row payload object in p_rows',
          'rejectionCategory', 'invalid_payload'
        )
      );
      CONTINUE;
    END IF;

    v_claim_key := NULLIF(TRIM(COALESCE(v_elem->>'claim_key', '')), '');
    v_cisf_no := TRIM(COALESCE(v_elem->>'cisf_no', ''));
    v_cisf_no_norm := UPPER(REGEXP_REPLACE(TRIM(COALESCE(NULLIF(TRIM(COALESCE(v_elem->>'cisf_no_norm', '')), ''), v_cisf_no)), '\s+', '', 'g'));
    v_personnel_name := TRIM(COALESCE(v_elem->>'personnel_name', ''));
    v_patient_relation := TRIM(COALESCE(v_elem->>'patient_relation', ''));
    v_sub_bill_no := TRIM(COALESCE(v_elem->>'sub_bill_no', ''));
    v_rank := COALESCE(NULLIF(TRIM(COALESCE(v_elem->>'rank', '')), ''), '-');
    v_claim_ref := TRIM(COALESCE(v_elem->>'claim_ref', ''));
    v_status_override := TRIM(COALESCE(v_elem->>'claim_status_override', ''));
    v_remarks := TRIM(COALESCE(v_elem->>'remarks', ''));
    v_hospital_name := TRIM(COALESCE(v_elem->>'hospital_name', ''));
    v_account_hash := TRIM(COALESCE(v_elem->>'account_hash', ''));
    v_account_last4_hash := TRIM(COALESCE(v_elem->>'account_last4_hash', ''));
    v_masked_account := TRIM(COALESCE(v_elem->>'masked_account', ''));

    IF TRIM(COALESCE(v_elem->>'source_row', '')) ~ '^-?\d+$' THEN
      v_source_row := (TRIM(v_elem->>'source_row'))::INTEGER;
    ELSE
      v_source_row := 0;
    END IF;

    v_amount_claimed_txt := TRIM(COALESCE(v_elem->>'amount_claimed', ''));
    v_amount_passed_txt := TRIM(COALESCE(v_elem->>'amount_passed', '0'));
    IF v_amount_passed_txt = '' THEN
      v_amount_passed_txt := '0';
    END IF;

    -- Validate required fields, duplicate keys in payload, amounts, and classification
    IF v_claim_key IS NULL THEN
      v_validation_reason := 'Missing required claim_key';
    ELSIF v_claim_key = ANY(v_seen_keys) THEN
      v_validation_reason := 'Duplicate claim_key within import batch payload';
      v_extra_duplicate_count := v_extra_duplicate_count + 1;
    ELSIF v_cisf_no = '' OR v_cisf_no_norm = '' THEN
      v_validation_reason := 'Missing required CISF Number';
    ELSIF v_personnel_name = '' THEN
      v_validation_reason := 'Missing required personnel_name';
    ELSIF v_account_hash = '' THEN
      v_validation_reason := 'Missing required account_hash';
    ELSIF NOT (v_amount_claimed_txt ~ '^-?\d+(\.\d+)?$') THEN
      v_validation_reason := 'Invalid numeric amount_claimed';
    ELSIF NOT (v_amount_passed_txt ~ '^-?\d+(\.\d+)?$') THEN
      v_validation_reason := 'Invalid numeric amount_passed';
    ELSIF v_status_override NOT IN ('', 'Pending', 'Partially Passed', 'Passed', 'Rejected', 'Under Process') THEN
      v_validation_reason := 'Invalid claim_status_override classification: ' || v_status_override;
    END IF;

    IF v_validation_reason IS NOT NULL THEN
      IF v_claim_key IS NOT NULL AND NOT (v_claim_key = ANY(v_seen_keys)) THEN
        v_seen_keys := array_append(v_seen_keys, v_claim_key);
      END IF;
      v_extra_rejected_count := v_extra_rejected_count + 1;
      v_extra_errors := v_extra_errors || jsonb_build_array(
        jsonb_build_object(
          'rowNumber', v_source_row,
          'cisfNo', v_cisf_no,
          'name', v_personnel_name,
          'reason', v_validation_reason,
          'rejectionCategory', CASE WHEN v_claim_key = ANY(v_seen_keys) AND v_validation_reason LIKE 'Duplicate%' THEN 'duplicate' ELSE 'validation' END
        )
      );
      CONTINUE;
    END IF;

    v_seen_keys := array_append(v_seen_keys, v_claim_key);
    v_amount_claimed := v_amount_claimed_txt::NUMERIC(14,2);
    v_amount_passed := v_amount_passed_txt::NUMERIC(14,2);

    IF v_amount_claimed < 0 OR v_amount_passed < 0 THEN
      v_extra_rejected_count := v_extra_rejected_count + 1;
      v_extra_errors := v_extra_errors || jsonb_build_array(
        jsonb_build_object(
          'rowNumber', v_source_row,
          'cisfNo', v_cisf_no,
          'name', v_personnel_name,
          'reason', 'Negative claim or passed amount is not permitted',
          'rejectionCategory', 'financial_validation'
        )
      );
      CONTINUE;
    END IF;

    v_claimed_paise := ROUND(v_amount_claimed * 100)::BIGINT;
    v_is_pending_account := (v_masked_account = '**** (Pending)' OR v_account_hash LIKE 'PENDING:%');

    -- Parse optional financial exception fields safely
    v_inc_exc_approved := COALESCE((v_elem->>'amount_mismatch_approved')::BOOLEAN, FALSE);
    v_inc_exc_by := TRIM(COALESCE(v_elem->>'exception_approved_by', ''));
    v_inc_exc_reason := TRIM(COALESCE(v_elem->>'exception_reason', ''));
    v_inc_exc_at_txt := TRIM(COALESCE(v_elem->>'exception_approved_at', ''));
    v_inc_exc_at := NULL;
    IF v_inc_exc_at_txt <> '' THEN
      BEGIN
        v_inc_exc_at := v_inc_exc_at_txt::TIMESTAMPTZ;
      EXCEPTION WHEN others THEN
        v_inc_exc_at := NULL;
      END;
    END IF;

    -- Safe lookup: Step A (exact claim_key), then Step B/C (legacy-to-new reconciliation)
    v_found_existing := FALSE;
    SELECT *
    INTO v_existing
    FROM public.medical_claims
    WHERE claim_key = v_claim_key
    LIMIT 1;

    IF FOUND THEN
      v_found_existing := TRUE;
    ELSE
      v_name_norm := UPPER(REGEXP_REPLACE(v_personnel_name, '\s+', ' ', 'g'));
      v_rel_norm := UPPER(REGEXP_REPLACE(v_patient_relation, '\s+', ' ', 'g'));
      v_sub_norm := UPPER(REGEXP_REPLACE(v_sub_bill_no, '\s+', '', 'g'));
      v_ref_norm := UPPER(REGEXP_REPLACE(v_claim_ref, '\s+', '', 'g'));

      -- Step B: Strict legacy composite match on unclaimed existing rows
      SELECT COUNT(*)
      INTO v_match_count
      FROM public.medical_claims m
      WHERE m.id <> ALL(v_matched_ids)
        AND UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.cisf_no_norm, m.cisf_no, '')), '\s+', '', 'g')) = v_cisf_no_norm
        AND ROUND(COALESCE(m.amount_claimed, 0) * 100)::BIGINT = v_claimed_paise
        AND UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.personnel_name, '')), '\s+', ' ', 'g')) = v_name_norm
        AND UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.patient_relation, '')), '\s+', ' ', 'g')) = v_rel_norm
        AND UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.sub_bill_no, '')), '\s+', '', 'g')) = v_sub_norm
        AND UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.claim_ref, '')), '\s+', '', 'g')) = v_ref_norm
        AND (
          v_is_pending_account
          OR COALESCE(m.masked_account, '') = '**** (Pending)'
          OR COALESCE(m.account_hash, '') LIKE 'PENDING:%'
          OR LOWER(TRIM(COALESCE(m.account_hash, ''))) = LOWER(v_account_hash)
          OR (v_account_last4_hash <> '' AND LOWER(TRIM(COALESCE(m.account_last4_hash, ''))) = LOWER(v_account_last4_hash))
        );

      IF v_match_count = 1 THEN
        SELECT m.*
        INTO v_existing
        FROM public.medical_claims m
        WHERE m.id <> ALL(v_matched_ids)
          AND UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.cisf_no_norm, m.cisf_no, '')), '\s+', '', 'g')) = v_cisf_no_norm
          AND ROUND(COALESCE(m.amount_claimed, 0) * 100)::BIGINT = v_claimed_paise
          AND UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.personnel_name, '')), '\s+', ' ', 'g')) = v_name_norm
          AND UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.patient_relation, '')), '\s+', ' ', 'g')) = v_rel_norm
          AND UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.sub_bill_no, '')), '\s+', '', 'g')) = v_sub_norm
          AND UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.claim_ref, '')), '\s+', '', 'g')) = v_ref_norm
          AND (
            v_is_pending_account
            OR COALESCE(m.masked_account, '') = '**** (Pending)'
            OR COALESCE(m.account_hash, '') LIKE 'PENDING:%'
            OR LOWER(TRIM(COALESCE(m.account_hash, ''))) = LOWER(v_account_hash)
            OR (v_account_last4_hash <> '' AND LOWER(TRIM(COALESCE(m.account_last4_hash, ''))) = LOWER(v_account_last4_hash))
          )
        LIMIT 1;

        v_found_existing := TRUE;
        v_matched_ids := array_append(v_matched_ids, v_existing.id);

      ELSIF v_match_count > 1 THEN
        -- Ambiguous match: never insert duplicate or auto-merge; flag as Needs Review
        v_needs_review_count := v_needs_review_count + 1;
        v_skipped_review_count := v_skipped_review_count + 1;
        v_extra_errors := v_extra_errors || jsonb_build_array(
          jsonb_build_object(
            'rowNumber', v_source_row,
            'cisfNo', v_cisf_no,
            'name', v_personnel_name,
            'reason', 'Needs Review: multiple existing records match this claim identity; skipped auto-merge and duplicate insert',
            'rejectionCategory', 'needs_review'
          )
        );
        CONTINUE;

      ELSE
        -- Step C: Broad legacy-key check (for legacy U:/ROW: rows or minor optional-field formatting drift)
        SELECT COUNT(*)
        INTO v_match_count
        FROM public.medical_claims m
        WHERE m.id <> ALL(v_matched_ids)
          AND UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.cisf_no_norm, m.cisf_no, '')), '\s+', '', 'g')) = v_cisf_no_norm
          AND ROUND(COALESCE(m.amount_claimed, 0) * 100)::BIGINT = v_claimed_paise
          AND UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.personnel_name, '')), '\s+', ' ', 'g')) = v_name_norm
          AND (
            v_ref_norm = ''
            OR UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.claim_ref, '')), '\s+', '', 'g')) = ''
            OR UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.claim_ref, '')), '\s+', '', 'g')) = v_ref_norm
          )
          AND (
            v_sub_norm = ''
            OR UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.sub_bill_no, '')), '\s+', '', 'g')) = ''
            OR UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.sub_bill_no, '')), '\s+', '', 'g')) = v_sub_norm
          );

        IF v_match_count > 1 THEN
          -- Ambiguous candidate group: flag as Needs Review instead of duplicating
          v_needs_review_count := v_needs_review_count + 1;
          v_skipped_review_count := v_skipped_review_count + 1;
          v_extra_errors := v_extra_errors || jsonb_build_array(
            jsonb_build_object(
              'rowNumber', v_source_row,
              'cisfNo', v_cisf_no,
              'name', v_personnel_name,
              'reason', 'Needs Review: ambiguous legacy candidate match found; manual review required',
              'rejectionCategory', 'needs_review'
            )
          );
          CONTINUE;

        ELSIF v_match_count = 1 THEN
          SELECT m.*
          INTO v_existing
          FROM public.medical_claims m
          WHERE m.id <> ALL(v_matched_ids)
            AND UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.cisf_no_norm, m.cisf_no, '')), '\s+', '', 'g')) = v_cisf_no_norm
            AND ROUND(COALESCE(m.amount_claimed, 0) * 100)::BIGINT = v_claimed_paise
            AND UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.personnel_name, '')), '\s+', ' ', 'g')) = v_name_norm
            AND (
              v_ref_norm = ''
              OR UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.claim_ref, '')), '\s+', '', 'g')) = ''
              OR UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.claim_ref, '')), '\s+', '', 'g')) = v_ref_norm
            )
            AND (
              v_sub_norm = ''
              OR UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.sub_bill_no, '')), '\s+', '', 'g')) = ''
              OR UPPER(REGEXP_REPLACE(TRIM(COALESCE(m.sub_bill_no, '')), '\s+', '', 'g')) = v_sub_norm
            )
          LIMIT 1;

          -- Only auto-link if legacy U:/ROW: or matching non-empty claim_ref without conflicting relation; otherwise flag Needs Review
          IF (
            v_existing.claim_key LIKE 'U:%'
            OR v_existing.claim_key LIKE 'ROW:%'
            OR (
              v_ref_norm <> ''
              AND UPPER(REGEXP_REPLACE(TRIM(COALESCE(v_existing.claim_ref, '')), '\s+', '', 'g')) = v_ref_norm
            )
          ) AND (
            v_rel_norm = ''
            OR TRIM(COALESCE(v_existing.patient_relation, '')) = ''
            OR UPPER(REGEXP_REPLACE(TRIM(COALESCE(v_existing.patient_relation, '')), '\s+', ' ', 'g')) = v_rel_norm
          ) THEN
            v_found_existing := TRUE;
            v_matched_ids := array_append(v_matched_ids, v_existing.id);
          ELSE
            v_needs_review_count := v_needs_review_count + 1;
            v_skipped_review_count := v_skipped_review_count + 1;
            v_extra_errors := v_extra_errors || jsonb_build_array(
              jsonb_build_object(
                'rowNumber', v_source_row,
                'cisfNo', v_cisf_no,
                'name', v_personnel_name,
                'reason', 'Needs Review: partial match against existing claim ' || v_existing.claim_key || '; manual verification required',
                'rejectionCategory', 'needs_review'
              )
            );
            CONTINUE;
          END IF;
        END IF;
      END IF;
    END IF;

    -- Verify financial exceptions against authorized server logic & approval audit table
    IF v_amount_passed > v_amount_claimed THEN
      v_approval_verified := FALSE;

      IF v_found_existing
        AND COALESCE(v_existing.amount_mismatch_approved, FALSE) = TRUE
        AND v_existing.amount_claimed = v_amount_claimed
        AND v_existing.amount_passed = v_amount_passed
      THEN
        -- Existing approved financial exception with unchanged amounts is preserved
        v_approval_verified := TRUE;
      ELSIF v_inc_exc_approved = TRUE AND v_inc_exc_by <> '' THEN
        -- Verify approval either exists in claim_exception_approvals or is submitted by an active authorized profile
        IF EXISTS (
          SELECT 1 FROM public.claim_exception_approvals cea
          WHERE cea.claim_key = COALESCE(v_existing.claim_key, v_claim_key)
            AND cea.amount_claimed = v_amount_claimed
            AND cea.amount_passed = v_amount_passed
        ) THEN
          v_approval_verified := TRUE;
        ELSIF EXISTS (
          SELECT 1 FROM public.profiles p
          WHERE p.status = 'active'
            AND p.role IN ('admin', 'user')
            AND (
              LOWER(p.username) = LOWER(v_inc_exc_by)
              OR (p_owner_user_id IS NOT NULL AND p.id = p_owner_user_id)
            )
        ) THEN
          v_approval_verified := TRUE;
        END IF;
      END IF;

      IF NOT v_approval_verified THEN
        v_needs_review_count := v_needs_review_count + 1;
        v_skipped_review_count := v_skipped_review_count + 1;
        v_extra_errors := v_extra_errors || jsonb_build_array(
          jsonb_build_object(
            'rowNumber', v_source_row,
            'cisfNo', v_cisf_no,
            'name', v_personnel_name,
            'reason', 'Needs Review: Amount Passed exceeds Amount Claimed without verified authorized approval',
            'rejectionCategory', 'needs_review'
          )
        );
        CONTINUE;
      END IF;
    END IF;

    IF NOT v_found_existing THEN
      -- Safe INSERT with accurate inserted_count via GET DIAGNOSTICS ROW_COUNT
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
        v_claim_key,
        v_sub_bill_no,
        v_cisf_no,
        v_cisf_no_norm,
        v_rank,
        v_personnel_name,
        v_patient_relation,
        v_amount_claimed,
        v_amount_passed,
        v_account_hash,
        v_account_last4_hash,
        v_masked_account,
        v_claim_ref,
        v_status_override,
        v_remarks,
        v_hospital_name,
        v_source_row,
        p_batch_id,
        p_owner_user_id,
        v_scope,
        v_inc_exc_approved,
        v_inc_exc_by,
        v_inc_exc_at,
        v_inc_exc_reason
      )
      ON CONFLICT (claim_key) DO NOTHING;

      GET DIAGNOSTICS v_row_count = ROW_COUNT;
      IF v_row_count > 0 THEN
        v_inserted_count := v_inserted_count + 1;
        IF v_is_pending_account THEN
          v_needs_review_count := v_needs_review_count + 1;
        END IF;
      ELSE
        -- Conflict occurred; do not inflate inserted_count
        v_skipped_dup_count := v_skipped_dup_count + 1;
      END IF;

    ELSE
      -- Safe UPDATE preserving existing claim_key, accounts, approvals, and ownership when incoming optional fields are blank
      v_eff_sub_bill_no := COALESCE(NULLIF(v_sub_bill_no, ''), COALESCE(v_existing.sub_bill_no, ''));
      v_eff_rank := COALESCE(NULLIF(NULLIF(v_rank, '-'), ''), NULLIF(TRIM(COALESCE(v_existing.rank, '')), ''), '-');
      v_eff_patient_rel := COALESCE(NULLIF(v_patient_relation, ''), COALESCE(v_existing.patient_relation, ''));
      v_eff_claim_ref := COALESCE(NULLIF(v_claim_ref, ''), COALESCE(v_existing.claim_ref, ''));
      v_eff_hospital := COALESCE(NULLIF(v_hospital_name, ''), COALESCE(v_existing.hospital_name, ''));

      IF (v_is_pending_account OR v_account_hash = '')
         AND TRIM(COALESCE(v_existing.account_hash, '')) <> ''
         AND COALESCE(v_existing.masked_account, '') <> '**** (Pending)'
         AND v_existing.account_hash NOT LIKE 'PENDING:%'
      THEN
        v_eff_account_hash := v_existing.account_hash;
      ELSE
        v_eff_account_hash := COALESCE(NULLIF(v_account_hash, ''), COALESCE(v_existing.account_hash, ''));
      END IF;

      v_eff_last4_hash := COALESCE(NULLIF(v_account_last4_hash, ''), COALESCE(v_existing.account_last4_hash, ''));

      IF (v_masked_account = '' OR v_masked_account = '**** (Pending)')
         AND TRIM(COALESCE(v_existing.masked_account, '')) <> ''
         AND v_existing.masked_account <> '**** (Pending)'
      THEN
        v_eff_masked_account := v_existing.masked_account;
      ELSE
        v_eff_masked_account := COALESCE(NULLIF(v_masked_account, ''), COALESCE(v_existing.masked_account, ''));
      END IF;

      v_eff_owner_uid := COALESCE(v_existing.uploaded_by_user_id, p_owner_user_id);
      v_eff_owner_scope := COALESCE(NULLIF(TRIM(COALESCE(v_existing.owner_scope, '')), ''), v_scope);

      -- Never silently overwrite existing approved financial exceptions
      IF COALESCE(v_existing.amount_mismatch_approved, FALSE) = TRUE THEN
        v_eff_exc_approved := TRUE;
        v_eff_exc_by := COALESCE(NULLIF(TRIM(COALESCE(v_existing.exception_approved_by, '')), ''), v_inc_exc_by);
        v_eff_exc_at := COALESCE(v_existing.exception_approved_at, v_inc_exc_at);
        v_eff_exc_reason := COALESCE(NULLIF(TRIM(COALESCE(v_existing.exception_reason, '')), ''), v_inc_exc_reason);
      ELSE
        v_eff_exc_approved := v_inc_exc_approved;
        v_eff_exc_by := v_inc_exc_by;
        v_eff_exc_at := v_inc_exc_at;
        v_eff_exc_reason := v_inc_exc_reason;
      END IF;

      v_changed := (
        COALESCE(TRIM(v_existing.sub_bill_no), '') IS DISTINCT FROM TRIM(v_eff_sub_bill_no)
        OR COALESCE(TRIM(v_existing.cisf_no), '') IS DISTINCT FROM v_cisf_no
        OR COALESCE(TRIM(v_existing.cisf_no_norm), '') IS DISTINCT FROM v_cisf_no_norm
        OR COALESCE(NULLIF(TRIM(v_existing.rank), ''), '-') IS DISTINCT FROM v_eff_rank
        OR COALESCE(TRIM(v_existing.personnel_name), '') IS DISTINCT FROM v_personnel_name
        OR COALESCE(TRIM(v_existing.patient_relation), '') IS DISTINCT FROM TRIM(v_eff_patient_rel)
        OR COALESCE(v_existing.amount_claimed, 0) IS DISTINCT FROM v_amount_claimed
        OR COALESCE(v_existing.amount_passed, 0) IS DISTINCT FROM v_amount_passed
        OR COALESCE(TRIM(v_existing.account_hash), '') IS DISTINCT FROM TRIM(v_eff_account_hash)
        OR COALESCE(TRIM(v_existing.account_last4_hash), '') IS DISTINCT FROM TRIM(v_eff_last4_hash)
        OR COALESCE(TRIM(v_existing.masked_account), '') IS DISTINCT FROM TRIM(v_eff_masked_account)
        OR COALESCE(TRIM(v_existing.claim_ref), '') IS DISTINCT FROM TRIM(v_eff_claim_ref)
        OR COALESCE(TRIM(v_existing.claim_status_override), '') IS DISTINCT FROM v_status_override
        OR COALESCE(TRIM(v_existing.remarks), '') IS DISTINCT FROM v_remarks
        OR COALESCE(TRIM(v_existing.hospital_name), '') IS DISTINCT FROM TRIM(v_eff_hospital)
        OR COALESCE(v_existing.amount_mismatch_approved, FALSE) IS DISTINCT FROM v_eff_exc_approved
      );

      IF v_changed THEN
        IF NULLIF(TRIM(COALESCE(v_existing.batch_id, '')), '') IS NOT NULL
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

        -- Preserve existing v_existing.claim_key unconditionally on update
        UPDATE public.medical_claims SET
          sub_bill_no = v_eff_sub_bill_no,
          cisf_no = v_cisf_no,
          cisf_no_norm = v_cisf_no_norm,
          rank = v_eff_rank,
          personnel_name = v_personnel_name,
          patient_relation = v_eff_patient_rel,
          amount_claimed = v_amount_claimed,
          amount_passed = v_amount_passed,
          account_hash = v_eff_account_hash,
          account_last4_hash = v_eff_last4_hash,
          masked_account = v_eff_masked_account,
          claim_ref = v_eff_claim_ref,
          claim_status_override = v_status_override,
          remarks = v_remarks,
          hospital_name = v_eff_hospital,
          source_row = CASE WHEN v_source_row > 0 THEN v_source_row ELSE public.medical_claims.source_row END,
          batch_id = p_batch_id,
          uploaded_by_user_id = v_eff_owner_uid,
          owner_scope = v_eff_owner_scope,
          amount_mismatch_approved = v_eff_exc_approved,
          exception_approved_by = v_eff_exc_by,
          exception_approved_at = v_eff_exc_at,
          exception_reason = v_eff_exc_reason,
          updated_at = NOW()
        WHERE id = v_existing.id;

        v_updated_count := v_updated_count + 1;
        IF v_eff_masked_account = '**** (Pending)' OR v_eff_account_hash LIKE 'PENDING:%' THEN
          v_needs_review_count := v_needs_review_count + 1;
        END IF;
      ELSE
        v_skipped_dup_count := v_skipped_dup_count + 1;
        IF v_eff_masked_account = '**** (Pending)' OR v_eff_account_hash LIKE 'PENDING:%' THEN
          v_needs_review_count := v_needs_review_count + 1;
        END IF;
      END IF;
    END IF;
  END LOOP;

  -- Reconcile all import classifications against genuine total Excel rows
  v_expected_incoming := GREATEST(0, COALESCE(p_total_rows, 0) - COALESCE(p_rejected_count, 0));
  IF COALESCE(p_total_rows, 0) > 0 AND v_payload_count > v_expected_incoming THEN
    RAISE EXCEPTION
      'Import classification mismatch: incoming payload rows (%) exceed non-rejected Excel total (% = % total - % rejected).',
      v_payload_count, v_expected_incoming, p_total_rows, p_rejected_count;
  END IF;

  v_prefiltered_unchanged := GREATEST(0, v_expected_incoming - v_payload_count);
  IF v_prefiltered_unchanged > 0 THEN
    SELECT COUNT(*) INTO v_db_total_count FROM public.medical_claims;
    IF v_db_total_count < v_prefiltered_unchanged THEN
      RAISE EXCEPTION
        'Import classification mismatch: backend pre-filtered % unchanged row(s), but public.medical_claims only contains % row(s).',
        v_prefiltered_unchanged, v_db_total_count;
    END IF;
  END IF;

  v_total_unchanged := v_skipped_dup_count + v_prefiltered_unchanged;
  v_final_rejected_count := COALESCE(p_rejected_count, 0) + v_extra_rejected_count;
  v_final_duplicate_count := COALESCE(p_duplicate_count, 0) + v_extra_duplicate_count;

  IF COALESCE(p_total_rows, 0) > 0 THEN
    v_accounted_total := v_inserted_count + v_updated_count + v_total_unchanged + v_skipped_review_count + v_final_rejected_count;
    IF v_accounted_total <> p_total_rows THEN
      RAISE EXCEPTION
        'Import classification reconciliation failed: inserted(%) + updated(%) + unchanged(%) + skipped_review(%) + rejected(%) = %, expected total_rows=%',
        v_inserted_count, v_updated_count, v_total_unchanged, v_skipped_review_count, v_final_rejected_count, v_accounted_total, p_total_rows;
    END IF;
  END IF;

  v_final_errors := (
    SELECT COALESCE(jsonb_agg(item), '[]'::jsonb)
    FROM (
      SELECT item
      FROM jsonb_array_elements(COALESCE(p_error_summary, '[]'::jsonb) || v_extra_errors) AS item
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
    COALESCE(p_file_name, ''),
    p_mode,
    p_storage_path,
    COALESCE(p_total_rows, 0),
    v_inserted_count,
    v_updated_count,
    v_total_unchanged,
    v_needs_review_count,
    v_final_rejected_count,
    v_final_duplicate_count,
    COALESCE(p_imported_by, ''),
    p_owner_user_id,
    v_scope,
    CASE
      WHEN v_final_rejected_count > 0 OR v_skipped_review_count > 0 THEN 'Partial'
      ELSE 'Success'
    END,
    v_final_errors
  );

  RETURN jsonb_build_object(
    'diff_version', 3,
    'batch_id', p_batch_id,
    'imported_count', v_inserted_count,
    'updated_count', v_updated_count,
    'unchanged_count', v_total_unchanged,
    'skipped_duplicate_count', v_total_unchanged,
    'needs_review_count', v_needs_review_count,
    'skipped_review_count', v_skipped_review_count,
    'rejected_count', v_final_rejected_count,
    'duplicate_count', v_final_duplicate_count,
    'reconciled_total_rows', COALESCE(p_total_rows, v_accounted_total)
  );
END;
$rpc$;

REVOKE ALL ON FUNCTION public.import_medical_claims_batch(
  TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, INTEGER, JSONB, JSONB, UUID, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.import_medical_claims_batch(
  TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, INTEGER, JSONB, JSONB, UUID, TEXT
) TO service_role;

-- Verify single unambiguous RPC overload exists
DO $mig$
DECLARE
  v_overload_count INTEGER := 0;
BEGIN
  SELECT COUNT(*)
  INTO v_overload_count
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'public'
    AND p.proname = 'import_medical_claims_batch';

  IF v_overload_count <> 1 THEN
    RAISE EXCEPTION 'Expected exactly 1 canonical import_medical_claims_batch overload, found %.', v_overload_count;
  END IF;
END $mig$;

COMMIT;


-- ============================================================================
-- [SECTION C] POST-MIGRATION READ-ONLY VERIFICATION QUERIES
-- (Safe SELECT-only diagnostics; run AFTER executing Section B)
-- ============================================================================
/*
-- C1. Verify preserved claim counts, financial totals, and pending-account review count
SELECT
  COUNT(*) AS total_claims,
  COALESCE(SUM(amount_claimed), 0) AS gross_claimed_amount,
  COALESCE(SUM(amount_passed), 0) AS total_passed_amount,
  COUNT(*) FILTER (WHERE masked_account = '**** (Pending)' OR account_hash LIKE 'PENDING:%') AS pending_account_review_count
FROM public.medical_claims;

-- C2. Verify constraint validation status and surface any unapproved invalid financial rows
SELECT
  conname,
  convalidated AS is_constraint_validated
FROM pg_constraint
WHERE conrelid = 'public.medical_claims'::regclass
  AND conname = 'medical_claims_amount_passed_integrity_check';

SELECT
  id,
  claim_key,
  cisf_no,
  personnel_name,
  amount_claimed,
  amount_passed,
  amount_mismatch_approved,
  exception_approved_by
FROM public.medical_claims
WHERE amount_claimed < 0
   OR amount_passed < 0
   OR (amount_passed > amount_claimed AND COALESCE(amount_mismatch_approved, FALSE) = FALSE);

-- C3. Confirm single RPC overload, SECURITY DEFINER, and service_role-only execution privileges
SELECT
  p.proname,
  pg_get_function_identity_arguments(p.oid) AS identity_args,
  p.prosecdef AS is_security_definer,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_can_exec,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_can_exec,
  has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role_can_exec
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname = 'import_medical_claims_batch';

-- C4. Confirm RLS enabled & required schema columns present
SELECT
  table_name,
  column_name,
  data_type
FROM information_schema.columns
WHERE table_schema = 'public'
  AND table_name IN ('medical_claims', 'claim_import_history')
  AND column_name IN ('unchanged_count', 'needs_review_count', 'account_last4_hash', 'masked_account', 'amount_mismatch_approved', 'owner_scope')
ORDER BY table_name, column_name;
*/
