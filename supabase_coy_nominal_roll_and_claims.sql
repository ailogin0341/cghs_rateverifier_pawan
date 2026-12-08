BEGIN;

-- ============================================================================
-- NON-DESTRUCTIVE MIGRATION: COY-WISE NOMINAL ROLL & COY MEDICAL CLAIM STATUS
-- Safe, idempotent, non-destructive migration wrapped in BEGIN ... COMMIT.
-- Preserves all existing Nominal Roll, Medical Claims, Auth, Export & Audit data.
-- ============================================================================

-- 1. Enhance public.nominal_roll with Coy mapping & New Arrival tracking
ALTER TABLE IF EXISTS public.nominal_roll
  ADD COLUMN IF NOT EXISTS coy TEXT NOT NULL DEFAULT '';

ALTER TABLE IF EXISTS public.nominal_roll
  ADD COLUMN IF NOT EXISTS is_new_arrival BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE IF EXISTS public.nominal_roll
  ADD COLUMN IF NOT EXISTS new_arrival_confirmed_by TEXT NOT NULL DEFAULT '';

ALTER TABLE IF EXISTS public.nominal_roll
  ADD COLUMN IF NOT EXISTS new_arrival_confirmed_at TIMESTAMPTZ;

ALTER TABLE IF EXISTS public.nominal_roll
  ADD COLUMN IF NOT EXISTS coy_updated_by TEXT NOT NULL DEFAULT '';

ALTER TABLE IF EXISTS public.nominal_roll
  ADD COLUMN IF NOT EXISTS coy_updated_at TIMESTAMPTZ;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.nominal_roll'::regclass
      AND conname = 'nominal_roll_coy_check'
  ) THEN
    ALTER TABLE public.nominal_roll DROP CONSTRAINT nominal_roll_coy_check;
  END IF;

  ALTER TABLE public.nominal_roll
    ADD CONSTRAINT nominal_roll_coy_check
    CHECK (
      coy IN ('', 'HQrs-Coy', 'OPS-Coy', 'A-Coy', 'B-Coy', 'C-Coy', 'Tower-Coy')
    );
END $$;

CREATE INDEX IF NOT EXISTS idx_nominal_roll_coy
  ON public.nominal_roll (coy)
  WHERE coy <> '';

CREATE INDEX IF NOT EXISTS idx_nominal_roll_new_arrival
  ON public.nominal_roll (is_new_arrival)
  WHERE is_new_arrival = TRUE;

-- 2. Non-destructive canonical deduplication of any whitespace-variant CISF Nos. in nominal_roll
DO $$
DECLARE
  v_rec RECORD;
  v_norm TEXT;
  v_existing RECORD;
BEGIN
  IF to_regclass('public.nominal_roll') IS NULL THEN
    RETURN;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cisf_nominal_roll_write_lock'));

  FOR v_rec IN
    SELECT *
    FROM public.nominal_roll
    WHERE cisf_no ~ '\s'
  LOOP
    v_norm := regexp_replace(TRIM(v_rec.cisf_no), '\s+', '', 'g');
    IF v_norm = '' OR v_norm = v_rec.cisf_no THEN
      CONTINUE;
    END IF;

    SELECT * INTO v_existing
    FROM public.nominal_roll
    WHERE cisf_no = v_norm
    LIMIT 1;

    IF FOUND THEN
      UPDATE public.nominal_roll
      SET
        account_hash = COALESCE(NULLIF(account_hash, ''), v_rec.account_hash, ''),
        masked_account = COALESCE(NULLIF(masked_account, ''), v_rec.masked_account, ''),
        coy = COALESCE(NULLIF(coy, ''), v_rec.coy, ''),
        updated_at = GREATEST(updated_at, v_rec.updated_at)
      WHERE cisf_no = v_norm;

      DELETE FROM public.nominal_roll WHERE cisf_no = v_rec.cisf_no;
    ELSE
      UPDATE public.nominal_roll
      SET cisf_no = v_norm
      WHERE cisf_no = v_rec.cisf_no;
    END IF;
  END LOOP;
END $$;

-- Ensure canonical uniqueness on normalized trimmed CISF No.
CREATE UNIQUE INDEX IF NOT EXISTS idx_nominal_roll_cisf_unique_trim
  ON public.nominal_roll ((regexp_replace(TRIM(cisf_no), '\s+', '', 'g')));

-- 3. Role & Coy Helper Functions (SECURITY DEFINER, tamper-resistant)
CREATE OR REPLACE FUNCTION public.is_active_writer()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.status = 'active'
      AND p.role = 'writer'
  );
$$;

CREATE OR REPLACE FUNCTION public.is_active_hqrs_writer()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = auth.uid()
      AND p.status = 'active'
      AND p.role = 'writer'
      AND p.coy = 'HQrs-Coy'
  );
$$;

CREATE OR REPLACE FUNCTION public.get_current_writer_coy()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(p.coy, '')
  FROM public.profiles p
  WHERE p.id = auth.uid()
    AND p.status = 'active'
    AND p.role = 'writer'
  LIMIT 1;
$$;

-- 4. Atomic Master Nominal Roll Batch Upsert (Admin / Authorized Unit User)
--    - Preserves existing Coy mapping and Coy metadata.
--    - Preserves existing account_hash / masked_account when upload omits Account No.
--    - Auto-reconciles any confirmed New Arrival (sets is_new_arrival = FALSE) cleanly without duplicates.
CREATE OR REPLACE FUNCTION public.upsert_master_nominal_roll_batch(
  p_rows JSONB,
  p_updated_by TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_elem JSONB;
  v_cisf TEXT;
  v_rank TEXT;
  v_name TEXT;
  v_acct_hash TEXT;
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
$$;

-- 5. Atomic Coy-wise Nominal Roll Batch Upsert (Admin, Approved Users & Approved HQrs Writers)
--    - Preserves existing verified Rank, Name, account_hash & masked_account for matched personnel.
--    - Updates Coy mapping automatically (including Coy transfers across uploads).
--    - Inserts confirmed New Arrivals cleanly without requiring Admin approval.
--    - Never deletes existing personnel absent from the Excel file.
CREATE OR REPLACE FUNCTION public.upsert_coy_nominal_roll_batch(
  p_rows JSONB,
  p_updated_by TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_elem JSONB;
  v_cisf TEXT;
  v_rank TEXT;
  v_name TEXT;
  v_coy TEXT;
  v_is_new BOOLEAN;
  v_existing RECORD;
  v_matched_count INTEGER := 0;
  v_coy_updated_count INTEGER := 0;
  v_new_arrivals_count INTEGER := 0;
  v_unchanged_count INTEGER := 0;
  v_now TIMESTAMPTZ := NOW();
  v_actor TEXT := COALESCE(NULLIF(TRIM(p_updated_by), ''), 'authorized_uploader');
BEGIN
  IF auth.role() <> 'service_role'
     AND NOT public.is_active_unit_staff()
     AND NOT public.is_active_hqrs_writer() THEN
    RAISE EXCEPTION 'Unauthorized: Active Administrator, User, or HQrs Writer privileges required.';
  END IF;

  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' THEN
    RAISE EXCEPTION 'Validated Coy Nominal Roll rows array is required.';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cisf_nominal_roll_write_lock'));

  FOR v_elem IN SELECT * FROM jsonb_array_elements(p_rows)
  LOOP
    v_cisf := regexp_replace(TRIM(COALESCE(v_elem->>'cisf_no', '')), '\s+', '', 'g');
    v_rank := regexp_replace(TRIM(COALESCE(v_elem->>'rank', '')), '\s+', ' ', 'g');
    v_name := regexp_replace(TRIM(COALESCE(v_elem->>'full_name', '')), '\s+', ' ', 'g');
    v_coy := TRIM(COALESCE(v_elem->>'coy', ''));
    v_is_new := COALESCE((v_elem->>'is_new_arrival')::BOOLEAN, FALSE);

    IF v_cisf !~ '^\d{9}$' OR v_coy NOT IN ('HQrs-Coy', 'OPS-Coy', 'A-Coy', 'B-Coy', 'C-Coy', 'Tower-Coy') THEN
      CONTINUE;
    END IF;

    SELECT cisf_no, coy, is_new_arrival
    INTO v_existing
    FROM public.nominal_roll
    WHERE cisf_no = v_cisf
    LIMIT 1;

    IF FOUND THEN
      v_matched_count := v_matched_count + 1;
      IF COALESCE(v_existing.coy, '') IS DISTINCT FROM v_coy THEN
        UPDATE public.nominal_roll
        SET
          coy = v_coy,
          coy_updated_by = v_actor,
          coy_updated_at = v_now,
          updated_at = v_now
        WHERE cisf_no = v_cisf;
        v_coy_updated_count := v_coy_updated_count + 1;
      ELSE
        v_unchanged_count := v_unchanged_count + 1;
      END IF;
    ELSIF v_is_new AND v_rank <> '' AND char_length(v_name) >= 2 THEN
      INSERT INTO public.nominal_roll (
        cisf_no,
        rank,
        full_name,
        account_hash,
        masked_account,
        coy,
        is_new_arrival,
        new_arrival_confirmed_by,
        new_arrival_confirmed_at,
        coy_updated_by,
        coy_updated_at,
        updated_by,
        created_at,
        updated_at
      )
      VALUES (
        v_cisf,
        v_rank,
        v_name,
        '',
        '',
        v_coy,
        TRUE,
        v_actor,
        v_now,
        v_actor,
        v_now,
        v_actor,
        v_now,
        v_now
      )
      ON CONFLICT (cisf_no) DO UPDATE SET
        coy = EXCLUDED.coy,
        coy_updated_by = EXCLUDED.coy_updated_by,
        coy_updated_at = v_now,
        updated_at = v_now;

      v_new_arrivals_count := v_new_arrivals_count + 1;
      v_coy_updated_count := v_coy_updated_count + 1;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'matched', v_matched_count,
    'coy_updated', v_coy_updated_count,
    'new_arrivals', v_new_arrivals_count,
    'unchanged', v_unchanged_count
  );
END;
$$;

-- 6. Column-level protection & Writer-safe RLS Views (Zero Account No. / Account Hash exposure)
REVOKE SELECT ON public.nominal_roll FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  cisf_no,
  rank,
  full_name,
  masked_account,
  coy,
  is_new_arrival,
  new_arrival_confirmed_by,
  new_arrival_confirmed_at,
  coy_updated_by,
  coy_updated_at,
  updated_by,
  created_at,
  updated_at
) ON public.nominal_roll TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.nominal_roll TO service_role;

CREATE OR REPLACE VIEW public.writer_coy_nominal_roll
WITH (security_invoker = false)
AS
SELECT
  nr.cisf_no,
  nr.rank,
  nr.full_name,
  nr.coy,
  nr.is_new_arrival,
  nr.coy_updated_at,
  nr.updated_at
FROM public.nominal_roll nr
WHERE public.is_active_unit_staff()
   OR public.is_active_hqrs_writer()
   OR (
     public.is_active_writer()
     AND nr.coy <> ''
     AND nr.coy = public.get_current_writer_coy()
   );

CREATE OR REPLACE VIEW public.writer_coy_medical_claims
WITH (security_invoker = false)
AS
SELECT
  mc.id,
  mc.claim_key,
  mc.sub_bill_no,
  mc.cisf_no,
  mc.cisf_no_norm,
  mc.rank,
  mc.personnel_name,
  mc.patient_relation,
  mc.amount_claimed,
  mc.amount_passed,
  mc.claim_ref,
  mc.claim_status_override,
  mc.remarks,
  mc.hospital_name,
  mc.source_row,
  mc.created_at,
  mc.updated_at,
  nr.coy
FROM public.medical_claims mc
JOIN public.nominal_roll nr
  ON regexp_replace(TRIM(mc.cisf_no_norm), '\s+', '', 'g') = nr.cisf_no
WHERE public.is_active_unit_staff()
   OR (
     public.is_active_writer()
     AND nr.coy <> ''
     AND nr.coy = public.get_current_writer_coy()
   );

REVOKE ALL ON public.writer_coy_nominal_roll FROM PUBLIC, anon;
REVOKE ALL ON public.writer_coy_medical_claims FROM PUBLIC, anon;
GRANT SELECT ON public.writer_coy_nominal_roll TO authenticated, service_role;
GRANT SELECT ON public.writer_coy_medical_claims TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.is_active_writer() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.is_active_hqrs_writer() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_current_writer_coy() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.upsert_master_nominal_roll_batch(JSONB, TEXT) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.upsert_coy_nominal_roll_batch(JSONB, TEXT) FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION public.is_active_writer() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_active_hqrs_writer() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_current_writer_coy() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.upsert_master_nominal_roll_batch(JSONB, TEXT) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.upsert_coy_nominal_roll_batch(JSONB, TEXT) TO authenticated, service_role;

COMMIT;
