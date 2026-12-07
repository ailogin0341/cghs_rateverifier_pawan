-- ============================================================================
-- NON-DESTRUCTIVE MIGRATION: PERSONNEL NOMINAL ROLL TABLE & RLS POLICIES
-- Safe to execute on an existing CISF Medical Claim Portal Supabase database.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.nominal_roll (
  cisf_no TEXT PRIMARY KEY,
  rank TEXT NOT NULL,
  full_name TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_nominal_roll_updated_at
  ON public.nominal_roll (updated_at DESC);

CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_nominal_roll_updated_at') THEN
    CREATE TRIGGER trg_nominal_roll_updated_at
      BEFORE UPDATE ON public.nominal_roll
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
END $$;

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
    WHERE p.id = auth.uid()
      AND p.status = 'active'
      AND p.role IN ('admin', 'user')
  );
$$;

ALTER TABLE public.nominal_roll ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  DROP POLICY IF EXISTS nominal_roll_staff_select ON public.nominal_roll;
  CREATE POLICY nominal_roll_staff_select ON public.nominal_roll
    FOR SELECT TO authenticated
    USING (public.is_active_unit_staff());

  DROP POLICY IF EXISTS nominal_roll_staff_insert ON public.nominal_roll;
  CREATE POLICY nominal_roll_staff_insert ON public.nominal_roll
    FOR INSERT TO authenticated
    WITH CHECK (public.is_active_unit_staff());

  DROP POLICY IF EXISTS nominal_roll_staff_update ON public.nominal_roll;
  CREATE POLICY nominal_roll_staff_update ON public.nominal_roll
    FOR UPDATE TO authenticated
    USING (public.is_active_unit_staff())
    WITH CHECK (public.is_active_unit_staff());
END $$;

REVOKE ALL ON public.nominal_roll FROM anon;
GRANT SELECT, INSERT, UPDATE ON public.nominal_roll TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.nominal_roll TO service_role;
