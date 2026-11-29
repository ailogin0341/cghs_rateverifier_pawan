import * as XLSX from 'xlsx';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { AuditEntry, CghsRate, SystemConfig } from '../types/cghs';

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
  if (entry.cghsRate === null || entry.cghsRate === undefined) return null;
  if (typeof entry.cghsRate === 'string' && isNaN(parseFloat(entry.cghsRate))) return null;
  const r = parseFloat(String(entry.cghsRate));
  if (isNaN(r)) return null;
  return Math.ceil(r * (Number(entry.qty) || 1));
}

export function calcPayable(entry: AuditEntry, ceiling: number | null): number | null {
  if (ceiling === null) return null;
  return Math.min(Number(entry.billedAmount) || 0, ceiling);
}

export function calcDeduction(entry: AuditEntry, ceiling: number | null): number {
  if (ceiling === null) return 0;
  return Math.max(0, (Number(entry.billedAmount) || 0) - ceiling);
}

const MEDICAL_SYNONYMS: Array<[RegExp, string[]]> = [
  [/\bcbc\b/i, ['complete blood count', 'haemogram', 'cbc']],
  [/\bkft\b|\bkidney function/i, ['kidney function test', 'renal function test', 'kft', 'rft']],
  [/\blft\b|\bliver function/i, ['liver function test', 'lft']],
  [/\bncct\b/i, ['ncct', 'ct scan', 'ct head', 'ct brain', 'non contrast ct']],
  [/\bcrp\b/i, ['crp', 'c reactive protein', 'c-reactive protein']],
  [/\bm\.?p\.?\b/i, ['malaria', 'mp card', 'malarial parasite']],
  [/\babo\b|\bblood group/i, ['blood group', 'abo']],
  [/\bprothrombin\b/i, ['prothrombin time', 'pt']],
  [/\btyphi\s*dot\b/i, ['typhi', 'widal']],
  [/\bviral marker\b/i, ['viral', 'hiv', 'hbsag', 'hcv']],
  [/\bicu\b/i, ['icu', 'intensive care']],
  [/\bdoctor visit\b/i, ['doctor visit', 'consultation', 'specialist visit', 'visit']],
  [/\bnursing\b/i, ['nursing']],
];

function normalizeTreatmentText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\(\s*\d{1,2}[-/]\d{1,2}[-/]\d{2,4}[^)]*\)/g, ' ')
    .replace(/[–—-]\s*dr\.?\s+[a-z.\s]+$/i, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function findBestCghsMatch(
  master: CghsRate[],
  treatment: string,
  tier: string,
  facility: string,
  ward: string
): CghsRate | null {
  if (!treatment || master.length === 0) return null;
  const rawLower = treatment.toLowerCase().trim();
  const cleaned = normalizeTreatmentText(treatment);
  const tierAvailable = master.some((r) => r.tier === tier);
  const facilityAvailable = master.some((r) => r.facility === facility);
  if (!tierAvailable || !facilityAvailable) return null;

  const pool = master.filter(
    (r) => r.tier === tier && r.facility === facility && r.ward === ward
  );
  if (pool.length === 0) return null;

  const exact = pool.find(
    (r) =>
      r.procedure_name.toLowerCase().trim() === rawLower ||
      normalizeTreatmentText(r.procedure_name) === cleaned
  );
  if (exact) return exact;

  const partial = pool.find((r) => {
    const pNorm = normalizeTreatmentText(r.procedure_name);
    return (
      (cleaned.length >= 3 && pNorm.includes(cleaned)) ||
      (pNorm.length >= 3 && cleaned.includes(pNorm))
    );
  });
  if (partial) return partial;

  const candidates = [cleaned];
  for (const [pattern, expansions] of MEDICAL_SYNONYMS) {
    if (pattern.test(rawLower)) {
      candidates.push(...expansions);
    }
  }

  for (const cand of candidates) {
    const found = pool.find((r) => normalizeTreatmentText(r.procedure_name).includes(cand));
    if (found) return found;
  }

  const keywords = cleaned.split(/\s+/).filter((w) => w.length >= 3);
  if (keywords.length > 0) {
    const scored = pool
      .map((r) => {
        const pname = normalizeTreatmentText(r.procedure_name);
        const score = keywords.filter((k) => pname.includes(k)).length;
        return { r, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score);
    if (scored.length > 0 && (scored[0].score >= 2 || (keywords.length === 1 && scored[0].score === 1))) {
      return scored[0].r;
    }
  }

  return null;
}

export function parsePastedBillText(rawText: string): AuditEntry[] {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const entries: AuditEntry[] = [];
  const today = new Date().toISOString().slice(0, 10);

  for (const line of lines) {
    if (/^(s\.?\s*no|sr\.?\s*#?|serial)\b/i.test(line)) continue;
    if (/^(grand\s*)?total\b/i.test(line)) continue;

    let treatment = '';
    let qty = 1;
    let amount = 0;
    let date = '';

    const tabCols = line.split(/\t+/).map((c) => c.trim()).filter(Boolean);
    if (tabCols.length >= 3) {
      let idx = 0;
      if (/^\d+\.?$/.test(tabCols[0])) idx = 1;
      treatment = tabCols[idx] || '';
      const lastCol = tabCols[tabCols.length - 1] || '';
      const prevCol = tabCols.length - 2 > idx ? tabCols[tabCols.length - 2] : '';

      const amtMatch = lastCol.replace(/,/g, '').match(/[\d.]+/);
      amount = amtMatch ? parseFloat(amtMatch[0]) : 0;

      if (prevCol) {
        const qtyMatch = prevCol.match(/[\d.]+/);
        qty = qtyMatch ? parseFloat(qtyMatch[0]) : 1;
      }
    } else {
      const match = line.match(
        /^(?:(\d+)\s+)?(.+?)\s+(\d+(?:\.\d+)?(?:\s*(?:days?|nos?|tabs?|caps?|units?))?)\s+([₹]?\s*[\d,]+(?:\.\d+)?)$/i
      );
      if (match) {
        treatment = match[2].trim();
        const qm = match[3].match(/[\d.]+/);
        qty = qm ? parseFloat(qm[0]) : 1;
        amount = parseFloat(match[4].replace(/[₹,\s]/g, '')) || 0;
      } else {
        const simple = line.match(/^(?:(\d+)\s+)?(.+?)\s+([₹]?\s*[\d,]+(?:\.\d+)?)$/);
        if (simple) {
          treatment = simple[2].trim();
          amount = parseFloat(simple[3].replace(/[₹,\s]/g, '')) || 0;
        }
      }
    }

    if (!treatment) continue;

    const dateMatch = treatment.match(
      /(\d{2}[-/]\d{2}[-/]\d{4}(?:\s*to\s*\d{2}[-/]\d{2}[-/]\d{4})?)/i
    );
    date = dateMatch ? dateMatch[1] : today;

    entries.push({
      srNo: entries.length + 1,
      billPage: 1,
      date,
      treatment,
      cghsName: '',
      qty: qty > 0 ? qty : 1,
      billedRate: qty > 0 ? amount / qty : amount,
      billedAmount: amount,
      discount: 0,
      cghsCode: '',
      cghsRate: null,
      confidence: '',
      status: 'Pending',
      remarks: 'Parsed from pasted bill',
    });
  }

  return entries;
}

export function matchEntriesWithMaster(
  entries: AuditEntry[],
  master: CghsRate[],
  tier: string,
  facility: string,
  ward: string
): AuditEntry[] {
  return entries.map((entry) => {
    const match = findBestCghsMatch(master, entry.treatment, tier, facility, ward);
    if (match) {
      return {
        ...entry,
        cghsCode: match.cghs_code,
        cghsName: match.procedure_name,
        cghsRate: match.rate,
        speciality: match.speciality_classification,
        confidence: 'High',
        status: 'Matched',
        remarks: `Matched: ${match.procedure_name}`,
      };
    }
    return {
      ...entry,
      cghsCode: '',
      cghsName: '',
      cghsRate: null,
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
    const c = calcCeiling(e);
    const p = calcPayable(e, c);
    const d = calcDeduction(e, c);
    return {
      'Sr. No.': i + 1,
      Date: sanitizeExcelCellText(e.date),
      'Nature of Treatment': sanitizeExcelCellText(e.treatment),
      'Standardized CGHS Name': sanitizeExcelCellText(e.cghsName || ''),
      Qty: e.qty,
      'Billed Rate': e.billedRate,
      'Billed Amount': e.billedAmount,
      'CGHS Code': sanitizeExcelCellText(e.cghsCode || ''),
      'CGHS Rate': typeof e.cghsRate === 'number' ? e.cghsRate : sanitizeExcelCellText(e.cghsRate ?? ''),
      'CGHS Ceiling': c !== null ? c : '',
      Deduction: d,
      'Net Payable': p !== null ? p : '',
      Status: sanitizeExcelCellText(e.status),
      Remarks: sanitizeExcelCellText(e.remarks || ''),
    };
  });

  let totalBilled = 0,
    totalCeiling = 0,
    totalDeduction = 0,
    totalPayable = 0;
  entries.forEach((e) => {
    totalBilled += Number(e.billedAmount) || 0;
    const c = calcCeiling(e);
    const p = calcPayable(e, c);
    const d = calcDeduction(e, c);
    if (c !== null) totalCeiling += c;
    if (p !== null) totalPayable += p;
    totalDeduction += d;
  });

  const sheet2 = [
    { Field: 'Employee Name', Value: sanitizeExcelCellText(meta.empName) },
    { Field: 'Hospital', Value: sanitizeExcelCellText(meta.hospital) },
    { Field: 'Ward Entitlement', Value: sanitizeExcelCellText(meta.ward) },
    { Field: 'Total Entries', Value: entries.length },
    { Field: 'Total Billed Amount', Value: totalBilled.toFixed(2) },
    { Field: 'Total CGHS Ceiling', Value: totalCeiling.toFixed(2) },
    { Field: 'Total Deduction', Value: totalDeduction.toFixed(2) },
    { Field: 'Net Amount Payable', Value: totalPayable.toFixed(2) },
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
  doc.text('CISF/CGHS MEDICAL CLAIM', 105, 15, { align: 'center' });
  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');
  doc.text('CISF Unit', 105, 22, { align: 'center' });
  doc.text('........................................', 105, 27, { align: 'center' });

  const y = 34;

  const rows: (string | number)[][] = entries.map((e, i) => {
    const c = calcCeiling(e);
    const p = calcPayable(e, c);
    const d = calcDeduction(e, c);
    return [
      i + 1,
      e.date,
      (e.treatment || '').slice(0, 30),
      e.cghsCode || '-',
      e.qty,
      (Number(e.billedAmount) || 0).toFixed(2),
      c !== null ? c.toFixed(2) : '-',
      d.toFixed(2),
      p !== null ? p.toFixed(2) : '-',
    ];
  });

  let totalBilled = 0,
    totalCeiling = 0,
    totalDed = 0,
    totalPay = 0;
  entries.forEach((e) => {
    totalBilled += Number(e.billedAmount) || 0;
    const c = calcCeiling(e);
    const p = calcPayable(e, c);
    const d = calcDeduction(e, c);
    if (c !== null) totalCeiling += c;
    if (p !== null) totalPay += p;
    totalDed += d;
  });

  rows.push([
    '',
    '',
    '',
    'TOTALS:',
    '',
    totalBilled.toFixed(2),
    totalCeiling.toFixed(2),
    totalDed.toFixed(2),
    totalPay.toFixed(2),
  ]);

  autoTable(doc, {
    startY: y,
    head: [['#', 'Date', 'Treatment', 'CGHS Code', 'Qty', 'Billed', 'Ceiling', 'Deduct', 'Payable']],
    body: rows,
    styles: { fontSize: 7, cellPadding: 1.5 },
    headStyles: { fillColor: [30, 58, 138] },
    didParseCell: (data) => {
      if (data.row.index === rows.length - 1) {
        data.cell.styles.fontStyle = 'bold';
      }
    },
  });

  let finalY =
    ((doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY ?? y + 40) + 14;
  const pageHeight = doc.internal.pageSize.getHeight();
  if (finalY > pageHeight - 20) {
    doc.addPage();
    finalY = 25;
  }

  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.text(`Checked by: ${meta.auditedBy || ''}`, 14, finalY);
  doc.text('DDO Signature', 196, finalY, { align: 'right' });
  doc.setFontSize(8);
  doc.text(`Generated: ${new Date().toLocaleString('en-IN')}`, 14, finalY + 5);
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
