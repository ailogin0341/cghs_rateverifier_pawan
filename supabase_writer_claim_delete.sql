-- ============================================================================
-- NON-DESTRUCTIVE MIGRATION: SECURE PERMANENT CLAIM DELETION FOR UNIT STAFF
-- Allows active, approved Admin & Unit Users (never Writers) to permanently
-- delete individual unimported/unreconciled claims from Writer applications,
-- while strictly protecting imported/reconciled Master Register claims.
-- Safe to run multiple times (idempotent).
-- ============================================================================

-- 1. Ensure helper function public.is_active_unit_staff() exists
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

-- 2. Harden RLS on public.writer_claims so only active unit staff (never Writers)
--    have a DELETE policy, while keeping authenticated table DELETE privilege revoked
--    (all permanent deletions go through the atomic delete_writer_claim_item RPC).
DO $$
BEGIN
  DROP POLICY IF EXISTS writer_claims_delete_unit_staff ON public.writer_claims;
  CREATE POLICY writer_claims_delete_unit_staff
    ON public.writer_claims
    FOR DELETE TO authenticated
    USING (public.is_active_unit_staff());
END $$;

REVOKE DELETE ON public.writer_claims FROM PUBLIC, anon, authenticated;
GRANT DELETE ON public.writer_claims TO service_role;

-- 3. Update protection triggers so ONLY the transaction-local RPC flag
--    (cisf.allow_unimported_claim_delete = 'on', set strictly inside
--    delete_writer_claim_item after verifying non-imported/non-reconciled status)
--    can update/clean up unimported Accepted applications or pending export batches.
--    Confirmed export batches and confirmed imported claims remain 100% immutable.

CREATE OR REPLACE FUNCTION public.protect_writer_export_batches()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_allow_unimported_cleanup BOOLEAN :=
    COALESCE(current_setting('cisf.allow_unimported_claim_delete', true), '') = 'on';
BEGIN
  IF OLD.status = 'confirmed' THEN
    RAISE EXCEPTION 'Confirmed export batches are locked and cannot be modified or deleted.';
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

CREATE OR REPLACE FUNCTION public.protect_writer_exported_claims()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_allow_unimported_cleanup BOOLEAN :=
    COALESCE(current_setting('cisf.allow_unimported_claim_delete', true), '') = 'on';
BEGIN
  IF OLD.import_status = 'confirmed' THEN
    RAISE EXCEPTION 'Confirmed imported claims are locked and cannot be modified or deleted.';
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

-- 4. Atomic Transactional RPC: Permanently delete ONE individual forwarded claim item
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
  -- Strict authorization check (never allow anon or Writers)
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

  -- Serialize with Master Excel export / confirmation lock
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

  -- Check Master Register reconciliation & confirmed Master Excel import protection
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

  -- Authorize transaction-local cleanup of unimported/pending tracking & Accepted rows
  PERFORM set_config('cisf.allow_unimported_claim_delete', 'on', true);

  -- Clean up obsolete pending/dismissed reconciliation review candidates for this claim
  IF to_regclass('public.writer_claim_reconciliation_reviews') IS NOT NULL THEN
    DELETE FROM public.writer_claim_reconciliation_reviews rr
    WHERE rr.review_status IN ('pending_staff_confirmation', 'dismissed')
      AND (
        rr.claim_id = v_composite_claim_id
        OR (rr.application_id = v_app_id AND rr.item_id = v_item_id)
      );
  END IF;

  -- Clean up unconfirmed export tracking entries (if any) and adjust pending batch totals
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
