-- ============================================================================
-- CISF CGHS Medical Claim Portal
-- Administrator Three-Step Email OTP Recovery, Persistent Lockout,
-- Single-Use Recovery Authorization & Immediate Session Revocation Migration
-- Safe to run multiple times (idempotent)
-- ============================================================================

-- 1. Recovery Challenges (Server-managed exclusively via service_role)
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

-- 2. Persistent Lockouts (Account + IP/email keyed, survives refreshes & restarts)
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

-- 3. Persistent Rate Limits (Works across serverless instances & restarts)
CREATE TABLE IF NOT EXISTS public.admin_recovery_rate_limits (
  rate_key TEXT PRIMARY KEY,
  hit_count INTEGER NOT NULL DEFAULT 0,
  reset_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Immediate Session Revocations on Password Reset
CREATE TABLE IF NOT EXISTS public.admin_session_revocations (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  revoked_before TIMESTAMPTZ NOT NULL,
  allowed_session_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  reason TEXT NOT NULL DEFAULT 'ADMIN_PASSWORD_RESET',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Lock down RLS & Privileges strictly to service_role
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

-- Protect internal fallback namespace on user_work if used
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

-- 5. Atomic Rate Limit RPC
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

-- 6. Atomic Lockout Status Check & Automatic Expiry Unlock RPC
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
          -- 15-minute lockout has expired -> automatic unlock!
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

-- 7. Atomic Issue Challenge RPC (does NOT reset fail_count on resend)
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

-- 8. Atomic Record Incorrect OTP Attempt & Enforce 3-Attempt / 15-Minute Lockout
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

  -- Check if already locked first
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

-- 9. Atomic Mark Challenge Verified (Issues Single-Use Recovery Authorization)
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

-- 10. Atomic Consume Single-Use Recovery Authorization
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
