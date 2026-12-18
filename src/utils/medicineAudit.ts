import type { AuditEntry, PreviousCghsMatchSnapshot } from '../types/cghs';
import {
  addRupeesExact,
  paiseToRupees,
  roundCurrencyExact,
  toPaise,
} from './currency.ts';

export const MEDICINE_CGHS_NAME = 'Medicine / Drug / Vaccine';
export const MEDICINE_STATUS_LABEL = 'Medicine Allowed' as const;
export const MEDICINE_TOOLTIP_TEXT =
  'Allow admissible medicine, drug or vaccine not separately listed in the CGHS Rate List.';

const MEDICINE_KEYWORD_RE =
  /\b(medicines?|drugs?|tablets?|tab\.?|capsules?|cap\.?|syrups?|suspensions?|injections?|inj\.?|vaccines?|vaccination|immuni[sz]ation|oral\s+polio(?:\s+virus)?(?:\s+vaccine)?|opv|bcg(?:\s+vaccine)?|dpt|dtap|mmr|tetanus|toxoid|pharmaceuticals?|pharma|pharmacy|eye\s*drops?|ear\s*drops?|nasal\s*drops?|drops|ointments?|creams?|gels?|lotions?|inhalers?|rotacaps?|respules?|nebules?|insulin|iv\s*fluids?|normal\s*saline|dextrose|ringer\s*lactate|antibiotics?|paracetamol|amoxicillin|pantoprazole|omeprazole|azithromycin|ceftriaxone|metronidazole|ampoules?|vials?|sachets?|suppositor(?:y|ies)|lozenges?|infusions?)\b/i;

const NON_ADMISSIBLE_CHARGE_RE =
  /\b(service\s*charges?|registration\s*(?:charges?|fee)|admission\s*(?:charges?|fee)|administrative\s*(?:charges?|fee)|admin\s*(?:charges?|fee)|mrd\s*(?:charges?|fee)|medical\s*record(?:s)?\s*(?:charges?|fee)|documentation\s*(?:charges?|fee)|file\s*(?:charges?|fee)|duplicate\s*bill|folder\s*(?:charges?|fee)|stationery|smart\s*card|id\s*card|reimbursement\s*certific(?:ate)?|medical\s*certific(?:ate)?|certificate\s*fee|biomedical\s*waste|gst|cgst|sgst|igst|utgst|vat\b|service\s*tax|tax(?:es)?\b|round(?:ing)?\s*off|rupee\s*adjustment|bill\s*adjustment|discount|concession|rebate|waiver|attendant\s*(?:food|meal|charges?)|diet(?:ary)?\s*(?:charges?|extra)|guest\s*meal|cafeteria|canteen|mineral\s*water|cosmetic|toiletry|toiletries|sanitary\s*kit|parking|laundry)\b/i;

const CONSUMABLE_ITEM_RE =
  /\b(consumables?|disposables?|gloves?|syringes?|needles?|cotton|gauze|bandages?|micropore|plaster|cannula|catheter|iv\s*set|drip\s*set|scalpel|blade|mask|apron|gown|kit\b|drape|thermometer|ecg\s*(?:lead|electrodes?)|ryles?\s*tube|foley|urobag|urine\s*bag|diaper|underpad|sanitary\s*pad|wipes|swab|dressing\s*pack)\b/i;

const CGHS_PACKAGE_RE =
  /\b(package|surgery|surgical|operation|caesarean|cesarean|c-section|delivery|cholecystectomy|hernia|appendicectomy|appendectomy|angioplasty|cataract|arthroplasty|replacement|laparoscopic|hysterectomy|thyroidectomy|mastectomy|craniotomy|bypass|cabg|stenting|procedure\s*package|ipd\s*package)\b/i;

export interface MedicineAdmissibilityAssessment {
  isSuggestedMedicine: boolean;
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
  billed: number;
  ceiling: number;
  cghsMatchedAmount: number;
  medicineAllowedAmount: number;
  totalAdmissibleAmount: number;
  deduction: number;
  payable: number;
  medicineAllowedCount: number;
}

export function isEntryMedicineAllowed(entry: Partial<AuditEntry> | null | undefined): boolean {
  if (!entry) return false;
  return Boolean(entry.is_medicine_allowed ?? entry.isMedicineAllowed);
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
  if (isEntryMedicineAllowed(entry)) return false;
  if (entry.status !== 'Matched') return false;
  const text = `${entry.treatment || ''} ${entry.cghsName || ''}`.trim();
  if (!text) return false;
  const rateNum = Number(entry.cghsRate);
  if (CGHS_PACKAGE_RE.test(text)) {
    return !Number.isFinite(rateNum) || rateNum >= 1000;
  }
  return false;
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
  const isNonAdmissible = nonAdminCharge || matchesNonAdmissibleRe;

  let nonAdmissibleReason: string | null = null;
  if (isNonAdmissible) {
    nonAdmissibleReason =
      entry.chargeNature === 'billing_adjustment' || /\b(gst|tax|discount|round|adjust)\b/i.test(treatmentText)
        ? 'Taxes, discounts, and billing adjustments cannot be marked as Medicine Allowed.'
        : 'Administrative, registration, service, or non-medical charges cannot be approved as Medicine.';
  }

  const matchedKeywords: string[] = [];
  const keywordMatch = treatmentText.match(MEDICINE_KEYWORD_RE);
  if (keywordMatch) {
    matchedKeywords.push(keywordMatch[0]);
  }
  const isSuggestedMedicine = !isNonAdmissible && Boolean(keywordMatch);

  const isConsumableOrAmbiguous =
    !isNonAdmissible &&
    (CONSUMABLE_ITEM_RE.test(combined) ||
      (!isSuggestedMedicine && /\b(misc|other|general|item|material)\b/i.test(treatmentText)));

  const consumableWarning = isConsumableOrAmbiguous
    ? 'Consumable / disposable or ambiguous item detected — verify separate admissibility under CGHS guidelines before allowing.'
    : null;

  const hasPackageOnBill = allEntries.some(
    (other, i) => i !== currentIndex && isRowCghsPackage(other)
  );
  const hasPackageDuplicateWarning = !isNonAdmissible && hasPackageOnBill;
  const packageWarning = hasPackageDuplicateWarning
    ? 'This bill includes an approved CGHS package — ensure medicines/vaccines are not already covered inside the package.'
    : null;

  return {
    isSuggestedMedicine,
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
  if (isEntryMedicineAllowed(entry)) {
    return roundCurrencyExact(Number(entry.billedAmount) || 0);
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
  if (isEntryMedicineAllowed(entry)) {
    return roundCurrencyExact(Number(entry.billedAmount) || 0);
  }
  if (ceiling === null) return null;
  const billed = roundCurrencyExact(Number(entry.billedAmount) || 0);
  return Math.min(billed, ceiling);
}

export function computeEntryDeduction(
  entry: Partial<AuditEntry>,
  ceiling: number | null
): number {
  if (isEntryMedicineAllowed(entry)) {
    return 0;
  }
  if (ceiling === null) return 0;
  const billedPaise = toPaise(Number(entry.billedAmount) || 0);
  const ceilingPaise = toPaise(ceiling);
  const diff = billedPaise - ceilingPaise;
  return diff > 0 ? paiseToRupees(diff) : 0;
}

export function summarizeAuditEntries(entries: Partial<AuditEntry>[]): AuditEntrySummary {
  let billedPaise = 0;
  let ceilingPaise = 0;
  let cghsMatchedPaise = 0;
  let medicineAllowedPaise = 0;
  let deductionPaise = 0;
  let payablePaise = 0;
  let medicineAllowedCount = 0;

  for (const e of entries) {
    const lineBilled = roundCurrencyExact(Number(e.billedAmount) || 0);
    billedPaise += toPaise(lineBilled);

    const c = computeEntryCeiling(e);
    const p = computeEntryPayable(e, c);
    const d = computeEntryDeduction(e, c);

    if (c !== null) ceilingPaise += toPaise(c);
    deductionPaise += toPaise(d);

    if (isEntryMedicineAllowed(e)) {
      const medPay = p !== null ? p : lineBilled;
      medicineAllowedPaise += toPaise(medPay);
      payablePaise += toPaise(medPay);
      medicineAllowedCount += 1;
    } else if (p !== null) {
      cghsMatchedPaise += toPaise(p);
      payablePaise += toPaise(p);
    }
  }

  const cghsMatchedAmount = paiseToRupees(cghsMatchedPaise);
  const medicineAllowedAmount = paiseToRupees(medicineAllowedPaise);
  const totalAdmissibleAmount = addRupeesExact(cghsMatchedAmount, medicineAllowedAmount);

  return {
    billed: paiseToRupees(billedPaise),
    ceiling: paiseToRupees(ceilingPaise),
    cghsMatchedAmount,
    medicineAllowedAmount,
    totalAdmissibleAmount,
    deduction: paiseToRupees(deductionPaise),
    payable: paiseToRupees(payablePaise),
    medicineAllowedCount,
  };
}

function buildSnapshotFromEntry(entry: AuditEntry): PreviousCghsMatchSnapshot {
  const existing = entry.previousCghsMatch ?? entry.previous_cghs_match;
  if (existing) return existing;

  const fallbackStatus: PreviousCghsMatchSnapshot['status'] =
    entry.status === 'Medicine Allowed'
      ? entry.cghsCode && entry.cghsCode !== 'N/A'
        ? 'Matched'
        : 'Pending'
      : entry.status;

  return {
    cghsCode: entry.cghsCode === 'N/A' ? '' : String(entry.cghsCode || ''),
    cghsName:
      entry.cghsName === MEDICINE_CGHS_NAME ? '' : String(entry.cghsName || ''),
    cghsRate: entry.cghsRate === 'N/A' ? null : entry.cghsRate ?? null,
    speciality: entry.speciality,
    confidence: String(entry.confidence || ''),
    status: fallbackStatus,
    remarks: String(entry.remarks || ''),
    classification: entry.classification === 'MEDICINE' ? 'CGHS' : entry.classification || 'CGHS',
    reviewReason: entry.reviewReason,
  };
}

export function applyMedicineToggle(
  entry: AuditEntry,
  enable: boolean,
  operatorUsername: string,
  remark?: string
): AuditEntry {
  const billed = roundCurrencyExact(Number(entry.billedAmount) || 0);
  const cleanRemark =
    remark !== undefined
      ? sanitizeMedicineRemarks(remark)
      : sanitizeMedicineRemarks(entry.medicine_approval_remarks || '');

  if (enable) {
    const snapshot = buildSnapshotFromEntry(entry);
    const nowIso = new Date().toISOString();
    const approvedBy =
      String(entry.medicine_approved_by || operatorUsername || 'Operator').trim() ||
      'Operator';
    const approvedAt = entry.medicine_approved_at || nowIso;

    return {
      ...entry,
      classification: 'MEDICINE',
      cghsName: MEDICINE_CGHS_NAME,
      cghsCode: 'N/A',
      cghsRate: 'N/A',
      status: MEDICINE_STATUS_LABEL,
      confidence: 'Manual Medicine',
      ocrUncertain: false,
      manuallyConfirmed: true,
      is_medicine_allowed: true,
      isMedicineAllowed: true,
      medicine_approved_amount: billed,
      medicine_approved_by: approvedBy,
      medicine_approved_at: approvedAt,
      medicine_approval_remarks: cleanRemark,
      previous_cghs_match: snapshot,
      previousCghsMatch: snapshot,
      remarks: cleanRemark
        ? `Medicine Allowed (${cleanRemark})`
        : 'Medicine / Drug / Vaccine allowed at billed amount',
    };
  }

  const snapshot = entry.previousCghsMatch ?? entry.previous_cghs_match;
  const restoredCode = snapshot?.cghsCode ?? '';
  const restoredName = snapshot?.cghsName ?? '';
  const restoredRate = snapshot?.cghsRate ?? null;
  const restoredStatus =
    snapshot?.status && (snapshot.status as string) !== MEDICINE_STATUS_LABEL
      ? snapshot.status
      : restoredCode
        ? 'Matched'
        : 'Not Found';

  return {
    ...entry,
    classification: 'CGHS',
    cghsCode: restoredCode,
    cghsName: restoredName,
    cghsRate: restoredRate,
    speciality: snapshot?.speciality ?? entry.speciality,
    confidence: snapshot?.confidence ?? '',
    status: restoredStatus,
    reviewReason: snapshot?.reviewReason,
    remarks:
      snapshot?.remarks && !snapshot.remarks.startsWith('Medicine')
        ? snapshot.remarks
        : restoredName
          ? `Matched: ${restoredName}`
          : 'CGHS CODE NOT FOUND - Manual verification required',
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

export function syncMedicineEntryAmounts(entry: AuditEntry): AuditEntry {
  if (!isEntryMedicineAllowed(entry)) {
    return entry;
  }
  const billed = roundCurrencyExact(Number(entry.billedAmount) || 0);
  const cleanRemark = sanitizeMedicineRemarks(entry.medicine_approval_remarks || '');
  return {
    ...entry,
    classification: 'MEDICINE',
    cghsName: MEDICINE_CGHS_NAME,
    cghsCode: 'N/A',
    cghsRate: 'N/A',
    status: MEDICINE_STATUS_LABEL,
    is_medicine_allowed: true,
    isMedicineAllowed: true,
    medicine_approved_amount: billed,
    medicine_approval_remarks: cleanRemark,
    remarks: cleanRemark
      ? `Medicine Allowed (${cleanRemark})`
      : entry.remarks || 'Medicine / Drug / Vaccine allowed at billed amount',
  };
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

  const prevAllowedByIdx = new Set<number>();
  if (Array.isArray(previousSavedEntries)) {
    previousSavedEntries.forEach((pe, idx) => {
      if (isEntryMedicineAllowed(pe)) prevAllowedByIdx.add(idx);
    });
  }

  const normalizedEntries: AuditEntry[] = [];

  for (let i = 0; i < rawEntries.length; i++) {
    const raw = (rawEntries[i] || {}) as Record<string, unknown>;
    const billedAmount = roundCurrencyExact(
      Math.max(0, Number(raw.billedAmount) || 0)
    );
    const qty = Number(raw.qty) > 0 ? Number(raw.qty) : 1;
    const baseEntry: AuditEntry = {
      ...(raw as unknown as AuditEntry),
      srNo: i + 1,
      date: String(raw.date || '').trim(),
      treatment: String(raw.treatment || '').trim(),
      cghsName: String(raw.cghsName || '').trim(),
      qty,
      billedRate: Number(raw.billedRate) || billedAmount / qty,
      billedAmount,
      discount: Number(raw.discount) || 0,
      cghsCode: String(raw.cghsCode ?? '').trim(),
      cghsRate:
        raw.cghsRate === undefined || raw.cghsRate === '' ? null : (raw.cghsRate as number | string | null),
      confidence: String(raw.confidence || ''),
      status: (String(raw.status || 'Pending') as AuditEntry['status']),
      remarks: String(raw.remarks || ''),
    };

    const wantsMedicine =
      Boolean(raw.is_medicine_allowed ?? raw.isMedicineAllowed) ||
      baseEntry.status === MEDICINE_STATUS_LABEL;

    if (wantsMedicine) {
      if (!canUserApproveMedicine(operatorRole) && !prevAllowedByIdx.has(i)) {
        return {
          ok: false,
          error: 'Only authorized claim-processing operators can approve Medicine / Drug items.',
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
            'Non-admissible administrative/service charges cannot be approved as Medicine.'
          }`,
          entries: [],
          summary: summarizeAuditEntries([]),
        };
      }

      const normalizedMed = applyMedicineToggle(
        baseEntry,
        true,
        operatorUsername,
        raw.medicine_approval_remarks !== undefined
          ? String(raw.medicine_approval_remarks || '')
          : undefined
      );
      normalizedEntries.push(normalizedMed);
    } else {
      normalizedEntries.push({
        ...baseEntry,
        classification: 'CGHS',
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
