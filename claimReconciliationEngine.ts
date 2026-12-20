import crypto from 'node:crypto';
import { paiseToRupees, toPaise } from './src/utils/currency.ts';
import type {
  ClaimAnalyticsBreakdownItem,
  ClaimAnalyticsStatusKey,
  ClaimIntegrityCheckItem,
  ClaimIntegrityCheckReport,
  ExcelReconciliationRecordDiff,
  ManagementPendingSubType,
  ReconciliationCategoryComparisonRow,
  ReconciliationDiscrepancyCategory,
  ReconciliationRecordSide,
  ReconciliationSummaryCounters,
} from './src/types/cghs.ts';

export interface ReconcileCanonicalClaimRecord {
  id?: string;
  claimKey: string;
  subBillNo: string;
  cisfNo: string;
  cisfNoNorm: string;
  rank: string;
  personnelName: string;
  patientRelation: string;
  amountClaimed: number;
  amountPassed: number;
  accountHash: string;
  accountLast4Hash: string;
  maskedAccount: string;
  claimRef: string;
  claimStatusOverride: string;
  remarks: string;
  hospitalName: string;
  sourceRow: number;
  createdAt?: string;
  updatedAt?: string;
  amountMismatchApproved?: boolean;
  exceptionApprovedBy?: string;
  exceptionApprovedAt?: string | null;
  exceptionReason?: string;
}

export interface AnalyticsClassifierDeps {
  classifyStatus: (row: {
    amountClaimed: number;
    amountPassed: number;
    claimStatusOverride?: string;
    remarks?: string;
  }) => { key: ClaimAnalyticsStatusKey; status: string };
  classifyManagementType: (remarks?: string) => ManagementPendingSubType;
  extractDateYearMonth: (remarks?: string) => { year: number; month: number } | null;
  normalizeCisfNo: (raw: string) => string;
}

export interface MatchedClaimPair {
  excelRow: ReconcileCanonicalClaimRecord;
  dbRow: ReconcileCanonicalClaimRecord;
  matchStage: 'exact_key' | 'claim_ref_or_sub_bill' | 'composite_identity';
  matchConfidence: string;
}

export interface ClaimMatchingResult {
  matched: MatchedClaimPair[];
  unmatchedExcel: ReconcileCanonicalClaimRecord[];
  unmatchedDb: ReconcileCanonicalClaimRecord[];
}

function normToken(val: unknown): string {
  return String(val || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, ' ');
}

function normCompactToken(val: unknown): string {
  return normToken(val).replace(/[^A-Z0-9]/g, '');
}

function isMeaningfulToken(val: string): boolean {
  if (!val) return false;
  return !/^(?:-|NA|NIL|NONE|NULL|0+)$/i.test(val);
}

function cisfCanonicalCompareKey(cisfNorm: string): string {
  const clean = String(cisfNorm || '').trim().toUpperCase();
  if (!clean) return '';
  if (/^\d+$/.test(clean)) {
    const stripped = clean.replace(/^0+/, '');
    return stripped || '0';
  }
  return clean;
}

/**
 * Multi-stage 1-to-1 resilient matcher connecting Excel rows with existing DB rows.
 * Prevents excess duplicate rows when mutable fields (Rank, Name, Sub-Bill No., Relation,
 * Amount Claimed, or Account No.) are corrected between Excel revisions.
 */
export function matchExcelClaimsToDb(
  excelRows: ReconcileCanonicalClaimRecord[],
  dbRows: ReconcileCanonicalClaimRecord[],
  deps: AnalyticsClassifierDeps
): ClaimMatchingResult {
  const matched: MatchedClaimPair[] = [];
  const usedExcelIdx = new Set<number>();
  const usedDbIdx = new Set<number>();

  // Index DB rows by claim_key
  const dbByKey = new Map<string, number[]>();
  for (let j = 0; j < dbRows.length; j += 1) {
    const k = String(dbRows[j].claimKey || '').trim();
    if (!k) continue;
    const arr = dbByKey.get(k) || [];
    arr.push(j);
    dbByKey.set(k, arr);
  }

  // Stage 1: Exact claim_key match
  for (let i = 0; i < excelRows.length; i += 1) {
    const k = String(excelRows[i].claimKey || '').trim();
    if (!k) continue;
    const candidates = dbByKey.get(k);
    if (!candidates || candidates.length === 0) continue;
    const availDbIdx = candidates.find((idx) => !usedDbIdx.has(idx));
    if (availDbIdx !== undefined) {
      usedExcelIdx.add(i);
      usedDbIdx.add(availDbIdx);
      matched.push({
        excelRow: excelRows[i],
        dbRow: dbRows[availDbIdx],
        matchStage: 'exact_key',
        matchConfidence: 'Exact Claim Key (100%)',
      });
    }
  }

  // Index remaining DB rows by canonical numeric/string CISF key for Stage 2 & Stage 3
  const remainingDbByCisf = new Map<string, number[]>();
  for (let j = 0; j < dbRows.length; j += 1) {
    if (usedDbIdx.has(j)) continue;
    const cisfCanon = cisfCanonicalCompareKey(
      deps.normalizeCisfNo(dbRows[j].cisfNoNorm || dbRows[j].cisfNo)
    );
    if (!cisfCanon) continue;
    const arr = remainingDbByCisf.get(cisfCanon) || [];
    arr.push(j);
    remainingDbByCisf.set(cisfCanon, arr);
  }

  // Stage 2: Strong Claim Reference OR unique Sub-Bill No. + CISF No.
  const stage2Candidates: Array<{
    exIdx: number;
    dbIdx: number;
    score: number;
    reason: string;
  }> = [];

  for (let i = 0; i < excelRows.length; i += 1) {
    if (usedExcelIdx.has(i)) continue;
    const ex = excelRows[i];
    const exCisfCanon = cisfCanonicalCompareKey(deps.normalizeCisfNo(ex.cisfNoNorm || ex.cisfNo));
    if (!exCisfCanon) continue;
    const pool = remainingDbByCisf.get(exCisfCanon);
    if (!pool || pool.length === 0) continue;

    const exRef = normCompactToken(ex.claimRef);
    const exSub = normCompactToken(ex.subBillNo);
    const exClaimedP = toPaise(ex.amountClaimed);

    for (const j of pool) {
      if (usedDbIdx.has(j)) continue;
      const db = dbRows[j];
      const dbRef = normCompactToken(db.claimRef);
      const dbSub = normCompactToken(db.subBillNo);

      if (isMeaningfulToken(exRef) && exRef === dbRef) {
        stage2Candidates.push({
          exIdx: i,
          dbIdx: j,
          score:
            200 +
            (toPaise(db.amountClaimed) === exClaimedP ? 20 : 0) +
            (isMeaningfulToken(exSub) && exSub === dbSub ? 15 : 0),
          reason: `CISF No. + Claim ID (${ex.claimRef})`,
        });
        continue;
      }

      // If both sides carry distinct meaningful Claim Refs, they are distinct claims
      if (isMeaningfulToken(exRef) && isMeaningfulToken(dbRef) && exRef !== dbRef) {
        continue;
      }

      if (isMeaningfulToken(exSub) && exSub.length >= 2 && exSub === dbSub) {
        let boost = 120;
        if (ex.accountHash && db.accountHash && ex.accountHash === db.accountHash) boost += 30;
        if (toPaise(db.amountClaimed) === exClaimedP) boost += 25;
        if (
          isMeaningfulToken(normToken(ex.patientRelation)) &&
          normToken(ex.patientRelation) === normToken(db.patientRelation)
        ) {
          boost += 15;
        }
        stage2Candidates.push({
          exIdx: i,
          dbIdx: j,
          score: boost,
          reason: `CISF No. + Sub-Bill No. (${ex.subBillNo})`,
        });
      }
    }
  }

  stage2Candidates.sort((a, b) => b.score - a.score);
  for (const cand of stage2Candidates) {
    if (usedExcelIdx.has(cand.exIdx) || usedDbIdx.has(cand.dbIdx)) continue;
    usedExcelIdx.add(cand.exIdx);
    usedDbIdx.add(cand.dbIdx);
    matched.push({
      excelRow: excelRows[cand.exIdx],
      dbRow: dbRows[cand.dbIdx],
      matchStage: 'claim_ref_or_sub_bill',
      matchConfidence: cand.reason,
    });
  }

  // Stage 3: Composite Identity Score within same CISF No.
  const stage3Candidates: Array<{
    exIdx: number;
    dbIdx: number;
    score: number;
    exactAmount: boolean;
    sourceRowDiff: number;
    matchedSignals: string[];
  }> = [];

  for (let i = 0; i < excelRows.length; i += 1) {
    if (usedExcelIdx.has(i)) continue;
    const ex = excelRows[i];
    const exCisfCanon = cisfCanonicalCompareKey(deps.normalizeCisfNo(ex.cisfNoNorm || ex.cisfNo));
    if (!exCisfCanon) continue;
    const pool = remainingDbByCisf.get(exCisfCanon);
    if (!pool || pool.length === 0) continue;

    const exClaimedP = toPaise(ex.amountClaimed);
    const exRel = normToken(ex.patientRelation);
    const exName = normToken(ex.personnelName);
    const exRank = normToken(ex.rank);
    const exHosp = normToken(ex.hospitalName);
    const exYm = deps.extractDateYearMonth(ex.remarks);

    for (const j of pool) {
      if (usedDbIdx.has(j)) continue;
      const db = dbRows[j];
      const exRef = normCompactToken(ex.claimRef);
      const dbRef = normCompactToken(db.claimRef);
      if (isMeaningfulToken(exRef) && isMeaningfulToken(dbRef) && exRef !== dbRef) {
        continue;
      }
      const dbYm = deps.extractDateYearMonth(db.remarks);
      if (exYm && dbYm && (exYm.year !== dbYm.year || exYm.month !== dbYm.month)) {
        continue;
      }

      const dbClaimedP = toPaise(db.amountClaimed);
      const dbRel = normToken(db.patientRelation);
      const dbName = normToken(db.personnelName);
      const dbRank = normToken(db.rank);
      const dbHosp = normToken(db.hospitalName);

      let score = 0;
      const signals: string[] = [];

      if (ex.accountHash && db.accountHash && ex.accountHash === db.accountHash) {
        score += 40;
        signals.push('Account');
      } else if (
        ex.accountLast4Hash &&
        db.accountLast4Hash &&
        ex.accountLast4Hash === db.accountLast4Hash
      ) {
        score += 25;
        signals.push('Acct-Last4');
      }

      const exactAmount = exClaimedP === dbClaimedP;
      if (exactAmount) {
        score += 35;
        signals.push('Amount');
      } else if (Math.abs(exClaimedP - dbClaimedP) <= 500) {
        score += 10;
      }

      if (isMeaningfulToken(exRel) && isMeaningfulToken(dbRel) && exRel === dbRel) {
        score += 20;
        signals.push('Relation');
      }

      if (isMeaningfulToken(exName) && isMeaningfulToken(dbName) && exName === dbName) {
        score += 15;
        signals.push('Name');
      }

      if (isMeaningfulToken(exRank) && isMeaningfulToken(dbRank) && exRank === dbRank) {
        score += 5;
      }

      if (isMeaningfulToken(exHosp) && isMeaningfulToken(dbHosp) && exHosp === dbHosp) {
        score += 10;
        signals.push('Hospital');
      }

      if (exYm && dbYm && exYm.year === dbYm.year && exYm.month === dbYm.month) {
        score += 15;
        signals.push('Period');
      }

      // Require >= 60 points alongside same CISF No. so separate valid claims for same person never collapse
      if (score >= 60) {
        stage3Candidates.push({
          exIdx: i,
          dbIdx: j,
          score,
          exactAmount,
          sourceRowDiff: Math.abs((ex.sourceRow || 0) - (db.sourceRow || 0)),
          matchedSignals: signals,
        });
      }
    }
  }

  stage3Candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.exactAmount !== a.exactAmount) return b.exactAmount ? 1 : -1;
    return a.sourceRowDiff - b.sourceRowDiff;
  });

  for (const cand of stage3Candidates) {
    if (usedExcelIdx.has(cand.exIdx) || usedDbIdx.has(cand.dbIdx)) continue;
    usedExcelIdx.add(cand.exIdx);
    usedDbIdx.add(cand.dbIdx);
    matched.push({
      excelRow: excelRows[cand.exIdx],
      dbRow: dbRows[cand.dbIdx],
      matchStage: 'composite_identity',
      matchConfidence: `CISF + ${cand.matchedSignals.join(' + ')} (score ${cand.score})`,
    });
  }

  const unmatchedExcel: ReconcileCanonicalClaimRecord[] = [];
  for (let i = 0; i < excelRows.length; i += 1) {
    if (!usedExcelIdx.has(i)) unmatchedExcel.push(excelRows[i]);
  }

  const unmatchedDb: ReconcileCanonicalClaimRecord[] = [];
  for (let j = 0; j < dbRows.length; j += 1) {
    if (!usedDbIdx.has(j)) unmatchedDb.push(dbRows[j]);
  }

  return { matched, unmatchedExcel, unmatchedDb };
}

/**
 * Automated Data Integrity Checks run on the active Medical Register.
 */
export function buildClaimIntegrityReport(params: {
  rawRowCount: number;
  uniqueRows: Array<{
    claimKey?: string;
    cisfNoNorm?: string;
    amountClaimed: number;
    amountPassed: number;
    claimStatusOverride?: string;
    remarks?: string;
    subBillNo?: string;
  }>;
  breakdown: ClaimAnalyticsBreakdownItem[];
  ipdCount: number;
  opdCount: number;
  grossClaimedPaise: number;
  eligibleClaimedPaise: number;
  returnedClaimedPaise: number;
  eligiblePassedPaise: number;
  eligiblePendingPaise: number;
  overPassedExcessPaise: number;
  persistedReconcileMismatch?: boolean;
  persistedReconcileReason?: string;
  deps: AnalyticsClassifierDeps;
}): ClaimIntegrityCheckReport {
  const checks: ClaimIntegrityCheckItem[] = [];
  const totalClaims = params.uniqueRows.length;

  // 1. Duplicate Claim Keys in raw DB store
  const duplicateKeyCount = Math.max(0, params.rawRowCount - totalClaims);
  checks.push({
    id: 'no_duplicate_keys',
    label: 'Unique Claim Keys in Database',
    passed: duplicateKeyCount === 0,
    expected: '0 duplicates',
    actual: `${duplicateKeyCount} duplicate key(s)`,
    detail:
      duplicateKeyCount === 0
        ? 'Every stored record has a distinct canonical claim_key.'
        : `${duplicateKeyCount} duplicate claim_key record(s) found in storage.`,
  });

  // 2. Potential logical duplicates (same CISF + Sub-Bill/Claimed Amount + Relation + Remarks period)
  const logicalSeen = new Map<string, number>();
  let potentialDuplicateCount = 0;
  for (const r of params.uniqueRows) {
    const cisfCanon = cisfCanonicalCompareKey(depsNormalCisf(r.cisfNoNorm || '', params.deps));
    const claimedP = toPaise(r.amountClaimed);
    const subNorm = normCompactToken(r.subBillNo || '');
    const remNorm = normToken(r.remarks || '');
    if (!cisfCanon || claimedP <= 0) continue;
    const fp = `${cisfCanon}|${subNorm}|${claimedP}|${remNorm}`;
    const prev = logicalSeen.get(fp) || 0;
    if (prev >= 1 && isMeaningfulToken(subNorm)) {
      potentialDuplicateCount += 1;
    }
    logicalSeen.set(fp, prev + 1);
  }
  checks.push({
    id: 'no_logical_duplicates',
    label: 'Logical Claim Uniqueness Check',
    passed: potentialDuplicateCount === 0,
    expected: '0 conflicting copies',
    actual: `${potentialDuplicateCount} potential duplicate(s)`,
    detail:
      potentialDuplicateCount === 0
        ? 'No conflicting logical claim duplicates detected.'
        : `${potentialDuplicateCount} records share identical CISF No., Sub-Bill No., Claimed Amount, and Remarks.`,
  });

  // 3. Category Sum === Total Claims
  const categorySum = params.breakdown.reduce((acc, b) => acc + b.count, 0);
  const categorySumMatch = totalClaims === 0 ? true : categorySum === totalClaims;
  checks.push({
    id: 'status_sum_matches_total',
    label: 'Status Categories Sum = Total Claims',
    passed: categorySumMatch,
    expected: `${totalClaims}`,
    actual: `${categorySum}`,
    detail: categorySumMatch
      ? `All ${totalClaims} claims belong to mutually exclusive primary categories.`
      : `Category sum (${categorySum}) does not equal Total Claims (${totalClaims}).`,
  });

  // 4. IPD + OPD === Pending with Management
  const mgmtCount =
    params.breakdown.find((b) => b.key === 'management_pending')?.count || 0;
  const ipdOpdMatch = params.ipdCount + params.opdCount === mgmtCount;
  checks.push({
    id: 'ipd_opd_matches_management',
    label: 'IPD + OPD = Pending with Management',
    passed: ipdOpdMatch,
    expected: `${mgmtCount}`,
    actual: `${params.ipdCount} IPD + ${params.opdCount} OPD = ${params.ipdCount + params.opdCount}`,
    detail: ipdOpdMatch
      ? 'IPD and OPD sub-totals exactly equal Pending with Management.'
      : 'IPD + OPD sub-totals disagree with Pending with Management total.',
  });

  // 5. Financial Paise Equation Check
  const expectedEligiblePendingPaise =
    params.eligibleClaimedPaise - params.eligiblePassedPaise + params.overPassedExcessPaise;
  const equationMatch =
    expectedEligiblePendingPaise === params.eligiblePendingPaise &&
    params.grossClaimedPaise === params.eligibleClaimedPaise + params.returnedClaimedPaise;
  checks.push({
    id: 'exact_financial_equation',
    label: 'Exact Paise Financial Reconciliation',
    passed: equationMatch,
    expected: `₹${paiseToRupees(expectedEligiblePendingPaise).toFixed(2)}`,
    actual: `₹${paiseToRupees(params.eligiblePendingPaise).toFixed(2)}`,
    detail: equationMatch
      ? 'Gross Claimed, Returned Excluded, Eligible Claimed, Passed, Over-Passed Excess, and Pending reconcile to the exact paisa.'
      : 'Financial arithmetic discrepancy detected between Claimed, Passed, and Pending totals.',
  });

  // 6. Excel-to-DB Reconciliation Verification State
  const syncMatched = !params.persistedReconcileMismatch;
  checks.push({
    id: 'excel_db_sync_state',
    label: 'Excel-to-Portal Sync Status',
    passed: syncMatched,
    expected: 'Matched',
    actual: syncMatched ? 'Verified / Clean' : 'Mismatch Detected',
    detail: syncMatched
      ? 'No unresolved Excel-to-Database mismatch flagged.'
      : params.persistedReconcileReason ||
        'Latest uploaded Excel register and database counts/amounts require reconciliation.',
  });

  const allPassed = checks.every((c) => c.passed);
  return {
    allPassed,
    requiresReconciliation: !allPassed,
    reconciliationMessage: allPassed
      ? 'Data Reconciled Successfully — Excel and Portal Records Matched.'
      : 'RECONCILIATION FAILED — DIFFERENCE DETECTED',
    duplicateKeyCount,
    potentialDuplicateCount,
    checks,
    checkedAt: new Date().toISOString(),
  };
}

function depsNormalCisf(raw: string, deps: AnalyticsClassifierDeps): string {
  return deps.normalizeCisfNo(raw);
}

function toRecordSide(
  rec: ReconcileCanonicalClaimRecord,
  deps: AnalyticsClassifierDeps
): ReconciliationRecordSide {
  const claimedP = Math.max(0, toPaise(rec.amountClaimed));
  const passedP = Math.max(0, toPaise(rec.amountPassed));
  const pendingP = Math.max(0, claimedP - passedP);
  const classified = deps.classifyStatus({
    amountClaimed: paiseToRupees(claimedP),
    amountPassed: paiseToRupees(passedP),
    claimStatusOverride: rec.claimStatusOverride,
    remarks: rec.remarks,
  });
  const ym = deps.extractDateYearMonth(rec.remarks);
  return {
    claimKey: rec.claimKey,
    sourceRow: rec.sourceRow || undefined,
    subBillNo: rec.subBillNo || '-',
    cisfNo: rec.cisfNo || rec.cisfNoNorm || '-',
    rank: rec.rank || '-',
    personnelName: rec.personnelName || '-',
    patientRelation: rec.patientRelation || '-',
    amountClaimed: paiseToRupees(claimedP),
    amountPassed: paiseToRupees(passedP),
    amountPending: classified.key === 'returned' ? 0 : paiseToRupees(pendingP),
    statusCategory: classified.key,
    statusLabel: classified.status,
    managementType:
      classified.key === 'management_pending'
        ? deps.classifyManagementType(rec.remarks)
        : null,
    claimRef: rec.claimRef || '',
    remarks: rec.remarks || '',
    claimYear: ym ? ym.year : null,
    claimMonth: ym ? ym.month : null,
    maskedAccount: rec.maskedAccount || '',
  };
}

function summarizeRecordsForComparison(
  rows: ReconcileCanonicalClaimRecord[],
  deps: AnalyticsClassifierDeps
) {
  const map: Record<
    ClaimAnalyticsStatusKey | 'ipd' | 'opd' | 'grand_total',
    { count: number; claimedP: number; passedP: number; pendingP: number }
  > = {
    unit_pending: { count: 0, claimedP: 0, passedP: 0, pendingP: 0 },
    management_pending: { count: 0, claimedP: 0, passedP: 0, pendingP: 0 },
    ipd: { count: 0, claimedP: 0, passedP: 0, pendingP: 0 },
    opd: { count: 0, claimedP: 0, passedP: 0, pendingP: 0 },
    passed: { count: 0, claimedP: 0, passedP: 0, pendingP: 0 },
    returned: { count: 0, claimedP: 0, passedP: 0, pendingP: 0 },
    grand_total: { count: 0, claimedP: 0, passedP: 0, pendingP: 0 },
  };
  let eligibleClaimedP = 0;
  let eligiblePassedP = 0;
  let eligiblePendingP = 0;

  for (const r of rows) {
    const claimedP = Math.max(0, toPaise(r.amountClaimed));
    const passedP = Math.max(0, toPaise(r.amountPassed));
    const pendingP = Math.max(0, claimedP - passedP);
    const classified = deps.classifyStatus({
      amountClaimed: paiseToRupees(claimedP),
      amountPassed: paiseToRupees(passedP),
      claimStatusOverride: r.claimStatusOverride,
      remarks: r.remarks,
    });

    map.grand_total.count += 1;
    map.grand_total.claimedP += claimedP;
    map.grand_total.passedP += passedP;
    if (classified.key !== 'returned') {
      map.grand_total.pendingP += pendingP;
      eligibleClaimedP += claimedP;
      eligiblePendingP += pendingP;
    }
    eligiblePassedP += passedP;

    const bucket = map[classified.key];
    bucket.count += 1;
    bucket.claimedP += claimedP;
    bucket.passedP += passedP;
    if (classified.key !== 'returned') {
      bucket.pendingP += pendingP;
    }

    if (classified.key === 'management_pending') {
      const sub = deps.classifyManagementType(r.remarks);
      map[sub].count += 1;
      map[sub].claimedP += claimedP;
      map[sub].passedP += passedP;
      map[sub].pendingP += pendingP;
    }
  }

  return {
    map,
    eligibleClaimedP,
    eligiblePassedP,
    eligiblePendingP,
  };
}

export function buildExcelToDbReconciliation(params: {
  excelRows: ReconcileCanonicalClaimRecord[];
  excelDuplicateRowsCount: number;
  excelTotalDataRows?: number;
  unimportedExcelRowsCount?: number;
  unimportedExcelAmount?: number;
  dbRowsRaw: ReconcileCanonicalClaimRecord[];
  scopeYear: number | 'all';
  scopeMonth: number | 'all';
  deps: AnalyticsClassifierDeps;
}): {
  summary: ReconciliationSummaryCounters;
  categoryComparison: ReconciliationCategoryComparisonRow[];
  differences: ExcelReconciliationRecordDiff[];
  matchedPairs: MatchedClaimPair[];
  duplicateDbRows: ReconcileCanonicalClaimRecord[];
  isExactMatch: boolean;
  reconciliationMessage: string;
} {
  // 1. Identify any exact duplicate claim_key rows in DB before scoping
  const dbKeyGroups = new Map<string, ReconcileCanonicalClaimRecord[]>();
  for (const r of params.dbRowsRaw) {
    const k = String(r.claimKey || '').trim();
    const list = dbKeyGroups.get(k) || [];
    list.push(r);
    dbKeyGroups.set(k, list);
  }

  const uniqueDbAll: ReconcileCanonicalClaimRecord[] = [];
  const duplicateDbRows: ReconcileCanonicalClaimRecord[] = [];
  for (const group of dbKeyGroups.values()) {
    uniqueDbAll.push(group[0]);
    for (let i = 1; i < group.length; i += 1) {
      duplicateDbRows.push(group[i]);
    }
  }

  const inScope = (r: ReconcileCanonicalClaimRecord) => {
    if (params.scopeYear === 'all' && params.scopeMonth === 'all') return true;
    const ym = params.deps.extractDateYearMonth(r.remarks);
    if (!ym) return false;
    if (params.scopeYear !== 'all' && ym.year !== params.scopeYear) return false;
    if (params.scopeMonth !== 'all' && ym.month !== params.scopeMonth) return false;
    return true;
  };

  const scopedExcel = params.excelRows.filter(inScope);
  const scopedDb = uniqueDbAll.filter(inScope);
  const scopedDbDupes = duplicateDbRows.filter(inScope);

  const matchResult = matchExcelClaimsToDb(scopedExcel, scopedDb, params.deps);

  const differences: ExcelReconciliationRecordDiff[] = [];
  let matchedExactCount = 0;
  let statusMismatchCount = 0;
  let amountMismatchCount = 0;
  let ipdOpdMismatchCount = 0;
  let datePeriodMismatchCount = 0;
  let fieldMismatchCount = 0;

  const makeDiffId = (seed: string) =>
    crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);

  // Duplicate DB rows
  for (const dup of scopedDbDupes) {
    const side = toRecordSide(dup, params.deps);
    differences.push({
      diffId: makeDiffId(`dup:${dup.id || ''}:${dup.claimKey}`),
      category: 'duplicate_in_db',
      categoryLabel: 'Duplicate in DB',
      severity: 'high',
      matchConfidence: 'Duplicate claim_key in database',
      targetClaimKey: dup.claimKey,
      excelRecord: null,
      databaseRecord: side,
      changedFields: ['duplicate_row'],
      proposedAction: 'deduplicate',
      proposedCorrectionSummary: `Remove duplicate database copy of ${side.cisfNo} (${side.subBillNo})`,
    });
  }

  // Matched pairs -> inspect field/status/amount/ipd_opd/period diffs
  for (const pair of matchResult.matched) {
    const exSide = toRecordSide(pair.excelRow, params.deps);
    const dbSide = toRecordSide(pair.dbRow, params.deps);
    const changedFields: string[] = [];

    const statusChanged = exSide.statusCategory !== dbSide.statusCategory;
    const amountChanged =
      toPaise(pair.excelRow.amountClaimed) !== toPaise(pair.dbRow.amountClaimed) ||
      toPaise(pair.excelRow.amountPassed) !== toPaise(pair.dbRow.amountPassed);
    const ipdOpdChanged =
      exSide.statusCategory === 'management_pending' &&
      dbSide.statusCategory === 'management_pending' &&
      exSide.managementType !== dbSide.managementType;
    const periodChanged =
      exSide.claimYear !== dbSide.claimYear || exSide.claimMonth !== dbSide.claimMonth;

    if (statusChanged) {
      changedFields.push('Status');
      statusMismatchCount += 1;
    }
    if (amountChanged) {
      if (toPaise(pair.excelRow.amountClaimed) !== toPaise(pair.dbRow.amountClaimed)) {
        changedFields.push('Amount Claimed');
      }
      if (toPaise(pair.excelRow.amountPassed) !== toPaise(pair.dbRow.amountPassed)) {
        changedFields.push('Amount Passed');
      }
      amountMismatchCount += 1;
    }
    if (ipdOpdChanged) {
      changedFields.push('IPD / OPD Type');
      ipdOpdMismatchCount += 1;
    }
    if (periodChanged) {
      changedFields.push('Reporting Period');
      datePeriodMismatchCount += 1;
    }
    if (normToken(pair.excelRow.rank) !== normToken(pair.dbRow.rank)) changedFields.push('Rank');
    if (normToken(pair.excelRow.personnelName) !== normToken(pair.dbRow.personnelName)) {
      changedFields.push('Personnel Name');
    }
    if (normToken(pair.excelRow.patientRelation) !== normToken(pair.dbRow.patientRelation)) {
      changedFields.push('Patient Relation');
    }
    if (normToken(pair.excelRow.subBillNo) !== normToken(pair.dbRow.subBillNo)) {
      changedFields.push('Sub-Bill No.');
    }
    if (normToken(pair.excelRow.remarks) !== normToken(pair.dbRow.remarks)) {
      changedFields.push('Remarks');
    }
    if (
      pair.excelRow.accountHash &&
      pair.dbRow.accountHash &&
      pair.excelRow.accountHash !== pair.dbRow.accountHash
    ) {
      changedFields.push('Account No.');
    }

    if (changedFields.length === 0) {
      matchedExactCount += 1;
      continue;
    }

    let primaryCategory: Exclude<ReconciliationDiscrepancyCategory, 'matched'> = 'field_mismatch';
    let categoryLabel = 'Field Mismatch';
    let severity: 'high' | 'medium' | 'low' = 'low';

    if (statusChanged) {
      primaryCategory = 'status_mismatch';
      categoryLabel = 'Status Mismatch';
      severity = 'high';
    } else if (amountChanged) {
      primaryCategory = 'amount_mismatch';
      categoryLabel = 'Amount Mismatch';
      severity = 'high';
    } else if (ipdOpdChanged) {
      primaryCategory = 'ipd_opd_mismatch';
      categoryLabel = 'IPD / OPD Mismatch';
      severity = 'medium';
    } else if (periodChanged) {
      primaryCategory = 'date_period_mismatch';
      categoryLabel = 'Date / Period Mismatch';
      severity = 'medium';
    } else {
      fieldMismatchCount += 1;
    }

    differences.push({
      diffId: makeDiffId(`upd:${pair.dbRow.claimKey}:${pair.excelRow.sourceRow}`),
      category: primaryCategory,
      categoryLabel,
      severity,
      matchConfidence: pair.matchConfidence,
      targetClaimKey: pair.dbRow.claimKey,
      excelRecord: exSide,
      databaseRecord: dbSide,
      changedFields,
      proposedAction: 'update',
      proposedCorrectionSummary: `Update DB record (${changedFields.join(', ')}) to match Excel Row ${pair.excelRow.sourceRow}`,
    });
  }

  // Missing in DB
  for (const ex of matchResult.unmatchedExcel) {
    const exSide = toRecordSide(ex, params.deps);
    differences.push({
      diffId: makeDiffId(`ins:${ex.claimKey}:${ex.sourceRow}`),
      category: 'missing_in_db',
      categoryLabel: 'Missing in DB',
      severity: 'high',
      matchConfidence: 'Present in verified Excel, absent in DB',
      targetClaimKey: ex.claimKey,
      excelRecord: exSide,
      databaseRecord: null,
      changedFields: ['Missing Record'],
      proposedAction: 'insert',
      proposedCorrectionSummary: `Insert Excel Row ${ex.sourceRow} (${exSide.cisfNo}, ₹${exSide.amountClaimed.toFixed(2)}) into DB`,
    });
  }

  // Excess in DB
  for (const db of matchResult.unmatchedDb) {
    const dbSide = toRecordSide(db, params.deps);
    differences.push({
      diffId: makeDiffId(`exc:${db.claimKey}:${db.id || ''}`),
      category: 'excess_in_db',
      categoryLabel: 'Excess DB Record',
      severity: 'high',
      matchConfidence: 'Present in DB, absent in uploaded Excel',
      targetClaimKey: db.claimKey,
      excelRecord: null,
      databaseRecord: dbSide,
      changedFields: ['Not in Latest Excel'],
      proposedAction: 'remove_excess',
      proposedCorrectionSummary: `Remove excess DB record ${dbSide.cisfNo} (${dbSide.subBillNo}, ₹${dbSide.amountClaimed.toFixed(2)}) after backup`,
    });
  }

  const exAgg = summarizeRecordsForComparison(scopedExcel, params.deps);
  const dbAgg = summarizeRecordsForComparison([...scopedDb, ...scopedDbDupes], params.deps);

  const orderedCategories: Array<{
    key: ReconciliationCategoryComparisonRow['key'];
    label: string;
  }> = [
    { key: 'unit_pending', label: 'Unit Level Pending' },
    { key: 'management_pending', label: 'Pending with Management' },
    { key: 'ipd', label: 'IPD Claims (under Management)' },
    { key: 'opd', label: 'OPD Claims (under Management)' },
    { key: 'passed', label: 'Passed' },
    { key: 'returned', label: 'Returned / Objection' },
    { key: 'grand_total', label: 'Grand Total' },
  ];

  const categoryComparison: ReconciliationCategoryComparisonRow[] = orderedCategories.map((c) => {
    const e = exAgg.map[c.key];
    const d = dbAgg.map[c.key];
    return {
      key: c.key,
      label: c.label,
      excelCount: e.count,
      dbCount: d.count,
      countDiff: d.count - e.count,
      excelAmountClaimed: paiseToRupees(e.claimedP),
      dbAmountClaimed: paiseToRupees(d.claimedP),
      amountClaimedDiff: paiseToRupees(d.claimedP - e.claimedP),
      excelAmountPassed: paiseToRupees(e.passedP),
      dbAmountPassed: paiseToRupees(d.passedP),
      excelAmountPending: paiseToRupees(e.pendingP),
      dbAmountPending: paiseToRupees(d.pendingP),
    };
  });

  // Compare Year/Month classification buckets between Excel and DB in exact paise
  const buildPeriodMap = (rows: ReconcileCanonicalClaimRecord[]) => {
    const pMap = new Map<string, { count: number; claimedP: number; passedP: number }>();
    for (const r of rows) {
      const ym = params.deps.extractDateYearMonth(r.remarks);
      const key = ym ? `${ym.year}-${String(ym.month).padStart(2, '0')}` : 'UNKNOWN';
      const prev = pMap.get(key) || { count: 0, claimedP: 0, passedP: 0 };
      prev.count += 1;
      prev.claimedP += Math.max(0, toPaise(r.amountClaimed));
      prev.passedP += Math.max(0, toPaise(r.amountPassed));
      pMap.set(key, prev);
    }
    return pMap;
  };
  const exPeriods = buildPeriodMap(scopedExcel);
  const dbPeriods = buildPeriodMap([...scopedDb, ...scopedDbDupes]);
  const allPeriodKeys = new Set([...exPeriods.keys(), ...dbPeriods.keys()]);
  let periodBucketMismatchCount = 0;
  for (const pk of allPeriodKeys) {
    const ep = exPeriods.get(pk) || { count: 0, claimedP: 0, passedP: 0 };
    const dp = dbPeriods.get(pk) || { count: 0, claimedP: 0, passedP: 0 };
    if (ep.count !== dp.count || ep.claimedP !== dp.claimedP || ep.passedP !== dp.passedP) {
      periodBucketMismatchCount += 1;
    }
  }

  const unimportedCount = Math.max(0, params.unimportedExcelRowsCount ?? 0);
  const unimportedAmountPaise = Math.max(0, toPaise(params.unimportedExcelAmount ?? 0));

  const summary: ReconciliationSummaryCounters = {
    excelClaimCount: scopedExcel.length,
    dbClaimCount: scopedDb.length + scopedDbDupes.length,
    countDiff: scopedDb.length + scopedDbDupes.length - scopedExcel.length,
    excelGrossAmount: paiseToRupees(exAgg.map.grand_total.claimedP),
    dbGrossAmount: paiseToRupees(dbAgg.map.grand_total.claimedP),
    grossAmountDiff: paiseToRupees(dbAgg.map.grand_total.claimedP - exAgg.map.grand_total.claimedP),
    excelEligibleClaimed: paiseToRupees(exAgg.eligibleClaimedP),
    dbEligibleClaimed: paiseToRupees(dbAgg.eligibleClaimedP),
    eligibleClaimedDiff: paiseToRupees(dbAgg.eligibleClaimedP - exAgg.eligibleClaimedP),
    excelPassedAmount: paiseToRupees(exAgg.eligiblePassedP),
    dbPassedAmount: paiseToRupees(dbAgg.eligiblePassedP),
    passedAmountDiff: paiseToRupees(dbAgg.eligiblePassedP - exAgg.eligiblePassedP),
    excelPendingAmount: paiseToRupees(exAgg.eligiblePendingP),
    dbPendingAmount: paiseToRupees(dbAgg.eligiblePendingP),
    pendingAmountDiff: paiseToRupees(dbAgg.eligiblePendingP - exAgg.eligiblePendingP),
    matchedCount: matchedExactCount,
    duplicateRecordsCount: scopedDbDupes.length,
    missingInDbCount: matchResult.unmatchedExcel.length,
    excessInDbCount: matchResult.unmatchedDb.length,
    statusMismatchCount,
    amountMismatchCount,
    ipdOpdMismatchCount,
    datePeriodMismatchCount: Math.max(datePeriodMismatchCount, periodBucketMismatchCount),
    fieldMismatchCount,
    excelDuplicateRowsCount: params.excelDuplicateRowsCount,
    unimportedExcelRowsCount: unimportedCount,
    unimportedExcelAmount: paiseToRupees(unimportedAmountPaise),
    excelTotalDataRows: params.excelTotalDataRows ?? params.excelRows.length,
  };

  const allCategoriesReconciled = categoryComparison.every(
    (c) =>
      c.countDiff === 0 &&
      toPaise(c.amountClaimedDiff) === 0 &&
      toPaise(c.excelAmountPassed) === toPaise(c.dbAmountPassed) &&
      toPaise(c.excelAmountPending) === toPaise(c.dbAmountPending)
  );

  const isExactMatch =
    summary.countDiff === 0 &&
    toPaise(summary.grossAmountDiff) === 0 &&
    toPaise(summary.eligibleClaimedDiff) === 0 &&
    toPaise(summary.passedAmountDiff) === 0 &&
    toPaise(summary.pendingAmountDiff) === 0 &&
    allCategoriesReconciled &&
    periodBucketMismatchCount === 0 &&
    summary.duplicateRecordsCount === 0 &&
    summary.missingInDbCount === 0 &&
    summary.excessInDbCount === 0 &&
    summary.statusMismatchCount === 0 &&
    summary.amountMismatchCount === 0 &&
    summary.ipdOpdMismatchCount === 0 &&
    summary.datePeriodMismatchCount === 0 &&
    unimportedCount === 0 &&
    unimportedAmountPaise === 0;

  return {
    summary,
    categoryComparison,
    differences,
    matchedPairs: matchResult.matched,
    duplicateDbRows: scopedDbDupes,
    isExactMatch,
    reconciliationMessage: isExactMatch
      ? 'Data Reconciled Successfully — Excel and Portal Records Matched.'
      : 'RECONCILIATION FAILED — DIFFERENCE DETECTED',
  };
}
