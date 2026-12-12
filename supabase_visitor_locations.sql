-- ============================================================================
-- PRIVACY-FRIENDLY VISITOR LOCATION ANALYTICS MIGRATION
-- Safe, idempotent migration for `public.portal_visitor_locations`.
-- - Stores ONLY: id, city, state, country, device_type, visited_at
-- - Never stores IP addresses, exact coordinates, CISF numbers, bank
--   accounts, personal identities, or browser fingerprints
-- - Strict Admin-only SELECT RLS using existing public.is_admin()
-- - Automatic permanent deletion of records > 120 hours via pg_cron (* * * * *)
-- - Zero archiving, exporting, or copying of expired records
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_cron;

-- 1. Dedicated Privacy-Friendly Visitor Location Table (Strictly 6 Columns)
CREATE TABLE IF NOT EXISTS public.portal_visitor_locations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  city TEXT NOT NULL DEFAULT 'Unknown Location',
  state TEXT NOT NULL DEFAULT 'Unknown Location',
  country TEXT NOT NULL DEFAULT 'Unknown Location',
  device_type TEXT NOT NULL DEFAULT 'Desktop' CHECK (device_type IN ('Mobile', 'Desktop', 'Tablet', 'Other')),
  visited_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_portal_visitor_locations_visited_at
  ON public.portal_visitor_locations (visited_at DESC);

-- 2. Strict Admin-Only RLS & Least-Privilege Grants
ALTER TABLE public.portal_visitor_locations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS portal_visitor_locations_admin_select ON public.portal_visitor_locations;
CREATE POLICY portal_visitor_locations_admin_select ON public.portal_visitor_locations
  FOR SELECT TO authenticated
  USING (public.is_admin());

REVOKE ALL ON public.portal_visitor_locations FROM PUBLIC;
REVOKE ALL ON public.portal_visitor_locations FROM anon;
REVOKE ALL ON public.portal_visitor_locations FROM authenticated;
GRANT SELECT ON public.portal_visitor_locations TO authenticated;
GRANT ALL ON public.portal_visitor_locations TO service_role;

-- 3. Permanent 120-Hour Cleanup Scheduling via pg_cron (Every Minute)
--    Permanently deletes expired records without archiving or copying.
DO $$
DECLARE
  v_job_id BIGINT;
BEGIN
  FOR v_job_id IN
    SELECT jobid
    FROM cron.job
    WHERE jobname = 'cleanup-portal-visitor-locations-120h'
  LOOP
    PERFORM cron.unschedule(v_job_id);
  END LOOP;

  PERFORM cron.schedule(
    'cleanup-portal-visitor-locations-120h',
    '* * * * *',
    $cron$DELETE FROM public.portal_visitor_locations WHERE visited_at < (NOW() - INTERVAL '120 hours');$cron$
  );
END $$;

-- 4. Server-Only Setup & pg_cron Verification RPC (service_role only)
CREATE OR REPLACE FUNCTION public.verify_portal_visitor_locations_setup()
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_table_exists BOOLEAN := FALSE;
  v_rls_enabled BOOLEAN := FALSE;
  v_policy_exists BOOLEAN := FALSE;
  v_pg_cron_installed BOOLEAN := FALSE;
  v_cron_configured BOOLEAN := FALSE;
  v_cron_active BOOLEAN := FALSE;
  v_cron_schedule TEXT := NULL;
  v_cron_command TEXT := NULL;
  v_last_status TEXT := NULL;
  v_last_run_at TIMESTAMPTZ := NULL;
  v_job_id BIGINT := NULL;
BEGIN
  v_table_exists := (to_regclass('public.portal_visitor_locations') IS NOT NULL);

  IF v_table_exists THEN
    SELECT c.relrowsecurity
    INTO v_rls_enabled
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'portal_visitor_locations';

    SELECT EXISTS (
      SELECT 1
      FROM pg_policies p
      WHERE p.schemaname = 'public'
        AND p.tablename = 'portal_visitor_locations'
        AND p.policyname = 'portal_visitor_locations_admin_select'
    )
    INTO v_policy_exists;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM pg_extension WHERE extname = 'pg_cron'
  )
  INTO v_pg_cron_installed;

  IF v_pg_cron_installed AND to_regclass('cron.job') IS NOT NULL THEN
    BEGIN
      SELECT j.jobid, j.schedule, j.command, j.active
      INTO v_job_id, v_cron_schedule, v_cron_command, v_cron_active
      FROM cron.job j
      WHERE j.jobname = 'cleanup-portal-visitor-locations-120h'
      ORDER BY j.jobid DESC
      LIMIT 1;

      v_cron_configured := (v_job_id IS NOT NULL);

      IF v_job_id IS NOT NULL AND to_regclass('cron.job_run_details') IS NOT NULL THEN
        SELECT d.status, d.end_time
        INTO v_last_status, v_last_run_at
        FROM cron.job_run_details d
        WHERE d.jobid = v_job_id
        ORDER BY d.start_time DESC
        LIMIT 1;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_cron_configured := FALSE;
      v_cron_active := FALSE;
    END;
  END IF;

  RETURN jsonb_build_object(
    'tableExists', COALESCE(v_table_exists, FALSE),
    'rlsEnabled', COALESCE(v_rls_enabled, FALSE),
    'adminSelectPolicyExists', COALESCE(v_policy_exists, FALSE),
    'pgCronInstalled', COALESCE(v_pg_cron_installed, FALSE),
    'cronJobConfigured', COALESCE(v_cron_configured, FALSE),
    'cronJobActive', COALESCE(v_cron_active, FALSE),
    'cronJobName', 'cleanup-portal-visitor-locations-120h',
    'cronSchedule', v_cron_schedule,
    'cronCommand', v_cron_command,
    'cronLastRunStatus', v_last_status,
    'cronLastRunAt', v_last_run_at
  );
END;
$$;

REVOKE ALL ON FUNCTION public.verify_portal_visitor_locations_setup() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.verify_portal_visitor_locations_setup() FROM anon;
REVOKE ALL ON FUNCTION public.verify_portal_visitor_locations_setup() FROM authenticated;
GRANT EXECUTE ON FUNCTION public.verify_portal_visitor_locations_setup() TO service_role;

-- Reload PostgREST schema cache immediately
SELECT pg_notify('pgrst', 'reload schema');

-- Verification query you can also run manually in Supabase SQL Editor:
-- SELECT jobid, jobname, schedule, command, active FROM cron.job WHERE jobname = 'cleanup-portal-visitor-locations-120h';
