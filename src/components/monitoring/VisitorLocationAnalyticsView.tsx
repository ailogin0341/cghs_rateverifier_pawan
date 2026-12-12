import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  Globe2,
  Lock,
  MapPin,
  MonitorSmartphone,
  RefreshCw,
  Search,
  ShieldCheck,
  Users,
} from 'lucide-react';
import type { PortalVisitorLocationsResponse } from '../../types/portalMonitoring';
import { formatIstDateOnly, formatIstDateTime } from './monitoringFormatters';
import { VISITOR_LOCATION_SETUP_SQL } from './portalMonitoringSetupSql';
import { DeviceUsageBreakdown } from './UsageCharts';

interface VisitorLocationAnalyticsViewProps {
  data: PortalVisitorLocationsResponse | null;
  loading: boolean;
  onRefresh: () => void;
  onToast: (msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}

export function VisitorLocationAnalyticsView({
  data,
  loading,
  onRefresh,
  onToast,
}: VisitorLocationAnalyticsViewProps) {
  const [search, setSearch] = useState('');
  const [deviceFilter, setDeviceFilter] = useState<'all' | 'Desktop' | 'Mobile' | 'Tablet' | 'Other'>('all');
  const [showSqlPreview, setShowSqlPreview] = useState(false);
  const [sqlCopied, setSqlCopied] = useState(false);

  const kpis = data?.kpis ?? {
    todayVisits: 0,
    last5DaysVisits: 0,
    citiesCovered: 0,
    statesCovered: 0,
  };

  const cronStatus = data?.cronStatus;
  const setupIncomplete = Boolean(
    data && (data.migrationRequired || !cronStatus?.verified)
  );

  const filteredRecords = useMemo(() => {
    const list = data?.recentRecords || [];
    const q = search.trim().toLowerCase();
    return list.filter((rec) => {
      if (deviceFilter !== 'all' && rec.deviceType !== deviceFilter) return false;
      if (!q) return true;
      return (
        rec.city.toLowerCase().includes(q) ||
        rec.state.toLowerCase().includes(q) ||
        rec.country.toLowerCase().includes(q)
      );
    });
  }, [data, search, deviceFilter]);

  const handleCopySql = async () => {
    try {
      await navigator.clipboard.writeText(VISITOR_LOCATION_SETUP_SQL);
      setSqlCopied(true);
      onToast(
        'Visitor Location SQL migration copied. Paste and run it in Supabase SQL Editor.',
        'success'
      );
      window.setTimeout(() => setSqlCopied(false), 3000);
    } catch {
      setShowSqlPreview(true);
      onToast('Click "View SQL Script" below to copy the SQL migration manually.', 'info');
    }
  };

  const handleDownloadSql = () => {
    const blob = new Blob([VISITOR_LOCATION_SETUP_SQL], {
      type: 'application/sql;charset=utf-8',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'supabase_visitor_locations.sql';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
    onToast('Downloaded supabase_visitor_locations.sql', 'success');
  };

  const kpiCards = [
    {
      label: "Today's Total Visits",
      value: kpis.todayVisits,
      sub: data?.todayIstDate ? `IST · ${formatIstDateOnly(data.todayIstDate)}` : 'IST Today',
      icon: Users,
      tone: 'text-[#0A2756] bg-blue-50',
    },
    {
      label: 'Last 5 Days Total Visits',
      value: kpis.last5DaysVisits,
      sub: 'Rolling 120-hour active window',
      icon: CalendarClock,
      tone: 'text-amber-800 bg-amber-50',
    },
    {
      label: 'Cities Covered',
      value: kpis.citiesCovered,
      sub: 'Distinct resolved cities (5 days)',
      icon: MapPin,
      tone: 'text-[#0A2756] bg-blue-50',
    },
    {
      label: 'States Covered',
      value: kpis.statesCovered,
      sub: 'Distinct resolved states / regions',
      icon: Globe2,
      tone: 'text-emerald-800 bg-emerald-50',
    },
  ];

  return (
    <div className="space-y-6">
      {/* Database & pg_cron Cleanup Verification Status */}
      {setupIncomplete && (
        <div className="bg-amber-50 border border-amber-300 rounded-xl p-4 sm:p-5 space-y-3">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
            <div className="flex-1 min-w-0 text-xs text-amber-950 space-y-2">
              <div className="font-semibold text-sm text-amber-950">
                Visitor Location Table or 120-Hour pg_cron Cleanup Not Yet Verified
              </div>
              <p className="text-amber-900 leading-relaxed">
                Run <code className="font-mono bg-amber-100 px-1 py-0.5 rounded">supabase_visitor_locations.sql</code> in your Supabase SQL Editor to create <code className="font-mono bg-amber-100 px-1 py-0.5 rounded">portal_visitor_locations</code>, enable Admin-only RLS, and schedule the automatic 120-hour deletion job (<code className="font-mono bg-amber-100 px-1 py-0.5 rounded">* * * * *</code>).
              </p>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 bg-white/80 border border-amber-200 rounded-lg p-3">
                <div className="text-xs">
                  <span className="text-slate-500">Table:</span>{' '}
                  <span className={cronStatus?.tableExists ? 'font-semibold text-emerald-700' : 'font-semibold text-red-700'}>
                    {cronStatus?.tableExists ? 'Created' : 'Missing'}
                  </span>
                </div>
                <div className="text-xs">
                  <span className="text-slate-500">Admin RLS:</span>{' '}
                  <span className={cronStatus?.rlsEnabled && cronStatus?.adminSelectPolicyExists ? 'font-semibold text-emerald-700' : 'font-semibold text-red-700'}>
                    {cronStatus?.rlsEnabled && cronStatus?.adminSelectPolicyExists ? 'Verified' : 'Incomplete'}
                  </span>
                </div>
                <div className="text-xs">
                  <span className="text-slate-500">pg_cron Extension:</span>{' '}
                  <span className={cronStatus?.pgCronInstalled ? 'font-semibold text-emerald-700' : 'font-semibold text-red-700'}>
                    {cronStatus?.pgCronInstalled ? 'Installed' : 'Not Verified'}
                  </span>
                </div>
                <div className="text-xs">
                  <span className="text-slate-500">120h Cleanup Job:</span>{' '}
                  <span className={cronStatus?.cronJobConfigured && cronStatus?.cronJobActive ? 'font-semibold text-emerald-700' : 'font-semibold text-red-700'}>
                    {cronStatus?.cronJobConfigured && cronStatus?.cronJobActive
                      ? `Active (${cronStatus.cronSchedule})`
                      : 'Not Configured'}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => void handleCopySql()}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#0A2756] hover:bg-[#071D3E] text-white font-semibold transition-colors whitespace-nowrap shrink-0"
                >
                  {sqlCopied ? (
                    <Check className="w-3.5 h-3.5 text-[#FACC15]" />
                  ) : (
                    <Copy className="w-3.5 h-3.5 text-[#FACC15]" />
                  )}
                  <span>{sqlCopied ? 'SQL Copied' : 'Copy SQL Migration'}</span>
                </button>

                <button
                  type="button"
                  onClick={handleDownloadSql}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white hover:bg-amber-100/70 text-amber-950 border border-amber-300 font-semibold transition-colors whitespace-nowrap shrink-0"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download .sql</span>
                </button>

                <button
                  type="button"
                  onClick={() => setShowSqlPreview((prev) => !prev)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white hover:bg-amber-100/70 text-amber-950 border border-amber-300 font-semibold transition-colors whitespace-nowrap shrink-0"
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
                  onClick={onRefresh}
                  disabled={loading}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold transition-colors disabled:opacity-60 whitespace-nowrap shrink-0"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
                  <span>Verify &amp; Refresh</span>
                </button>
              </div>

              {showSqlPreview && (
                <div className="pt-1">
                  <pre className="bg-slate-950 text-slate-100 rounded-lg p-3 max-h-72 overflow-auto text-[11px] leading-relaxed font-mono border border-slate-800 select-all">
                    {VISITOR_LOCATION_SETUP_SQL}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {data && !setupIncomplete && cronStatus?.verified && (
        <div className="bg-emerald-50 border border-emerald-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-emerald-950">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
            <span className="font-medium">
              Automatic 5-Day (120-hour) permanent deletion verified active via pg_cron ({cronStatus.cronSchedule})
            </span>
          </div>
          <div className="text-emerald-800 tabular-nums">
            Admin-only RLS enforced
            {cronStatus.cronLastRunAt ? ` · Last cleanup: ${formatIstDateTime(cronStatus.cronLastRunAt)}` : ''}
          </div>
        </div>
      )}

      {/* Privacy & Retention Notice */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-start gap-3">
        <div className="p-2 rounded-lg bg-[#0A2756]/10 text-[#0A2756] shrink-0">
          <Lock className="w-4 h-4" />
        </div>
        <div className="text-xs text-slate-600 leading-relaxed">
          <span className="font-semibold text-slate-900">Privacy &amp; 5-Day Retention Policy:</span>{' '}
          This dashboard records only anonymous approximate location (city, state, country) from trusted server geolocation headers and general device type during public homepage visits. No IP addresses, GPS coordinates, CISF numbers, bank account numbers, browser fingerprints, or personal identities are ever stored. All visitor records older than 120 hours (5 days) are permanently deleted without archiving.
        </div>
      </div>

      {/* Summary KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {kpiCards.map((card) => {
          const Icon = card.icon;
          return (
            <div
              key={card.label}
              className="bg-white border border-slate-200 rounded-xl p-4 flex items-start justify-between gap-3"
            >
              <div className="min-w-0">
                <div className="text-xs font-medium text-slate-500 truncate">{card.label}</div>
                <div className="mt-1.5 text-2xl font-bold text-[#0A2756] tabular-nums">
                  {loading && !data ? '—' : card.value.toLocaleString('en-IN')}
                </div>
                <div className="mt-1 text-[11px] text-slate-500 truncate">{card.sub}</div>
              </div>
              <div className={`p-2 rounded-lg shrink-0 ${card.tone}`}>
                <Icon className="w-4 h-4" />
              </div>
            </div>
          );
        })}
      </div>

      {/* City-wise Visit Summary + Device Breakdown */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between flex-wrap gap-2">
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                City-wise Visit Summary
              </h3>
              <p className="text-xs text-slate-500">
                Last 5 days (120 hours) · Grouped by resolved approximate city, state, and country
              </p>
            </div>
            <span className="text-xs text-slate-500 tabular-nums">
              {data?.citySummary?.length || 0} location groups
            </span>
          </div>

          {!data || data.citySummary.length === 0 ? (
            <div className="px-6 py-10 text-center">
              <p className="text-sm font-medium text-slate-700">
                No visitor location records in the last 5 days
              </p>
              <p className="text-xs text-slate-500 mt-1">
                Public homepage visits with server geolocation headers will summarize here automatically.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto max-h-80 overflow-y-auto">
              <table className="w-full text-sm text-left">
                <thead className="bg-slate-50 text-xs font-semibold text-slate-600 border-b border-slate-200 sticky top-0">
                  <tr>
                    <th className="px-4 py-2.5 whitespace-nowrap">City</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">State</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Country</th>
                    <th className="px-4 py-2.5 text-right whitespace-nowrap">Visits</th>
                    <th className="px-4 py-2.5 text-right whitespace-nowrap">Share</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.citySummary.map((row) => (
                    <tr
                      key={`${row.city}|${row.state}|${row.country}`}
                      className="hover:bg-slate-50/70"
                    >
                      <td className="px-4 py-2.5 font-medium text-slate-900 whitespace-nowrap">
                        {row.city}
                      </td>
                      <td className="px-4 py-2.5 text-xs text-slate-600 whitespace-nowrap">
                        {row.state}
                      </td>
                      <td className="px-4 py-2.5 text-xs text-slate-600 whitespace-nowrap">
                        {row.country}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-xs font-semibold text-[#0A2756] tabular-nums whitespace-nowrap">
                        {row.visits.toLocaleString('en-IN')}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono text-xs text-slate-600 tabular-nums whitespace-nowrap">
                        {row.sharePct.toFixed(1)}%
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center gap-2 mb-4">
            <MonitorSmartphone className="w-4 h-4 text-[#0A2756]" />
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Visitor Device Breakdown
              </h3>
              <p className="text-xs text-slate-500">Last 5 days (120 hours)</p>
            </div>
          </div>
          <DeviceUsageBreakdown
            stats={
              data?.deviceStats ?? { mobile: 0, desktop: 0, tablet: 0, other: 0, total: 0 }
            }
          />
        </div>
      </div>

      {/* Recent Visitor Records Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-[#0A2756]" />
              <h3 className="text-base font-semibold text-slate-900">Recent Visitor Records</h3>
            </div>
            <p className="text-xs text-slate-500 mt-0.5">
              All timestamps shown in IST (Asia/Kolkata) · Records older than 120 hours are excluded and purged automatically
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-2.5" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Filter city, state, country..."
                aria-label="Filter recent visitor records by location"
                className="pl-8 pr-3 py-1.5 text-xs border border-slate-300 rounded-lg focus:ring-2 focus:ring-[#0A2756] focus:border-[#0A2756] outline-none text-slate-800 w-52"
              />
            </div>

            <div className="inline-flex items-center p-0.5 bg-slate-100 rounded-lg border border-slate-200">
              {(['all', 'Desktop', 'Mobile', 'Tablet'] as const).map((dev) => (
                <button
                  key={dev}
                  type="button"
                  onClick={() => setDeviceFilter(dev)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    deviceFilter === dev
                      ? 'bg-[#0A2756] text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {dev === 'all' ? 'All' : dev}
                </button>
              ))}
            </div>
          </div>
        </div>

        {!data || filteredRecords.length === 0 ? (
          <div className="px-6 py-10 text-center">
            <p className="text-sm font-medium text-slate-700">
              {data && data.recentRecords.length > 0
                ? 'No visitor records match the current filter'
                : 'No recent visitor records found'}
            </p>
            <p className="text-xs text-slate-500 mt-1">
              {data && data.recentRecords.length > 0
                ? 'Adjust or clear the search filter to view all records from the last 5 days.'
                : 'Anonymous homepage visits from the last 5 days will appear here.'}
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm text-left">
              <thead className="bg-slate-50 text-xs font-semibold text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="px-4 py-2.5 whitespace-nowrap">SL No.</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">City</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">State</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">Country</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">Visit Date</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">Visit Time (IST)</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">Device Type</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredRecords.map((rec, index) => (
                  <tr key={rec.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-500 tabular-nums whitespace-nowrap">
                      {index + 1}
                    </td>
                    <td className="px-4 py-2.5 font-medium text-slate-900 whitespace-nowrap">
                      {rec.city}
                    </td>
                    <td className="px-4 py-2.5 text-xs text-slate-700 whitespace-nowrap">
                      {rec.state}
                    </td>
                    <td className="px-4 py-2.5 text-xs text-slate-700 whitespace-nowrap">
                      {rec.country}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                      {rec.visitDate}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-700 tabular-nums whitespace-nowrap">
                      {rec.visitTimeIst}
                    </td>
                    <td className="px-4 py-2.5 text-xs font-medium text-[#0A2756] whitespace-nowrap">
                      {rec.deviceType}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
