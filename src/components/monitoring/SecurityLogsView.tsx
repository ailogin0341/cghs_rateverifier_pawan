import React, { useMemo, useState } from 'react';
import { CheckCircle2, Lock, Search, ShieldAlert, ShieldCheck, Unlock } from 'lucide-react';
import type { PortalSecurityMonitoringResponse } from '../../types/portalMonitoring';
import {
  formatDurationSeconds,
  formatEventLabel,
  formatIstDateTime,
} from './monitoringFormatters';

interface SecurityLogsViewProps {
  data: PortalSecurityMonitoringResponse | null;
  loading: boolean;
}

export function SecurityLogsView({ data, loading }: SecurityLogsViewProps) {
  const [outcomeFilter, setOutcomeFilter] = useState<'all' | 'success' | 'failed' | 'blocked'>('all');
  const [search, setSearch] = useState('');

  const summary = data?.summary ?? {
    totalAttempts: 0,
    successfulVerifications: 0,
    failedAttempts: 0,
    blockedAttempts: 0,
    activeLockoutsCount: 0,
  };

  const filteredLogs = useMemo(() => {
    const rows = data?.logs || [];
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (outcomeFilter !== 'all' && r.outcome !== outcomeFilter) return false;
      if (!q) return true;
      return (
        r.cisfNo.toLowerCase().includes(q) ||
        r.name.toLowerCase().includes(q) ||
        r.coy.toLowerCase().includes(q)
      );
    });
  }, [data, outcomeFilter, search]);

  return (
    <div className="space-y-6">
      {/* Separate Successful vs Failed vs Blocked KPIs */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-start justify-between">
          <div>
            <div className="text-xs font-medium text-slate-500">Successful Verifications</div>
            <div className="mt-1.5 text-2xl font-bold text-emerald-800 tabular-nums">
              {loading && !data ? '—' : summary.successfulVerifications.toLocaleString('en-IN')}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">Verified sessions granted</div>
          </div>
          <div className="p-2 rounded-lg bg-emerald-50 text-emerald-700">
            <ShieldCheck className="w-4 h-4" />
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-start justify-between">
          <div>
            <div className="text-xs font-medium text-slate-500">Failed Attempts</div>
            <div className="mt-1.5 text-2xl font-bold text-amber-800 tabular-nums">
              {loading && !data ? '—' : summary.failedAttempts.toLocaleString('en-IN')}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">Mismatched CISF / last-4</div>
          </div>
          <div className="p-2 rounded-lg bg-amber-50 text-amber-700">
            <ShieldAlert className="w-4 h-4" />
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-start justify-between">
          <div>
            <div className="text-xs font-medium text-slate-500">Blocked Attempts</div>
            <div className="mt-1.5 text-2xl font-bold text-red-700 tabular-nums">
              {loading && !data ? '—' : summary.blockedAttempts.toLocaleString('en-IN')}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">Rejected during lockout</div>
          </div>
          <div className="p-2 rounded-lg bg-red-50 text-red-700">
            <Lock className="w-4 h-4" />
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 flex items-start justify-between">
          <div>
            <div className="text-xs font-medium text-slate-500">Currently Locked CISF Nos.</div>
            <div className="mt-1.5 text-2xl font-bold text-slate-900 tabular-nums">
              {loading && !data ? '—' : summary.activeLockoutsCount.toLocaleString('en-IN')}
            </div>
            <div className="mt-1 text-[11px] text-slate-500">Live read-only lockout status</div>
          </div>
          <div className="p-2 rounded-lg bg-slate-100 text-slate-700">
            <Lock className="w-4 h-4" />
          </div>
        </div>
      </div>

      {/* Read-Only Active Lockouts & Recent Unlocks */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Active Blocked Verification Status (Read-Only)
              </h3>
              <p className="text-xs text-slate-500">
                Mirrors existing verification lock state · Unlock controls remain in Admin Settings
              </p>
            </div>
          </div>

          {!data || data.activeLockouts.length === 0 ? (
            <div className="px-5 py-8 text-center">
              <CheckCircle2 className="w-6 h-6 text-emerald-600 mx-auto mb-1.5" />
              <p className="text-xs font-medium text-slate-700">
                No CISF Numbers are currently blocked
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="px-4 py-2.5">CISF No.</th>
                    <th className="px-4 py-2.5">Personnel</th>
                    <th className="px-4 py-2.5">Attempts</th>
                    <th className="px-4 py-2.5">Locked Until (IST)</th>
                    <th className="px-4 py-2.5 text-right">Remaining</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.activeLockouts.map((lock) => (
                    <tr key={lock.lockId}>
                      <td className="px-4 py-2.5 font-mono font-semibold text-slate-900 tabular-nums">
                        {lock.cisfNo || '—'}
                      </td>
                      <td className="px-4 py-2.5 text-slate-700">
                        {lock.rank ? `${lock.rank} ` : ''}
                        {lock.name || '—'}
                        {lock.coy ? ` · ${lock.coy}` : ''}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-red-700 font-semibold tabular-nums">
                        {lock.failCount}/{lock.maxAttempts}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-slate-600 tabular-nums">
                        {formatIstDateTime(lock.lockedUntil)}
                      </td>
                      <td className="px-4 py-2.5 text-right font-mono font-semibold text-amber-800 tabular-nums">
                        {formatDurationSeconds(lock.remainingSeconds)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex items-center gap-2">
            <Unlock className="w-4 h-4 text-blue-900" />
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Recent Unlock Activity</h3>
              <p className="text-xs text-slate-500">
                Audit trail of Administrator &amp; User verification unlocks
              </p>
            </div>
          </div>

          {!data || data.recentUnlockLogs.length === 0 ? (
            <div className="px-5 py-8 text-center text-xs text-slate-500">
              No recent verification unlock events recorded.
            </div>
          ) : (
            <div className="divide-y divide-slate-100 max-h-64 overflow-y-auto">
              {data.recentUnlockLogs.map((u) => (
                <div key={u.id} className="px-4 py-2.5 text-xs">
                  <div className="font-medium text-slate-800">{u.details}</div>
                  <div className="text-slate-500 mt-0.5 font-mono">
                    {formatIstDateTime(u.createdAt)} · by {u.adminUsername}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Verification Attempt Logs */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h3 className="text-base font-semibold text-slate-900">
              Verification Attempt Log
            </h3>
            <p className="text-xs text-slate-500">
              Audit of successful and failed identity verifications (no account digits or secrets stored)
            </p>
          </div>

          <div className="flex items-center gap-2.5 flex-wrap">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="CISF No. or Name..."
                className="pl-8 pr-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-900/20"
              />
            </div>

            <div className="inline-flex items-center p-1 bg-slate-100 rounded-lg border border-slate-200">
              {(['all', 'success', 'failed', 'blocked'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  onClick={() => setOutcomeFilter(st)}
                  className={`px-2.5 py-1 text-xs font-semibold rounded-md capitalize transition-colors ${
                    outcomeFilter === st
                      ? 'bg-slate-900 text-white'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>
          </div>
        </div>

        {loading && !data ? (
          <div className="p-8 text-center text-sm text-slate-500">
            Loading verification logs...
          </div>
        ) : filteredLogs.length === 0 ? (
          <div className="px-6 py-10 text-center">
            <p className="text-sm font-medium text-slate-700">
              No verification log entries match your filter
            </p>
            <p className="text-xs text-slate-500 mt-1">
              Successful, failed, and blocked verification attempts will appear here automatically.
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
                  <th className="px-4 py-2.5 whitespace-nowrap">Event</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">Device</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">Outcome</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredLogs.map((ev) => (
                  <tr key={ev.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-2.5 font-mono text-xs text-slate-600 tabular-nums whitespace-nowrap">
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
                    <td className="px-4 py-2.5 text-xs text-slate-700 whitespace-nowrap">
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
                        <span className="text-emerald-700">Success</span>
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
