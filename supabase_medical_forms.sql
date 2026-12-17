-- ============================================================================
-- MEDICAL CLAIM FORMS & DOWNLOADS MIGRATION
-- Safe, idempotent migration for `public.medical_claim_forms` & Storage RLS.
-- - Private Supabase Storage bucket: `medical-claim-forms` (max 10 MB, PDF only)
-- - Metadata table: `public.medical_claim_forms`
-- - Strict Row Level Security:
--     * Public (`anon` / `authenticated`) can ONLY view published blank forms
--       and read storage objects linked to published forms.
--     * Unpublished forms remain strictly private.
--     * Only active Admin (`public.is_admin()`) can upload, replace, publish,
--       unpublish, or delete forms & files.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Metadata Table
CREATE TABLE IF NOT EXISTS public.medical_claim_forms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 2 AND 140),
  description TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  file_name TEXT NOT NULL CHECK (char_length(btrim(file_name)) BETWEEN 5 AND 180),
  storage_path TEXT NOT NULL UNIQUE,
  file_size_bytes INTEGER NOT NULL CHECK (file_size_bytes > 0 AND file_size_bytes <= 10485760),
  mime_type TEXT NOT NULL DEFAULT 'application/pdf' CHECK (mime_type = 'application/pdf'),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  download_count INTEGER NOT NULL DEFAULT 0 CHECK (download_count >= 0),
  display_order INTEGER NOT NULL DEFAULT 10 CHECK (display_order >= 0 AND display_order <= 9999),
  published_at TIMESTAMPTZ,
  created_by TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_medical_claim_forms_public
  ON public.medical_claim_forms (status, display_order ASC, published_at DESC, updated_at DESC);

-- Updated-at trigger (reuses public.set_updated_at() from base schema)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'set_updated_at')
     AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_medical_claim_forms_updated_at') THEN
    CREATE TRIGGER trg_medical_claim_forms_updated_at
      BEFORE UPDATE ON public.medical_claim_forms
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
END $$;

-- 2. Table Row Level Security & Least-Privilege Grants
ALTER TABLE public.medical_claim_forms ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS medical_claim_forms_public_read ON public.medical_claim_forms;
CREATE POLICY medical_claim_forms_public_read ON public.medical_claim_forms
  FOR SELECT TO anon, authenticated
  USING (status = 'published');

DROP POLICY IF EXISTS medical_claim_forms_admin_all ON public.medical_claim_forms;
CREATE POLICY medical_claim_forms_admin_all ON public.medical_claim_forms
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

REVOKE ALL ON public.medical_claim_forms FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id,
  title,
  description,
  file_name,
  file_size_bytes,
  version,
  download_count,
  display_order,
  published_at,
  updated_at
) ON public.medical_claim_forms TO anon, authenticated;
GRANT ALL ON public.medical_claim_forms TO service_role;

-- 3. Atomic Download Counter RPC (server service_role only)
CREATE OR REPLACE FUNCTION public.increment_medical_form_download(p_form_id UUID)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_next INTEGER;
BEGIN
  UPDATE public.medical_claim_forms
     SET download_count = download_count + 1
   WHERE id = p_form_id
     AND status = 'published'
  RETURNING download_count INTO v_next;

  RETURN COALESCE(v_next, 0);
END;
$$;

REVOKE ALL ON FUNCTION public.increment_medical_form_download(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.increment_medical_form_download(UUID) TO service_role;

-- 4. Private Storage Bucket (10 MB PDF max) & Strict Storage Object RLS
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'medical-claim-forms',
  'medical-claim-forms',
  FALSE,
  10485760,
  ARRAY['application/pdf']
)
ON CONFLICT (id) DO UPDATE SET
  public = FALSE,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

DROP POLICY IF EXISTS medical_claim_forms_storage_public_read ON storage.objects;
CREATE POLICY medical_claim_forms_storage_public_read ON storage.objects
  FOR SELECT TO anon, authenticated
  USING (
    bucket_id = 'medical-claim-forms'
    AND EXISTS (
      SELECT 1
        FROM public.medical_claim_forms f
       WHERE f.status = 'published'
         AND f.storage_path = storage.objects.name
    )
  );

DROP POLICY IF EXISTS medical_claim_forms_storage_admin_all ON storage.objects;
CREATE POLICY medical_claim_forms_storage_admin_all ON storage.objects
  FOR ALL TO authenticated
  USING (
    bucket_id = 'medical-claim-forms'
    AND public.is_admin()
  )
  WITH CHECK (
    bucket_id = 'medical-claim-forms'
    AND public.is_admin()
  );

-- Reload PostgREST schema cache immediately
SELECT pg_notify('pgrst', 'reload schema');
