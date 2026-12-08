import React, { useMemo, useState } from 'react';
import { FileSpreadsheet, Filter, Printer, RotateCcw } from 'lucide-react';
import { WRITER_COY_OPTIONS } from '../../types/cghs';
import type { PortalMisReportResponse } from '../../types/portalMonitoring';
import {
  exportMisReportToExcel,
  formatIstDateOnly,
  formatIstDateTime,
} from './monitoringFormatters';

export interface MisFilterValues {
  fromDate: string;
  toDate: string;
  month: string;
  year: string;
  coy: string;
}

interface MisReportsViewProps {
  data: PortalMisReportResponse | null;
  loading: boolean;
  onApplyFilters: (filters: MisFilterValues) => Promise<void>;
}

const MONTH_NAMES = [
  { num: '01', label: 'January' },
  { num: '02', label: 'February' },
  { num: '03', label: 'March' },
  { num: '04', label: 'April' },
  { num: '05', label: 'May' },
  { num: '06', label: 'June' },
  { num: '07', label: 'July' },
  { num: '08', label: 'August' },
  { num: '09', label: 'September' },
  { num: '10', label: 'October' },
  { num: '11', label: 'November' },
  { num: '12', label: 'December' },
];

export function MisReportsView({ data, loading, onApplyFilters }: MisReportsViewProps) {
  const currentYear = new Date().getFullYear();
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [year, setYear] = useState('all');
  const [monthNum, setMonthNum] = useState('all');
  const [coy, setCoy] = useState('all');

  const yearOptions = useMemo(
    () => [String(currentYear), String(currentYear - 1), String(currentYear - 2)],
    [currentYear]
  );

  const buildPayload = (): MisFilterValues => {
    const resolvedYear = monthNum !== 'all' && year === 'all' ? String(currentYear) : year;
    const resolvedMonth =
      monthNum !== 'all' ? `${resolvedYear}-${monthNum}` : 'all';
    return {
      fromDate,
      toDate,
      month: resolvedMonth,
      year: resolvedYear,
      coy,
    };
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await onApplyFilters(buildPayload());
  };

  const handleReset = async () => {
    setFromDate('');
    setToDate('');
    setYear('all');
    setMonthNum('all');
    setCoy('all');
    await onApplyFilters({
      fromDate: '',
      toDate: '',
      month: 'all',
      year: 'all',
      coy: 'all',
    });
  };

  const summary = data?.summary ?? {
    totalUniquePersonnel: 0,
    totalStatusChecks: 0,
    detailedClaimViews: 0,
    failedAttempts: 0,
    blockedAttempts: 0,
    firstTimeUsers: 0,
    repeatUsers: 0,
    mobileChecks: 0,
    desktopChecks: 0,
    otherDeviceChecks: 0,
  };

  return (
    <div className="space-y-6">
      {/* Filter Controls (hidden in print) */}
      <form
        onSubmit={handleSubmit}
        className="bg-white border border-slate-200 rounded-xl p-4 space-y-4 print:hidden"
      >
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div className="flex items-center gap-2">
            <Filter className="w-4 h-4 text-blue-900" />
            <h3 className="text-sm font-semibold text-slate-900">MIS Report Filters</h3>
          </div>
          <div className="flex items-center gap-2.5 flex-wrap">
            <button
              type="button"
              disabled={!data || loading}
              onClick={() => data && exportMisReportToExcel(data)}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
            >
              <FileSpreadsheet className="w-4 h-4" />
              <span>Export Excel (.xlsx)</span>
            </button>
            <button
              type="button"
              disabled={!data || loading}
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-slate-900 hover:bg-slate-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
            >
              <Printer className="w-4 h-4" />
              <span>Print Report</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3 items-end">
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1">From Date (IST)</label>
            <input
              type="date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1">To Date (IST)</label>
            <input
              type="date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1">Year</label>
            <select
              value={year}
              onChange={(e) => setYear(e.target.value)}
              className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
            >
              <option value="all">All Years</option>
              {yearOptions.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1">Month</label>
            <select
              value={monthNum}
              onChange={(e) => setMonthNum(e.target.value)}
              className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
            >
              <option value="all">All Months</option>
              {MONTH_NAMES.map((m) => (
                <option key={m.num} value={m.num}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-600 mb-1">Coy.</label>
            <select
              value={coy}
              onChange={(e) => setCoy(e.target.value)}
              className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
            >
              <option value="all">All Coys</option>
              {WRITER_COY_OPTIONS.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
              <option value="Unassigned">Unassigned</option>
            </select>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="submit"
              disabled={loading}
              className="flex-1 px-3 py-2 text-xs font-semibold text-white bg-blue-900 hover:bg-blue-800 disabled:opacity-50 rounded-lg transition-colors"
            >
              {loading ? 'Loading...' : 'Apply'}
            </button>
            <button
              type="button"
              onClick={() => void handleReset()}
              title="Reset filters"
              className="p-2 border border-slate-300 rounded-lg text-slate-600 hover:bg-slate-100"
            >
              <RotateCcw className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </form>

      {/* Printable Official MIS Report Body */}
      <div className="bg-white border border-slate-200 rounded-xl p-6 space-y-6 print:border-0 print:p-0">
        <div className="border-b border-slate-200 pb-4 flex flex-col sm:flex-row sm:items-end justify-between gap-2">
          <div>
            <div className="text-xs font-semibold text-amber-700 tracking-wide uppercase">
              CISF Medical Claim Portal · Management Information System
            </div>
            <h3 className="text-lg font-bold text-slate-900 mt-0.5">
              Portal Usage &amp; Activity Monitoring MIS Report
            </h3>
            <div className="text-xs text-slate-500 mt-1 flex items-center gap-2 flex-wrap">
              <span>
                Period:{' '}
                {data?.filters.fromDate || data?.filters.toDate
                  ? `${data?.filters.fromDate ? formatIstDateOnly(data.filters.fromDate) : 'Start'} to ${
                      data?.filters.toDate ? formatIstDateOnly(data.filters.toDate) : 'Present'
                    }`
                  : data?.filters.month !== 'all'
                    ? data?.filters.month
                    : data?.filters.year !== 'all'
                      ? `Year ${data?.filters.year}`
                      : 'All Available Records'}
              </span>
              <span aria-hidden="true">·</span>
              <span>Coy: {data?.filters.coy === 'all' ? 'All Coys' : data?.filters.coy}</span>
            </div>
          </div>
          <div className="text-xs font-mono text-slate-500">
            Generated: {data?.generatedAt ? formatIstDateTime(data.generatedAt) : '—'}
          </div>
        </div>

        {/* Summary Metrics */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
          {[
            { label: 'Unique Personnel', val: summary.totalUniquePersonnel },
            { label: 'Status Checks', val: summary.totalStatusChecks },
            { label: 'Detailed Views', val: summary.detailedClaimViews },
            { label: 'First-Time / Repeat', val: `${summary.firstTimeUsers} / ${summary.repeatUsers}` },
            {
              label: 'Failed / Blocked',
              val: `${summary.failedAttempts} / ${summary.blockedAttempts}`,
            },
          ].map((item) => (
            <div key={item.label} className="border border-slate-200 rounded-lg p-3 bg-slate-50/50">
              <div className="text-[11px] font-medium text-slate-500">{item.label}</div>
              <div className="mt-1 text-base font-bold text-slate-900 tabular-nums">
                {typeof item.val === 'number' ? item.val.toLocaleString('en-IN') : item.val}
              </div>
            </div>
          ))}
        </div>

        {/* Coy Breakdown Section */}
        <div>
          <h4 className="text-sm font-semibold text-slate-900 mb-2.5">
            Coy-wise Utilization Breakdown
          </h4>
          <div className="overflow-x-auto border border-slate-200 rounded-lg">
            <table className="w-full text-xs text-left">
              <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="px-3 py-2">Coy.</th>
                  <th className="px-3 py-2 text-right">Strength</th>
                  <th className="px-3 py-2 text-right">Unique Accessed</th>
                  <th className="px-3 py-2 text-right">Not Accessed</th>
                  <th className="px-3 py-2 text-right">Utilization %</th>
                  <th className="px-3 py-2 text-right">Checks</th>
                  <th className="px-3 py-2 text-right">Detail Views</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {(data?.coyBreakdown || []).map((c) => (
                  <tr key={c.coy}>
                    <td className="px-3 py-2 font-semibold text-slate-900">{c.coy}</td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">{c.totalStrength}</td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums text-emerald-800">
                      {c.uniquePersonnelAccessed}
                    </td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums text-amber-800">
                      {c.notYetAccessed}
                    </td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums font-semibold">
                      {c.utilizationPercent.toFixed(1)}%
                    </td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">
                      {c.totalStatusChecks}
                    </td>
                    <td className="px-3 py-2 text-right font-mono tabular-nums">
                      {c.totalDetailViews}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Daily Activity Summary */}
        <div>
          <h4 className="text-sm font-semibold text-slate-900 mb-2.5">
            Daily Activity Summary (IST)
          </h4>
          {!data || data.dailyBreakdown.length === 0 ? (
            <div className="border border-dashed border-slate-200 rounded-lg py-6 text-center text-xs text-slate-500">
              No daily portal activity recorded for the selected filters.
            </div>
          ) : (
            <div className="overflow-x-auto border border-slate-200 rounded-lg">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="px-3 py-2">IST Date</th>
                    <th className="px-3 py-2 text-right">Status Checks</th>
                    <th className="px-3 py-2 text-right">Unique Personnel</th>
                    <th className="px-3 py-2 text-right">Detailed Views</th>
                    <th className="px-3 py-2 text-right">Failed / Blocked</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.dailyBreakdown.slice(0, 60).map((d) => (
                    <tr key={d.date}>
                      <td className="px-3 py-2 font-mono text-slate-800">
                        {formatIstDateOnly(d.date)}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">
                        {d.statusChecks}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">
                        {d.uniqueUsers}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums">
                        {d.detailViews}
                      </td>
                      <td className="px-3 py-2 text-right font-mono tabular-nums text-red-700">
                        {d.failedAttempts}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
