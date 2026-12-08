import React, { useState } from 'react';
import { Building2, ChevronDown, ChevronUp, Users } from 'lucide-react';
import type { PortalCoyUtilizationResponse } from '../../types/portalMonitoring';

interface CoyUtilizationViewProps {
  data: PortalCoyUtilizationResponse | null;
  loading: boolean;
  onSelectCoyNotAccessed: (coy: string) => Promise<void>;
}

export function CoyUtilizationView({
  data,
  loading,
  onSelectCoyNotAccessed,
}: CoyUtilizationViewProps) {
  const [expandedCoy, setExpandedCoy] = useState<string>('');
  const [notAccessedSearch, setNotAccessedSearch] = useState('');
  const [drawerLoading, setDrawerLoading] = useState(false);

  const totals = data?.totals ?? {
    totalStrength: 0,
    uniquePersonnelAccessed: 0,
    notYetAccessed: 0,
    utilizationPercent: 0,
    totalStatusChecks: 0,
    totalDetailViews: 0,
  };

  const rows = data?.rows || [];

  const handleToggleCoy = async (coy: string) => {
    if (expandedCoy === coy) {
      setExpandedCoy('');
      setNotAccessedSearch('');
      return;
    }
    setExpandedCoy(coy);
    setNotAccessedSearch('');
    setDrawerLoading(true);
    await onSelectCoyNotAccessed(coy);
    setDrawerLoading(false);
  };

  const filteredNotAccessed = (data?.notAccessedList || []).filter((p) => {
    const q = notAccessedSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      p.cisfNo.toLowerCase().includes(q) ||
      p.fullName.toLowerCase().includes(q) ||
      p.rank.toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6">
      {/* Unit Summary Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-medium text-slate-500">Total Nominal Roll Strength</div>
          <div className="mt-1.5 text-2xl font-bold text-slate-900 tabular-nums">
            {loading && !data ? '—' : totals.totalStrength.toLocaleString('en-IN')}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">Active unit personnel on roll</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-medium text-slate-500">Unique Personnel Accessed</div>
          <div className="mt-1.5 text-2xl font-bold text-emerald-800 tabular-nums">
            {loading && !data ? '—' : totals.uniquePersonnelAccessed.toLocaleString('en-IN')}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">Verified at least once on portal</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-medium text-slate-500">Not Yet Accessed</div>
          <div className="mt-1.5 text-2xl font-bold text-amber-800 tabular-nums">
            {loading && !data ? '—' : totals.notYetAccessed.toLocaleString('en-IN')}
          </div>
          <div className="mt-1 text-[11px] text-slate-500">Remaining Nominal Roll personnel</div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-medium text-slate-500">Overall Unit Utilization</div>
          <div className="mt-1.5 text-2xl font-bold text-blue-900 tabular-nums">
            {loading && !data ? '—' : `${totals.utilizationPercent.toFixed(1)}%`}
          </div>
          <div className="mt-2 h-1.5 w-full bg-slate-100 rounded-full overflow-hidden">
            <div
              className="h-full bg-amber-600 rounded-full"
              style={{ width: `${Math.min(100, Math.max(0, totals.utilizationPercent))}%` }}
            />
          </div>
        </div>
      </div>

      {/* Coy-wise Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2">
            <Building2 className="w-4 h-4 text-blue-900" />
            <div>
              <h3 className="text-base font-semibold text-slate-900">
                Coy-wise Portal Utilization
              </h3>
              <p className="text-xs text-slate-500">
                Computed directly from Coy-wise Nominal Roll strength and verified portal access logs
              </p>
            </div>
          </div>
          <span className="text-xs text-slate-500">
            Click a Coy row to view personnel not yet recorded as accessing the portal
          </span>
        </div>

        {loading && !data ? (
          <div className="p-8 text-center text-sm text-slate-500">
            Calculating Coy-wise utilization from Nominal Roll...
          </div>
        ) : rows.length === 0 ? (
          <div className="px-6 py-10 text-center">
            <Users className="w-8 h-8 text-slate-300 mx-auto mb-2" />
            <p className="text-sm font-medium text-slate-700">No Nominal Roll records found</p>
            <p className="text-xs text-slate-500 mt-1">
              Upload Coy-wise Nominal Roll data to track Coy strength and portal adoption.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm text-left">
              <thead className="bg-slate-50 text-xs font-semibold text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="px-4 py-3 whitespace-nowrap">Coy.</th>
                  <th className="px-4 py-3 text-right whitespace-nowrap">Total Strength</th>
                  <th className="px-4 py-3 text-right whitespace-nowrap">Unique Accessed</th>
                  <th className="px-4 py-3 text-right whitespace-nowrap">Not Yet Accessed</th>
                  <th className="px-4 py-3 whitespace-nowrap min-w-[180px]">Utilization %</th>
                  <th className="px-4 py-3 text-right whitespace-nowrap">Status Checks</th>
                  <th className="px-4 py-3 text-right whitespace-nowrap">Detail Views</th>
                  <th className="px-4 py-3 text-right whitespace-nowrap">Pending List</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((row) => {
                  const isOpen = expandedCoy === row.coy;
                  return (
                    <React.Fragment key={row.coy}>
                      <tr
                        onClick={() => void handleToggleCoy(row.coy)}
                        className={`hover:bg-slate-50/90 cursor-pointer transition-colors ${
                          isOpen ? 'bg-blue-50/40' : ''
                        }`}
                      >
                        <td className="px-4 py-3 font-semibold text-slate-900 whitespace-nowrap">
                          {row.coy}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-slate-800 tabular-nums whitespace-nowrap">
                          {row.totalStrength}
                        </td>
                        <td className="px-4 py-3 text-right font-mono font-semibold text-emerald-800 tabular-nums whitespace-nowrap">
                          {row.uniquePersonnelAccessed}
                        </td>
                        <td className="px-4 py-3 text-right font-mono font-semibold text-amber-800 tabular-nums whitespace-nowrap">
                          {row.notYetAccessed}
                        </td>
                        <td className="px-4 py-3 whitespace-nowrap">
                          <div className="flex items-center gap-2.5">
                            <div className="flex-1 h-2 bg-slate-100 rounded-full overflow-hidden">
                              <div
                                className="h-full bg-blue-900 rounded-full"
                                style={{
                                  width: `${Math.min(100, Math.max(0, row.utilizationPercent))}%`,
                                }}
                              />
                            </div>
                            <span className="text-xs font-mono font-semibold text-slate-800 tabular-nums w-12 text-right">
                              {row.utilizationPercent.toFixed(1)}%
                            </span>
                          </div>
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-slate-700 tabular-nums whitespace-nowrap">
                          {row.totalStatusChecks}
                        </td>
                        <td className="px-4 py-3 text-right font-mono text-slate-700 tabular-nums whitespace-nowrap">
                          {row.totalDetailViews}
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleToggleCoy(row.coy);
                            }}
                            className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-md"
                          >
                            <span>{isOpen ? 'Hide' : 'Inspect'}</span>
                            {isOpen ? (
                              <ChevronUp className="w-3.5 h-3.5" />
                            ) : (
                              <ChevronDown className="w-3.5 h-3.5" />
                            )}
                          </button>
                        </td>
                      </tr>

                      {isOpen && (
                        <tr>
                          <td colSpan={8} className="bg-slate-50/80 px-5 py-4 border-t border-slate-200">
                            <div className="flex items-center justify-between flex-wrap gap-2 mb-3">
                              <div className="text-xs font-semibold text-slate-800">
                                {row.coy} — Personnel Not Yet Recorded as Accessing Portal (
                                {row.notYetAccessed})
                              </div>
                              {(data?.notAccessedList?.length || 0) > 0 && (
                                <input
                                  type="text"
                                  value={notAccessedSearch}
                                  onChange={(e) => setNotAccessedSearch(e.target.value)}
                                  placeholder="Filter CISF No. or Name..."
                                  className="px-2.5 py-1 text-xs border border-slate-300 rounded-md bg-white focus:outline-none focus:ring-1 focus:ring-blue-900"
                                />
                              )}
                            </div>

                            {drawerLoading || data?.selectedCoy !== row.coy ? (
                              <div className="text-xs text-slate-500 py-3">
                                Loading personnel list...
                              </div>
                            ) : filteredNotAccessed.length === 0 ? (
                              <div className="text-xs text-slate-600 py-2">
                                {row.totalStrength === 0
                                  ? 'No personnel mapped to this Coy in the Nominal Roll yet.'
                                  : row.notYetAccessed === 0
                                    ? 'All personnel in this Coy have accessed the portal.'
                                    : 'No personnel match your search filter.'}
                              </div>
                            ) : (
                              <div className="max-h-64 overflow-y-auto border border-slate-200 rounded-lg bg-white">
                                <table className="w-full text-xs text-left">
                                  <thead className="bg-slate-50 text-slate-600 border-b border-slate-200 sticky top-0">
                                    <tr>
                                      <th className="px-3 py-2">CISF No.</th>
                                      <th className="px-3 py-2">Rank</th>
                                      <th className="px-3 py-2">Name</th>
                                      <th className="px-3 py-2">Coy.</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y divide-slate-100">
                                    {filteredNotAccessed.map((p) => (
                                      <tr key={p.cisfNo}>
                                        <td className="px-3 py-1.5 font-mono font-semibold text-slate-900 tabular-nums">
                                          {p.cisfNo}
                                        </td>
                                        <td className="px-3 py-1.5 text-slate-700">{p.rank}</td>
                                        <td className="px-3 py-1.5 text-slate-900">{p.fullName}</td>
                                        <td className="px-3 py-1.5 text-slate-600">{p.coy}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            )}
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}

                <tr className="bg-slate-900 text-white font-semibold">
                  <td className="px-4 py-3 whitespace-nowrap">Grand Total (Unit)</td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums whitespace-nowrap">
                    {totals.totalStrength}
                  </td>
                  <td className="px-4 py-3 text-right font-mono text-emerald-300 tabular-nums whitespace-nowrap">
                    {totals.uniquePersonnelAccessed}
                  </td>
                  <td className="px-4 py-3 text-right font-mono text-amber-300 tabular-nums whitespace-nowrap">
                    {totals.notYetAccessed}
                  </td>
                  <td className="px-4 py-3 font-mono tabular-nums whitespace-nowrap">
                    {totals.utilizationPercent.toFixed(1)}%
                  </td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums whitespace-nowrap">
                    {totals.totalStatusChecks}
                  </td>
                  <td className="px-4 py-3 text-right font-mono tabular-nums whitespace-nowrap">
                    {totals.totalDetailViews}
                  </td>
                  <td className="px-4 py-3" />
                </tr>
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
