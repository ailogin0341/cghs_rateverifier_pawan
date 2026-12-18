import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, ArrowRight, RefreshCw } from 'lucide-react';
import type { AppPage, ClaimAnalyticsReconciliation } from '../types/cghs';
import { safeParseJsonResponse } from '../utils/safeJson';

const ANALYTICS_EVENT_NAME = 'cisf-claims-register-updated';
const ANALYTICS_CHANNEL_NAME = 'cisf-claims-analytics-sync';

function formatInrFull(amount: number): string {
  return `₹${(Number(amount) || 0).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

interface ClaimRegisterReconciliationAlertProps {
  supabaseEnabled?: boolean;
  sbFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  onNavigate: (page: AppPage) => void;
}

export function ClaimRegisterReconciliationAlert({
  supabaseEnabled = false,
  sbFetch,
  onNavigate,
}: ClaimRegisterReconciliationAlertProps) {
  const [reconciliation, setReconciliation] = useState<ClaimAnalyticsReconciliation | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const loadReconciliation = useCallback(async () => {
    if (!supabaseEnabled || !sbFetch) {
      setReconciliation(null);
      return;
    }

    setRefreshing(true);
    try {
      const resp = await sbFetch('/api/claims/register/reconciliation', { cache: 'no-store' });
      const { data, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        reconciliation?: ClaimAnalyticsReconciliation;
      }>(resp);
      if (resp.ok && isJson && data?.ok && data.reconciliation) {
        setReconciliation(data.reconciliation);
      }
    } catch {
      // ignore transient fetch errors inside dashboard notice
    } finally {
      setRefreshing(false);
    }
  }, [supabaseEnabled, sbFetch]);

  useEffect(() => {
    void loadReconciliation();
  }, [loadReconciliation]);

  useEffect(() => {
    let lastSyncTs = 0;
    const triggerSync = () => {
      const now = Date.now();
      if (now - lastSyncTs < 800) return;
      lastSyncTs = now;
      void loadReconciliation();
    };

    const onUpdated = () => triggerSync();
    window.addEventListener(ANALYTICS_EVENT_NAME, onUpdated);

    const onFocusOrVis = () => {
      if (document.visibilityState === 'visible') {
        triggerSync();
      }
    };
    window.addEventListener('focus', onFocusOrVis);
    document.addEventListener('visibilitychange', onFocusOrVis);

    let bc: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        bc = new BroadcastChannel(ANALYTICS_CHANNEL_NAME);
        bc.onmessage = () => triggerSync();
      }
    } catch {
      bc = null;
    }

    return () => {
      window.removeEventListener(ANALYTICS_EVENT_NAME, onUpdated);
      window.removeEventListener('focus', onFocusOrVis);
      document.removeEventListener('visibilitychange', onFocusOrVis);
      if (bc) bc.close();
    };
  }, [loadReconciliation]);

  if (!reconciliation) {
    return null;
  }

  const duplicateKeys = reconciliation.duplicateKeysDetected ?? 0;
  const potentialDuplicates = reconciliation.potentialDuplicatesDetected ?? 0;
  const hasFailedIntegrityCheck =
    Array.isArray(reconciliation.integrityChecks) &&
    reconciliation.integrityChecks.some((c) => !c.passed);

  const hasGenuineDiscrepancy =
    Boolean(reconciliation.requiresReconciliation) ||
    !reconciliation.isComplete ||
    !reconciliation.pendingAmountReconciled ||
    reconciliation.eligibleEquationReconciled === false ||
    reconciliation.ipdOpdReconciled === false ||
    reconciliation.classifiedClaims !== reconciliation.totalClaims ||
    reconciliation.unclassifiedCount > 0 ||
    duplicateKeys > 0 ||
    hasFailedIntegrityCheck;

  if (!hasGenuineDiscrepancy) {
    return null;
  }

  const count = reconciliation.unclassifiedCount;
  const failedChecks = (reconciliation.integrityChecks || []).filter((c) => !c.passed);

  return (
    <section
      aria-label="Medical Claim Register Reconciliation Review"
      role="status"
      className="rounded-xl border border-amber-300 bg-amber-50 p-4 shadow-2xs"
    >
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3.5">
        <div className="flex items-start gap-3 min-w-0">
          <div className="w-9 h-9 rounded-lg bg-amber-100 border border-amber-300 text-amber-800 flex items-center justify-center shrink-0 mt-0.5">
            <AlertTriangle className="w-5 h-5" />
          </div>
          <div className="min-w-0 space-y-1">
            <h4 className="font-display text-sm font-bold text-amber-950">
              {reconciliation.reconciliationMessage ||
                'Data Reconciliation Required — Medical Register and Portal figures do not match.'}
            </h4>
            <p className="text-xs text-amber-900 leading-relaxed">
              {count > 0 ? (
                <>
                  <strong className="tabular-nums">{count.toLocaleString('en-IN')}</strong> Medical
                  Register {count === 1 ? 'record' : 'records'} totaling{' '}
                  <strong className="tabular-nums">
                    {formatInrFull(reconciliation.unclassifiedAmountClaimed)}
                  </strong>{' '}
                  (pending:{' '}
                  <strong className="tabular-nums">
                    {formatInrFull(reconciliation.unclassifiedAmountPending)}
                  </strong>
                  ) could not be matched to a classification category and require Status / Remarks
                  verification. These claims remain retained in overall register totals and are not
                  excluded or misclassified.
                </>
              ) : duplicateKeys > 0 || potentialDuplicates > 0 ? (
                <>
                  Detected{' '}
                  <strong className="tabular-nums">
                    {(duplicateKeys || potentialDuplicates).toLocaleString('en-IN')}
                  </strong>{' '}
                  duplicate or overlapping claim record(s) out of{' '}
                  <strong className="tabular-nums">
                    {reconciliation.totalClaims.toLocaleString('en-IN')}
                  </strong>{' '}
                  total records. Open Claim Register Upload to run full Excel-to-Database
                  reconciliation and inspect differences before confirming corrections.
                </>
              ) : (
                <>
                  A reconciliation discrepancy was detected between classified category totals (
                  <strong className="tabular-nums">
                    {reconciliation.classifiedClaims.toLocaleString('en-IN')}
                  </strong>{' '}
                  of{' '}
                  <strong className="tabular-nums">
                    {reconciliation.totalClaims.toLocaleString('en-IN')}
                  </strong>{' '}
                  claims; category pending + partial passed:{' '}
                  <strong className="tabular-nums">
                    {formatInrFull(
                      reconciliation.pendingCategoriesAmount +
                        reconciliation.partialPassedPendingAmount
                    )}
                  </strong>
                  ) and overall Medical Register totals. Please verify the uploaded Medical Register
                  entries.
                </>
              )}
            </p>
            {failedChecks.length > 0 && (
              <ul className="text-[11px] text-amber-900/90 list-disc pl-4 space-y-0.5 pt-0.5">
                {failedChecks.slice(0, 3).map((chk) => (
                  <li key={chk.id}>
                    <strong>{chk.label}:</strong> {chk.detail}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void loadReconciliation()}
            disabled={refreshing}
            aria-label="Refresh reconciliation check"
            className="min-h-[38px] px-3 py-1.5 rounded-lg bg-white hover:bg-amber-100/70 border border-amber-300 text-amber-950 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
            <span>Recheck</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('claimUpload')}
            className="min-h-[38px] px-3.5 py-1.5 rounded-lg bg-amber-700 hover:bg-amber-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
          >
            <span>Open Claim Register Upload</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>
    </section>
  );
}
