-- ============================================================================
-- CISF CGHS Medical Bill Audit System - Complete Supabase SQL Setup & Migration
-- Safe to run multiple times (idempotent, no DROP statements)
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. PROFILES
CREATE TABLE IF NOT EXISTS public.profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  username TEXT UNIQUE NOT NULL,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL,
  mobile TEXT,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user', 'writer')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('active', 'inactive', 'pending', 'rejected')),
  approval_status TEXT NOT NULL DEFAULT 'approved' CHECK (approval_status IN ('pending', 'approved', 'rejected')),
  registered_via TEXT NOT NULL DEFAULT 'self' CHECK (registered_via IN ('self', 'admin')),
  cisf_no TEXT,
  rank TEXT,
  coy TEXT,
  contact_consent BOOLEAN NOT NULL DEFAULT FALSE,
  rejection_remarks TEXT,
  approval_history JSONB NOT NULL DEFAULT '[]'::jsonb,
  must_change_password BOOLEAN NOT NULL DEFAULT FALSE,
  reviewed_at TIMESTAMPTZ,
  reviewed_by TEXT,
  last_login TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS mobile TEXT;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS approval_status TEXT NOT NULL DEFAULT 'approved';
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS reviewed_by TEXT;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS cisf_no TEXT;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS rank TEXT;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS coy TEXT;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS contact_consent BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS rejection_remarks TEXT;
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS approval_history JSONB NOT NULL DEFAULT '[]'::jsonb;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.profiles'::regclass
      AND conname = 'profiles_role_check'
  ) THEN
    ALTER TABLE public.profiles DROP CONSTRAINT profiles_role_check;
  END IF;
  ALTER TABLE public.profiles
    ADD CONSTRAINT profiles_role_check
    CHECK (role IN ('admin', 'user', 'writer'));

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.profiles'::regclass
      AND conname = 'profiles_coy_check'
  ) THEN
    ALTER TABLE public.profiles DROP CONSTRAINT profiles_coy_check;
  END IF;
  ALTER TABLE public.profiles
    ADD CONSTRAINT profiles_coy_check
    CHECK (coy IS NULL OR coy IN ('HQrs-Coy', 'OPS-Coy', 'A-Coy', 'B-Coy', 'C-Coy', 'Tower-Coy'));

  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.profiles'::regclass
      AND conname = 'profiles_status_check'
  ) THEN
    ALTER TABLE public.profiles DROP CONSTRAINT profiles_status_check;
  END IF;
  ALTER TABLE public.profiles
    ADD CONSTRAINT profiles_status_check
    CHECK (status IN ('active', 'inactive', 'pending', 'rejected'));

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.profiles'::regclass
      AND conname = 'profiles_approval_status_check'
  ) THEN
    ALTER TABLE public.profiles
      ADD CONSTRAINT profiles_approval_status_check
      CHECK (approval_status IN ('pending', 'approved', 'rejected'));
  END IF;
END $$;

UPDATE public.profiles
SET approval_status = 'approved'
WHERE status = 'active' AND (approval_status IS NULL OR approval_status <> 'approved');

UPDATE public.profiles
SET status = 'pending',
    approval_status = 'pending'
WHERE status = 'inactive' AND registered_via = 'self' AND last_login IS NULL;

-- 2. ADMIN ROLES (Server-managed table — only trusted backend can grant/revoke)
CREATE TABLE IF NOT EXISTS public.admin_roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID UNIQUE NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Backfill admin_roles for any existing admin profiles
INSERT INTO public.admin_roles (user_id, role)
SELECT id, 'admin'
FROM public.profiles
WHERE role = 'admin' AND status = 'active'
ON CONFLICT (user_id) DO NOTHING;

-- 3. USER WORK (General & Audit Draft Persistence per User)
CREATE TABLE IF NOT EXISTS public.user_work (
  id TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT 'Untitled Audit Work',
  content JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. CGHS RATE MASTER
CREATE TABLE IF NOT EXISTS public.cghs_rates (
  id TEXT PRIMARY KEY,
  sno TEXT NOT NULL DEFAULT '',
  procedure_name TEXT NOT NULL DEFAULT '',
  speciality_classification TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL DEFAULT '',
  facility TEXT NOT NULL DEFAULT '',
  ward TEXT NOT NULL DEFAULT '',
  cghs_code TEXT NOT NULL DEFAULT '',
  rate TEXT,
  source_file TEXT,
  import_date TIMESTAMPTZ
);

-- 5. AUDITED BILLS
CREATE TABLE IF NOT EXISTS public.bills (
  id TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  bill_ref TEXT NOT NULL,
  emp_name TEXT NOT NULL DEFAULT 'Unknown',
  cisf_no TEXT NOT NULL DEFAULT '',
  hospital TEXT NOT NULL DEFAULT 'Unknown',
  city TEXT NOT NULL DEFAULT '',
  city_class TEXT NOT NULL DEFAULT 'Y-City',
  tier TEXT NOT NULL DEFAULT 'TIER II',
  facility TEXT NOT NULL DEFAULT 'NABH',
  ward TEXT NOT NULL DEFAULT 'GENERAL WARD',
  basic_pay NUMERIC NOT NULL DEFAULT 0,
  entries JSONB NOT NULL DEFAULT '[]'::jsonb,
  total_billed NUMERIC NOT NULL DEFAULT 0,
  total_payable NUMERIC NOT NULL DEFAULT 0,
  total_deduction NUMERIC NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'Finalized' CHECK (status IN ('Draft', 'Finalized')),
  audit_date TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  audited_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.bills ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE public.bills ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
UPDATE public.bills SET created_at = COALESCE(created_at, audit_date, NOW()) WHERE created_at IS NULL;

-- 5B. BILL DOCUMENTS (Supabase Storage Bucket File Metadata Linked to Bills / Drafts)
CREATE TABLE IF NOT EXISTS public.bill_documents (
  id TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  bill_id TEXT REFERENCES public.bills(id) ON DELETE CASCADE,
  draft_scope TEXT NOT NULL DEFAULT 'draft' CHECK (draft_scope IN ('draft', 'bill')),
  bucket_id TEXT NOT NULL DEFAULT 'bill-documents',
  storage_path TEXT NOT NULL UNIQUE,
  original_filename TEXT NOT NULL,
  file_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  file_size BIGINT NOT NULL DEFAULT 0,
  page_order INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL DEFAULT 'desktop',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 6. USER IN-PROGRESS WORK DRAFTS & UPLOADED DOCUMENTS
CREATE TABLE IF NOT EXISTS public.user_drafts (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  draft_data JSONB NOT NULL DEFAULT '{}'::jsonb,
  files_data JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. EXCEL MASTER IMPORT HISTORY
CREATE TABLE IF NOT EXISTS public.import_history (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  file_name TEXT NOT NULL,
  records INTEGER NOT NULL DEFAULT 0,
  imported_by TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Success',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. SYSTEM CONFIGURATION
CREATE TABLE IF NOT EXISTS public.system_config (
  id INTEGER PRIMARY KEY DEFAULT 1,
  slab1 INTEGER NOT NULL DEFAULT 47600,
  slab2 INTEGER NOT NULL DEFAULT 63100,
  session_timeout INTEGER NOT NULL DEFAULT 30,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  lockout_duration INTEGER NOT NULL DEFAULT 15,
  require_registration_approval BOOLEAN NOT NULL DEFAULT TRUE,
  claim_lockout_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  claim_max_attempts INTEGER NOT NULL DEFAULT 3,
  claim_lockout_duration INTEGER NOT NULL DEFAULT 30,
  claim_lockout_unit TEXT NOT NULL DEFAULT 'minutes',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.system_config ADD COLUMN IF NOT EXISTS claim_lockout_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE public.system_config ADD COLUMN IF NOT EXISTS claim_max_attempts INTEGER NOT NULL DEFAULT 3;
ALTER TABLE public.system_config ADD COLUMN IF NOT EXISTS claim_lockout_duration INTEGER NOT NULL DEFAULT 30;
ALTER TABLE public.system_config ADD COLUMN IF NOT EXISTS claim_lockout_unit TEXT NOT NULL DEFAULT 'minutes';

INSERT INTO public.system_config (id)
VALUES (1)
ON CONFLICT (id) DO NOTHING;

-- 9. AUDIT LOGS
CREATE TABLE IF NOT EXISTS public.audit_logs (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  username TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  details TEXT NOT NULL DEFAULT '',
  device TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 10. LOGIN HISTORY
CREATE TABLE IF NOT EXISTS public.login_history (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  username TEXT NOT NULL DEFAULT '',
  success BOOLEAN NOT NULL DEFAULT FALSE,
  reason TEXT NOT NULL DEFAULT '',
  device TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================================
-- INDEXES
-- ============================================================================
CREATE INDEX IF NOT EXISTS idx_profiles_username_lower ON public.profiles (LOWER(username));
CREATE INDEX IF NOT EXISTS idx_profiles_email_lower ON public.profiles (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_admin_roles_user_id ON public.admin_roles (user_id);
CREATE INDEX IF NOT EXISTS idx_user_work_user_id ON public.user_work (user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_bills_user_id ON public.bills (user_id, audit_date DESC);
CREATE INDEX IF NOT EXISTS idx_bill_documents_user_id ON public.bill_documents (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_bill_documents_bill_id ON public.bill_documents (bill_id, page_order ASC);
CREATE INDEX IF NOT EXISTS idx_bill_documents_draft_scope ON public.bill_documents (user_id, draft_scope);
CREATE INDEX IF NOT EXISTS idx_cghs_rates_code ON public.cghs_rates (cghs_code);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON public.audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_login_history_created ON public.login_history (created_at DESC);

-- ============================================================================
-- HELPER FUNCTIONS & TRIGGERS
-- ============================================================================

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
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_profiles_updated_at') THEN
    CREATE TRIGGER trg_profiles_updated_at
      BEFORE UPDATE ON public.profiles
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_user_work_updated_at') THEN
    CREATE TRIGGER trg_user_work_updated_at
      BEFORE UPDATE ON public.user_work
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_bills_updated_at') THEN
    CREATE TRIGGER trg_bills_updated_at
      BEFORE UPDATE ON public.bills
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_bill_documents_updated_at') THEN
    CREATE TRIGGER trg_bill_documents_updated_at
      BEFORE UPDATE ON public.bill_documents
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.is_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.profiles p
    LEFT JOIN public.admin_roles ar ON ar.user_id = p.id
    WHERE p.id = auth.uid()
      AND p.status = 'active'
      AND (ar.role = 'admin' OR p.role = 'admin')
  );
$$;

CREATE OR REPLACE FUNCTION public.prevent_self_privilege_escalation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.uid() IS NOT NULL AND NOT public.is_admin() THEN
    NEW.role := OLD.role;
    NEW.status := OLD.status;
    NEW.approval_status := OLD.approval_status;
    NEW.reviewed_at := OLD.reviewed_at;
    NEW.reviewed_by := OLD.reviewed_by;
    NEW.registered_via := OLD.registered_via;
    NEW.coy := OLD.coy;
    NEW.cisf_no := OLD.cisf_no;
    NEW.rank := OLD.rank;
    NEW.contact_consent := OLD.contact_consent;
    NEW.rejection_remarks := OLD.rejection_remarks;
    NEW.approval_history := OLD.approval_history;
  END IF;
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_profiles_guard_escalation') THEN
    CREATE TRIGGER trg_profiles_guard_escalation
      BEFORE UPDATE ON public.profiles
      FOR EACH ROW EXECUTE FUNCTION public.prevent_self_privilege_escalation();
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.resolve_login_email(p_identifier TEXT)
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT email
  FROM public.profiles
  WHERE LOWER(username) = LOWER(TRIM(p_identifier))
     OR LOWER(email) = LOWER(TRIM(p_identifier))
  LIMIT 1;
$$;

GRANT EXECUTE ON FUNCTION public.resolve_login_email(TEXT) TO anon, authenticated;

-- Normal self-signups always create role = 'user' with Pending Approval status
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_username TEXT;
  v_full_name TEXT;
  v_mobile TEXT;
BEGIN
  v_username := COALESCE(
    NULLIF(TRIM(NEW.raw_user_meta_data->>'username'), ''),
    SPLIT_PART(COALESCE(NEW.email, ''), '@', 1),
    'user_' || LEFT(NEW.id::TEXT, 8)
  );
  v_full_name := COALESCE(
    NULLIF(TRIM(NEW.raw_user_meta_data->>'full_name'), ''),
    v_username
  );
  v_mobile := NULLIF(TRIM(COALESCE(NEW.raw_user_meta_data->>'mobile', '')), '');

  INSERT INTO public.profiles (
    id, username, full_name, email, mobile, role, status, approval_status, registered_via
  )
  VALUES (
    NEW.id,
    v_username,
    v_full_name,
    LOWER(COALESCE(NEW.email, '')),
    v_mobile,
    'user',
    'pending',
    'pending',
    'self'
  )
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger WHERE tgname = 'on_auth_user_created'
  ) THEN
    CREATE TRIGGER on_auth_user_created
      AFTER INSERT ON auth.users
      FOR EACH ROW
      EXECUTE FUNCTION public.handle_new_user();
  END IF;
END $$;

-- ============================================================================
-- ROW LEVEL SECURITY (RLS) POLICIES
-- ============================================================================

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_work ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.cghs_rates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bills ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.bill_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.system_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.login_history ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  -- PROFILES
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='profiles' AND policyname='profiles_select_own_or_admin') THEN
    CREATE POLICY profiles_select_own_or_admin ON public.profiles FOR SELECT TO authenticated USING (auth.uid() = id OR public.is_admin());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='profiles' AND policyname='profiles_update_own_or_admin') THEN
    CREATE POLICY profiles_update_own_or_admin ON public.profiles FOR UPDATE TO authenticated USING (auth.uid() = id OR public.is_admin()) WITH CHECK (auth.uid() = id OR public.is_admin());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='profiles' AND policyname='profiles_admin_insert') THEN
    CREATE POLICY profiles_admin_insert ON public.profiles FOR INSERT TO authenticated WITH CHECK (public.is_admin());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='profiles' AND policyname='profiles_admin_delete') THEN
    CREATE POLICY profiles_admin_delete ON public.profiles FOR DELETE TO authenticated USING (public.is_admin());
  END IF;

  -- ADMIN ROLES (Read-only for authenticated own/admin; mutations strictly server service_role)
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='admin_roles' AND policyname='admin_roles_select_own_or_admin') THEN
    CREATE POLICY admin_roles_select_own_or_admin ON public.admin_roles FOR SELECT TO authenticated USING (auth.uid() = user_id OR public.is_admin());
  END IF;

  -- USER WORK (Users manage own work; block client-side spoofing of internal server-managed keys)
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='user_work' AND policyname='user_work_own_all') THEN
    CREATE POLICY user_work_own_all ON public.user_work
      FOR ALL TO authenticated
      USING (
        auth.uid() = user_id
        AND id NOT LIKE '__claim_portal__::%'
        AND id NOT LIKE '__writer_meta__::%'
        AND id NOT LIKE '__writer_claim__::%'
        AND id NOT LIKE '__writer_claim_items__::%'
        AND id NOT LIKE '__nominal_roll__::%'
        AND id NOT LIKE '__writer_export_batch__::%'
        AND id NOT LIKE '__writer_export_claim__::%'
      )
      WITH CHECK (
        auth.uid() = user_id
        AND id NOT LIKE '__claim_portal__::%'
        AND id NOT LIKE '__writer_meta__::%'
        AND id NOT LIKE '__writer_claim__::%'
        AND id NOT LIKE '__writer_claim_items__::%'
        AND id NOT LIKE '__nominal_roll__::%'
        AND id NOT LIKE '__writer_export_batch__::%'
        AND id NOT LIKE '__writer_export_claim__::%'
      );
  ELSE
    ALTER POLICY user_work_own_all ON public.user_work
      USING (
        auth.uid() = user_id
        AND id NOT LIKE '__claim_portal__::%'
        AND id NOT LIKE '__writer_meta__::%'
        AND id NOT LIKE '__writer_claim__::%'
        AND id NOT LIKE '__writer_claim_items__::%'
        AND id NOT LIKE '__nominal_roll__::%'
        AND id NOT LIKE '__writer_export_batch__::%'
        AND id NOT LIKE '__writer_export_claim__::%'
      )
      WITH CHECK (
        auth.uid() = user_id
        AND id NOT LIKE '__claim_portal__::%'
        AND id NOT LIKE '__writer_meta__::%'
        AND id NOT LIKE '__writer_claim__::%'
        AND id NOT LIKE '__writer_claim_items__::%'
        AND id NOT LIKE '__nominal_roll__::%'
        AND id NOT LIKE '__writer_export_batch__::%'
        AND id NOT LIKE '__writer_export_claim__::%'
      );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='user_work' AND policyname='user_work_admin_select') THEN
    CREATE POLICY user_work_admin_select ON public.user_work FOR SELECT TO authenticated USING (public.is_admin());
  END IF;

  -- CGHS RATES
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='cghs_rates' AND policyname='cghs_rates_read_auth') THEN
    CREATE POLICY cghs_rates_read_auth ON public.cghs_rates FOR SELECT TO authenticated USING (TRUE);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='cghs_rates' AND policyname='cghs_rates_admin_all') THEN
    CREATE POLICY cghs_rates_admin_all ON public.cghs_rates FOR ALL TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());
  END IF;

  -- BILLS
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='bills' AND policyname='bills_own_or_admin_all') THEN
    CREATE POLICY bills_own_or_admin_all ON public.bills FOR ALL TO authenticated USING (auth.uid() = user_id OR public.is_admin()) WITH CHECK (auth.uid() = user_id OR public.is_admin());
  END IF;

  -- BILL DOCUMENTS (Strictly isolated to owner or verified admin)
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='bill_documents' AND policyname='bill_documents_select_own_or_admin') THEN
    CREATE POLICY bill_documents_select_own_or_admin ON public.bill_documents FOR SELECT TO authenticated USING (auth.uid() = user_id OR public.is_admin());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='bill_documents' AND policyname='bill_documents_insert_own') THEN
    CREATE POLICY bill_documents_insert_own ON public.bill_documents FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id OR public.is_admin());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='bill_documents' AND policyname='bill_documents_update_own_or_admin') THEN
    CREATE POLICY bill_documents_update_own_or_admin ON public.bill_documents FOR UPDATE TO authenticated USING (auth.uid() = user_id OR public.is_admin()) WITH CHECK (auth.uid() = user_id OR public.is_admin());
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='bill_documents' AND policyname='bill_documents_delete_own_or_admin') THEN
    CREATE POLICY bill_documents_delete_own_or_admin ON public.bill_documents FOR DELETE TO authenticated USING (auth.uid() = user_id OR public.is_admin());
  END IF;

  -- USER DRAFTS
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='user_drafts' AND policyname='user_drafts_own_all') THEN
    CREATE POLICY user_drafts_own_all ON public.user_drafts FOR ALL TO authenticated USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
  END IF;

  -- IMPORT HISTORY
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='import_history' AND policyname='import_history_read_auth') THEN
    CREATE POLICY import_history_read_auth ON public.import_history FOR SELECT TO authenticated USING (TRUE);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='import_history' AND policyname='import_history_admin_insert') THEN
    CREATE POLICY import_history_admin_insert ON public.import_history FOR INSERT TO authenticated WITH CHECK (public.is_admin());
  END IF;

  -- SYSTEM CONFIG
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='system_config' AND policyname='system_config_read_auth') THEN
    CREATE POLICY system_config_read_auth ON public.system_config FOR SELECT TO authenticated USING (TRUE);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='system_config' AND policyname='system_config_admin_write') THEN
    CREATE POLICY system_config_admin_write ON public.system_config FOR ALL TO authenticated USING (public.is_admin()) WITH CHECK (public.is_admin());
  END IF;

  -- AUDIT LOGS
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='audit_logs' AND policyname='audit_logs_insert_own') THEN
    CREATE POLICY audit_logs_insert_own ON public.audit_logs FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='audit_logs' AND policyname='audit_logs_select_admin') THEN
    CREATE POLICY audit_logs_select_admin ON public.audit_logs FOR SELECT TO authenticated USING (public.is_admin());
  END IF;

  -- LOGIN HISTORY
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='login_history' AND policyname='login_history_insert_own') THEN
    CREATE POLICY login_history_insert_own ON public.login_history FOR INSERT TO authenticated WITH CHECK (auth.uid() = user_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='public' AND tablename='login_history' AND policyname='login_history_select_admin') THEN
    CREATE POLICY login_history_select_admin ON public.login_history FOR SELECT TO authenticated USING (public.is_admin());
  END IF;
END $$;

-- ============================================================================
-- EXPLICIT SCHEMA / TABLE GRANTS (Paired with strict RLS above)
-- ============================================================================
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL TABLES IN SCHEMA public TO service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO service_role;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.profiles TO authenticated;
GRANT SELECT ON public.admin_roles TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_work TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.cghs_rates TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.bills TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.bill_documents TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_drafts TO authenticated;
GRANT SELECT, INSERT ON public.import_history TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.system_config TO authenticated;
GRANT SELECT, INSERT ON public.audit_logs TO authenticated;
GRANT SELECT, INSERT ON public.login_history TO authenticated;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;

-- ============================================================================
-- SUPABASE STORAGE BUCKET & OBJECT RLS POLICIES (Private Bucket: bill-documents)
-- Files are stored strictly under: <user_id>/<record_id>/<filename>
-- ============================================================================
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'bill-documents',
  'bill-documents',
  FALSE,
  20971520,
  ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
)
ON CONFLICT (id) DO UPDATE SET
  public = FALSE,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname='bill_docs_bucket_select') THEN
    CREATE POLICY bill_docs_bucket_select ON storage.objects
      FOR SELECT TO authenticated
      USING (
        bucket_id = 'bill-documents'
        AND ((storage.foldername(name))[1] = auth.uid()::text OR public.is_admin())
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname='bill_docs_bucket_insert') THEN
    CREATE POLICY bill_docs_bucket_insert ON storage.objects
      FOR INSERT TO authenticated
      WITH CHECK (
        bucket_id = 'bill-documents'
        AND (storage.foldername(name))[1] = auth.uid()::text
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname='bill_docs_bucket_update') THEN
    CREATE POLICY bill_docs_bucket_update ON storage.objects
      FOR UPDATE TO authenticated
      USING (
        bucket_id = 'bill-documents'
        AND ((storage.foldername(name))[1] = auth.uid()::text OR public.is_admin())
      )
      WITH CHECK (
        bucket_id = 'bill-documents'
        AND ((storage.foldername(name))[1] = auth.uid()::text OR public.is_admin())
      );
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname='bill_docs_bucket_delete') THEN
    CREATE POLICY bill_docs_bucket_delete ON storage.objects
      FOR DELETE TO authenticated
      USING (
        bucket_id = 'bill-documents'
        AND ((storage.foldername(name))[1] = auth.uid()::text OR public.is_admin())
      );
  END IF;
END $$;

-- ============================================================================
-- 11. CISF MEDICAL CLAIM STATUS PORTAL (Claims + Import History + Transactional RPC)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.medical_claims (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  claim_key TEXT UNIQUE NOT NULL,
  sub_bill_no TEXT NOT NULL DEFAULT '',
  cisf_no TEXT NOT NULL,
  cisf_no_norm TEXT NOT NULL,
  rank TEXT NOT NULL DEFAULT '-',
  personnel_name TEXT NOT NULL,
  patient_relation TEXT NOT NULL DEFAULT '',
  amount_claimed NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (amount_claimed >= 0),
  amount_passed NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (amount_passed >= 0),
  account_hash TEXT NOT NULL,
  claim_ref TEXT NOT NULL DEFAULT '',
  claim_status_override TEXT NOT NULL DEFAULT '' CHECK (
    claim_status_override IN ('', 'Pending', 'Partially Passed', 'Passed', 'Rejected', 'Under Process')
  ),
  remarks TEXT NOT NULL DEFAULT '',
  hospital_name TEXT NOT NULL DEFAULT '',
  source_row INTEGER NOT NULL DEFAULT 0,
  batch_id TEXT NOT NULL DEFAULT '',
  uploaded_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  owner_scope TEXT NOT NULL DEFAULT 'admin',
  amount_mismatch_approved BOOLEAN NOT NULL DEFAULT FALSE,
  exception_approved_by TEXT NOT NULL DEFAULT '',
  exception_approved_at TIMESTAMPTZ,
  exception_reason TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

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

-- Safe migration: enforce Amount Passed <= Amount Claimed globally unless explicitly approved as an exception
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.medical_claims'::regclass
      AND conname = 'medical_claims_amount_passed_integrity_check'
  ) THEN
    ALTER TABLE public.medical_claims DROP CONSTRAINT medical_claims_amount_passed_integrity_check;
  END IF;

  ALTER TABLE public.medical_claims
    ADD CONSTRAINT medical_claims_amount_passed_integrity_check
    CHECK (amount_passed <= amount_claimed OR amount_mismatch_approved = TRUE) NOT VALID;

  BEGIN
    ALTER TABLE public.medical_claims VALIDATE CONSTRAINT medical_claims_amount_passed_integrity_check;
  EXCEPTION WHEN check_violation THEN
    NULL;
  END;
END $$;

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

CREATE INDEX IF NOT EXISTS idx_claim_exception_approvals_batch ON public.claim_exception_approvals (batch_id);
CREATE INDEX IF NOT EXISTS idx_claim_exception_approvals_approved_at ON public.claim_exception_approvals (approved_at DESC);

CREATE TABLE IF NOT EXISTS public.claim_import_history (
  id TEXT PRIMARY KEY,
  file_name TEXT NOT NULL,
  import_mode TEXT NOT NULL CHECK (import_mode IN ('replace', 'update')),
  storage_path TEXT,
  total_rows INTEGER NOT NULL DEFAULT 0,
  imported_count INTEGER NOT NULL DEFAULT 0,
  updated_count INTEGER NOT NULL DEFAULT 0,
  unchanged_count INTEGER NOT NULL DEFAULT 0,
  needs_review_count INTEGER NOT NULL DEFAULT 0,
  rejected_count INTEGER NOT NULL DEFAULT 0,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  imported_by TEXT NOT NULL DEFAULT '',
  uploaded_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  owner_scope TEXT NOT NULL DEFAULT 'admin',
  status TEXT NOT NULL DEFAULT 'Success',
  error_summary JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.claim_import_history ADD COLUMN IF NOT EXISTS uploaded_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL;
ALTER TABLE public.claim_import_history ADD COLUMN IF NOT EXISTS owner_scope TEXT NOT NULL DEFAULT 'admin';
ALTER TABLE public.claim_import_history ADD COLUMN IF NOT EXISTS unchanged_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public.claim_import_history ADD COLUMN IF NOT EXISTS needs_review_count INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_medical_claims_cisf_norm ON public.medical_claims (cisf_no_norm, source_row ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_medical_claims_account_lookup ON public.medical_claims (cisf_no_norm, account_hash);
CREATE INDEX IF NOT EXISTS idx_medical_claims_last4_lookup ON public.medical_claims (cisf_no_norm, account_last4_hash) WHERE account_last4_hash <> '';
CREATE INDEX IF NOT EXISTS idx_medical_claims_batch_id ON public.medical_claims (batch_id);
CREATE INDEX IF NOT EXISTS idx_medical_claims_owner_uid ON public.medical_claims (uploaded_by_user_id, owner_scope);
CREATE INDEX IF NOT EXISTS idx_claim_import_history_created ON public.claim_import_history (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_claim_import_history_owner_uid ON public.claim_import_history (uploaded_by_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.claim_batch_snapshots (
  batch_id TEXT NOT NULL,
  claim_key TEXT NOT NULL,
  prev_batch_id TEXT NOT NULL DEFAULT '',
  prev_row JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (batch_id, claim_key)
);
CREATE INDEX IF NOT EXISTS idx_claim_batch_snapshots_prev_batch ON public.claim_batch_snapshots (prev_batch_id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_medical_claims_updated_at') THEN
    CREATE TRIGGER trg_medical_claims_updated_at
      BEFORE UPDATE ON public.medical_claims
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
END $$;

-- Atomic transactional staging & import function for medical claims (shared register with lock & duplicate diffing)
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

  -- Serialize concurrent imports across all users/admins at the database transaction level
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

  -- Keep Already Exists / Unchanged rows strictly separated from Rejected records
  v_final_rejected_count := COALESCE(p_rejected_count, 0);
  v_final_duplicate_count := COALESCE(p_duplicate_count, 0);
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

-- Safe idempotent deduplication of ONLY legacy ROW:/U: duplicate rows in public.medical_claims
-- Preserves all existing 589+ canonical REF: / CLM: rows untouched and keeps multiple genuine claims with repeated claim_ref
DO $$
DECLARE
  v_has_legacy BOOLEAN;
BEGIN
  SELECT EXISTS (
    SELECT 1 FROM public.medical_claims
    WHERE claim_key LIKE 'U:%' OR claim_key LIKE 'ROW:%'
  ) INTO v_has_legacy;

  IF v_has_legacy THEN
    PERFORM pg_advisory_xact_lock(hashtext('cisf_medical_claims_import_lock'));

    CREATE TEMP TABLE tmp_dedupe_map ON COMMIT DROP AS
    WITH computed AS (
      SELECT
        id,
        claim_key,
        UPPER(REGEXP_REPLACE(TRIM(COALESCE(cisf_no_norm, cisf_no, '')), '\s+', '', 'g')) AS cisf_norm,
        LOWER(TRIM(COALESCE(account_hash, ''))) AS acct_hash,
        UPPER(REGEXP_REPLACE(TRIM(COALESCE(claim_ref, '')), '\s+', '', 'g')) AS ref_norm,
        UPPER(REGEXP_REPLACE(TRIM(COALESCE(sub_bill_no, '')), '\s+', '', 'g')) AS sub_bill_norm,
        UPPER(REGEXP_REPLACE(TRIM(COALESCE(NULLIF(rank, ''), '-')), '\s+', ' ', 'g')) AS rank_norm,
        UPPER(REGEXP_REPLACE(TRIM(COALESCE(personnel_name, '')), '\s+', ' ', 'g')) AS name_norm,
        UPPER(REGEXP_REPLACE(TRIM(COALESCE(patient_relation, '')), '\s+', ' ', 'g')) AS rel_norm,
        ROUND(COALESCE(amount_claimed, 0) * 100)::BIGINT::TEXT AS claimed_paise,
        COALESCE(NULLIF(TRIM(batch_id), ''), COALESCE(owner_scope, 'admin') || ':' || COALESCE(uploaded_by_user_id::TEXT, '') || ':' || TO_CHAR(created_at, 'YYYY-MM-DD HH24:MI')) AS batch_group,
        amount_passed,
        claim_status_override,
        remarks,
        hospital_name,
        source_row,
        created_at,
        updated_at
      FROM public.medical_claims
      WHERE claim_key LIKE 'U:%' OR claim_key LIKE 'ROW:%'
    ),
    base_sig AS (
      SELECT
        *,
        'CLM:' || SUBSTR(
          ENCODE(
            SHA256(
              CONVERT_TO(
                cisf_norm || '|' || acct_hash || '|' || sub_bill_norm || '|' || rank_norm || '|' || name_norm || '|' || rel_norm || '|' || claimed_paise || '|' || ref_norm,
                'UTF8'
              )
            ),
            'hex'
          ),
          1,
          24
        ) AS base_key
      FROM computed
    ),
    numbered AS (
      SELECT
        *,
        ROW_NUMBER() OVER (
          PARTITION BY batch_group, base_key
          ORDER BY source_row ASC, created_at ASC, id ASC
        ) AS batch_occ,
        base_key || CASE
          WHEN ref_norm <> '' THEN CASE
            WHEN ROW_NUMBER() OVER (
              PARTITION BY batch_group, base_key
              ORDER BY source_row ASC, created_at ASC, id ASC
            ) = 1 THEN ':REF'
            ELSE ':REF:' || ROW_NUMBER() OVER (
              PARTITION BY batch_group, base_key
              ORDER BY source_row ASC, created_at ASC, id ASC
            )::TEXT
          END
          ELSE ':' || ROW_NUMBER() OVER (
            PARTITION BY batch_group, base_key
            ORDER BY source_row ASC, created_at ASC, id ASC
          )::TEXT
        END AS canonical_key
      FROM base_sig
    ),
    ranked AS (
      SELECT
        id,
        claim_key,
        canonical_key,
        cisf_norm,
        ROW_NUMBER() OVER (
          PARTITION BY canonical_key
          ORDER BY
            COALESCE(amount_passed, 0) DESC,
            ((CASE WHEN TRIM(COALESCE(claim_status_override, '')) <> '' THEN 1 ELSE 0 END)
             + (CASE WHEN TRIM(COALESCE(remarks, '')) <> '' THEN 1 ELSE 0 END)
             + (CASE WHEN TRIM(COALESCE(hospital_name, '')) <> '' THEN 1 ELSE 0 END)) DESC,
            (CASE WHEN claim_key = canonical_key THEN 1 ELSE 0 END) DESC,
            COALESCE(updated_at, created_at) DESC,
            id DESC
        ) AS keep_rank
      FROM numbered
    )
    SELECT id, claim_key, canonical_key, cisf_norm, keep_rank
    FROM ranked;

    DELETE FROM public.medical_claims m
    USING tmp_dedupe_map d
    WHERE m.id = d.id AND d.keep_rank > 1;

    UPDATE public.medical_claims m
    SET
      claim_key = d.canonical_key,
      cisf_no_norm = d.cisf_norm,
      owner_scope = 'admin'
    FROM tmp_dedupe_map d
    WHERE m.id = d.id
      AND d.keep_rank = 1
      AND (m.claim_key IS DISTINCT FROM d.canonical_key OR m.owner_scope IS DISTINCT FROM 'admin');
  END IF;
END $$;

REVOKE ALL ON FUNCTION public.import_medical_claims_batch(
  TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, INTEGER, JSONB, JSONB, UUID, TEXT
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.import_medical_claims_batch(
  TEXT, TEXT, TEXT, TEXT, TEXT, INTEGER, INTEGER, INTEGER, JSONB, JSONB, UUID, TEXT
) TO service_role;

-- Atomic transactional upload batch deletion, snapshot restoration, and orphan cleanup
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

  -- Remove prior snapshots whose source batch was this deleted batch
  DELETE FROM public.claim_batch_snapshots
  WHERE prev_batch_id = p_batch_id;

  IF v_remaining_history_count = 0 THEN
    -- Last uploaded Excel file deleted (no active upload history remains): clear all residual claim records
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

  -- Preserve / restore rows modified by this Update & Merge batch back to their previous valid batch state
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

  -- Delete all claims still owned by the deleted batch
  DELETE FROM public.medical_claims
  WHERE batch_id = p_batch_id;
  GET DIAGNOSTICS v_deleted_claims_count = ROW_COUNT;

  -- Remove any orphaned claims with empty batch_id or referencing deleted/non-existent upload batches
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

-- One-time idempotent cleanup of any pre-existing orphaned Excel-imported claim records
-- whose batch_id is missing or no longer exists in public.claim_import_history
DO $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('cisf_medical_claims_import_lock'));
  DELETE FROM public.medical_claims m
  WHERE COALESCE(TRIM(m.batch_id), '') = ''
     OR NOT EXISTS (
       SELECT 1 FROM public.claim_import_history h WHERE h.id = m.batch_id
     );
  DELETE FROM public.claim_batch_snapshots s
  WHERE NOT EXISTS (
    SELECT 1 FROM public.claim_import_history h WHERE h.id = s.batch_id
  );
END $$;

-- Strict RLS: Personnel NEVER read or mutate medical_claims directly via anon/client SDK.
-- All claim imports, deduplication, and status verification run through authorized backend routes using service_role.
ALTER TABLE public.medical_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.claim_import_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.claim_batch_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.claim_exception_approvals ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  DROP POLICY IF EXISTS medical_claims_admin_only ON public.medical_claims;
  CREATE POLICY medical_claims_admin_only ON public.medical_claims
    FOR SELECT TO authenticated
    USING (public.is_admin());

  DROP POLICY IF EXISTS claim_import_history_admin_only ON public.claim_import_history;
  CREATE POLICY claim_import_history_admin_only ON public.claim_import_history
    FOR SELECT TO authenticated
    USING (TRUE);

  DROP POLICY IF EXISTS claim_exception_approvals_admin_only ON public.claim_exception_approvals;
  CREATE POLICY claim_exception_approvals_admin_only ON public.claim_exception_approvals
    FOR SELECT TO authenticated
    USING (public.is_admin());
END $$;

REVOKE ALL ON public.medical_claims FROM anon;
REVOKE ALL ON public.claim_import_history FROM anon;
REVOKE ALL ON public.claim_batch_snapshots FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.claim_exception_approvals FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.medical_claims FROM authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.claim_import_history FROM authenticated;
REVOKE INSERT, UPDATE, DELETE ON public.claim_exception_approvals FROM authenticated;
GRANT SELECT ON public.medical_claims TO authenticated;
GRANT SELECT ON public.claim_import_history TO authenticated;
GRANT SELECT ON public.claim_exception_approvals TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.medical_claims TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.claim_import_history TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.claim_batch_snapshots TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.claim_exception_approvals TO service_role;

-- Atomic server-side verification lockout check and attempt tracking on existing user_work table
CREATE OR REPLACE FUNCTION public.claim_verify_check_lockout(
  p_cisf_key TEXT,
  p_ip_key TEXT,
  p_max_attempts INTEGER,
  p_lockout_seconds INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_key TEXT;
  v_row RECORD;
  v_fail_count INTEGER;
  v_locked_until TIMESTAMPTZ;
  v_last_failed TIMESTAMPTZ;
  v_effective_until TIMESTAMPTZ;
  v_retry_sec INTEGER := 0;
  v_max_retry_sec INTEGER := 0;
  v_keys TEXT[];
BEGIN
  v_keys := ARRAY(
    SELECT k FROM unnest(ARRAY[NULLIF(TRIM(COALESCE(p_cisf_key, '')), ''), NULLIF(TRIM(COALESCE(p_ip_key, '')), '')]) AS k
    WHERE k IS NOT NULL
    ORDER BY k
  );

  FOREACH v_key IN ARRAY v_keys
  LOOP
    PERFORM pg_advisory_xact_lock(hashtext('claim_verify_lockout:' || v_key));

    SELECT id, content
    INTO v_row
    FROM public.user_work
    WHERE id = v_key
    LIMIT 1;

    IF FOUND THEN
      v_fail_count := COALESCE((v_row.content->>'failCount')::INTEGER, 0);
      v_locked_until := NULLIF(TRIM(COALESCE(v_row.content->>'lockedUntil', '')), '')::TIMESTAMPTZ;
      v_last_failed := NULLIF(TRIM(COALESCE(v_row.content->>'lastFailedAt', '')), '')::TIMESTAMPTZ;

      IF v_locked_until IS NOT NULL THEN
        IF v_last_failed IS NOT NULL THEN
          v_effective_until := LEAST(v_locked_until, v_last_failed + make_interval(secs => GREATEST(1, p_lockout_seconds)));
        ELSE
          v_effective_until := v_locked_until;
        END IF;

        IF v_effective_until > v_now AND v_fail_count >= GREATEST(1, p_max_attempts) THEN
          v_retry_sec := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_effective_until - v_now)))::INTEGER);
          IF v_retry_sec > v_max_retry_sec THEN
            v_max_retry_sec := v_retry_sec;
          END IF;
        ELSE
          -- Lockout expired or admin raised max attempts: clear stale tracker
          DELETE FROM public.user_work WHERE id = v_key;
        END IF;
      ELSIF v_last_failed IS NOT NULL AND (v_last_failed + make_interval(secs => GREATEST(1, p_lockout_seconds))) <= v_now THEN
        DELETE FROM public.user_work WHERE id = v_key;
      END IF;
    END IF;
  END LOOP;

  RETURN jsonb_build_object(
    'allowed', v_max_retry_sec = 0,
    'retry_after_seconds', v_max_retry_sec
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.claim_verify_record_attempt(
  p_cisf_key TEXT,
  p_ip_key TEXT,
  p_owner_user_id UUID,
  p_success BOOLEAN,
  p_max_attempts INTEGER,
  p_lockout_seconds INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_key TEXT;
  v_keys TEXT[];
  v_row RECORD;
  v_prev_count INTEGER;
  v_prev_locked TIMESTAMPTZ;
  v_prev_failed TIMESTAMPTZ;
  v_effective_until TIMESTAMPTZ;
  v_next_count INTEGER;
  v_next_locked TIMESTAMPTZ;
  v_max_fail_count INTEGER := 0;
  v_max_retry_sec INTEGER := 0;
  v_already_locked BOOLEAN := FALSE;
  v_safe_max INTEGER := GREATEST(1, COALESCE(p_max_attempts, 3));
  v_safe_secs INTEGER := GREATEST(1, COALESCE(p_lockout_seconds, 1800));
BEGIN
  v_keys := ARRAY(
    SELECT k FROM unnest(ARRAY[NULLIF(TRIM(COALESCE(p_cisf_key, '')), ''), NULLIF(TRIM(COALESCE(p_ip_key, '')), '')]) AS k
    WHERE k IS NOT NULL
    ORDER BY k
  );

  FOREACH v_key IN ARRAY v_keys
  LOOP
    PERFORM pg_advisory_xact_lock(hashtext('claim_verify_lockout:' || v_key));
  END LOOP;

  IF p_success THEN
    DELETE FROM public.user_work WHERE id = ANY(v_keys);
    RETURN jsonb_build_object(
      'locked', FALSE,
      'already_locked', FALSE,
      'fail_count', 0,
      'max_attempts', v_safe_max,
      'retry_after_seconds', 0
    );
  END IF;

  -- Check first if either key became locked concurrently
  FOREACH v_key IN ARRAY v_keys
  LOOP
    SELECT content INTO v_row FROM public.user_work WHERE id = v_key LIMIT 1;
    IF FOUND THEN
      v_prev_count := COALESCE((v_row.content->>'failCount')::INTEGER, 0);
      v_prev_locked := NULLIF(TRIM(COALESCE(v_row.content->>'lockedUntil', '')), '')::TIMESTAMPTZ;
      v_prev_failed := NULLIF(TRIM(COALESCE(v_row.content->>'lastFailedAt', '')), '')::TIMESTAMPTZ;
      IF v_prev_locked IS NOT NULL THEN
        IF v_prev_failed IS NOT NULL THEN
          v_effective_until := LEAST(v_prev_locked, v_prev_failed + make_interval(secs => v_safe_secs));
        ELSE
          v_effective_until := v_prev_locked;
        END IF;
        IF v_effective_until > v_now AND v_prev_count >= v_safe_max THEN
          v_already_locked := TRUE;
          v_max_fail_count := GREATEST(v_max_fail_count, v_prev_count);
          v_max_retry_sec := GREATEST(v_max_retry_sec, GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_effective_until - v_now)))::INTEGER));
        END IF;
      END IF;
    END IF;
  END LOOP;

  IF v_already_locked THEN
    RETURN jsonb_build_object(
      'locked', TRUE,
      'already_locked', TRUE,
      'fail_count', v_max_fail_count,
      'max_attempts', v_safe_max,
      'retry_after_seconds', v_max_retry_sec
    );
  END IF;

  FOREACH v_key IN ARRAY v_keys
  LOOP
    SELECT content INTO v_row FROM public.user_work WHERE id = v_key LIMIT 1;
    v_prev_count := 0;
    IF FOUND THEN
      v_prev_locked := NULLIF(TRIM(COALESCE(v_row.content->>'lockedUntil', '')), '')::TIMESTAMPTZ;
      v_prev_failed := NULLIF(TRIM(COALESCE(v_row.content->>'lastFailedAt', '')), '')::TIMESTAMPTZ;
      IF (v_prev_locked IS NULL OR v_prev_locked > v_now)
         AND (v_prev_failed IS NULL OR (v_prev_failed + make_interval(secs => v_safe_secs)) > v_now) THEN
        v_prev_count := COALESCE((v_row.content->>'failCount')::INTEGER, 0);
      END IF;
    END IF;

    v_next_count := v_prev_count + 1;
    IF v_next_count >= v_safe_max THEN
      v_next_locked := v_now + make_interval(secs => v_safe_secs);
      v_max_retry_sec := GREATEST(v_max_retry_sec, v_safe_secs);
    ELSE
      v_next_locked := NULL;
    END IF;
    v_max_fail_count := GREATEST(v_max_fail_count, v_next_count);

    INSERT INTO public.user_work (id, user_id, title, content, updated_at)
    VALUES (
      v_key,
      p_owner_user_id,
      '__CLAIM_PORTAL_LOCKOUT__',
      jsonb_build_object(
        'failCount', v_next_count,
        'lastFailedAt', v_now,
        'lockedUntil', v_next_locked
      ),
      v_now
    )
    ON CONFLICT (id) DO UPDATE SET
      content = EXCLUDED.content,
      updated_at = v_now;
  END LOOP;

  RETURN jsonb_build_object(
    'locked', v_max_fail_count >= v_safe_max,
    'already_locked', FALSE,
    'fail_count', v_max_fail_count,
    'max_attempts', v_safe_max,
    'retry_after_seconds', v_max_retry_sec
  );
END;
$$;

REVOKE ALL ON FUNCTION public.claim_verify_check_lockout(TEXT, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_verify_check_lockout(TEXT, TEXT, INTEGER, INTEGER) TO service_role;
REVOKE ALL ON FUNCTION public.claim_verify_record_attempt(TEXT, TEXT, UUID, BOOLEAN, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_verify_record_attempt(TEXT, TEXT, UUID, BOOLEAN, INTEGER, INTEGER) TO service_role;

-- Private Storage bucket for uploaded claim Excel archives (server-managed via service_role; admin read/manage only)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'claim-excels',
  'claim-excels',
  FALSE,
  20971520,
  ARRAY[
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-excel',
    'application/octet-stream'
  ]
)
ON CONFLICT (id) DO UPDATE SET
  public = FALSE,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects' AND policyname='claim_excels_admin_all') THEN
    CREATE POLICY claim_excels_admin_all ON storage.objects
      FOR ALL TO authenticated
      USING (
        bucket_id = 'claim-excels'
        AND public.is_admin()
      )
      WITH CHECK (
        bucket_id = 'claim-excels'
        AND public.is_admin()
      );
  ELSE
    ALTER POLICY claim_excels_admin_all ON storage.objects
      USING (
        bucket_id = 'claim-excels'
        AND public.is_admin()
      )
      WITH CHECK (
        bucket_id = 'claim-excels'
        AND public.is_admin()
      );
  END IF;
END $$;

-- ============================================================================
-- 12. CAMERA SCAN PAIRING SESSIONS (Metadata & WebRTC Signalling Authorization Only)
-- Strictly ZERO image storage or binary document fields.
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.camera_scan_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  owner_username TEXT NOT NULL DEFAULT '',
  owner_full_name TEXT NOT NULL DEFAULT '',
  authorized_participant_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  draft_session_id INTEGER NOT NULL DEFAULT 1,
  bill_ref TEXT NOT NULL DEFAULT '',
  qr_token_hash TEXT NOT NULL,
  pair_code_hash TEXT NOT NULL,
  qr_token_used BOOLEAN NOT NULL DEFAULT FALSE,
  pair_failed_attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'waiting' CHECK (
    status IN (
      'waiting',
      'connecting',
      'camera_permission_required',
      'connected',
      'live_streaming',
      'interrupted',
      'reconnecting',
      'expired',
      'disconnected'
    )
  ),
  mobile_device_label TEXT NOT NULL DEFAULT '',
  qr_expires_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_camera_scan_sessions_owner ON public.camera_scan_sessions (owner_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_camera_scan_sessions_pair_lookup ON public.camera_scan_sessions (pair_code_hash, qr_token_used, qr_expires_at);
CREATE INDEX IF NOT EXISTS idx_camera_scan_sessions_expires ON public.camera_scan_sessions (expires_at);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_camera_scan_sessions_updated_at') THEN
    CREATE TRIGGER trg_camera_scan_sessions_updated_at
      BEFORE UPDATE ON public.camera_scan_sessions
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
END $$;

ALTER TABLE public.camera_scan_sessions ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  DROP POLICY IF EXISTS camera_scan_sessions_select ON public.camera_scan_sessions;
  CREATE POLICY camera_scan_sessions_select ON public.camera_scan_sessions
    FOR SELECT TO authenticated
    USING (owner_user_id = auth.uid() OR authorized_participant_id = auth.uid());

  DROP POLICY IF EXISTS camera_scan_sessions_insert ON public.camera_scan_sessions;
  CREATE POLICY camera_scan_sessions_insert ON public.camera_scan_sessions
    FOR INSERT TO authenticated
    WITH CHECK (owner_user_id = auth.uid());

  DROP POLICY IF EXISTS camera_scan_sessions_update ON public.camera_scan_sessions;
  CREATE POLICY camera_scan_sessions_update ON public.camera_scan_sessions
    FOR UPDATE TO authenticated
    USING (owner_user_id = auth.uid() OR authorized_participant_id = auth.uid())
    WITH CHECK (owner_user_id = auth.uid() OR authorized_participant_id = auth.uid());

  DROP POLICY IF EXISTS camera_scan_sessions_delete ON public.camera_scan_sessions;
  CREATE POLICY camera_scan_sessions_delete ON public.camera_scan_sessions
    FOR DELETE TO authenticated
    USING (owner_user_id = auth.uid());
END $$;

REVOKE ALL ON public.camera_scan_sessions FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.camera_scan_sessions TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.camera_scan_sessions TO service_role;

-- Supabase Realtime private broadcast channel authorization for `camera-scan:<session_uuid>`
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.tables
    WHERE table_schema = 'realtime' AND table_name = 'messages'
  ) THEN
    ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS camera_scan_realtime_select ON realtime.messages;
    CREATE POLICY camera_scan_realtime_select ON realtime.messages
      FOR SELECT TO authenticated
      USING (
        EXISTS (
          SELECT 1
          FROM public.camera_scan_sessions s
          WHERE realtime.topic() = ('camera-scan:' || s.id::text)
            AND (s.owner_user_id = auth.uid() OR s.authorized_participant_id = auth.uid())
            AND s.status NOT IN ('disconnected', 'expired')
            AND s.expires_at > NOW()
        )
      );

    DROP POLICY IF EXISTS camera_scan_realtime_insert ON realtime.messages;
    CREATE POLICY camera_scan_realtime_insert ON realtime.messages
      FOR INSERT TO authenticated
      WITH CHECK (
        EXISTS (
          SELECT 1
          FROM public.camera_scan_sessions s
          WHERE realtime.topic() = ('camera-scan:' || s.id::text)
            AND (s.owner_user_id = auth.uid() OR s.authorized_participant_id = auth.uid())
            AND s.status NOT IN ('disconnected', 'expired')
            AND s.expires_at > NOW()
        )
      );
  END IF;
EXCEPTION WHEN OTHERS THEN
  NULL;
END $$;

-- ============================================================================
-- 13. WRITER CLAIM INTAKE & UNIT ADMINISTRATION FORWARDING
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.writer_claims (
  id TEXT PRIMARY KEY,
  writer_user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  writer_username TEXT NOT NULL DEFAULT '',
  writer_name TEXT NOT NULL DEFAULT '',
  writer_coy TEXT NOT NULL CHECK (writer_coy IN ('HQrs-Coy', 'OPS-Coy', 'A-Coy', 'B-Coy', 'C-Coy', 'Tower-Coy')),
  cisf_no TEXT NOT NULL,
  rank TEXT NOT NULL DEFAULT '',
  personnel_name TEXT NOT NULL,
  patient_relation TEXT NOT NULL DEFAULT 'Self',
  hospital_name TEXT NOT NULL DEFAULT '',
  bill_no TEXT NOT NULL DEFAULT '',
  bill_date TEXT NOT NULL DEFAULT '',
  treatment_details TEXT NOT NULL DEFAULT '',
  amount_claimed NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (amount_claimed >= 0),
  claim_items JSONB NOT NULL DEFAULT '[]'::jsonb,
  client_submission_id TEXT,
  remarks TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'Received' CHECK (status IN ('Received', 'Forwarded', 'Under Review', 'Accepted', 'Returned')),
  unit_remarks TEXT NOT NULL DEFAULT '',
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  forwarded_at TIMESTAMPTZ,
  status_history JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.writer_claims
  ADD COLUMN IF NOT EXISTS claim_items JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.writer_claims
  ADD COLUMN IF NOT EXISTS client_submission_id TEXT;

CREATE INDEX IF NOT EXISTS idx_writer_claims_writer ON public.writer_claims (writer_user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_writer_claims_status ON public.writer_claims (status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_writer_claims_coy ON public.writer_claims (writer_coy);
CREATE UNIQUE INDEX IF NOT EXISTS idx_writer_claims_client_sub
  ON public.writer_claims (writer_user_id, client_submission_id)
  WHERE client_submission_id IS NOT NULL AND client_submission_id <> '';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_writer_claims_updated_at') THEN
    CREATE TRIGGER trg_writer_claims_updated_at
      BEFORE UPDATE ON public.writer_claims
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
    WHERE auth.uid() IS NOT NULL
      AND p.id = auth.uid()
      AND p.status = 'active'
      AND COALESCE(p.approval_status, 'approved') = 'approved'
      AND p.role IN ('admin', 'user')
  );
$$;

REVOKE ALL ON FUNCTION public.is_active_unit_staff() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_active_unit_staff() TO authenticated, service_role;

ALTER TABLE public.writer_claims ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  DROP POLICY IF EXISTS writer_claims_select_scoped ON public.writer_claims;
  CREATE POLICY writer_claims_select_scoped ON public.writer_claims
    FOR SELECT TO authenticated
    USING (writer_user_id = auth.uid() OR public.is_active_unit_staff());

  DROP POLICY IF EXISTS writer_claims_insert_own ON public.writer_claims;
  CREATE POLICY writer_claims_insert_own ON public.writer_claims
    FOR INSERT TO authenticated
    WITH CHECK (writer_user_id = auth.uid());

  DROP POLICY IF EXISTS writer_claims_update_scoped ON public.writer_claims;
  CREATE POLICY writer_claims_update_scoped ON public.writer_claims
    FOR UPDATE TO authenticated
    USING (writer_user_id = auth.uid() OR public.is_active_unit_staff())
    WITH CHECK (writer_user_id = auth.uid() OR public.is_active_unit_staff());

  DROP POLICY IF EXISTS writer_claims_delete_unit_staff ON public.writer_claims;
  CREATE POLICY writer_claims_delete_unit_staff ON public.writer_claims
    FOR DELETE TO authenticated
    USING (public.is_active_unit_staff());
END $$;

REVOKE ALL ON public.writer_claims FROM anon;
REVOKE DELETE ON public.writer_claims FROM authenticated;
GRANT SELECT, INSERT, UPDATE ON public.writer_claims TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.writer_claims TO service_role;

-- ============================================================================
-- 14. PERSONNEL NOMINAL ROLL (ADMIN/USER UPLOAD & WRITER EXACT LOOKUP)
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

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_nominal_roll_updated_at') THEN
    CREATE TRIGGER trg_nominal_roll_updated_at
      BEFORE UPDATE ON public.nominal_roll
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
END $$;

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

-- ============================================================================
-- 15. MASTER EXCEL EXPORT BATCHES & CLAIM IMPORT CONFIRMATION
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.writer_export_batches (
  id TEXT PRIMARY KEY,
  batch_code TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_confirmation'
    CHECK (status IN ('pending_confirmation', 'confirmed')),
  record_count INTEGER NOT NULL DEFAULT 0 CHECK (record_count >= 0),
  total_amount NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
  claim_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  exported_by TEXT NOT NULL DEFAULT '',
  exported_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  exported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  confirmed_by TEXT,
  confirmed_by_user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  confirmed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_writer_export_batches_exported_at
  ON public.writer_export_batches (exported_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_writer_export_single_pending
  ON public.writer_export_batches ((1))
  WHERE status = 'pending_confirmation';

CREATE TABLE IF NOT EXISTS public.writer_exported_claims (
  claim_id TEXT PRIMARY KEY,
  application_id TEXT NOT NULL REFERENCES public.writer_claims(id) ON DELETE RESTRICT,
  item_id TEXT NOT NULL,
  batch_id TEXT NOT NULL REFERENCES public.writer_export_batches(id) ON DELETE RESTRICT,
  cisf_no TEXT NOT NULL,
  rank TEXT NOT NULL DEFAULT '',
  personnel_name TEXT NOT NULL DEFAULT '',
  hospital_name TEXT NOT NULL DEFAULT '',
  patient_relation TEXT NOT NULL DEFAULT '',
  amount_claimed NUMERIC(14,2) NOT NULL DEFAULT 0 CHECK (amount_claimed >= 0),
  import_status TEXT NOT NULL DEFAULT 'exported_pending'
    CHECK (import_status IN ('exported_pending', 'confirmed')),
  exported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  confirmed_at TIMESTAMPTZ,
  confirmed_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_writer_exported_claims_batch
  ON public.writer_exported_claims (batch_id);

CREATE INDEX IF NOT EXISTS idx_writer_exported_claims_application
  ON public.writer_exported_claims (application_id);

CREATE INDEX IF NOT EXISTS idx_writer_exported_claims_status
  ON public.writer_exported_claims (import_status);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_writer_export_batches_updated_at') THEN
    CREATE TRIGGER trg_writer_export_batches_updated_at
      BEFORE UPDATE ON public.writer_export_batches
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_writer_exported_claims_updated_at') THEN
    CREATE TRIGGER trg_writer_exported_claims_updated_at
      BEFORE UPDATE ON public.writer_exported_claims
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.protect_writer_export_batches()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_allow_unimported_cleanup BOOLEAN :=
    COALESCE(current_setting('cisf.allow_unimported_claim_delete', true), '') = 'on';
BEGIN
  IF OLD.status = 'confirmed' THEN
    RAISE EXCEPTION 'Confirmed export batches are locked and cannot be modified.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF v_allow_unimported_cleanup AND OLD.status = 'pending_confirmation' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Export batch records cannot be deleted.';
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.batch_code IS DISTINCT FROM OLD.batch_code
    OR NEW.exported_by IS DISTINCT FROM OLD.exported_by
    OR NEW.exported_at IS DISTINCT FROM OLD.exported_at
  THEN
    RAISE EXCEPTION 'Export batch identifiers, claim list, and snapshot fields are immutable.';
  END IF;

  IF (
    NEW.record_count IS DISTINCT FROM OLD.record_count
    OR NEW.total_amount IS DISTINCT FROM OLD.total_amount
    OR NEW.claim_ids IS DISTINCT FROM OLD.claim_ids
  ) AND NOT (v_allow_unimported_cleanup AND OLD.status = 'pending_confirmation' AND NEW.status = 'pending_confirmation') THEN
    RAISE EXCEPTION 'Export batch identifiers, claim list, and snapshot fields are immutable.';
  END IF;

  IF NEW.status NOT IN ('pending_confirmation', 'confirmed') THEN
    RAISE EXCEPTION 'Invalid export batch status.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_writer_export_batches_protect ON public.writer_export_batches;
CREATE TRIGGER trg_writer_export_batches_protect
  BEFORE UPDATE OR DELETE ON public.writer_export_batches
  FOR EACH ROW EXECUTE FUNCTION public.protect_writer_export_batches();

CREATE OR REPLACE FUNCTION public.enforce_writer_exported_claim_accepted()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM public.writer_claims wc
    WHERE wc.id = NEW.application_id
      AND wc.status = 'Accepted'
  ) THEN
    RAISE EXCEPTION 'Only Accepted medical claims can be exported.';
  END IF;

  IF NEW.import_status <> 'exported_pending' THEN
    RAISE EXCEPTION 'Newly exported claims must start with exported_pending status.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_writer_exported_claims_require_accepted ON public.writer_exported_claims;
CREATE TRIGGER trg_writer_exported_claims_require_accepted
  BEFORE INSERT ON public.writer_exported_claims
  FOR EACH ROW EXECUTE FUNCTION public.enforce_writer_exported_claim_accepted();

CREATE OR REPLACE FUNCTION public.protect_writer_exported_claims()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_allow_unimported_cleanup BOOLEAN :=
    COALESCE(current_setting('cisf.allow_unimported_claim_delete', true), '') = 'on';
BEGIN
  IF OLD.import_status = 'confirmed' THEN
    RAISE EXCEPTION 'Confirmed imported claims are locked and cannot be modified.';
  END IF;

  IF TG_OP = 'DELETE' THEN
    IF v_allow_unimported_cleanup AND OLD.import_status = 'exported_pending' THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Exported claim tracking records cannot be deleted.';
  END IF;

  IF NEW.claim_id IS DISTINCT FROM OLD.claim_id
    OR NEW.application_id IS DISTINCT FROM OLD.application_id
    OR NEW.item_id IS DISTINCT FROM OLD.item_id
    OR NEW.batch_id IS DISTINCT FROM OLD.batch_id
    OR NEW.cisf_no IS DISTINCT FROM OLD.cisf_no
    OR NEW.rank IS DISTINCT FROM OLD.rank
    OR NEW.personnel_name IS DISTINCT FROM OLD.personnel_name
    OR NEW.hospital_name IS DISTINCT FROM OLD.hospital_name
    OR NEW.patient_relation IS DISTINCT FROM OLD.patient_relation
    OR NEW.amount_claimed IS DISTINCT FROM OLD.amount_claimed
    OR NEW.exported_at IS DISTINCT FROM OLD.exported_at
  THEN
    RAISE EXCEPTION 'Exported Claim IDs and claim data are immutable.';
  END IF;

  IF NEW.import_status NOT IN ('exported_pending', 'confirmed') THEN
    RAISE EXCEPTION 'Invalid exported claim import status.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_writer_exported_claims_protect ON public.writer_exported_claims;
CREATE TRIGGER trg_writer_exported_claims_protect
  BEFORE UPDATE OR DELETE ON public.writer_exported_claims
  FOR EACH ROW EXECUTE FUNCTION public.protect_writer_exported_claims();

CREATE OR REPLACE FUNCTION public.protect_accepted_writer_claims()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_allow_unimported_cleanup BOOLEAN :=
    COALESCE(current_setting('cisf.allow_unimported_claim_delete', true), '') = 'on';
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status = 'Accepted' AND NOT v_allow_unimported_cleanup THEN
      RAISE EXCEPTION 'Accepted medical claim applications cannot be deleted.';
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.status = 'Accepted' AND NOT v_allow_unimported_cleanup THEN
    IF NEW.id IS DISTINCT FROM OLD.id
      OR NEW.status IS DISTINCT FROM OLD.status
      OR NEW.claim_items IS DISTINCT FROM OLD.claim_items
      OR NEW.cisf_no IS DISTINCT FROM OLD.cisf_no
      OR NEW.rank IS DISTINCT FROM OLD.rank
      OR NEW.personnel_name IS DISTINCT FROM OLD.personnel_name
      OR NEW.hospital_name IS DISTINCT FROM OLD.hospital_name
      OR NEW.patient_relation IS DISTINCT FROM OLD.patient_relation
      OR NEW.amount_claimed IS DISTINCT FROM OLD.amount_claimed
    THEN
      RAISE EXCEPTION 'Accepted medical claim applications and Claim IDs are immutable.';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_writer_claims_protect_accepted ON public.writer_claims;
CREATE TRIGGER trg_writer_claims_protect_accepted
  BEFORE UPDATE OR DELETE ON public.writer_claims
  FOR EACH ROW EXECUTE FUNCTION public.protect_accepted_writer_claims();

CREATE OR REPLACE FUNCTION public.create_writer_excel_export_batch(
  p_batch_id TEXT,
  p_batch_code TEXT,
  p_exported_by TEXT,
  p_exported_by_user_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_pending_batch RECORD;
  v_rows JSONB := '[]'::jsonb;
  v_record_count INTEGER := 0;
  v_total_amount NUMERIC(14,2) := 0;
  v_claim_ids JSONB := '[]'::jsonb;
  v_inserted_batch JSONB;
BEGIN
  IF COALESCE(auth.role(), '') = 'anon'
    OR (auth.uid() IS NOT NULL AND NOT public.is_active_unit_staff())
    OR (COALESCE(auth.role(), '') NOT IN ('', 'service_role') AND NOT public.is_active_unit_staff())
  THEN
    RAISE EXCEPTION 'Access denied: active Admin or User privileges required.' USING ERRCODE = '42501';
  END IF;

  IF p_exported_by_user_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = p_exported_by_user_id
      AND p.status = 'active'
      AND COALESCE(p.approval_status, 'approved') = 'approved'
      AND p.role IN ('admin', 'user')
  ) THEN
    RAISE EXCEPTION 'Access denied: active Admin or User privileges required.' USING ERRCODE = '42501';
  END IF;

  IF NULLIF(TRIM(COALESCE(p_batch_id, '')), '') IS NULL
    OR NULLIF(TRIM(COALESCE(p_batch_code, '')), '') IS NULL THEN
    RAISE EXCEPTION 'Batch ID and Batch Code are required.' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cisf_writer_excel_export_lock'));

  SELECT id, batch_code
  INTO v_pending_batch
  FROM public.writer_export_batches
  WHERE status = 'pending_confirmation'
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'PENDING_BATCH_EXISTS',
      'error', 'An unconfirmed export batch is already pending confirmation. Please re-download it or confirm it before creating a new batch.',
      'activeBatchId', v_pending_batch.id
    );
  END IF;

  WITH expanded_apps AS (
    SELECT
      wc.id AS application_id,
      COALESCE(wc.reviewed_at, wc.forwarded_at, wc.created_at) AS sort_ts,
      CASE
        WHEN jsonb_typeof(wc.claim_items) = 'array' AND jsonb_array_length(wc.claim_items) > 0
          THEN wc.claim_items
        ELSE jsonb_build_array(
          jsonb_build_object(
            'id', wc.id || '-1',
            'cisfNo', wc.cisf_no,
            'rank', wc.rank,
            'personnelName', wc.personnel_name,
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
      ea.sort_ts,
      elem.ord::INTEGER AS item_ord,
      COALESCE(NULLIF(TRIM(elem.val->>'id'), ''), ea.application_id || '-' || elem.ord::TEXT) AS raw_item_id,
      TRIM(COALESCE(elem.val->>'cisfNo', elem.val->>'cisf_no', '')) AS cisf_no,
      TRIM(COALESCE(elem.val->>'rank', '')) AS rank,
      TRIM(COALESCE(elem.val->>'personnelName', elem.val->>'personnel_name', '')) AS personnel_name,
      TRIM(COALESCE(elem.val->>'hospitalName', elem.val->>'hospital_name', '')) AS hospital_name,
      COALESCE(
        NULLIF(TRIM(COALESCE(elem.val->>'patientRelation', elem.val->>'patient_relation', '')), ''),
        'Self'
      ) AS patient_relation,
      ROUND(
        COALESCE(
          NULLIF(TRIM(COALESCE(elem.val->>'amountClaimed', elem.val->>'amount_claimed', '')), '')::NUMERIC,
          0
        ),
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
    WHERE fi.cisf_no <> '' OR fi.personnel_name <> '' OR fi.hospital_name <> ''
  ),
  keyed_items AS (
    SELECT
      ROW_NUMBER() OVER (ORDER BY di.sort_ts ASC, di.application_id ASC, di.item_ord ASC) AS ord,
      CASE
        WHEN di.dup_rn = 1 THEN di.raw_item_id
        ELSE di.raw_item_id || '-' || di.item_ord::TEXT
      END AS item_id,
      di.application_id,
      di.cisf_no,
      di.rank,
      di.personnel_name,
      di.hospital_name,
      di.patient_relation,
      di.amount_claimed
    FROM dedup_items di
  ),
  unexported AS (
    SELECT
      ki.ord,
      ki.application_id || '::' || ki.item_id AS claim_id,
      ki.application_id,
      ki.item_id,
      ki.cisf_no,
      ki.rank,
      ki.personnel_name,
      ki.hospital_name,
      ki.patient_relation,
      ki.amount_claimed
    FROM keyed_items ki
    WHERE NOT EXISTS (
      SELECT 1
      FROM public.writer_exported_claims ec
      WHERE ec.claim_id = (ki.application_id || '::' || ki.item_id)
    )
  )
  SELECT
    COALESCE(jsonb_agg(to_jsonb(u) ORDER BY u.ord ASC), '[]'::jsonb),
    COUNT(*)::INTEGER,
    COALESCE(ROUND(SUM(u.amount_claimed), 2), 0),
    COALESCE(jsonb_agg(u.claim_id ORDER BY u.ord ASC), '[]'::jsonb)
  INTO v_rows, v_record_count, v_total_amount, v_claim_ids
  FROM unexported u;

  IF v_record_count = 0 THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'NO_NEW_CLAIMS',
      'error', 'No new claims pending for import.'
    );
  END IF;

  INSERT INTO public.writer_export_batches (
    id,
    batch_code,
    status,
    record_count,
    total_amount,
    claim_ids,
    exported_by,
    exported_by_user_id,
    exported_at
  )
  VALUES (
    TRIM(p_batch_id),
    TRIM(p_batch_code),
    'pending_confirmation',
    v_record_count,
    v_total_amount,
    v_claim_ids,
    COALESCE(NULLIF(TRIM(p_exported_by), ''), 'Staff'),
    COALESCE(p_exported_by_user_id, auth.uid()),
    v_now
  );

  INSERT INTO public.writer_exported_claims (
    claim_id,
    application_id,
    item_id,
    batch_id,
    cisf_no,
    rank,
    personnel_name,
    hospital_name,
    patient_relation,
    amount_claimed,
    import_status,
    exported_at
  )
  SELECT
    r->>'claim_id',
    r->>'application_id',
    r->>'item_id',
    TRIM(p_batch_id),
    r->>'cisf_no',
    r->>'rank',
    r->>'personnel_name',
    r->>'hospital_name',
    r->>'patient_relation',
    ROUND((r->>'amount_claimed')::NUMERIC, 2),
    'exported_pending',
    v_now
  FROM jsonb_array_elements(v_rows) AS r;

  SELECT to_jsonb(b)
  INTO v_inserted_batch
  FROM public.writer_export_batches b
  WHERE b.id = TRIM(p_batch_id);

  RETURN jsonb_build_object(
    'ok', TRUE,
    'batch', v_inserted_batch
  );
END;
$$;

REVOKE ALL ON FUNCTION public.create_writer_excel_export_batch(TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_writer_excel_export_batch(TEXT, TEXT, TEXT, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.confirm_writer_excel_export_batch(
  p_batch_id TEXT,
  p_confirmed_by TEXT,
  p_confirmed_by_user_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_batch RECORD;
  v_updated_batch JSONB;
  v_confirmed_claims_count INTEGER := 0;
BEGIN
  IF COALESCE(auth.role(), '') = 'anon'
    OR (auth.uid() IS NOT NULL AND NOT public.is_active_unit_staff())
    OR (COALESCE(auth.role(), '') NOT IN ('', 'service_role') AND NOT public.is_active_unit_staff())
  THEN
    RAISE EXCEPTION 'Access denied: active Admin or User privileges required.' USING ERRCODE = '42501';
  END IF;

  IF p_confirmed_by_user_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = p_confirmed_by_user_id
      AND p.status = 'active'
      AND COALESCE(p.approval_status, 'approved') = 'approved'
      AND p.role IN ('admin', 'user')
  ) THEN
    RAISE EXCEPTION 'Access denied: active Admin or User privileges required.' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cisf_writer_excel_export_lock'));

  SELECT *
  INTO v_batch
  FROM public.writer_export_batches
  WHERE id = TRIM(COALESCE(p_batch_id, ''))
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'NOT_FOUND',
      'error', 'Export batch not found.'
    );
  END IF;

  IF v_batch.status = 'confirmed' THEN
    RETURN jsonb_build_object(
      'ok', TRUE,
      'alreadyConfirmed', TRUE,
      'batch', to_jsonb(v_batch)
    );
  END IF;

  UPDATE public.writer_exported_claims
  SET
    import_status = 'confirmed',
    confirmed_at = v_now,
    confirmed_by = COALESCE(NULLIF(TRIM(p_confirmed_by), ''), 'Staff'),
    updated_at = v_now
  WHERE batch_id = v_batch.id
    AND import_status = 'exported_pending';

  GET DIAGNOSTICS v_confirmed_claims_count = ROW_COUNT;

  IF v_confirmed_claims_count = 0 THEN
    RAISE EXCEPTION 'Export batch % has no pending claims to confirm.', v_batch.id USING ERRCODE = 'P0001';
  END IF;

  UPDATE public.writer_export_batches
  SET
    status = 'confirmed',
    confirmed_by = COALESCE(NULLIF(TRIM(p_confirmed_by), ''), 'Staff'),
    confirmed_by_user_id = COALESCE(p_confirmed_by_user_id, auth.uid()),
    confirmed_at = v_now,
    updated_at = v_now
  WHERE id = v_batch.id;

  SELECT to_jsonb(b)
  INTO v_updated_batch
  FROM public.writer_export_batches b
  WHERE b.id = v_batch.id;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'alreadyConfirmed', FALSE,
    'confirmedCount', v_confirmed_claims_count,
    'batch', v_updated_batch
  );
END;
$$;

REVOKE ALL ON FUNCTION public.confirm_writer_excel_export_batch(TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.confirm_writer_excel_export_batch(TEXT, TEXT, UUID) TO authenticated, service_role;

ALTER TABLE public.writer_export_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.writer_exported_claims ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  DROP POLICY IF EXISTS writer_export_batches_staff_select ON public.writer_export_batches;
  CREATE POLICY writer_export_batches_staff_select ON public.writer_export_batches
    FOR SELECT TO authenticated
    USING (public.is_active_unit_staff());

  DROP POLICY IF EXISTS writer_export_batches_staff_insert ON public.writer_export_batches;
  CREATE POLICY writer_export_batches_staff_insert ON public.writer_export_batches
    FOR INSERT TO authenticated
    WITH CHECK (public.is_active_unit_staff() AND status = 'pending_confirmation');

  DROP POLICY IF EXISTS writer_export_batches_staff_update ON public.writer_export_batches;
  CREATE POLICY writer_export_batches_staff_update ON public.writer_export_batches
    FOR UPDATE TO authenticated
    USING (public.is_active_unit_staff() AND status = 'pending_confirmation')
    WITH CHECK (public.is_active_unit_staff());

  DROP POLICY IF EXISTS writer_exported_claims_staff_select ON public.writer_exported_claims;
  CREATE POLICY writer_exported_claims_staff_select ON public.writer_exported_claims
    FOR SELECT TO authenticated
    USING (public.is_active_unit_staff());

  DROP POLICY IF EXISTS writer_exported_claims_staff_insert ON public.writer_exported_claims;
  CREATE POLICY writer_exported_claims_staff_insert ON public.writer_exported_claims
    FOR INSERT TO authenticated
    WITH CHECK (public.is_active_unit_staff() AND import_status = 'exported_pending');

  DROP POLICY IF EXISTS writer_exported_claims_staff_update ON public.writer_exported_claims;
  CREATE POLICY writer_exported_claims_staff_update ON public.writer_exported_claims
    FOR UPDATE TO authenticated
    USING (public.is_active_unit_staff() AND import_status = 'exported_pending')
    WITH CHECK (public.is_active_unit_staff());
END $$;

REVOKE ALL ON public.writer_export_batches FROM anon;
REVOKE ALL ON public.writer_exported_claims FROM anon;
REVOKE DELETE ON public.writer_export_batches FROM authenticated;
REVOKE DELETE ON public.writer_exported_claims FROM authenticated;
GRANT SELECT, INSERT, UPDATE ON public.writer_export_batches TO authenticated;
GRANT SELECT, INSERT, UPDATE ON public.writer_exported_claims TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.writer_export_batches TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.writer_exported_claims TO service_role;

CREATE OR REPLACE FUNCTION public.delete_writer_claim_item(
  p_application_id TEXT,
  p_claim_item_id TEXT,
  p_actor_username TEXT,
  p_actor_role TEXT,
  p_reason TEXT,
  p_actor_user_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_app_id TEXT := TRIM(COALESCE(p_application_id, ''));
  v_item_id TEXT := TRIM(COALESCE(p_claim_item_id, ''));
  v_reason TEXT := TRIM(COALESCE(p_reason, ''));
  v_app public.writer_claims%ROWTYPE;
  v_source_items JSONB;
  v_matched_item JSONB := NULL;
  v_remaining_items JSONB := '[]'::jsonb;
  v_remaining_count INTEGER := 0;
  v_new_total NUMERIC(14,2) := 0;
  v_deleted_amount NUMERIC(14,2) := 0;
  v_deleted_cisf TEXT := '';
  v_first_item JSONB;
  v_composite_claim_id TEXT;
  v_is_imported_or_reconciled BOOLEAN := FALSE;
  v_batch_ids TEXT[] := ARRAY[]::TEXT[];
  v_batch_id TEXT;
  v_batch_rec RECORD;
  v_rem_batch_count INTEGER := 0;
  v_rem_batch_total NUMERIC(14,2) := 0;
  v_rem_batch_claim_ids JSONB := '[]'::jsonb;
  v_updated_row public.writer_claims%ROWTYPE;
  v_elem RECORD;
  v_elem_id TEXT;
  v_matched_once BOOLEAN := FALSE;
BEGIN
  IF COALESCE(auth.role(), '') = 'anon'
    OR (auth.uid() IS NOT NULL AND NOT public.is_active_unit_staff())
    OR (COALESCE(auth.role(), '') NOT IN ('', 'service_role') AND NOT public.is_active_unit_staff())
  THEN
    RAISE EXCEPTION 'Access denied: active Admin or User privileges required.' USING ERRCODE = '42501';
  END IF;

  IF p_actor_user_id IS NOT NULL AND NOT EXISTS (
    SELECT 1
    FROM public.profiles p
    WHERE p.id = p_actor_user_id
      AND p.status = 'active'
      AND COALESCE(p.approval_status, 'approved') = 'approved'
      AND p.role IN ('admin', 'user')
  ) THEN
    RAISE EXCEPTION 'Access denied: active Admin or User privileges required.' USING ERRCODE = '42501';
  END IF;

  IF v_app_id = '' OR v_item_id = '' THEN
    RAISE EXCEPTION 'Application ID and Claim Item ID are required.' USING ERRCODE = '22023';
  END IF;

  IF LENGTH(v_reason) < 1 OR LENGTH(v_reason) > 500 THEN
    RAISE EXCEPTION 'A valid deletion reason (1 to 500 characters) is required.' USING ERRCODE = '22023';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('cisf_writer_excel_export_lock'));

  SELECT *
  INTO v_app
  FROM public.writer_claims
  WHERE id = v_app_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'NOT_FOUND',
      'error', 'Medical claim application not found.'
    );
  END IF;

  IF v_app.status NOT IN ('Forwarded', 'Under Review', 'Returned', 'Accepted') THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'INVALID_STATUS',
      'error', 'Only Forwarded, Under Review, Returned, or Accepted claims can be deleted here.'
    );
  END IF;

  IF jsonb_typeof(v_app.claim_items) = 'array' AND jsonb_array_length(v_app.claim_items) > 0 THEN
    v_source_items := v_app.claim_items;
  ELSE
    SELECT uw.content->'claimItems'
    INTO v_source_items
    FROM public.user_work uw
    WHERE uw.id = ('__writer_claim_items__::' || v_app_id)
      AND jsonb_typeof(uw.content->'claimItems') = 'array'
      AND jsonb_array_length(uw.content->'claimItems') > 0
    LIMIT 1;

    IF v_source_items IS NULL OR jsonb_typeof(v_source_items) <> 'array' OR jsonb_array_length(v_source_items) = 0 THEN
      v_source_items := jsonb_build_array(
        jsonb_build_object(
          'id', v_app.id || '-1',
          'cisfNo', v_app.cisf_no,
          'rank', v_app.rank,
          'personnelName', v_app.personnel_name,
          'hospitalName', v_app.hospital_name,
          'patientRelation', COALESCE(NULLIF(TRIM(v_app.patient_relation), ''), 'Self'),
          'amountClaimed', v_app.amount_claimed
        )
      );
    END IF;
  END IF;

  FOR v_elem IN
    SELECT val, ord
    FROM jsonb_array_elements(v_source_items) WITH ORDINALITY AS t(val, ord)
  LOOP
    v_elem_id := COALESCE(NULLIF(TRIM(v_elem.val->>'id'), ''), v_app.id || '-' || v_elem.ord::TEXT);
    IF NOT v_matched_once AND v_elem_id = v_item_id THEN
      v_matched_once := TRUE;
      v_matched_item := v_elem.val;
    ELSE
      v_remaining_items := v_remaining_items || jsonb_build_array(v_elem.val);
    END IF;
  END LOOP;

  IF NOT v_matched_once THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'ITEM_NOT_FOUND',
      'error', 'Selected individual medical claim was not found in this application.'
    );
  END IF;

  v_composite_claim_id := v_app_id || '::' || v_item_id;
  v_deleted_cisf := TRIM(COALESCE(v_matched_item->>'cisfNo', v_matched_item->>'cisf_no', v_app.cisf_no, ''));
  v_deleted_amount := ROUND(
    COALESCE(
      NULLIF(TRIM(COALESCE(v_matched_item->>'amountClaimed', v_matched_item->>'amount_claimed', '')), '')::NUMERIC,
      0
    ),
    2
  );

  IF to_regclass('public.writer_claim_reconciliations') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.writer_claim_reconciliations r
      WHERE r.claim_id = v_composite_claim_id
         OR (r.application_id = v_app_id AND r.item_id = v_item_id)
    )
    INTO v_is_imported_or_reconciled;
  END IF;

  IF NOT v_is_imported_or_reconciled AND to_regclass('public.writer_claim_reconciliation_reviews') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.writer_claim_reconciliation_reviews rr
      WHERE rr.review_status = 'confirmed'
        AND (
          rr.claim_id = v_composite_claim_id
          OR (rr.application_id = v_app_id AND rr.item_id = v_item_id)
        )
    )
    INTO v_is_imported_or_reconciled;
  END IF;

  IF NOT v_is_imported_or_reconciled AND to_regclass('public.writer_exported_claims') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.writer_exported_claims ec
      LEFT JOIN public.writer_export_batches b ON b.id = ec.batch_id
      WHERE (
        ec.claim_id = v_composite_claim_id
        OR (ec.application_id = v_app_id AND ec.item_id = v_item_id)
      )
        AND (ec.import_status = 'confirmed' OR b.status = 'confirmed')
    )
    INTO v_is_imported_or_reconciled;
  END IF;

  IF NOT v_is_imported_or_reconciled AND to_regclass('public.writer_export_batches') IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
      FROM public.writer_export_batches b
      WHERE b.status = 'confirmed'
        AND b.claim_ids ? v_composite_claim_id
    )
    INTO v_is_imported_or_reconciled;
  END IF;

  IF v_is_imported_or_reconciled THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'code', 'CLAIM_ALREADY_IMPORTED',
      'error', 'This claim has already been included in the Medical Claim Register. Please correct the corresponding register record before deleting this claim.'
    );
  END IF;

  PERFORM set_config('cisf.allow_unimported_claim_delete', 'on', true);

  IF to_regclass('public.writer_claim_reconciliation_reviews') IS NOT NULL THEN
    DELETE FROM public.writer_claim_reconciliation_reviews rr
    WHERE rr.review_status IN ('pending_staff_confirmation', 'dismissed')
      AND (
        rr.claim_id = v_composite_claim_id
        OR (rr.application_id = v_app_id AND rr.item_id = v_item_id)
      );
  END IF;

  IF to_regclass('public.writer_exported_claims') IS NOT NULL THEN
    SELECT COALESCE(array_agg(DISTINCT ec.batch_id), ARRAY[]::TEXT[])
    INTO v_batch_ids
    FROM public.writer_exported_claims ec
    WHERE ec.import_status = 'exported_pending'
      AND (
        ec.claim_id = v_composite_claim_id
        OR (ec.application_id = v_app_id AND ec.item_id = v_item_id)
      );

    DELETE FROM public.writer_exported_claims ec
    WHERE ec.import_status = 'exported_pending'
      AND (
        ec.claim_id = v_composite_claim_id
        OR (ec.application_id = v_app_id AND ec.item_id = v_item_id)
      );

    FOREACH v_batch_id IN ARRAY v_batch_ids
    LOOP
      SELECT *
      INTO v_batch_rec
      FROM public.writer_export_batches b
      WHERE b.id = v_batch_id
        AND b.status = 'pending_confirmation'
      FOR UPDATE;

      IF FOUND THEN
        SELECT
          COUNT(*)::INTEGER,
          COALESCE(ROUND(SUM(ec.amount_claimed), 2), 0),
          COALESCE(jsonb_agg(ec.claim_id ORDER BY ec.exported_at ASC, ec.claim_id ASC), '[]'::jsonb)
        INTO v_rem_batch_count, v_rem_batch_total, v_rem_batch_claim_ids
        FROM public.writer_exported_claims ec
        WHERE ec.batch_id = v_batch_id;

        IF v_rem_batch_count = 0 THEN
          DELETE FROM public.writer_export_batches WHERE id = v_batch_id AND status = 'pending_confirmation';
        ELSE
          UPDATE public.writer_export_batches
          SET
            record_count = v_rem_batch_count,
            total_amount = v_rem_batch_total,
            claim_ids = v_rem_batch_claim_ids,
            updated_at = NOW()
          WHERE id = v_batch_id AND status = 'pending_confirmation';
        END IF;
      END IF;
    END LOOP;
  END IF;

  v_remaining_count := jsonb_array_length(v_remaining_items);

  IF v_remaining_count = 0 THEN
    DELETE FROM public.writer_claims WHERE id = v_app_id;
    DELETE FROM public.user_work
    WHERE id IN (('__writer_claim_items__::' || v_app_id), ('__writer_claim__::' || v_app_id));

    RETURN jsonb_build_object(
      'ok', TRUE,
      'applicationId', v_app_id,
      'deletedClaimItemId', v_item_id,
      'deletedCisfNo', v_deleted_cisf,
      'deletedAmount', v_deleted_amount,
      'billNo', v_app.bill_no,
      'writerCoy', v_app.writer_coy,
      'previousStatus', v_app.status,
      'applicationDeleted', TRUE,
      'updatedClaim', NULL
    );
  END IF;

  SELECT
    COALESCE(
      ROUND(
        SUM(
          COALESCE(
            NULLIF(TRIM(COALESCE(elem.val->>'amountClaimed', elem.val->>'amount_claimed', '')), '')::NUMERIC,
            0
          )
        ),
        2
      ),
      0
    )
  INTO v_new_total
  FROM jsonb_array_elements(v_remaining_items) AS elem(val);

  v_first_item := v_remaining_items->0;

  UPDATE public.writer_claims
  SET
    claim_items = v_remaining_items,
    cisf_no = COALESCE(NULLIF(TRIM(COALESCE(v_first_item->>'cisfNo', v_first_item->>'cisf_no', '')), ''), cisf_no),
    rank = COALESCE(NULLIF(TRIM(COALESCE(v_first_item->>'rank', '')), ''), rank),
    personnel_name = COALESCE(NULLIF(TRIM(COALESCE(v_first_item->>'personnelName', v_first_item->>'personnel_name', '')), ''), personnel_name),
    hospital_name = COALESCE(NULLIF(TRIM(COALESCE(v_first_item->>'hospitalName', v_first_item->>'hospital_name', '')), ''), hospital_name),
    patient_relation = COALESCE(NULLIF(TRIM(COALESCE(v_first_item->>'patientRelation', v_first_item->>'patient_relation', '')), ''), patient_relation),
    amount_claimed = v_new_total,
    updated_at = NOW()
  WHERE id = v_app_id
  RETURNING * INTO v_updated_row;

  UPDATE public.user_work
  SET
    content = COALESCE(content, '{}'::jsonb) || jsonb_build_object('claimItems', v_remaining_items),
    updated_at = NOW()
  WHERE id = ('__writer_claim_items__::' || v_app_id);

  RETURN jsonb_build_object(
    'ok', TRUE,
    'applicationId', v_app_id,
    'deletedClaimItemId', v_item_id,
    'deletedCisfNo', v_deleted_cisf,
    'deletedAmount', v_deleted_amount,
    'billNo', v_app.bill_no,
    'writerCoy', v_app.writer_coy,
    'previousStatus', v_app.status,
    'applicationDeleted', FALSE,
    'updatedClaim', to_jsonb(v_updated_row)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.delete_writer_claim_item(TEXT, TEXT, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_writer_claim_item(TEXT, TEXT, TEXT, TEXT, TEXT, UUID) TO authenticated, service_role;

-- ============================================================================
-- ADMINISTRATOR THREE-STEP EMAIL OTP RECOVERY, LOCKOUT & SESSION REVOCATION
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.admin_recovery_challenges (
  id TEXT PRIMARY KEY,
  admin_uid UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'verified', 'locked', 'invalidated', 'completed', 'expired')),
  otp_expires_at TIMESTAMPTZ NOT NULL,
  resend_available_at TIMESTAMPTZ NOT NULL,
  auth_token_hash TEXT,
  auth_expires_at TIMESTAMPTZ,
  ip_hash TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_recovery_challenges_uid_status
  ON public.admin_recovery_challenges (admin_uid, status, created_at DESC);

CREATE TABLE IF NOT EXISTS public.admin_recovery_lockouts (
  lock_key TEXT PRIMARY KEY,
  admin_uid UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  fail_count INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  last_failed_at TIMESTAMPTZ,
  auto_unlock_logged BOOLEAN NOT NULL DEFAULT FALSE,
  lockout_notified_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_admin_recovery_lockouts_until
  ON public.admin_recovery_lockouts (locked_until);

CREATE TABLE IF NOT EXISTS public.admin_recovery_rate_limits (
  rate_key TEXT PRIMARY KEY,
  hit_count INTEGER NOT NULL DEFAULT 0,
  reset_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.admin_session_revocations (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  revoked_before TIMESTAMPTZ NOT NULL,
  allowed_session_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  reason TEXT NOT NULL DEFAULT 'ADMIN_PASSWORD_RESET',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.admin_recovery_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_recovery_lockouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_recovery_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admin_session_revocations ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.admin_recovery_challenges FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.admin_recovery_lockouts FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.admin_recovery_rate_limits FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.admin_session_revocations FROM PUBLIC, anon, authenticated;

GRANT ALL ON TABLE public.admin_recovery_challenges TO service_role;
GRANT ALL ON TABLE public.admin_recovery_lockouts TO service_role;
GRANT ALL ON TABLE public.admin_recovery_rate_limits TO service_role;
GRANT ALL ON TABLE public.admin_session_revocations TO service_role;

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
        AND id NOT LIKE '__writer_export_batch__::%'
        AND id NOT LIKE '__writer_export_claim__::%'
        AND id NOT LIKE '__admin_recovery__::%'
      )
      WITH CHECK (
        auth.uid() = user_id
        AND id NOT LIKE '__claim_portal__::%'
        AND id NOT LIKE '__writer_meta__::%'
        AND id NOT LIKE '__writer_claim__::%'
        AND id NOT LIKE '__writer_claim_items__::%'
        AND id NOT LIKE '__nominal_roll__::%'
        AND id NOT LIKE '__writer_export_batch__::%'
        AND id NOT LIKE '__writer_export_claim__::%'
        AND id NOT LIKE '__admin_recovery__::%'
      );
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.admin_recovery_consume_rate_limit(
  p_key TEXT,
  p_max_hits INTEGER,
  p_window_seconds INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_key TEXT := NULLIF(TRIM(COALESCE(p_key, '')), '');
  v_max INTEGER := GREATEST(1, COALESCE(p_max_hits, 5));
  v_win INTEGER := GREATEST(1, COALESCE(p_window_seconds, 900));
  v_row RECORD;
  v_retry INTEGER := 0;
BEGIN
  IF v_key IS NULL THEN
    RETURN jsonb_build_object('allowed', TRUE, 'retry_after_seconds', 0, 'hit_count', 0);
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('admin_recovery_rl:' || v_key));

  SELECT hit_count, reset_at
  INTO v_row
  FROM public.admin_recovery_rate_limits
  WHERE rate_key = v_key
  LIMIT 1;

  IF NOT FOUND OR v_row.reset_at <= v_now THEN
    INSERT INTO public.admin_recovery_rate_limits (rate_key, hit_count, reset_at, updated_at)
    VALUES (v_key, 1, v_now + make_interval(secs => v_win), v_now)
    ON CONFLICT (rate_key) DO UPDATE SET
      hit_count = 1,
      reset_at = v_now + make_interval(secs => v_win),
      updated_at = v_now;

    RETURN jsonb_build_object('allowed', TRUE, 'retry_after_seconds', 0, 'hit_count', 1);
  END IF;

  IF v_row.hit_count >= v_max THEN
    v_retry := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_row.reset_at - v_now)))::INTEGER);
    RETURN jsonb_build_object(
      'allowed', FALSE,
      'retry_after_seconds', v_retry,
      'hit_count', v_row.hit_count
    );
  END IF;

  UPDATE public.admin_recovery_rate_limits
  SET hit_count = v_row.hit_count + 1,
      updated_at = v_now
  WHERE rate_key = v_key;

  RETURN jsonb_build_object(
    'allowed', TRUE,
    'retry_after_seconds', 0,
    'hit_count', v_row.hit_count + 1
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_recovery_check_lockout(
  p_keys TEXT[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_keys TEXT[];
  v_key TEXT;
  v_row RECORD;
  v_locked BOOLEAN := FALSE;
  v_max_until TIMESTAMPTZ := NULL;
  v_max_fails INTEGER := 0;
  v_retry INTEGER := 0;
  v_auto_unlocked BOOLEAN := FALSE;
  v_unlocked_uid UUID := NULL;
BEGIN
  v_keys := ARRAY(
    SELECT DISTINCT k
    FROM unnest(COALESCE(p_keys, ARRAY[]::TEXT[])) AS k
    WHERE NULLIF(TRIM(k), '') IS NOT NULL
    ORDER BY k
  );

  FOREACH v_key IN ARRAY v_keys
  LOOP
    PERFORM pg_advisory_xact_lock(hashtext('admin_recovery_lock:' || v_key));

    SELECT lock_key, admin_uid, fail_count, locked_until, last_failed_at, auto_unlock_logged
    INTO v_row
    FROM public.admin_recovery_lockouts
    WHERE lock_key = v_key
    LIMIT 1;

    IF FOUND THEN
      IF v_row.locked_until IS NOT NULL THEN
        IF v_row.locked_until > v_now THEN
          v_locked := TRUE;
          IF v_max_until IS NULL OR v_row.locked_until > v_max_until THEN
            v_max_until := v_row.locked_until;
          END IF;
          v_max_fails := GREATEST(v_max_fails, COALESCE(v_row.fail_count, 3));
        ELSE
          IF NOT COALESCE(v_row.auto_unlock_logged, FALSE) THEN
            v_auto_unlocked := TRUE;
            IF v_row.admin_uid IS NOT NULL THEN
              v_unlocked_uid := v_row.admin_uid;
            END IF;
          END IF;

          UPDATE public.admin_recovery_lockouts
          SET fail_count = 0,
              locked_until = NULL,
              auto_unlock_logged = TRUE,
              lockout_notified_at = NULL,
              updated_at = v_now
          WHERE lock_key = v_key;
        END IF;
      ELSIF v_row.last_failed_at IS NOT NULL AND (v_row.last_failed_at + INTERVAL '30 minutes') <= v_now THEN
        UPDATE public.admin_recovery_lockouts
        SET fail_count = 0,
            locked_until = NULL,
            updated_at = v_now
        WHERE lock_key = v_key;
      END IF;
    END IF;
  END LOOP;

  IF v_locked AND v_max_until IS NOT NULL THEN
    v_retry := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_max_until - v_now)))::INTEGER);
  END IF;

  RETURN jsonb_build_object(
    'locked', v_locked,
    'locked_until', v_max_until,
    'retry_after_seconds', v_retry,
    'fail_count', v_max_fails,
    'auto_unlocked', v_auto_unlocked,
    'unlocked_admin_uid', v_unlocked_uid
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_recovery_issue_challenge(
  p_challenge_id TEXT,
  p_admin_uid UUID,
  p_email TEXT,
  p_ip_hash TEXT,
  p_otp_ttl_seconds INTEGER,
  p_resend_seconds INTEGER,
  p_lock_keys TEXT[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_lock_res JSONB;
  v_resend_until TIMESTAMPTZ;
  v_otp_until TIMESTAMPTZ;
  v_recent_resend TIMESTAMPTZ;
  v_wait_sec INTEGER := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('admin_recovery_uid:' || p_admin_uid::TEXT));

  v_lock_res := public.admin_recovery_check_lockout(p_lock_keys);
  IF COALESCE((v_lock_res->>'locked')::BOOLEAN, FALSE) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'locked', TRUE,
      'locked_until', v_lock_res->'locked_until',
      'retry_after_seconds', v_lock_res->'retry_after_seconds',
      'auto_unlocked', FALSE
    );
  END IF;

  SELECT MAX(resend_available_at)
  INTO v_recent_resend
  FROM public.admin_recovery_challenges
  WHERE admin_uid = p_admin_uid
    AND status IN ('pending', 'verified')
    AND resend_available_at > v_now;

  IF v_recent_resend IS NOT NULL AND v_recent_resend > v_now THEN
    v_wait_sec := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_recent_resend - v_now)))::INTEGER);
    RETURN jsonb_build_object(
      'ok', FALSE,
      'cooldown', TRUE,
      'wait_seconds', v_wait_sec,
      'resend_available_at', v_recent_resend,
      'auto_unlocked', COALESCE((v_lock_res->>'auto_unlocked')::BOOLEAN, FALSE),
      'unlocked_admin_uid', v_lock_res->'unlocked_admin_uid'
    );
  END IF;

  UPDATE public.admin_recovery_challenges
  SET status = 'invalidated',
      auth_token_hash = NULL,
      updated_at = v_now
  WHERE admin_uid = p_admin_uid
    AND status IN ('pending', 'verified');

  v_otp_until := v_now + make_interval(secs => GREATEST(60, COALESCE(p_otp_ttl_seconds, 300)));
  v_resend_until := v_now + make_interval(secs => GREATEST(15, COALESCE(p_resend_seconds, 60)));

  INSERT INTO public.admin_recovery_challenges (
    id,
    admin_uid,
    email,
    status,
    otp_expires_at,
    resend_available_at,
    ip_hash,
    created_at,
    updated_at
  )
  VALUES (
    p_challenge_id,
    p_admin_uid,
    LOWER(TRIM(p_email)),
    'pending',
    v_otp_until,
    v_resend_until,
    COALESCE(p_ip_hash, ''),
    v_now,
    v_now
  );

  RETURN jsonb_build_object(
    'ok', TRUE,
    'locked', FALSE,
    'challenge_id', p_challenge_id,
    'otp_expires_at', v_otp_until,
    'resend_available_at', v_resend_until,
    'auto_unlocked', COALESCE((v_lock_res->>'auto_unlocked')::BOOLEAN, FALSE),
    'unlocked_admin_uid', v_lock_res->'unlocked_admin_uid'
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_recovery_record_otp_failure(
  p_keys TEXT[],
  p_admin_uid UUID,
  p_challenge_id TEXT,
  p_max_attempts INTEGER,
  p_lockout_seconds INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_safe_max INTEGER := GREATEST(1, COALESCE(p_max_attempts, 3));
  v_safe_secs INTEGER := GREATEST(60, COALESCE(p_lockout_seconds, 900));
  v_keys TEXT[];
  v_key TEXT;
  v_row RECORD;
  v_already_locked BOOLEAN := FALSE;
  v_max_until TIMESTAMPTZ := NULL;
  v_max_count INTEGER := 0;
  v_prev_count INTEGER := 0;
  v_next_count INTEGER := 0;
  v_next_until TIMESTAMPTZ := NULL;
  v_retry INTEGER := 0;
  v_should_notify BOOLEAN := FALSE;
BEGIN
  v_keys := ARRAY(
    SELECT DISTINCT k
    FROM unnest(COALESCE(p_keys, ARRAY[]::TEXT[])) AS k
    WHERE NULLIF(TRIM(k), '') IS NOT NULL
    ORDER BY k
  );

  FOREACH v_key IN ARRAY v_keys
  LOOP
    PERFORM pg_advisory_xact_lock(hashtext('admin_recovery_lock:' || v_key));
  END LOOP;

  FOREACH v_key IN ARRAY v_keys
  LOOP
    SELECT fail_count, locked_until
    INTO v_row
    FROM public.admin_recovery_lockouts
    WHERE lock_key = v_key
    LIMIT 1;
    IF FOUND AND v_row.locked_until IS NOT NULL AND v_row.locked_until > v_now THEN
      v_already_locked := TRUE;
      v_max_count := GREATEST(v_max_count, COALESCE(v_row.fail_count, v_safe_max));
      IF v_max_until IS NULL OR v_row.locked_until > v_max_until THEN
        v_max_until := v_row.locked_until;
      END IF;
    END IF;
  END LOOP;

  IF v_already_locked THEN
    v_retry := GREATEST(1, CEIL(EXTRACT(EPOCH FROM (v_max_until - v_now)))::INTEGER);
    RETURN jsonb_build_object(
      'locked', TRUE,
      'already_locked', TRUE,
      'fail_count', v_max_count,
      'max_attempts', v_safe_max,
      'remaining_attempts', 0,
      'locked_until', v_max_until,
      'retry_after_seconds', v_retry,
      'should_notify_lockout', FALSE
    );
  END IF;

  FOREACH v_key IN ARRAY v_keys
  LOOP
    SELECT fail_count, locked_until, last_failed_at, lockout_notified_at
    INTO v_row
    FROM public.admin_recovery_lockouts
    WHERE lock_key = v_key
    LIMIT 1;

    v_prev_count := 0;
    IF FOUND THEN
      IF (v_row.locked_until IS NULL OR v_row.locked_until <= v_now)
         AND (v_row.last_failed_at IS NULL OR (v_row.last_failed_at + INTERVAL '30 minutes') > v_now) THEN
        IF v_row.locked_until IS NULL THEN
          v_prev_count := COALESCE(v_row.fail_count, 0);
        END IF;
      END IF;
    END IF;

    v_next_count := v_prev_count + 1;
    IF v_next_count >= v_safe_max THEN
      v_next_until := v_now + make_interval(secs => v_safe_secs);
      v_max_until := COALESCE(v_max_until, v_next_until);
      IF v_row.lockout_notified_at IS NULL OR v_row.lockout_notified_at < (v_now - make_interval(secs => v_safe_secs)) THEN
        v_should_notify := TRUE;
      END IF;
    ELSE
      v_next_until := NULL;
    END IF;

    v_max_count := GREATEST(v_max_count, v_next_count);

    INSERT INTO public.admin_recovery_lockouts (
      lock_key,
      admin_uid,
      fail_count,
      locked_until,
      last_failed_at,
      auto_unlock_logged,
      lockout_notified_at,
      updated_at
    )
    VALUES (
      v_key,
      p_admin_uid,
      v_next_count,
      v_next_until,
      v_now,
      FALSE,
      CASE WHEN v_next_until IS NOT NULL THEN v_now ELSE NULL END,
      v_now
    )
    ON CONFLICT (lock_key) DO UPDATE SET
      admin_uid = COALESCE(EXCLUDED.admin_uid, public.admin_recovery_lockouts.admin_uid),
      fail_count = EXCLUDED.fail_count,
      locked_until = EXCLUDED.locked_until,
      last_failed_at = EXCLUDED.last_failed_at,
      auto_unlock_logged = FALSE,
      lockout_notified_at = COALESCE(EXCLUDED.lockout_notified_at, public.admin_recovery_lockouts.lockout_notified_at),
      updated_at = v_now;
  END LOOP;

  IF v_max_count >= v_safe_max THEN
    IF NULLIF(TRIM(COALESCE(p_challenge_id, '')), '') IS NOT NULL THEN
      UPDATE public.admin_recovery_challenges
      SET status = 'locked',
          auth_token_hash = NULL,
          updated_at = v_now
      WHERE id = p_challenge_id
        AND status IN ('pending', 'verified');
    END IF;
    IF p_admin_uid IS NOT NULL THEN
      UPDATE public.admin_recovery_challenges
      SET status = 'locked',
          auth_token_hash = NULL,
          updated_at = v_now
      WHERE admin_uid = p_admin_uid
        AND status IN ('pending', 'verified');
    END IF;
    v_retry := v_safe_secs;
  END IF;

  RETURN jsonb_build_object(
    'locked', v_max_count >= v_safe_max,
    'already_locked', FALSE,
    'fail_count', v_max_count,
    'max_attempts', v_safe_max,
    'remaining_attempts', GREATEST(0, v_safe_max - v_max_count),
    'locked_until', v_max_until,
    'retry_after_seconds', v_retry,
    'should_notify_lockout', v_should_notify
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_recovery_mark_verified(
  p_challenge_id TEXT,
  p_admin_uid UUID,
  p_auth_token_hash TEXT,
  p_auth_ttl_seconds INTEGER,
  p_lock_keys TEXT[]
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_ch RECORD;
  v_lock_res JSONB;
  v_auth_until TIMESTAMPTZ;
  v_keys TEXT[];
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('admin_recovery_uid:' || p_admin_uid::TEXT));

  v_lock_res := public.admin_recovery_check_lockout(p_lock_keys);
  IF COALESCE((v_lock_res->>'locked')::BOOLEAN, FALSE) THEN
    RETURN jsonb_build_object(
      'ok', FALSE,
      'reason', 'LOCKED',
      'locked_until', v_lock_res->'locked_until',
      'retry_after_seconds', v_lock_res->'retry_after_seconds'
    );
  END IF;

  SELECT *
  INTO v_ch
  FROM public.admin_recovery_challenges
  WHERE id = p_challenge_id
    AND admin_uid = p_admin_uid
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'NOT_FOUND');
  END IF;

  IF v_ch.status <> 'pending' THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'INVALID_STATE', 'status', v_ch.status);
  END IF;

  IF v_ch.otp_expires_at <= v_now THEN
    UPDATE public.admin_recovery_challenges
    SET status = 'expired',
        updated_at = v_now
    WHERE id = p_challenge_id;
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'EXPIRED');
  END IF;

  v_auth_until := v_now + make_interval(secs => GREATEST(60, COALESCE(p_auth_ttl_seconds, 300)));

  UPDATE public.admin_recovery_challenges
  SET status = 'verified',
      auth_token_hash = p_auth_token_hash,
      auth_expires_at = v_auth_until,
      updated_at = v_now
  WHERE id = p_challenge_id;

  v_keys := ARRAY(
    SELECT DISTINCT k
    FROM unnest(COALESCE(p_lock_keys, ARRAY[]::TEXT[])) AS k
    WHERE NULLIF(TRIM(k), '') IS NOT NULL
  );
  IF array_length(v_keys, 1) > 0 THEN
    DELETE FROM public.admin_recovery_lockouts WHERE lock_key = ANY(v_keys);
  END IF;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'auth_expires_at', v_auth_until
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_recovery_consume_auth(
  p_challenge_id TEXT,
  p_auth_token_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_ch RECORD;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('admin_recovery_ch:' || COALESCE(p_challenge_id, '')));

  SELECT *
  INTO v_ch
  FROM public.admin_recovery_challenges
  WHERE id = p_challenge_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'NOT_FOUND');
  END IF;

  IF v_ch.status <> 'verified' THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'NOT_VERIFIED', 'status', v_ch.status);
  END IF;

  IF v_ch.auth_expires_at IS NULL OR v_ch.auth_expires_at <= v_now THEN
    UPDATE public.admin_recovery_challenges
    SET status = 'expired',
        auth_token_hash = NULL,
        updated_at = v_now
    WHERE id = p_challenge_id;
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'EXPIRED');
  END IF;

  IF v_ch.auth_token_hash IS NULL OR v_ch.auth_token_hash <> p_auth_token_hash THEN
    RETURN jsonb_build_object('ok', FALSE, 'reason', 'TOKEN_MISMATCH');
  END IF;

  UPDATE public.admin_recovery_challenges
  SET status = 'completed',
      auth_token_hash = NULL,
      updated_at = v_now
  WHERE id = p_challenge_id;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'admin_uid', v_ch.admin_uid,
    'email', v_ch.email
  );
END;
$$;

REVOKE ALL ON FUNCTION public.admin_recovery_consume_rate_limit(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_recovery_consume_rate_limit(TEXT, INTEGER, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.admin_recovery_check_lockout(TEXT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_recovery_check_lockout(TEXT[]) TO service_role;

REVOKE ALL ON FUNCTION public.admin_recovery_issue_challenge(TEXT, UUID, TEXT, TEXT, INTEGER, INTEGER, TEXT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_recovery_issue_challenge(TEXT, UUID, TEXT, TEXT, INTEGER, INTEGER, TEXT[]) TO service_role;

REVOKE ALL ON FUNCTION public.admin_recovery_record_otp_failure(TEXT[], UUID, TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_recovery_record_otp_failure(TEXT[], UUID, TEXT, INTEGER, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.admin_recovery_mark_verified(TEXT, UUID, TEXT, INTEGER, TEXT[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_recovery_mark_verified(TEXT, UUID, TEXT, INTEGER, TEXT[]) TO service_role;

REVOKE ALL ON FUNCTION public.admin_recovery_consume_auth(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_recovery_consume_auth(TEXT, TEXT) TO service_role;

-- ============================================================================
-- 13. MEDICAL CLAIM DATA RECONCILIATION STATE & PRE-CHANGE BACKUPS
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

-- ============================================================================
-- 14. MEDICINE / DRUG MANUAL REIMBURSEMENT APPROVALS
-- ============================================================================
ALTER TABLE public.bills
  ADD COLUMN IF NOT EXISTS cghs_matched_amount NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS medicine_allowed_amount NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS total_admissible_amount NUMERIC NOT NULL DEFAULT 0;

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

-- ============================================================================
-- 15. SELF-LEARNING MEDICAL DICTIONARY & LOCAL-FIRST OCR CONFIGURATION
-- ============================================================================
ALTER TABLE public.system_config
  ADD COLUMN IF NOT EXISTS ocr_mode TEXT NOT NULL DEFAULT 'local',
  ADD COLUMN IF NOT EXISTS ai_assistance_enabled BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS public.medical_synonyms (
  id TEXT PRIMARY KEY,
  original_description TEXT NOT NULL,
  normalized_description TEXT NOT NULL,
  cghs_procedure_name TEXT NOT NULL DEFAULT '',
  cghs_code TEXT NOT NULL DEFAULT '',
  item_category TEXT NOT NULL DEFAULT 'CGHS_PROCEDURE'
    CHECK (item_category IN (
      'CGHS_PROCEDURE',
      'CGHS',
      'MEDICINE',
      'VACCINE',
      'CONSUMABLE',
      'INCLUDED_IN_PACKAGE',
      'NON_ADMISSIBLE',
      'MANUAL_VERIFICATION',
      'BILL_ADJUSTMENT'
    )),
  verification_status TEXT NOT NULL DEFAULT 'approved'
    CHECK (verification_status IN ('approved', 'revoked')),
  approved_by TEXT NOT NULL DEFAULT 'admin',
  approval_timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_medical_synonyms_normalized
  ON public.medical_synonyms (normalized_description, verification_status);

CREATE INDEX IF NOT EXISTS idx_medical_synonyms_code
  ON public.medical_synonyms (cghs_code)
  WHERE verification_status = 'approved';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_medical_synonyms_updated_at') THEN
    CREATE TRIGGER trg_medical_synonyms_updated_at
      BEFORE UPDATE ON public.medical_synonyms
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
END $$;

ALTER TABLE public.medical_synonyms ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname='public' AND tablename='medical_synonyms' AND policyname='medical_synonyms_staff_select'
  ) THEN
    CREATE POLICY medical_synonyms_staff_select
      ON public.medical_synonyms
      FOR SELECT TO authenticated
      USING (
        EXISTS (
          SELECT 1 FROM public.profiles p
          WHERE p.id = auth.uid()
            AND p.status = 'active'
            AND p.role IN ('admin', 'user')
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname='public' AND tablename='medical_synonyms' AND policyname='medical_synonyms_staff_insert'
  ) THEN
    CREATE POLICY medical_synonyms_staff_insert
      ON public.medical_synonyms
      FOR INSERT TO authenticated
      WITH CHECK (
        EXISTS (
          SELECT 1 FROM public.profiles p
          WHERE p.id = auth.uid()
            AND p.status = 'active'
            AND p.role IN ('admin', 'user')
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname='public' AND tablename='medical_synonyms' AND policyname='medical_synonyms_staff_update'
  ) THEN
    CREATE POLICY medical_synonyms_staff_update
      ON public.medical_synonyms
      FOR UPDATE TO authenticated
      USING (
        EXISTS (
          SELECT 1 FROM public.profiles p
          WHERE p.id = auth.uid()
            AND p.status = 'active'
            AND p.role IN ('admin', 'user')
        )
      )
      WITH CHECK (
        EXISTS (
          SELECT 1 FROM public.profiles p
          WHERE p.id = auth.uid()
            AND p.status = 'active'
            AND p.role IN ('admin', 'user')
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname='public' AND tablename='medical_synonyms' AND policyname='medical_synonyms_admin_delete'
  ) THEN
    CREATE POLICY medical_synonyms_admin_delete
      ON public.medical_synonyms
      FOR DELETE TO authenticated
      USING (public.is_admin());
  END IF;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.medical_synonyms TO authenticated;
GRANT ALL ON public.medical_synonyms TO service_role;









