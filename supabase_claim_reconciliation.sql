-- ============================================================================
-- CISF Medical Claim Data Reconciliation & Audit State Migration
-- Safe to run multiple times (idempotent)
-- ============================================================================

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
