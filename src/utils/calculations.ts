import * as XLSX from 'xlsx';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { AuditEntry, CghsRate, CghsSuggestedMatch, SystemConfig } from '../types/cghs';
import { parseRawBillTextToStructured } from './billExtraction';
import {
  computeEntryCeiling,
  computeEntryDeduction,
  computeEntryPayable,
  isEntryMedicineAllowed,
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
  [/\b(?:fbs|ppbs|rbs|blood\s*sugar|blood\s*glucose)\b/i, ['blood sugar', 'blood glucose', 'glucose fasting', 'glucose post prandial', 'random blood sugar']],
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
  [/\b(?:bed|room|ward)\s*(?:charges?|rent)?\b/i, ['room rent', 'ward charges', 'bed charges', 'general ward', 'semi private ward', 'private ward']],
  [/\b(?:doctor|consultant|specialist|physician|surgeon)\s*(?:visit|consultation|fee|charges?)\b|\bopd\s*(?:consultation|visit|charges?)\b/i, ['consultation', 'doctor visit', 'specialist visit', 'visit charges', 'opd consultation']],
  [/\bnursing\b/i, ['nursing charges', 'nursing care', 'nursing']],
  [/\bdressing\b/i, ['dressing', 'wound dressing']],
  [/\bnebuli[sz]ation\b/i, ['nebulization', 'nebulisation']],
  [/\boxygen\b|\bo2\s*charges?\b/i, ['oxygen', 'oxygen administration', 'oxygen charges']],
  [/\bphysiotherap/i, ['physiotherapy']],
  [/\bregistration\s*(?:charges?|fee)?\b|\badmission\s*(?:charges?|fee)?\b/i, ['registration charges', 'admission charges']],
  [/\btroponin\b/i, ['troponin', 'troponin i', 'troponin t']],
  [/\bd[\s-]*dimer\b/i, ['d dimer', 'd-dimer']],
  [/\bferritin\b/i, ['serum ferritin', 'ferritin']],
  [/\bvitamin\s*d\b|\b25[\s-]*oh\b/i, ['vitamin d', '25 oh vitamin d']],
  [/\bvitamin\s*b12\b/i, ['vitamin b12', 'b12']],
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

export function getRankedCghsMatches(
  master: CghsRate[],
  treatment: string,
  tier: string,
  facility: string,
  ward: string,
  limit = 6
): CghsRankedMatch[] {
  if (!treatment || master.length === 0) return [];
  const rawLower = treatment.toLowerCase().trim();
  const cleaned = normalizeTreatmentText(treatment);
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
      const hasExtraClinicalSpecifiers =
        queryCoreTokens.length === 1 &&
        (GENERIC_UNSPECIFIED_TERMS.has(queryCoreTokens[0]) || pCoreTokens.length >= 3) &&
        pCoreTokens.length > queryCoreTokens.length;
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
    defaultDate: new Date().toISOString().slice(0, 10),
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
  return core.length === 0 && !/^(?:ct|hb|usg|mri|ecg|ekg|opd|ipd|icu)$/i.test(cleaned);
}

export function matchEntriesWithMaster(
  entries: AuditEntry[],
  master: CghsRate[],
  tier: string,
  facility: string,
  ward: string
): AuditEntry[] {
  return entries.map((entry, idx) => {
    if (isEntryMedicineAllowed(entry)) {
      return syncMedicineEntryAmounts({ ...entry, srNo: idx + 1 });
    }
    // Stage 1 Validation Gate: Never auto-apply CGHS ceiling/payables on unverified low-confidence OCR
    // or incomplete/corrupted row descriptions until human auditor confirms Stage 1 extraction.
    if (entry.ocrUncertain && !entry.manuallyConfirmed) {
      return {
        ...entry,
        srNo: idx + 1,
        cghsCode: '',
        cghsName: '',
        cghsRate: null,
        suggestedMatches: undefined,
        confidence: entry.ocrConfidence ? `OCR ${entry.ocrConfidence}% (Verify)` : 'Verify OCR',
        status: 'Pending',
        reviewReason: entry.reviewReason || 'Stage 1 OCR verification required before CGHS matching',
        remarks: `Stage 1 review required: ${entry.reviewReason || 'Verify extracted text/qty/amount'}`,
      };
    }

    if (isIncompleteOrCorruptedDescription(entry.treatment) && !entry.manuallyConfirmed) {
      return {
        ...entry,
        srNo: idx + 1,
        cghsCode: '',
        cghsName: '',
        cghsRate: null,
        suggestedMatches: undefined,
        confidence: 'Verify OCR',
        ocrUncertain: true,
        status: 'Pending',
        reviewReason: 'Incomplete or generic treatment description — verify original bill line',
        remarks: 'Incomplete description — manual verification required',
      };
    }

    const ranked = getRankedCghsMatches(master, entry.treatment, tier, facility, ward, 5);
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
          top.score >= 54 &&
          // If there are multiple DB matches with different rates for a generic single-token query, require manual confirmation
          !(tokenizeMeaningfulWords(normalizeTreatmentText(entry.treatment)).length <= 1 &&
            ranked.length > 1 &&
            new Set(ranked.map((r) => String(r.rate.rate))).size > 1 &&
            !top.exact &&
            top.score < 85)));

    if (canAutoConfirm) {
      const match = top.rate;
      const normQuery = normalizeTreatmentText(entry.treatment);
      const normMatch = normalizeTreatmentText(match.procedure_name);
      const exactOrCore =
        normQuery === normMatch ||
        tokenizeMeaningfulWords(normQuery).join(' ') === tokenizeMeaningfulWords(normMatch).join(' ');
      const isUnlisted =
        typeof match.rate === 'string' && match.rate.toLowerCase().includes('unlisted');
      return {
        ...entry,
        srNo: idx + 1,
        cghsCode: match.cghs_code,
        cghsName: match.procedure_name,
        cghsRate: match.rate,
        speciality: match.speciality_classification,
        suggestedMatches: suggestions.length > 1 ? suggestions : undefined,
        confidence: exactOrCore ? 'High' : 'Medium',
        status: isUnlisted ? 'Unlisted' : 'Matched',
        remarks: `Matched: ${match.procedure_name}`,
      };
    }

    if (ranked.length > 0) {
      const reason = top.isGenericAmbiguous
        ? `Generic/unspecified term ("${entry.treatment}") — select exact CGHS procedure`
        : hasCompetingRates
          ? `Multiple CGHS rates match ("${entry.treatment}") — manual selection required`
          : `Low CGHS match confidence (${Math.round(top.score)}%) — verify before applying rate`;
      return {
        ...entry,
        srNo: idx + 1,
        cghsCode: '',
        cghsName: '',
        cghsRate: null,
        suggestedMatches: suggestions,
        confidence: 'Manual Review',
        status: 'Pending',
        reviewReason: reason,
        remarks: reason,
      };
    }

    return {
      ...entry,
      srNo: idx + 1,
      cghsCode: '',
      cghsName: '',
      cghsRate: null,
      suggestedMatches: undefined,
      confidence: 'None',
      status: 'Not Found',
      remarks: 'CGHS CODE NOT FOUND - Manual verification required',
    };
  });
}

export function generateDemoEntries(): AuditEntry[] {
  // Ordered strictly in typical top-to-bottom hospital bill serial order for cross-checking
  const today = new Date().toISOString().slice(0, 10);
  const demo = [
    { date: today, treatment: 'Consultation - Medicine', qty: 1, billedAmount: 800 },
    { date: today, treatment: 'Bed Charges - General Ward', qty: 3, billedAmount: 4500 },
    { date: today, treatment: 'Nursing Charges - General', qty: 1, billedAmount: 1500 },
    { date: today, treatment: 'Complete Blood Count (CBC)', qty: 1, billedAmount: 450 },
    { date: today, treatment: 'Blood Sugar Fasting', qty: 1, billedAmount: 180 },
    { date: today, treatment: 'Liver Function Test', qty: 1, billedAmount: 950 },
    { date: today, treatment: 'Kidney Function Test', qty: 1, billedAmount: 850 },
    { date: today, treatment: 'Thyroid Profile (T3 T4 TSH)', qty: 1, billedAmount: 750 },
    { date: today, treatment: 'Urine Routine & Microscopy', qty: 1, billedAmount: 250 },
    { date: today, treatment: 'X-Ray Chest PA View', qty: 1, billedAmount: 650 },
    { date: today, treatment: 'ECG', qty: 1, billedAmount: 350 },
    { date: today, treatment: 'Ultrasound Whole Abdomen', qty: 1, billedAmount: 1800 },
    { date: today, treatment: 'IV Normal Saline 500ml', qty: 3, billedAmount: 240 },
    { date: today, treatment: 'Injection Vomikind 4mg', qty: 2, billedAmount: 280 },
    { date: today, treatment: 'Paracetamol 500mg Tablet', qty: 20, billedAmount: 120 },
    { date: today, treatment: 'Amoxicillin 500mg Capsule', qty: 15, billedAmount: 225 },
    { date: today, treatment: 'Pantoprazole 40mg Tablet', qty: 10, billedAmount: 180 },
    { date: today, treatment: 'Dressing - Minor', qty: 2, billedAmount: 400 },
    { date: today, treatment: 'Nebulization', qty: 3, billedAmount: 450 },
    { date: today, treatment: 'Oxygen Administration', qty: 2, billedAmount: 600 },
  ];
  return demo.map((d, i) => ({
    srNo: i + 1,
    billPage: 1,
    date: d.date,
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
  }
): void {
  const sheet1 = entries.map((e, i) => {
    const isMed = isEntryMedicineAllowed(e);
    const c = calcCeiling(e);
    const p = calcPayable(e, c);
    const d = calcDeduction(e, c);
    return {
      'Sr. No.': i + 1,
      Date: sanitizeExcelCellText(e.date),
      'Nature of Treatment': sanitizeExcelCellText(e.treatment),
      'Standardized CGHS Name': sanitizeExcelCellText(e.cghsName || ''),
      Classification: isMed ? 'MEDICINE' : e.classification || 'CGHS',
      Qty: e.qty,
      'Billed Rate': e.billedRate,
      'Billed Amount': e.billedAmount,
      'CGHS Code': sanitizeExcelCellText(isMed ? 'N/A' : e.cghsCode || ''),
      'Medicine Allowed': isMed ? 'Yes' : 'No',
      'CGHS Rate': isMed
        ? 'N/A'
        : typeof e.cghsRate === 'number'
          ? e.cghsRate
          : sanitizeExcelCellText(e.cghsRate ?? ''),
      'CGHS Ceiling': c !== null ? c : '',
      Deduction: d,
      'Net Payable': p !== null ? p : '',
      Status: sanitizeExcelCellText(isMed ? 'Medicine Allowed' : e.status),
      'Medicine Approval Remarks': sanitizeExcelCellText(e.medicine_approval_remarks || ''),
      'Approved By': sanitizeExcelCellText(isMed ? e.medicine_approved_by || meta.auditedBy || '' : ''),
      Remarks: sanitizeExcelCellText(e.remarks || ''),
    };
  });

  const totals = summarizeAuditEntries(entries);

  const sheet2 = [
    { Field: 'Employee Name', Value: sanitizeExcelCellText(meta.empName) },
    { Field: 'Hospital', Value: sanitizeExcelCellText(meta.hospital) },
    { Field: 'Ward Entitlement', Value: sanitizeExcelCellText(meta.ward) },
    { Field: 'Total Entries', Value: entries.length },
    { Field: 'Medicine / Drug Entries Allowed', Value: totals.medicineAllowedCount },
    { Field: 'Total Billed Amount', Value: totals.billed.toFixed(2) },
    { Field: 'Total CGHS Ceiling', Value: totals.ceiling.toFixed(2) },
    { Field: 'CGHS Matched Amount', Value: totals.cghsMatchedAmount.toFixed(2) },
    { Field: 'Medicine / Drug Allowed Amount', Value: totals.medicineAllowedAmount.toFixed(2) },
    { Field: 'Total Admissible Amount', Value: totals.totalAdmissibleAmount.toFixed(2) },
    { Field: 'Total Deduction Amount', Value: totals.deduction.toFixed(2) },
    { Field: 'Final Payable Amount', Value: totals.payable.toFixed(2) },
    { Field: 'Audit Date', Value: new Date().toLocaleString('en-IN') },
    { Field: 'Audited By', Value: sanitizeExcelCellText(meta.auditedBy) },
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

export function exportBillPdf(
  entries: AuditEntry[],
  meta: {
    billRef: string;
    empName: string;
    cisfNo: string;
    hospital: string;
    ward: string;
    auditedBy: string;
  }
): void {
  const doc = new jsPDF();
  doc.setFontSize(14);
  doc.setFont('helvetica', 'bold');
  doc.text('CISF/CGHS MEDICAL CLAIM', 105, 14, { align: 'center' });
  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');
  doc.text('CISF Unit', 105, 20, { align: 'center' });
  doc.setFontSize(8.5);
  doc.text(
    `Ref: ${meta.billRef || '—'}  |  Employee: ${meta.empName || '—'}  |  CISF No: ${meta.cisfNo || '—'}`,
    14,
    27
  );
  doc.text(
    `Hospital: ${meta.hospital || '—'}  |  Ward: ${meta.ward || '—'}`,
    14,
    32
  );

  const y = 37;

  const medicineRowIndices = new Set<number>();
  const rows: (string | number)[][] = entries.map((e, i) => {
    const isMed = isEntryMedicineAllowed(e);
    if (isMed) medicineRowIndices.add(i);
    const c = calcCeiling(e);
    const p = calcPayable(e, c);
    const d = calcDeduction(e, c);
    const treatmentDisplay = (e.treatment || '').slice(0, 28);
    const remarkNote =
      isMed && e.medicine_approval_remarks
        ? `${treatmentDisplay}\n[${e.medicine_approval_remarks.slice(0, 32)}]`
        : treatmentDisplay;
    return [
      i + 1,
      e.date,
      remarkNote,
      isMed ? 'N/A' : e.cghsCode || '-',
      e.qty,
      (Number(e.billedAmount) || 0).toFixed(2),
      c !== null ? c.toFixed(2) : '-',
      d.toFixed(2),
      p !== null ? p.toFixed(2) : '-',
      isMed ? 'Medicine Allowed' : e.status,
    ];
  });

  const totals = summarizeAuditEntries(entries);

  rows.push([
    '',
    '',
    '',
    'TOTALS:',
    '',
    totals.billed.toFixed(2),
    totals.ceiling.toFixed(2),
    totals.deduction.toFixed(2),
    totals.payable.toFixed(2),
    '',
  ]);

  autoTable(doc, {
    startY: y,
    head: [
      ['#', 'Date', 'Treatment', 'CGHS Code', 'Qty', 'Billed', 'Ceiling', 'Deduct', 'Payable', 'Status'],
    ],
    body: rows,
    styles: { fontSize: 6.7, cellPadding: 1.4 },
    headStyles: { fillColor: [30, 58, 138] },
    columnStyles: {
      5: { halign: 'right' },
      6: { halign: 'right' },
      7: { halign: 'right' },
      8: { halign: 'right' },
    },
    didParseCell: (data) => {
      if (data.section === 'body') {
        if (data.row.index === rows.length - 1) {
          data.cell.styles.fontStyle = 'bold';
        } else if (medicineRowIndices.has(data.row.index) && data.column.index === 9) {
          data.cell.styles.textColor = [22, 163, 74];
          data.cell.styles.fontStyle = 'bold';
        }
      }
    },
  });

  let finalY =
    ((doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? y + 40) + 8;
  const pageHeight = doc.internal.pageSize.getHeight();
  if (finalY > pageHeight - 56) {
    doc.addPage();
    finalY = 20;
  }

  autoTable(doc, {
    startY: finalY,
    head: [['Claim Settlement Summary', 'Amount (INR)']],
    body: [
      ['Total Billed Amount', totals.billed.toFixed(2)],
      ['CGHS Matched Amount', totals.cghsMatchedAmount.toFixed(2)],
      ['Medicine / Drug Allowed Amount', totals.medicineAllowedAmount.toFixed(2)],
      ['Total Admissible Amount', totals.totalAdmissibleAmount.toFixed(2)],
      ['Total Deduction Amount', totals.deduction.toFixed(2)],
      ['Final Payable Amount', totals.payable.toFixed(2)],
    ],
    theme: 'grid',
    styles: { fontSize: 8, cellPadding: 1.8 },
    headStyles: { fillColor: [15, 23, 42] },
    columnStyles: {
      0: { cellWidth: 95 },
      1: { cellWidth: 45, halign: 'right', fontStyle: 'bold' },
    },
    margin: { left: 14 },
    tableWidth: 140,
    didParseCell: (data) => {
      if (data.section === 'body' && data.row.index === 5) {
        data.cell.styles.fillColor = [236, 253, 245];
        data.cell.styles.textColor = [6, 95, 70];
      }
    },
  });

  const signY =
    ((doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? finalY + 35) + 12;
  const resolvedSignY = signY > pageHeight - 16 ? 25 : signY;
  if (signY > pageHeight - 16) {
    doc.addPage();
  }

  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.text(`Checked by: ${meta.auditedBy || ''}`, 14, resolvedSignY);
  doc.text('DDO Signature', 196, resolvedSignY, { align: 'right' });
  doc.setFontSize(8);
  doc.text(`Generated: ${new Date().toLocaleString('en-IN')}`, 14, resolvedSignY + 5);
  doc.save(`CGHS_Audit_${meta.billRef || 'Bill'}_${new Date().toISOString().slice(0, 10)}.pdf`);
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
