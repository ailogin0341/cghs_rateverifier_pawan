-- ============================================================================
-- CISF CGHS Medical Bill Audit Portal
-- Non-Destructive SQL Migration: Self-Account Deletion & Record Preservation
-- Safe to run multiple times (idempotent)
-- ============================================================================

BEGIN;

-- 1. Preserve official Writer Claim Applications when a Writer deletes their own account
-- (Converts writer_user_id from NOT NULL + ON DELETE CASCADE to nullable + ON DELETE SET NULL)
DO $$
DECLARE
  v_conname TEXT;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'writer_claims' AND column_name = 'writer_user_id'
  ) THEN
    ALTER TABLE public.writer_claims
      ALTER COLUMN writer_user_id DROP NOT NULL;

    FOR v_conname IN
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
      WHERE c.conrelid = 'public.writer_claims'::regclass
        AND c.contype = 'f'
        AND a.attname = 'writer_user_id'
    LOOP
      EXECUTE format('ALTER TABLE public.writer_claims DROP CONSTRAINT IF EXISTS %I', v_conname);
    END LOOP;

    ALTER TABLE public.writer_claims
      ADD CONSTRAINT writer_claims_writer_user_id_fkey
      FOREIGN KEY (writer_user_id) REFERENCES auth.users(id) ON DELETE SET NULL;
  END IF;
END $$;

-- 2. Preserve audited Bills when a User deletes their own account
DO $$
DECLARE
  v_conname TEXT;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'bills' AND column_name = 'user_id'
  ) THEN
    ALTER TABLE public.bills
      ALTER COLUMN user_id DROP NOT NULL;

    FOR v_conname IN
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
      WHERE c.conrelid = 'public.bills'::regclass
        AND c.contype = 'f'
        AND a.attname = 'user_id'
    LOOP
      EXECUTE format('ALTER TABLE public.bills DROP CONSTRAINT IF EXISTS %I', v_conname);
    END LOOP;

    ALTER TABLE public.bills
      ADD CONSTRAINT bills_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;
  END IF;
END $$;

-- 3. Preserve Bill Documents attribution if a User deletes their own account
DO $$
DECLARE
  v_conname TEXT;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'bill_documents' AND column_name = 'user_id'
  ) THEN
    ALTER TABLE public.bill_documents
      ALTER COLUMN user_id DROP NOT NULL;

    FOR v_conname IN
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
      WHERE c.conrelid = 'public.bill_documents'::regclass
        AND c.contype = 'f'
        AND a.attname = 'user_id'
    LOOP
      EXECUTE format('ALTER TABLE public.bill_documents DROP CONSTRAINT IF EXISTS %I', v_conname);
    END LOOP;

    ALTER TABLE public.bill_documents
      ADD CONSTRAINT bill_documents_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;
  END IF;
END $$;

-- 4. Preserve shared system fallback records stored in public.user_work
-- (e.g., __writer_claim__::*, __nominal_roll__::*, __coy_map__::*, __claim_portal__::*, export batches)
DO $$
DECLARE
  v_conname TEXT;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'user_work' AND column_name = 'user_id'
  ) THEN
    ALTER TABLE public.user_work
      ALTER COLUMN user_id DROP NOT NULL;

    FOR v_conname IN
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
      WHERE c.conrelid = 'public.user_work'::regclass
        AND c.contype = 'f'
        AND a.attname = 'user_id'
    LOOP
      EXECUTE format('ALTER TABLE public.user_work DROP CONSTRAINT IF EXISTS %I', v_conname);
    END LOOP;

    ALTER TABLE public.user_work
      ADD CONSTRAINT user_work_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;
  END IF;
END $$;

-- 5. Minimal audit table for voluntary account deletions (retains no passwords, tokens, email, or unnecessary PII)
CREATE TABLE IF NOT EXISTS public.deleted_accounts_audit (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  deleted_user_id UUID NOT NULL,
  account_identifier TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'writer')),
  coy TEXT,
  action TEXT NOT NULL DEFAULT 'SELF_ACCOUNT_DELETE',
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_deleted_accounts_audit_deleted_at
  ON public.deleted_accounts_audit (deleted_at DESC);

ALTER TABLE public.deleted_accounts_audit ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  DROP POLICY IF EXISTS deleted_accounts_audit_admin_select ON public.deleted_accounts_audit;
  CREATE POLICY deleted_accounts_audit_admin_select ON public.deleted_accounts_audit
    FOR SELECT TO authenticated
    USING (public.is_admin());
END $$;

REVOKE ALL ON public.deleted_accounts_audit FROM anon;
REVOKE ALL ON public.deleted_accounts_audit FROM authenticated;
GRANT SELECT ON public.deleted_accounts_audit TO authenticated;
GRANT SELECT, INSERT ON public.deleted_accounts_audit TO service_role;

COMMIT;
