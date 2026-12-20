-- ============================================================================
-- CISF MEDICAL CLAIM PORTAL — SELF-LEARNING MEDICAL DICTIONARY & OCR CONFIG
-- Safe, idempotent migration (run in Supabase SQL Editor)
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
    WHERE schemaname = 'public'
      AND tablename = 'medical_synonyms'
      AND policyname = 'medical_synonyms_staff_select'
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
    WHERE schemaname = 'public'
      AND tablename = 'medical_synonyms'
      AND policyname = 'medical_synonyms_staff_insert'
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
    WHERE schemaname = 'public'
      AND tablename = 'medical_synonyms'
      AND policyname = 'medical_synonyms_staff_update'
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
    WHERE schemaname = 'public'
      AND tablename = 'medical_synonyms'
      AND policyname = 'medical_synonyms_admin_delete'
  ) THEN
    CREATE POLICY medical_synonyms_admin_delete
      ON public.medical_synonyms
      FOR DELETE TO authenticated
      USING (public.is_admin());
  END IF;
END $$;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.medical_synonyms TO authenticated;
GRANT ALL ON public.medical_synonyms TO service_role;
