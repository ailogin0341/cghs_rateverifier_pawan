import type {
  AuditClassification,
  AuditEntry,
  AuditEntryStatus,
  PreviousCghsMatchSnapshot,
} from '../types/cghs';
import {
  addRupeesExact,
  paiseToRupees,
  roundCurrencyExact,
  toPaise,
} from './currency.ts';

export const MEDICINE_CGHS_NAME = 'Medicine / Drug / Vaccine';
export const VACCINE_CGHS_NAME = 'Vaccine (Unlisted)';
export const CONSUMABLE_CGHS_NAME = 'Medical Consumable';
export const PACKAGE_CGHS_NAME = 'Included in CGHS Package';
export const NON_ADMISSIBLE_CGHS_NAME = 'Non-Admissible Charge';
export const BILL_ADJUSTMENT_CGHS_NAME = 'Bill Adjustment / Concession';

export const MEDICINE_STATUS_LABEL = 'Medicine Allowed' as const;
export const MEDICINE_TOOLTIP_TEXT =
  'Allow admissible medicine, drug or vaccine not separately listed in the CGHS Rate List.';

export const CLASSIFICATION_LABELS: Record<AuditClassification, string> = {
  CGHS_PROCEDURE: 'CGHS Listed Procedure',
  MEDICINE: 'Medicine / Drug',
  VACCINE: 'Vaccine',
  CONSUMABLE: 'Medical Consumable',
  INCLUDED_IN_PACKAGE: 'Included in Package',
  NON_ADMISSIBLE: 'Non-Admissible',
  MANUAL_VERIFICATION: 'Manual Verification Required',
  BILL_ADJUSTMENT: 'Bill Adjustment',
};

const MEDICINE_KEYWORD_RE =
  /\b(medicines?|drugs?|tablets?|tab\.?|capsules?|cap\.?|syrups?|suspensions?|injections?|inj\.?|vaccines?|vaccination|immuni[sz]ation|oral\s+polio(?:\s+virus)?(?:\s+vaccine)?|opv|bcg(?:\s+vaccine)?|dpt|dtap|mmr|tetanus|toxoid|pharmaceuticals?|pharma|pharmacy|eye\s*drops?|ear\s*drops?|nasal\s*drops?|drops|ointments?|creams?|gels?|lotions?|inhalers?|rotacaps?|respules?|nebules?|insulin|iv\s*fluids?|normal\s*saline|dextrose|ringer\s*lactate|antibiotics?|paracetamol|amoxicillin|pantoprazole|omeprazole|azithromycin|ceftriaxone|metronidazole|ampoules?|vials?|sachets?|suppositor(?:y|ies)|lozenges?|infusions?)\b/i;

const VACCINE_KEYWORD_RE =
  /\b(vaccines?|vaccination|immuni[sz]ation|oral\s+polio(?:\s+virus)?(?:\s+vaccine)?|opv|bcg(?:\s+vaccine)?|dpt|dtap|mmr|tetanus|toxoid|hepatitis\s*[ab]\s*vaccine|rabies\s*vaccine|pentavalent|rotavirus|pneumococcal)\b/i;

const NON_ADMISSIBLE_CHARGE_RE =
  /\b(service\s*charges?|registration\s*(?:charges?|fee)|admission\s*(?:charges?|fee)|administrative\s*(?:charges?|fee)|admin\s*(?:charges?|fee)|mrd\s*(?:charges?|fee)|medical\s*record(?:s)?\s*(?:charges?|fee)|documentation\s*(?:charges?|fee)|file\s*(?:charges?|fee)|duplicate\s*bill|folder\s*(?:charges?|fee)|stationery|smart\s*card|id\s*card|reimbursement\s*certific(?:ate)?|medical\s*certific(?:ate)?|certificate\s*fee|biomedical\s*waste|gst|cgst|sgst|igst|utgst|vat\b|service\s*tax|tax(?:es)?\b|attendant\s*(?:food|meal|charges?)|diet(?:ary)?\s*(?:charges?|extra)|guest\s*meal|cafeteria|canteen|mineral\s*water|cosmetic|toiletry|toiletries|sanitary\s*kit|parking|laundry)\b/i;

const BILL_ADJUSTMENT_RE =
  /\b(rupee\s+adjustment|dis\.?\s*bi\b|round(?:ing)?\s*off|bill\s+adjustment|discount\s+adjustment|credit\s+adjustment|debit\s+adjustment|rebate|waiver|concession\s+adj|hospital\s+discount|overall\s+discount|less\s*discount)\b/i;

const CONSUMABLE_ITEM_RE =
  /\b(consumables?|disposables?|gloves?|syringes?|needles?|cotton|gauze|bandages?|micropore|plaster|cannula|catheter|iv\s*set|drip\s*set|scalpel|blade|mask|apron|gown|kit\b|drape|thermometer|ecg\s*(?:lead|electrodes?)|ryles?\s*tube|foley|urobag|urine\s*bag|diaper|underpad|sanitary\s*pad|wipes|swab|dressing\s*pack)\b/i;

const CGHS_PACKAGE_RE =
  /\b(package|surgery|surgical|operation|caesarean|cesarean|c-section|delivery|cholecystectomy|hernia|appendicectomy|appendectomy|angioplasty|cataract|arthroplasty|replacement|laparoscopic|hysterectomy|thyroidectomy|mastectomy|craniotomy|bypass|cabg|stenting|procedure\s*package|ipd\s*package)\b/i;

const PACKAGE_ROUTINE_SUBSUMED_RE =
  /\b(registration|admission|consult(?:ation)?|prof(?:essional)?\s*(?:charges?|fee)|surgeon|anaesthes|anesthes|doctor\s*visit|specialist\s*visit|visit\s*charges?|nursing|syringe|needle|gloves?|cotton|gauze|bandage|cannula|catheter|iv\s*set|dressing|routine\s*investigation|cbc|haemoglobin|hemoglobin|hb|blood\s*sugar|grbs|rbs|urine\s*routine|ecg)\b/i;

export interface MedicineAdmissibilityAssessment {
  isSuggestedMedicine: boolean;
  isSuggestedVaccine: boolean;
  isNonAdmissible: boolean;
  nonAdmissibleReason: string | null;
  isConsumableOrAmbiguous: boolean;
  consumableWarning: string | null;
  hasPackageDuplicateWarning: boolean;
  packageWarning: string | null;
  canApprove: boolean;
  matchedKeywords: string[];
}

export interface AuditEntrySummary {
  grossBilled: number;
  billAdjustments: number;
  netBilled: number;
  billed: number;
  ceiling: number;
  cghsMatchedAmount: number;
  medicineAllowedAmount: number;
  consumablesAllowedAmount: number;
  totalAdmissibleAmount: number;
  cghsCeilingDeduction: number;
  nonAdmissibleAmount: number;
  includedInPackageAmount: number;
  pendingVerificationAmount: number;
  pendingVerificationCount: number;
  deduction: number;
  payable: number;
  unreconciledDifference: number;
  medicineAllowedCount: number;
  consumablesAllowedCount: number;
  packageCount: number;
  nonAdmissibleCount: number;
}

export interface AuditReconciliationReadiness {
  canExportFinalPdf: boolean;
  blockers: string[];
  pendingCount: number;
  unverifiedOcrCount: number;
  unreasonedApprovalCount: number;
  unreconciledDifference: number;
}

export interface PackageInclusionAdvice {
  hasActivePackage: boolean;
  packageRowDescription?: string;
  subsumedCandidateRows: Array<{ idx: number; reason: string }>;
}

export function resolveEntryClassification(
  entry: Partial<AuditEntry> | null | undefined
): AuditClassification {
  if (!entry) return 'MANUAL_VERIFICATION';
  const rawClass = String(entry.classification || '').trim().toUpperCase();
  if (
    rawClass === 'BILL_ADJUSTMENT' ||
    entry.status === 'Bill Adjustment' ||
    Number(entry.billedAmount) < 0 ||
    entry.chargeNature === 'billing_adjustment'
  ) {
    return 'BILL_ADJUSTMENT';
  }
  if (rawClass === 'INCLUDED_IN_PACKAGE' || entry.status === 'Included in Package') {
    return 'INCLUDED_IN_PACKAGE';
  }
  if (rawClass === 'NON_ADMISSIBLE' || entry.status === 'Non-Admissible') {
    return 'NON_ADMISSIBLE';
  }
  if (rawClass === 'CONSUMABLE' || entry.status === 'Consumable Allowed') {
    return 'CONSUMABLE';
  }
  if (rawClass === 'VACCINE' || entry.status === 'Vaccine Allowed') {
    return 'VACCINE';
  }
  if (
    rawClass === 'MEDICINE' ||
    Boolean(entry.is_medicine_allowed ?? entry.isMedicineAllowed) ||
    entry.status === 'Medicine Allowed'
  ) {
    return 'MEDICINE';
  }
  if (entry.status === 'Matched') {
    return 'CGHS_PROCEDURE';
  }
  if (rawClass === 'CGHS_PROCEDURE') {
    return entry.status === 'Pending' || entry.status === 'Not Found' || entry.status === 'Unlisted'
      ? 'MANUAL_VERIFICATION'
      : 'CGHS_PROCEDURE';
  }
  return 'MANUAL_VERIFICATION';
}

export function isEntryMedicineAllowed(entry: Partial<AuditEntry> | null | undefined): boolean {
  if (!entry) return false;
  const cls = resolveEntryClassification(entry);
  return cls === 'MEDICINE' || cls === 'VACCINE';
}

export function isEntryManuallyAllowed(entry: Partial<AuditEntry> | null | undefined): boolean {
  if (!entry) return false;
  const cls = resolveEntryClassification(entry);
  return cls === 'MEDICINE' || cls === 'VACCINE' || cls === 'CONSUMABLE';
}

export function sanitizeMedicineRemarks(raw: unknown): string {
  const cleaned = String(raw ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.slice(0, 250);
}

export function canUserApproveMedicine(role: unknown): boolean {
  const normalized = String(role || '').trim().toLowerCase();
  return normalized === 'admin' || normalized === 'user';
}

export function isRowCghsPackage(entry: Partial<AuditEntry>): boolean {
  if (isEntryManuallyAllowed(entry)) return false;
  if (entry.status !== 'Matched') return false;
  const text = `${entry.treatment || ''} ${entry.cghsName || ''}`.trim();
  if (!text) return false;
  const rateNum = Number(entry.cghsRate);
  if (CGHS_PACKAGE_RE.test(text)) {
    return !Number.isFinite(rateNum) || rateNum >= 1000;
  }
  return false;
}

export function evaluatePackageInclusions(
  entries: Partial<AuditEntry>[],
  claimType?: string
): PackageInclusionAdvice {
  const packageRow = entries.find((e) => isRowCghsPackage(e));
  if (!packageRow) {
    return { hasActivePackage: false, subsumedCandidateRows: [] };
  }
  const pkgDesc = `${packageRow.cghsName || packageRow.treatment || 'CGHS Package'} (${packageRow.cghsCode || 'Package'})`;
  const subsumedCandidateRows: Array<{ idx: number; reason: string }> = [];

  entries.forEach((e, idx) => {
    if (e === packageRow) return;
    const cls = resolveEntryClassification(e);
    if (cls === 'INCLUDED_IN_PACKAGE' || cls === 'NON_ADMISSIBLE' || cls === 'BILL_ADJUSTMENT') {
      return;
    }
    const text = String(e.treatment || '').trim();
    if (!text) return;
    const isPackageContext =
      String(claimType || '').toUpperCase() === 'IPD' ||
      String(claimType || '').toUpperCase() !== 'OPD' ||
      entries.some((other) => /\b(room\s*rent|ward|icu|admission|bed\s*charges?)\b/i.test(String(other.treatment || '')));

    if (
      isPackageContext &&
      (PACKAGE_ROUTINE_SUBSUMED_RE.test(text) || CONSUMABLE_ITEM_RE.test(text) || MEDICINE_KEYWORD_RE.test(text))
    ) {
      subsumedCandidateRows.push({
        idx,
        reason: `Potentially subsumed under ${pkgDesc} (CGHS Package OM guidelines — check before separate payment)`,
      });
    }
  });

  return {
    hasActivePackage: true,
    packageRowDescription: pkgDesc,
    subsumedCandidateRows,
  };
}

export function assessMedicineCandidate(
  entry: Partial<AuditEntry>,
  allEntries: Partial<AuditEntry>[] = [],
  currentIndex = -1
): MedicineAdmissibilityAssessment {
  const treatmentText = String(entry.treatment || '').trim();
  const sectionText = String(entry.sectionName || '').trim();
  const combined = `${treatmentText} ${sectionText}`.trim();

  const nonAdminCharge =
    entry.chargeNature === 'administrative' || entry.chargeNature === 'billing_adjustment';
  const matchesNonAdmissibleRe = NON_ADMISSIBLE_CHARGE_RE.test(treatmentText);
  const isBillAdj = BILL_ADJUSTMENT_RE.test(treatmentText) || Number(entry.billedAmount) < 0;
  const isNonAdmissible = nonAdminCharge || matchesNonAdmissibleRe || isBillAdj;

  let nonAdmissibleReason: string | null = null;
  if (isNonAdmissible) {
    nonAdmissibleReason =
      isBillAdj || /\b(gst|tax|discount|round|adjust)\b/i.test(treatmentText)
        ? 'Taxes, discounts, and billing adjustments cannot be marked as Medicine Allowed.'
        : 'Administrative, registration, service, or non-medical charges cannot be approved as Medicine.';
  }

  const matchedKeywords: string[] = [];
  const keywordMatch = treatmentText.match(MEDICINE_KEYWORD_RE);
  if (keywordMatch) {
    matchedKeywords.push(keywordMatch[0]);
  }
  const isSuggestedVaccine = !isNonAdmissible && VACCINE_KEYWORD_RE.test(treatmentText);
  const isSuggestedMedicine = !isNonAdmissible && (Boolean(keywordMatch) || isSuggestedVaccine);

  const isConsumableOrAmbiguous =
    !isNonAdmissible &&
    (CONSUMABLE_ITEM_RE.test(combined) ||
      (!isSuggestedMedicine && /\b(misc|other|general|item|material)\b/i.test(treatmentText)));

  const consumableWarning = isConsumableOrAmbiguous
    ? 'Consumable / disposable item detected — classify separately under Medical Consumable or check package inclusion.'
    : null;

  const hasPackageOnBill = allEntries.some(
    (other, i) => i !== currentIndex && isRowCghsPackage(other)
  );
  const hasPackageDuplicateWarning = !isNonAdmissible && hasPackageOnBill;
  const packageWarning = hasPackageDuplicateWarning
    ? 'This bill includes an approved CGHS package — ensure medicines/consumables are not already covered inside the package.'
    : null;

  return {
    isSuggestedMedicine,
    isSuggestedVaccine,
    isNonAdmissible,
    nonAdmissibleReason,
    isConsumableOrAmbiguous,
    consumableWarning,
    hasPackageDuplicateWarning,
    packageWarning,
    canApprove: !isNonAdmissible,
    matchedKeywords,
  };
}

export function computeEntryCeiling(entry: Partial<AuditEntry>): number | null {
  const cls = resolveEntryClassification(entry);
  if (cls === 'MEDICINE' || cls === 'VACCINE' || cls === 'CONSUMABLE') {
    return roundCurrencyExact(Math.max(0, Number(entry.billedAmount) || 0));
  }
  if (cls === 'NON_ADMISSIBLE' || cls === 'INCLUDED_IN_PACKAGE' || cls === 'BILL_ADJUSTMENT') {
    return 0;
  }
  if (cls === 'MANUAL_VERIFICATION') {
    return null;
  }
  if (entry.cghsRate === null || entry.cghsRate === undefined) return null;
  if (typeof entry.cghsRate === 'string' && isNaN(parseFloat(entry.cghsRate))) return null;
  const r = parseFloat(String(entry.cghsRate));
  if (isNaN(r)) return null;
  return Math.ceil(r * (Number(entry.qty) || 1));
}

export function computeEntryPayable(
  entry: Partial<AuditEntry>,
  ceiling: number | null
): number | null {
  const cls = resolveEntryClassification(entry);
  if (cls === 'MEDICINE' || cls === 'VACCINE' || cls === 'CONSUMABLE') {
    return roundCurrencyExact(Math.max(0, Number(entry.billedAmount) || 0));
  }
  if (cls === 'NON_ADMISSIBLE' || cls === 'INCLUDED_IN_PACKAGE') {
    return 0;
  }
  if (cls === 'BILL_ADJUSTMENT') {
    return roundCurrencyExact(Number(entry.billedAmount) || 0);
  }
  if (cls === 'MANUAL_VERIFICATION' || ceiling === null) {
    return null;
  }
  const billed = roundCurrencyExact(Math.max(0, Number(entry.billedAmount) || 0));
  return Math.min(billed, ceiling);
}

export function computeEntryDeduction(
  entry: Partial<AuditEntry>,
  ceiling: number | null
): number {
  const cls = resolveEntryClassification(entry);
  const billed = roundCurrencyExact(Math.max(0, Number(entry.billedAmount) || 0));

  if (cls === 'MEDICINE' || cls === 'VACCINE' || cls === 'CONSUMABLE') {
    return 0;
  }
  if (cls === 'NON_ADMISSIBLE' || cls === 'INCLUDED_IN_PACKAGE') {
    return billed;
  }
  if (cls === 'BILL_ADJUSTMENT' || cls === 'MANUAL_VERIFICATION' || ceiling === null) {
    return 0;
  }
  const billedPaise = toPaise(billed);
  const ceilingPaise = toPaise(ceiling);
  const diff = billedPaise - ceilingPaise;
  return diff > 0 ? paiseToRupees(diff) : 0;
}

export function computeEntryPendingAmount(entry: Partial<AuditEntry>): number {
  const cls = resolveEntryClassification(entry);
  if (cls !== 'MANUAL_VERIFICATION') return 0;
  return roundCurrencyExact(Math.max(0, Number(entry.billedAmount) || 0));
}

export function summarizeAuditEntries(entries: Partial<AuditEntry>[]): AuditEntrySummary {
  let grossBilledPaise = 0;
  let billAdjustmentsPaise = 0;
  let ceilingPaise = 0;

  let cghsMatchedPaise = 0;
  let medicineAllowedPaise = 0;
  let consumablesAllowedPaise = 0;
  let cghsCeilingDeductionPaise = 0;
  let nonAdmissiblePaise = 0;
  let includedInPackagePaise = 0;
  let pendingVerificationPaise = 0;

  let pendingVerificationCount = 0;
  let medicineAllowedCount = 0;
  let consumablesAllowedCount = 0;
  let packageCount = 0;
  let nonAdmissibleCount = 0;

  for (const e of entries) {
    const cls = resolveEntryClassification(e);
    const rawAmt = roundCurrencyExact(Number(e.billedAmount) || 0);

    if (cls === 'BILL_ADJUSTMENT') {
      // Positive concession/discount labels treated as negative adjustment if entered positive without surcharge
      const signedAdj =
        rawAmt > 0 && /\b(discount|concession|rebate|waiver|less)\b/i.test(String(e.treatment || ''))
          ? -rawAmt
          : rawAmt;
      billAdjustmentsPaise += toPaise(signedAdj);
      continue;
    }

    const lineBilled = Math.max(0, rawAmt);
    const linePaise = toPaise(lineBilled);
    grossBilledPaise += linePaise;

    if (cls === 'MEDICINE' || cls === 'VACCINE') {
      ceilingPaise += linePaise;
      medicineAllowedPaise += linePaise;
      medicineAllowedCount += 1;
      continue;
    }

    if (cls === 'CONSUMABLE') {
      ceilingPaise += linePaise;
      consumablesAllowedPaise += linePaise;
      consumablesAllowedCount += 1;
      continue;
    }

    if (cls === 'INCLUDED_IN_PACKAGE') {
      includedInPackagePaise += linePaise;
      packageCount += 1;
      continue;
    }

    if (cls === 'NON_ADMISSIBLE') {
      nonAdmissiblePaise += linePaise;
      nonAdmissibleCount += 1;
      continue;
    }

    const c = computeEntryCeiling(e);
    if (cls === 'CGHS_PROCEDURE' && c !== null) {
      const cPaise = toPaise(c);
      ceilingPaise += cPaise;
      const admissiblePaise = Math.min(linePaise, cPaise);
      const dedPaise = Math.max(0, linePaise - admissiblePaise);
      cghsMatchedPaise += admissiblePaise;
      cghsCeilingDeductionPaise += dedPaise;
      continue;
    }

    // Any remaining Pending / Not Found / Unlisted / Low-Confidence item stays in Pending Verification (never silently deducted!)
    pendingVerificationPaise += linePaise;
    pendingVerificationCount += 1;
  }

  const netBilledPaise = grossBilledPaise + billAdjustmentsPaise;

  // Absorb bill-level adjustments cleanly without double-counting:
  // Negative discount/round-off reduces over-ceiling deductions first, then non-admissible/package, and only caps admissible if Net Billed < Admissible.
  if (billAdjustmentsPaise < 0) {
    let absorbRemaining = -billAdjustmentsPaise;
    const absorbFrom = (bucket: number): [number, number] => {
      const take = Math.min(bucket, absorbRemaining);
      absorbRemaining -= take;
      return [bucket - take, take];
    };
    [cghsCeilingDeductionPaise] = absorbFrom(cghsCeilingDeductionPaise);
    [nonAdmissiblePaise] = absorbFrom(nonAdmissiblePaise);
    [includedInPackagePaise] = absorbFrom(includedInPackagePaise);
    [pendingVerificationPaise] = absorbFrom(pendingVerificationPaise);
    [consumablesAllowedPaise] = absorbFrom(consumablesAllowedPaise);
    [medicineAllowedPaise] = absorbFrom(medicineAllowedPaise);
    [cghsMatchedPaise] = absorbFrom(cghsMatchedPaise);
  } else if (billAdjustmentsPaise > 0) {
    nonAdmissiblePaise += billAdjustmentsPaise;
  }

  const cghsMatchedAmount = paiseToRupees(cghsMatchedPaise);
  const medicineAllowedAmount = paiseToRupees(medicineAllowedPaise);
  const consumablesAllowedAmount = paiseToRupees(consumablesAllowedPaise);
  const totalAdmissibleAmount = addRupeesExact(
    cghsMatchedAmount,
    medicineAllowedAmount,
    consumablesAllowedAmount
  );

  const cghsCeilingDeduction = paiseToRupees(cghsCeilingDeductionPaise);
  const nonAdmissibleAmount = paiseToRupees(nonAdmissiblePaise);
  const includedInPackageAmount = paiseToRupees(includedInPackagePaise);
  const pendingVerificationAmount = paiseToRupees(pendingVerificationPaise);

  const totalDeductionPaise =
    cghsCeilingDeductionPaise + nonAdmissiblePaise + includedInPackagePaise;
  const totalAdmissiblePaise =
    cghsMatchedPaise + medicineAllowedPaise + consumablesAllowedPaise;

  const unreconciledPaise =
    netBilledPaise - (totalAdmissiblePaise + totalDeductionPaise + pendingVerificationPaise);

  const netBilled = paiseToRupees(netBilledPaise);

  return {
    grossBilled: paiseToRupees(grossBilledPaise),
    billAdjustments: paiseToRupees(billAdjustmentsPaise),
    netBilled,
    billed: netBilled,
    ceiling: paiseToRupees(ceilingPaise),
    cghsMatchedAmount,
    medicineAllowedAmount,
    consumablesAllowedAmount,
    totalAdmissibleAmount,
    cghsCeilingDeduction,
    nonAdmissibleAmount,
    includedInPackageAmount,
    pendingVerificationAmount,
    pendingVerificationCount,
    deduction: paiseToRupees(totalDeductionPaise),
    payable: totalAdmissibleAmount,
    unreconciledDifference: paiseToRupees(unreconciledPaise),
    medicineAllowedCount,
    consumablesAllowedCount,
    packageCount,
    nonAdmissibleCount,
  };
}

export function getAuditReconciliationReadiness(
  entries: Partial<AuditEntry>[],
  options: { pendingOtherChargesCount?: number } = {}
): AuditReconciliationReadiness {
  const summary = summarizeAuditEntries(entries);
  const blockers: string[] = [];

  if (entries.length === 0) {
    blockers.push('No audit line items present.');
  }

  let unverifiedOcrCount = 0;
  let unreasonedApprovalCount = 0;

  for (const e of entries) {
    if (e.ocrUncertain && !e.manuallyConfirmed) {
      unverifiedOcrCount += 1;
    }
    const cls = resolveEntryClassification(e);
    if (
      (cls === 'MEDICINE' ||
        cls === 'VACCINE' ||
        cls === 'CONSUMABLE' ||
        cls === 'INCLUDED_IN_PACKAGE' ||
        cls === 'NON_ADMISSIBLE') &&
      !String(e.medicine_approval_remarks || '').trim()
    ) {
      unreasonedApprovalCount += 1;
    }
  }

  if (summary.pendingVerificationCount > 0 || summary.pendingVerificationAmount > 0) {
    blockers.push(
      `${summary.pendingVerificationCount} item(s) (₹${summary.pendingVerificationAmount.toFixed(2)}) pending manual verification.`
    );
  }
  if (unverifiedOcrCount > 0) {
    blockers.push(`${unverifiedOcrCount} OCR-uncertain row(s) require manual confirmation.`);
  }
  if (unreasonedApprovalCount > 0) {
    blockers.push(
      `${unreasonedApprovalCount} manually classified item(s) require a short scrutiny reason.`
    );
  }
  if ((options.pendingOtherChargesCount || 0) > 0) {
    blockers.push(
      `${options.pendingOtherChargesCount} separated charge(s) require Include/Exclude review.`
    );
  }
  if (Math.abs(summary.unreconciledDifference) > 0.001) {
    blockers.push(
      `Financial reconciliation variance of ₹${summary.unreconciledDifference.toFixed(2)} remains.`
    );
  }

  return {
    canExportFinalPdf: blockers.length === 0,
    blockers,
    pendingCount: summary.pendingVerificationCount,
    unverifiedOcrCount,
    unreasonedApprovalCount,
    unreconciledDifference: summary.unreconciledDifference,
  };
}

function buildSnapshotFromEntry(entry: AuditEntry): PreviousCghsMatchSnapshot {
  const existing = entry.previousCghsMatch ?? entry.previous_cghs_match;
  if (existing) return existing;

  const fallbackStatus: PreviousCghsMatchSnapshot['status'] =
    entry.status === 'Medicine Allowed' ||
    entry.status === 'Vaccine Allowed' ||
    entry.status === 'Consumable Allowed' ||
    entry.status === 'Included in Package' ||
    entry.status === 'Non-Admissible' ||
    entry.status === 'Bill Adjustment'
      ? entry.cghsCode && entry.cghsCode !== 'N/A'
        ? 'Matched'
        : 'Pending'
      : entry.status;

  return {
    cghsCode: entry.cghsCode === 'N/A' ? '' : String(entry.cghsCode || ''),
    cghsName:
      entry.cghsName === MEDICINE_CGHS_NAME ||
      entry.cghsName === VACCINE_CGHS_NAME ||
      entry.cghsName === CONSUMABLE_CGHS_NAME ||
      entry.cghsName === PACKAGE_CGHS_NAME ||
      entry.cghsName === NON_ADMISSIBLE_CGHS_NAME ||
      entry.cghsName === BILL_ADJUSTMENT_CGHS_NAME
        ? ''
        : String(entry.cghsName || ''),
    cghsRate: entry.cghsRate === 'N/A' ? null : entry.cghsRate ?? null,
    speciality: entry.speciality,
    confidence: String(entry.confidence || ''),
    status: fallbackStatus,
    remarks: String(entry.remarks || ''),
    classification:
      entry.classification === 'MEDICINE' ||
      entry.classification === 'VACCINE' ||
      entry.classification === 'CONSUMABLE' ||
      entry.classification === 'INCLUDED_IN_PACKAGE' ||
      entry.classification === 'NON_ADMISSIBLE' ||
      entry.classification === 'BILL_ADJUSTMENT'
        ? 'CGHS_PROCEDURE'
        : entry.classification || 'CGHS_PROCEDURE',
    reviewReason: entry.reviewReason,
  };
}

export function applyEntryClassification(
  entry: AuditEntry,
  targetClassification: AuditClassification,
  operatorUsername: string,
  reason?: string,
  extra?: { packageCoveredBy?: string }
): AuditEntry {
  const rawAmt = roundCurrencyExact(Number(entry.billedAmount) || 0);
  const cleanReason =
    reason !== undefined
      ? sanitizeMedicineRemarks(reason)
      : sanitizeMedicineRemarks(entry.medicine_approval_remarks || '');
  const nowIso = new Date().toISOString();
  const approvedBy =
    String(entry.medicine_approved_by || operatorUsername || 'Operator').trim() ||
    'Operator';
  const approvedAt = entry.medicine_approved_at || nowIso;

  if (targetClassification === 'CGHS_PROCEDURE' || targetClassification === 'MANUAL_VERIFICATION') {
    const snapshot = entry.previousCghsMatch ?? entry.previous_cghs_match;
    const restoredCode = snapshot?.cghsCode ?? (entry.cghsCode === 'N/A' ? '' : entry.cghsCode);
    const restoredName =
      snapshot?.cghsName ??
      ([
        MEDICINE_CGHS_NAME,
        VACCINE_CGHS_NAME,
        CONSUMABLE_CGHS_NAME,
        PACKAGE_CGHS_NAME,
        NON_ADMISSIBLE_CGHS_NAME,
        BILL_ADJUSTMENT_CGHS_NAME,
      ].includes(entry.cghsName)
        ? ''
        : entry.cghsName);
    const restoredRate =
      snapshot?.cghsRate ?? (entry.cghsRate === 'N/A' ? null : entry.cghsRate ?? null);
    const restoredStatus: AuditEntryStatus =
      targetClassification === 'MANUAL_VERIFICATION'
        ? 'Pending'
        : snapshot?.status &&
            !['Medicine Allowed', 'Vaccine Allowed', 'Consumable Allowed', 'Included in Package', 'Non-Admissible', 'Bill Adjustment'].includes(
              snapshot.status
            )
          ? snapshot.status
          : restoredCode
            ? 'Matched'
            : 'Not Found';

    return {
      ...entry,
      classification: targetClassification,
      cghsCode: restoredCode,
      cghsName: restoredName,
      cghsRate: restoredRate,
      speciality: snapshot?.speciality ?? entry.speciality,
      confidence: snapshot?.confidence ?? '',
      status: restoredStatus,
      reviewReason:
        targetClassification === 'MANUAL_VERIFICATION'
          ? cleanReason || snapshot?.reviewReason || 'Manual verification required'
          : snapshot?.reviewReason,
      remarks:
        snapshot?.remarks && !/^(?:Medicine|Vaccine|Consumable|Included|Non-Admissible)/i.test(snapshot.remarks)
          ? snapshot.remarks
          : restoredName
            ? `Matched: ${restoredName}`
            : 'CGHS CODE NOT FOUND - Manual verification required',
      packageCoveredBy: undefined,
      is_medicine_allowed: false,
      isMedicineAllowed: false,
      medicine_approved_amount: 0,
      medicine_approved_by: null,
      medicine_approved_at: null,
      medicine_approval_remarks: '',
      previous_cghs_match: null,
      previousCghsMatch: null,
    };
  }

  const snapshot = buildSnapshotFromEntry(entry);

  if (targetClassification === 'MEDICINE' || targetClassification === 'VACCINE') {
    const isVac = targetClassification === 'VACCINE';
    const labelName = isVac ? VACCINE_CGHS_NAME : MEDICINE_CGHS_NAME;
    const statusLabel: AuditEntryStatus = isVac ? 'Vaccine Allowed' : 'Medicine Allowed';
    const billedPos = Math.max(0, rawAmt);
    return {
      ...entry,
      classification: targetClassification,
      cghsName: labelName,
      cghsCode: 'N/A',
      cghsRate: 'N/A',
      status: statusLabel,
      confidence: isVac ? 'Manual Vaccine' : 'Manual Medicine',
      ocrUncertain: false,
      manuallyConfirmed: true,
      packageCoveredBy: undefined,
      is_medicine_allowed: true,
      isMedicineAllowed: true,
      medicine_approved_amount: billedPos,
      medicine_approved_by: approvedBy,
      medicine_approved_at: approvedAt,
      medicine_approval_remarks: cleanReason,
      previous_cghs_match: snapshot,
      previousCghsMatch: snapshot,
      remarks: cleanReason
        ? `${statusLabel} (${cleanReason})`
        : `${labelName} allowed at billed amount`,
    };
  }

  if (targetClassification === 'CONSUMABLE') {
    const billedPos = Math.max(0, rawAmt);
    return {
      ...entry,
      classification: 'CONSUMABLE',
      cghsName: CONSUMABLE_CGHS_NAME,
      cghsCode: 'N/A',
      cghsRate: 'N/A',
      status: 'Consumable Allowed',
      confidence: 'Manual Consumable',
      ocrUncertain: false,
      manuallyConfirmed: true,
      packageCoveredBy: undefined,
      is_medicine_allowed: false,
      isMedicineAllowed: false,
      medicine_approved_amount: billedPos,
      medicine_approved_by: approvedBy,
      medicine_approved_at: approvedAt,
      medicine_approval_remarks: cleanReason,
      previous_cghs_match: snapshot,
      previousCghsMatch: snapshot,
      remarks: cleanReason
        ? `Consumable Allowed (${cleanReason})`
        : 'Medical Consumable allowed at actual cost',
    };
  }

  if (targetClassification === 'INCLUDED_IN_PACKAGE') {
    const pkgRef = extra?.packageCoveredBy || entry.packageCoveredBy || 'CGHS Package';
    return {
      ...entry,
      classification: 'INCLUDED_IN_PACKAGE',
      cghsName: PACKAGE_CGHS_NAME,
      cghsCode: 'N/A',
      cghsRate: 0,
      status: 'Included in Package',
      confidence: 'Package Rule',
      ocrUncertain: false,
      manuallyConfirmed: true,
      packageCoveredBy: pkgRef,
      is_medicine_allowed: false,
      isMedicineAllowed: false,
      medicine_approved_amount: 0,
      medicine_approved_by: approvedBy,
      medicine_approved_at: approvedAt,
      medicine_approval_remarks: cleanReason || `Subsumed under ${pkgRef}`,
      previous_cghs_match: snapshot,
      previousCghsMatch: snapshot,
      remarks: cleanReason
        ? `Included in Package (${cleanReason})`
        : `Included in ${pkgRef}`,
    };
  }

  if (targetClassification === 'NON_ADMISSIBLE') {
    return {
      ...entry,
      classification: 'NON_ADMISSIBLE',
      cghsName: NON_ADMISSIBLE_CGHS_NAME,
      cghsCode: 'N/A',
      cghsRate: 0,
      status: 'Non-Admissible',
      confidence: 'Scrutiny Decision',
      ocrUncertain: false,
      manuallyConfirmed: true,
      packageCoveredBy: undefined,
      is_medicine_allowed: false,
      isMedicineAllowed: false,
      medicine_approved_amount: 0,
      medicine_approved_by: approvedBy,
      medicine_approved_at: approvedAt,
      medicine_approval_remarks: cleanReason || 'Non-admissible under CGHS rules',
      previous_cghs_match: snapshot,
      previousCghsMatch: snapshot,
      remarks: cleanReason ? `Non-Admissible (${cleanReason})` : 'Non-Admissible under CGHS',
    };
  }

  // BILL_ADJUSTMENT
  return {
    ...entry,
    classification: 'BILL_ADJUSTMENT',
    cghsName: BILL_ADJUSTMENT_CGHS_NAME,
    cghsCode: 'N/A',
    cghsRate: 'N/A',
    status: 'Bill Adjustment',
    confidence: 'Bill Adjustment',
    ocrUncertain: false,
    manuallyConfirmed: true,
    chargeNature: 'billing_adjustment',
    is_medicine_allowed: false,
    isMedicineAllowed: false,
    medicine_approved_amount: 0,
    medicine_approved_by: approvedBy,
    medicine_approved_at: approvedAt,
    medicine_approval_remarks: cleanReason || 'Hospital discount / billing adjustment',
    previous_cghs_match: snapshot,
    previousCghsMatch: snapshot,
    remarks: cleanReason || 'Hospital discount / billing adjustment',
  };
}

export function applyMedicineToggle(
  entry: AuditEntry,
  enable: boolean,
  operatorUsername: string,
  remark?: string
): AuditEntry {
  if (enable) {
    const assess = assessMedicineCandidate(entry);
    const targetCls: AuditClassification = assess.isSuggestedVaccine ? 'VACCINE' : 'MEDICINE';
    // Preserve exact legacy CGHS name label when toggled cleanly to MEDICINE unless explicitly vaccine
    const res = applyEntryClassification(entry, targetCls, operatorUsername, remark);
    if (targetCls === 'MEDICINE') {
      return {
        ...res,
        cghsName: MEDICINE_CGHS_NAME,
        status: MEDICINE_STATUS_LABEL,
      };
    }
    return res;
  }
  return applyEntryClassification(entry, 'CGHS_PROCEDURE', operatorUsername);
}

export function syncMedicineEntryAmounts(entry: AuditEntry): AuditEntry {
  const cls = resolveEntryClassification(entry);
  if (cls !== 'MEDICINE' && cls !== 'VACCINE' && cls !== 'CONSUMABLE') {
    return entry;
  }
  const billed = roundCurrencyExact(Math.max(0, Number(entry.billedAmount) || 0));
  const cleanRemark = sanitizeMedicineRemarks(entry.medicine_approval_remarks || '');
  const statusLabel: AuditEntryStatus =
    cls === 'VACCINE'
      ? 'Vaccine Allowed'
      : cls === 'CONSUMABLE'
        ? 'Consumable Allowed'
        : 'Medicine Allowed';
  const cghsNameLabel =
    cls === 'VACCINE'
      ? VACCINE_CGHS_NAME
      : cls === 'CONSUMABLE'
        ? CONSUMABLE_CGHS_NAME
        : MEDICINE_CGHS_NAME;

  return {
    ...entry,
    classification: cls,
    cghsName: cghsNameLabel,
    cghsCode: 'N/A',
    cghsRate: 'N/A',
    status: statusLabel,
    is_medicine_allowed: cls === 'MEDICINE' || cls === 'VACCINE',
    isMedicineAllowed: cls === 'MEDICINE' || cls === 'VACCINE',
    medicine_approved_amount: billed,
    medicine_approval_remarks: cleanRemark,
    remarks: cleanRemark
      ? `${statusLabel} (${cleanRemark})`
      : entry.remarks || `${cghsNameLabel} allowed at billed amount`,
  };
}

const CGHS_RATE_REVISION_DATES: Array<{ date: Date; label: string; om: string }> = [
  {
    date: new Date(2023, 3, 12), // 12-04-2023
    label: '12-04-2023',
    om: 'CGHS OM dated 12-04-2023 (Consultation / ICU / Room Rent revision)',
  },
];

function parseFlexibleDdMmYyyy(s?: string): Date | null {
  const cleaned = String(s || '').trim();
  if (!cleaned) return null;
  const dmy = cleaned.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (dmy) {
    const dd = Number(dmy[1]);
    const mm = Number(dmy[2]);
    let yyyy = Number(dmy[3]);
    if (dmy[3].length === 2) yyyy = yyyy <= 49 ? 2000 + yyyy : 1900 + yyyy;
    if (dd >= 1 && dd <= 31 && mm >= 1 && mm <= 12) {
      const d = new Date(yyyy, mm - 1, dd);
      return Number.isNaN(d.getTime()) ? null : d;
    }
  }
  const iso = cleaned.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (iso) {
    const d = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

export function formatDateToDdMmYyyy(d: Date): string {
  return `${String(d.getDate()).padStart(2, '0')}-${String(d.getMonth() + 1).padStart(
    2,
    '0'
  )}-${d.getFullYear()}`;
}

export function parseTreatmentPeriodRange(treatmentPeriod?: string): {
  from: string;
  to: string;
  fromDate: Date | null;
  toDate: Date | null;
} {
  const raw = String(treatmentPeriod || '').trim();
  if (!raw) return { from: '', to: '', fromDate: null, toDate: null };
  const tokens = raw.match(/\b(?:\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2})\b/g) || [];
  if (tokens.length === 0) return { from: '', to: '', fromDate: null, toDate: null };
  const d1 = parseFlexibleDdMmYyyy(tokens[0]);
  const d2 = tokens.length >= 2 ? parseFlexibleDdMmYyyy(tokens[tokens.length - 1]) : null;
  return {
    from: d1 ? formatDateToDdMmYyyy(d1) : '',
    to: d2 ? formatDateToDdMmYyyy(d2) : '',
    fromDate: d1,
    toDate: d2,
  };
}

export function formatTreatmentPeriodRange(from?: string, to?: string): string {
  const f = String(from || '').trim();
  const t = String(to || '').trim();
  if (f && t) return f === t ? f : `${f} to ${t}`;
  return f || t || '';
}

export interface TreatmentPeriodRateAnalysis {
  omReference: string;
  from: string;
  to: string;
  crossesRevision: boolean;
  invalidRange: boolean;
  warning: string | null;
}

export function analyzeTreatmentPeriodForCghsRates(
  treatmentPeriod?: string,
  hospitalBillDate?: string,
  legacyEntries?: Partial<AuditEntry>[]
): TreatmentPeriodRateAnalysis {
  const parsed = parseTreatmentPeriodRange(treatmentPeriod);
  const billDate = parseFlexibleDdMmYyyy(hospitalBillDate);

  let startDate = parsed.fromDate;
  let endDate = parsed.toDate || parsed.fromDate;

  if (!startDate && billDate) {
    startDate = billDate;
    endDate = billDate;
  }

  // Fallback for historical saved bills that had legacy item dates without claim-level Treatment Period
  if (!startDate && Array.isArray(legacyEntries) && legacyEntries.length > 0) {
    const legacyDates = legacyEntries
      .map((e) => parseFlexibleDdMmYyyy(e.date))
      .filter((d): d is Date => Boolean(d))
      .sort((a, b) => a.getTime() - b.getTime());
    if (legacyDates.length > 0) {
      startDate = legacyDates[0];
      endDate = legacyDates[legacyDates.length - 1];
    }
  }

  if (!startDate) {
    return {
      omReference: 'Not Verified (Enter Treatment Period)',
      from: parsed.from,
      to: parsed.to,
      crossesRevision: false,
      invalidRange: false,
      warning: null,
    };
  }

  if (parsed.fromDate && parsed.toDate && parsed.toDate.getTime() < parsed.fromDate.getTime()) {
    return {
      omReference: 'Check Treatment Period (To Date precedes From Date)',
      from: parsed.from,
      to: parsed.to,
      crossesRevision: false,
      invalidRange: true,
      warning: 'Treatment Period To Date cannot be earlier than From Date.',
    };
  }

  const effectiveEnd = endDate || startDate;
  const crossed = CGHS_RATE_REVISION_DATES.filter(
    (rev) => startDate!.getTime() < rev.date.getTime() && effectiveEnd.getTime() >= rev.date.getTime()
  );

  const startStr = formatDateToDdMmYyyy(startDate);
  const endStr = formatDateToDdMmYyyy(effectiveEnd);
  const periodLabel = startStr === endStr ? startStr : `${startStr} to ${endStr}`;

  if (crossed.length > 0) {
    const revNames = crossed.map((c) => c.om).join('; ');
    return {
      omReference: `RATE REVISION CHECK REQUIRED — Period ${periodLabel} crosses ${revNames}`,
      from: parsed.from || startStr,
      to: parsed.to || endStr,
      crossesRevision: true,
      invalidRange: false,
      warning: `Treatment Period (${periodLabel}) crosses CGHS rate revision date (${crossed
        .map((c) => c.label)
        .join(', ')}). Manually verify applicable pre/post-revision CGHS rates.`,
    };
  }

  const om2023 = CGHS_RATE_REVISION_DATES[0].date;
  if (startDate.getTime() >= om2023.getTime()) {
    return {
      omReference: `CGHS Rate List 2014 & OM dated 12-04-2023 / subsequent amendments (Treatment Period: ${periodLabel})`,
      from: parsed.from || startStr,
      to: parsed.to || endStr,
      crossesRevision: false,
      invalidRange: false,
      warning: null,
    };
  }

  return {
    omReference: `CGHS Rate List 2014 & applicable pre-12-04-2023 amendments (Treatment Period: ${periodLabel})`,
    from: parsed.from || startStr,
    to: parsed.to || endStr,
    crossesRevision: false,
    invalidRange: false,
    warning: null,
  };
}

export function resolveCghsOmReference(
  treatmentPeriodOrEntries?: string | Partial<AuditEntry>[],
  hospitalBillDate?: string,
  legacyEntries?: Partial<AuditEntry>[]
): string {
  if (Array.isArray(treatmentPeriodOrEntries)) {
    return analyzeTreatmentPeriodForCghsRates(undefined, hospitalBillDate, treatmentPeriodOrEntries)
      .omReference;
  }
  return analyzeTreatmentPeriodForCghsRates(
    treatmentPeriodOrEntries,
    hospitalBillDate,
    legacyEntries
  ).omReference;
}

export function formatRupeesInWords(amount: number): string {
  const paiseTotal = Math.max(0, toPaise(amount));
  const rupees = Math.floor(paiseTotal / 100);
  const paise = paiseTotal % 100;

  const ones = [
    '',
    'One',
    'Two',
    'Three',
    'Four',
    'Five',
    'Six',
    'Seven',
    'Eight',
    'Nine',
    'Ten',
    'Eleven',
    'Twelve',
    'Thirteen',
    'Fourteen',
    'Fifteen',
    'Sixteen',
    'Seventeen',
    'Eighteen',
    'Nineteen',
  ];
  const tens = [
    '',
    '',
    'Twenty',
    'Thirty',
    'Forty',
    'Fifty',
    'Sixty',
    'Seventy',
    'Eighty',
    'Ninety',
  ];

  const twoDigits = (n: number): string => {
    if (n === 0) return '';
    if (n < 20) return ones[n];
    return `${tens[Math.floor(n / 10)]}${n % 10 ? ` ${ones[n % 10]}` : ''}`.trim();
  };

  const integerToWords = (num: number): string => {
    if (num === 0) return 'Zero';
    const parts: string[] = [];
    const crore = Math.floor(num / 10000000);
    const lakh = Math.floor((num % 10000000) / 100000);
    const thousand = Math.floor((num % 100000) / 1000);
    const hundred = Math.floor((num % 1000) / 100);
    const rest = num % 100;

    if (crore > 0) parts.push(`${integerToWords(crore)} Crore`);
    if (lakh > 0) parts.push(`${twoDigits(lakh)} Lakh`);
    if (thousand > 0) parts.push(`${twoDigits(thousand)} Thousand`);
    if (hundred > 0) parts.push(`${ones[hundred]} Hundred`);
    if (rest > 0) parts.push(twoDigits(rest));
    return parts.join(' ').trim();
  };

  const rupeeText = `Rupees ${integerToWords(rupees)}`;
  if (paise > 0) {
    return `${rupeeText} and Paise ${twoDigits(paise)} Only`;
  }
  return `${rupeeText} Only`;
}

export interface ServerEntryValidationResult {
  ok: boolean;
  error?: string;
  entries: AuditEntry[];
  summary: AuditEntrySummary;
}

export function validateAndNormalizeBillEntriesServer(
  rawEntries: unknown[],
  operatorUsername: string,
  operatorRole: string,
  previousSavedEntries?: AuditEntry[]
): ServerEntryValidationResult {
  if (!Array.isArray(rawEntries)) {
    return {
      ok: false,
      error: 'Bill entries must be an array.',
      entries: [],
      summary: summarizeAuditEntries([]),
    };
  }

  const prevManualByIdx = new Set<number>();
  if (Array.isArray(previousSavedEntries)) {
    previousSavedEntries.forEach((pe, idx) => {
      if (isEntryManuallyAllowed(pe)) prevManualByIdx.add(idx);
    });
  }

  const normalizedEntries: AuditEntry[] = [];

  for (let i = 0; i < rawEntries.length; i++) {
    const raw = (rawEntries[i] || {}) as Record<string, unknown>;
    const rawBilled = roundCurrencyExact(Number(raw.billedAmount) || 0);
    const qty = Number(raw.qty) > 0 ? Number(raw.qty) : 1;
    const baseEntry: AuditEntry = {
      ...(raw as unknown as AuditEntry),
      srNo: i + 1,
      date: String(raw.date || '').trim(),
      treatment: String(raw.treatment || '').trim(),
      cghsName: String(raw.cghsName || '').trim(),
      qty,
      billedRate: Number(raw.billedRate) || (qty > 0 ? roundCurrencyExact(rawBilled / qty) : rawBilled),
      billedAmount: rawBilled,
      discount: Number(raw.discount) || 0,
      cghsCode: String(raw.cghsCode ?? '').trim(),
      cghsRate:
        raw.cghsRate === undefined || raw.cghsRate === ''
          ? null
          : (raw.cghsRate as number | string | null),
      confidence: String(raw.confidence || ''),
      status: String(raw.status || 'Pending') as AuditEntryStatus,
      remarks: String(raw.remarks || ''),
    };

    const cls = resolveEntryClassification(baseEntry);

    if (cls === 'MEDICINE' || cls === 'VACCINE' || cls === 'CONSUMABLE') {
      if (!canUserApproveMedicine(operatorRole) && !prevManualByIdx.has(i)) {
        return {
          ok: false,
          error:
            'Only authorized claim-processing operators can approve Medicine, Vaccine, or Consumable items.',
          entries: [],
          summary: summarizeAuditEntries([]),
        };
      }
      const assessment = assessMedicineCandidate(baseEntry);
      if (assessment.isNonAdmissible) {
        return {
          ok: false,
          error: `Row ${i + 1} ("${baseEntry.treatment || 'Item'}"): ${
            assessment.nonAdmissibleReason ||
            'Non-admissible administrative/service charges cannot be approved as Medicine or Consumable.'
          }`,
          entries: [],
          summary: summarizeAuditEntries([]),
        };
      }

      const normalizedManual = applyEntryClassification(
        baseEntry,
        cls,
        operatorUsername,
        raw.medicine_approval_remarks !== undefined
          ? String(raw.medicine_approval_remarks || '')
          : undefined
      );
      if (cls === 'MEDICINE' && baseEntry.cghsName !== VACCINE_CGHS_NAME) {
        normalizedManual.cghsName = MEDICINE_CGHS_NAME;
        normalizedManual.status = MEDICINE_STATUS_LABEL;
      }
      normalizedEntries.push(normalizedManual);
    } else if (
      cls === 'INCLUDED_IN_PACKAGE' ||
      cls === 'NON_ADMISSIBLE' ||
      cls === 'BILL_ADJUSTMENT'
    ) {
      normalizedEntries.push(
        applyEntryClassification(
          baseEntry,
          cls,
          operatorUsername,
          raw.medicine_approval_remarks !== undefined
            ? String(raw.medicine_approval_remarks || '')
            : undefined,
          { packageCoveredBy: baseEntry.packageCoveredBy }
        )
      );
    } else {
      normalizedEntries.push({
        ...baseEntry,
        classification: cls,
        is_medicine_allowed: false,
        isMedicineAllowed: false,
        medicine_approved_amount: 0,
        medicine_approved_by: null,
        medicine_approved_at: null,
        medicine_approval_remarks: '',
      });
    }
  }

  return {
    ok: true,
    entries: normalizedEntries,
    summary: summarizeAuditEntries(normalizedEntries),
  };
}
