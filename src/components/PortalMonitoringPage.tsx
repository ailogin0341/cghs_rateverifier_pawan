import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Building2,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FileSpreadsheet,
  History,
  MapPin,
  RefreshCw,
  ShieldCheck,
} from 'lucide-react';
import { PORTAL_MONITORING_SETUP_SQL } from './monitoring/portalMonitoringSetupSql';
import type { AppPage, ToastType } from '../types/cghs';
import type {
  PortalCoyUtilizationResponse,
  PortalMisReportResponse,
  PortalOverviewResponse,
  PortalPersonnelHistoryResponse,
  PortalPersonnelTimelineResponse,
  PortalSecurityMonitoringResponse,
  PortalVisitorLocationsResponse,
} from '../types/portalMonitoring';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';
import { CoyUtilizationView } from './monitoring/CoyUtilizationView';
import { MisReportsView, type MisFilterValues } from './monitoring/MisReportsView';
import { PersonnelAccessHistoryView } from './monitoring/PersonnelAccessHistoryView';
import { SecurityLogsView } from './monitoring/SecurityLogsView';
import { UsageOverviewView } from './monitoring/UsageOverviewView';
import { VisitorLocationAnalyticsView } from './monitoring/VisitorLocationAnalyticsView';

export type MonitoringSubPage = Extract<
  AppPage,
  | 'monitoringOverview'
  | 'monitoringPersonnelHistory'
  | 'monitoringCoyUtilization'
  | 'monitoringSecurityLogs'
  | 'monitoringMisReports'
  | 'monitoringVisitorLocations'
>;

interface PortalMonitoringPageProps {
  activeSubPage: MonitoringSubPage;
  supabaseEnabled: boolean;
  sbFetch: (url: string, init?: RequestInit) => Promise<Response>;
  onNavigate: (page: AppPage) => void;
  onToast: (msg: string, type?: ToastType) => void;
}

const SUB_TABS: Array<{
  id: MonitoringSubPage;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: 'monitoringOverview', label: 'Usage Overview', icon: Activity },
  { id: 'monitoringPersonnelHistory', label: 'Personnel Access History', icon: History },
  { id: 'monitoringCoyUtilization', label: 'Coy-wise Utilization', icon: Building2 },
  { id: 'monitoringSecurityLogs', label: 'Security & Verification Logs', icon: ShieldCheck },
  { id: 'monitoringMisReports', label: 'MIS Reports', icon: FileSpreadsheet },
  { id: 'monitoringVisitorLocations', label: 'Visitor Location Analytics', icon: MapPin },
];

export function PortalMonitoringPage({
  activeSubPage,
  supabaseEnabled,
  sbFetch,
  onNavigate,
  onToast,
}: PortalMonitoringPageProps) {
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [migrationRequired, setMigrationRequired] = useState(false);
  const [showSqlPreview, setShowSqlPreview] = useState(false);
  const [sqlCopied, setSqlCopied] = useState(false);

  const [overviewData, setOverviewData] = useState<PortalOverviewResponse | null>(null);
  const [personnelData, setPersonnelData] = useState<PortalPersonnelHistoryResponse | null>(null);
  const [coyData, setCoyData] = useState<PortalCoyUtilizationResponse | null>(null);
  const [securityData, setSecurityData] = useState<PortalSecurityMonitoringResponse | null>(null);
  const [misData, setMisData] = useState<PortalMisReportResponse | null>(null);
  const [visitorLocationsData, setVisitorLocationsData] =
    useState<PortalVisitorLocationsResponse | null>(null);
  const [misFilters, setMisFilters] = useState<MisFilterValues>({
    fromDate: '',
    toDate: '',
    month: 'all',
    year: 'all',
    coy: 'all',
  });

  const loadActiveTab = useCallback(
    async (overrideMisFilters?: MisFilterValues, selectedCoy?: string) => {
      if (!supabaseEnabled) {
        setErrorMsg('Supabase backend is required for Portal Usage & Activity Monitoring.');
        return;
      }

      setLoading(true);
      setErrorMsg(null);
      try {
        if (activeSubPage === 'monitoringOverview') {
          const resp = await sbFetch('/api/admin/monitoring/overview', { cache: 'no-store' });
          const { data, rawText, isJson } = await safeParseJsonResponse<
            PortalOverviewResponse & { error?: string }
          >(resp);
          if (!resp.ok || !isJson || !data) {
            throw new Error(
              extractSafeApiError(resp, data, rawText, 'Failed to load usage overview.')
            );
          }
          setMigrationRequired(Boolean(data.migrationRequired));
          setOverviewData(data);
        } else if (activeSubPage === 'monitoringPersonnelHistory') {
          const resp = await sbFetch('/api/admin/monitoring/personnel', { cache: 'no-store' });
          const { data, rawText, isJson } = await safeParseJsonResponse<
            PortalPersonnelHistoryResponse & { error?: string }
          >(resp);
          if (!resp.ok || !isJson || !data) {
            throw new Error(
              extractSafeApiError(resp, data, rawText, 'Failed to load personnel history.')
            );
          }
          setMigrationRequired(Boolean(data.migrationRequired));
          setPersonnelData(data);
        } else if (activeSubPage === 'monitoringCoyUtilization') {
          const q = selectedCoy ? `?coy=${encodeURIComponent(selectedCoy)}` : '';
          const resp = await sbFetch(`/api/admin/monitoring/coy-utilization${q}`, {
            cache: 'no-store',
          });
          const { data, rawText, isJson } = await safeParseJsonResponse<
            PortalCoyUtilizationResponse & { error?: string }
          >(resp);
          if (!resp.ok || !isJson || !data) {
            throw new Error(
              extractSafeApiError(resp, data, rawText, 'Failed to load Coy utilization.')
            );
          }
          setMigrationRequired(Boolean(data.migrationRequired));
          setCoyData(data);
        } else if (activeSubPage === 'monitoringSecurityLogs') {
          const resp = await sbFetch('/api/admin/monitoring/security', { cache: 'no-store' });
          const { data, rawText, isJson } = await safeParseJsonResponse<
            PortalSecurityMonitoringResponse & { error?: string }
          >(resp);
          if (!resp.ok || !isJson || !data) {
            throw new Error(
              extractSafeApiError(resp, data, rawText, 'Failed to load security logs.')
            );
          }
          setMigrationRequired(Boolean(data.migrationRequired));
          setSecurityData(data);
        } else if (activeSubPage === 'monitoringMisReports') {
          const f = overrideMisFilters || misFilters;
          const params = new URLSearchParams();
          if (f.fromDate) params.set('fromDate', f.fromDate);
          if (f.toDate) params.set('toDate', f.toDate);
          if (f.month && f.month !== 'all') params.set('month', f.month);
          if (f.year && f.year !== 'all') params.set('year', f.year);
          if (f.coy && f.coy !== 'all') params.set('coy', f.coy);
          const resp = await sbFetch(`/api/admin/monitoring/mis-report?${params.toString()}`, {
            cache: 'no-store',
          });
          const { data, rawText, isJson } = await safeParseJsonResponse<
            PortalMisReportResponse & { error?: string }
          >(resp);
          if (!resp.ok || !isJson || !data) {
            throw new Error(
              extractSafeApiError(resp, data, rawText, 'Failed to load MIS report.')
            );
          }
          setMigrationRequired(Boolean(data.migrationRequired));
          setMisData(data);
        } else if (activeSubPage === 'monitoringVisitorLocations') {
          const resp = await sbFetch('/api/admin/monitoring/visitor-locations', {
            cache: 'no-store',
          });
          const { data, rawText, isJson } = await safeParseJsonResponse<
            PortalVisitorLocationsResponse & { error?: string }
          >(resp);
          if (!resp.ok || !isJson || !data) {
            throw new Error(
              extractSafeApiError(
                resp,
                data,
                rawText,
                'Failed to load visitor location analytics.'
              )
            );
          }
          setMigrationRequired(false);
          setVisitorLocationsData(data);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to load monitoring data.';
        setErrorMsg(msg);
      } finally {
        setLoading(false);
      }
    },
    [activeSubPage, supabaseEnabled, sbFetch, misFilters]
  );

  useEffect(() => {
    void loadActiveTab();
  }, [activeSubPage, supabaseEnabled]);

  const handleFetchTimeline = async (
    cisfNo: string
  ): Promise<PortalPersonnelTimelineResponse | null> => {
    try {
      const resp = await sbFetch(
        `/api/admin/monitoring/personnel/${encodeURIComponent(cisfNo)}/timeline`,
        { cache: 'no-store' }
      );
      const { data, isJson } = await safeParseJsonResponse<PortalPersonnelTimelineResponse>(resp);
      if (!resp.ok || !isJson || !data) {
        onToast('Unable to fetch individual activity timeline.', 'error');
        return null;
      }
      return data;
    } catch {
      onToast('Unable to fetch individual activity timeline.', 'error');
      return null;
    }
  };

  const handleSelectCoyNotAccessed = async (coy: string) => {
    await loadActiveTab(undefined, coy);
  };

  const handleApplyMisFilters = async (filters: MisFilterValues) => {
    setMisFilters(filters);
    await loadActiveTab(filters);
  };

  const handleCopySql = async () => {
    try {
      await navigator.clipboard.writeText(PORTAL_MONITORING_SETUP_SQL);
      setSqlCopied(true);
      onToast('SQL setup script copied. Paste and run it in Supabase SQL Editor.', 'success');
      window.setTimeout(() => setSqlCopied(false), 3000);
    } catch {
      setShowSqlPreview(true);
      onToast('Click "View SQL Script" below to select and copy the SQL manually.', 'info');
    }
  };

  const handleDownloadSql = () => {
    const blob = new Blob([PORTAL_MONITORING_SETUP_SQL], { type: 'application/sql;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'supabase_portal_monitoring.sql';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    onToast('Downloaded supabase_portal_monitoring.sql', 'success');
  };

  return (
    <div className="space-y-6">
      {/* Navy & Gold Header Banner (hidden on print) */}
      <div className="bg-slate-900 text-white rounded-xl border border-slate-800 p-5 print:hidden">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="text-[11px] font-semibold tracking-wider text-amber-400 uppercase">
              Portal Usage &amp; Activity Monitoring System
            </div>
            <h2 className="text-xl font-bold text-white mt-0.5">
              {SUB_TABS.find((t) => t.id === activeSubPage)?.label || 'Monitoring & Analytics'}
            </h2>
            <p className="text-xs text-slate-300 mt-1">
              Server-verified public portal utilization, Coy-wise adoption, security attempt auditing, and MIS reporting (IST)
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadActiveTab()}
            disabled={loading}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold bg-amber-500 hover:bg-amber-400 text-slate-950 rounded-lg transition-colors disabled:opacity-60 self-start sm:self-auto whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>{loading ? 'Refreshing...' : 'Refresh Data'}</span>
          </button>
        </div>

        {/* Sub-navigation bar */}
        <div className="mt-4 pt-3 border-t border-slate-800 flex items-center gap-1.5 overflow-x-auto">
          {SUB_TABS.map((tab) => {
            const Icon = tab.icon;
            const active = activeSubPage === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => onNavigate(tab.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'bg-white text-slate-900'
                    : 'text-slate-300 hover:text-white hover:bg-slate-800'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Non-destructive SQL Migration Setup Card (only if tables aren't created yet) */}
      {migrationRequired && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 sm:p-5 space-y-3 print:hidden">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
            <div className="flex-1 min-w-0 text-xs text-amber-950 space-y-2">
              <div className="font-semibold text-sm text-amber-950">
                Monitoring Database Tables Not Yet Initialized
              </div>
              <p className="text-amber-900">
                Run <code className="font-mono bg-amber-100 px-1 py-0.5 rounded">supabase_portal_monitoring.sql</code> in the Supabase SQL Editor to create <code className="font-mono bg-amber-100 px-1 py-0.5 rounded">portal_access_logs</code> and <code className="font-mono bg-amber-100 px-1 py-0.5 rounded">portal_daily_analytics</code>. Zero values are displayed safely until then without interrupting existing portal operations.
              </p>

              <ol className="list-decimal list-inside space-y-1 text-amber-900 bg-white/70 border border-amber-200/80 rounded-lg p-3">
                <li>Open your <strong>Supabase Dashboard &rarr; SQL Editor &rarr; New Query</strong>.</li>
                <li>Click <strong>Copy SQL Script</strong> below, paste it into the SQL Editor, and click <strong>Run</strong>.</li>
                <li>Return here and click <strong>Verify &amp; Refresh</strong> to activate live monitoring.</li>
              </ol>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => void handleCopySql()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white font-semibold transition-colors"
                >
                  {sqlCopied ? (
                    <Check className="w-3.5 h-3.5 text-emerald-400" />
                  ) : (
                    <Copy className="w-3.5 h-3.5 text-amber-400" />
                  )}
                  <span>{sqlCopied ? 'SQL Copied!' : 'Copy SQL Script'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleDownloadSql}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white hover:bg-amber-100/70 text-amber-950 border border-amber-300 font-semibold transition-colors"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download .sql</span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowSqlPreview((prev) => !prev)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white hover:bg-amber-100/70 text-amber-950 border border-amber-300 font-semibold transition-colors"
                >
                  {showSqlPreview ? (
                    <ChevronUp className="w-3.5 h-3.5" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5" />
                  )}
                  <span>{showSqlPreview ? 'Hide SQL Script' : 'View SQL Script'}</span>
                </button>

                <button
                  type="button"
                  onClick={() => void loadActiveTab()}
                  disabled={loading}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold transition-colors disabled:opacity-60"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                  <span>Verify &amp; Refresh</span>
                </button>
              </div>

              {showSqlPreview && (
                <div className="pt-1">
                  <pre className="bg-slate-950 text-slate-100 rounded-lg p-3 max-h-72 overflow-auto text-[11px] leading-relaxed font-mono border border-slate-800 select-all">
                    {PORTAL_MONITORING_SETUP_SQL}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-4 text-xs text-red-800 print:hidden">
          {errorMsg}
        </div>
      )}

      {activeSubPage === 'monitoringOverview' && (
        <UsageOverviewView data={overviewData} loading={loading} />
      )}
      {activeSubPage === 'monitoringPersonnelHistory' && (
        <PersonnelAccessHistoryView
          data={personnelData}
          loading={loading}
          onFetchTimeline={handleFetchTimeline}
        />
      )}
      {activeSubPage === 'monitoringCoyUtilization' && (
        <CoyUtilizationView
          data={coyData}
          loading={loading}
          onSelectCoyNotAccessed={handleSelectCoyNotAccessed}
        />
      )}
      {activeSubPage === 'monitoringSecurityLogs' && (
        <SecurityLogsView data={securityData} loading={loading} />
      )}
      {activeSubPage === 'monitoringMisReports' && (
        <MisReportsView
          data={misData}
          loading={loading}
          onApplyFilters={handleApplyMisFilters}
        />
      )}
      {activeSubPage === 'monitoringVisitorLocations' && (
        <VisitorLocationAnalyticsView
          data={visitorLocationsData}
          loading={loading}
          onRefresh={() => void loadActiveTab()}
          onToast={onToast}
        />
      )}
    </div>
  );
}
