-- ============================================================================
-- NON-DESTRUCTIVE MIGRATION: MULTI-CLAIM WRITER APPLICATIONS & DUPLICATE GUARD
-- Safe to execute on an existing CISF CGHS Audit Portal Supabase database.
-- Preserves all historical writer_claims rows and security policies.
-- ============================================================================

-- 1. Add multi-claim line items and client submission idempotency columns safely
ALTER TABLE IF EXISTS public.writer_claims
  ADD COLUMN IF NOT EXISTS claim_items JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE IF EXISTS public.writer_claims
  ADD COLUMN IF NOT EXISTS client_submission_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_writer_claims_client_sub
  ON public.writer_claims (writer_user_id, client_submission_id)
  WHERE client_submission_id IS NOT NULL AND client_submission_id <> '';

-- 2. Backfill claim_items ONLY for historical single-claim rows where claim_items is empty
--    (non-destructive: keeps every existing column untouched)
UPDATE public.writer_claims
SET claim_items = jsonb_build_array(
  jsonb_build_object(
    'id', id || '-1',
    'cisfNo', cisf_no,
    'rank', rank,
    'personnelName', personnel_name,
    'hospitalName', hospital_name,
    'patientRelation', COALESCE(NULLIF(patient_relation, ''), 'Self'),
    'amountClaimed', amount_claimed
  )
)
WHERE (claim_items IS NULL OR jsonb_array_length(claim_items) = 0)
  AND COALESCE(cisf_no, '') <> '';

-- 3. Harden user_work own policy against server-managed fallback keys if policy exists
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
      )
      WITH CHECK (
        auth.uid() = user_id
        AND id NOT LIKE '__claim_portal__::%'
        AND id NOT LIKE '__writer_meta__::%'
        AND id NOT LIKE '__writer_claim__::%'
        AND id NOT LIKE '__writer_claim_items__::%'
        AND id NOT LIKE '__nominal_roll__::%'
      );
  END IF;
END $$;
