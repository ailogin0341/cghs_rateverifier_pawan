import type {
  AuditEntry,
  BillDocumentType,
  ChargeNature,
  ExcludedMetadataItem,
  OtherChargeItem,
  QtySource,
  SectionReconciliation,
  SourceBBox,
} from '../types/cghs';

export interface CandidateExtractedRow {
  billPage?: number;
  date?: string;
  treatment: string;
  rawText?: string;
  explicitQty?: number | string | null;
  qtyUnit?: string;
  unitRate?: number;
  tariffAmount?: number;
  discount?: number;
  billedAmount: number;
  hasExplicitQtyColumn?: boolean;
  hasUnitRateColumn?: boolean;
  sectionName?: string;
  chargeNatureHint?: ChargeNature;
  ocrConfidence?: number;
  ocrUncertain?: boolean;
  sourceCoords?: SourceBBox;
}

export interface PrintedSectionTotal {
  billPage?: number;
  sectionName: string;
  printedTotal: number;
  tariffTotal?: number;
  concessionTotal?: number;
}

export interface StructuredExtractionOutput {
  documentType: BillDocumentType;
  hasContinuation: boolean;
  printedGrandTotal: number | null;
  medicalEntries: AuditEntry[];
  otherCharges: OtherChargeItem[];
  excludedItems: ExcludedMetadataItem[];
  sectionReconciliations: SectionReconciliation[];
}

export const DATE_TOKEN_RE =
  /\b(\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[\s-](?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*[\s-,]+\d{2,4})\b/i;

const MONTH_MAP: Record<string, string> = {
  jan: '01',
  feb: '02',
  mar: '03',
  apr: '04',
  may: '05',
  jun: '06',
  jul: '07',
  aug: '08',
  sep: '09',
  sept: '09',
  oct: '10',
  nov: '11',
  dec: '12',
};

const BILLING_ADJUSTMENT_RE =
  /\b(rupee\s+adjustment|dis\.?\s*bi\b|round(?:ing)?\s*off|bill\s+adjustment|discount\s+adjustment|credit\s+adjustment|debit\s+adjustment|rebate|waiver|concession\s+adj|hospital\s+discount|overall\s+discount|less\s*discount)\b/i;

const ADMIN_CHARGE_RE =
  /\b(registration\s*(?:charges?|fee)|admission\s*(?:charges?|fee)|administrative\s*(?:charges?|fee)|admin\s*(?:charges?|fee)|mrd\s*(?:charges?|fee)|medical\s*record(?:s)?\s*(?:charges?|fee)|documentation\s*(?:charges?|fee)|file\s*(?:charges?|fee)|duplicate\s*bill|folder\s*(?:charges?|fee)|stationery|smart\s*card|id\s*card|reimbursement\s*certific(?:ate)?|medical\s*certific(?:ate)?|certificate\s*fee|service\s*charges?|biomedical\s*waste)\b/i;

const MEDICAL_ITEM_POSITIVE_RE =
  /\b(bed|room|ward|icu|nicu|picu|ccu|consultation|visit|doctor|surgeon|anaesthes|anesthes|pathology|radiology|lab|test|blood|cbc|grbs|rbs|hba1c|tsh|x[\s-]?ray|ultrasound|usg|ct\s*scan|mri|ecg|echo|eeg|emg|endoscopy|biopsy|surgery|operation|procedure|ot\s*charges?|dialysis|physiotherapy|pharmacy|medicine|drug|injection|tablet|capsule|syrup|infusion|iv\s*fluid|vaccine|bandage|dressing|suture|implant|stent|catheter|oxygen|ventilator|nebuli[sz]ation)\b/i;

const TABLE_HEADER_RE =
  /^(?:s\.?\s*no\.?|sr\.?\s*(?:no\.?|#)|sl\.?\s*no\.?|date|particulars|description|service\s*(?:name|desc)|item\s*(?:name|description)|treatment)\b.*\b(?:amount|net\s*amt|tariff|concession|rate|qty|qnty|quantity|total|price)\b/i;

const TOTAL_LINE_RE =
  /^(?:sub[\s-]*total|section[\s-]*total|grand[\s-]*total|bill[\s-]*total|net[\s-]*(?:total|payable|amount)|total[\s-]*(?:amount|payable|charges?|bill)|amount[\s-]*payable|balance[\s-]*due|advance[\s-]*(?:paid|received)|paid[\s-]*amount|discount[\s-]*total|concession[\s-]*total|total)\b/i;

const SECTION_HEADING_TOKENS = new Set([
  'room rent',
  'room charges',
  'bed charges',
  'ward charges',
  'icu charges',
  'consultation',
  'consultation charges',
  'doctor visit',
  'professional charges',
  'surgeon charges',
  'investigations',
  'pathology',
  'laboratory',
  'lab charges',
  'radiology',
  'imaging',
  'diagnostics',
  'pharmacy',
  'medicines',
  'medicines and consumables',
  'consumables',
  'disposables',
  'procedures',
  'surgical procedures',
  'operation theatre',
  'ot charges',
  'ot consumables',
  'implant charges',
  'nursing charges',
  'physiotherapy',
  'other charges',
  'miscellaneous',
  'medical records',
  'billing adjustments',
]);

function expandTwoDigitYear(y: string): string {
  if (y.length === 4) return y;
  if (y.length === 2) {
    const n = parseInt(y, 10);
    return n <= 49 ? `20${y}` : `19${y}`;
  }
  return y;
}

function isValidDayMonth(dStr: string, mStr: string): boolean {
  const d = parseInt(dStr, 10);
  const m = parseInt(mStr, 10);
  return d >= 1 && d <= 31 && m >= 1 && m <= 12;
}

export function normalizeBillDate(raw: string | undefined, fallbackDate = ''): string {
  const s = String(raw || '').trim();
  if (!s || /^not\s*verified$/i.test(s)) return fallbackDate;

  // 1. YYYY-MM-DD or YYYY/MM/DD or YYYY.MM.DD -> DD-MM-YYYY
  const iso = s.match(/^(\d{4})([-/.\s])(\d{1,2})\2(\d{1,2})$/);
  if (iso) {
    const yyyy = iso[1];
    const mm = iso[3].padStart(2, '0');
    const dd = iso[4].padStart(2, '0');
    if (isValidDayMonth(dd, mm)) {
      return `${dd}-${mm}-${yyyy}`;
    }
    return fallbackDate;
  }

  // 2. DD/MM/YYYY or DD-MM-YYYY or DD.MM.YYYY or DD-MM-YY -> DD-MM-YYYY
  const dmy = s.match(/^(\d{1,2})([-/.])(\d{1,2})\2(\d{2,4})$/);
  if (dmy) {
    const first = parseInt(dmy[1], 10);
    const second = parseInt(dmy[3], 10);
    const yyyy = expandTwoDigitYear(dmy[4]);
    // Swap if clearly MM-DD-YYYY (first <= 12 and second > 12)
    let dd = dmy[1].padStart(2, '0');
    let mm = dmy[3].padStart(2, '0');
    if (first <= 12 && second > 12) {
      mm = dmy[1].padStart(2, '0');
      dd = dmy[3].padStart(2, '0');
    }
    if (isValidDayMonth(dd, mm)) {
      return `${dd}-${mm}-${yyyy}`;
    }
    return fallbackDate;
  }

  // 3. DD MMM YYYY or DD-MMM-YYYY -> DD-MM-YYYY
  const named = s.match(
    /^(\d{1,2})[\s-/]+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*[\s,-/]+(\d{2,4})$/i
  );
  if (named) {
    const dd = named[1].padStart(2, '0');
    const mm = MONTH_MAP[named[2].toLowerCase()] || '';
    const yyyy = expandTwoDigitYear(named[3]);
    if (mm && isValidDayMonth(dd, mm)) {
      return `${dd}-${mm}-${yyyy}`;
    }
    return fallbackDate;
  }

  return fallbackDate;
}

export function formatIsoToDdMmYyyy(isoOrDate: string | undefined): string {
  return normalizeBillDate(isoOrDate, '');
}

export function detectContinuation(rawText: string): boolean {
  if (!rawText) return false;
  if (/\b(continues\.{0,3}|continued\s+(?:on\s+)?next\s+page|to\s+be\s+continued|contd\.?)\b/i.test(rawText)) {
    return true;
  }
  const pageOfMatch = rawText.match(/\bpage\s*(?:no\.?\s*[:\-]?\s*)?(\d+)\s*(?:of|\/)\s*(\d+)\b/i);
  if (pageOfMatch) {
    const cur = parseInt(pageOfMatch[1], 10);
    const tot = parseInt(pageOfMatch[2], 10);
    if (cur > 0 && tot > cur) return true;
  }
  return false;
}

export function detectDocumentType(rawText: string, pageCount = 1): BillDocumentType {
  const t = String(rawText || '');
  if (!t.trim()) return pageCount > 1 ? 'multi_page_bill' : 'unknown';

  const hasMonetaryColumns =
    /\b(tariff\s*amount|unit\s*rate|net\s*amount|billed\s*amount|concession|total\s+amount|grand\s+total|rs\.?|₹)\b/i.test(
      t
    ) || /\b\d+(?:\.\d{2})\b/.test(t);

  if (/\bservices\s+split\s*up\b/i.test(t)) return 'hospital_services_splitup';
  if (/\bdischarge\s+summary\b/i.test(t) && !hasMonetaryColumns) return 'discharge_summary';
  if (/\b(prescription|rx\b|advise[d]?\s+medications?|chief\s+complaints?)\b/i.test(t) && !hasMonetaryColumns) {
    return 'prescription';
  }
  if (
    /\b(reference\s+range|biological\s+ref|specimen|sample\s+collected|observed\s+value|impression\s*:)\b/i.test(
      t
    ) &&
    !hasMonetaryColumns
  ) {
    return 'diagnostic_report';
  }
  if (/\b(payment\s+receipt|advance\s+receipt|cash\s+receipt|receipt\s+voucher)\b/i.test(t) && !/\bparticulars\b/i.test(t)) {
    return 'payment_receipt';
  }
  if (/\b(pharmacy|chemist|medical\s+store|drug\s+bill|batch\s*no|exp\s*date)\b/i.test(t)) {
    return /\bmedicine/i.test(t) ? 'medicine_bill' : 'pharmacy_bill';
  }
  if (/\b(radiology|imaging|mri\s+centre|ct\s+scan\s+centre|ultrasound|x[-\s]?ray)\b/i.test(t) && !/\bipd\b/i.test(t)) {
    return 'radiology_bill';
  }
  if (/\b(pathology|haematology|hematology|histopathology)\b/i.test(t) && !/\bipd\b|\badmission\b/i.test(t)) {
    return 'pathology_bill';
  }
  if (/\b(laboratory|lab\s+bill|diagnostic\s+bill|diagnostics)\b/i.test(t) && !/\bipd\b/i.test(t)) {
    return /\bdiagnostic/i.test(t) ? 'diagnostic_bill' : 'lab_bill';
  }
  if (/\b(physiotherapy|rehabilitation)\b/i.test(t) && !/\bipd\b/i.test(t)) {
    return 'physiotherapy_bill';
  }
  if (/\b(dental|orthodontic|endodontic)\b/i.test(t) && !/\bipd\b/i.test(t)) {
    return 'dental_bill';
  }
  if (/\b(inpatient|ipd|room\s*rent|ward\s*charges|admission\s*date|date\s+of\s+discharge)\b/i.test(t)) {
    return pageCount > 1 ? 'multi_page_bill' : 'ipd_bill';
  }
  if (/\b(outpatient|opd\b|op\s+bill)\b/i.test(t)) return 'opd_bill';
  if (/\b(surgery|surgical|operation\s+bill|ot\s+bill)\b/i.test(t)) return 'surgical_bill';
  if (/\bconsultation\b/i.test(t)) return 'consultation_bill';
  if (/\bconsumable\b/i.test(t)) return 'consumable_bill';
  if (pageCount > 1) return 'multi_page_bill';
  if (hasMonetaryColumns) return 'treatment_bill';
  return 'unknown';
}

export function classifyChargeNature(treatment: string, sectionName = ''): ChargeNature {
  const s = `${treatment} ${sectionName}`.trim();
  if (BILLING_ADJUSTMENT_RE.test(treatment)) {
    return 'billing_adjustment';
  }
  if (ADMIN_CHARGE_RE.test(treatment)) {
    return 'administrative';
  }
  if (MEDICAL_ITEM_POSITIVE_RE.test(treatment)) {
    return 'medical';
  }
  if (/\b(?:care\s+section|billing)\b/i.test(sectionName) && /\b(?:certific|adjust|fee|admin)\b/i.test(s)) {
    return /\badjust/i.test(treatment) ? 'billing_adjustment' : 'administrative';
  }
  if (/\bmedical\s+records\b/i.test(sectionName) && /\bregistration\b/i.test(treatment)) {
    return 'administrative';
  }
  return 'medical';
}

export interface IrrelevantLineResult {
  irrelevant: boolean;
  category?: ExcludedMetadataItem['category'];
  reason?: string;
  sectionHeading?: string;
  isSectionTotal?: boolean;
}

/**
 * Context-aware filter for PIN codes, phone numbers, Hospital/Bill/Firm IDs,
 * headers, standalone section titles, QR/footer noise, and total/subtotal rows.
 * Never rejects a genuine multi-digit medical charge.
 */
export function evaluateLineRelevance(rawLine: string): IrrelevantLineResult {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.length < 2) {
    return { irrelevant: true, category: 'footer_noise', reason: 'Empty or noise token' };
  }

  // Strip leading OCR border/stamp/quote punctuation when matching headings or totals
  const deQuoted = trimmed.replace(/^[\s"'`“”‘’¢©£§°.,:;•*~_\-|»>+]+/, '').trim();
  const hasAlphabetic = /[a-zA-Z]{2,}/.test(deQuoted);

  // Reject OCR-misread dashed horizontal rules like "eee eee eee EEE", "TTT TTT +", "mm mm er rr"
  const ruleTokens = deQuoted.split(/\s+/).filter(Boolean);
  const looksLikeRuleArtifact =
    ruleTokens.length >= 2 &&
    ruleTokens.every(
      (tok) =>
        /^[|_~=*•·\-+.,:;'"]{1,5}$/.test(tok) ||
        /^(.)\1{1,}$/.test(tok) ||
        (/^[eEtTlLiIrmnfoc]{1,3}$/.test(tok) && ruleTokens.length >= 4)
    );
  if (looksLikeRuleArtifact || !hasAlphabetic) {
    return { irrelevant: true, category: 'footer_noise', reason: 'Horizontal rule or non-text noise' };
  }

  // Table header lines (must check before anything else)
  if (
    TABLE_HEADER_RE.test(deQuoted) ||
    /^(?:s\.?\s*no\.?|sr\.?\s*#|sr\.?\s*no\.?|date)\s+(?:particulars|description|treatment|service|item)/i.test(
      deQuoted
    )
  ) {
    return { irrelevant: true, category: 'table_header', reason: 'Repeated table column header row' };
  }

  // Preserve genuine medical tests/surgeries starting with "Total ..." (e.g. Total Bilirubin, Total Protein, Total Hip Replacement)
  const isGenuineTotalMedicalTest =
    /^total\s+(?:bilirubin|protein|cholesterol|triglyceride|thyroxine|t3|t4|tsh|psa|ige|iga|igg|igm|ldh|cpk|calcium|iron|tibc|count|leukocyte|leucocyte|wbc|rbc|platelet|hip|knee|joint|elbow|shoulder|abdominal|parenteral|body|colectomy|thyroidectomy|hysterectomy|mastectomy|laminectomy|cystectomy|prostatectomy|nephrectomy|gastrectomy|arthroplasty)\b/i.test(
      deQuoted
    );

  // Totals / Subtotals / Balances (including OCR dashed-rule-fused variants like "CTTTTTTroTAL", "TTT TOTAL", "CTT total TTT", "rota TT", "T0TAL")
  const firstMeaningfulIdx = ruleTokens.findIndex(
    (tok) =>
      !/^[|_~=*•·\-+.,:;'"]{1,5}$/.test(tok) &&
      !(/^(.)\1{1,}$/.test(tok) && /^[eEtTlLiIrmnfoc]+$/i.test(tok)) &&
      !/^(?:[ceflirt]{1,2}t{2,}|t{2,}[ceflirt]{0,2})$/i.test(tok)
  );
  const effectiveTokens = firstMeaningfulIdx >= 0 ? ruleTokens.slice(firstMeaningfulIdx) : ruleTokens;
  const effectiveLeadStr = effectiveTokens.join(' ');
  const firstWord = (effectiveTokens[0] || '').toLowerCase();
  const isOcrTotalLead =
    /^(?:[ceflirt_|\-]{1,8})?(?:t+[o0]t[aoe][li1]|r[o0]t[ao][li1]|totai)(?:[eflirt_|\-]{0,5})$/i.test(
      firstWord
    );
  if (
    !isGenuineTotalMedicalTest &&
    (TOTAL_LINE_RE.test(deQuoted) ||
      TOTAL_LINE_RE.test(effectiveLeadStr) ||
      isOcrTotalLead ||
      /\b(?:sub\s*total|grand\s*total|net\s*payable|balance\s*due)\b/i.test(deQuoted))
  ) {
    return {
      irrelevant: true,
      category: 'section_total',
      reason: 'Section total / invoice summary row (used for reconciliation only)',
      isSectionTotal: true,
    };
  }

  // Standalone section headers without numeric prices
  const normalizedHeading = deQuoted.toLowerCase().replace(/[:\-–.\s]+/g, ' ').trim();
  const normalizedNoSpace = normalizedHeading.replace(/\s+/g, '');
  const hasDecimalOrCurrencyAmount =
    /(?:₹|rs\.?)\s*[\d,]+(?:\.\d{1,2})?/i.test(deQuoted) || /\b\d{1,8}\.\d{2}\b/.test(deQuoted);
  if (!hasDecimalOrCurrencyAmount) {
    if (SECTION_HEADING_TOKENS.has(normalizedHeading)) {
      return {
        irrelevant: true,
        category: 'section_header',
        reason: 'Standalone section heading',
        sectionHeading: deQuoted.replace(/[:\-–]+$/, '').trim(),
      };
    }
    for (const sec of SECTION_HEADING_TOKENS) {
      if (sec.replace(/\s+/g, '') === normalizedNoSpace) {
        return {
          irrelevant: true,
          category: 'section_header',
          reason: 'Standalone section heading',
          sectionHeading: sec.toUpperCase(),
        };
      }
    }
  }

  // Page numbers / Continuation markers / QR / Footer accreditation
  if (
    /^(?:page\s*(?:no\.?)?\s*[:\-]?\s*\d+(?:\s*(?:of|\/)\s*\d+)?|continues\.{0,3}|continued\s+on\s+next\s+page|scan\s+to\s+pay|powered\s+by|thank\s+you|e\.?\s*&\s*o\.?\s*e\.?|terms\s*(?:&|and)\s*conditions|authorized\s+signatory|cashier|reimbursement\s+section|finance\s*(?:&|and)\s*accounts\s+department|nabh\s+accredited|not\s+to\s+be\s+ministered)/i.test(
      deQuoted
    ) ||
    /\bscan\s+to\s+pay\b/i.test(deQuoted) ||
    /\bpage\s*no\.?\s*[:\-]?\s*\d+\b/i.test(deQuoted)
  ) {
    return { irrelevant: true, category: 'footer_noise', reason: 'Page marker, QR footer, or legal footer text' };
  }

  // Emails, URLs, Hospital/Bill/Patient/Firm/UHID/CISF/GSTIN/PAN/Tax/Bank/UPI metadata lines
  if (
    /[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(trimmed) ||
    /\b(?:www\.|https?:\/\/|upi:\/\/)/i.test(trimmed) ||
    /\b[a-z0-9._-]+@(?:okaxis|okicici|okhdfcbank|oksbi|ybl|ibl|axl|paytm|upi|icici|sbi|hdfcbank)\b/i.test(trimmed) ||
    /\b(?:cgst|sgst|igst|utgst|vat|service\s*tax|taxable\s*(?:value|amount))\b/i.test(trimmed) ||
    /\bgst\s*(?:@|\d+(?:\.\d+)?\s*%|:|-|\b(?:amount|total|payable)\b)/i.test(trimmed) ||
    /\b(?:gstin|pan\s*no\.?|tan\s*no\.?|uhid|mr\s*no\.?|ipd\s*no\.?|opd\s*no\.?|hospital\s*no\.?|bill\s*no\.?|invoice\s*no\.?|receipt\s*no\.?|claim\s*no\.?|cisf\s*no\.?|patient\s*name|firm\s*[:\-]|age\s*[:/]\s*\d+|sex\s*[:/]|gender\s*[:/]|bill\s*date\s*[:\-]|admission\s*date|discharge\s*date|printed\s*(?:on|by)|ifsc\b|micr\b|swift\s*code|upi\s*id|beneficiary\s*name|bank\s*(?:name|branch|account|a\/c)|a\/c\s*(?:no|number))\b/i.test(
      trimmed
    )
  ) {
    return { irrelevant: true, category: 'metadata', reason: 'Header, patient, hospital, tax, or bank/UPI metadata' };
  }

  // Phone / Mobile / Fax numbers (when not paired with a clear medical item + decimal amount)
  const hasPhonePattern =
    /\b(?:ph|phone|mob|mobile|tel|fax|helpline|contact)\s*[:.\-]?\s*\+?\d/i.test(trimmed) ||
    /\b0\d{2,4}[\s-]\d{6,8}\b/.test(trimmed) ||
    /(?:\+91[\s-]?)?[6-9]\d{9}\b/.test(trimmed);
  if (hasPhonePattern && !MEDICAL_ITEM_POSITIVE_RE.test(trimmed)) {
    return { irrelevant: true, category: 'metadata', reason: 'Phone / contact number' };
  }

  // Address / PIN code lines (e.g. "Tamil Nadu - 632 004", "Andhra Pradesh - 517 132", "Vellore District")
  const hasAddressOrPinPattern =
    /\b(?:pin(?:\s*code)?\s*[:\-]?\s*\d{3}\s?\d{3}|(?:tamil\s*nadu|andhra\s*pradesh|karnataka|kerala|maharashtra|delhi|telangana|uttar\s*pradesh|india)\s*[-–,]?\s*\d{3}\s?\d{3}|\d{3}\s+\d{3}\b)/i.test(
      trimmed
    ) ||
    (/\b(?:campus|district|mandal|village|taluk|road|street|lane|nagar|colony|post\s+office)\b/i.test(
      trimmed
    ) &&
      !MEDICAL_ITEM_POSITIVE_RE.test(trimmed));
  if (hasAddressOrPinPattern && !MEDICAL_ITEM_POSITIVE_RE.test(trimmed)) {
    return { irrelevant: true, category: 'metadata', reason: 'Hospital address or PIN code' };
  }

  // Standalone 6-digit number or space-grouped PIN code with no medical description
  if (/^\d{3}\s*\d{3}$/.test(trimmed)) {
    return { irrelevant: true, category: 'metadata', reason: 'Standalone PIN code / identifier' };
  }

  // Batch / Expiry / Mfg / HSN / SAC metadata without a billed item
  if (
    /\b(?:batch\s*(?:no)?|b\.?\s*no\.?|exp\.?\s*(?:date|dt)|mfg\.?\s*(?:date|dt)|hsn\s*code|sac\s*code)\b/i.test(
      trimmed
    ) &&
    !hasDecimalOrCurrencyAmount
  ) {
    return { irrelevant: true, category: 'metadata', reason: 'Medicine batch, expiry, or HSN/SAC metadata' };
  }

  // Title banner like "CHRISTIAN MEDICAL COLLEGE VELLORE" or "SERVICES SPLITUP" without amount
  if (
    !hasDecimalOrCurrencyAmount &&
    /\b(services\s+split\s*up|medical\s+college|christian\s+medical|hospital\s+bill|tax\s+invoice|breakup|splitup)\b/i.test(
      trimmed
    )
  ) {
    return { irrelevant: true, category: 'metadata', reason: 'Document title / hospital banner' };
  }

  return { irrelevant: false };
}

export interface QuantityExtractionResult {
  qty: number;
  qtySource: QtySource;
  qtyUnit?: string;
  needsReview: boolean;
  reviewReason?: string;
}

const PROTECTED_CLINICAL_CODE_RE =
  /\b(?:vit(?:amin)?\s*b[-\s]?12|b[-\s]?12|b[-\s]?6|b[-\s]?1|d[-\s]?3|vit(?:amin)?\s*d[-\s]?3|t[-\s]?3|t[-\s]?4|ca[-\s]?125|ca[-\s]?19[-\s]?9|cd[-\s]?4|cd[-\s]?8|h1n1|covid[-\s]?19|hba1c|il[-\s]?6|g6pd|icd[-\s]?10|factor[-\s]?8|igg[-\s]?4|type[-\s]?[12]|stage[-\s]?[1-4]|grade[-\s]?[1-4]|phase[-\s]?[1-4])\b/i;

/**
 * Separates appended investigation/frequency counts from clinical procedure names
 * (e.g. "GRBS-2" -> base "GRBS", qty 2; "GRBS-7" -> qty 7; "GRBS-4" -> qty 4; "ECG (2)" -> qty 2)
 * while strictly preserving clinical identifiers like "Vitamin B-12", "CA-125", "COVID-19", "T3", "T4", and dosages.
 */
export function separateInvestigationQuantity(treatment: string): {
  baseTreatment: string;
  extractedQty: number | null;
} {
  const raw = String(treatment || '').replace(/\s+/g, ' ').trim();
  if (!raw) return { baseTreatment: '', extractedQty: null };

  // Strip strength/dosage before checking trailing frequency numbers
  if (/\b\d+(?:\.\d+)?\s*(?:mg|mcg|ug|gm|gms|g|ml|l|ltr|iu|meq|mmol|%)\s*$/i.test(raw)) {
    return { baseTreatment: raw, extractedQty: null };
  }

  // Known repeatable investigation patterns like "GRBS-2", "GRBS - 7", "GRBS-4", "GRBS 4", "GRBS x 7"
  const knownRepeatMatch = raw.match(
    /^(GRBS|RBS|FBS|PPBS|ECG|EKG|ABG|X-?RAY|NEBULI[SZ]ATION|DRESSING|BLOOD\s*SUGAR(?:\s*TEST)?|GLUCOMETER(?:\s*TEST)?)(?:\s*[-–/:×x*]|\s+)\s*(\d{1,2})\b(.*)$/i
  );
  if (knownRepeatMatch) {
    const qty = parseInt(knownRepeatMatch[2], 10);
    if (qty >= 1 && qty <= 50) {
      const rest = knownRepeatMatch[3].trim();
      const base = `${knownRepeatMatch[1].trim()}${rest ? ` ${rest}` : ''}`.trim();
      return { baseTreatment: base, extractedQty: qty };
    }
  }

  // Explicit parenthesized count like "GRBS (7)", "ECG (Qty: 2)", "Blood Glucose (4)"
  const parenQty = raw.match(/^(.+?)\s*\(\s*(?:qty|nos|times)?\s*[:=\-]?\s*(\d{1,2})\s*(?:nos?|times?|tests?)?\s*\)$/i);
  if (parenQty) {
    const baseCandidate = parenQty[1].trim();
    const qty = parseInt(parenQty[2], 10);
    if (qty >= 1 && qty <= 50 && baseCandidate.length >= 2 && !PROTECTED_CLINICAL_CODE_RE.test(raw)) {
      return { baseTreatment: baseCandidate, extractedQty: qty };
    }
  }

  // Trailing separator + small integer count (e.g. "Capillary Glucose - 4", "Nebulization x 3")
  const trailingSep = raw.match(/^(.+?)\s*(?:[-–×x*]|Qty\s*[:\-]?)\s*(\d{1,2})$/i);
  if (trailingSep) {
    const baseCandidate = trailingSep[1].trim();
    const qty = parseInt(trailingSep[2], 10);
    if (
      qty >= 1 &&
      qty <= 50 &&
      baseCandidate.length >= 2 &&
      !PROTECTED_CLINICAL_CODE_RE.test(raw) &&
      !/\b(?:type|stage|grade|phase|tier|cat|category|ward|room|bed|part|step|covid|factor|icd|ca)\s*$/i.test(
        baseCandidate
      )
    ) {
      return { baseTreatment: baseCandidate, extractedQty: qty };
    }
  }

  return { baseTreatment: raw, extractedQty: null };
}

/**
 * Strips medicine strength/dosage, procedure/surgery codes (SCODE:OBS26),
 * firm/unit prefixes (OG3:), dates, and IDs before scanning treatment text for quantities.
 */
function stripNonQuantityTokens(text: string): string {
  return text
    // Strip dates like 10-10-26 or 10/10/2026
    .replace(/\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/g, ' ')
    // Strip procedure / surgery / tariff codes like SCODE:OBS26, CODE:LAB12, ICD-10
    .replace(/\b(?:s?code|icd|hsn|sac|cghs)\s*[:\-]?\s*[a-z0-9-]+\b/gi, ' ')
    // Strip trailing code numbers attached to alphanumeric procedure codes (OBS26, MRI01, ICU2)
    .replace(/\b[a-z]{2,}\d+[a-z0-9]*\b/gi, (m) => {
      // Preserve explicit quantity tokens like "2Days", "1Days", "10Tabs", "5Nos"
      if (
        /^\d+(?:\.\d+)?(?:days?|day|nights?|visits?|sessions?|hrs?|hours?|nos?|tabs?|tablets?|caps?|capsules?|vials?|amps?|bottles?|btls?|sachets?|strips?|pcs?|units?)$/i.test(
          m
        )
      ) {
        return m;
      }
      // Preserve patterns like "OG3:2Days" by keeping the part after ":"
      return ' ';
    })
    // Strip medicine strength / dosage / volume specs (650 mg, 500mg, 100 ml, 0.9%, 250mg/5ml, 1000 IU)
    .replace(
      /\b\d+(?:\.\d+)?\s*(?:mg|mcg|ug|gm|gms|g|ml|l|ltr|iu|meq|mmol|%|w\/v|v\/v|mg\/ml|mcg\/ml)\b/gi,
      ' '
    )
    // Strip pack dimensions like 10x10 or 1x10 inside descriptions unless preceded by Qty
    .replace(/\b\d+\s*[xX×]\s*\d+\s*(?:tabs?|caps?|pack|strip)?\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractMedicalQuantity(input: {
  treatment: string;
  explicitQty?: number | string | null;
  qtyUnit?: string;
  hasExplicitQtyColumn?: boolean;
  billedAmount?: number;
  unitRate?: number;
  tariffAmount?: number;
  hasUnitRateColumn?: boolean;
  ocrUncertain?: boolean;
}): QuantityExtractionResult {
  const {
    treatment,
    explicitQty,
    qtyUnit: providedUnit,
    hasExplicitQtyColumn = false,
    billedAmount = 0,
    unitRate = 0,
    tariffAmount = 0,
    hasUnitRateColumn = false,
    ocrUncertain = false,
  } = input;

  // First handle firm/unit prefix colon (e.g., "OG3:2Days-PROF CHARGES" -> expose "2Days-PROF CHARGES")
  const colonExpanded = treatment.replace(/\b[A-Za-z]{1,6}\d+\s*:\s*/g, ' ');
  const cleanedForQty = stripNonQuantityTokens(colonExpanded);

  // 1. Check explicit printed quantity markers inside description (e.g. "2Days", "1Days", "Qty 10", "10 Nos")
  const unitRegex =
    /(\d+(?:\.\d+)?)\s*[-:]?\s*(days?|day|nights?|visits?|sessions?|hrs?|hours?|nos?|tabs?|tablets?|caps?|capsules?|vials?|amps?|ampoules?|bottles?|btls?|sachets?|strips?|pcs?|pieces?|units?|cycles?|sittings?)\b/i;
  const qtyKeywordRegex = /\b(?:qty|qnty|quantity)\s*[:=\-]?\s*(\d+(?:\.\d+)?)\b/i;
  const multiplierRegex = /(?:^|\s)[x×]\s*(\d+(?:\.\d+)?)\b/i;

  const descQtyKeyword = cleanedForQty.match(qtyKeywordRegex);
  const descUnitMatch = cleanedForQty.match(unitRegex);
  const descMulMatch = cleanedForQty.match(multiplierRegex);

  let descQty: number | null = null;
  let descUnit: string | undefined = providedUnit;
  const sepInv = separateInvestigationQuantity(treatment);

  if (descQtyKeyword) {
    const n = parseFloat(descQtyKeyword[1]);
    if (Number.isFinite(n) && n > 0 && n <= 1000) {
      descQty = n;
    }
  } else if (descUnitMatch) {
    const n = parseFloat(descUnitMatch[1]);
    if (Number.isFinite(n) && n > 0 && n <= 1000) {
      descQty = n;
      descUnit = descUnitMatch[2];
    }
  } else if (descMulMatch) {
    const n = parseFloat(descMulMatch[1]);
    if (Number.isFinite(n) && n > 0 && n <= 1000) {
      descQty = n;
    }
  } else if (sepInv.extractedQty !== null) {
    descQty = sepInv.extractedQty;
    descUnit = descUnit || 'Tests';
  }

  // 2. Check explicit QTY column value (when column exists or explicitQty passed from structured parser)
  let parsedColQty: number | null = null;
  if (explicitQty !== undefined && explicitQty !== null && String(explicitQty).trim() !== '') {
    const n = Number(String(explicitQty).replace(/[^0-9.]/g, ''));
    if (Number.isFinite(n) && n > 0 && n <= 1000) {
      // Guard against accidental mapping of tariff/billedAmount/procedure code into explicitQty
      const looksLikeTariffLeak =
        !hasExplicitQtyColumn &&
        billedAmount > 0 &&
        (Math.abs(n - billedAmount) < 0.01 || (tariffAmount > 0 && Math.abs(n - tariffAmount) < 0.01)) &&
        n >= 50;
      const looksLikeCodeLeak =
        !hasExplicitQtyColumn &&
        new RegExp(`\\b(?:scode|code|icd|[a-z]{2,})${Math.round(n)}\\b`, 'i').test(treatment);
      const looksLikeStrengthLeak =
        !hasExplicitQtyColumn &&
        new RegExp(`\\b${Math.round(n)}\\s*(?:mg|mcg|ml|iu|gm|%)\\b`, 'i').test(treatment);

      if (!looksLikeTariffLeak && !looksLikeCodeLeak && !looksLikeStrengthLeak) {
        parsedColQty = n;
      }
    }
  }

  if (descQty !== null && parsedColQty !== null && Math.abs(descQty - parsedColQty) > 0.01) {
    // Prefer description explicit unit count if explicit column wasn't confirmed, else flag mismatch
    if (hasExplicitQtyColumn) {
      return {
        qty: parsedColQty,
        qtySource: 'uncertain',
        qtyUnit: descUnit,
        needsReview: true,
        reviewReason: `Printed Qty (${parsedColQty}) differs from description (${descQty} ${descUnit || ''})`.trim(),
      };
    }
    return {
      qty: descQty,
      qtySource: 'explicit',
      qtyUnit: descUnit,
      needsReview: false,
    };
  }

  if (parsedColQty !== null && (hasExplicitQtyColumn || parsedColQty !== 1 || descQty === null)) {
    if (descQty !== null) {
      return { qty: descQty, qtySource: 'explicit', qtyUnit: descUnit, needsReview: false };
    }
    if (hasExplicitQtyColumn) {
      return { qty: parsedColQty, qtySource: 'explicit', qtyUnit: descUnit, needsReview: false };
    }
  }

  if (descQty !== null) {
    return { qty: descQty, qtySource: 'explicit', qtyUnit: descUnit, needsReview: false };
  }

  // 3. Derived from genuine printed Unit Rate column (never from CGHS rate!)
  if (
    hasUnitRateColumn &&
    unitRate > 0 &&
    billedAmount > unitRate &&
    Math.abs(unitRate - tariffAmount) > 0.01
  ) {
    const ratio = billedAmount / unitRate;
    const rounded = Math.round(ratio);
    if (rounded >= 2 && rounded <= 100 && Math.abs(ratio - rounded) <= 0.05) {
      return {
        qty: rounded,
        qtySource: 'derived_from_rate',
        needsReview: false,
      };
    }
  }

  // 4. Default to 1 for single identifiable procedures/tests/surgeries; flag uncertain only if multi-unit implied
  const impliesMultiUnitWithoutCount =
    /\b(?:room\s*rent|ward\s*charges?|icu\s*charges?|bed\s*charges?|nursing\s*charges?|prof\s*charges?|doctor\s*visit|physiotherapy|dialysis\s*session)\b/i.test(
      treatment
    ) && !/\b(?:single|1\s*day|registration|emergency|triage)\b/i.test(treatment);

  if (impliesMultiUnitWithoutCount || ocrUncertain) {
    return {
      qty: 1,
      qtySource: 'uncertain',
      needsReview: true,
      reviewReason: ocrUncertain
        ? 'Low OCR confidence — verify quantity & amount'
        : 'Multi-day/unit service without explicit printed Qty — verify quantity',
    };
  }

  return {
    qty: 1,
    qtySource: 'assumed',
    needsReview: false,
  };
}

function roundMoney(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Shared deterministic post-processing pipeline used by BOTH browser-local OCR,
 * server Gemini extraction, OpenAI fallback, and Paste Text parsing.
 * Preserves exact printed top-to-bottom order and repeated clinical lines.
 */
export function structureAndValidateExtractedRows(input: {
  candidates: CandidateExtractedRow[];
  printedSectionTotals?: PrintedSectionTotal[];
  rawPageTexts?: string[];
  pageCount?: number;
  defaultDate?: string;
  sourceLabel?: string;
}): StructuredExtractionOutput {
  const {
    candidates,
    printedSectionTotals = [],
    rawPageTexts = [],
    pageCount = 1,
    defaultDate = '',
    sourceLabel = 'bill serial',
  } = input;

  const combinedText = rawPageTexts.join('\n');
  const documentType = detectDocumentType(combinedText, pageCount);
  const hasContinuation = detectContinuation(combinedText);

  const medicalEntries: AuditEntry[] = [];
  const otherCharges: OtherChargeItem[] = [];
  const excludedItems: ExcludedMetadataItem[] = [];
  const sectionTotalMarkers: PrintedSectionTotal[] = [...printedSectionTotals];

  let printedGrandTotal: number | null = null;
  let currentSection = '';
  const sectionSums = new Map<string, { sum: number; count: number; page: number }>();

  const trackSectionAmount = (page: number, sec: string, amt: number) => {
    const key = `${page}::${(sec || 'GENERAL').toUpperCase()}`;
    const prev = sectionSums.get(key) || { sum: 0, count: 0, page };
    prev.sum = roundMoney(prev.sum + amt);
    prev.count += 1;
    sectionSums.set(key, prev);
  };

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    const billPage = Number(cand.billPage) || 1;
    const rawLine = (cand.rawText || cand.treatment || '').trim();
    const treatmentTrimmed = String(cand.treatment || '').trim();
    const secName = (cand.sectionName || currentSection || '').trim();
    if (cand.sectionName) {
      currentSection = cand.sectionName.trim();
    }

    const relevance = evaluateLineRelevance(rawLine || treatmentTrimmed);
    if (relevance.sectionHeading) {
      currentSection = relevance.sectionHeading;
      excludedItems.push({
        id: `excl-sec-${billPage}-${i}`,
        billPage,
        rawText: rawLine || treatmentTrimmed,
        category: 'section_header',
        reason: relevance.reason || 'Section heading',
      });
      continue;
    }

    if (relevance.irrelevant) {
      if (relevance.isSectionTotal) {
        const amt = roundMoney(cand.billedAmount);
        if (/\b(?:grand\s*total|invoice\s*total|bill\s*total|net\s*payable)\b/i.test(rawLine || treatmentTrimmed)) {
          if (amt > 0 && !hasContinuation) {
            printedGrandTotal = amt;
          }
        } else if (amt > 0) {
          sectionTotalMarkers.push({
            billPage,
            sectionName: secName || 'SECTION',
            printedTotal: amt,
            tariffTotal: cand.tariffAmount,
            concessionTotal: cand.discount,
          });
        }
      }
      excludedItems.push({
        id: `excl-${billPage}-${i}`,
        billPage,
        rawText: rawLine || treatmentTrimmed,
        category: relevance.category || 'metadata',
        reason: relevance.reason || 'Filtered non-bill metadata',
        amount: cand.billedAmount > 0 ? roundMoney(cand.billedAmount) : undefined,
        date: cand.date,
        treatment: treatmentTrimmed || undefined,
      });
      continue;
    }

    // Also run relevance check on treatment text itself if rawText differed
    // Note: never drop a billed item just because its procedure name matches a section name (e.g. "ANAESTHESIA")
    if (treatmentTrimmed && treatmentTrimmed !== rawLine) {
      const treatRel = evaluateLineRelevance(treatmentTrimmed);
      if (treatRel.irrelevant && !(cand.billedAmount > 0 && treatRel.category === 'section_header')) {
        excludedItems.push({
          id: `excl-tr-${billPage}-${i}`,
          billPage,
          rawText: treatmentTrimmed,
          category: treatRel.category || 'metadata',
          reason: treatRel.reason || 'Filtered metadata field',
          amount: cand.billedAmount > 0 ? roundMoney(cand.billedAmount) : undefined,
        });
        continue;
      }
    }

    // Prescription / Diagnostic report without billed charges guard
    const billedAmount = roundMoney(cand.billedAmount);
    if (
      (documentType === 'prescription' ||
        documentType === 'diagnostic_report' ||
        documentType === 'discharge_summary') &&
      billedAmount <= 0
    ) {
      excludedItems.push({
        id: `excl-clin-${billPage}-${i}`,
        billPage,
        rawText: rawLine || treatmentTrimmed,
        category: 'non_billed_clinical',
        reason: 'Clinical finding / dosage instruction with no billed charge',
      });
      continue;
    }

    const nature: ChargeNature =
      cand.chargeNatureHint && cand.chargeNatureHint !== 'medical'
        ? cand.chargeNatureHint
        : classifyChargeNature(treatmentTrimmed, secName);

    const isNegativeAdjustment = billedAmount < 0 || nature === 'billing_adjustment';

    if (!treatmentTrimmed || treatmentTrimmed.length < 2) {
      continue;
    }

    if (billedAmount === 0 && !cand.tariffAmount && !isNegativeAdjustment) {
      excludedItems.push({
        id: `excl-zero-${billPage}-${i}`,
        billPage,
        rawText: rawLine || treatmentTrimmed,
        category: 'metadata',
        reason: 'No monetary charge found on line',
      });
      continue;
    }

    const tariffAmount = cand.tariffAmount !== undefined ? roundMoney(cand.tariffAmount) : 0;
    const discount = cand.discount !== undefined ? roundMoney(cand.discount) : 0;
    const unitRate = cand.unitRate !== undefined ? roundMoney(cand.unitRate) : 0;

    // Cross-validate Tariff - Concession = Billed Amount
    let mathMismatchReason = '';
    if (tariffAmount > 0 && billedAmount > 0) {
      const expectedNet = roundMoney(Math.max(0, tariffAmount - discount));
      if (Math.abs(expectedNet - billedAmount) > 1.0) {
        mathMismatchReason = `Tariff (${tariffAmount.toFixed(2)}) - Concession (${discount.toFixed(2)}) != Amount (${billedAmount.toFixed(2)})`;
      }
    }

    const qtyRes = extractMedicalQuantity({
      treatment: treatmentTrimmed,
      explicitQty: cand.explicitQty,
      qtyUnit: cand.qtyUnit,
      hasExplicitQtyColumn: cand.hasExplicitQtyColumn,
      billedAmount,
      unitRate,
      tariffAmount,
      hasUnitRateColumn: cand.hasUnitRateColumn,
      ocrUncertain: cand.ocrUncertain,
    });

    const normalizedDate = '';
    const dateMissing = false;

    trackSectionAmount(billPage, secName, billedAmount);

    if (isNegativeAdjustment) {
      medicalEntries.push({
        srNo: medicalEntries.length + 1,
        billPage,
        date: '',
        dateMissing: false,
        treatment: treatmentTrimmed,
        rawTreatment: treatmentTrimmed,
        cghsName: 'Bill Adjustment / Concession',
        classification: 'BILL_ADJUSTMENT',
        qty: 1,
        billedRate: billedAmount,
        billedAmount,
        discount: 0,
        cghsCode: 'N/A',
        cghsRate: 'N/A',
        confidence: 'Bill Adjustment',
        ocrUncertain: false,
        manuallyConfirmed: true,
        status: 'Bill Adjustment',
        remarks: `Page ${billPage} (${sourceLabel} · Bill Adjustment)`,
        sectionName: secName || undefined,
        chargeNature: 'billing_adjustment',
        sourceCoords: cand.sourceCoords,
      });
      continue;
    }

    if (nature === 'administrative') {
      medicalEntries.push({
        srNo: medicalEntries.length + 1,
        billPage,
        date: '',
        dateMissing: false,
        treatment: treatmentTrimmed,
        rawTreatment: treatmentTrimmed,
        cghsName: 'Non-Admissible Charge',
        classification: 'NON_ADMISSIBLE',
        qty: qtyRes.qty,
        billedRate: qtyRes.qty > 0 ? roundMoney(billedAmount / qtyRes.qty) : billedAmount,
        billedAmount,
        discount,
        cghsCode: 'N/A',
        cghsRate: 0,
        confidence: 'Scrutiny Rule',
        ocrUncertain: Boolean(cand.ocrUncertain),
        manuallyConfirmed: !cand.ocrUncertain,
        status: 'Non-Admissible',
        remarks: `Page ${billPage} (${sourceLabel} · Non-Admissible Administrative/Registration Charge)`,
        medicine_approval_remarks: 'Administrative / registration fee — non-admissible under CGHS',
        qtySource: qtyRes.qtySource,
        qtyUnit: qtyRes.qtyUnit,
        tariffAmount: tariffAmount > 0 ? tariffAmount : undefined,
        sectionName: secName || undefined,
        chargeNature: 'administrative',
        sourceCoords: cand.sourceCoords,
      });
      continue;
    }

    const combinedReviewReason = [mathMismatchReason, qtyRes.reviewReason]
      .filter(Boolean)
      .join(' · ');
    const ocrUncertain = Boolean(cand.ocrUncertain || mathMismatchReason || qtyRes.needsReview);
    const derivedRate =
      unitRate > 0 && !mathMismatchReason
        ? unitRate
        : qtyRes.qty > 0
          ? roundMoney(billedAmount / qtyRes.qty)
          : billedAmount;

    medicalEntries.push({
      srNo: medicalEntries.length + 1,
      billPage,
      date: normalizedDate,
      dateMissing,
      treatment: treatmentTrimmed,
      rawTreatment: treatmentTrimmed,
      cghsName: '',
      classification: 'CGHS_PROCEDURE',
      qty: qtyRes.qty,
      billedRate: derivedRate,
      billedAmount,
      discount,
      cghsCode: '',
      cghsRate: null,
      confidence:
        cand.ocrConfidence !== undefined
          ? `${ocrUncertain ? `OCR ${Math.round(cand.ocrConfidence)}% (Verify)` : `OCR ${Math.round(cand.ocrConfidence)}%`}`
          : '',
      ocrConfidence: cand.ocrConfidence,
      ocrUncertain,
      status: 'Pending',
      remarks: `Page ${billPage} (${sourceLabel}${combinedReviewReason ? ` · ${combinedReviewReason}` : ''})`,
      qtySource: qtyRes.qtySource,
      qtyUnit: qtyRes.qtyUnit,
      tariffAmount: tariffAmount > 0 ? tariffAmount : undefined,
      sectionName: secName || undefined,
      chargeNature: 'medical',
      reviewReason: combinedReviewReason || undefined,
      sourceCoords: cand.sourceCoords,
    });
  }

  // Reconcile printed section totals against extracted item sums in each section
  const sectionReconciliations: SectionReconciliation[] = [];
  const seenSecKeys = new Set<string>();
  for (const st of sectionTotalMarkers) {
    const page = Number(st.billPage) || 1;
    const secUpper = (st.sectionName || 'SECTION').trim().toUpperCase();
    const key = `${page}::${secUpper}`;
    if (seenSecKeys.has(key) || st.printedTotal <= 0) continue;
    seenSecKeys.add(key);

    const tracked = sectionSums.get(key) || { sum: 0, count: 0, page };
    const diff = roundMoney(st.printedTotal - tracked.sum);
    sectionReconciliations.push({
      sectionName: st.sectionName || 'SECTION',
      billPage: page,
      printedTotal: roundMoney(st.printedTotal),
      extractedSum: tracked.sum,
      difference: diff,
      matched: Math.abs(diff) <= 1.0,
      itemCount: tracked.count,
    });
  }

  return {
    documentType,
    hasContinuation,
    printedGrandTotal,
    medicalEntries,
    otherCharges,
    excludedItems,
    sectionReconciliations,
  };
}

function parseNumericToken(raw: string): number | null {
  let s = String(raw || '').trim();
  if (!s) return null;
  let isNeg = false;
  if (/^\((.+)\)$/.test(s)) {
    isNeg = true;
    s = s.slice(1, -1).trim();
  }
  if (/\bcr\.?$/i.test(s)) {
    isNeg = true;
    s = s.replace(/\bcr\.?$/i, '').trim();
  }
  if (s.startsWith('-')) {
    isNeg = true;
    s = s.slice(1).trim();
  }
  const cleaned = s
    .replace(/[₹Rs.\s]/gi, (m) => (m === '.' ? '.' : ''))
    .replace(/\/-$/g, '')
    .replace(/,/g, '')
    .trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) return null;
  const val = parseFloat(cleaned);
  if (!Number.isFinite(val)) return null;
  return isNeg ? -val : val;
}

/**
 * Parses raw text (pasted bill lines or text-only fallback) into StructuredExtractionOutput,
 * supporting header column awareness (TARIFF AMOUNT | CONCESSION | AMOUNT vs QTY | RATE | AMOUNT).
 */
export function parseRawBillTextToStructured(
  rawText: string,
  options: { defaultDate?: string; billPage?: number; sourceLabel?: string } = {}
): StructuredExtractionOutput {
  const {
    defaultDate = '',
    billPage = 1,
    sourceLabel = 'Parsed from pasted bill',
  } = options;

  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const candidates: CandidateExtractedRow[] = [];
  const printedSectionTotals: PrintedSectionTotal[] = [];

  let activeSection = '';
  let hasTariffConcessionFormat = false;
  let hasExplicitQtyFormat = false;
  let hasUnitRateFormat = false;

  for (const line of lines) {
    // Detect table header schema
    if (TABLE_HEADER_RE.test(line)) {
      if (/\btariff\b/i.test(line) || /\bconcession\b/i.test(line)) {
        hasTariffConcessionFormat = true;
      }
      if (/\b(?:qty|qnty|quantity|nos|days)\b/i.test(line)) {
        hasExplicitQtyFormat = true;
      }
      if (/\b(?:unit\s*rate|rate)\b/i.test(line) && !/\btariff\b/i.test(line)) {
        hasUnitRateFormat = true;
      }
      candidates.push({
        billPage,
        treatment: line,
        rawText: line,
        billedAmount: 0,
      });
      continue;
    }

    const rel = evaluateLineRelevance(line);
    if (rel.sectionHeading) {
      activeSection = rel.sectionHeading;
      candidates.push({
        billPage,
        treatment: line,
        rawText: line,
        sectionName: activeSection,
        billedAmount: 0,
      });
      continue;
    }

    if (rel.isSectionTotal) {
      const nums = (line.match(/[\d,]+\.\d{1,2}|\b\d[\d,]*\b/g) || [])
        .map((t) => parseNumericToken(t))
        .filter((n): n is number => n !== null);
      const totVal = nums.length > 0 ? nums[nums.length - 1] : 0;
      if (totVal > 0 && !/\b(?:grand\s*total|bill\s*total|net\s*payable)\b/i.test(line)) {
        printedSectionTotals.push({
          billPage,
          sectionName: activeSection || 'SECTION',
          printedTotal: totVal,
        });
      }
      candidates.push({
        billPage,
        treatment: line,
        rawText: line,
        sectionName: activeSection,
        billedAmount: totVal,
      });
      continue;
    }

    if (rel.irrelevant) {
      candidates.push({
        billPage,
        treatment: line,
        rawText: line,
        sectionName: activeSection,
        billedAmount: 0,
      });
      continue;
    }

    // Parse tab-separated first if present
    const tabCols = line.split(/\t+/).map((c) => c.trim()).filter(Boolean);
    let itemDate = '';
    let working = line;

    if (tabCols.length >= 2) {
      let startIdx = 0;
      if (/^\d{1,3}[.)]?$/.test(tabCols[0])) startIdx = 1;
      if (tabCols[startIdx] && DATE_TOKEN_RE.test(tabCols[startIdx]) && tabCols[startIdx].length <= 16) {
        const dm = tabCols[startIdx].match(DATE_TOKEN_RE);
        if (dm) itemDate = dm[1];
        startIdx++;
      }
      const descCols: string[] = [];
      const numericCols: Array<{ raw: string; val: number }> = [];
      for (let c = startIdx; c < tabCols.length; c++) {
        const col = tabCols[c];
        const strippedUnit = col.replace(/(?:days?|nos?|tabs?|caps?|units?|hrs?)$/i, '').trim();
        const num = parseNumericToken(strippedUnit);
        if (num !== null && (numericCols.length > 0 || c >= tabCols.length - 4)) {
          numericCols.push({ raw: col, val: num });
        } else if (numericCols.length === 0) {
          descCols.push(col);
        }
      }
      const treatment = descCols.join(' ').trim();
      if (treatment && numericCols.length > 0) {
        const vals = numericCols.map((n) => n.val);
        const billedAmount = vals[vals.length - 1];
        let explicitQty: number | string | undefined;
        let tariffAmount = 0;
        let unitRate = 0;
        let discount = 0;
        let hasExpQtyCol = hasExplicitQtyFormat;

        if (vals.length === 3 && (hasTariffConcessionFormat || Math.abs(vals[0] - vals[1] - vals[2]) <= 1)) {
          tariffAmount = vals[0];
          discount = vals[1];
        } else if (vals.length === 3 && vals[0] <= 500 && Math.abs(vals[0] * vals[1] - vals[2]) <= Math.max(2, vals[2] * 0.03)) {
          explicitQty = vals[0];
          unitRate = vals[1];
          hasExpQtyCol = true;
        } else if (vals.length === 2) {
          if (/\b(?:days?|nos?|tabs?|caps?|units?)\b/i.test(numericCols[0].raw)) {
            explicitQty = vals[0];
            hasExpQtyCol = true;
          } else if (Math.abs(vals[0] - vals[1]) <= 0.01) {
            tariffAmount = vals[0];
          } else if (vals[0] <= 100 && vals[1] > vals[0]) {
            explicitQty = vals[0];
          } else {
            unitRate = vals[0];
          }
        } else if (vals.length >= 4) {
          explicitQty = vals[0];
          unitRate = vals[1];
          discount = vals[2];
          hasExpQtyCol = true;
        }

        candidates.push({
          billPage,
          date: '',
          treatment,
          rawText: line,
          explicitQty,
          unitRate,
          tariffAmount,
          discount,
          billedAmount,
          hasExplicitQtyColumn: hasExpQtyCol,
          hasUnitRateColumn: hasUnitRateFormat || unitRate > 0,
          sectionName: activeSection,
        });
        continue;
      }
    }

    // Space-separated row parsing
    working = working.replace(/^\s*\d{1,3}[.)]?\s+/, '');
    const dm = working.match(DATE_TOKEN_RE);
    if (dm) {
      itemDate = dm[1];
      working = working.replace(dm[0], ' ').replace(/\s+/g, ' ').trim();
    }

    const tokens = working.split(/\s+/).filter(Boolean);
    const trailingNumbers: number[] = [];
    const trailingRaw: string[] = [];
    let cutIdx = tokens.length;

    for (let i = tokens.length - 1; i >= 0 && trailingNumbers.length < 4; i--) {
      const tok = tokens[i];
      if (/^(?:₹|rs\.?|inr|\/-)$/i.test(tok)) {
        cutIdx = i;
        continue;
      }
      const strippedUnit = tok.replace(/(?:days?|nos?|tabs?|caps?|units?|hrs?)$/i, '');
      const num = parseNumericToken(strippedUnit);
      if (num !== null) {
        trailingNumbers.unshift(num);
        trailingRaw.unshift(tok);
        cutIdx = i;
      } else {
        break;
      }
    }

    if (trailingNumbers.length === 0) {
      const endMatch = working.match(/^(.+?)\s+(?:₹|rs\.?\s*)?(\(?-?[\d,]+(?:\.\d{1,2})?\)?)(?:\s*\/-)?$/i);
      if (endMatch) {
        const parsed = parseNumericToken(endMatch[2]);
        if (parsed !== null) {
          trailingNumbers.push(parsed);
          trailingRaw.push(endMatch[2]);
          working = endMatch[1].trim();
        }
      }
    } else {
      working = tokens.slice(0, cutIdx).join(' ').trim();
    }

    const treatment = working
      .replace(/^[-–—:.\s]+|[-–—:.\s]+$/g, '')
      .replace(/\b(?:@|x|\*)\s*$/i, '')
      .trim();

    if (!treatment || trailingNumbers.length === 0) continue;

    const billedAmount = trailingNumbers[trailingNumbers.length - 1];
    let explicitQty: number | undefined;
    let tariffAmount = 0;
    let unitRate = 0;
    let discount = 0;
    let hasExpQtyCol = hasExplicitQtyFormat;

    if (trailingNumbers.length === 3) {
      const [a, b, c] = trailingNumbers;
      if (hasTariffConcessionFormat || Math.abs(a - b - c) <= 1.0) {
        tariffAmount = a;
        discount = b;
      } else if (a > 0 && a <= 500 && Math.abs(a * b - c) <= Math.max(2, c * 0.03)) {
        explicitQty = a;
        unitRate = b;
        hasExpQtyCol = true;
      } else {
        tariffAmount = a;
        discount = b;
      }
    } else if (trailingNumbers.length === 2) {
      const [a, b] = trailingNumbers;
      if (/\b(?:days?|nos?|tabs?|caps?|units?)\b/i.test(trailingRaw[0])) {
        explicitQty = a;
        hasExpQtyCol = true;
      } else if (Math.abs(a - b) <= 0.01 || hasTariffConcessionFormat) {
        tariffAmount = a;
      } else if (a > 0 && a <= 31 && b / a >= 20) {
        explicitQty = a;
        unitRate = roundMoney(b / a);
      } else {
        unitRate = a;
      }
    } else if (trailingNumbers.length >= 4) {
      explicitQty = trailingNumbers[0];
      unitRate = trailingNumbers[1];
      discount = trailingNumbers[2];
      hasExpQtyCol = true;
    }

    candidates.push({
      billPage,
      date: '',
      treatment,
      rawText: line,
      explicitQty,
      unitRate,
      tariffAmount,
      discount,
      billedAmount,
      hasExplicitQtyColumn: hasExpQtyCol,
      hasUnitRateColumn: hasUnitRateFormat || unitRate > 0,
      sectionName: activeSection,
    });
  }

  return structureAndValidateExtractedRows({
    candidates,
    printedSectionTotals,
    rawPageTexts: [rawText],
    pageCount: 1,
    defaultDate,
    sourceLabel,
  });
}

