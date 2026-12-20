import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import {
  AuditClassification,
  AuditEntry,
  CghsRate,
  CghsSuggestedMatch,
  SystemConfig,
} from '../types/cghs';
import {
  normalizeBillDate,
  parseRawBillTextToStructured,
  separateInvestigationQuantity,
} from './billExtraction';
import {
  applyEntryClassification,
  BILL_ADJUSTMENT_CGHS_NAME,
  CLASSIFICATION_LABELS,
  computeEntryCeiling,
  computeEntryDeduction,
  computeEntryPayable,
  computeEntryPendingAmount,
  formatRupeesInWords,
  getAuditReconciliationReadiness,
  isEntryMedicineAllowed,
  resolveCghsOmReference,
  resolveEntryClassification,
  summarizeAuditEntries,
  syncMedicineEntryAmounts,
} from './medicineAudit';

export function inr(n: number | string | null | undefined): string {
  if (n === null || n === undefined || n === '' || isNaN(Number(n))) return '₹ 0.00';
  return (
    '₹ ' +
    Number(n).toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })
  );
}

export function formatRate(r: number | string | null | undefined): string {
  if (r === null || r === undefined || r === '') return '—';
  if (typeof r === 'string' && isNaN(parseFloat(r))) return r;
  return inr(parseFloat(String(r)));
}

export function computeWard(
  basicPay: number | string,
  config: Pick<SystemConfig, 'slab1' | 'slab2'>
): string | null {
  const bp = Number(basicPay);
  if (!bp || bp <= 0) return null;
  if (bp <= config.slab1) return 'GENERAL WARD';
  if (bp <= config.slab2) return 'SEMI PRIVATE WARD';
  return 'PRIVATE WARD';
}

export function calcCeiling(entry: AuditEntry): number | null {
  return computeEntryCeiling(entry);
}

export function calcPayable(entry: AuditEntry, ceiling: number | null): number | null {
  return computeEntryPayable(entry, ceiling);
}

export function calcDeduction(entry: AuditEntry, ceiling: number | null): number {
  return computeEntryDeduction(entry, ceiling);
}

const MEDICAL_SYNONYMS: Array<[RegExp, string[]]> = [
  [/\bcbc\b|\bcomplete\s*blood\s*count\b|\bhaemogram\b|\bhemogram\b/i, ['complete blood count', 'haemogram', 'hemogram', 'cbc']],
  [/\bkft\b|\brft\b|\bkidney\s*function\b|\brenal\s*function\b/i, ['kidney function test', 'renal function test', 'kft', 'rft']],
  [/\blft\b|\bliver\s*function\b/i, ['liver function test', 'lft']],
  [/\btft\b|\bthyroid\s*(?:profile|function|panel)\b|\bt3\s*t4\s*tsh\b/i, ['thyroid profile', 'thyroid function', 'tsh', 't3', 't4', 'tft']],
  [/\blipids?\b|\blipid\s*profile\b/i, ['lipid profile', 'serum cholesterol', 'triglyceride']],
  [/\bhba1c\b|\bglycosylated\b/i, ['hba1c', 'glycosylated haemoglobin', 'glycosylated hemoglobin']],
  [/\b(?:haemoglobin|hemoglobin)\b/i, ['haemoglobin', 'hemoglobin', 'hb']],
  [/\b(?:fbs|fasting\s*blood\s*(?:sugar|glucose))\b/i, ['blood sugar fasting', 'glucose fasting', 'fasting blood sugar', 'blood sugar']],
  [/\b(?:ppbs|post\s*prandial\s*blood\s*(?:sugar|glucose))\b/i, ['blood sugar post prandial', 'glucose post prandial', 'post prandial blood sugar', 'blood sugar']],
  [/\b(?:rbs|grbs|random\s*blood\s*(?:sugar|glucose)|capillary\s*blood\s*glucose|glucometer)\b/i, ['blood sugar random', 'random blood sugar', 'glucose random', 'grbs', 'rbs', 'glucometer', 'blood sugar', 'blood glucose']],
  [/\b(?:blood\s*sugar|blood\s*glucose)\b/i, ['blood sugar', 'blood glucose', 'random blood sugar', 'glucose fasting', 'glucose post prandial']],
  [/\becg\b|\be\.?c\.?g\.?\b|\belectrocardiogra/i, ['ecg', 'electrocardiogram', 'electrocardiography']],
  [/\b2d\s*echo\b|\becho\s*cardiogra|\bechocardiogra/i, ['echocardiography', '2d echo', 'echo']],
  [/\busg\b|\bultra\s*sound\b|\bsono\s*graphy\b/i, ['ultrasound', 'ultrasonography', 'sonography', 'usg']],
  [/\bx[\s-]*ray\b|\bxray\b|\bradiograph\b/i, ['x ray', 'xray', 'radiograph', 'x-ray']],
  [/\bncct\b|\bnon[\s-]*contrast\s*ct\b/i, ['ncct', 'non contrast ct', 'ct scan', 'ct head', 'ct brain']],
  [/\bcect\b|\bcontrast\s*ct\b/i, ['cect', 'contrast enhanced ct', 'ct scan']],
  [/\bhrct\b/i, ['hrct', 'high resolution ct', 'ct chest']],
  [/\bct\s*scan\b|\bcomputed\s*tomography\b/i, ['ct scan', 'computed tomography', 'ct']],
  [/\bmri\b|\bmagnetic\s*resonance\b/i, ['mri', 'magnetic resonance imaging']],
  [/\bcrp\b|\bc[\s-]*reactive\s*protein\b/i, ['crp', 'c reactive protein']],
  [/\besr\b|\berythrocyte\s*sedimentation\b/i, ['esr', 'erythrocyte sedimentation rate']],
  [/\bm\.?p\.?\b|\bmalaria\b|\bmalarial\s*parasite\b/i, ['malaria', 'malarial parasite', 'mp card', 'malaria antigen']],
  [/\bdengue\b|\bns1\b/i, ['dengue', 'ns1 antigen', 'dengue serology']],
  [/\bwidal\b|\btyphi\s*dot\b/i, ['widal', 'typhi dot', 'typhidot']],
  [/\babo\b|\bblood\s*group/i, ['blood group', 'abo grouping', 'rh typing']],
  [/\bpt[\s/]*inr\b|\bprothrombin\b/i, ['prothrombin time', 'pt inr', 'pt']],
  [/\babg\b|\barterial\s*blood\s*gas\b/i, ['abg', 'arterial blood gas']],
  [/\bviral\s*marker\b|\b(?:hiv|hbsag|hcv)\b/i, ['viral marker', 'hiv', 'hbsag', 'hcv', 'australia antigen']],
  [/\belectrolytes\b|\bna[\s/,]*k\b/i, ['serum electrolytes', 'electrolytes', 'sodium', 'potassium']],
  [/\bcreatinine\b/i, ['serum creatinine', 'creatinine']],
  [/\bbilirubin\b/i, ['serum bilirubin', 'bilirubin']],
  [/\burine\s*(?:r\/?m|r\/?e|routine|microscopy|examination)\b/i, ['urine routine', 'urine microscopy', 'urine examination']],
  [/\bculture\s*(?:&|and)?\s*sensitivity\b|\bc\/?s\b/i, ['culture and sensitivity', 'culture sensitivity']],
  [/\bhistopath|\bbiopsy\b/i, ['histopathology', 'biopsy']],
  [/\b(?:hemo|haemo)?dialysis\b/i, ['haemodialysis', 'hemodialysis', 'dialysis']],
  [/\bblood\s*transfusion\b|\bprbc\b|\bpacked\s*cell/i, ['blood transfusion', 'packed red blood cells']],
  [/\bicu\b|\bintensive\s*care\b|\bnicu\b|\bpicu\b/i, ['icu', 'intensive care', 'icu charges', 'icu bed']],
  [/\b(?:bed\s*(?:charges?|rent)|room\s*(?:charges?|rent)|ward\s*(?:charges?|rent)|general\s*ward|semi[\s-]*private\s*ward|private\s*ward)\b/i, ['room rent', 'ward charges', 'bed charges', 'general ward', 'semi private ward', 'private ward']],
  [/\b(?:doctor|consultant|specialist|physician|surgeon)\s*(?:visit|consultation|fee|charges?)\b|\bopd\s*(?:consultation|visit|charges?)\b/i, ['consultation', 'doctor visit', 'specialist visit', 'visit charges', 'opd consultation']],
  [/\bnursing\b/i, ['nursing charges', 'nursing care', 'nursing']],
  [/\bdressing\b/i, ['dressing', 'wound dressing']],
  [/\bnebuli[sz]ation\b/i, ['nebulization', 'nebulisation']],
  [/\boxygen\b|\bo2\s*charges?\b/i, ['oxygen', 'oxygen administration', 'oxygen charges']],
  [/\bphysiotherap/i, ['physiotherapy']],
  [/\btroponin\b/i, ['troponin', 'troponin i', 'troponin t']],
  [/\bd[\s-]*dimer\b/i, ['d dimer', 'd-dimer']],
  [/\bferritin\b/i, ['serum ferritin', 'ferritin']],
  [/\bvitamin\s*d\b|\b25[\s-]*oh\b/i, ['vitamin d', '25 oh vitamin d']],
  [/\bvitamin\s*b[\s-]*12\b/i, ['vitamin b12', 'b12']],
];

const BILL_NOISE_STOPWORDS = new Set([
  'charge',
  'charges',
  'fee',
  'fees',
  'cost',
  'bill',
  'billing',
  'amount',
  'rate',
  'rs',
  'inr',
  'per',
  'day',
  'days',
  'nos',
  'no',
  'qty',
  'unit',
  'units',
  'item',
  'service',
  'services',
  'hospital',
  'dept',
  'department',
  'lab',
  'pathology',
  'radiology',
  'investigation',
  'investigations',
  'procedure',
  'procedures',
  'test',
  'tests',
  'testing',
  'misc',
  'miscellaneous',
  'with',
  'for',
  'and',
  'the',
  'of',
  'in',
  'on',
  'to',
  'by',
  'at',
]);

const IRRELEVANT_EXACT_OR_PREFIX_RE =
  /^(?:(?:s\.?\s*no|sr\.?\s*no|sr\.?\s*#|serial\s*no|particulars|description|service\s*name|item\s*name|item\s*description|procedure\s*name|hsn\s*\/?\s*sac|qty|quantity|unit\s*rate|rate|amount|net\s*amount|gross\s*amount|sub[\s-]*total|subtotal|grand\s*total|gross\s*total|net\s*total|bill\s*total|total\s*(?:bill|amount|charges?|payable|claim(?:ed)?|due|discount|tax|gst|value|quantity|qty)?|net\s*(?:bill\s*)?payable|amount\s*payable|total\s*payable|balance\s*(?:due|payable|amount)?|amount\s*paid|total\s*paid|paid\s*amount|advance\s*(?:paid|received|adjusted)?|deposit\s*(?:paid|received)?|refund\s*(?:amount)?|less\s*[:\-]?\s*discount|discount\s*(?:allowed|given|amount|total)?|co[\s-]*pay(?:ment)?|patient\s*(?:share|liability|payable)|round(?:ing)?\s*off|taxable\s*(?:value|amount)|vat|service\s*tax|amount\s*in\s*words|rupees\s+.+\s+only|authorized\s*signatory|authorised\s*signatory|for\s+hospital|cashier\s*signature|patient\s*signature|thank\s*you|thanks\s*for\s*visiting|page\s+\d+\s+of\s+\d+|printed\s*(?:on|by|date))\b|(?:c|s|i|ut)?gst\b(?:\s*[@:\-]|\s*\d|\s*(?:amount|total)\b|\s*$)|e\.?\s*&?\s*o\.?\s*e\.?(?:\b|$))/i;

const IRRELEVANT_METADATA_RE =
  /\b(?:gstin|gst\s*no|pan\s*(?:no|number)|tan\s*(?:no|number)|cin\s*(?:no|number)|uhid|mr\s*no|mrn|ipd\s*(?:no|number|id)|opd\s*(?:no|number|id)|reg(?:istration)?\s*no|bill\s*(?:no|number)|invoice\s*(?:no|number)|receipt\s*(?:no|number)|voucher\s*no|d\.?o\.?a|d\.?o\.?d|admission\s*date|discharge\s*date|date\s*of\s*admission|date\s*of\s*discharge|patient\s*name|guardian\s*name|father\s*name|husband\s*name|pin\s*code|pincode|helpline|toll\s*free|nabh\s*accredited|iso\s*\d{4})\b|\b(?:age\s*[:/]\s*\d+|(?:sex|gender)\s*[:/]|(?:bed|room|ward)\s*no\.?\s*[:\-]|(?:phone|mobile|tel)\s*(?:no\.?)?\s*[:\-]|e-?mail\s*[:\-]|www\.|https?:\/\/)/i;

const SECTION_HEADING_ONLY_RE =
  /^(?:pharmacy|medicines?|drugs?|consumables?|implants?|disposables?|pathology|biochemistry|haematology|hematology|microbiology|serology|radiology|imaging|diagnostics?|investigations?|room\s*charges?|bed\s*charges?|ward\s*charges?|doctor\s*charges?|consultation\s*charges?|OT\s*charges?|operation\s*theatre|surgery\s*charges?|nursing\s*charges?|other\s*charges?|miscellaneous|summary|bill\s*summary|breakup|details)$/i;

/**
 * Returns true if a parsed OCR/text line is header/footer/tax/total/metadata noise
 * rather than an actual medical bill charge item.
 * Carefully preserves real medical line items like "Total Bilirubin" or "Total Hip Replacement".
 */
export function isIrrelevantBillLine(raw: string): boolean {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text || text.length < 2) return true;
  if (/^[\d\W_]+$/.test(text)) return true;

  // Preserve clinical tests/procedures that legitimately start with "Total ..."
  if (
    /^total\s+(?:bilirubin|protein|cholesterol|triglyceride|thyroxine|t3|t4|psa|ige|iga|igg|igm|ldh|cpk|calcium|iron|tibc|count|leukocyte|leucocyte|wbc|rbc|platelet|hip|knee|joint|abdominal|parenteral|body)/i.test(
      text
    )
  ) {
    return false;
  }

  if (IRRELEVANT_EXACT_OR_PREFIX_RE.test(text)) return true;
  if (IRRELEVANT_METADATA_RE.test(text)) return true;
  if (SECTION_HEADING_ONLY_RE.test(text)) return true;
  if (/\b(?:sub[\s-]*total|grand\s*total|net\s*payable|amount\s*in\s*words|balance\s*due|round\s*off)\b/i.test(text)) {
    return true;
  }
  return false;
}

function normalizeTreatmentText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\(\s*\d{1,2}[-/]\d{1,2}[-/]\d{2,4}[^)]*\)/g, ' ')
    .replace(/\b\d{1,2}[-/]\d{1,2}[-/]\d{2,4}\b/g, ' ')
    .replace(/[–—-]\s*dr\.?\s+[a-z.\s]+$/i, ' ')
    .replace(/@\s*(?:rs\.?|₹)?\s*[\d,]+(?:\.\d+)?\s*(?:\/\s*\w+)?/gi, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeMeaningfulWords(norm: string): string[] {
  return norm
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && !BILL_NOISE_STOPWORDS.has(w));
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasWordBoundaryPhrase(haystack: string, phrase: string): boolean {
  if (!haystack || !phrase) return false;
  const re = new RegExp(`(?:^|\\s)${escapeRegExp(phrase)}(?:$|\\s)`, 'i');
  return re.test(haystack);
}

function editDistanceBounded(a: string, b: string, maxDist = 2): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  const dp = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) dp[j] = j;
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    let rowMin = dp[0];
    for (let j = 1; j <= b.length; j++) {
      const temp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = temp;
      if (dp[j] < rowMin) rowMin = dp[j];
    }
    if (rowMin > maxDist) return maxDist + 1;
  }
  return dp[b.length];
}

function normalizeClassificationValue(v: string): string {
  return String(v || '')
    .toUpperCase()
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface CghsRankedMatch {
  rate: CghsRate;
  score: number;
  exact: boolean;
  isGenericAmbiguous: boolean;
}

const ADMIN_NON_ADMISSIBLE_PRE_MATCH_RE =
  /\b(?:(?:ward|ipd|opd|hospital|patient|file|medical)?\s*registration\s*(?:charges?|fee)?|admission\s*(?:charges?|fee)|file\s*(?:charges?|fee)|mrd\s*(?:charges?|fee)|medical\s*record(?:s)?\s*(?:charges?|fee)|documentation\s*(?:charges?|fee)|service\s*charges?|administrative\s*(?:charges?|fee)|reimbursement\s*certific(?:ate)?|medical\s*certific(?:ate)?|certificate\s*fee|duplicate\s*bill|folder\s*(?:charges?|fee)|smart\s*card|id\s*card|biomedical\s*waste|attendant\s*(?:food|meal|charges?)|guest\s*meal|cafeteria|mineral\s*water|toiletries)\b/i;

const BILL_ADJUSTMENT_PRE_MATCH_RE =
  /\b(rupee\s+adjustment|dis\.?\s*bi\b|round(?:ing)?\s*off|bill\s+adjustment|discount\s+adjustment|credit\s+adjustment|debit\s+adjustment|rebate|waiver|concession\s+adj|hospital\s+discount|overall\s+discount|less\s*discount)\b/i;

function isNonAdmissibleAdminRow(treatment: string): boolean {
  const t = String(treatment || '').trim();
  if (!t) return false;
  if (ADMIN_NON_ADMISSIBLE_PRE_MATCH_RE.test(t)) return true;
  if (/\bregistration\b/i.test(t) && !/\b(?:ecg|x[-\s]?ray|ct|mri)\b/i.test(t)) return true;
  return false;
}

export function getRankedCghsMatches(
  master: CghsRate[],
  treatment: string,
  tier: string,
  facility: string,
  ward: string,
  limit = 6
): CghsRankedMatch[] {
  if (!treatment || master.length === 0) return [];
  // Never match administrative / registration rows (e.g., "Ward Registration Charges") to room rent or clinical rates
  if (isNonAdmissibleAdminRow(treatment) || BILL_ADJUSTMENT_PRE_MATCH_RE.test(treatment)) {
    return [];
  }
  const baseQuery = separateInvestigationQuantity(treatment).baseTreatment || treatment;
  const rawLower = baseQuery.toLowerCase().trim();
  const cleaned = normalizeTreatmentText(baseQuery);
  if (!cleaned) return [];

  const targetTier = normalizeClassificationValue(tier);
  const targetFacility = normalizeClassificationValue(facility);
  const targetWard = normalizeClassificationValue(ward);

  const exactPool = master.filter(
    (r) => r.tier === tier && r.facility === facility && r.ward === ward
  );
  const pool =
    exactPool.length > 0
      ? exactPool
      : master.filter(
          (r) =>
            normalizeClassificationValue(r.tier) === targetTier &&
            normalizeClassificationValue(r.facility) === targetFacility &&
            normalizeClassificationValue(r.ward) === targetWard
        );
  if (pool.length === 0) return [];

  // 1. Exact text match
  const exact = pool.find(
    (r) =>
      r.procedure_name.toLowerCase().trim() === rawLower ||
      normalizeTreatmentText(r.procedure_name) === cleaned
  );
  if (exact) {
    return [{ rate: exact, score: 100, exact: true, isGenericAmbiguous: false }];
  }

  const queryCoreTokens = tokenizeMeaningfulWords(cleaned);
  const queryCoreStr = queryCoreTokens.join(' ');
  if (queryCoreTokens.length === 0) return [];

  // Build synonym expansion phrases for this treatment (with 1-edit OCR-typo fallback for >=6 char words)
  const synonymPhrases: string[] = [];
  for (const [pattern, expansions] of MEDICAL_SYNONYMS) {
    if (pattern.test(rawLower) || pattern.test(cleaned)) {
      synonymPhrases.push(...expansions);
    }
  }
  if (synonymPhrases.length === 0 && queryCoreTokens.some((qt) => qt.length >= 6)) {
    for (const [, expansions] of MEDICAL_SYNONYMS) {
      const hit = expansions.some((exp) => {
        const expTokens = tokenizeMeaningfulWords(normalizeTreatmentText(exp));
        if (expTokens.length === 0) return false;
        return (
          expTokens.length <= queryCoreTokens.length + 1 &&
          expTokens.every((ew) =>
            ew.length >= 4 &&
            queryCoreTokens.some((qt) => editDistanceBounded(qt, ew, ew.length >= 6 ? 1 : 0) <= (ew.length >= 6 ? 1 : 0))
          )
        );
      });
      if (hit) {
        synonymPhrases.push(...expansions);
      }
    }
  }
  const synonymTokens = new Set<string>(
    synonymPhrases.flatMap((p) => tokenizeMeaningfulWords(normalizeTreatmentText(p)))
  );

  // Guard against overly broad hospital fee prefixes matching specific surgeries/rates
  const GENERIC_UNSPECIFIED_TERMS = new Set([
    'anaesthesia',
    'anesthesia',
    'surgery',
    'surgical',
    'operation',
    'prof',
    'professional',
    'consultation',
    'visit',
    'implant',
    'consumables',
    'consumable',
    'medicine',
    'medicines',
    'injection',
    'procedure',
    'package',
    'room',
    'ward',
    'bed',
    'icu',
  ]);

  const ranked: CghsRankedMatch[] = [];

  for (const r of pool) {
    const pNorm = normalizeTreatmentText(r.procedure_name);
    if (!pNorm) continue;
    const pCoreTokens = tokenizeMeaningfulWords(pNorm);
    const pCoreStr = pCoreTokens.join(' ');

    if (queryCoreStr && pCoreStr === queryCoreStr) {
      return [{ rate: r, score: 99, exact: true, isGenericAmbiguous: false }];
    }

    let score = 0;

    // Word-boundary whole-phrase containment (never raw mid-word substring!)
    if (queryCoreStr.length >= 2 && hasWordBoundaryPhrase(pNorm, queryCoreStr)) {
      const lengthRatio =
        Math.min(queryCoreStr.length, pNorm.length) / Math.max(queryCoreStr.length, pNorm.length);
      score = Math.max(score, 70 + lengthRatio * 25);
    }
    if (pCoreStr.length >= 3 && hasWordBoundaryPhrase(cleaned, pCoreStr)) {
      const lengthRatio =
        Math.min(cleaned.length, pCoreStr.length) / Math.max(cleaned.length, pCoreStr.length);
      score = Math.max(score, 68 + lengthRatio * 25);
    }

    // Synonym phrase word-boundary match
    for (const syn of synonymPhrases) {
      const synNorm = normalizeTreatmentText(syn);
      if (!synNorm) continue;
      if (pNorm === synNorm || pCoreStr === synNorm) {
        score = Math.max(score, 88);
      } else if (hasWordBoundaryPhrase(pNorm, synNorm)) {
        const extraPenalty =
          Math.max(0, pCoreTokens.length - tokenizeMeaningfulWords(synNorm).length) * 3;
        score = Math.max(score, 76 - Math.min(18, extraPenalty));
      }
    }

    // Token-level overlap + OCR typo fuzzy similarity
    if (queryCoreTokens.length > 0 && pCoreTokens.length > 0) {
      let matchedQueryWeight = 0;
      let totalQueryWeight = 0;

      for (const qt of queryCoreTokens) {
        const weight = qt.length >= 4 ? 1.2 : 1;
        totalQueryWeight += weight;

        if (pCoreTokens.includes(qt)) {
          matchedQueryWeight += weight;
        } else if (qt.length >= 5) {
          const maxEdits = qt.length >= 8 ? 2 : 1;
          const fuzzyHit = pCoreTokens.some(
            (pt) => editDistanceBounded(qt, pt, maxEdits) <= maxEdits
          );
          if (fuzzyHit) {
            matchedQueryWeight += weight * 0.85;
          }
        }
      }

      let synTokenMatches = 0;
      for (const pt of pCoreTokens) {
        if (synonymTokens.has(pt)) synTokenMatches += 1;
      }

      const queryRecall = totalQueryWeight > 0 ? matchedQueryWeight / totalQueryWeight : 0;
      const procPrecision =
        pCoreTokens.filter((pt) => queryCoreTokens.includes(pt) || synonymTokens.has(pt)).length /
        pCoreTokens.length;

      const tokenScore =
        queryRecall * 52 + procPrecision * 28 + Math.min(10, synTokenMatches * 4);

      const strongSingleToken =
        queryCoreTokens.length === 1 &&
        pCoreTokens.length <= 2 &&
        (matchedQueryWeight >= 0.85 || synTokenMatches >= 1);
      const multiTokenMatch =
        matchedQueryWeight >= 1.8 && queryRecall >= 0.5 && procPrecision >= 0.34;
      const synonymDrivenMatch =
        synTokenMatches >= 2 || (synTokenMatches >= 1 && procPrecision >= 0.5);

      if (strongSingleToken || multiTokenMatch || synonymDrivenMatch) {
        score = Math.max(score, tokenScore);
      }
    }

    if (score >= 44) {
      const uncoveredExtraTokens = pCoreTokens.filter(
        (pt) => !queryCoreTokens.includes(pt) && !synonymTokens.has(pt)
      ).length;
      const hasExtraClinicalSpecifiers =
        queryCoreTokens.length === 1 &&
        pCoreTokens.length > queryCoreTokens.length &&
        (GENERIC_UNSPECIFIED_TERMS.has(queryCoreTokens[0]) || uncoveredExtraTokens >= 2);
      ranked.push({
        rate: r,
        score,
        exact: false,
        isGenericAmbiguous: hasExtraClinicalSpecifiers,
      });
    }
  }

  ranked.sort((a, b) => b.score - a.score);
  return ranked.slice(0, limit);
}

export function findBestCghsMatch(
  master: CghsRate[],
  treatment: string,
  tier: string,
  facility: string,
  ward: string
): CghsRate | null {
  const ranked = getRankedCghsMatches(master, treatment, tier, facility, ward, 4);
  if (ranked.length === 0) return null;
  const top = ranked[0];
  if (top.exact) return top.rate;
  if (top.isGenericAmbiguous) return null;
  if (top.score < 54) return null;
  // Require clear separation when competing DB rates differ
  if (
    ranked.length >= 2 &&
    ranked[1].score >= top.score - 4 &&
    String(ranked[1].rate.rate) !== String(top.rate.rate)
  ) {
    return null;
  }
  return top.rate;
}

const QTY_UNIT_RE =
  /^(\d+(?:\.\d+)?)\s*(?:days?|nos?|tabs?|caps?|units?|hrs?|hours?|vials?|amps?|ampoules?|bottles?|strips?|pcs?|pieces?|sessions?|visits?|kits?|sets?|tests?)?$/i;

function parseCleanNumberToken(raw: string): number | null {
  const cleaned = String(raw || '')
    .replace(/[₹Rs.\s/-]/gi, '')
    .replace(/,/g, '');
  if (!/^\d+(?:\.\d{1,2})?$/.test(cleaned)) return null;
  const val = parseFloat(cleaned);
  return Number.isFinite(val) ? val : null;
}

export function parsePastedBillText(rawText: string): AuditEntry[] {
  return parseRawBillTextToStructured(rawText, {
    defaultDate: '',
    billPage: 1,
    sourceLabel: 'Parsed from pasted bill',
  }).medicalEntries;
}

function isIncompleteOrCorruptedDescription(treatment: string): boolean {
  const cleaned = normalizeTreatmentText(treatment);
  if (!cleaned || cleaned.length <= 2) return true;
  if (/^(?:charges?|fees?|amount|particulars|service|services|hospital|total|bill|item)$/i.test(cleaned)) {
    return true;
  }
  const core = tokenizeMeaningfulWords(cleaned);
  return core.length === 0 && !/^(?:ct|hb|usg|mri|ecg|ekg|opd|ipd|icu|grbs|rbs|fbs|cbc|lft|kft)$/i.test(cleaned);
}

function canonicalInvestigationKey(treatment: string): string {
  const { baseTreatment } = separateInvestigationQuantity(treatment);
  return normalizeTreatmentText(baseTreatment || treatment);
}

export function matchEntriesWithMaster(
  entries: AuditEntry[],
  master: CghsRate[],
  tier: string,
  facility: string,
  ward: string
): AuditEntry[] {
  const firstPass = entries.map((entry, idx) => {
    const optionalLegacyDate = entry.date ? normalizeBillDate(entry.date, '') : '';
    const cls = resolveEntryClassification(entry);

    // 1. Preserve manual decisions and bill adjustments across re-matching
    if (cls === 'MEDICINE' || cls === 'VACCINE' || cls === 'CONSUMABLE') {
      return syncMedicineEntryAmounts({
        ...entry,
        srNo: idx + 1,
        date: optionalLegacyDate,
        dateMissing: false,
      });
    }
    if (cls === 'INCLUDED_IN_PACKAGE' || cls === 'NON_ADMISSIBLE') {
      return {
        ...entry,
        srNo: idx + 1,
        date: optionalLegacyDate,
        dateMissing: false,
        cghsCode: 'N/A',
        cghsRate: 0,
      };
    }
    if (
      cls === 'BILL_ADJUSTMENT' ||
      Number(entry.billedAmount) < 0 ||
      BILL_ADJUSTMENT_PRE_MATCH_RE.test(entry.treatment)
    ) {
      return {
        ...entry,
        srNo: idx + 1,
        date: optionalLegacyDate,
        dateMissing: false,
        classification: 'BILL_ADJUSTMENT' as AuditClassification,
        cghsCode: 'N/A',
        cghsName: BILL_ADJUSTMENT_CGHS_NAME,
        cghsRate: 'N/A',
        status: 'Bill Adjustment' as const,
        chargeNature: 'billing_adjustment' as const,
        confidence: 'Bill Adjustment',
        ocrUncertain: false,
        manuallyConfirmed: true,
        remarks: entry.remarks || 'Hospital bill adjustment / discount',
      };
    }

    // 2. Administrative / registration charges (e.g. "Ward Registration Charges") MUST NEVER match CGHS Room Rent
    if (isNonAdmissibleAdminRow(entry.treatment) && !entry.manuallyConfirmed) {
      return applyEntryClassification(
        {
          ...entry,
          srNo: idx + 1,
          date: optionalLegacyDate,
          dateMissing: false,
          chargeNature: 'administrative',
        },
        'NON_ADMISSIBLE',
        entry.medicine_approved_by || 'System Rule',
        'Administrative / registration charge — non-admissible under CGHS rules'
      );
    }

    // Also normalize investigation quantity suffixes like GRBS-2 / GRBS-7 / GRBS-4 if qty was 1
    const sepInv = separateInvestigationQuantity(entry.treatment);
    const effectiveQty =
      sepInv.extractedQty !== null && (!entry.qty || entry.qty === 1)
        ? sepInv.extractedQty
        : Number(entry.qty) || 1;
    const effectiveBilledRate =
      effectiveQty > 0 && entry.billedAmount > 0
        ? Math.round((entry.billedAmount / effectiveQty) * 100) / 100
        : entry.billedRate;

    const workingEntry: AuditEntry = {
      ...entry,
      srNo: idx + 1,
      date: optionalLegacyDate,
      dateMissing: false,
      rawTreatment: entry.rawTreatment || entry.treatment,
      qty: effectiveQty,
      billedRate: effectiveBilledRate,
    };

    // 3. Stage 1 Validation Gate: Never auto-apply CGHS ceiling/payables on unverified low-confidence OCR
    if (workingEntry.ocrUncertain && !workingEntry.manuallyConfirmed) {
      return {
        ...workingEntry,
        classification: 'MANUAL_VERIFICATION' as AuditClassification,
        cghsCode: '',
        cghsName: '',
        cghsRate: null,
        suggestedMatches: undefined,
        confidence: workingEntry.ocrConfidence ? `OCR ${workingEntry.ocrConfidence}% (Verify)` : 'Verify OCR',
        status: 'Pending' as const,
        reviewReason: workingEntry.reviewReason || 'Stage 1 OCR verification required before CGHS matching',
        remarks: `Stage 1 review required: ${workingEntry.reviewReason || 'Verify extracted text/qty/amount'}`,
      };
    }

    if (isIncompleteOrCorruptedDescription(workingEntry.treatment) && !workingEntry.manuallyConfirmed) {
      return {
        ...workingEntry,
        classification: 'MANUAL_VERIFICATION' as AuditClassification,
        cghsCode: '',
        cghsName: '',
        cghsRate: null,
        suggestedMatches: undefined,
        confidence: 'Verify OCR',
        ocrUncertain: true,
        status: 'Pending' as const,
        reviewReason: 'Incomplete or generic treatment description — verify original bill line',
        remarks: 'Incomplete description — manual verification required',
      };
    }

    const baseTreatmentQuery = sepInv.baseTreatment || workingEntry.treatment;
    const ranked = getRankedCghsMatches(master, baseTreatmentQuery, tier, facility, ward, 5);
    const suggestions: CghsSuggestedMatch[] = ranked.map((r) => ({
      cghsCode: r.rate.cghs_code,
      cghsName: r.rate.procedure_name,
      cghsRate: r.rate.rate,
      speciality: r.rate.speciality_classification,
      confidence: `${Math.round(r.score)}%`,
      reason: r.isGenericAmbiguous
        ? 'Generic/unspecified bill description matches specific CGHS procedures'
        : undefined,
    }));

    const top = ranked[0];
    const hasCompetingRates =
      ranked.length >= 2 &&
      ranked[1].score >= top.score - 4 &&
      String(ranked[1].rate.rate) !== String(top.rate.rate);

    const canAutoConfirm =
      top &&
      (top.exact ||
        (!top.isGenericAmbiguous &&
          !hasCompetingRates &&
          top.score >= 62 &&
          !(tokenizeMeaningfulWords(normalizeTreatmentText(baseTreatmentQuery)).length <= 1 &&
            ranked.length > 1 &&
            new Set(ranked.map((r) => String(r.rate.rate))).size > 1 &&
            !top.exact &&
            top.score < 85)));

    if (canAutoConfirm) {
      const match = top.rate;
      const normQuery = normalizeTreatmentText(baseTreatmentQuery);
      const normMatch = normalizeTreatmentText(match.procedure_name);
      const exactOrCore =
        normQuery === normMatch ||
        tokenizeMeaningfulWords(normQuery).join(' ') === tokenizeMeaningfulWords(normMatch).join(' ');
      const isUnlisted =
        typeof match.rate === 'string' && match.rate.toLowerCase().includes('unlisted');
      return {
        ...workingEntry,
        classification: isUnlisted ? ('MANUAL_VERIFICATION' as AuditClassification) : ('CGHS_PROCEDURE' as AuditClassification),
        cghsCode: match.cghs_code,
        cghsName: match.procedure_name,
        cghsRate: match.rate,
        speciality: match.speciality_classification,
        suggestedMatches: suggestions.length > 1 ? suggestions : undefined,
        confidence: exactOrCore ? 'High' : 'Medium',
        status: isUnlisted ? ('Unlisted' as const) : ('Matched' as const),
        remarks: `Matched: ${match.procedure_name}`,
      };
    }

    if (ranked.length > 0) {
      const reason = top.isGenericAmbiguous
        ? `Generic/unspecified term ("${workingEntry.treatment}") — select exact CGHS procedure`
        : hasCompetingRates
          ? `Multiple CGHS rates match ("${workingEntry.treatment}") — manual selection required`
          : `Low CGHS match confidence (${Math.round(top.score)}%) — verify before applying rate`;
      return {
        ...workingEntry,
        classification: 'MANUAL_VERIFICATION' as AuditClassification,
        cghsCode: '',
        cghsName: '',
        cghsRate: null,
        suggestedMatches: suggestions,
        confidence: 'Manual Review',
        status: 'Pending' as const,
        reviewReason: reason,
        remarks: reason,
      };
    }

    return {
      ...workingEntry,
      classification: 'MANUAL_VERIFICATION' as AuditClassification,
      cghsCode: '',
      cghsName: '',
      cghsRate: null,
      suggestedMatches: undefined,
      confidence: 'None',
      status: 'Not Found' as const,
      remarks: 'CGHS CODE NOT FOUND - Manual verification required',
    };
  });

  // 4. Same-Investigation Consistency Pass:
  // Ensure identical base investigations on the same claim (e.g. GRBS-2, GRBS-7, GRBS-4)
  // always receive the exact same verified CGHS code, procedure name, and unit rate.
  const canonicalMatchMap = new Map<
    string,
    { cghsCode: string; cghsName: string; cghsRate: number | string | null; speciality?: string; confidence: string }
  >();

  for (const row of firstPass) {
    if (row.status !== 'Matched' || !row.cghsCode || row.cghsCode === 'N/A') continue;
    const key = canonicalInvestigationKey(row.treatment);
    if (!key) continue;
    const existing = canonicalMatchMap.get(key);
    if (!existing || (row.confidence === 'High' && existing.confidence !== 'High')) {
      canonicalMatchMap.set(key, {
        cghsCode: row.cghsCode,
        cghsName: row.cghsName,
        cghsRate: row.cghsRate,
        speciality: row.speciality,
        confidence: row.confidence,
      });
    }
  }

  return firstPass.map((row) => {
    const cls = resolveEntryClassification(row);
    if (cls !== 'CGHS_PROCEDURE' && cls !== 'MANUAL_VERIFICATION') return row;
    if (row.manuallyConfirmed) return row;
    const key = canonicalInvestigationKey(row.treatment);
    const canonical = canonicalMatchMap.get(key);
    if (!canonical) return row;
    if (
      row.status === 'Matched' &&
      row.cghsCode === canonical.cghsCode &&
      String(row.cghsRate) === String(canonical.cghsRate)
    ) {
      return row;
    }
    return {
      ...row,
      classification: 'CGHS_PROCEDURE' as AuditClassification,
      cghsCode: canonical.cghsCode,
      cghsName: canonical.cghsName,
      cghsRate: canonical.cghsRate,
      speciality: canonical.speciality,
      confidence: canonical.confidence,
      status: 'Matched' as const,
      reviewReason: undefined,
      remarks: `Matched: ${canonical.cghsName}`,
    };
  });
}

export function generateDemoEntries(): AuditEntry[] {
  // Ordered strictly in typical top-to-bottom hospital bill serial order for cross-checking
  const demo = [
    { treatment: 'Consultation - Medicine', qty: 1, billedAmount: 800 },
    { treatment: 'Bed Charges - General Ward', qty: 3, billedAmount: 4500 },
    { treatment: 'Nursing Charges - General', qty: 1, billedAmount: 1500 },
    { treatment: 'Complete Blood Count (CBC)', qty: 1, billedAmount: 450 },
    { treatment: 'Blood Sugar Fasting', qty: 1, billedAmount: 180 },
    { treatment: 'Liver Function Test', qty: 1, billedAmount: 950 },
    { treatment: 'Kidney Function Test', qty: 1, billedAmount: 850 },
    { treatment: 'Thyroid Profile (T3 T4 TSH)', qty: 1, billedAmount: 750 },
    { treatment: 'Urine Routine & Microscopy', qty: 1, billedAmount: 250 },
    { treatment: 'X-Ray Chest PA View', qty: 1, billedAmount: 650 },
    { treatment: 'ECG', qty: 1, billedAmount: 350 },
    { treatment: 'Ultrasound Whole Abdomen', qty: 1, billedAmount: 1800 },
    { treatment: 'IV Normal Saline 500ml', qty: 3, billedAmount: 240 },
    { treatment: 'Injection Vomikind 4mg', qty: 2, billedAmount: 280 },
    { treatment: 'Paracetamol 500mg Tablet', qty: 20, billedAmount: 120 },
    { treatment: 'Amoxicillin 500mg Capsule', qty: 15, billedAmount: 225 },
    { treatment: 'Pantoprazole 40mg Tablet', qty: 10, billedAmount: 180 },
    { treatment: 'Dressing - Minor', qty: 2, billedAmount: 400 },
    { treatment: 'Nebulization', qty: 3, billedAmount: 450 },
    { treatment: 'Oxygen Administration', qty: 2, billedAmount: 600 },
  ];
  return demo.map((d, i) => ({
    srNo: i + 1,
    billPage: 1,
    date: '',
    treatment: d.treatment,
    cghsName: '',
    qty: d.qty,
    billedRate: d.billedAmount / d.qty,
    billedAmount: d.billedAmount,
    discount: 0,
    cghsCode: '',
    cghsRate: null,
    confidence: '',
    status: 'Pending',
    remarks: 'Demo entry (serial bill order)',
  }));
}

function sanitizeExcelCellText(value: unknown): string {
  const s = String(value ?? '');
  if (!s) return '';
  const trimmedStart = s.trimStart();
  if (/^[=+\-@\t\r]/.test(trimmedStart)) {
    return `'${s}`;
  }
  return s;
}

export function exportAuditExcel(
  entries: AuditEntry[],
  meta: {
    empName: string;
    hospital: string;
    ward: string;
    billRef: string;
    auditedBy: string;
  } & Partial<ExportBillPdfMeta>
): void {
  const sheet1 = entries.map((e, i) => {
    const cls = resolveEntryClassification(e);
    const isMed = isEntryMedicineAllowed(e);
    const c = calcCeiling(e);
    const p = calcPayable(e, c);
    const d = calcDeduction(e, c);
    const pend = computeEntryPendingAmount(e);
    return {
      'Sr. No.': i + 1,
      'Test / Treatment / Medicine Description': sanitizeExcelCellText(e.rawTreatment || e.treatment),
      'Verified CGHS Procedure': sanitizeExcelCellText(e.cghsName || CLASSIFICATION_LABELS[cls]),
      Classification: CLASSIFICATION_LABELS[cls],
      Qty: e.qty,
      'Billed Rate': e.billedRate,
      'Billed Amount': e.billedAmount,
      'CGHS Code': sanitizeExcelCellText(cls !== 'CGHS_PROCEDURE' ? 'N/A' : e.cghsCode || ''),
      'CGHS Unit Rate':
        cls !== 'CGHS_PROCEDURE'
          ? 'N/A'
          : typeof e.cghsRate === 'number'
            ? e.cghsRate
            : sanitizeExcelCellText(e.cghsRate ?? ''),
      'Total Ceiling': c !== null ? c : '',
      Deduction: d,
      'Payable Amount': p !== null ? p : '',
      'Pending Amount': pend,
      Status: sanitizeExcelCellText(e.status),
      'Scrutiny Remarks': sanitizeExcelCellText(e.medicine_approval_remarks || e.reviewReason || e.remarks || ''),
      'Approved / Checked By': sanitizeExcelCellText(e.medicine_approved_by || meta.auditedBy || ''),
      'Approved Timestamp': sanitizeExcelCellText(
        e.medicine_approved_at ? new Date(e.medicine_approved_at).toLocaleString('en-IN') : ''
      ),
      'Medicine Allowed': isMed ? 'Yes' : 'No',
    };
  });

  const totals = summarizeAuditEntries(entries);

  const sheet2 = [
    { Field: 'Employee Name', Value: sanitizeExcelCellText(meta.empName) },
    { Field: 'Hospital', Value: sanitizeExcelCellText(meta.hospital) },
    { Field: 'Treatment Period', Value: sanitizeExcelCellText(meta.treatmentPeriod || 'Not Verified') },
    { Field: 'Ward Entitlement', Value: sanitizeExcelCellText(meta.ward) },
    { Field: 'Total Entries', Value: entries.length },
    { Field: 'Total Billed Amount (Gross)', Value: totals.grossBilled.toFixed(2) },
    { Field: 'Bill Adjustments', Value: totals.billAdjustments.toFixed(2) },
    { Field: 'Net Billed Amount', Value: totals.netBilled.toFixed(2) },
    { Field: 'CGHS Rate Admissible Amount', Value: totals.cghsMatchedAmount.toFixed(2) },
    { Field: 'Medicine / Vaccine Allowed Amount', Value: totals.medicineAllowedAmount.toFixed(2) },
    { Field: 'Consumables Allowed Amount', Value: totals.consumablesAllowedAmount.toFixed(2) },
    { Field: 'CGHS Ceiling Deduction', Value: totals.cghsCeilingDeduction.toFixed(2) },
    { Field: 'Non-Admissible Amount', Value: totals.nonAdmissibleAmount.toFixed(2) },
    { Field: 'Amount Included in Package', Value: totals.includedInPackageAmount.toFixed(2) },
    { Field: 'Pending Verification Amount', Value: totals.pendingVerificationAmount.toFixed(2) },
    { Field: 'Total Deduction Amount', Value: totals.deduction.toFixed(2) },
    { Field: 'Final Admissible Amount', Value: totals.payable.toFixed(2) },
    { Field: 'Amount in Words', Value: formatRupeesInWords(totals.payable) },
    { Field: 'Reconciliation Difference', Value: totals.unreconciledDifference.toFixed(2) },
    { Field: 'Generated Date', Value: new Date().toLocaleString('en-IN') },
    { Field: 'Checked By', Value: sanitizeExcelCellText(meta.auditedBy) },
  ];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sheet1), 'Audited Bill');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(sheet2), 'Audit Summary');
  const safeBillRef = String(meta.billRef || 'Bill').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40);
  XLSX.writeFile(
    wb,
    `CGHS_Audit_${safeBillRef || 'Bill'}_${new Date().toISOString().slice(0, 10)}.xlsx`
  );
}

export interface ExportBillPdfMeta {
  billRef: string;
  empName: string;
  empRank?: string;
  cisfNo: string;
  patientName?: string;
  patientRelationship?: string;
  hospital: string;
  hospitalBillNo?: string;
  hospitalBillDate?: string;
  treatmentPeriod?: string;
  claimType?: string;
  city?: string;
  cityClass?: string;
  tier?: string;
  facility?: string;
  ward: string;
  cghsRateEffectiveDate?: string;
  auditedBy: string;
  isDraft?: boolean;
  mode?: 'final' | 'draft';
  skipSave?: boolean;
}

function pdfTextOrNotVerified(val: string | undefined): string {
  const s = String(val || '').trim();
  return s || 'Not Verified';
}

export function exportBillPdf(entries: AuditEntry[], meta: ExportBillPdfMeta): jsPDF {
  const doc = new jsPDF({
    orientation: 'landscape',
    unit: 'mm',
    format: 'a4',
  });
  const pageWidth = doc.internal.pageSize.getWidth(); // 297mm
  const pageHeight = doc.internal.pageSize.getHeight(); // 210mm
  const marginX = 10;
  const usableWidth = pageWidth - marginX * 2; // 277mm

  const totals = summarizeAuditEntries(entries);
  const readiness = getAuditReconciliationReadiness(entries);
  const isDraft = Boolean(meta.isDraft) || meta.mode === 'draft' || !readiness.canExportFinalPdf;

  // Official 3-line Header
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.setTextColor(15, 23, 42);
  doc.text('CENTRAL INDUSTRIAL SECURITY FORCE', pageWidth / 2, 11, { align: 'center' });
  doc.setFontSize(10);
  doc.text('CISF UNIT ASG NAGPUR', pageWidth / 2, 16, { align: 'center' });
  doc.setFontSize(10.5);
  doc.setTextColor(30, 58, 138);
  doc.text(
    isDraft
      ? 'MEDICAL REIMBURSEMENT SCRUTINY SHEET (PROVISIONAL DRAFT)'
      : 'MEDICAL REIMBURSEMENT SCRUTINY SHEET',
    pageWidth / 2,
    21,
    { align: 'center' }
  );
  doc.setTextColor(15, 23, 42);

  let headerStartY = 24;
  if (isDraft) {
    doc.setFillColor(254, 243, 199);
    doc.setDrawColor(217, 119, 6);
    doc.rect(marginX, headerStartY, usableWidth, 6, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(7.5);
    doc.setTextColor(146, 64, 14);
    doc.text(
      `PROVISIONAL DRAFT — PENDING VERIFICATION: ${readiness.blockers.slice(0, 2).join(' | ') || 'Draft Scrutiny Review'}`,
      pageWidth / 2,
      headerStartY + 4.2,
      { align: 'center' }
    );
    doc.setTextColor(15, 23, 42);
    headerStartY += 8;
  }

  // Resolve 12 Header Scrutiny Fields (display "Not Verified" if missing — never invent)
  const formattedBillDate = meta.hospitalBillDate
    ? normalizeBillDate(meta.hospitalBillDate, meta.hospitalBillDate)
    : 'Not Verified';
  const billNoAndDate =
    meta.hospitalBillNo && meta.hospitalBillDate
      ? `${meta.hospitalBillNo} (${formattedBillDate})`
      : meta.hospitalBillNo
        ? `${meta.hospitalBillNo} (Date Not Verified)`
        : meta.hospitalBillDate
          ? `No. Not Verified (${formattedBillDate})`
          : 'Not Verified';

  const rankAndName = [meta.empRank, meta.empName].filter((s) => s && s.trim()).join(' ') || 'Not Verified';
  const patientAndRel =
    meta.patientName && meta.patientRelationship
      ? `${meta.patientName} (${meta.patientRelationship})`
      : meta.patientName
        ? meta.patientName
        : meta.patientRelationship
          ? `Self/Dependent (${meta.patientRelationship})`
          : 'Not Verified';
  const cityAndCat =
    meta.city && meta.cityClass
      ? `${meta.city} (${meta.cityClass})`
      : meta.city || meta.tier || 'Not Verified';
  const accredAndRateCat =
    meta.facility && meta.tier
      ? `${meta.facility} / ${meta.tier}`
      : meta.facility || meta.tier || 'Not Verified';
  const rateListEffective =
    meta.cghsRateEffectiveDate?.trim() ||
    resolveCghsOmReference(meta.treatmentPeriod, meta.hospitalBillDate, entries);

  const metaRows = [
    [
      'Claim Ref No.',
      pdfTextOrNotVerified(meta.billRef),
      'Hospital Name',
      pdfTextOrNotVerified(meta.hospital),
    ],
    [
      'CISF No.',
      pdfTextOrNotVerified(meta.cisfNo),
      'Original Hospital Bill No. & Date',
      billNoAndDate,
    ],
    [
      'Rank & Employee Name',
      rankAndName,
      'Treatment Period',
      pdfTextOrNotVerified(meta.treatmentPeriod),
    ],
    [
      'Patient Name & Relationship',
      patientAndRel,
      'IPD / OPD',
      pdfTextOrNotVerified(meta.claimType),
    ],
    [
      'Hospital City & CGHS Category',
      cityAndCat,
      'Ward Entitlement',
      pdfTextOrNotVerified(meta.ward),
    ],
    [
      'Accreditation & Rate Category',
      accredAndRateCat,
      'Applicable CGHS Rate List & Effective Date',
      rateListEffective,
    ],
  ];

  autoTable(doc, {
    startY: headerStartY,
    body: metaRows,
    theme: 'grid',
    margin: { left: marginX, right: marginX },
    tableWidth: usableWidth,
    styles: {
      fontSize: 7.4,
      cellPadding: 1.3,
      lineColor: [203, 213, 225],
      lineWidth: 0.15,
      overflow: 'linebreak',
    },
    columnStyles: {
      0: { cellWidth: 46, fontStyle: 'bold', fillColor: [241, 245, 249], textColor: [30, 41, 59] },
      1: { cellWidth: 92, textColor: [15, 23, 42] },
      2: { cellWidth: 53, fontStyle: 'bold', fillColor: [241, 245, 249], textColor: [30, 41, 59] },
      3: { cellWidth: 86, textColor: [15, 23, 42] },
    },
  });

  const tableStartY =
    ((doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? headerStartY + 30) + 3.5;

  const rowClassifications: AuditClassification[] = [];
  const tableBody: (string | number)[][] = entries.map((e, i) => {
    const cls = resolveEntryClassification(e);
    rowClassifications.push(cls);

    const c = calcCeiling(e);
    const p = calcPayable(e, c);
    const d = calcDeduction(e, c);
    const pend = computeEntryPendingAmount(e);

    const origDesc = (e.rawTreatment || e.treatment || '').trim() || '-';
    const verifiedProc =
      cls === 'CGHS_PROCEDURE'
        ? e.cghsName || '-'
        : e.cghsName || CLASSIFICATION_LABELS[cls];
    const cghsCodeDisp = cls === 'CGHS_PROCEDURE' ? e.cghsCode || '-' : 'N/A';
    const unitRateDisp =
      cls !== 'CGHS_PROCEDURE'
        ? 'N/A'
        : typeof e.cghsRate === 'number'
          ? e.cghsRate.toFixed(2)
          : String(e.cghsRate || '-');
    const ceilingDisp =
      cls === 'BILL_ADJUSTMENT'
        ? '-'
        : c !== null
          ? c.toFixed(2)
          : '-';
    const deductDisp = cls === 'BILL_ADJUSTMENT' ? '0.00' : d.toFixed(2);
    const admDisp =
      cls === 'BILL_ADJUSTMENT'
        ? (Number(e.billedAmount) || 0).toFixed(2)
        : p !== null
          ? p.toFixed(2)
          : pend > 0
            ? 'Pending'
            : '0.00';

    const reasonParts: string[] = [];
    if (e.medicine_approval_remarks) reasonParts.push(e.medicine_approval_remarks);
    else if (e.reviewReason) reasonParts.push(e.reviewReason);
    if (
      (cls === 'MEDICINE' ||
        cls === 'VACCINE' ||
        cls === 'CONSUMABLE' ||
        cls === 'INCLUDED_IN_PACKAGE' ||
        cls === 'NON_ADMISSIBLE') &&
      e.medicine_approved_by
    ) {
      const ts = e.medicine_approved_at
        ? ` (${normalizeBillDate(e.medicine_approved_at.slice(0, 10), e.medicine_approved_at.slice(0, 10))})`
        : '';
      reasonParts.push(`By: ${e.medicine_approved_by}${ts}`);
    } else if (e.packageCoveredBy) {
      reasonParts.push(`Pkg: ${e.packageCoveredBy}`);
    }

    const statusLabel =
      cls === 'MANUAL_VERIFICATION'
        ? e.status || 'Pending Verification'
        : CLASSIFICATION_LABELS[cls];
    const statusRemarksText =
      reasonParts.length > 0 ? `${statusLabel}\n${reasonParts.join(' | ')}` : statusLabel;

    return [
      i + 1,
      origDesc,
      verifiedProc,
      cghsCodeDisp,
      cls === 'BILL_ADJUSTMENT' ? '-' : e.qty,
      (Number(e.billedAmount) || 0).toFixed(2),
      unitRateDisp,
      ceilingDisp,
      deductDisp,
      admDisp,
      statusRemarksText,
    ];
  });

  // Totals Footer Row (11 columns)
  tableBody.push([
    '',
    'TOTALS (NET BILLED / PAYABLE):',
    '',
    '',
    '',
    totals.netBilled.toFixed(2),
    '',
    totals.ceiling.toFixed(2),
    totals.deduction.toFixed(2),
    totals.payable.toFixed(2),
    totals.pendingVerificationAmount > 0
      ? `Pending: Rs. ${totals.pendingVerificationAmount.toFixed(2)}`
      : 'All Items Accounted',
  ]);

  autoTable(doc, {
    startY: tableStartY,
    head: [
      [
        'Sl. No.',
        'Test / Treatment / Medicine Description',
        'Verified CGHS Procedure',
        'CGHS Code',
        'Quantity',
        'Billed Amount (Rs.)',
        'CGHS Unit Rate (Rs.)',
        'Total Ceiling (Rs.)',
        'Deduction (Rs.)',
        'Payable Amount (Rs.)',
        'Status / Remarks',
      ],
    ],
    body: tableBody,
    showHead: 'everyPage',
    margin: { left: marginX, right: marginX, bottom: 14 },
    tableWidth: usableWidth,
    styles: {
      fontSize: 6.9,
      cellPadding: 1.35,
      overflow: 'linebreak',
      lineColor: [203, 213, 225],
      lineWidth: 0.12,
      valign: 'top',
    },
    headStyles: {
      fillColor: [30, 58, 138],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 6.9,
      valign: 'middle',
    },
    columnStyles: {
      0: { cellWidth: 9, halign: 'center' },
      1: { cellWidth: 50 },
      2: { cellWidth: 44 },
      3: { cellWidth: 17, halign: 'center' },
      4: { cellWidth: 13, halign: 'right' },
      5: { cellWidth: 21, halign: 'right' },
      6: { cellWidth: 20, halign: 'right' },
      7: { cellWidth: 21, halign: 'right' },
      8: { cellWidth: 20, halign: 'right' },
      9: { cellWidth: 21, halign: 'right' },
      10: { cellWidth: 41 },
    },
    didParseCell: (data) => {
      if (data.section !== 'body') return;
      if (data.row.index === tableBody.length - 1) {
        data.cell.styles.fontStyle = 'bold';
        data.cell.styles.fillColor = [239, 246, 255];
        data.cell.styles.textColor = [15, 23, 42];
        return;
      }
      const cls = rowClassifications[data.row.index];
      if (cls === 'MEDICINE' || cls === 'VACCINE' || cls === 'CONSUMABLE') {
        if (data.column.index === 10) {
          data.cell.styles.textColor = [21, 128, 61];
          data.cell.styles.fontStyle = 'bold';
        }
        data.cell.styles.fillColor = [240, 253, 244];
      } else if (cls === 'MANUAL_VERIFICATION') {
        if (data.column.index === 10 || data.column.index === 9) {
          data.cell.styles.textColor = [180, 83, 9];
          data.cell.styles.fontStyle = 'bold';
        }
        data.cell.styles.fillColor = [255, 251, 235];
      } else if (cls === 'NON_ADMISSIBLE' || cls === 'INCLUDED_IN_PACKAGE') {
        if (data.column.index === 10) {
          data.cell.styles.textColor = [153, 27, 27];
          data.cell.styles.fontStyle = 'bold';
        }
      } else if (cls === 'BILL_ADJUSTMENT') {
        if (data.column.index === 10) {
          data.cell.styles.textColor = [30, 64, 175];
          data.cell.styles.fontStyle = 'bold';
        }
      }
    },
  });

  // Ensure Claim Settlement Summary (13 lines) + 3 Signature Blocks stay together cleanly on the same page
  const afterTableY =
    ((doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? 80) + 5;
  const requiredSummaryAndSignatureHeight = 96; // ~70mm summary + ~26mm signature row above 14mm bottom footer
  let summaryStartY = afterTableY;
  if (afterTableY + requiredSummaryAndSignatureHeight > pageHeight - 13) {
    doc.addPage();
    summaryStartY = 14;
  }

  const amountInWordsText = formatRupeesInWords(totals.payable);
  const summaryRows: Array<[string, string]> = [
    ['Total Billed Amount (Gross)', `Rs. ${totals.grossBilled.toFixed(2)}`],
    ['Bill Adjustments (Discounts / Round-Off)', `Rs. ${totals.billAdjustments.toFixed(2)}`],
    ['Net Billed Amount', `Rs. ${totals.netBilled.toFixed(2)}`],
    ['CGHS Rate Admissible Amount', `Rs. ${totals.cghsMatchedAmount.toFixed(2)}`],
    ['Medicine / Vaccine Allowed Amount', `Rs. ${totals.medicineAllowedAmount.toFixed(2)}`],
    ['Consumables Allowed Amount', `Rs. ${totals.consumablesAllowedAmount.toFixed(2)}`],
    ['CGHS Ceiling Deduction', `Rs. ${totals.cghsCeilingDeduction.toFixed(2)}`],
    ['Non-Admissible Amount', `Rs. ${totals.nonAdmissibleAmount.toFixed(2)}`],
    ['Amount Included in Package', `Rs. ${totals.includedInPackageAmount.toFixed(2)}`],
    ['Pending Verification Amount', `Rs. ${totals.pendingVerificationAmount.toFixed(2)}`],
    ['Total Deduction Amount', `Rs. ${totals.deduction.toFixed(2)}`],
    ['Final Admissible Amount', `Rs. ${totals.payable.toFixed(2)}`],
    ['Amount in Words', amountInWordsText],
  ];

  autoTable(doc, {
    startY: summaryStartY,
    head: [['Claim Settlement Summary', 'Amount / Particulars']],
    body: summaryRows,
    theme: 'grid',
    margin: { left: marginX },
    tableWidth: 185,
    styles: {
      fontSize: 7.5,
      cellPadding: 1.25,
      overflow: 'linebreak',
      lineColor: [203, 213, 225],
      lineWidth: 0.15,
    },
    headStyles: { fillColor: [15, 23, 42], textColor: [255, 255, 255], fontStyle: 'bold' },
    columnStyles: {
      0: { cellWidth: 78, fontStyle: 'bold' },
      1: { cellWidth: 107, halign: 'right' },
    },
    didParseCell: (data) => {
      if (data.section !== 'body') return;
      if (data.row.index === 2) {
        data.cell.styles.fillColor = [241, 245, 249];
        data.cell.styles.fontStyle = 'bold';
      } else if (data.row.index === 11) {
        data.cell.styles.fillColor = [220, 252, 231];
        data.cell.styles.textColor = [6, 95, 70];
        data.cell.styles.fontStyle = 'bold';
      } else if (data.row.index === 12) {
        data.cell.styles.halign = 'left';
        data.cell.styles.fontStyle = 'bold';
        data.cell.styles.fillColor = [248, 250, 252];
      }
    },
  });

  // Reconciliation Check box beside Summary on wide Landscape sheet
  const recBoxX = marginX + 190;
  const recBoxW = usableWidth - 190; // 87mm
  const recOk = Math.abs(totals.unreconciledDifference) < 0.005;
  doc.setFillColor(recOk ? 240 : 254, recOk ? 253 : 242, recOk ? 244 : 242);
  doc.setDrawColor(recOk ? 22 : 220, recOk ? 163 : 38, recOk ? 74 : 38);
  doc.rect(recBoxX, summaryStartY, recBoxW, 38, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(15, 23, 42);
  doc.text('FINANCIAL RECONCILIATION CHECK', recBoxX + 3, summaryStartY + 6);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.3);
  doc.text(`Net Billed: Rs. ${totals.netBilled.toFixed(2)}`, recBoxX + 3, summaryStartY + 12.5);
  doc.text(
    `Admissible + Deductions + Pending: Rs. ${(
      totals.totalAdmissibleAmount +
      totals.deduction +
      totals.pendingVerificationAmount
    ).toFixed(2)}`,
    recBoxX + 3,
    summaryStartY + 18
  );
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(recOk ? 21 : 185, recOk ? 128 : 28, recOk ? 61 : 28);
  doc.text(
    `Unreconciled Difference: Rs. ${totals.unreconciledDifference.toFixed(2)} (${recOk ? 'TALLIED' : 'VARIANCE'})`,
    recBoxX + 3,
    summaryStartY + 24.5
  );
  doc.setTextColor(71, 85, 105);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.9);
  doc.text(
    `Mode: ${isDraft ? 'Provisional Draft Scrutiny' : 'Final Certified Scrutiny'}`,
    recBoxX + 3,
    summaryStartY + 31
  );
  doc.text(
    `Pending Items: ${totals.pendingVerificationCount}`,
    recBoxX + 3,
    summaryStartY + 35.5
  );

  // 3 Official Signature Blocks kept on the same page right below the Summary
  const summaryEndY =
    ((doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ??
      summaryStartY + 70) + 14;
  const sigY = Math.min(pageHeight - 16, summaryEndY);

  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.2);
  doc.text('___________________________________', marginX, sigY);
  doc.setFont('helvetica', 'bold');
  doc.text('Prepared by — Account Staff', marginX, sigY + 4.5);

  doc.setFont('helvetica', 'normal');
  doc.text('___________________________________', pageWidth / 2, sigY, { align: 'center' });
  doc.setFont('helvetica', 'bold');
  doc.text(
    `Checked by — Authorised Official${meta.auditedBy ? ` (${meta.auditedBy})` : ''}`,
    pageWidth / 2,
    sigY + 4.5,
    { align: 'center' }
  );

  doc.setFont('helvetica', 'normal');
  doc.text('___________________________________', pageWidth - marginX, sigY, { align: 'right' });
  doc.setFont('helvetica', 'bold');
  doc.text('DDO Signature', pageWidth - marginX, sigY + 4.5, { align: 'right' });

  // Multi-page pass: stamp Draft watermark (when draft) & page footer on every page
  const totalPages = doc.getNumberOfPages();
  const now = new Date();
  const generatedStr = `${String(now.getDate()).padStart(2, '0')}-${String(
    now.getMonth() + 1
  ).padStart(2, '0')}-${now.getFullYear()} ${String(now.getHours()).padStart(2, '0')}:${String(
    now.getMinutes()
  ).padStart(2, '0')}`;

  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    if (isDraft) {
      doc.saveGraphicsState();
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(22);
      doc.setTextColor(217, 119, 6);
      // Light watermark header stamp in margin gap & soft angled badge
      const GStateCtor = (doc as unknown as { GState?: new (opts: { opacity: number }) => unknown }).GState;
      if (GStateCtor) {
        (doc as unknown as { setGState: (g: unknown) => void }).setGState(
          new GStateCtor({ opacity: 0.14 })
        );
      }
      doc.text('PROVISIONAL DRAFT — PENDING VERIFICATION', pageWidth / 2, pageHeight / 2 + 12, {
        align: 'center',
        angle: 28,
      });
      doc.restoreGraphicsState();
    }

    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.2);
    doc.line(marginX, pageHeight - 10, pageWidth - marginX, pageHeight - 10);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.2);
    doc.setTextColor(100, 116, 139);
    doc.text(`Claim Ref: ${meta.billRef || 'Not Assigned'}`, marginX, pageHeight - 5.8);
    doc.text(`Generated: ${generatedStr}`, pageWidth / 2, pageHeight - 5.8, { align: 'center' });
    doc.text(`Page ${p} of ${totalPages}`, pageWidth - marginX, pageHeight - 5.8, {
      align: 'right',
    });
  }

  if (!meta.skipSave) {
    const safeBillRef = String(meta.billRef || 'Bill').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40);
    const modeTag = isDraft ? 'DRAFT' : 'FINAL';
    doc.save(`CGHS_Scrutiny_${safeBillRef || 'Bill'}_${modeTag}_${new Date().toISOString().slice(0, 10)}.pdf`);
  }
  return doc;
}

export function exportMasterExcel(master: CghsRate[]): void {
  const ws = XLSX.utils.json_to_sheet(
    master.map((r) => ({
      SNo: sanitizeExcelCellText(r.sno),
      'Procedure Name': sanitizeExcelCellText(r.procedure_name),
      Speciality: sanitizeExcelCellText(r.speciality_classification),
      Tier: sanitizeExcelCellText(r.tier),
      Facility: sanitizeExcelCellText(r.facility),
      Ward: sanitizeExcelCellText(r.ward),
      'CGHS Code': sanitizeExcelCellText(r.cghs_code),
      Rate: typeof r.rate === 'number' ? r.rate : sanitizeExcelCellText(r.rate ?? ''),
    }))
  );
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'CGHS Master');
  XLSX.writeFile(wb, `CGHS_Master_Backup_${new Date().toISOString().slice(0, 10)}.xlsx`);
}

export function parseMasterExcelBuffer(
  buffer: ArrayBuffer,
  fileName: string
): { imported: CghsRate[]; skippedHeaders: number } {
  const ext = fileName.toLowerCase().split('.').pop() || '';
  if (ext !== 'xlsx' && ext !== 'xls') {
    throw new Error('Only .xlsx and .xls Excel files are supported.');
  }
  const data = new Uint8Array(buffer);
  if (data.length === 0 || data.length > 25 * 1024 * 1024) {
    throw new Error('Excel file size must be between 1 byte and 25 MB.');
  }
  const isZip = data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && (data[2] === 0x03 || data[2] === 0x05);
  const isOle2 =
    data.length >= 8 &&
    data[0] === 0xd0 &&
    data[1] === 0xcf &&
    data[2] === 0x11 &&
    data[3] === 0xe0;
  if ((ext === 'xlsx' && !isZip) || (ext === 'xls' && !isOle2 && !isZip)) {
    throw new Error(`Invalid .${ext} Excel file format.`);
  }

  const wb = XLSX.read(data, {
    type: 'array',
    cellFormula: false,
    cellHTML: false,
    sheetRows: 50005,
  });
  const ws = wb.Sheets[wb.SheetNames[0]];
  if (!ws || !ws['!ref']) {
    throw new Error('Excel worksheet is empty.');
  }
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, {
    defval: '',
    raw: false,
  });

  const fieldMap: Record<string, string[]> = {
    sno: ['sno', 'sno.', 'sr', 'sr.', 'srno', 'serial'],
    procedure_name: ['procedure name', 'procedure', 'treatment', 'name'],
    speciality_classification: ['speciality classification', 'speciality', 'specialty'],
    tier: ['tier'],
    facility: ['facility'],
    ward: ['ward'],
    cghs_code: ['cghs code no', 'cghs code', 'code', 'code no'],
    rate: ['rate (₹)', 'rate', 'amount'],
  };

  const colMap: Record<string, string> = {};
  const sampleRow = rows[0] || {};
  Object.keys(sampleRow).forEach((col) => {
    const lc = col.toLowerCase().trim();
    for (const [field, aliases] of Object.entries(fieldMap)) {
      if (aliases.some((a) => lc.includes(a))) {
        colMap[field] = col;
        break;
      }
    }
  });

  const imported: CghsRate[] = [];
  const seen = new Set<string>();
  let skippedHeaders = 0;

  rows.forEach((row, index) => {
    const sno = String(row[colMap.sno] || '').trim();
    const procedure_name = String(row[colMap.procedure_name] || '').trim();
    const speciality_classification = String(row[colMap.speciality_classification] || '').trim();
    const tier = String(row[colMap.tier] || '').trim().toUpperCase();
    const facility = String(row[colMap.facility] || '').trim().toUpperCase();
    const ward = String(row[colMap.ward] || '').trim().toUpperCase();
    const cghs_code = String(row[colMap.cghs_code] || '').trim();
    let rateVal: unknown = row[colMap.rate];

    if (
      !procedure_name ||
      procedure_name.toLowerCase() === 'procedure name' ||
      sno.toLowerCase() === 'sno.' ||
      sno.toLowerCase() === 'sno'
    ) {
      skippedHeaders++;
      return;
    }
    if (!cghs_code && !procedure_name) return;

    let parsedRate: number | string | null = null;
    if (typeof rateVal === 'string') {
      const trimmed = rateVal.trim();
      if (trimmed.toLowerCase().includes('unlisted')) {
        parsedRate = 'Unlisted';
      } else {
        const num = parseFloat(trimmed.replace(/[^0-9.]/g, ''));
        parsedRate = isNaN(num) ? (trimmed || null) : num;
      }
    } else if (typeof rateVal === 'number') {
      parsedRate = isNaN(rateVal) ? null : rateVal;
    }

    const key = `${cghs_code}|${tier}|${facility}|${ward}|${procedure_name}`;
    if (seen.has(key)) return;
    seen.add(key);

    imported.push({
      id: `${Date.now()}-${index}`,
      sno,
      procedure_name,
      speciality_classification,
      tier,
      facility,
      ward,
      cghs_code,
      rate: parsedRate,
      source_file: fileName,
      import_date: new Date().toISOString(),
    });
  });

  return { imported, skippedHeaders };
}
