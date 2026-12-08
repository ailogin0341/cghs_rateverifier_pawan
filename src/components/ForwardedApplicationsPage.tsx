import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  FileSpreadsheet,
  GitCompareArrows,
  History,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import {
  User,
  WriterClaimItem,
  WriterClaimStatus,
  WriterClaimSubmission,
  WriterExcelExportBatch,
  WriterExcelExportSummary,
  WriterReconciliationReviewItem,
  WriterReconciliationSnapshotResponse,
  WriterReconciliationSummaryCounters,
  WriterReconciliationUncertaintyReason,
} from '../types/cghs';
import { inr } from '../utils/calculations';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';
import {
  ConsolidatedForwardedClaimsTable,
  ConsolidatedStatusFilter,
  ForwardedApplicationDetailsModal,
} from './ConsolidatedForwardedClaimsTable';
import {
  getApplicationClaimItems,
  getApplicationGrandTotal,
  getApplicationTotalClaims,
  notifyWriterClaimsUpdated,
  readLocalWriterClaims,
  writeLocalWriterClaims,
} from './WriterDashboardPage';

function triggerXlsxBlobDownload(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function dedupeForwardedClaims(rows: WriterClaimSubmission[]): WriterClaimSubmission[] {
  const byId = new Map<string, WriterClaimSubmission>();
  for (const row of rows) {
    if (!row || !row.id || row.status === 'Received') continue;
    const prev = byId.get(row.id);
    if (!prev) {
      byId.set(row.id, row);
      continue;
    }
    const prevTime = new Date(prev.updatedAt || prev.forwardedAt || prev.createdAt || 0).getTime();
    const nextTime = new Date(row.updatedAt || row.forwardedAt || row.createdAt || 0).getTime();
    if (nextTime >= prevTime) {
      byId.set(row.id, row);
    }
  }
  return Array.from(byId.values()).sort((a, b) => {
    const aTime = new Date(a.forwardedAt || a.updatedAt || a.createdAt || 0).getTime();
    const bTime = new Date(b.forwardedAt || b.updatedAt || b.createdAt || 0).getTime();
    return bTime - aTime;
  });
}

function formatTimestamp(raw?: string | null): string {
  if (!raw) return '—';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return raw;
  return dt.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

interface ForwardedApplicationsPageProps {
  currentUser: User;
  claims: WriterClaimSubmission[];
  loading: boolean;
  supabaseEnabled: boolean;
  sbFetch: (url: string, init?: RequestInit) => Promise<Response>;
  initialStatusFilter?: ConsolidatedStatusFilter;
  statusFilterTrigger?: number;
  onRefresh: () => Promise<void>;
  onClaimUpdated: (claim: WriterClaimSubmission) => void;
  onClaimDeleted: (applicationId: string, updatedClaim: WriterClaimSubmission | null) => void;
  onLogAudit: (action: string, details: string) => void;
  onToast: (msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}

function formatUncertaintyReason(reason: WriterReconciliationUncertaintyReason): string {
  switch (reason) {
    case 'hospital_missing_in_master':
      return 'Hospital missing in Master Excel';
    case 'multiple_master_candidates':
      return 'Multiple Master Register matches';
    case 'multiple_writer_candidates':
      return 'Multiple Writer claim matches';
    case 'both_sides_ambiguous':
      return 'Multiple Writer & Master matches';
    case 'historical_record_updated':
      return 'Historical Master record updated';
    default:
      return 'Staff review required';
  }
}

export function ForwardedApplicationsPage({
  currentUser,
  claims,
  loading,
  supabaseEnabled,
  sbFetch,
  initialStatusFilter,
  statusFilterTrigger,
  onRefresh,
  onClaimUpdated,
  onClaimDeleted,
  onLogAudit,
  onToast,
}: ForwardedApplicationsPageProps) {
  const [detailClaim, setDetailClaim] = useState<WriterClaimSubmission | null>(null);
  const [reviewTarget, setReviewTarget] = useState<{
    claim: WriterClaimSubmission;
    nextStatus: WriterClaimStatus;
  } | null>(null);
  const [unitReviewNote, setUnitReviewNote] = useState('');
  const [updatingClaim, setUpdatingClaim] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<{
    claim: WriterClaimSubmission;
    item: WriterClaimItem;
  } | null>(null);
  const [deleteReason, setDeleteReason] = useState('');
  const [deleteConfirmed, setDeleteConfirmed] = useState(false);
  const [deletingClaim, setDeletingClaim] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const canDeleteClaim =
    (currentUser.role === 'admin' || currentUser.role === 'user') &&
    currentUser.status === 'active';

  // Master Excel Export state (Accepted Claims)
  const [exportSummary, setExportSummary] = useState<WriterExcelExportSummary>({
    totalAccepted: 0,
    alreadyImported: 0,
    newPendingImport: 0,
    unexportedReadyCount: 0,
    unexportedReadyAmount: 0,
  });
  const [activeUnconfirmedBatch, setActiveUnconfirmedBatch] =
    useState<WriterExcelExportBatch | null>(null);
  const [exportHistory, setExportHistory] = useState<WriterExcelExportBatch[]>([]);
  const [exportLoading, setExportLoading] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportActionBusy, setExportActionBusy] = useState<string | null>(null);
  const [confirmImportBatch, setConfirmImportBatch] =
    useState<WriterExcelExportBatch | null>(null);
  const [showExportHistory, setShowExportHistory] = useState(false);
  const exportInflightRef = useRef(false);

  // Unified Reconciliation & Dynamic Summary Counters
  const [reconSummary, setReconSummary] = useState<WriterReconciliationSummaryCounters | null>(
    null
  );
  const [pendingReviews, setPendingReviews] = useState<WriterReconciliationReviewItem[]>([]);
  const [reconBusy, setReconBusy] = useState<string | null>(null);

  const normalizedClaims = useMemo(() => dedupeForwardedClaims(claims), [claims]);

  const loadExportSummary = useCallback(
    async (silent = false) => {
      if (!supabaseEnabled) {
        setExportSummary({
          totalAccepted: 0,
          alreadyImported: 0,
          newPendingImport: 0,
          unexportedReadyCount: 0,
          unexportedReadyAmount: 0,
        });
        setActiveUnconfirmedBatch(null);
        setExportHistory([]);
        setExportError(
          'Supabase database connection is required for Master Excel export and import confirmation tracking.'
        );
        return;
      }

      if (!silent) setExportLoading(true);
      try {
        const resp = await sbFetch('/api/writer/claims/export-summary');
        const { data, rawText, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          summary?: WriterExcelExportSummary;
          activeUnconfirmedBatch?: WriterExcelExportBatch | null;
          history?: WriterExcelExportBatch[];
          error?: string;
        }>(resp);
        if (!resp.ok || !isJson || !data?.summary) {
          const msg = extractSafeApiError(
            resp,
            data,
            rawText,
            'Unable to load Master Excel export status from Supabase.'
          );
          setExportError(msg);
          if (!silent) onToast(msg, 'error');
          return;
        }
        setExportError(null);
        setExportSummary(data.summary);
        setActiveUnconfirmedBatch(data.activeUnconfirmedBatch || null);
        setExportHistory(Array.isArray(data.history) ? data.history : []);
      } catch {
        const msg = 'Unable to connect to Supabase to load Master Excel export tracking.';
        setExportError(msg);
        if (!silent) onToast(msg, 'error');
      } finally {
        if (!silent) setExportLoading(false);
      }
    },
    [supabaseEnabled, sbFetch, onToast]
  );

  const loadReconciliationSummary = useCallback(async () => {
    if (!supabaseEnabled) {
      setReconSummary(null);
      setPendingReviews([]);
      return;
    }
    try {
      const resp = await sbFetch('/api/writer/claims/reconciliation-summary', {
        cache: 'no-store',
      });
      const { data, isJson } = await safeParseJsonResponse<
        WriterReconciliationSnapshotResponse & { error?: string }
      >(resp);
      if (resp.ok && isJson && data?.ok && data.summary) {
        setReconSummary(data.summary);
        setPendingReviews(Array.isArray(data.pendingReviews) ? data.pendingReviews : []);
      }
    } catch {
      // ignore transient error
    }
  }, [supabaseEnabled, sbFetch]);

  useEffect(() => {
    void loadExportSummary(true);
    void loadReconciliationSummary();
  }, [loadExportSummary, loadReconciliationSummary]);

  const handleRunAutoReconcile = async () => {
    if (!supabaseEnabled || reconBusy) return;
    setReconBusy('run');
    try {
      const resp = await sbFetch('/api/writer/claims/reconcile/run', { method: 'POST' });
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        autoReconciledCount?: number;
        queuedForConfirmationCount?: number;
        error?: string;
      }>(resp);
      if (!resp.ok || !isJson || !data?.ok) {
        onToast(
          extractSafeApiError(resp, data, rawText, 'Unable to run Writer reconciliation.'),
          'error'
        );
        return;
      }
      const autoCount = Number(data.autoReconciledCount) || 0;
      const queuedCount = Number(data.queuedForConfirmationCount) || 0;
      await loadReconciliationSummary();
      onToast(
        autoCount > 0 || queuedCount > 0
          ? `Reconciliation complete: ${autoCount} auto-matched, ${queuedCount} queued for confirmation.`
          : 'Reconciliation check complete: no new matches found.',
        'success'
      );
    } catch {
      onToast('Network error while running reconciliation.', 'error');
    } finally {
      setReconBusy(null);
    }
  };

  const handleResolveReconciliationReview = async (
    reviewId: string,
    decision: 'confirm' | 'dismiss'
  ) => {
    if (!supabaseEnabled || reconBusy) return;
    setReconBusy(reviewId);
    try {
      const resp = await sbFetch(
        `/api/writer/claims/reconciliation-reviews/${encodeURIComponent(reviewId)}/resolve`,
        {
          method: 'POST',
          body: JSON.stringify({ decision }),
        }
      );
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        error?: string;
      }>(resp);
      if (!resp.ok || !isJson || !data?.ok) {
        onToast(
          extractSafeApiError(resp, data, rawText, 'Unable to resolve reconciliation item.'),
          'error'
        );
        return;
      }
      onLogAudit(
        decision === 'confirm'
          ? 'WRITER_RECONCILIATION_CONFIRM'
          : 'WRITER_RECONCILIATION_DISMISS',
        `${decision === 'confirm' ? 'Confirmed' : 'Dismissed'} reconciliation candidate ${reviewId}`
      );
      await loadReconciliationSummary();
      onToast(
        decision === 'confirm'
          ? 'Match confirmed and reconciled with Master Register.'
          : 'Candidate match dismissed.',
        'success'
      );
    } catch {
      onToast('Network error while resolving reconciliation item.', 'error');
    } finally {
      setReconBusy(null);
    }
  };

  const downloadServerBatchExcel = async (batch: WriterExcelExportBatch) => {
    const dlResp = await sbFetch(
      `/api/writer/claims/export-batches/${encodeURIComponent(batch.id)}/download`
    );
    if (!dlResp.ok) {
      const { data, rawText } = await safeParseJsonResponse<{ error?: string }>(dlResp);
      onToast(
        extractSafeApiError(dlResp, data, rawText, 'Unable to download Excel file for this batch.'),
        'error'
      );
      return false;
    }
    const blob = await dlResp.blob();
    const safeCode = batch.batchCode.replace(/[^a-zA-Z0-9_-]/g, '') || batch.id;
    triggerXlsxBlobDownload(blob, `cisf-accepted-claims-${safeCode}.xlsx`);
    return true;
  };

  const handleDownloadNewClaimsExcel = async () => {
    if (exportInflightRef.current || exportActionBusy) return;
    if (!supabaseEnabled) {
      const msg =
        'Supabase database connection is required for Master Excel export and import confirmation tracking.';
      setExportError(msg);
      onToast(msg, 'error');
      return;
    }
    if (activeUnconfirmedBatch) {
      onToast(
        `Batch ${activeUnconfirmedBatch.batchCode} is still unconfirmed. Download it again or confirm its import before starting a new batch.`,
        'warning'
      );
      return;
    }
    if (exportSummary.unexportedReadyCount === 0) {
      onToast('No new claims pending for import.', 'info');
      return;
    }

    exportInflightRef.current = true;
    setExportActionBusy('create');
    try {
      const resp = await sbFetch('/api/writer/claims/export-batch', { method: 'POST' });
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        batch?: WriterExcelExportBatch;
        summary?: WriterExcelExportSummary;
        activeUnconfirmedBatch?: WriterExcelExportBatch | null;
        history?: WriterExcelExportBatch[];
        error?: string;
      }>(resp);

      if (!resp.ok || !isJson || !data?.batch) {
        const msg = extractSafeApiError(
          resp,
          data,
          rawText,
          'Database persistence failed while creating Master Excel export batch.'
        );
        if (data?.summary) setExportSummary(data.summary);
        if (data?.activeUnconfirmedBatch !== undefined) {
          setActiveUnconfirmedBatch(data.activeUnconfirmedBatch);
        }
        if (Array.isArray(data?.history)) setExportHistory(data.history);
        if (resp.status >= 500) {
          setExportError(msg);
        } else {
          setExportError(null);
        }
        onToast(msg, resp.status === 409 ? 'warning' : 'error');
        return;
      }

      setExportError(null);
      if (data.summary) setExportSummary(data.summary);
      setActiveUnconfirmedBatch(data.activeUnconfirmedBatch || data.batch);
      if (Array.isArray(data.history)) setExportHistory(data.history);

      const downloaded = await downloadServerBatchExcel(data.batch);
      if (downloaded) {
        onLogAudit(
          'WRITER_EXCEL_EXPORT_BATCH',
          `Downloaded batch ${data.batch.batchCode} (${data.batch.recordCount} accepted claim(s), ${inr(data.batch.totalAmount)})`
        );
        onToast(
          `Downloaded ${data.batch.recordCount} accepted claim(s) in ${data.batch.batchCode}. After pasting & saving in Master Excel, click "Confirm Imported to Master Excel".`,
          'success'
        );
      }
    } catch {
      const msg = 'Network error while preparing Master Excel export batch in Supabase.';
      setExportError(msg);
      onToast(msg, 'error');
    } finally {
      exportInflightRef.current = false;
      setExportActionBusy(null);
    }
  };

  const handleRedownloadBatch = async (batch: WriterExcelExportBatch) => {
    if (exportInflightRef.current || exportActionBusy) return;
    if (!supabaseEnabled) {
      onToast(
        'Supabase database connection is required to re-download Master Excel batches.',
        'error'
      );
      return;
    }
    if (batch.status !== 'pending_confirmation') {
      onToast('Only unconfirmed batches can be downloaded again.', 'warning');
      return;
    }

    exportInflightRef.current = true;
    setExportActionBusy(`dl:${batch.id}`);
    try {
      const downloaded = await downloadServerBatchExcel(batch);
      if (downloaded) {
        onLogAudit('WRITER_EXCEL_DOWNLOAD', `Re-downloaded unconfirmed batch ${batch.batchCode}`);
        onToast(`Re-downloaded ${batch.batchCode} (${batch.recordCount} claim(s)).`, 'success');
      }
    } catch {
      onToast('Network error while re-downloading Excel batch from Supabase.', 'error');
    } finally {
      exportInflightRef.current = false;
      setExportActionBusy(null);
    }
  };

  const handleConfirmBatchImported = async () => {
    if (!confirmImportBatch || exportInflightRef.current || exportActionBusy) return;
    if (!supabaseEnabled) {
      onToast(
        'Supabase database connection is required to confirm Master Excel import.',
        'error'
      );
      return;
    }
    const targetBatch = confirmImportBatch;
    exportInflightRef.current = true;
    setExportActionBusy(`confirm:${targetBatch.id}`);
    try {
      const resp = await sbFetch(
        `/api/writer/claims/export-batches/${encodeURIComponent(targetBatch.id)}/confirm`,
        { method: 'POST' }
      );
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        batch?: WriterExcelExportBatch;
        summary?: WriterExcelExportSummary;
        activeUnconfirmedBatch?: WriterExcelExportBatch | null;
        history?: WriterExcelExportBatch[];
        error?: string;
      }>(resp);

      if (!resp.ok || !isJson || !data?.ok) {
        const msg = extractSafeApiError(
          resp,
          data,
          rawText,
          'Database persistence failed while confirming Master Excel import.'
        );
        if (resp.status >= 500) {
          setExportError(msg);
        }
        onToast(msg, 'error');
        return;
      }

      setExportError(null);
      if (data.summary) setExportSummary(data.summary);
      setActiveUnconfirmedBatch(data.activeUnconfirmedBatch || null);
      if (Array.isArray(data.history)) setExportHistory(data.history);
      setConfirmImportBatch(null);
      onLogAudit(
        'WRITER_EXCEL_IMPORT_CONFIRMED',
        `Confirmed Master Excel import for batch ${targetBatch.batchCode} (${targetBatch.recordCount} claim(s))`
      );
      onToast(
        `Batch ${targetBatch.batchCode} (${targetBatch.recordCount} claim(s)) marked as imported into Master Excel.`,
        'success'
      );
    } catch {
      const msg = 'Network error while confirming Master Excel import in Supabase.';
      setExportError(msg);
      onToast(msg, 'error');
    } finally {
      exportInflightRef.current = false;
      setExportActionBusy(null);
    }
  };

  const counts = useMemo(() => {
    const forwardedOnly = normalizedClaims.filter((c) => c.status === 'Forwarded').length;
    const underReview = normalizedClaims.filter((c) => c.status === 'Under Review').length;
    const accepted = normalizedClaims.filter((c) => c.status === 'Accepted').length;
    const returned = normalizedClaims.filter((c) => c.status === 'Returned').length;

    let totalClaims = 0;
    let acceptedClaimsCount = 0;
    let pendingVerificationClaimsCount = 0;
    let returnedClaimsCount = 0;
    const uniquePersonnel = new Set<string>();
    for (const app of normalizedClaims) {
      const items = getApplicationClaimItems(app);
      for (const it of items) {
        totalClaims += 1;
        if (it.cisfNo) uniquePersonnel.add(it.cisfNo);
        if (app.status === 'Accepted') acceptedClaimsCount += 1;
        else if (app.status === 'Returned') returnedClaimsCount += 1;
        else pendingVerificationClaimsCount += 1;
      }
    }

    return {
      total: normalizedClaims.length,
      pending: forwardedOnly + underReview,
      forwardedOnly,
      underReview,
      accepted,
      returned,
      totalClaims,
      acceptedClaimsCount,
      pendingVerificationClaimsCount,
      returnedClaimsCount,
      uniquePersonnelForwarded: uniquePersonnel.size,
    };
  }, [normalizedClaims]);

  const handleConfirmReview = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reviewTarget || updatingClaim) return;
    const { claim, nextStatus } = reviewTarget;
    const note = unitReviewNote.trim();
    const nowIso = new Date().toISOString();
    setUpdatingClaim(true);
    try {
      if (!supabaseEnabled) {
        const all = readLocalWriterClaims();
        const updated: WriterClaimSubmission = {
          ...claim,
          status: nextStatus,
          reviewedBy: currentUser.username,
          reviewedAt: nowIso,
          unitRemarks: note || claim.unitRemarks,
          updatedAt: nowIso,
          statusHistory: [
            ...(claim.statusHistory || []),
            {
              status: nextStatus,
              by: currentUser.username,
              at: nowIso,
              remarks: note || `Marked ${nextStatus} by Unit Administration`,
            },
          ],
        };
        writeLocalWriterClaims(all.map((c) => (c.id === claim.id ? updated : c)));
        onClaimUpdated(updated);
        if (detailClaim?.id === updated.id) {
          setDetailClaim(updated);
        }
        notifyWriterClaimsUpdated();
        onLogAudit(
          'WRITER_CLAIM_REVIEW',
          `Marked application ${claim.billNo || claim.id} as ${nextStatus}`
        );
        onToast(`Application ${claim.billNo || claim.id} marked ${nextStatus}.`, 'success');
        setReviewTarget(null);
        setUnitReviewNote('');
        return;
      }

      const resp = await sbFetch(`/api/writer/claims/${encodeURIComponent(claim.id)}`, {
        method: 'PUT',
        body: JSON.stringify({
          status: nextStatus,
          unitRemarks: note,
        }),
      });
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        claim?: WriterClaimSubmission;
        error?: string;
      }>(resp);
      if (!resp.ok || !isJson || !data?.claim) {
        onToast(
          extractSafeApiError(resp, data, rawText, 'Unable to update forwarded application status.'),
          'error'
        );
        return;
      }

      onClaimUpdated(data.claim);
      if (detailClaim?.id === data.claim.id) {
        setDetailClaim(data.claim);
      }
      notifyWriterClaimsUpdated();
      if (nextStatus === 'Accepted' || nextStatus === 'Returned') {
        void loadExportSummary(true);
      }
      void loadReconciliationSummary();
      onLogAudit(
        'WRITER_CLAIM_REVIEW',
        `Marked application ${claim.billNo || claim.id} as ${nextStatus}`
      );
      onToast(`Application ${claim.billNo || claim.id} marked ${nextStatus}.`, 'success');
      setReviewTarget(null);
      setUnitReviewNote('');
    } catch {
      onToast('Network error while updating forwarded application.', 'error');
    } finally {
      setUpdatingClaim(false);
    }
  };

  const handleOpenDeleteModal = (claim: WriterClaimSubmission, item: WriterClaimItem) => {
    if (!canDeleteClaim) return;
    setDeleteTarget({ claim, item });
    setDeleteReason('');
    setDeleteConfirmed(false);
    setDeleteError(null);
  };

  const handleCloseDeleteModal = () => {
    if (deletingClaim) return;
    setDeleteTarget(null);
    setDeleteReason('');
    setDeleteConfirmed(false);
    setDeleteError(null);
  };

  const handleConfirmPermanentDelete = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!deleteTarget || !canDeleteClaim || deletingClaim) return;
    const trimmedReason = deleteReason.replace(/\s+/g, ' ').trim();
    if (!trimmedReason || !deleteConfirmed) return;

    const { claim, item } = deleteTarget;
    const nowIso = new Date().toISOString();
    setDeletingClaim(true);
    setDeleteError(null);

    try {
      if (!supabaseEnabled) {
        const all = readLocalWriterClaims();
        const existingApp = all.find((c) => c.id === claim.id);
        if (!existingApp) {
          const msg = 'Medical claim application not found.';
          setDeleteError(msg);
          onToast(msg, 'error');
          return;
        }
        const items = getApplicationClaimItems(existingApp);
        const remaining = items.filter((it) => it.id !== item.id);
        if (remaining.length === items.length) {
          const msg = 'Selected individual medical claim was not found in this application.';
          setDeleteError(msg);
          onToast(msg, 'error');
          return;
        }

        let updatedApp: WriterClaimSubmission | null = null;
        if (remaining.length === 0) {
          writeLocalWriterClaims(all.filter((c) => c.id !== claim.id));
        } else {
          const primary = remaining[0];
          const nextTotal =
            Math.round(remaining.reduce((s, it) => s + (Number(it.amountClaimed) || 0), 0) * 100) /
            100;
          updatedApp = {
            ...existingApp,
            cisfNo: primary.cisfNo,
            rank: primary.rank,
            personnelName: primary.personnelName,
            hospitalName: primary.hospitalName,
            patientRelation: primary.patientRelation,
            amountClaimed: nextTotal,
            claimItems: remaining,
            totalClaims: remaining.length,
            updatedAt: nowIso,
          };
          writeLocalWriterClaims(all.map((c) => (c.id === claim.id ? updatedApp! : c)));
        }

        onClaimDeleted(claim.id, updatedApp);
        if (detailClaim?.id === claim.id) {
          setDetailClaim(updatedApp);
        }
        notifyWriterClaimsUpdated();
        onLogAudit(
          'WRITER_CLAIM_PERMANENT_DELETE',
          `Permanently deleted claim ${claim.billNo || claim.id} (${item.id}) | Amount: INR ${(Number(item.amountClaimed) || 0).toFixed(2)} | Reason: ${trimmedReason} | Authority: ${currentUser.username} (${currentUser.role}) | Timestamp: ${nowIso}`
        );
        onToast('Medical claim permanently deleted.', 'success');
        setDeleteTarget(null);
        setDeleteReason('');
        setDeleteConfirmed(false);
        return;
      }

      const resp = await sbFetch(
        `/api/writer/claims/${encodeURIComponent(claim.id)}/items/${encodeURIComponent(item.id)}`,
        {
          method: 'DELETE',
          body: JSON.stringify({
            reason: trimmedReason,
            confirmed: true,
          }),
        }
      );
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        applicationId?: string;
        deletedClaimItemId?: string;
        applicationDeleted?: boolean;
        updatedClaim?: WriterClaimSubmission | null;
        error?: string;
      }>(resp);

      if (!resp.ok || !isJson || !data?.ok) {
        const errMsg = extractSafeApiError(
          resp,
          data,
          rawText,
          'Unable to permanently delete this medical claim.'
        );
        setDeleteError(errMsg);
        onToast(errMsg, 'error');
        return;
      }

      const nextClaim = data.applicationDeleted ? null : data.updatedClaim || null;
      onClaimDeleted(claim.id, nextClaim);
      if (detailClaim?.id === claim.id) {
        setDetailClaim(nextClaim);
      }
      notifyWriterClaimsUpdated();
      void onRefresh();
      void loadExportSummary(true);
      void loadReconciliationSummary();

      onToast('Medical claim permanently deleted.', 'success');
      setDeleteTarget(null);
      setDeleteReason('');
      setDeleteConfirmed(false);
      setDeleteError(null);
    } catch {
      const errMsg = 'Network error while deleting medical claim.';
      setDeleteError(errMsg);
      onToast(errMsg, 'error');
    } finally {
      setDeletingClaim(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Writer Application Summary — Dynamic Aggregate Counters */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        <div className="bg-white rounded-xl border border-slate-200 p-4 flex items-center justify-between gap-3">
          <div>
            <div className="text-xs font-medium text-slate-500">
              Total Unique Personnel Forwarded
            </div>
            <div className="mt-1 text-2xl font-display font-bold text-slate-900 tabular-nums">
              {reconSummary ? reconSummary.uniquePersonnelForwarded : counts.uniquePersonnelForwarded}
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              Across {counts.total} forwarded application(s)
            </div>
          </div>
          <div className="w-9 h-9 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-center shrink-0">
            <Users className="w-4 h-4 text-blue-700" />
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-4">
          <div className="text-xs font-medium text-slate-500">Total Claims Forwarded</div>
          <div className="mt-1 text-2xl font-display font-bold text-slate-900 tabular-nums">
            {reconSummary ? reconSummary.totalClaims : counts.totalClaims}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            {counts.total} application(s) · {reconSummary ? reconSummary.activeClaimsCount : counts.acceptedClaimsCount + counts.pendingVerificationClaimsCount} active
          </div>
        </div>

        <div className="bg-white rounded-xl border border-emerald-200 p-4">
          <div className="text-xs font-medium text-emerald-800">Accepted Claims</div>
          <div className="mt-1 text-2xl font-display font-bold text-emerald-900 tabular-nums">
            {reconSummary ? reconSummary.acceptedClaimsCount : counts.acceptedClaimsCount}
          </div>
          <div className="text-[11px] text-emerald-700 mt-0.5">
            {counts.accepted} accepted application(s)
          </div>
        </div>

        <div className="bg-white rounded-xl border border-orange-200 p-4">
          <div className="text-xs font-medium text-orange-800">Pending Verification Claims</div>
          <div className="mt-1 text-2xl font-display font-bold text-orange-900 tabular-nums">
            {reconSummary
              ? reconSummary.pendingVerificationClaimsCount
              : counts.pendingVerificationClaimsCount}
          </div>
          <div className="text-[11px] text-orange-700 mt-0.5">
            {counts.forwardedOnly} Forwarded · {counts.underReview} Under Review
          </div>
        </div>

        <div className="bg-white rounded-xl border border-red-200 p-4">
          <div className="text-xs font-medium text-red-800">Returned Claims</div>
          <div className="mt-1 text-2xl font-display font-bold text-red-900 tabular-nums">
            {reconSummary ? reconSummary.returnedClaimsCount : counts.returnedClaimsCount}
          </div>
          <div className="text-[11px] text-red-700 mt-0.5">
            {counts.returned} returned application(s)
          </div>
        </div>

        <div className="bg-white rounded-xl border border-violet-200 p-4 flex items-center justify-between gap-3">
          <div>
            <div className="text-xs font-medium text-violet-900">
              Unique Personnel Not Available in Master Register
            </div>
            <div className="mt-1 text-2xl font-display font-bold text-violet-950 tabular-nums">
              {reconSummary ? reconSummary.personnelNotInMasterRegister : '—'}
            </div>
            <div className="text-[11px] text-violet-700 mt-0.5">
              Eligible for Nominal Roll status check
            </div>
          </div>
          <div className="w-9 h-9 rounded-lg bg-violet-50 border border-violet-200 flex items-center justify-center shrink-0">
            <UserCheck className="w-4 h-4 text-violet-700" />
          </div>
        </div>
      </div>

      {/* Master Register Reconciliation Status */}
      {supabaseEnabled && reconSummary && (
        <div className="bg-white rounded-xl border border-slate-200 p-4 flex items-center justify-between gap-4 flex-wrap">
          <div>
            <div className="text-xs font-medium text-slate-500">
              Master Register Reconciliation
            </div>
            <div className="mt-1 text-lg font-display font-bold text-slate-900 tabular-nums">
              {reconSummary.reconciledClaimsCount}{' '}
              <span className="text-xs font-medium text-slate-500">
                reconciled / {reconSummary.unreconciledActiveCount} open active claim(s)
              </span>
            </div>
            <div className="text-[11px] text-slate-500 mt-0.5">
              {reconSummary.pendingConfirmationCount > 0
                ? `${reconSummary.pendingConfirmationCount} match(es) need staff confirmation`
                : 'Prevents duplicate portal display once matched with Master Register'}
            </div>
          </div>
          <button
            type="button"
            disabled={Boolean(reconBusy)}
            onClick={() => void handleRunAutoReconcile()}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 disabled:opacity-60 rounded-lg shrink-0"
          >
            <GitCompareArrows
              className={`w-3.5 h-3.5 ${reconBusy === 'run' ? 'animate-pulse' : ''}`}
            />
            <span>{reconBusy === 'run' ? 'Checking...' : 'Auto-Reconcile'}</span>
          </button>
        </div>
      )}

      {/* Pending Staff Confirmation Queue for Uncertain / Ambiguous Matches */}
      {supabaseEnabled && pendingReviews.length > 0 && (
        <section className="bg-white rounded-xl border border-amber-300 overflow-hidden shadow-xs">
          <div className="px-5 py-3.5 bg-amber-50/80 border-b border-amber-200 flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
              <div>
                <h3 className="font-display font-bold text-amber-950 text-sm">
                  Reconciliation Staff Confirmation Required ({pendingReviews.length})
                </h3>
                <p className="text-xs text-amber-800">
                  Review uncertain or ambiguous matches between Accepted Writer claims and Master Register records before hiding duplicates.
                </p>
              </div>
            </div>
          </div>
          <div className="divide-y divide-amber-100">
            {pendingReviews.map((rev) => (
              <div
                key={rev.id}
                className="p-4 flex flex-col xl:flex-row xl:items-center justify-between gap-4 hover:bg-amber-50/30"
              >
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 flex-1 text-xs">
                  <div className="bg-violet-50/70 border border-violet-200 rounded-lg p-3 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-violet-950">
                        Writer Forwarded ({rev.writerClaim.coy})
                      </span>
                      <span className="font-mono font-bold text-violet-900">
                        {inr(rev.writerClaim.amountClaimed)}
                      </span>
                    </div>
                    <div className="text-slate-700">
                      <span className="font-mono font-semibold">{rev.writerClaim.cisfNo}</span> ·{' '}
                      {rev.writerClaim.rank} {rev.writerClaim.personnelName}
                    </div>
                    <div className="text-slate-600">
                      {rev.writerClaim.hospitalName || '—'} ·{' '}
                      <strong>{rev.writerClaim.patientRelation}</strong>
                    </div>
                  </div>

                  <div className="bg-sky-50/70 border border-sky-200 rounded-lg p-3 space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-sky-950">
                        Master Register {rev.masterClaim.subBillNo ? `(${rev.masterClaim.subBillNo})` : ''}
                      </span>
                      <span className="font-mono font-bold text-sky-900">
                        {inr(rev.masterClaim.amountClaimed)}
                      </span>
                    </div>
                    <div className="text-slate-700">
                      <span className="font-mono font-semibold">{rev.masterClaim.cisfNo}</span> ·{' '}
                      {rev.masterClaim.rank} {rev.masterClaim.personnelName}
                    </div>
                    <div className="text-slate-600">
                      {rev.masterClaim.hospitalName || 'Hospital not specified'} ·{' '}
                      <strong>{rev.masterClaim.patientRelation}</strong>
                    </div>
                    <div className="text-[11px] font-semibold text-amber-800 pt-0.5">
                      Reason: {formatUncertaintyReason(rev.uncertaintyReason)}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={Boolean(reconBusy)}
                    onClick={() => void handleResolveReconciliationReview(rev.id, 'dismiss')}
                    className="px-3 py-1.5 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-100 border border-slate-300 disabled:opacity-60 rounded-lg"
                  >
                    Dismiss
                  </button>
                  <button
                    type="button"
                    disabled={Boolean(reconBusy)}
                    onClick={() => void handleResolveReconciliationReview(rev.id, 'confirm')}
                    className="px-3 py-1.5 text-xs font-bold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 rounded-lg"
                  >
                    {reconBusy === rev.id ? 'Saving...' : 'Confirm Match'}
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Master Excel Export Panel (Accepted Claims Only) */}
      <section className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-3 bg-gradient-to-r from-slate-50 to-white">
          <div className="flex items-start gap-3">
            <div className="w-9 h-9 rounded-lg bg-emerald-50 border border-emerald-200 flex items-center justify-center shrink-0">
              <FileSpreadsheet className="w-4 h-4 text-emerald-700" />
            </div>
            <div>
              <h3 className="font-display font-bold text-slate-900 text-sm sm:text-base">
                Master Excel Export (Accepted Claims)
              </h3>
              <p className="text-xs text-slate-500">
                Download newly Accepted claims in strict 6-column Master Excel format, paste into Master Excel, and confirm import to prevent duplicates.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={() => setShowExportHistory((v) => !v)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-white hover:bg-slate-100 border border-slate-300 rounded-lg"
            >
              <History className="w-3.5 h-3.5" />
              <span>Export History ({exportHistory.length})</span>
            </button>
            <button
              type="button"
              disabled={
                Boolean(exportActionBusy) ||
                exportLoading ||
                Boolean(exportError) ||
                !supabaseEnabled ||
                Boolean(activeUnconfirmedBatch) ||
                exportSummary.unexportedReadyCount === 0
              }
              onClick={() => void handleDownloadNewClaimsExcel()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-bold text-white bg-emerald-700 hover:bg-emerald-800 disabled:bg-slate-300 disabled:text-slate-600 rounded-lg shadow-xs transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>
                {exportActionBusy === 'create'
                  ? 'Preparing Excel...'
                  : 'Download New Claims Excel'}
              </span>
            </button>
          </div>
        </div>

        <div className="p-5 space-y-4">
          {/* 3 Mandatory Export Counters */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="rounded-lg border border-slate-200 bg-slate-50/70 px-4 py-3">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">
                Total Accepted
              </div>
              <div className="mt-0.5 text-xl font-display font-bold text-slate-900 tabular-nums">
                {exportSummary.totalAccepted}
              </div>
              <div className="text-[11px] text-slate-500">Individual accepted claims</div>
            </div>
            <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 px-4 py-3">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-emerald-800">
                Already Imported
              </div>
              <div className="mt-0.5 text-xl font-display font-bold text-emerald-900 tabular-nums">
                {exportSummary.alreadyImported}
              </div>
              <div className="text-[11px] text-emerald-700">Confirmed in Master Excel</div>
            </div>
            <div className="rounded-lg border border-amber-200 bg-amber-50/70 px-4 py-3">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-amber-800">
                New Claims Pending Import
              </div>
              <div className="mt-0.5 text-xl font-display font-bold text-amber-900 tabular-nums">
                {exportSummary.newPendingImport}
              </div>
              <div className="text-[11px] text-amber-700">
                {activeUnconfirmedBatch
                  ? `${activeUnconfirmedBatch.recordCount} in unconfirmed batch`
                  : exportSummary.unexportedReadyCount > 0
                    ? `${exportSummary.unexportedReadyCount} ready (${inr(exportSummary.unexportedReadyAmount)})`
                    : 'All accepted claims imported'}
              </div>
            </div>
          </div>

          {/* Supabase Persistence Error OR Active Unconfirmed Batch Action Banner OR Empty State */}
          {exportError ? (
            <div className="rounded-xl border border-red-300 bg-red-50 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start gap-2.5 text-xs text-red-950">
                <AlertTriangle className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <div className="font-bold">Database Export Tracking Unavailable</div>
                  <div className="text-red-800">{exportError}</div>
                </div>
              </div>
              <button
                type="button"
                disabled={exportLoading}
                onClick={() => void loadExportSummary(false)}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-red-900 bg-white hover:bg-red-100 border border-red-300 disabled:opacity-60 rounded-lg shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${exportLoading ? 'animate-spin' : ''}`} />
                <span>Retry</span>
              </button>
            </div>
          ) : activeUnconfirmedBatch ? (
            <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <div className="flex items-start gap-2.5 text-xs text-amber-950">
                <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <div className="font-bold">
                    Pending Import Confirmation — Batch{' '}
                    <span className="font-mono">{activeUnconfirmedBatch.batchCode}</span>
                  </div>
                  <div className="text-amber-900">
                    {activeUnconfirmedBatch.recordCount} claim(s) ·{' '}
                    <strong className="font-mono tabular-nums">
                      {inr(activeUnconfirmedBatch.totalAmount)}
                    </strong>{' '}
                    · Exported on {formatTimestamp(activeUnconfirmedBatch.exportedAt)} by{' '}
                    <span className="font-semibold">{activeUnconfirmedBatch.exportedBy}</span>
                  </div>
                  <div className="text-[11px] text-amber-800">
                    Copy-paste the downloaded rows and save your Master Excel file, then click{' '}
                    <strong>Confirm Imported to Master Excel</strong>. New overlapping export batches are blocked until this batch is confirmed.
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2 flex-wrap shrink-0">
                <button
                  type="button"
                  disabled={Boolean(exportActionBusy)}
                  onClick={() => void handleRedownloadBatch(activeUnconfirmedBatch)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-800 bg-white hover:bg-slate-100 border border-slate-300 disabled:opacity-60 rounded-lg"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>
                    {exportActionBusy === `dl:${activeUnconfirmedBatch.id}`
                      ? 'Downloading...'
                      : 'Download Again'}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={Boolean(exportActionBusy)}
                  onClick={() => setConfirmImportBatch(activeUnconfirmedBatch)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-bold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 rounded-lg shadow-xs"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>Confirm Imported to Master Excel</span>
                </button>
              </div>
            </div>
          ) : exportSummary.newPendingImport === 0 ? (
            <div className="rounded-lg border border-slate-200 bg-slate-50 px-4 py-3 text-xs font-medium text-slate-600 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>No new claims pending for import.</span>
            </div>
          ) : (
            <div className="rounded-lg border border-emerald-200 bg-emerald-50/50 px-4 py-2.5 text-xs text-emerald-900 flex items-center justify-between gap-2 flex-wrap">
              <span>
                <strong>{exportSummary.unexportedReadyCount}</strong> newly Accepted claim(s) totaling{' '}
                <strong className="font-mono tabular-nums">
                  {inr(exportSummary.unexportedReadyAmount)}
                </strong>{' '}
                ready for Master Excel export.
              </span>
              <span className="text-[11px] text-emerald-700">
                Columns: CISF No · Rank · Name · Name of Hospital/Laboratory · Patient Name &amp; Relation · Amount
              </span>
            </div>
          )}

          {/* Export History Table */}
          {showExportHistory && (
            <div className="border border-slate-200 rounded-lg overflow-hidden">
              <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                <span className="text-xs font-bold text-slate-800">
                  Master Excel Export History
                </span>
                <span className="text-[11px] text-slate-500">
                  Generated on demand · Files are not stored permanently
                </span>
              </div>
              {exportHistory.length === 0 ? (
                <div className="px-4 py-6 text-center text-xs text-slate-500">
                  No Master Excel export batches recorded yet.
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                      <tr>
                        <th className="px-3.5 py-2 text-left whitespace-nowrap">Export Date</th>
                        <th className="px-3.5 py-2 text-left whitespace-nowrap">Batch</th>
                        <th className="px-3.5 py-2 text-right whitespace-nowrap">Record Count</th>
                        <th className="px-3.5 py-2 text-right whitespace-nowrap">Total Amount</th>
                        <th className="px-3.5 py-2 text-left whitespace-nowrap">Exported By</th>
                        <th className="px-3.5 py-2 text-left whitespace-nowrap">
                          Import Confirmation Status
                        </th>
                        <th className="px-3.5 py-2 text-right whitespace-nowrap">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {exportHistory.map((batch) => {
                        const isConfirmed = batch.status === 'confirmed';
                        return (
                          <tr key={batch.id} className="hover:bg-slate-50">
                            <td className="px-3.5 py-2.5 text-slate-700 whitespace-nowrap tabular-nums">
                              {formatTimestamp(batch.exportedAt)}
                            </td>
                            <td className="px-3.5 py-2.5 font-mono font-semibold text-slate-800 whitespace-nowrap">
                              {batch.batchCode}
                            </td>
                            <td className="px-3.5 py-2.5 text-right font-semibold tabular-nums text-slate-900 whitespace-nowrap">
                              {batch.recordCount}
                            </td>
                            <td className="px-3.5 py-2.5 text-right font-semibold tabular-nums text-slate-900 whitespace-nowrap">
                              {inr(batch.totalAmount)}
                            </td>
                            <td className="px-3.5 py-2.5 text-slate-700 whitespace-nowrap">
                              {batch.exportedBy || '—'}
                            </td>
                            <td className="px-3.5 py-2.5">
                              {isConfirmed ? (
                                <div className="space-y-0.5">
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-50 text-emerald-800 border border-emerald-200 whitespace-nowrap">
                                    <CheckCircle2 className="w-3 h-3" />
                                    <span>Confirmed Imported</span>
                                  </span>
                                  {batch.confirmedAt && (
                                    <div className="text-[11px] text-slate-500">
                                      By {batch.confirmedBy || 'Staff'} ·{' '}
                                      {formatTimestamp(batch.confirmedAt)}
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200 whitespace-nowrap">
                                  <Clock className="w-3 h-3" />
                                  <span>Pending Confirmation</span>
                                </span>
                              )}
                            </td>
                            <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                              {!isConfirmed ? (
                                <div className="inline-flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={Boolean(exportActionBusy)}
                                    onClick={() => void handleRedownloadBatch(batch)}
                                    className="px-2 py-1 text-[11px] font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded"
                                  >
                                    Download Again
                                  </button>
                                  <button
                                    type="button"
                                    disabled={Boolean(exportActionBusy)}
                                    onClick={() => setConfirmImportBatch(batch)}
                                    className="px-2 py-1 text-[11px] font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded"
                                  >
                                    Confirm Imported
                                  </button>
                                </div>
                              ) : (
                                <span className="text-[11px] text-slate-400">Locked</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Consolidated Forwarded Applications List */}
      <ConsolidatedForwardedClaimsTable
        claims={normalizedClaims}
        currentUser={currentUser}
        loading={loading}
        initialStatusFilter={initialStatusFilter}
        statusFilterTrigger={statusFilterTrigger}
        title="Forwarded Applications"
        subtitle="Consolidated claim-level status list forwarded by Company Writers (latest entries first)"
        emptyMessage="No forwarded applications match your current filter."
        onRefresh={() => {
          void onRefresh();
          void loadExportSummary(true);
          void loadReconciliationSummary();
        }}
        onViewDetails={(claim) => setDetailClaim(claim)}
        onReviewAction={(claim, nextStatus) => {
          setReviewTarget({ claim, nextStatus });
          setUnitReviewNote(claim.unitRemarks || '');
        }}
        onDeleteClaimItem={canDeleteClaim ? handleOpenDeleteModal : undefined}
      />

      {/* Application Details Modal */}
      <ForwardedApplicationDetailsModal
        claim={detailClaim}
        canReview={currentUser.role === 'admin' || currentUser.role === 'user'}
        onClose={() => setDetailClaim(null)}
        onReviewAction={(claim, nextStatus) => {
          setReviewTarget({ claim, nextStatus });
          setUnitReviewNote(claim.unitRemarks || '');
        }}
      />

      {/* Status Update Modal */}
      {reviewTarget && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setReviewTarget(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-md w-full p-6"
          >
            <div className="flex items-center justify-between mb-3">
              <h3 className="font-display text-lg font-bold text-slate-900">
                Mark Application as {reviewTarget.nextStatus}
              </h3>
              <button
                type="button"
                onClick={() => setReviewTarget(null)}
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleConfirmReview} className="space-y-3">
              <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 text-xs text-slate-800">
                Application{' '}
                <span className="font-mono font-semibold">
                  {reviewTarget.claim.billNo || reviewTarget.claim.id}
                </span>{' '}
                ({getApplicationTotalClaims(reviewTarget.claim)} claim(s) ·{' '}
                <strong>{inr(getApplicationGrandTotal(reviewTarget.claim))}</strong> ·{' '}
                {reviewTarget.claim.writerCoy})
              </div>
              <div>
                <label className="text-xs font-medium text-slate-700 mb-1 block">
                  Unit Office Note / Remarks (Optional)
                </label>
                <textarea
                  rows={3}
                  maxLength={300}
                  value={unitReviewNote}
                  onChange={(e) => setUnitReviewNote(e.target.value)}
                  placeholder="Optional remark for the Company Writer..."
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
                />
              </div>
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setReviewTarget(null)}
                  className="px-4 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={updatingClaim}
                  className={`px-4 py-2 text-xs font-semibold text-white rounded-lg disabled:opacity-50 ${
                    reviewTarget.nextStatus === 'Accepted'
                      ? 'bg-emerald-700 hover:bg-emerald-800'
                      : reviewTarget.nextStatus === 'Returned'
                        ? 'bg-red-600 hover:bg-red-700'
                        : 'bg-amber-600 hover:bg-amber-700'
                  }`}
                >
                  {updatingClaim ? 'Updating...' : `Confirm ${reviewTarget.nextStatus}`}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Confirm Imported to Master Excel Modal */}
      {confirmImportBatch && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => !exportActionBusy && setConfirmImportBatch(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-md w-full overflow-hidden"
          >
            <div className="px-5 py-4 bg-emerald-800 text-white flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-5 h-5" />
                <h3 className="font-display text-base font-bold">
                  Confirm Imported to Master Excel
                </h3>
              </div>
              <button
                type="button"
                disabled={Boolean(exportActionBusy)}
                onClick={() => setConfirmImportBatch(null)}
                className="text-white/80 hover:text-white p-1 rounded"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-5 space-y-4 text-xs text-slate-700">
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3.5 space-y-1">
                <div className="font-bold text-emerald-950">
                  Batch <span className="font-mono">{confirmImportBatch.batchCode}</span>
                </div>
                <div>
                  Records in this batch:{' '}
                  <strong className="text-slate-900 tabular-nums">
                    {confirmImportBatch.recordCount}
                  </strong>
                </div>
                <div>
                  Total Claimed Amount:{' '}
                  <strong className="font-mono text-emerald-900 tabular-nums">
                    {inr(confirmImportBatch.totalAmount)}
                  </strong>
                </div>
              </div>
              <p className="leading-relaxed">
                Confirm only after you have manually copied these{' '}
                <strong>{confirmImportBatch.recordCount}</strong> claim row(s) into your Master Excel file and saved it. Once confirmed, these batch records will be permanently excluded from future new claim Excel downloads.
              </p>
              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={Boolean(exportActionBusy)}
                  onClick={() => setConfirmImportBatch(null)}
                  className="px-4 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={Boolean(exportActionBusy)}
                  onClick={() => void handleConfirmBatchImported()}
                  className="px-4 py-2 text-xs font-bold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>
                    {exportActionBusy === `confirm:${confirmImportBatch.id}`
                      ? 'Confirming...'
                      : 'Confirm Imported to Master Excel'}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Mandatory Permanent Claim Deletion Confirmation Modal */}
      {deleteTarget && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={handleCloseDeleteModal}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="permanent-delete-claim-title"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-lg w-full overflow-hidden"
          >
            <div className="px-5 py-4 bg-red-700 text-white flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Trash2 className="w-5 h-5 shrink-0" />
                <h3 id="permanent-delete-claim-title" className="font-display text-base font-bold">
                  Permanently Delete Medical Claim
                </h3>
              </div>
              <button
                type="button"
                disabled={deletingClaim}
                onClick={handleCloseDeleteModal}
                aria-label="Close delete confirmation"
                className="text-white/80 hover:text-white p-1 rounded disabled:opacity-50"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleConfirmPermanentDelete} className="p-5 space-y-4 text-xs">
              <div className="rounded-lg border border-slate-200 bg-slate-50 p-3.5 grid grid-cols-2 gap-x-4 gap-y-2 text-slate-700">
                <div>
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 block">
                    CISF No.
                  </span>
                  <span className="font-mono font-bold text-slate-900">
                    {deleteTarget.item.cisfNo || '—'}
                  </span>
                </div>
                <div>
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 block">
                    Rank
                  </span>
                  <span className="font-semibold text-slate-900">
                    {deleteTarget.item.rank || '—'}
                  </span>
                </div>
                <div className="col-span-2 sm:col-span-1">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 block">
                    Name
                  </span>
                  <span className="font-semibold text-slate-900">
                    {deleteTarget.item.personnelName || '—'}
                  </span>
                </div>
                <div>
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 block">
                    Coy
                  </span>
                  <span className="font-semibold text-slate-900">
                    {deleteTarget.claim.writerCoy || '—'}
                  </span>
                </div>
                <div>
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 block">
                    Claim Amount
                  </span>
                  <span className="font-mono font-bold text-slate-900 tabular-nums">
                    {inr(deleteTarget.item.amountClaimed)}
                  </span>
                </div>
                <div>
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 block">
                    Current Status
                  </span>
                  <span className="font-semibold text-slate-900">
                    {deleteTarget.claim.status}
                  </span>
                </div>
              </div>

              <div className="rounded-lg border border-red-200 bg-red-50 p-3 flex items-start gap-2.5 text-red-900">
                <AlertTriangle className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
                <p className="font-semibold leading-relaxed">
                  This medical claim will be permanently deleted from the Writer&apos;s forwarded records. This action cannot be undone.
                </p>
              </div>

              {deleteError && (
                <div className="rounded-lg border border-red-300 bg-red-50/90 px-3.5 py-2.5 text-red-900 font-medium leading-relaxed">
                  {deleteError}
                </div>
              )}

              <div>
                <label
                  htmlFor="permanent-delete-reason"
                  className="text-xs font-semibold text-slate-800 mb-1 block"
                >
                  Reason for Deletion <span className="text-red-600">*</span>
                </label>
                <textarea
                  id="permanent-delete-reason"
                  rows={3}
                  maxLength={500}
                  required
                  disabled={deletingClaim}
                  value={deleteReason}
                  onChange={(e) => setDeleteReason(e.target.value)}
                  placeholder="Enter the reason for permanently deleting this medical claim..."
                  className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-red-500 focus:border-red-500 outline-none disabled:bg-slate-100"
                />
              </div>

              <label className="flex items-start gap-2.5 cursor-pointer select-none rounded-lg border border-slate-200 bg-slate-50/70 px-3 py-2.5">
                <input
                  type="checkbox"
                  checked={deleteConfirmed}
                  disabled={deletingClaim}
                  onChange={(e) => setDeleteConfirmed(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-slate-300 text-red-600 focus:ring-red-500"
                />
                <span className="text-xs font-medium text-slate-800 leading-snug">
                  I confirm permanent deletion of this individual medical claim from forwarded records.
                </span>
              </label>

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={deletingClaim}
                  onClick={handleCloseDeleteModal}
                  className="px-4 py-2 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={
                    deletingClaim || !deleteConfirmed || deleteReason.trim().length === 0
                  }
                  className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-bold text-white bg-red-600 hover:bg-red-700 disabled:bg-slate-300 disabled:text-slate-500 rounded-lg"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>{deletingClaim ? 'Deleting...' : 'Permanently Delete'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
