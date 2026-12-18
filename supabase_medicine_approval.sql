-- ============================================================================
-- MEDICINE / DRUG MANUAL REIMBURSEMENT SCHEMA MIGRATION
-- Safe, idempotent migration for CGHS Rate Verification bills & entries
-- ============================================================================

-- 1. Extend public.bills with breakdown totals for CGHS vs Medicine / Drug
ALTER TABLE public.bills
  ADD COLUMN IF NOT EXISTS cghs_matched_amount NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS medicine_allowed_amount NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_admissible_amount NUMERIC NOT NULL DEFAULT 0;

-- 2. Normalized line-item table preserving Medicine / Drug approval audit trail
CREATE TABLE IF NOT EXISTS public.bill_entries (
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL REFERENCES public.bills(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  sr_no INTEGER NOT NULL DEFAULT 1,
  entry_date TEXT NOT NULL DEFAULT '',
  treatment TEXT NOT NULL DEFAULT '',
  cghs_name TEXT NOT NULL DEFAULT '',
  qty NUMERIC NOT NULL DEFAULT 1,
  billed_amount NUMERIC NOT NULL DEFAULT 0,
  cghs_code TEXT NOT NULL DEFAULT '',
  cghs_rate TEXT,
  classification TEXT NOT NULL DEFAULT 'CGHS' CHECK (classification IN ('CGHS', 'MEDICINE')),
  ceiling_amount NUMERIC,
  deduction_amount NUMERIC NOT NULL DEFAULT 0,
  payable_amount NUMERIC,
  status TEXT NOT NULL DEFAULT 'Pending',
  remarks TEXT NOT NULL DEFAULT '',
  is_medicine_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  medicine_approved_amount NUMERIC NOT NULL DEFAULT 0,
  medicine_approved_by TEXT,
  medicine_approved_at TIMESTAMPTZ,
  medicine_approval_remarks TEXT NOT NULL DEFAULT '',
  previous_cghs_match JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.bill_entries
  ADD COLUMN IF NOT EXISTS is_medicine_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS medicine_approved_amount NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS medicine_approved_by TEXT,
  ADD COLUMN IF NOT EXISTS medicine_approved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS medicine_approval_remarks TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS previous_cghs_match JSONB;

CREATE INDEX IF NOT EXISTS idx_bill_entries_bill_id
  ON public.bill_entries (bill_id, sr_no);

CREATE INDEX IF NOT EXISTS idx_bill_entries_medicine_allowed
  ON public.bill_entries (bill_id)
  WHERE is_medicine_allowed = TRUE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_bill_entries_updated_at') THEN
    CREATE TRIGGER trg_bill_entries_updated_at
      BEFORE UPDATE ON public.bill_entries
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
END $$;

ALTER TABLE public.bill_entries ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname='public' AND tablename='bill_entries' AND policyname='bill_entries_owner_or_admin_all'
  ) THEN
    CREATE POLICY bill_entries_owner_or_admin_all
      ON public.bill_entries
      FOR ALL TO authenticated
      USING (auth.uid() = user_id OR public.is_admin())
      WITH CHECK (auth.uid() = user_id OR public.is_admin());
  END IF;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.bill_entries TO authenticated;
GRANT ALL ON public.bill_entries TO service_role;
