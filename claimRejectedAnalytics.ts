/**
 * Public-only summary of unresolved import validation failures. Never emits any
 * claim details, personnel identifiers or reasons. Only histories attached to
 * the current master register count; unsuccessful duplicate retries do not.
 */
export type RejectedImportSummary = {
  count: number;
  reportedClaimedAmount: number;
  amountKnownCount: number;
  complete: boolean;
};

type ActiveClaim = {batchId?: string; cisfNoNorm?: string; subBillNo?: string};
type History = {id?: unknown; rejected_count?: unknown; error_summary?: unknown};
type DateFilter = {year: number | 'all'; month: number | 'all'};
type YearMonth = {year: number; month: number};
const identityPart = (value: unknown) => String(value ?? '')
  .replace(/[\u200B-\u200D\uFEFF]/g, '').trim().toUpperCase().replace(/\s+/g, '');
const identity = (cisf: unknown, bill: unknown) => {
  const a = identityPart(cisf), b = identityPart(bill);
  return /^[0-9A-Z]+$/.test(a) && /[0-9A-Z]/.test(b) ? JSON.stringify([a,b]) : '';
};
const validAmountPaise = (amount: unknown): number | null => {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) return null;
  const paise = Math.round(amount * 100);
  return Number.isSafeInteger(paise) ? paise : null;
};
export function summarizeRejectedImportRows(
  current: ActiveClaim[], history: History[], filter: DateFilter,
  parseRemarksDate: (remarks: string) => YearMonth | null
): {summary: RejectedImportSummary; years: number[]; months: number[]} {
  const batches = new Set(current.map(r => r.batchId).filter(Boolean));
  const imported = new Set(current.map(r => identity(r.cisfNoNorm, r.subBillNo)).filter(Boolean));
  const encounteredBatches = new Set<string>();
  const candidates = new Map<string, {remarks: string; amount: number | null}>();
  let complete = true;
  for (const h of history) {
    const id = String(h.id ?? '');
    if (!batches.has(id) || encounteredBatches.has(id)) continue;
    encounteredBatches.add(id);
    const errorRows = Array.isArray(h.error_summary) ? h.error_summary : [];
    if (Number(h.rejected_count) > errorRows.length) complete = false;
    for (const e of errorRows) {
      if (!e || typeof e !== 'object' || e.requiresCorrection !== true ||
          e.canSafelyImport !== false ||
          !['missing_or_invalid', 'amount_mismatch'].includes(e.rejectionCategory)) continue;
      const key = identity(e.cisfNo, e.subBillNo);
      if (!key) {
        // No reliable stable claim identity: never guess or double-count.
        complete = false;
        continue;
      }
      if (imported.has(key) || candidates.has(key)) continue;
      candidates.set(key, {remarks: String(e.remarks ?? ''), amount: validAmountPaise(e.amountClaimed)});
    }
  }
  if (encounteredBatches.size !== batches.size) complete = false;
  let count = 0, amountKnownCount = 0, paise = 0;
  const years = new Set<number>(), months = new Set<number>();
  for (const candidate of candidates.values()) {
    const ym = parseRemarksDate(candidate.remarks);
    if (ym) {
      years.add(ym.year);
      if (filter.year === 'all' || ym.year === filter.year) months.add(ym.month);
    }
    if (filter.year !== 'all' && ym?.year !== filter.year) continue;
    if (filter.month !== 'all' && ym?.month !== filter.month) continue;
    count++;
    if (candidate.amount !== null) {
      paise += candidate.amount;
      amountKnownCount++;
    }
  }
  return {summary: {count, reportedClaimedAmount: paise / 100, amountKnownCount, complete},
    years: [...years], months: [...months]};
}
