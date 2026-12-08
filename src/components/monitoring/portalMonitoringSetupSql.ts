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
