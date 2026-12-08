import React, { useMemo, useState } from 'react';
import { Clock, History, Search, X } from 'lucide-react';
import { WRITER_COY_OPTIONS } from '../../types/cghs';
import type {
  PersonnelAccessSummaryRow,
  PortalPersonnelHistoryResponse,
  PortalPersonnelTimelineResponse,
} from '../../types/portalMonitoring';
import { formatEventLabel, formatIstDateTime } from './monitoringFormatters';

interface PersonnelAccessHistoryViewProps {
  data: PortalPersonnelHistoryResponse | null;
  loading: boolean;
  onFetchTimeline: (cisfNo: string) => Promise<PortalPersonnelTimelineResponse | null>;
}

export function PersonnelAccessHistoryView({
  data,
  loading,
  onFetchTimeline,
}: PersonnelAccessHistoryViewProps) {
  const [search, setSearch] = useState('');
  const [coyFilter, setCoyFilter] = useState('all');
  const [selectedPerson, setSelectedPerson] = useState<PersonnelAccessSummaryRow | null>(null);
  const [timeline, setTimeline] = useState<PortalPersonnelTimelineResponse | null>(null);
  const [timelineLoading, setTimelineLoading] = useState(false);

  const filteredRows = useMemo(() => {
    const rows = data?.rows || [];
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (coyFilter !== 'all' && (r.coy || 'Unassigned') !== coyFilter) return false;
      if (!q) return true;
      return (
        r.cisfNo.toLowerCase().includes(q) ||
        r.name.toLowerCase().includes(q) ||
        r.rank.toLowerCase().includes(q) ||
        r.coy.toLowerCase().includes(q)
      );
    });
  }, [data, search, coyFilter]);

  const handleOpenTimeline = async (row: PersonnelAccessSummaryRow) => {
    setSelectedPerson(row);
    setTimelineLoading(true);
    setTimeline(null);
    const res = await onFetchTimeline(row.cisfNo);
    setTimeline(res);
    setTimelineLoading(false);
  };

  return (
    <div className="space-y-4">
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search by CISF No., Rank, or Name..."
            className="w-full pl-9 pr-3 py-2 text-sm border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-900/20 focus:border-blue-900"
          />
        </div>

        <div className="flex items-center gap-3 flex-wrap">
          <select
            value={coyFilter}
            onChange={(e) => setCoyFilter(e.target.value)}
            aria-label="Filter by Coy"
            className="px-3 py-2 text-sm border border-slate-300 rounded-lg bg-white text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-900/20"
          >
            <option value="all">All Coys</option>
            {WRITER_COY_OPTIONS.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
            <option value="Unassigned">Unassigned</option>
          </select>

          <span className="text-xs text-slate-500 tabular-nums whitespace-nowrap">
            {filteredRows.length} personnel
          </span>
        </div>
      </div>

      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {loading && !data ? (
          <div className="p-8 text-center text-sm text-slate-500">
            Loading personnel access history...
          </div>
        ) : filteredRows.length === 0 ? (
          <div className="px-6 py-12 text-center">
            <History className="w-8 h-8 text-slate-300 mx-auto mb-2" />
            <p className="text-sm font-medium text-slate-700">
              No personnel access records match your filter
            </p>
            <p className="text-xs text-slate-500 mt-1">
              Personnel records appear once verified claim status checks are logged on the portal.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm text-left">
              <thead className="bg-slate-50 text-xs font-semibold text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="px-4 py-3 whitespace-nowrap">CISF No.</th>
                  <th className="px-4 py-3 whitespace-nowrap">Rank</th>
                  <th className="px-4 py-3 whitespace-nowrap">Name</th>
                  <th className="px-4 py-3 whitespace-nowrap">Coy.</th>
                  <th className="px-4 py-3 whitespace-nowrap">First Access (IST)</th>
                  <th className="px-4 py-3 whitespace-nowrap">Last Access (IST)</th>
                  <th className="px-4 py-3 text-right whitespace-nowrap">Total Checks</th>
                  <th className="px-4 py-3 text-right whitespace-nowrap">Detailed Views</th>
                  <th className="px-4 py-3 text-right whitespace-nowrap">Timeline</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredRows.map((row) => (
                  <tr
                    key={row.cisfNo}
                    onClick={() => void handleOpenTimeline(row)}
                    className="hover:bg-slate-50/90 cursor-pointer transition-colors"
                  >
                    <td className="px-4 py-2.5 font-mono text-xs font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                      {row.cisfNo}
                    </td>
                    <td className="px-4 py-2.5 text-slate-700 whitespace-nowrap">{row.rank}</td>
                    <td className="px-4 py-2.5 font-medium text-slate-900 whitespace-nowrap">
                      {row.name}
                    </td>
                    <td className="px-4 py-2.5 text-slate-600 whitespace-nowrap">{row.coy}</td>
                    <td className="px-4 py-2.5 text-xs font-mono text-slate-600 tabular-nums whitespace-nowrap">
                      {formatIstDateTime(row.firstAccessAt)}
                    </td>
                    <td className="px-4 py-2.5 text-xs font-mono text-slate-600 tabular-nums whitespace-nowrap">
                      {formatIstDateTime(row.lastAccessAt)}
                    </td>
                    <td className="px-4 py-2.5 text-right font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                      {row.totalChecks}
                    </td>
                    <td className="px-4 py-2.5 text-right font-semibold text-teal-800 tabular-nums whitespace-nowrap">
                      {row.detailedClaimViews}
                    </td>
                    <td className="px-4 py-2.5 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleOpenTimeline(row);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-blue-900 bg-blue-50 hover:bg-blue-100 rounded-md transition-colors"
                      >
                        <Clock className="w-3.5 h-3.5" />
                        <span>View</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Individual Activity Timeline Drawer / Modal */}
      {selectedPerson && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex justify-end"
          onClick={() => setSelectedPerson(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Personnel Activity Timeline"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-lg bg-white h-full shadow-2xl border-l border-slate-200 flex flex-col"
          >
            <div className="px-5 py-4 bg-slate-900 text-white flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="text-xs text-amber-400 font-semibold tracking-wide uppercase">
                  Individual Activity Timeline (IST)
                </div>
                <h4 className="text-base font-bold truncate mt-0.5">
                  {selectedPerson.rank} {selectedPerson.name}
                </h4>
                <div className="text-xs text-slate-300 mt-0.5 flex items-center gap-2 font-mono">
                  <span>CISF {selectedPerson.cisfNo}</span>
                  <span aria-hidden="true">·</span>
                  <span>{selectedPerson.coy}</span>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedPerson(null)}
                aria-label="Close activity timeline"
                className="p-1.5 rounded-lg text-slate-300 hover:text-white hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-3 p-4 bg-slate-50 border-b border-slate-200 text-xs">
              <div>
                <div className="text-slate-500">Total Status Checks</div>
                <div className="text-lg font-bold text-slate-900 tabular-nums">
                  {selectedPerson.totalChecks}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Detailed Claim Views</div>
                <div className="text-lg font-bold text-teal-800 tabular-nums">
                  {selectedPerson.detailedClaimViews}
                </div>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-5">
              {timelineLoading ? (
                <div className="py-10 text-center text-sm text-slate-500">
                  Loading IST activity timeline...
                </div>
              ) : !timeline || timeline.events.length === 0 ? (
                <div className="py-10 text-center text-sm text-slate-500">
                  No timeline events found within the active retention window.
                </div>
              ) : (
                <ol className="space-y-4">
                  {timeline.events.map((ev) => (
                    <li
                      key={ev.id}
                      className="pb-4 border-b border-slate-100 last:border-b-0 flex items-start justify-between gap-3"
                    >
                      <div className="min-w-0">
                        <div className="text-sm font-semibold text-slate-900">
                          {formatEventLabel(ev.eventType, ev.outcome)}
                        </div>
                        <div className="text-xs text-slate-500 mt-0.5 flex items-center gap-2 flex-wrap">
                          <span className="font-mono">{formatIstDateTime(ev.createdAt)}</span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {ev.deviceType}
                            {ev.browserFamily && ev.browserFamily !== 'Other'
                              ? ` (${ev.browserFamily})`
                              : ''}
                          </span>
                        </div>
                      </div>
                      <span
                        className={`text-xs font-semibold shrink-0 ${
                          ev.outcome === 'success'
                            ? 'text-emerald-700'
                            : ev.outcome === 'blocked'
                              ? 'text-red-700'
                              : 'text-amber-700'
                        }`}
                      >
                        {ev.outcome === 'success'
                          ? 'Success'
                          : ev.outcome === 'blocked'
                            ? 'Blocked'
                            : 'Failed'}
                      </span>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
