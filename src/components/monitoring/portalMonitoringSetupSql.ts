export const PORTAL_MONITORING_SETUP_SQL = String.raw`BEGIN;

-- ============================================================================
-- NON-DESTRUCTIVE MIGRATION: PORTAL USAGE & ACTIVITY MONITORING SYSTEM
-- Safe, idempotent migration wrapped in BEGIN ... COMMIT.
-- Creates dedicated analytics tables ('portal_access_logs',
-- 'portal_daily_analytics', 'portal_personnel_first_seen'), strict
-- Admin-only RLS policies, and 180-day IST retention/rollup functions
-- without modifying any existing tables, auth functions, or records.
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 1. Detailed Event Log Table (180-day rolling retention in Asia/Kolkata)
--    NEVER stores bank account numbers, last-4 digits, verification
--    credentials, or medical claim details.
CREATE TABLE IF NOT EXISTS public.portal_access_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type TEXT NOT NULL CHECK (event_type IN ('status_check', 'detail_view', 'verify_failed')),
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failed', 'blocked')),
  cisf_no TEXT NOT NULL DEFAULT '',
  personnel_rank TEXT NOT NULL DEFAULT '',
  personnel_name TEXT NOT NULL DEFAULT '',
  coy TEXT NOT NULL DEFAULT '',
  session_jti TEXT NOT NULL DEFAULT '',
  dedupe_key TEXT,
  device_type TEXT NOT NULL DEFAULT 'Desktop' CHECK (device_type IN ('Mobile', 'Desktop', 'Tablet', 'Other')),
  browser_family TEXT NOT NULL DEFAULT '',
  ist_date DATE NOT NULL DEFAULT ((NOW() AT TIME ZONE 'Asia/Kolkata')::date),
  ist_month TEXT NOT NULL DEFAULT to_char((NOW() AT TIME ZONE 'Asia/Kolkata'), 'YYYY-MM'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_portal_access_logs_dedupe_key
  ON public.portal_access_logs (dedupe_key)
  WHERE dedupe_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_portal_access_logs_created_at
  ON public.portal_access_logs (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_portal_access_logs_ist_date
  ON public.portal_access_logs (ist_date DESC, event_type, outcome);

CREATE INDEX IF NOT EXISTS idx_portal_access_logs_cisf_no
  ON public.portal_access_logs (cisf_no, created_at DESC)
  WHERE cisf_no <> '';

CREATE INDEX IF NOT EXISTS idx_portal_access_logs_coy
  ON public.portal_access_logs (coy, ist_date DESC)
  WHERE coy <> '';

-- 2. Anonymized Daily Aggregate Analytics Table (Retained Indefinitely)
CREATE TABLE IF NOT EXISTS public.portal_daily_analytics (
  ist_date DATE PRIMARY KEY,
  ist_month TEXT NOT NULL,
  total_status_checks INTEGER NOT NULL DEFAULT 0,
  unique_personnel_count INTEGER NOT NULL DEFAULT 0,
  first_time_users_count INTEGER NOT NULL DEFAULT 0,
  repeat_users_count INTEGER NOT NULL DEFAULT 0,
  detailed_claim_views INTEGER NOT NULL DEFAULT 0,
  failed_verifications INTEGER NOT NULL DEFAULT 0,
  blocked_attempts INTEGER NOT NULL DEFAULT 0,
  mobile_checks INTEGER NOT NULL DEFAULT 0,
  desktop_checks INTEGER NOT NULL DEFAULT 0,
  other_device_checks INTEGER NOT NULL DEFAULT 0,
  coy_breakdown JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_portal_daily_analytics_month
  ON public.portal_daily_analytics (ist_month DESC);

-- 3. Anonymized First-Seen IST Date Registry (Retained Indefinitely)
--    Stores only a one-way SHA-256 digest and earliest IST access date
--    so first-time vs repeat user counts stay accurate after 180-day pruning.
CREATE TABLE IF NOT EXISTS public.portal_personnel_first_seen (
  cisf_digest TEXT PRIMARY KEY,
  first_seen_ist_date DATE NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_portal_personnel_first_seen_date
  ON public.portal_personnel_first_seen (first_seen_ist_date);

-- 4. Strict Admin-Only Read RLS Policies (No client-side writes, no anon access)
ALTER TABLE public.portal_access_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portal_daily_analytics ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portal_personnel_first_seen ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS portal_access_logs_admin_select ON public.portal_access_logs;
CREATE POLICY portal_access_logs_admin_select ON public.portal_access_logs
  FOR SELECT TO authenticated
  USING (public.is_admin());

DROP POLICY IF EXISTS portal_daily_analytics_admin_select ON public.portal_daily_analytics;
CREATE POLICY portal_daily_analytics_admin_select ON public.portal_daily_analytics
  FOR SELECT TO authenticated
  USING (public.is_admin());

DROP POLICY IF EXISTS portal_personnel_first_seen_admin_select ON public.portal_personnel_first_seen;
CREATE POLICY portal_personnel_first_seen_admin_select ON public.portal_personnel_first_seen
  FOR SELECT TO authenticated
  USING (public.is_admin());

REVOKE ALL ON public.portal_access_logs FROM PUBLIC;
REVOKE ALL ON public.portal_access_logs FROM anon;
REVOKE ALL ON public.portal_access_logs FROM authenticated;
GRANT SELECT ON public.portal_access_logs TO authenticated;
GRANT ALL ON public.portal_access_logs TO service_role;

REVOKE ALL ON public.portal_daily_analytics FROM PUBLIC;
REVOKE ALL ON public.portal_daily_analytics FROM anon;
REVOKE ALL ON public.portal_daily_analytics FROM authenticated;
GRANT SELECT ON public.portal_daily_analytics TO authenticated;
GRANT ALL ON public.portal_daily_analytics TO service_role;

REVOKE ALL ON public.portal_personnel_first_seen FROM PUBLIC;
REVOKE ALL ON public.portal_personnel_first_seen FROM anon;
REVOKE ALL ON public.portal_personnel_first_seen FROM authenticated;
GRANT ALL ON public.portal_personnel_first_seen TO service_role;

-- 5. Server-Side Daily Rollup Function (Asia/Kolkata, Exact & Idempotent)
CREATE OR REPLACE FUNCTION public.refresh_portal_daily_analytics_for_date(p_ist_date DATE)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_month TEXT;
  v_raw_count INTEGER := 0;
  v_checks INTEGER := 0;
  v_unique INTEGER := 0;
  v_first_time INTEGER := 0;
  v_repeat INTEGER := 0;
  v_detail_views INTEGER := 0;
  v_failed INTEGER := 0;
  v_blocked INTEGER := 0;
  v_mobile INTEGER := 0;
  v_desktop INTEGER := 0;
  v_other INTEGER := 0;
  v_coy_json JSONB := '{}'::jsonb;
BEGIN
  IF p_ist_date IS NULL THEN
    RETURN;
  END IF;

  v_month := to_char(p_ist_date, 'YYYY-MM');

  -- Preserve archived historical totals if raw logs for this IST date were already pruned
  SELECT COUNT(*)
  INTO v_raw_count
  FROM public.portal_access_logs
  WHERE ist_date = p_ist_date;

  IF v_raw_count = 0 AND EXISTS (
    SELECT 1
    FROM public.portal_daily_analytics
    WHERE ist_date = p_ist_date
  ) THEN
    RETURN;
  END IF;

  -- Record earliest seen IST date (one-way SHA-256 digest, zero PII/credentials)
  INSERT INTO public.portal_personnel_first_seen (cisf_digest, first_seen_ist_date, updated_at)
  SELECT
    encode(sha256(convert_to(TRIM(cisf_no), 'UTF8')), 'hex'),
    MIN(ist_date),
    NOW()
  FROM public.portal_access_logs
  WHERE event_type = 'status_check'
    AND outcome = 'success'
    AND TRIM(cisf_no) <> ''
    AND ist_date <= p_ist_date
  GROUP BY encode(sha256(convert_to(TRIM(cisf_no), 'UTF8')), 'hex')
  ON CONFLICT (cisf_digest) DO UPDATE SET
    first_seen_ist_date = LEAST(public.portal_personnel_first_seen.first_seen_ist_date, EXCLUDED.first_seen_ist_date),
    updated_at = NOW();

  SELECT
    COUNT(*) FILTER (WHERE event_type = 'status_check' AND outcome = 'success'),
    COUNT(DISTINCT TRIM(cisf_no)) FILTER (WHERE event_type = 'status_check' AND outcome = 'success' AND TRIM(cisf_no) <> ''),
    COUNT(*) FILTER (WHERE event_type = 'detail_view' AND outcome = 'success'),
    COUNT(*) FILTER (WHERE event_type = 'verify_failed' AND outcome = 'failed'),
    COUNT(*) FILTER (WHERE event_type = 'verify_failed' AND outcome = 'blocked'),
    COUNT(*) FILTER (WHERE event_type = 'status_check' AND outcome = 'success' AND device_type = 'Mobile'),
    COUNT(*) FILTER (WHERE event_type = 'status_check' AND outcome = 'success' AND device_type = 'Desktop'),
    COUNT(*) FILTER (WHERE event_type = 'status_check' AND outcome = 'success' AND device_type IN ('Tablet', 'Other'))
  INTO
    v_checks,
    v_unique,
    v_detail_views,
    v_failed,
    v_blocked,
    v_mobile,
    v_desktop,
    v_other
  FROM public.portal_access_logs
  WHERE ist_date = p_ist_date;

  -- Classify first-time vs repeat users using both retained logs and archived first-seen registry
  SELECT
    COUNT(*) FILTER (
      WHERE COALESCE(fs.first_seen_ist_date, p_ist_date) >= p_ist_date
        AND NOT EXISTS (
          SELECT 1
          FROM public.portal_access_logs prev
          WHERE TRIM(prev.cisf_no) = today_users.cisf_no
            AND prev.event_type = 'status_check'
            AND prev.outcome = 'success'
            AND prev.ist_date < p_ist_date
        )
    ),
    COUNT(*) FILTER (
      WHERE COALESCE(fs.first_seen_ist_date, p_ist_date) < p_ist_date
        OR EXISTS (
          SELECT 1
          FROM public.portal_access_logs prev
          WHERE TRIM(prev.cisf_no) = today_users.cisf_no
            AND prev.event_type = 'status_check'
            AND prev.outcome = 'success'
            AND prev.ist_date < p_ist_date
        )
    )
  INTO v_first_time, v_repeat
  FROM (
    SELECT DISTINCT TRIM(cisf_no) AS cisf_no
    FROM public.portal_access_logs
    WHERE ist_date = p_ist_date
      AND event_type = 'status_check'
      AND outcome = 'success'
      AND TRIM(cisf_no) <> ''
  ) today_users
  LEFT JOIN public.portal_personnel_first_seen fs
    ON fs.cisf_digest = encode(sha256(convert_to(today_users.cisf_no, 'UTF8')), 'hex');

  SELECT COALESCE(
    jsonb_object_agg(
      coy_key,
      jsonb_build_object('checks', checks_cnt, 'unique', unique_cnt)
    ),
    '{}'::jsonb
  )
  INTO v_coy_json
  FROM (
    SELECT
      COALESCE(NULLIF(TRIM(coy), ''), 'Unassigned') AS coy_key,
      COUNT(*) AS checks_cnt,
      COUNT(DISTINCT TRIM(cisf_no)) FILTER (WHERE TRIM(cisf_no) <> '') AS unique_cnt
    FROM public.portal_access_logs
    WHERE ist_date = p_ist_date
      AND event_type = 'status_check'
      AND outcome = 'success'
    GROUP BY COALESCE(NULLIF(TRIM(coy), ''), 'Unassigned')
  ) coy_agg;

  INSERT INTO public.portal_daily_analytics (
    ist_date,
    ist_month,
    total_status_checks,
    unique_personnel_count,
    first_time_users_count,
    repeat_users_count,
    detailed_claim_views,
    failed_verifications,
    blocked_attempts,
    mobile_checks,
    desktop_checks,
    other_device_checks,
    coy_breakdown,
    updated_at
  )
  VALUES (
    p_ist_date,
    v_month,
    COALESCE(v_checks, 0),
    COALESCE(v_unique, 0),
    COALESCE(v_first_time, 0),
    COALESCE(v_repeat, 0),
    COALESCE(v_detail_views, 0),
    COALESCE(v_failed, 0),
    COALESCE(v_blocked, 0),
    COALESCE(v_mobile, 0),
    COALESCE(v_desktop, 0),
    COALESCE(v_other, 0),
    COALESCE(v_coy_json, '{}'::jsonb),
    NOW()
  )
  ON CONFLICT (ist_date) DO UPDATE SET
    ist_month = EXCLUDED.ist_month,
    total_status_checks = EXCLUDED.total_status_checks,
    unique_personnel_count = EXCLUDED.unique_personnel_count,
    first_time_users_count = EXCLUDED.first_time_users_count,
    repeat_users_count = EXCLUDED.repeat_users_count,
    detailed_claim_views = EXCLUDED.detailed_claim_views,
    failed_verifications = EXCLUDED.failed_verifications,
    blocked_attempts = EXCLUDED.blocked_attempts,
    mobile_checks = EXCLUDED.mobile_checks,
    desktop_checks = EXCLUDED.desktop_checks,
    other_device_checks = EXCLUDED.other_device_checks,
    coy_breakdown = EXCLUDED.coy_breakdown,
    updated_at = NOW();
END;
$$;

REVOKE ALL ON FUNCTION public.refresh_portal_daily_analytics_for_date(DATE) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.refresh_portal_daily_analytics_for_date(DATE) FROM anon;
REVOKE ALL ON FUNCTION public.refresh_portal_daily_analytics_for_date(DATE) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_portal_daily_analytics_for_date(DATE) TO service_role;

-- 6. 180-Day IST Retention & Rollup Function (Complete IST Days Only)
--    Defined only for server-side invocation; NOT executed or scheduled automatically.
CREATE OR REPLACE FUNCTION public.rollup_and_prune_portal_access_logs(
  p_retention_days INTEGER DEFAULT 180
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_today_ist DATE := (NOW() AT TIME ZONE 'Asia/Kolkata')::date;
  v_cutoff_ist_date DATE := v_today_ist - GREATEST(1, COALESCE(p_retention_days, 180));
  v_date DATE;
  v_rolled INTEGER := 0;
  v_pruned INTEGER := 0;
BEGIN
  -- Persist earliest-seen IST dates before rolling up and pruning old complete IST days
  INSERT INTO public.portal_personnel_first_seen (cisf_digest, first_seen_ist_date, updated_at)
  SELECT
    encode(sha256(convert_to(TRIM(cisf_no), 'UTF8')), 'hex'),
    MIN(ist_date),
    NOW()
  FROM public.portal_access_logs
  WHERE ist_date < v_cutoff_ist_date
    AND event_type = 'status_check'
    AND outcome = 'success'
    AND TRIM(cisf_no) <> ''
  GROUP BY encode(sha256(convert_to(TRIM(cisf_no), 'UTF8')), 'hex')
  ON CONFLICT (cisf_digest) DO UPDATE SET
    first_seen_ist_date = LEAST(public.portal_personnel_first_seen.first_seen_ist_date, EXCLUDED.first_seen_ist_date),
    updated_at = NOW();

  -- Roll up only complete IST calendar days older than the 180-day IST boundary
  FOR v_date IN
    SELECT DISTINCT ist_date
    FROM public.portal_access_logs
    WHERE ist_date < v_cutoff_ist_date
    ORDER BY ist_date ASC
  LOOP
    PERFORM public.refresh_portal_daily_analytics_for_date(v_date);
    v_rolled := v_rolled + 1;
  END LOOP;

  -- Prune strictly complete IST calendar days (never partial-day pruning)
  DELETE FROM public.portal_access_logs
  WHERE ist_date < v_cutoff_ist_date;
  GET DIAGNOSTICS v_pruned = ROW_COUNT;

  RETURN jsonb_build_object(
    'ok', TRUE,
    'cutoff_ist_date', v_cutoff_ist_date,
    'rolled_dates', v_rolled,
    'pruned_count', v_pruned
  );
END;
$$;

REVOKE ALL ON FUNCTION public.rollup_and_prune_portal_access_logs(INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.rollup_and_prune_portal_access_logs(INTEGER) FROM anon;
REVOKE ALL ON FUNCTION public.rollup_and_prune_portal_access_logs(INTEGER) FROM authenticated;
GRANT EXECUTE ON FUNCTION public.rollup_and_prune_portal_access_logs(INTEGER) TO service_role;

COMMIT;

-- Reload PostgREST schema cache immediately so API & RPC endpoints recognize new tables without delay
SELECT pg_notify('pgrst', 'reload schema');
`;

export const VISITOR_LOCATION_SETUP_SQL = String.raw`-- ============================================================================
-- PRIVACY-FRIENDLY VISITOR LOCATION ANALYTICS MIGRATION
-- Safe, idempotent migration for public.portal_visitor_locations.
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

SELECT pg_notify('pgrst', 'reload schema');
`;

