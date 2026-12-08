import React, { useEffect, useMemo, useState } from 'react';
import {
  Building2,
  Calendar,
  CheckCircle2,
  Clock,
  Edit2,
  Eye,
  History,
  Inbox,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import {
  User,
  WRITER_COY_OPTIONS,
  WriterClaimItem,
  WriterClaimStatus,
  WriterClaimSubmission,
} from '../types/cghs';
import { inr } from '../utils/calculations';
import {
  WRITER_VERIFICATION_CHECKBOXES,
  extractActiveVerificationDeclaration,
  getApplicationClaimItems,
  getApplicationGrandTotal,
  getReturnReason,
} from '../utils/writerClaimHelpers';

export type ConsolidatedStatusFilter =
  | 'All'
  | 'Pending'
  | 'Forwarded'
  | 'Under Review'
  | 'Accepted'
  | 'Returned'
  | 'Received';

interface FlattenedClaimRow {
  rowKey: string;
  claim: WriterClaimSubmission;
  item: WriterClaimItem;
  forwardedTs: number;
  forwardedDateKey: string;
  forwardedDateDisplay: string;
  forwardedTimeDisplay: string;
  returnReason: string;
}

const CONSOLIDATED_STATUS_META: Record<
  WriterClaimStatus,
  { bg: string; text: string; border: string; label: string }
> = {
  Forwarded: {
    bg: 'bg-orange-50',
    text: 'text-orange-800',
    border: 'border-orange-200',
    label: 'Forwarded',
  },
  'Under Review': {
    bg: 'bg-blue-50',
    text: 'text-blue-800',
    border: 'border-blue-200',
    label: 'Under Review',
  },
  Accepted: {
    bg: 'bg-emerald-50',
    text: 'text-emerald-800',
    border: 'border-emerald-200',
    label: 'Accepted',
  },
  Returned: {
    bg: 'bg-red-50',
    text: 'text-red-800',
    border: 'border-red-200',
    label: 'Returned',
  },
  Received: {
    bg: 'bg-slate-100',
    text: 'text-slate-700',
    border: 'border-slate-200',
    label: 'Draft',
  },
};

export function ConsolidatedStatusBadge({ status }: { status: WriterClaimStatus }) {
  const meta = CONSOLIDATED_STATUS_META[status] || CONSOLIDATED_STATUS_META.Forwarded;
  const Icon =
    status === 'Accepted'
      ? CheckCircle2
      : status === 'Returned'
        ? RotateCcw
        : status === 'Under Review'
          ? Clock
          : Send;

  return (
    <span
      className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-semibold border whitespace-nowrap ${meta.bg} ${meta.text} ${meta.border}`}
    >
      <Icon className="w-3 h-3 shrink-0" />
      <span>{meta.label}</span>
    </span>
  );
}

function getLocalDateKey(raw?: string | null): string {
  if (!raw) return '';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return '';
  const yyyy = dt.getFullYear();
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const dd = String(dt.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function formatDateParts(raw?: string | null): { date: string; time: string } {
  if (!raw) return { date: '—', time: '' };
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return { date: String(raw), time: '' };
  return {
    date: dt.toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }),
    time: dt.toLocaleTimeString('en-IN', {
      hour: '2-digit',
      minute: '2-digit',
    }),
  };
}

function formatDateTimeFull(raw?: string | null): string {
  if (!raw) return '—';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return String(raw);
  return dt.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

interface ConsolidatedForwardedClaimsTableProps {
  claims: WriterClaimSubmission[];
  currentUser: User;
  loading: boolean;
  title?: string;
  subtitle?: string;
  emptyMessage?: string;
  allowDraftTab?: boolean;
  busyClaimId?: string | null;
  initialStatusFilter?: ConsolidatedStatusFilter;
  statusFilterTrigger?: number;
  onRefresh: () => void;
  onViewDetails: (claim: WriterClaimSubmission) => void;
  onReviewAction?: (
    claim: WriterClaimSubmission,
    nextStatus: 'Under Review' | 'Accepted' | 'Returned'
  ) => void;
  onWriterEditClaim?: (claim: WriterClaimSubmission) => void;
  onWriterForwardClaim?: (claim: WriterClaimSubmission) => void;
  onDeleteClaimItem?: (claim: WriterClaimSubmission, item: WriterClaimItem) => void;
}

export function ConsolidatedForwardedClaimsTable({
  claims,
  currentUser,
  loading,
  title = 'Forwarded Applications',
  subtitle = 'Consolidated individual claim monitoring list',
  emptyMessage = 'No forwarded applications match your current filter.',
  allowDraftTab = false,
  busyClaimId = null,
  initialStatusFilter,
  statusFilterTrigger,
  onRefresh,
  onViewDetails,
  onReviewAction,
  onWriterEditClaim,
  onWriterForwardClaim,
  onDeleteClaimItem,
}: ConsolidatedForwardedClaimsTableProps) {
  const [statusFilter, setStatusFilter] = useState<ConsolidatedStatusFilter>(
    initialStatusFilter || 'All'
  );
  const [coyFilter, setCoyFilter] = useState<string>('All');
  const [dateFilter, setDateFilter] = useState<string>('');
  const [searchTerm, setSearchTerm] = useState<string>('');

  useEffect(() => {
    if (statusFilterTrigger) {
      setStatusFilter(initialStatusFilter || 'All');
    }
  }, [initialStatusFilter, statusFilterTrigger]);

  const isUnitStaff =
    (currentUser.role === 'admin' || currentUser.role === 'user') && Boolean(onReviewAction);
  const isWriter = currentUser.role === 'writer';
  const canDeleteClaims =
    !isWriter &&
    (currentUser.role === 'admin' || currentUser.role === 'user') &&
    currentUser.status === 'active' &&
    Boolean(onDeleteClaimItem);

  const coyOptions = useMemo(() => {
    const set = new Set<string>(WRITER_COY_OPTIONS);
    for (const c of claims) {
      const coy = String(c.writerCoy || '').trim();
      if (coy) set.add(coy);
    }
    return Array.from(set);
  }, [claims]);

  // Flatten all applications into individual claim rows, latest first
  const { allActiveRows, draftRows, statusCounts } = useMemo(() => {
    const sortedApps = claims
      .filter((c) => Boolean(c && c.id))
      .slice()
      .sort((a, b) => {
        const ta = new Date(a.forwardedAt || a.updatedAt || a.createdAt || 0).getTime();
        const tb = new Date(b.forwardedAt || b.updatedAt || b.createdAt || 0).getTime();
        return (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
      });

    const active: FlattenedClaimRow[] = [];
    const drafts: FlattenedClaimRow[] = [];
    const counts = {
      all: 0,
      pending: 0,
      forwarded: 0,
      underReview: 0,
      accepted: 0,
      returned: 0,
      received: 0,
    };

    for (const claim of sortedApps) {
      const items = getApplicationClaimItems(claim);
      const rawDate =
        claim.status === 'Received'
          ? claim.updatedAt || claim.createdAt
          : claim.forwardedAt || claim.updatedAt || claim.createdAt;
      const ts = new Date(rawDate || 0).getTime();
      const dateKey = getLocalDateKey(rawDate);
      const { date, time } =
        claim.status === 'Received'
          ? { date: 'Draft', time: '' }
          : formatDateParts(rawDate);
      const returnReason = claim.status === 'Returned' ? getReturnReason(claim) : '';

      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const row: FlattenedClaimRow = {
          rowKey: `${claim.id}::${item.id || i}`,
          claim,
          item,
          forwardedTs: Number.isNaN(ts) ? 0 : ts,
          forwardedDateKey: dateKey,
          forwardedDateDisplay: date,
          forwardedTimeDisplay: time,
          returnReason,
        };

        if (claim.status === 'Received') {
          counts.received += 1;
          if (allowDraftTab) {
            drafts.push(row);
          }
          continue;
        }

        active.push(row);
        counts.all += 1;
        if (claim.status === 'Forwarded') {
          counts.forwarded += 1;
          counts.pending += 1;
        } else if (claim.status === 'Under Review') {
          counts.underReview += 1;
          counts.pending += 1;
        } else if (claim.status === 'Accepted') {
          counts.accepted += 1;
        } else if (claim.status === 'Returned') {
          counts.returned += 1;
        }
      }
    }

    return { allActiveRows: active, draftRows: drafts, statusCounts: counts };
  }, [claims, allowDraftTab]);

  const filteredRows = useMemo(() => {
    const base = statusFilter === 'Received' ? draftRows : allActiveRows;
    const q = searchTerm.trim().toLowerCase();

    return base.filter((row) => {
      const { claim, item, forwardedDateKey } = row;

      if (statusFilter === 'Pending') {
        if (claim.status !== 'Forwarded' && claim.status !== 'Under Review') return false;
      } else if (statusFilter !== 'All' && statusFilter !== 'Received') {
        if (claim.status !== statusFilter) return false;
      }

      if (coyFilter !== 'All' && String(claim.writerCoy || '').trim() !== coyFilter) {
        return false;
      }

      if (dateFilter && forwardedDateKey !== dateFilter) {
        return false;
      }

      if (q) {
        const matches =
          item.cisfNo.toLowerCase().includes(q) ||
          item.personnelName.toLowerCase().includes(q) ||
          item.hospitalName.toLowerCase().includes(q) ||
          item.patientRelation.toLowerCase().includes(q) ||
          String(claim.writerCoy || '').toLowerCase().includes(q) ||
          String(claim.billNo || '').toLowerCase().includes(q);
        if (!matches) return false;
      }

      return true;
    });
  }, [allActiveRows, draftRows, statusFilter, coyFilter, dateFilter, searchTerm]);

  const filteredTotalAmount = useMemo(
    () =>
      Math.round(
        filteredRows.reduce((sum, r) => sum + (Number(r.item.amountClaimed) || 0), 0) * 100
      ) / 100,
    [filteredRows]
  );

  const hasActiveFilters =
    statusFilter !== 'All' ||
    coyFilter !== 'All' ||
    Boolean(dateFilter) ||
    Boolean(searchTerm.trim());

  const resetFilters = () => {
    setStatusFilter('All');
    setCoyFilter('All');
    setDateFilter('');
    setSearchTerm('');
  };

  const statusTabs: Array<{ id: ConsolidatedStatusFilter; label: string }> = [
    { id: 'All', label: `All (${statusCounts.all})` },
    { id: 'Pending', label: `Pending (${statusCounts.pending})` },
    { id: 'Forwarded', label: `Forwarded (${statusCounts.forwarded})` },
    { id: 'Under Review', label: `Under Review (${statusCounts.underReview})` },
    { id: 'Accepted', label: `Accepted (${statusCounts.accepted})` },
    { id: 'Returned', label: `Returned (${statusCounts.returned})` },
    ...(allowDraftTab && (statusCounts.received > 0 || statusFilter === 'Received')
      ? [{ id: 'Received' as const, label: `Drafts (${statusCounts.received})` }]
      : []),
  ];

  return (
    <section className="bg-white rounded-xl border border-slate-200 overflow-hidden shadow-xs">
      {/* Header + Search / Coy / Date Filters */}
      <div className="px-5 py-4 border-b border-slate-200 flex flex-col xl:flex-row xl:items-center xl:justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-center shrink-0">
            <Inbox className="w-4 h-4 text-blue-700" />
          </div>
          <div>
            <h3 className="font-display font-bold text-slate-900 text-base">{title}</h3>
            <p className="text-xs text-slate-500">{subtitle}</p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search CISF No., Name, Hospital..."
              aria-label="Search by CISF No., Name, or Hospital"
              className="pl-8 pr-3 py-1.5 text-xs border border-slate-300 rounded-lg bg-white text-slate-800 w-56 focus:ring-2 focus:ring-blue-500 outline-none"
            />
          </div>

          <select
            value={coyFilter}
            onChange={(e) => setCoyFilter(e.target.value)}
            aria-label="Filter by Coy"
            className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-blue-500 outline-none"
          >
            <option value="All">All Coys</option>
            {coyOptions.map((coy) => (
              <option key={coy} value={coy}>
                {coy}
              </option>
            ))}
          </select>

          <div className="relative inline-flex items-center">
            <Calendar className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 pointer-events-none" />
            <input
              type="date"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value)}
              aria-label="Filter by Forwarded Date"
              title="Filter by Forwarded Date"
              className="pl-8 pr-2 py-1.5 text-xs border border-slate-300 rounded-lg bg-white text-slate-800 focus:ring-2 focus:ring-blue-500 outline-none"
            />
            {dateFilter && (
              <button
                type="button"
                onClick={() => setDateFilter('')}
                aria-label="Clear date filter"
                className="ml-1 p-1 text-slate-400 hover:text-slate-700 rounded"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetFilters}
              className="px-2.5 py-1.5 text-xs font-medium text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg"
            >
              Clear
            </button>
          )}

          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Status Filter Tabs + Dynamic Totals Bar */}
      <div className="px-5 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center justify-between gap-2.5">
        <div className="flex items-center gap-1.5 flex-wrap">
          {statusTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setStatusFilter(tab.id)}
              className={`px-2.5 py-1 text-xs font-semibold rounded-lg border transition-colors ${
                statusFilter === tab.id
                  ? 'bg-[#0B2347] text-white border-[#0B2347]'
                  : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-3 text-xs flex-wrap">
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-white border border-slate-200 text-slate-700">
            <span>Total Claims:</span>
            <strong className="font-mono text-slate-900 tabular-nums">
              {filteredRows.length}
            </strong>
          </span>
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-900">
            <span>Total Amount:</span>
            <strong className="font-mono font-bold tabular-nums">
              {inr(filteredTotalAmount)}
            </strong>
          </span>
        </div>
      </div>

      {/* Consolidated Table */}
      {loading && claims.length === 0 ? (
        <div className="px-5 py-12 text-center text-sm text-slate-500">
          Loading forwarded applications...
        </div>
      ) : filteredRows.length === 0 ? (
        <div className="px-5 py-12 text-center text-sm text-slate-500">
          {allActiveRows.length === 0 && draftRows.length === 0
            ? 'No forwarded medical claim applications found yet.'
            : emptyMessage}
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse min-w-[1040px]">
            <thead className="bg-slate-100/90 text-slate-700 font-semibold border-b border-slate-200">
              <tr>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">SL No.</th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">Forwarded Date</th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">CISF No.</th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">Rank</th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">Name</th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">
                  Hospital/Laboratory Name
                </th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">
                  Patient Name &amp; Relationship
                </th>
                <th className="px-3 py-2.5 text-right whitespace-nowrap">Amount (₹)</th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">Coy</th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">Status</th>
                <th className="px-3 py-2.5 text-right whitespace-nowrap">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {filteredRows.map((row, idx) => {
                const {
                  rowKey,
                  claim,
                  item,
                  forwardedDateDisplay,
                  forwardedTimeDisplay,
                  returnReason,
                } = row;
                const isPending =
                  claim.status === 'Forwarded' || claim.status === 'Under Review';
                const writerCanEdit =
                  isWriter && (claim.status === 'Returned' || claim.status === 'Received');

                return (
                  <tr key={rowKey} className="hover:bg-slate-50/80 align-top">
                    <td className="px-3 py-2.5 text-slate-500 font-mono tabular-nums whitespace-nowrap">
                      {idx + 1}
                    </td>

                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <div className="font-medium text-slate-800 tabular-nums">
                        {forwardedDateDisplay}
                      </div>
                      {forwardedTimeDisplay && (
                        <div className="text-[11px] text-slate-500 tabular-nums">
                          {forwardedTimeDisplay}
                        </div>
                      )}
                    </td>

                    <td className="px-3 py-2.5 font-mono font-semibold text-slate-900 whitespace-nowrap">
                      {item.cisfNo}
                    </td>

                    <td className="px-3 py-2.5 text-slate-800 whitespace-nowrap">
                      {item.rank || '—'}
                    </td>

                    <td className="px-3 py-2.5 font-medium text-slate-900 min-w-[130px]">
                      {item.personnelName}
                    </td>

                    <td className="px-3 py-2.5 text-slate-700 min-w-[160px]">
                      {item.hospitalName || '—'}
                    </td>

                    <td className="px-3 py-2.5 text-slate-700 min-w-[140px]">
                      {item.patientRelation || '—'}
                    </td>

                    <td className="px-3 py-2.5 text-right font-mono font-semibold tabular-nums text-slate-900 whitespace-nowrap">
                      {inr(item.amountClaimed)}
                    </td>

                    <td className="px-3 py-2.5 whitespace-nowrap">
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-100 text-slate-800 font-semibold text-[11px]">
                        <Building2 className="w-3 h-3 text-slate-500 shrink-0" />
                        <span>{claim.writerCoy || '—'}</span>
                      </span>
                    </td>

                    <td className="px-3 py-2.5 min-w-[140px]">
                      <div className="flex flex-col items-start gap-1">
                        <ConsolidatedStatusBadge status={claim.status} />
                        {claim.status === 'Returned' && returnReason && (
                          <div className="text-[11px] text-red-700 leading-snug max-w-[220px]">
                            Reason: {returnReason}
                          </div>
                        )}
                      </div>
                    </td>

                    <td className="px-3 py-2.5 text-right whitespace-nowrap">
                      <div className="inline-flex items-center justify-end gap-1 flex-wrap">
                        <button
                          type="button"
                          onClick={() => onViewDetails(claim)}
                          className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded"
                        >
                          <Eye className="w-3 h-3" />
                          <span>View Details</span>
                        </button>

                        {isUnitStaff && claim.status === 'Forwarded' && onReviewAction && (
                          <button
                            type="button"
                            onClick={() => onReviewAction(claim, 'Under Review')}
                            className="px-2 py-1 text-[11px] font-semibold text-blue-800 bg-blue-100 hover:bg-blue-200 rounded"
                          >
                            Under Review
                          </button>
                        )}

                        {isUnitStaff && isPending && onReviewAction && (
                          <>
                            <button
                              type="button"
                              onClick={() => onReviewAction(claim, 'Accepted')}
                              className="px-2 py-1 text-[11px] font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded"
                            >
                              Accept
                            </button>
                            <button
                              type="button"
                              onClick={() => onReviewAction(claim, 'Returned')}
                              className="px-2 py-1 text-[11px] font-semibold text-white bg-red-600 hover:bg-red-700 rounded"
                            >
                              Return
                            </button>
                          </>
                        )}

                        {canDeleteClaims &&
                          onDeleteClaimItem &&
                          (claim.status === 'Forwarded' ||
                            claim.status === 'Under Review' ||
                            claim.status === 'Returned' ||
                            claim.status === 'Accepted') && (
                            <button
                              type="button"
                              onClick={() => onDeleteClaimItem(claim, item)}
                              title="Permanently Delete Claim"
                              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-white bg-red-600 hover:bg-red-700 rounded"
                            >
                              <Trash2 className="w-3 h-3" />
                              <span>Delete</span>
                            </button>
                          )}

                        {writerCanEdit && onWriterEditClaim && (
                          <button
                            type="button"
                            onClick={() => onWriterEditClaim(claim)}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded"
                          >
                            <Edit2 className="w-3 h-3" />
                            <span>Edit</span>
                          </button>
                        )}

                        {writerCanEdit && onWriterForwardClaim && (
                          <button
                            type="button"
                            disabled={busyClaimId === claim.id}
                            onClick={() => onWriterForwardClaim(claim)}
                            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-white bg-[#D96802] hover:bg-[#B45309] disabled:opacity-50 rounded"
                          >
                            <Send className="w-3 h-3" />
                            <span>{busyClaimId === claim.id ? '...' : 'Forward'}</span>
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot className="bg-slate-50 border-t border-slate-200 font-bold text-slate-900">
              <tr>
                <td colSpan={7} className="px-3 py-2.5 text-slate-700">
                  Total Claims Displayed:{' '}
                  <span className="font-mono text-slate-900 tabular-nums">
                    {filteredRows.length}
                  </span>
                </td>
                <td className="px-3 py-2.5 text-right font-mono tabular-nums text-emerald-800 whitespace-nowrap">
                  {inr(filteredTotalAmount)}
                </td>
                <td colSpan={3} />
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </section>
  );
}

interface ApplicationDetailsModalProps {
  claim: WriterClaimSubmission | null;
  canReview: boolean;
  onClose: () => void;
  onReviewAction?: (
    claim: WriterClaimSubmission,
    nextStatus: 'Under Review' | 'Accepted' | 'Returned'
  ) => void;
}

export function ForwardedApplicationDetailsModal({
  claim,
  canReview,
  onClose,
  onReviewAction,
}: ApplicationDetailsModalProps) {
  if (!claim) return null;
  const items = getApplicationClaimItems(claim);
  const grandTotal = getApplicationGrandTotal(claim);
  const returnReason = claim.status === 'Returned' ? getReturnReason(claim) : '';
  const verificationDeclaration = extractActiveVerificationDeclaration(
    claim.statusHistory,
    claim.verificationDeclaration
  );

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-4xl w-full max-h-[90vh] flex flex-col overflow-hidden"
      >
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-3">
          <div>
            <h3 className="font-display text-lg font-bold text-slate-900">
              Forwarded Application Details
            </h3>
            <p className="text-xs text-slate-500 font-mono mt-0.5">
              {claim.billNo || claim.id} · {items.length} Claim(s) · {inr(grandTotal)}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <ConsolidatedStatusBadge status={claim.status} />
            <button
              type="button"
              onClick={onClose}
              aria-label="Close application details"
              className="text-slate-400 hover:text-slate-600 p-1 rounded"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        <div className="p-6 overflow-y-auto space-y-5 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3.5 space-y-1.5">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                Forwarding Metadata
              </div>
              <div className="text-sm font-bold text-slate-900">
                {claim.writerName || claim.writerUsername}
              </div>
              <div className="text-slate-700">
                <span className="font-semibold">Company (Coy):</span>{' '}
                {claim.writerCoy || '—'}
              </div>
              <div className="text-slate-700">
                <span className="font-semibold">Forwarded On:</span>{' '}
                {formatDateTimeFull(claim.forwardedAt || claim.updatedAt || claim.createdAt)}
              </div>
            </div>

            <div className="bg-slate-50 border border-slate-200 rounded-lg p-3.5 space-y-1.5">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                Application Summary
              </div>
              <div className="text-slate-700">
                <span className="font-semibold">Total Claims:</span>{' '}
                <strong className="text-slate-900 tabular-nums">{items.length}</strong>
              </div>
              <div className="text-slate-700">
                <span className="font-semibold">Grand Total Amount:</span>{' '}
                <strong className="font-display text-sm text-emerald-800 font-mono tabular-nums">
                  {inr(grandTotal)}
                </strong>
              </div>
              <div className="text-slate-700">
                <span className="font-semibold">Unit Review Note:</span>{' '}
                {returnReason || claim.unitRemarks || 'No unit remarks added yet.'}
              </div>
            </div>
          </div>

          <div className="border border-slate-200 rounded-lg overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                  <tr>
                    <th className="px-3.5 py-2.5 text-left">CISF No.</th>
                    <th className="px-3.5 py-2.5 text-left">Rank</th>
                    <th className="px-3.5 py-2.5 text-left">Name</th>
                    <th className="px-3.5 py-2.5 text-left">Name of Hospital/Laboratory</th>
                    <th className="px-3.5 py-2.5 text-left">Patient Name &amp; Relation</th>
                    <th className="px-3.5 py-2.5 text-right">Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {items.map((it) => (
                    <tr key={it.id} className="hover:bg-slate-50">
                      <td className="px-3.5 py-2.5 font-mono font-semibold text-slate-800 whitespace-nowrap">
                        {it.cisfNo}
                      </td>
                      <td className="px-3.5 py-2.5 text-slate-800 whitespace-nowrap">
                        {it.rank || '—'}
                      </td>
                      <td className="px-3.5 py-2.5 font-medium text-slate-900">
                        {it.personnelName}
                      </td>
                      <td className="px-3.5 py-2.5 text-slate-700">{it.hospitalName || '—'}</td>
                      <td className="px-3.5 py-2.5 text-slate-700">
                        {it.patientRelation || '—'}
                      </td>
                      <td className="px-3.5 py-2.5 text-right font-semibold tabular-nums text-slate-900 whitespace-nowrap">
                        {inr(it.amountClaimed)}
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="bg-slate-50 border-t border-slate-200 font-bold text-slate-900">
                  <tr>
                    <td colSpan={4} className="px-3.5 py-2 text-slate-700">
                      Total Claims: <span className="tabular-nums">{items.length}</span>
                    </td>
                    <td className="px-3.5 py-2 text-right text-slate-700">Grand Total</td>
                    <td className="px-3.5 py-2 text-right tabular-nums text-emerald-800 whitespace-nowrap">
                      {inr(grandTotal)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>

          {verificationDeclaration ? (
            <div className="border border-emerald-200 bg-emerald-50/40 rounded-lg p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                  <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-900">
                    Bulk Verification &amp; Declaration
                  </span>
                </div>
                <span className="inline-flex items-center px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-semibold text-[11px] border border-emerald-200">
                  {verificationDeclaration.totalClaimCount} Claims Verified
                </span>
              </div>

              <p className="text-xs font-semibold text-slate-900">
                {verificationDeclaration.statement}
              </p>

              <ul className="space-y-1.5">
                {WRITER_VERIFICATION_CHECKBOXES.map((cb) => {
                  const checked = Boolean(verificationDeclaration.checklist?.[cb.key]);
                  return (
                    <li
                      key={cb.key}
                      className={`flex items-start gap-2 rounded px-2.5 py-1.5 border ${
                        checked
                          ? 'bg-white border-emerald-200 text-slate-800'
                          : 'bg-slate-50 border-slate-200 text-slate-500'
                      }`}
                    >
                      <span
                        className={`mt-0.5 inline-flex items-center justify-center w-4 h-4 rounded text-[10px] font-bold shrink-0 ${
                          checked
                            ? 'bg-emerald-600 text-white'
                            : 'bg-slate-200 text-slate-600'
                        }`}
                      >
                        {checked ? '✓' : '—'}
                      </span>
                      <span className="leading-snug">
                        <span className="font-semibold">{cb.number}.</span> {cb.label}{' '}
                        {!cb.required && (
                          <span className="text-[11px] text-slate-500">
                            ({checked ? 'Optional · Confirmed' : 'Optional · Not Applicable'})
                          </span>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>

              <div className="pt-2 border-t border-emerald-200/80 grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px] text-slate-700">
                <div>
                  <span className="font-semibold text-slate-900">Declared By:</span>{' '}
                  {verificationDeclaration.writerName || verificationDeclaration.writerUsername} (
                  {verificationDeclaration.writerUsername}) ·{' '}
                  {verificationDeclaration.writerCoy || claim.writerCoy || '—'}
                </div>
                <div>
                  <span className="font-semibold text-slate-900">Forwarded Timestamp:</span>{' '}
                  {formatDateTimeFull(
                    verificationDeclaration.forwardedAt || verificationDeclaration.declaredAt
                  )}
                </div>
                <div className="sm:col-span-2 break-all">
                  <span className="font-semibold text-slate-900">Verified Claim IDs:</span>{' '}
                  <span className="font-mono text-slate-600">
                    {Array.isArray(verificationDeclaration.verifiedClaimIds) &&
                    verificationDeclaration.verifiedClaimIds.length > 0
                      ? verificationDeclaration.verifiedClaimIds.join(', ')
                      : '—'}
                  </span>
                </div>
              </div>
            </div>
          ) : (
            claim.status !== 'Received' && (
              <div className="border border-slate-200 bg-slate-50 rounded-lg px-3.5 py-2.5 text-[11px] text-slate-500">
                Bulk Verification &amp; Declaration record is not present for this legacy submission.
              </div>
            )
          )}

          {Array.isArray(claim.statusHistory) && claim.statusHistory.length > 0 && (
            <div className="border border-slate-200 rounded-lg p-4">
              <div className="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-3">
                <History className="w-3.5 h-3.5" />
                <span>Application Status Timeline</span>
              </div>
              <div className="space-y-2.5">
                {claim.statusHistory.map((item, idx) => (
                  <div
                    key={`${item.at}-${idx}`}
                    className="flex items-start justify-between gap-3 border-l-2 border-blue-200 pl-3"
                  >
                    <div>
                      <div className="font-semibold text-slate-900">
                        {item.status}{' '}
                        <span className="font-normal text-slate-500">by {item.by}</span>
                      </div>
                      {item.remarks && (
                        <div className="text-slate-600 mt-0.5">{item.remarks}</div>
                      )}
                    </div>
                    <div className="text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                      {formatDateTimeFull(item.at)}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="px-6 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2 flex-wrap">
            {canReview && onReviewAction && claim.status === 'Forwarded' && (
              <button
                type="button"
                onClick={() => onReviewAction(claim, 'Under Review')}
                className="px-3 py-1.5 text-xs font-semibold text-blue-800 bg-blue-100 hover:bg-blue-200 rounded-lg"
              >
                Mark Under Review
              </button>
            )}
            {canReview &&
              onReviewAction &&
              (claim.status === 'Forwarded' || claim.status === 'Under Review') && (
                <>
                  <button
                    type="button"
                    onClick={() => onReviewAction(claim, 'Accepted')}
                    className="px-3 py-1.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg"
                  >
                    Accept Application
                  </button>
                  <button
                    type="button"
                    onClick={() => onReviewAction(claim, 'Returned')}
                    className="px-3 py-1.5 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg"
                  >
                    Return Application
                  </button>
                </>
              )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-lg"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
