import React, { useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Eye,
  MonitorSmartphone,
  ShieldAlert,
  UserCheck,
  UserPlus,
  Users,
} from 'lucide-react';
import type { PortalOverviewResponse } from '../../types/portalMonitoring';
import { formatEventLabel, formatIstDateOnly, formatIstDateTime } from './monitoringFormatters';
import { DailyUsageBarChart, DeviceUsageBreakdown, MonthlyUsageBarChart } from './UsageCharts';

interface UsageOverviewViewProps {
  data: PortalOverviewResponse | null;
  loading: boolean;
}

export function UsageOverviewView({ data, loading }: UsageOverviewViewProps) {
  const [chartTab, setChartTab] = useState<'daily' | 'monthly'>('daily');

  const kpis = data?.kpis ?? {
    totalUniquePersonnel: 0,
    totalSuccessfulStatusChecks: 0,
    todayUniqueUsers: 0,
    todayStatusChecks: 0,
    firstTimeUsers: 0,
    repeatUsers: 0,
    detailedClaimViews: 0,
    failedVerificationAttempts: 0,
  };

  const kpiCards = [
    {
      label: 'Total Unique Personnel',
      value: kpis.totalUniquePersonnel,
      sub: 'Distinct CISF Nos. verified',
      icon: Users,
      tone: 'text-blue-900 bg-blue-50',
    },
    {
      label: 'Total Successful Checks',
      value: kpis.totalSuccessfulStatusChecks,
      sub: 'Deduplicated verified sessions',
      icon: CheckCircle2,
      tone: 'text-emerald-800 bg-emerald-50',
    },
    {
      label: "Today's Unique Users",
      value: kpis.todayUniqueUsers,
      sub: data?.todayIstDate ? `IST · ${formatIstDateOnly(data.todayIstDate)}` : 'IST Today',
      icon: UserCheck,
      tone: 'text-amber-800 bg-amber-50',
    },
    {
      label: "Today's Status Checks",
      value: kpis.todayStatusChecks,
      sub: 'Verified checks today (IST)',
      icon: Activity,
      tone: 'text-blue-900 bg-blue-50',
    },
    {
      label: 'First-Time Users',
      value: kpis.firstTimeUsers,
      sub: 'Single verified check recorded',
      icon: UserPlus,
      tone: 'text-slate-800 bg-slate-100',
    },
    {
      label: 'Repeat Users',
      value: kpis.repeatUsers,
      sub: '2 or more verified checks',
      icon: Users,
      tone: 'text-amber-800 bg-amber-50',
    },
    {
      label: 'Detailed Claim Views',
      value: kpis.detailedClaimViews,
      sub: 'Individual claim inspections',
      icon: Eye,
      tone: 'text-teal-800 bg-teal-50',
    },
    {
      label: 'Failed Verification Attempts',
      value: kpis.failedVerificationAttempts,
      sub: 'Invalid & blocked attempts',
      icon: ShieldAlert,
      tone: 'text-red-800 bg-red-50',
    },
  ];

  return (
    <div className="space-y-6">
      {/* KPI Grid */}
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
                <div className="mt-1.5 text-2xl font-bold text-slate-900 tabular-nums">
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

      {/* Charts + Device Breakdown */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center justify-between flex-wrap gap-3 mb-4">
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Portal Utilization Trends
              </h3>
              <p className="text-xs text-slate-500">
                Aggregated in Indian Standard Time (IST) · Deduplicated across page refreshes
              </p>
            </div>
            <div className="inline-flex items-center p-1 bg-slate-100 rounded-lg border border-slate-200">
              <button
                type="button"
                onClick={() => setChartTab('daily')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                  chartTab === 'daily'
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Daily (30 Days)
              </button>
              <button
                type="button"
                onClick={() => setChartTab('monthly')}
                className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors whitespace-nowrap ${
                  chartTab === 'monthly'
                    ? 'bg-slate-900 text-white'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Monthly (12 Months)
              </button>
            </div>
          </div>

          {chartTab === 'daily' ? (
            <DailyUsageBarChart data={data?.dailySeries || []} />
          ) : (
            <MonthlyUsageBarChart data={data?.monthlySeries || []} />
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-5">
          <div className="flex items-center gap-2 mb-4">
            <MonitorSmartphone className="w-4 h-4 text-blue-900" />
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Mobile vs Desktop Usage
              </h3>
              <p className="text-xs text-slate-500">Verified claim status checks</p>
            </div>
          </div>
          <DeviceUsageBreakdown
            stats={
              data?.deviceStats ?? { mobile: 0, desktop: 0, tablet: 0, other: 0, total: 0 }
            }
          />
        </div>
      </div>

      {/* Recent Activity Feed */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between flex-wrap gap-2">
          <div>
            <h3 className="text-base font-semibold text-slate-900">Recent Activity Feed</h3>
            <p className="text-xs text-slate-500">
              Latest server-recorded portal events (180-day detailed log retention · No banking or medical details stored)
            </p>
          </div>
          <span className="text-xs text-slate-500 tabular-nums">
            Showing {data?.recentActivity?.length || 0} recent events
          </span>
        </div>

        {!data || data.recentActivity.length === 0 ? (
          <div className="px-6 py-10 text-center">
            <p className="text-sm font-medium text-slate-700">No portal activity recorded yet</p>
            <p className="text-xs text-slate-500 mt-1">
              When personnel verify their identity or inspect claims on the public portal, verified activity entries will appear here in real time.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm text-left">
              <thead className="bg-slate-50 text-xs font-semibold text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="px-4 py-2.5 whitespace-nowrap">Timestamp (IST)</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">CISF No.</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">Rank &amp; Name</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">Coy.</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">Activity</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">Device</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">Outcome</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.recentActivity.map((ev) => (
                  <tr key={ev.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-2.5 text-xs font-mono text-slate-600 tabular-nums whitespace-nowrap">
                      {formatIstDateTime(ev.createdAt)}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-xs font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                      {ev.cisfNo || '—'}
                    </td>
                    <td className="px-4 py-2.5 text-slate-800 whitespace-nowrap">
                      {ev.rank ? `${ev.rank} ` : ''}
                      {ev.name || '—'}
                    </td>
                    <td className="px-4 py-2.5 text-xs text-slate-600 whitespace-nowrap">
                      {ev.coy || 'Unassigned'}
                    </td>
                    <td className="px-4 py-2.5 text-xs font-medium text-slate-800 whitespace-nowrap">
                      {formatEventLabel(ev.eventType, ev.outcome)}
                    </td>
                    <td className="px-4 py-2.5 text-xs text-slate-600 whitespace-nowrap">
                      {ev.deviceType}
                      {ev.browserFamily && ev.browserFamily !== 'Other'
                        ? ` · ${ev.browserFamily}`
                        : ''}
                    </td>
                    <td className="px-4 py-2.5 text-xs font-semibold whitespace-nowrap">
                      {ev.outcome === 'success' ? (
                        <span className="text-emerald-700">Verified</span>
                      ) : ev.outcome === 'blocked' ? (
                        <span className="text-red-700">Blocked</span>
                      ) : (
                        <span className="text-amber-700">Failed</span>
                      )}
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
