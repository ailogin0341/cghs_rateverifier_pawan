-- ============================================================================
-- PORTAL UPDATES & RELEASE ANNOUNCEMENTS MIGRATION
-- Safe, idempotent migration for `public.portal_updates`.
-- - Stores public portal feature/release announcements & Admin draft workflow
-- - Strict RLS + column-level grants:
--     * Public (`anon` / `authenticated`) can ONLY SELECT published, unexpired
--       public columns (id, title, category, priority, published_at, expires_at)
--     * Unpublished drafts, hidden updates, internal_notes, source_ref, and
--       staff metadata are NEVER accessible publicly
--     * Only active Admin (`public.is_admin()`) can manage all rows & columns
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS public.portal_updates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 4 AND 180),
  category TEXT NOT NULL DEFAULT 'Portal Feature' CHECK (
    category IN ('Portal Feature', 'Security', 'Performance', 'Service', 'UI Enhancement')
  ),
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'hidden')),
  priority INTEGER NOT NULL DEFAULT 10 CHECK (priority >= 0 AND priority <= 999),
  is_auto_draft BOOLEAN NOT NULL DEFAULT FALSE,
  source_ref TEXT NOT NULL DEFAULT '',
  internal_notes TEXT NOT NULL DEFAULT '',
  published_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_by TEXT NOT NULL DEFAULT '',
  approved_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_portal_updates_public_feed
  ON public.portal_updates (status, priority DESC, published_at DESC);

CREATE INDEX IF NOT EXISTS idx_portal_updates_expires_at
  ON public.portal_updates (expires_at)
  WHERE expires_at IS NOT NULL;

-- Prevent duplicate active/draft announcements (case-insensitive trimmed title)
CREATE UNIQUE INDEX IF NOT EXISTS idx_portal_updates_unique_active_title
  ON public.portal_updates (LOWER(BTRIM(title)))
  WHERE status IN ('draft', 'published');

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'trg_portal_updates_updated_at') THEN
    CREATE TRIGGER trg_portal_updates_updated_at
      BEFORE UPDATE ON public.portal_updates
      FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();
  END IF;
END $$;

-- Strict Row Level Security & Column-Level Least-Privilege Grants
ALTER TABLE public.portal_updates ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS portal_updates_public_read ON public.portal_updates;
CREATE POLICY portal_updates_public_read ON public.portal_updates
  FOR SELECT TO anon, authenticated
  USING (
    status = 'published'
    AND published_at IS NOT NULL
    AND published_at <= NOW()
    AND (expires_at IS NULL OR expires_at > NOW())
  );

DROP POLICY IF EXISTS portal_updates_admin_all ON public.portal_updates;
CREATE POLICY portal_updates_admin_all ON public.portal_updates
  FOR ALL TO authenticated
  USING (public.is_admin())
  WITH CHECK (public.is_admin());

REVOKE ALL ON public.portal_updates FROM PUBLIC;
REVOKE ALL ON public.portal_updates FROM anon;
REVOKE ALL ON public.portal_updates FROM authenticated;

GRANT SELECT (id, title, category, priority, published_at, expires_at)
  ON public.portal_updates TO anon, authenticated;
GRANT ALL ON public.portal_updates TO service_role;

-- Reload PostgREST schema cache immediately
SELECT pg_notify('pgrst', 'reload schema');
