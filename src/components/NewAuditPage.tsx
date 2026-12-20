import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  FileDown,
  FileSpreadsheet,
  FileText,
  Hospital,
  IdCard,
  Info,
  Maximize2,
  Minimize2,
  Pill,
  Plus,
  Printer,
  RefreshCw,
  Save,
  Search,
  Smartphone,
  Sparkles,
  StickyNote,
  Trash2,
  Upload,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  AuditClassification,
  AuditEntry,
  BillDocumentType,
  BillRecord,
  CghsRate,
  ExcludedMetadataItem,
  MedicalSynonym,
  OtherChargeItem,
  SectionReconciliation,
  SystemConfig,
  UploadedBillFile,
  User,
} from '../types/cghs';
import { CameraScannerModal } from './CameraScannerModal';
import { SystemScannerModal } from './SystemScannerModal';
import {
  type CandidateExtractedRow,
  normalizeBillDate,
  parseRawBillTextToStructured,
  structureAndValidateExtractedRows,
} from '../utils/billExtraction';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';
import {
  calcCeiling,
  calcDeduction,
  calcPayable,
  computeWard,
  exportAuditExcel,
  exportBillPdf,
  formatRate,
  inr,
  matchEntriesWithMaster,
} from '../utils/calculations';
import {
  CLASSIFICATION_LABELS,
  MEDICINE_TOOLTIP_TEXT,
  analyzeTreatmentPeriodForCghsRates,
  applyEntryClassification,
  applyMedicineToggle,
  assessMedicineCandidate,
  canUserApproveMedicine,
  evaluatePackageInclusions,
  formatTreatmentPeriodRange,
  getAuditReconciliationReadiness,
  isEntryMedicineAllowed,
  parseTreatmentPeriodRange,
  resolveEntryClassification,
  sanitizeMedicineRemarks,
  summarizeAuditEntries,
  syncMedicineEntryAmounts,
} from '../utils/medicineAudit';
import { detectDeviceCapabilities } from '../utils/deviceDetection';
import { type DetectedTableRegion, runLocalOcrOnFiles } from '../utils/localOcr';
import { extractTextPdfStructured } from '../utils/pdfTextExtractor';

export interface AuditDraft {
  editingBillId?: string;
  originalAuditDate?: string;
  originalAuditedBy?: string;
  empName: string;
  empRank?: string;
  cisfNo: string;
  billRef: string;
  patientName?: string;
  patientRelationship?: string;
  basicPay: string;
  wardOverride: string;
  hospital: string;
  hospitalBillNo?: string;
  hospitalBillDate?: string;
  treatmentPeriod?: string;
  claimType?: 'IPD' | 'OPD' | '';
  cghsRateEffectiveDate?: string;
  city: string;
  cityClass: string;
  tier: string;
  facility: string;
  entries: AuditEntry[];
  files: UploadedBillFile[];
}

interface NewAuditPageProps {
  draft: AuditDraft;
  draftSessionId?: number;
  onChangeDraft: React.Dispatch<React.SetStateAction<AuditDraft>>;
  cghsMaster: CghsRate[];
  medicalSynonyms?: MedicalSynonym[];
  onSaveMedicalSynonym?: (
    synonymInput: Omit<MedicalSynonym, 'id' | 'approvedBy' | 'approvalTimestamp'> & { id?: string }
  ) => Promise<boolean>;
  config: SystemConfig;
  currentUser: User;
  supabaseEnabled?: boolean;
  authedFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  savingBill?: boolean;
  draftSaveStatus?: 'idle' | 'saving' | 'saved' | 'error';
  onSaveDraft?: () => Promise<boolean> | void;
  onSaveBill: (bill: BillRecord) => Promise<boolean> | void;
  onLogAudit: (action: string, details: string) => void;
  onToast: (msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}

function reindexSerial(entries: AuditEntry[]): AuditEntry[] {
  return entries.map((e, idx) => ({ ...e, srNo: idx + 1 }));
}

export function NewAuditPage({
  draft,
  draftSessionId = 1,
  onChangeDraft,
  cghsMaster,
  config,
  currentUser,
  supabaseEnabled = false,
  authedFetch,
  savingBill = false,
  draftSaveStatus = 'idle',
  onSaveDraft,
  onSaveBill,
  onLogAudit,
  onToast,
}: NewAuditPageProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const [replaceIndex, setReplaceIndex] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [scanProgress, setScanProgress] = useState<string>('');
  const abortRef = useRef<AbortController | null>(null);
  const [selectorEntryIdx, setSelectorEntryIdx] = useState<number | null>(null);
  const [cghsSearch, setCghsSearch] = useState('');
  const [medicineRemarkIdx, setMedicineRemarkIdx] = useState<number | null>(null);
  const [medicineRemarkInput, setMedicineRemarkInput] = useState('');
  const [scrutinyModalIdx, setScrutinyModalIdx] = useState<number | null>(null);
  const [scrutinyClassInput, setScrutinyClassInput] = useState<AuditClassification>('MEDICINE');
  const [scrutinyReasonInput, setScrutinyReasonInput] = useState('');
  const canApproveMedicine = canUserApproveMedicine(currentUser.role);

  // Temporary uploaded/scanned files kept strictly in local UI memory (never stored in DB/backend)
  const [tempFiles, setTempFiles] = useState<UploadedBillFile[]>([]);
  const [clearedAfterOcrMsg, setClearedAfterOcrMsg] = useState<string | null>(null);

  const [showBillPreview, setShowBillPreview] = useState(true);
  const [previewFullPage, setPreviewFullPage] = useState(false);
  const [entriesFullPage, setEntriesFullPage] = useState(false);
  const [previewPageIdx, setPreviewPageIdx] = useState(0);
  const [previewZoom, setPreviewZoom] = useState(100);
  const [activeRowIdx, setActiveRowIdx] = useState<number | null>(null);
  const [inputMode, setInputMode] = useState<'upload' | 'paste'>('upload');
  const [pastedText, setPastedText] = useState('');
  const [extractError, setExtractError] = useState<string | null>(null);

  // Transient extraction intelligence state (never persisted to Supabase or localStorage)
  const [otherCharges, setOtherCharges] = useState<OtherChargeItem[]>([]);
  const [excludedItems, setExcludedItems] = useState<ExcludedMetadataItem[]>([]);
  const [sectionReconciliations, setSectionReconciliations] = useState<SectionReconciliation[]>([]);
  const [ocrDiagnostics, setOcrDiagnostics] = useState<{
    rawText: string;
    detectedRegions: DetectedTableRegion[];
    documentType: BillDocumentType;
    hasContinuation: boolean;
    printedGrandTotal: number | null;
    stageLabel: string;
  } | null>(null);
  const [otherPanelOpen, setOtherPanelOpen] = useState(true);
  const [diagnosticsPanelOpen, setDiagnosticsPanelOpen] = useState(false);
  const [pendingSaveConfirm, setPendingSaveConfirm] = useState(false);
  const [previewImgDims, setPreviewImgDims] = useState<{ w: number; h: number } | null>(null);

  // Device-Aware Camera Scanner & System Printer/Scanner state
  const [systemScannerOpen, setSystemScannerOpen] = useState(false);
  const [cameraScannerOpen, setCameraScannerOpen] = useState(false);
  const deviceCaps = useMemo(() => detectDeviceCapabilities(), []);
  const objectUrlsRef = useRef<Set<string>>(new Set());
  const tempFilesRef = useRef<UploadedBillFile[]>(tempFiles);
  tempFilesRef.current = tempFiles;
  const draftEntriesRef = useRef<AuditEntry[]>(draft.entries);
  draftEntriesRef.current = draft.entries;

  const revokeBlobUrl = (url?: string) => {
    if (url && url.startsWith('blob:')) {
      URL.revokeObjectURL(url);
      objectUrlsRef.current.delete(url);
    }
  };

  const clearTempFiles = () => {
    for (const f of tempFilesRef.current) {
      revokeBlobUrl(f.data);
    }
    for (const url of objectUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    objectUrlsRef.current.clear();
    tempFilesRef.current = [];
    setTempFiles([]);
    setPreviewPageIdx(0);
    setPreviewFullPage(false);
    setShowBillPreview(false);
    setPreviewImgDims(null);
  };

  const clearTransientDiagnostics = () => {
    setOtherCharges([]);
    setExcludedItems([]);
    setSectionReconciliations([]);
    setOcrDiagnostics(null);
    setPendingSaveConfirm(false);
    setDiagnosticsPanelOpen(false);
  };

  // Clear all temporary image URLs & transient OCR diagnostics when starting "+ New Audit"
  useEffect(() => {
    clearTempFiles();
    clearTransientDiagnostics();
    setClearedAfterOcrMsg(null);
    setExtractError(null);
    setActiveRowIdx(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftSessionId]);

  // Automatically revoke & clear temporary image memory if user leaves this page or closes tab
  useEffect(() => {
    const onBeforeUnload = () => {
      for (const url of objectUrlsRef.current) {
        URL.revokeObjectURL(url);
      }
      objectUrlsRef.current.clear();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      abortRef.current?.abort();
      for (const url of objectUrlsRef.current) {
        URL.revokeObjectURL(url);
      }
      objectUrlsRef.current.clear();
      tempFilesRef.current = [];
    };
  }, []);

  useEffect(() => {
    if (!entriesFullPage && !previewFullPage) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setEntriesFullPage(false);
        setPreviewFullPage(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [entriesFullPage, previewFullPage]);

  const autoWard = computeWard(draft.basicPay, config);
  const activeWard = draft.wardOverride || autoWard || 'GENERAL WARD';

  const ensureDataUrlForOcr = async (file: UploadedBillFile): Promise<UploadedBillFile> => {
    const src = file.data;
    if (!src) return file;
    if (src.startsWith('data:')) {
      return file;
    }
    try {
      const resp = await fetch(src);
      if (!resp.ok) return file;
      const blob = await resp.blob();
      const dataUrl = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => resolve('');
        reader.readAsDataURL(blob);
      });
      if (dataUrl) {
        return { ...file, type: file.type || blob.type, data: dataUrl };
      }
    } catch {
      // ignore fetch conversion error
    }
    return file;
  };

  const compressImageForOcr = async (rawFile: UploadedBillFile): Promise<UploadedBillFile> => {
    const src = rawFile.data;
    if (!rawFile.type.startsWith('image/')) {
      return ensureDataUrlForOcr(rawFile);
    }

    // For small pre-encoded base64 data URLs (< 300KB), send directly without re-encoding
    if (src.startsWith('data:') && src.length < 400_000) {
      return rawFile;
    }

    // Compress blob: or large data: image purely in browser canvas memory
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = async () => {
        try {
          const maxDim = 2400;
          let { width, height } = img;
          if (width > maxDim || height > maxDim) {
            const scale = maxDim / Math.max(width, height);
            width = Math.round(width * scale);
            height = Math.round(height * scale);
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(await ensureDataUrlForOcr(rawFile));
            return;
          }
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);
          const compressedData = canvas.toDataURL('image/jpeg', 0.92);
          canvas.width = 0;
          canvas.height = 0;
          resolve({ ...rawFile, type: 'image/jpeg', data: compressedData });
        } catch {
          resolve(await ensureDataUrlForOcr(rawFile));
        }
      };
      img.onerror = async () => resolve(await ensureDataUrlForOcr(rawFile));
      img.src = src;
    });
  };

  const handleFilesSelected = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const existingKeys = new Set(
      tempFilesRef.current.map((f) => `${f.name.trim().toLowerCase()}::${f.size}`)
    );
    const filesArr = Array.from(fileList);
    const uniqueFiles: File[] = [];
    let duplicateCount = 0;
    for (const f of filesArr) {
      const key = `${f.name.trim().toLowerCase()}::${f.size}`;
      if (existingKeys.has(key)) {
        duplicateCount += 1;
        continue;
      }
      existingKeys.add(key);
      uniqueFiles.push(f);
    }
    if (duplicateCount > 0) {
      onToast(`Skipped ${duplicateCount} duplicate bill file(s) already loaded in this session.`, 'warning');
    }
    if (uniqueFiles.length === 0) return;
    const loaded: UploadedBillFile[] = uniqueFiles.map((file, idx) => {
      const blobUrl = URL.createObjectURL(file);
      objectUrlsRef.current.add(blobUrl);
      return {
        id: `local-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
        name: file.name,
        type: file.type || 'application/octet-stream',
        size: file.size,
        data: blobUrl,
        source: 'desktop',
      };
    });
    setClearedAfterOcrMsg(null);
    setExtractError(null);
    setShowBillPreview(true);
    setTempFiles((prev) => [...prev, ...loaded]);
  };

  const handleReplaceFileSelected = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || replaceIndex === null) return;
    const targetIdx = replaceIndex;
    setReplaceIndex(null);
    const file = fileList[0];
    const blobUrl = URL.createObjectURL(file);
    objectUrlsRef.current.add(blobUrl);
    const replacement: UploadedBillFile = {
      id: `local-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: file.name,
      type: file.type || 'application/octet-stream',
      size: file.size,
      data: blobUrl,
      source: 'desktop',
    };
    setTempFiles((prev) =>
      prev.map((item, idx) => {
        if (idx !== targetIdx) return item;
        revokeBlobUrl(item.data);
        return replacement;
      })
    );
    setClearedAfterOcrMsg(null);
    setPreviewPageIdx(targetIdx);
    setShowBillPreview(true);
    onToast(`Replaced page ${targetIdx + 1} with ${file.name}.`, 'info');
  };

  const handleWardOverride = (val: string) => {
    if (val) {
      onLogAudit('WARD_OVERRIDE', `Manual ward override to ${val}`);
    }
    onChangeDraft((prev) => {
      const nextEntries =
        prev.entries.length > 0
          ? matchEntriesWithMaster(
              prev.entries,
              cghsMaster,
              prev.tier,
              prev.facility,
              val || computeWard(prev.basicPay, config) || 'GENERAL WARD'
            )
          : prev.entries;
      return { ...prev, wardOverride: val, entries: nextEntries };
    });
  };

  const extractSinglePageWithOpenAI = async (
    file: UploadedBillFile,
    pageNum: number
  ): Promise<CandidateExtractedRow[]> => {
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.openaiKey}`,
      },
      body: JSON.stringify({
        model: config.openaiModel || 'gpt-4o',
        messages: [
          {
            role: 'system',
            content:
              'Extract EVERY billed line item from the Indian medical bill image/document strictly in exact top-to-bottom serial order as printed on the bill. Do NOT group, sort, or reorder items. Completely IGNORE all individual item-wise transaction dates printed next to rows (e.g., 12/04/2025, 05-03-2025) — NEVER extract item dates and NEVER confuse printed dates with quantities, medical codes, or billed amounts. Preserve prefixes like SCODE:... and OG3:2Days-... Exclude headers/addresses/phone/GSTIN/PAN/UHID, column titles, section headings, tax summary rows (CGST/SGST/IGST), Sub-Total/Grand Total/Net Payable/Advance/Balance Due/Round Off/Amount in Words, and signatures — while keeping clinical tests like "Total Bilirubin", "Total Protein", "Total Cholesterol", and "Total Hip Replacement". Extract negative bill adjustments/refunds/reversals with their negative netAmount. Parse numeric qty accurately ("2 Days" -> 2, "10 x 15" -> qty 10 & unitRate 15). Each JSON item must be: {"srNo": number, "sectionName": string, "treatment": string, "qty": number, "unitRate": number, "tariffAmount": number, "amount": number, "discount": number, "netAmount": number, "rawText": string}. Return ONLY a valid JSON array.',
          },
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: file.data } }],
          },
        ],
        max_tokens: 4000,
      }),
    });

    const { data, rawText, isJson } = await safeParseJsonResponse<{
      choices?: Array<{ message?: { content?: string } }>;
      error?: string | { message?: string };
    }>(resp);
    if (!resp.ok || !isJson || !data) {
      const apiErr =
        typeof data?.error === 'string' ? data.error : data?.error?.message;
      throw new Error(
        extractSafeApiError(
          resp,
          apiErr ? { error: apiErr } : null,
          rawText,
          `API error on page ${pageNum}`
        )
      );
    }
    const text = data.choices?.[0]?.message?.content || '';
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) throw new Error(`Could not parse AI response for page ${pageNum}`);
    const parsed = JSON.parse(jsonMatch[0]) as Array<Record<string, unknown>>;
    return parsed.map((it) => ({
      billPage: pageNum,
      date: '',
      treatment: String(it.treatment || '').replace(/\s+/g, ' ').trim(),
      rawText: String(it.rawText || it.treatment || '').trim(),
      sectionName: String(it.sectionName || '').trim(),
      explicitQty: Number(it.qty) > 0 ? Number(it.qty) : undefined,
      unitRate: Number(it.unitRate) > 0 ? Number(it.unitRate) : undefined,
      tariffAmount: Number(it.tariffAmount) > 0 ? Number(it.tariffAmount) : undefined,
      discount: Number(it.discount) > 0 ? Number(it.discount) : 0,
      billedAmount: Number(it.netAmount ?? it.amount) || 0,
    }));
  };

  interface ExtractedBillMeta {
    patientName?: string;
    patientRelationship?: string;
    hospitalName?: string;
    billNumber?: string;
    billDate?: string;
    claimType?: string;
    treatmentPeriod?: string;
  }

  interface AggregatedExtractionResult {
    entries: AuditEntry[];
    otherCharges: OtherChargeItem[];
    excludedItems: ExcludedMetadataItem[];
    sectionReconciliations: SectionReconciliation[];
    documentType: BillDocumentType;
    hasContinuation: boolean;
    printedGrandTotal: number | null;
    detectedRegions: DetectedTableRegion[];
    rawText: string;
    billMeta?: ExtractedBillMeta;
    sourceLabel: string;
  }

  const applyExtractedBillMeta = (meta?: ExtractedBillMeta) => {
    if (!meta) return;
    const cleanBillDate = normalizeBillDate(meta.billDate, '');
    const cleanClaimType =
      meta.claimType && /^(IPD|OPD)$/i.test(meta.claimType.trim())
        ? (meta.claimType.trim().toUpperCase() as 'IPD' | 'OPD')
        : undefined;
    onChangeDraft((prev) => ({
      ...prev,
      empName: prev.empName.trim() ? prev.empName : (meta.patientName || '').trim(),
      patientName: prev.patientName?.trim() ? prev.patientName : (meta.patientName || '').trim(),
      patientRelationship: prev.patientRelationship?.trim()
        ? prev.patientRelationship
        : (meta.patientRelationship || '').trim(),
      hospital: prev.hospital.trim() ? prev.hospital : (meta.hospitalName || '').trim(),
      billRef: prev.billRef.trim() ? prev.billRef : (meta.billNumber || '').trim(),
      hospitalBillNo: prev.hospitalBillNo?.trim()
        ? prev.hospitalBillNo
        : (meta.billNumber || '').trim(),
      hospitalBillDate: prev.hospitalBillDate?.trim() ? prev.hospitalBillDate : cleanBillDate,
      treatmentPeriod: prev.treatmentPeriod?.trim()
        ? prev.treatmentPeriod
        : (meta.treatmentPeriod || '').trim(),
      claimType: prev.claimType || cleanClaimType || '',
    }));
  };

  const extractWithServerGemini = async (
    payload: {
      files?: UploadedBillFile[];
      rawText?: string;
      pageOffset?: number;
    },
    signal?: AbortSignal
  ): Promise<AggregatedExtractionResult> => {
    const doFetch = authedFetch || fetch;
    const resp = await doFetch('/api/extract-bill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
    const rawBody = await resp.text();
    let data: {
      billMeta?: ExtractedBillMeta;
      items?: Array<{
        srNo?: number;
        billPage?: number;
        sectionName?: string;
        date?: string;
        treatment?: string;
        qty?: number;
        unitRate?: number;
        tariffAmount?: number;
        amount?: number;
        discount?: number;
        netAmount?: number;
        rawText?: string;
      }>;
      error?: string;
    } = {};
    try {
      data = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      if (!resp.ok) {
        throw new Error(
          resp.status === 504
            ? 'OCR timed out (504). Please retry or scan fewer pages at once.'
            : `Extraction failed (${resp.status}).`
        );
      }
      throw new Error('Server returned an unexpected non-JSON response.');
    }
    if (!resp.ok) {
      throw new Error(data.error || `Extraction failed (${resp.status})`);
    }
    const items = Array.isArray(data.items) ? data.items : [];
    const candidates: CandidateExtractedRow[] = items.map((it) => ({
      billPage: Number(it.billPage) || payload.pageOffset || 1,
      sectionName: it.sectionName ? String(it.sectionName).trim() : undefined,
      date: '',
      treatment: String(it.treatment || '').trim(),
      rawText: String(it.rawText || it.treatment || '').trim(),
      explicitQty: Number(it.qty) > 0 ? Number(it.qty) : undefined,
      unitRate: Number(it.unitRate) > 0 ? Number(it.unitRate) : undefined,
      tariffAmount: Number(it.tariffAmount) > 0 ? Number(it.tariffAmount) : undefined,
      discount: Number(it.discount) || 0,
      billedAmount: Number(it.netAmount ?? it.amount) || 0,
    }));

    const structured = structureAndValidateExtractedRows({
      candidates,
      pageCount: payload.files?.length || 1,
      defaultDate: '',
      sourceLabel: 'bill serial',
    });

    return {
      entries: structured.medicalEntries,
      otherCharges: structured.otherCharges,
      excludedItems: structured.excludedItems,
      sectionReconciliations: structured.sectionReconciliations,
      documentType: structured.documentType,
      hasContinuation: structured.hasContinuation,
      printedGrandTotal: structured.printedGrandTotal,
      detectedRegions: [],
      rawText: items.map((i) => i.rawText || i.treatment || '').filter(Boolean).join('\n'),
      billMeta: data.billMeta,
      sourceLabel: 'AI Cloud OCR',
    };
  };

  const extractFilesWithServerParallel = async (
    files: UploadedBillFile[],
    signal: AbortSignal,
    startPageOffset = 1
  ): Promise<AggregatedExtractionResult> => {
    setScanProgress(`Optimizing ${files.length} page(s)...`);
    const optimizedFiles = await Promise.all(files.map((f) => compressImageForOcr(f)));

    if (optimizedFiles.length === 1) {
      setScanProgress(`Scanning bill (Page ${startPageOffset})...`);
      return extractWithServerGemini(
        { files: optimizedFiles, pageOffset: startPageOffset },
        signal
      );
    }

    const total = optimizedFiles.length;
    const resultsByPage: AggregatedExtractionResult[] = new Array(total);
    let combinedMeta: ExtractedBillMeta = {};
    let completed = 0;
    let nextIdx = 0;
    const concurrency = 2;

    setScanProgress(`Scanning 0 / ${total} pages...`);

    const worker = async () => {
      while (nextIdx < total) {
        if (signal.aborted) throw new DOMException('Scan cancelled', 'AbortError');
        const idx = nextIdx++;
        const pageNum = startPageOffset + idx;
        const pageRes = await extractWithServerGemini(
          { files: [optimizedFiles[idx]], pageOffset: pageNum },
          signal
        );
        if (pageRes.billMeta) {
          combinedMeta = {
            patientName: combinedMeta.patientName || pageRes.billMeta.patientName,
            patientRelationship:
              combinedMeta.patientRelationship || pageRes.billMeta.patientRelationship,
            hospitalName: combinedMeta.hospitalName || pageRes.billMeta.hospitalName,
            billNumber: combinedMeta.billNumber || pageRes.billMeta.billNumber,
            billDate: combinedMeta.billDate || pageRes.billMeta.billDate,
            claimType: combinedMeta.claimType || pageRes.billMeta.claimType,
            treatmentPeriod: combinedMeta.treatmentPeriod || pageRes.billMeta.treatmentPeriod,
          };
        }
        resultsByPage[idx] = {
          ...pageRes,
          entries: pageRes.entries.map((e) => ({
            ...e,
            billPage: pageNum,
            remarks: e.remarks || `Page ${pageNum} (bill serial)`,
          })),
        };
        completed += 1;
        setScanProgress(`Scanning ${completed} / ${total} pages...`);
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()));
    return {
      entries: reindexSerial(resultsByPage.flatMap((r) => r.entries)),
      otherCharges: resultsByPage.flatMap((r) => r.otherCharges),
      excludedItems: resultsByPage.flatMap((r) => r.excludedItems),
      sectionReconciliations: resultsByPage.flatMap((r) => r.sectionReconciliations),
      documentType: resultsByPage[0]?.documentType || 'multi_page_bill',
      hasContinuation: resultsByPage.some((r) => r.hasContinuation),
      printedGrandTotal: resultsByPage[resultsByPage.length - 1]?.printedGrandTotal ?? null,
      detectedRegions: resultsByPage.flatMap((r) => r.detectedRegions),
      rawText: resultsByPage.map((r) => r.rawText).filter(Boolean).join('\n\n--- PAGE BREAK ---\n\n'),
      billMeta: combinedMeta,
      sourceLabel: 'AI Cloud OCR',
    };
  };

  const applyStructuredAuditResult = (
    res: AggregatedExtractionResult,
    appendToExisting: boolean,
    fileCount: number,
    auditAction: string,
    auditDetail: string
  ) => {
    applyExtractedBillMeta(res.billMeta);
    const matched = matchEntriesWithMaster(
      res.entries,
      cghsMaster,
      draft.tier,
      draft.facility,
      activeWard
    );

    const rowKey = (e: AuditEntry) =>
      `${e.billPage || 1}::${e.treatment
        .trim()
        .toLowerCase()}::${Number(e.billedAmount || 0).toFixed(2)}`;

    let skippedDuplicateRows = 0;
    if (appendToExisting) {
      const prevCounts = new Map<string, number>();
      draft.entries.forEach((e) => {
        const k = rowKey(e);
        prevCounts.set(k, (prevCounts.get(k) || 0) + 1);
      });
      const workingCounts = new Map(prevCounts);
      for (const e of matched) {
        const k = rowKey(e);
        const rem = workingCounts.get(k) || 0;
        if (rem > 0) {
          skippedDuplicateRows += 1;
          workingCounts.set(k, rem - 1);
        }
      }
    }

    onChangeDraft((prev) => {
      if (!appendToExisting) {
        return {
          ...prev,
          files: [],
          entries: reindexSerial(matched),
        };
      }
      const prevCounts = new Map<string, number>();
      prev.entries.forEach((e) => {
        const k = rowKey(e);
        prevCounts.set(k, (prevCounts.get(k) || 0) + 1);
      });
      const fresh = matched.filter((e) => {
        const k = rowKey(e);
        const rem = prevCounts.get(k) || 0;
        if (rem > 0) {
          prevCounts.set(k, rem - 1);
          return false;
        }
        return true;
      });
      return {
        ...prev,
        files: [],
        entries: reindexSerial([...prev.entries, ...fresh]),
      };
    });
    if (skippedDuplicateRows > 0) {
      onToast(
        `Prevented ${skippedDuplicateRows} duplicate line item(s) while appending scan.`,
        'warning'
      );
    }

    setOtherCharges((prev) =>
      appendToExisting ? [...prev, ...res.otherCharges] : res.otherCharges
    );
    setExcludedItems((prev) =>
      appendToExisting ? [...prev, ...res.excludedItems] : res.excludedItems
    );
    setSectionReconciliations((prev) =>
      appendToExisting
        ? [...prev, ...res.sectionReconciliations]
        : res.sectionReconciliations
    );
    setOcrDiagnostics({
      rawText: res.rawText,
      detectedRegions: res.detectedRegions,
      documentType: res.documentType,
      hasContinuation: res.hasContinuation,
      printedGrandTotal: res.printedGrandTotal,
      stageLabel: res.sourceLabel,
    });
    if (res.otherCharges.length > 0) {
      setOtherPanelOpen(true);
    }

    const uncertainCount = matched.filter((e) => e.ocrUncertain).length;
    const reviewCount = matched.filter(
      (e) => e.status === 'Pending' && Boolean(e.suggestedMatches?.length)
    ).length;
    const otherMsg =
      res.otherCharges.length > 0
        ? ` + ${res.otherCharges.length} non-medical/other charge(s) separated for review`
        : '';
    const verifyHint =
      uncertainCount > 0 || reviewCount > 0
        ? ` (${uncertainCount > 0 ? `${uncertainCount} Verify OCR` : ''}${
            uncertainCount > 0 && reviewCount > 0 ? ', ' : ''
          }${reviewCount > 0 ? `${reviewCount} Manual Review` : ''})`
        : '';

    setClearedAfterOcrMsg(
      `Extracted ${matched.length} medical item(s)${otherMsg} (${res.sourceLabel}). Scan stays strictly in browser RAM and auto-clears on Final Save.${verifyHint}`
    );
    onToast(
      `Extracted ${matched.length} medical item(s)${otherMsg} serially across ${fileCount} file(s).`,
      'success'
    );
    onLogAudit(auditAction, auditDetail);
  };

  const handleCancelScan = () => {
    abortRef.current?.abort();
    abortRef.current = null;
    setExtracting(false);
    setScanProgress('');
    onToast('Bill scan cancelled.', 'info');
  };

  const runOcrOnFiles = async (
    targetFiles: UploadedBillFile[],
    options?: { appendToExisting?: boolean; pageOffset?: number }
  ) => {
    if (targetFiles.length === 0) {
      onToast('Upload a bill first.', 'warning');
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setExtracting(true);
    setScanProgress('Preparing bill scan...');
    setExtractError(null);
    setPendingSaveConfirm(false);

    try {
      const pageOffset = options?.pageOffset || 1;
      const append = Boolean(options?.appendToExisting);

      const isPdfFile = (f: UploadedBillFile) =>
        f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf');
      const pdfFiles = targetFiles.filter(isPdfFile);
      const imageFiles = targetFiles.filter((f) => !isPdfFile(f));

      const combinedResults: AggregatedExtractionResult[] = [];
      let nextOffset = pageOffset;

      // 1. Pure-TS embedded-text PDF extraction before falling back to server OCR
      if (pdfFiles.length > 0) {
        const scannedPdfs: UploadedBillFile[] = [];
        for (const pf of pdfFiles) {
          if (controller.signal.aborted) throw new DOMException('Scan cancelled', 'AbortError');
          setScanProgress(`Inspecting PDF (${pf.name})...`);
          const pdfRes = await extractTextPdfStructured([pf], nextOffset);
          if (pdfRes && pdfRes.hasEmbeddedText && (pdfRes.entries.length > 0 || pdfRes.otherCharges.length > 0)) {
            combinedResults.push({
              entries: pdfRes.entries,
              otherCharges: pdfRes.otherCharges,
              excludedItems: pdfRes.excludedItems,
              sectionReconciliations: pdfRes.sectionReconciliations,
              documentType: pdfRes.documentType,
              hasContinuation: pdfRes.hasContinuation,
              printedGrandTotal: pdfRes.printedGrandTotal,
              detectedRegions: pdfRes.detectedRegions,
              rawText: pdfRes.rawText,
              billMeta: pdfRes.billMeta,
              sourceLabel: 'Text PDF Extractor',
            });
            const maxP = Math.max(
              nextOffset,
              ...pdfRes.entries.map((e) => Number(e.billPage) || nextOffset)
            );
            nextOffset = maxP + 1;
          } else {
            scannedPdfs.push(pf);
          }
        }
        if (scannedPdfs.length > 0) {
          const srvPdfRes = await extractFilesWithServerParallel(
            scannedPdfs,
            controller.signal,
            nextOffset
          );
          combinedResults.push(srvPdfRes);
          nextOffset += scannedPdfs.length;
        }
      }

      // 2. Image files: OpenAI (if configured) -> /api/extract-bill -> seamless Browser Local OCR fallback
      if (imageFiles.length > 0) {
        const useOpenAi =
          config.aiProvider === 'openai' &&
          Boolean(config.openaiKey && config.openaiKey.trim().startsWith('sk-'));

        let imageResult: AggregatedExtractionResult | null = null;

        if (useOpenAi) {
          try {
            const allCands: CandidateExtractedRow[] = [];
            for (let pageIdx = 0; pageIdx < imageFiles.length; pageIdx++) {
              if (controller.signal.aborted) throw new DOMException('Scan cancelled', 'AbortError');
              setScanProgress(`Scanning page ${nextOffset + pageIdx}...`);
              const optimized = await compressImageForOcr(imageFiles[pageIdx]);
              const cands = await extractSinglePageWithOpenAI(optimized, nextOffset + pageIdx);
              allCands.push(...cands);
            }
            const structured = structureAndValidateExtractedRows({
              candidates: allCands,
              pageCount: imageFiles.length,
              sourceLabel: 'OpenAI Vision',
            });
            imageResult = {
              entries: reindexSerial(structured.medicalEntries),
              otherCharges: structured.otherCharges,
              excludedItems: structured.excludedItems,
              sectionReconciliations: structured.sectionReconciliations,
              documentType: structured.documentType,
              hasContinuation: structured.hasContinuation,
              printedGrandTotal: structured.printedGrandTotal,
              detectedRegions: [],
              rawText: allCands.map((c) => c.rawText || c.treatment).join('\n'),
              sourceLabel: 'OpenAI Vision',
            };
          } catch (openAiErr) {
            if (openAiErr instanceof DOMException && openAiErr.name === 'AbortError') {
              throw openAiErr;
            }
            onToast('OpenAI scan failed — switching to built-in bill scanner...', 'warning');
          }
        }

        if (!imageResult) {
          try {
            imageResult = await extractFilesWithServerParallel(
              imageFiles,
              controller.signal,
              nextOffset
            );
          } catch (srvErr) {
            if (srvErr instanceof DOMException && srvErr.name === 'AbortError') {
              throw srvErr;
            }
            setScanProgress('Using browser-local precision OCR...');
            const localRes = await runLocalOcrOnFiles(imageFiles, {
              pageOffset: nextOffset,
              signal: controller.signal,
              onProgress: (stage, detail) => {
                setScanProgress(detail ? `${stage} · ${detail}` : stage);
              },
            });
            imageResult = {
              entries: localRes.entries,
              otherCharges: localRes.otherCharges,
              excludedItems: localRes.excludedItems,
              sectionReconciliations: localRes.sectionReconciliations,
              documentType: localRes.documentType,
              hasContinuation: localRes.hasContinuation,
              printedGrandTotal: localRes.printedGrandTotal,
              detectedRegions: localRes.detectedRegions,
              rawText: localRes.rawText,
              billMeta: localRes.billMeta,
              sourceLabel: `Browser OCR (${localRes.languagesUsed.toUpperCase()})`,
            };
          }
        }

        if (imageResult) {
          combinedResults.push(imageResult);
        }
      }

      const merged: AggregatedExtractionResult = {
        entries: reindexSerial(combinedResults.flatMap((r) => r.entries)),
        otherCharges: combinedResults.flatMap((r) => r.otherCharges),
        excludedItems: combinedResults.flatMap((r) => r.excludedItems),
        sectionReconciliations: combinedResults.flatMap((r) => r.sectionReconciliations),
        documentType: combinedResults[0]?.documentType || 'unknown',
        hasContinuation: combinedResults.some((r) => r.hasContinuation),
        printedGrandTotal:
          combinedResults[combinedResults.length - 1]?.printedGrandTotal ?? null,
        detectedRegions: combinedResults.flatMap((r) => r.detectedRegions),
        rawText: combinedResults
          .map((r) => r.rawText)
          .filter(Boolean)
          .join('\n\n--- PAGE BREAK ---\n\n'),
        billMeta: combinedResults.reduce<ExtractedBillMeta>(
          (acc, r) => ({
            patientName: acc.patientName || r.billMeta?.patientName,
            patientRelationship: acc.patientRelationship || r.billMeta?.patientRelationship,
            hospitalName: acc.hospitalName || r.billMeta?.hospitalName,
            billNumber: acc.billNumber || r.billMeta?.billNumber,
            billDate: acc.billDate || r.billMeta?.billDate,
            claimType: acc.claimType || r.billMeta?.claimType,
            treatmentPeriod: acc.treatmentPeriod || r.billMeta?.treatmentPeriod,
          }),
          {}
        ),
        sourceLabel: combinedResults.map((r) => r.sourceLabel).filter(Boolean).join(' + ') || 'OCR',
      };

      if (merged.entries.length === 0 && merged.otherCharges.length === 0) {
        const msg = 'No line items were detected in the uploaded bill.';
        setExtractError(msg);
        onToast(msg, 'warning');
        return;
      }

      applyStructuredAuditResult(
        merged,
        append,
        targetFiles.length,
        'BILL_EXTRACT',
        `Extracted ${merged.entries.length} medical entries and ${merged.otherCharges.length} other charge(s) across ${targetFiles.length} file(s)`
      );
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      const rawMsg = err instanceof Error ? err.message : 'Bill extraction failed.';
      const msg = rawMsg.includes('429')
        ? `${rawMsg} You can wait a few seconds and retry, or use the "Paste Text" tab for instant offline parsing.`
        : rawMsg;
      setExtractError(msg);
      onToast(msg, 'error');
    } finally {
      abortRef.current = null;
      setExtracting(false);
      setScanProgress('');
    }
  };

  const handleProcessBill = async () => {
    await runOcrOnFiles(tempFiles, { appendToExisting: false, pageOffset: 1 });
  };

  const runOcrRef = useRef(runOcrOnFiles);
  runOcrRef.current = runOcrOnFiles;

  // ---------- DEVICE-AWARE CAMERA & BROWSER-LOCAL OCR HANDLERS ----------
  const handleCameraExtractSerially = async (cameraFiles: UploadedBillFile[]) => {
    if (cameraFiles.length === 0) return;
    for (const f of cameraFiles) {
      if (f.data.startsWith('blob:')) {
        objectUrlsRef.current.add(f.data);
      }
    }

    const existingEntries = draftEntriesRef.current;
    const hasExisting = existingEntries.length > 0;
    const existingMaxPage = existingEntries.reduce(
      (max, e) => Math.max(max, Number(e.billPage) || 1),
      0
    );
    const pageOffset = hasExisting ? existingMaxPage + 1 : 1;

    const controller = new AbortController();
    abortRef.current = controller;
    setExtracting(true);
    setScanProgress('Preparing Image');
    setExtractError(null);
    setClearedAfterOcrMsg(null);
    setPendingSaveConfirm(false);
    setInputMode('upload');

    try {
      const ocrResult = await runLocalOcrOnFiles(cameraFiles, {
        pageOffset,
        signal: controller.signal,
        onProgress: (stage, detail) => {
          setScanProgress(detail ? `${stage} · ${detail}` : stage);
        },
      });

      if (controller.signal.aborted) {
        throw new DOMException('Scan cancelled', 'AbortError');
      }

      if (ocrResult.entries.length === 0 && ocrResult.otherCharges.length === 0) {
        const msg =
          'No bill line items were detected by browser OCR. Try brighter lighting, tighter crop, or B&W Crisp filter.';
        setExtractError(msg);
        onToast(msg, 'warning');
        return;
      }

      setScanProgress('Matching CGHS Rates');
      // Keep camera pages strictly in transient RAM preview during verification; clear on Final Save / Clear Scan
      setTempFiles((prev) => [...prev, ...cameraFiles]);
      setShowBillPreview(true);
      setPreviewPageIdx(hasExisting ? tempFilesRef.current.length : 0);

      applyStructuredAuditResult(
        {
          entries: ocrResult.entries,
          otherCharges: ocrResult.otherCharges,
          excludedItems: ocrResult.excludedItems,
          sectionReconciliations: ocrResult.sectionReconciliations,
          documentType: ocrResult.documentType,
          hasContinuation: ocrResult.hasContinuation,
          printedGrandTotal: ocrResult.printedGrandTotal,
          detectedRegions: ocrResult.detectedRegions,
          rawText: ocrResult.rawText,
          billMeta: ocrResult.billMeta,
          sourceLabel: `Browser OCR (${ocrResult.languagesUsed.toUpperCase()})`,
        },
        hasExisting,
        cameraFiles.length,
        'BILL_LOCAL_CAMERA_OCR',
        `Extracted ${ocrResult.entries.length} entries locally across ${cameraFiles.length} camera page(s) (${ocrResult.languagesUsed})`
      );
      setScanProgress('Extraction Completed');
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      for (const f of cameraFiles) {
        revokeBlobUrl(f.data);
      }
      const msg = err instanceof Error ? err.message : 'Browser-local OCR extraction failed.';
      setExtractError(msg);
      onToast(msg, 'error');
    } finally {
      abortRef.current = null;
      setExtracting(false);
      setScanProgress('');
    }
  };

  const handleIncomingSystemScanFiles = (
    scannedFiles: UploadedBillFile[],
    autoOcr: boolean
  ) => {
    if (scannedFiles.length === 0) return;
    const existingKeys = new Set(
      tempFilesRef.current.map((f) => `${f.name.trim().toLowerCase()}::${f.size}`)
    );
    const uniqueScanned = scannedFiles.filter((f) => {
      const k = `${f.name.trim().toLowerCase()}::${f.size}`;
      if (existingKeys.has(k)) return false;
      existingKeys.add(k);
      return true;
    });
    if (uniqueScanned.length < scannedFiles.length) {
      onToast('Skipped duplicate scanned page(s) already present in this audit.', 'warning');
    }
    if (uniqueScanned.length === 0) return;

    const priorCount = tempFilesRef.current.length;
    const existingMaxPage = draftEntriesRef.current.reduce(
      (max, e) => Math.max(max, Number(e.billPage) || 1),
      0
    );
    const hasExisting = priorCount > 0 || draftEntriesRef.current.length > 0;
    const nextOffset = priorCount > 0 ? priorCount + 1 : existingMaxPage + 1;

    setClearedAfterOcrMsg(null);
    setInputMode('upload');
    setShowBillPreview(true);
    setPreviewPageIdx(priorCount);
    setTempFiles((prev) => [...prev, ...uniqueScanned]);

    onLogAudit(
      'SYSTEM_SCANNER_UPLOAD',
      `Added ${uniqueScanned.length} document(s) from system printer/scanner`
    );
    onToast(
      autoOcr
        ? `Added ${uniqueScanned.length} scanned page(s) from printer/scanner. Starting OCR extraction...`
        : `Added ${uniqueScanned.length} scanned page(s) to Medical Bill Input.`,
      'success'
    );

    if (autoOcr) {
      void runOcrRef.current(uniqueScanned, {
        appendToExisting: hasExisting,
        pageOffset: nextOffset,
      });
    }
  };

  const handleOpenCameraScanner = () => {
    setExtractError(null);
    setCameraScannerOpen(true);
  };

  const handleProcessPastedBill = async () => {
    if (!pastedText.trim()) {
      onToast('Paste the bill lines first.', 'warning');
      return;
    }
    setExtracting(true);
    setExtractError(null);
    setPendingSaveConfirm(false);
    try {
      const structured = parseRawBillTextToStructured(pastedText, {
        sourceLabel: 'Parsed from pasted bill',
      });
      if (structured.medicalEntries.length > 0 || structured.otherCharges.length > 0) {
        applyStructuredAuditResult(
          {
            entries: structured.medicalEntries,
            otherCharges: structured.otherCharges,
            excludedItems: structured.excludedItems,
            sectionReconciliations: structured.sectionReconciliations,
            documentType: structured.documentType,
            hasContinuation: structured.hasContinuation,
            printedGrandTotal: structured.printedGrandTotal,
            detectedRegions: [],
            rawText: pastedText,
            sourceLabel: 'Pasted Text Parser',
          },
          false,
          1,
          'BILL_PASTE_PARSE',
          `Parsed ${structured.medicalEntries.length} medical and ${structured.otherCharges.length} other charge(s) from pasted text`
        );
        return;
      }

      const res = await extractWithServerGemini({ rawText: pastedText });
      if (res.entries.length === 0 && res.otherCharges.length === 0) {
        const msg = 'Could not detect line items from pasted text.';
        setExtractError(msg);
        onToast(msg, 'warning');
        return;
      }
      applyStructuredAuditResult(
        res,
        false,
        1,
        'BILL_PASTE_PARSE',
        `Parsed ${res.entries.length} entries serially from pasted text`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to parse pasted bill.';
      setExtractError(msg);
      onToast(msg, 'error');
    } finally {
      setExtracting(false);
    }
  };

  const handleRematchAll = () => {
    if (draft.entries.length === 0) return;
    if (cghsMaster.length === 0) {
      onToast('CGHS Rate Master is empty. Import MASTER LIST.xlsx first.', 'warning');
      return;
    }
    const matched = matchEntriesWithMaster(
      draft.entries,
      cghsMaster,
      draft.tier,
      draft.facility,
      activeWard
    );
    onChangeDraft((prev) => ({ ...prev, entries: reindexSerial(matched) }));
    const matchedCount = matched.filter((e) => e.status === 'Matched').length;
    onToast(`Re-matched ${matchedCount} of ${matched.length} entries against CGHS Master.`, 'info');
  };

  const updateEntry = (idx: number, patch: Partial<AuditEntry>) => {
    onChangeDraft((prev) => {
      const next = [...prev.entries];
      const current = next[idx];
      if (!current) return prev;
      const prevCode = current.cghsCode;
      const wasMedAllowed = isEntryMedicineAllowed(current);
      const clearedVerify =
        patch.treatment !== undefined ||
        patch.billedAmount !== undefined ||
        patch.qty !== undefined ||
        patch.cghsCode !== undefined;
      let updated: AuditEntry = {
        ...current,
        ...patch,
        ...(clearedVerify && patch.ocrUncertain === undefined ? { ocrUncertain: false } : {}),
      };

      if (
        (patch.cghsCode !== undefined && patch.cghsCode !== prevCode) ||
        (wasMedAllowed && patch.status === 'Matched')
      ) {
        if (wasMedAllowed) {
          updated = {
            ...updated,
            classification: 'CGHS',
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
        if (patch.cghsCode !== undefined && patch.cghsCode !== prevCode) {
          const trimmedCode = patch.cghsCode.trim();
          if (!trimmedCode) {
            updated.cghsCode = '';
            updated.cghsName = '';
            updated.cghsRate = null;
            updated.confidence = '';
            updated.status = 'Not Found';
          } else {
            const wardToUse =
              prev.wardOverride || computeWard(prev.basicPay, config) || 'GENERAL WARD';
            const match = cghsMaster.find(
              (r) =>
                r.cghs_code.trim().toLowerCase() === trimmedCode.toLowerCase() &&
                r.tier === prev.tier &&
                r.facility === prev.facility &&
                r.ward === wardToUse
            );
            if (match) {
              updated.cghsName = match.procedure_name;
              updated.cghsRate = match.rate;
              updated.status = 'Matched';
            } else {
              updated.cghsName = '';
              updated.cghsRate = null;
              updated.confidence = '';
              updated.status = 'Not Found';
            }
          }
        }
      } else if (isEntryMedicineAllowed(updated)) {
        updated = syncMedicineEntryAmounts(updated);
      }

      next[idx] = updated;
      return { ...prev, entries: next };
    });
  };

  const handleMedicineToggle = (idx: number, enable: boolean) => {
    if (!canApproveMedicine) {
      onToast('Only authorized claim-processing operators can approve Medicine / Drug items.', 'error');
      return;
    }
    const target = draft.entries[idx];
    if (!target) return;

    const assessment = assessMedicineCandidate(target, draft.entries, idx);
    if (enable && assessment.isNonAdmissible) {
      onToast(
        assessment.nonAdmissibleReason ||
          'Non-admissible service, registration, tax, or administrative charges cannot be allowed as Medicine.',
        'error'
      );
      return;
    }

    onChangeDraft((prev) => {
      const next = [...prev.entries];
      const current = next[idx];
      if (!current) return prev;
      next[idx] = applyMedicineToggle(current, enable, currentUser.username);
      return { ...prev, entries: next };
    });

    if (enable) {
      onLogAudit(
        'MEDICINE_ALLOWED',
        `Row ${idx + 1} ("${target.treatment}") allowed at ₹${Number(target.billedAmount || 0).toFixed(2)}`
      );
      if (assessment.hasPackageDuplicateWarning && assessment.packageWarning) {
        onToast(assessment.packageWarning, 'warning');
      } else if (assessment.isConsumableOrAmbiguous && assessment.consumableWarning) {
        onToast(assessment.consumableWarning, 'warning');
      }
    } else {
      onLogAudit(
        'MEDICINE_REVERTED',
        `Row ${idx + 1} ("${target.treatment}") reverted to CGHS rate matching`
      );
    }
  };

  const handleSaveMedicineRemark = () => {
    if (medicineRemarkIdx === null) return;
    const clean = sanitizeMedicineRemarks(medicineRemarkInput);
    onChangeDraft((prev) => {
      const next = [...prev.entries];
      const current = next[medicineRemarkIdx];
      if (!current) return prev;
      next[medicineRemarkIdx] = syncMedicineEntryAmounts({
        ...current,
        medicine_approval_remarks: clean,
      });
      return { ...prev, entries: next };
    });
    setMedicineRemarkIdx(null);
    onToast('Medicine approval remark updated.', 'success');
  };

  const handleOpenScrutinyModal = (idx: number) => {
    const entry = draft.entries[idx];
    if (!entry) return;
    setScrutinyModalIdx(idx);
    setScrutinyClassInput(resolveEntryClassification(entry));
    setScrutinyReasonInput(entry.medicine_approval_remarks || entry.reviewReason || '');
  };

  const handleSaveScrutinyClassification = () => {
    if (scrutinyModalIdx === null) return;
    const entry = draft.entries[scrutinyModalIdx];
    if (!entry) return;

    const needsReason =
      scrutinyClassInput === 'MEDICINE' ||
      scrutinyClassInput === 'VACCINE' ||
      scrutinyClassInput === 'CONSUMABLE' ||
      scrutinyClassInput === 'INCLUDED_IN_PACKAGE' ||
      scrutinyClassInput === 'NON_ADMISSIBLE';

    const cleanReason = sanitizeMedicineRemarks(scrutinyReasonInput);
    if (needsReason && !cleanReason) {
      onToast('Enter a short scrutiny reason / audit remark for this classification.', 'warning');
      return;
    }
    if (
      (scrutinyClassInput === 'MEDICINE' ||
        scrutinyClassInput === 'VACCINE' ||
        scrutinyClassInput === 'CONSUMABLE') &&
      !canApproveMedicine
    ) {
      onToast('Only authorized claim-processing operators can allow Medicine / Consumable items.', 'error');
      return;
    }

    onChangeDraft((prev) => {
      const next = [...prev.entries];
      const current = next[scrutinyModalIdx];
      if (!current) return prev;
      next[scrutinyModalIdx] = applyEntryClassification(
        current,
        scrutinyClassInput,
        currentUser.username,
        cleanReason,
        { packageCoveredBy: packageAdvice.packageRowDescription }
      );
      return { ...prev, entries: next };
    });
    onLogAudit(
      'ITEM_CLASSIFICATION',
      `Row ${scrutinyModalIdx + 1} ("${entry.treatment}") -> ${CLASSIFICATION_LABELS[scrutinyClassInput]} (${cleanReason || 'Updated'})`
    );
    setScrutinyModalIdx(null);
    onToast(`Row ${scrutinyModalIdx + 1} classified as ${CLASSIFICATION_LABELS[scrutinyClassInput]}.`, 'success');
  };

  const handleMarkPackageSubsumedRows = (indices: number[]) => {
    if (indices.length === 0) return;
    const idxSet = new Set(indices);
    onChangeDraft((prev) => ({
      ...prev,
      entries: prev.entries.map((e, i) =>
        idxSet.has(i)
          ? applyEntryClassification(
              e,
              'INCLUDED_IN_PACKAGE',
              currentUser.username,
              `Subsumed under ${packageAdvice.packageRowDescription || 'CGHS Package'}`,
              { packageCoveredBy: packageAdvice.packageRowDescription }
            )
          : e
      ),
    }));
    onLogAudit(
      'PACKAGE_SUBSUMED',
      `Marked ${indices.length} item(s) as Included in Package (${packageAdvice.packageRowDescription || 'CGHS Package'})`
    );
    onToast(`Marked ${indices.length} row(s) as Included in Package.`, 'success');
  };

  const moveEntry = (idx: number, direction: -1 | 1) => {
    const target = idx + direction;
    onChangeDraft((prev) => {
      if (target < 0 || target >= prev.entries.length) return prev;
      const next = [...prev.entries];
      const temp = next[idx];
      next[idx] = next[target];
      next[target] = temp;
      return { ...prev, entries: reindexSerial(next) };
    });
    setActiveRowIdx(target);
  };

  const insertEntryAfter = (afterIdx: number) => {
    onChangeDraft((prev) => {
      const blank: AuditEntry = {
        srNo: afterIdx + 2,
        billPage: prev.entries[afterIdx]?.billPage || 1,
        date: '',
        treatment: 'Manual Entry',
        cghsName: '',
        qty: 1,
        billedRate: 0,
        billedAmount: 0,
        discount: 0,
        cghsCode: '',
        cghsRate: null,
        confidence: '',
        status: 'Pending',
        remarks: 'Inserted manually',
      };
      const next = [
        ...prev.entries.slice(0, afterIdx + 1),
        blank,
        ...prev.entries.slice(afterIdx + 1),
      ];
      return { ...prev, entries: reindexSerial(next) };
    });
  };

  const addManualEntry = () => {
    onChangeDraft((prev) => ({
      ...prev,
      entries: reindexSerial([
        ...prev.entries,
        {
          srNo: prev.entries.length + 1,
          billPage: 1,
          date: '',
          treatment: 'Manual Entry',
          cghsName: '',
          qty: 1,
          billedRate: 0,
          billedAmount: 0,
          discount: 0,
          cghsCode: '',
          cghsRate: null,
          confidence: '',
          status: 'Pending',
          remarks: 'Manually added',
        },
      ]),
    }));
  };

  const deleteEntry = (idx: number) => {
    onChangeDraft((prev) => ({
      ...prev,
      entries: reindexSerial(prev.entries.filter((_, i) => i !== idx)),
    }));
  };

  const summary = useMemo(() => summarizeAuditEntries(draft.entries), [draft.entries]);
  const packageAdvice = useMemo(
    () => evaluatePackageInclusions(draft.entries, draft.claimType),
    [draft.entries, draft.claimType]
  );
  const pendingOtherChargesCount = useMemo(
    () => otherCharges.filter((o) => o.decision === 'pending').length,
    [otherCharges]
  );
  const readiness = useMemo(
    () =>
      getAuditReconciliationReadiness(draft.entries, {
        pendingOtherChargesCount,
      }),
    [draft.entries, pendingOtherChargesCount]
  );
  const treatmentPeriodAnalysis = useMemo(
    () =>
      analyzeTreatmentPeriodForCghsRates(
        draft.treatmentPeriod,
        draft.hospitalBillDate,
        draft.entries
      ),
    [draft.treatmentPeriod, draft.hospitalBillDate, draft.entries]
  );
  const treatmentPeriodParts = useMemo(
    () => parseTreatmentPeriodRange(draft.treatmentPeriod),
    [draft.treatmentPeriod]
  );
  const cghsOmRef = useMemo(
    () => draft.cghsRateEffectiveDate?.trim() || treatmentPeriodAnalysis.omReference,
    [draft.cghsRateEffectiveDate, treatmentPeriodAnalysis.omReference]
  );

  const cghsModalMatches = useMemo(() => {
    if (selectorEntryIdx === null) return [];
    const q = cghsSearch.toLowerCase();
    return cghsMaster
      .filter(
        (r) =>
          r.tier === draft.tier &&
          r.facility === draft.facility &&
          r.ward === activeWard &&
          (r.procedure_name.toLowerCase().includes(q) ||
            r.cghs_code.toLowerCase().includes(q))
      )
      .slice(0, 100);
  }, [selectorEntryIdx, cghsSearch, cghsMaster, draft.tier, draft.facility, activeWard]);

  const confirmRowOcrAndRematch = (idx: number) => {
    onChangeDraft((prev) => {
      const next = [...prev.entries];
      const current = next[idx];
      if (!current) return prev;
      const confirmedRow: AuditEntry = {
        ...current,
        manuallyConfirmed: true,
        ocrUncertain: false,
      };
      const [rematched] = matchEntriesWithMaster(
        [confirmedRow],
        cghsMaster,
        prev.tier,
        prev.facility,
        prev.wardOverride || computeWard(prev.basicPay, config) || 'GENERAL WARD'
      );
      next[idx] = { ...rematched, srNo: idx + 1 };
      return { ...prev, entries: next };
    });
    setPendingSaveConfirm(false);
    onToast(`Row ${idx + 1} confirmed and matched against CGHS Master.`, 'info');
  };

  const handleOtherChargeDecision = (
    chargeId: string,
    decision: 'included' | 'excluded'
  ) => {
    const target = otherCharges.find((o) => o.id === chargeId);
    if (!target) return;

    setOtherCharges((prev) =>
      prev.map((o) =>
        o.id === chargeId
          ? {
              ...o,
              decision,
              exclusionReason:
                decision === 'excluded'
                  ? o.chargeNature === 'billing_adjustment'
                    ? 'Non-medical billing/rupee adjustment excluded'
                    : 'Administrative/registration fee excluded'
                  : undefined,
            }
          : o
      )
    );

    if (decision === 'included') {
      const newEntryRaw: AuditEntry = {
        srNo: draft.entries.length + 1,
        billPage: target.billPage,
        date: '',
        treatment: target.treatment,
        cghsName: '',
        qty: target.qty || 1,
        billedRate: target.billedAmount / Math.max(1, target.qty || 1),
        billedAmount: target.billedAmount,
        discount: target.discount || 0,
        cghsCode: '',
        cghsRate: null,
        confidence: '',
        status: 'Pending',
        remarks: `Included from Other Charges (${target.chargeNature.replace('_', ' ')})`,
        sectionName: target.sectionName,
        chargeNature: target.chargeNature,
        manuallyConfirmed: true,
        sourceCoords: target.sourceCoords,
      };
      const [matchedNew] = matchEntriesWithMaster(
        [newEntryRaw],
        cghsMaster,
        draft.tier,
        draft.facility,
        activeWard
      );
      onChangeDraft((prev) => {
        const alreadyExists = prev.entries.some(
          (e) =>
            e.treatment === target.treatment &&
            e.billedAmount === target.billedAmount &&
            e.billPage === target.billPage &&
            e.chargeNature === target.chargeNature
        );
        if (alreadyExists) return prev;
        return { ...prev, entries: reindexSerial([...prev.entries, matchedNew]) };
      });
      onToast(`Included "${target.treatment}" in Serial Audit Entries.`, 'info');
    } else {
      onChangeDraft((prev) => ({
        ...prev,
        entries: reindexSerial(
          prev.entries.filter(
            (e) =>
              !(
                e.treatment === target.treatment &&
                e.billedAmount === target.billedAmount &&
                e.billPage === target.billPage &&
                e.chargeNature === target.chargeNature
              )
          )
        ),
      }));
    }
    setPendingSaveConfirm(false);
  };

  const otherChargesPendingTotal = useMemo(
    () =>
      otherCharges
        .filter((o) => o.decision !== 'included')
        .reduce((s, o) => s + (Number(o.billedAmount) || 0), 0),
    [otherCharges]
  );

  const saveValidationIssues = useMemo(() => {
    const unverifiedOcr = draft.entries.filter(
      (e) => e.ocrUncertain && !e.manuallyConfirmed
    ).length;
    const manualReview = draft.entries.filter(
      (e) => e.status === 'Pending' && Boolean(e.suggestedMatches?.length)
    ).length;
    const mismatchedSections = sectionReconciliations.filter((s) => !s.matched).length;
    const pendingOther = otherCharges.filter((o) => o.decision === 'pending').length;
    return {
      unverifiedOcr,
      manualReview,
      mismatchedSections,
      pendingOther,
      hasAny: unverifiedOcr + manualReview + mismatchedSections + pendingOther > 0,
    };
  }, [draft.entries, sectionReconciliations, otherCharges]);

  const handleSave = async (forceSave = false) => {
    if (savingBill) return;
    if (draft.entries.length === 0) {
      onToast('No entries to save.', 'warning');
      return;
    }
    if (!forceSave && saveValidationIssues.hasAny) {
      setPendingSaveConfirm(true);
      onToast(
        'Some extracted rows or reconciliation checks need confirmation before Final Save.',
        'warning'
      );
      return;
    }
    setPendingSaveConfirm(false);
    const normalizedEntries = reindexSerial(draft.entries).map((e) => ({
      ...e,
      date: e.date && e.date.trim() ? normalizeBillDate(e.date, e.date.trim()) : '',
      dateMissing: false,
    }));
    const billRef = draft.billRef.trim() || 'BILL-' + Date.now();
    const bill: BillRecord = {
      id: draft.editingBillId || 'bill-' + Date.now(),
      billRef,
      empName: draft.empName.trim() || 'Unknown',
      empRank: (draft.empRank || '').trim(),
      cisfNo: draft.cisfNo.trim(),
      patientName: (draft.patientName || '').trim(),
      patientRelationship: (draft.patientRelationship || '').trim(),
      hospital: draft.hospital.trim() || 'Unknown',
      hospitalBillNo: (draft.hospitalBillNo || '').trim(),
      hospitalBillDate: draft.hospitalBillDate ? normalizeBillDate(draft.hospitalBillDate, draft.hospitalBillDate.trim()) : '',
      treatmentPeriod: (draft.treatmentPeriod || '').trim(),
      claimType: draft.claimType || '',
      cghsRateEffectiveDate: cghsOmRef,
      city: draft.city.trim(),
      cityClass: draft.cityClass,
      tier: draft.tier,
      facility: draft.facility,
      ward: activeWard,
      basicPay: Number(draft.basicPay) || 0,
      entries: normalizedEntries,
      totalBilled: summary.billed,
      grossBilledAmount: summary.grossBilled,
      billAdjustmentsAmount: summary.billAdjustments,
      totalPayable: summary.payable,
      totalDeduction: summary.deduction,
      cghsMatchedAmount: summary.cghsMatchedAmount,
      medicineAllowedAmount: summary.medicineAllowedAmount,
      consumablesAllowedAmount: summary.consumablesAllowedAmount,
      cghsCeilingDeduction: summary.cghsCeilingDeduction,
      nonAdmissibleAmount: summary.nonAdmissibleAmount,
      includedInPackageAmount: summary.includedInPackageAmount,
      pendingVerificationAmount: summary.pendingVerificationAmount,
      totalAdmissibleAmount: summary.totalAdmissibleAmount,
      status: 'Finalized',
      auditDate: draft.originalAuditDate || new Date().toISOString(),
      auditedBy: draft.originalAuditedBy || currentUser.username,
      documents: [],
    };
    const ok = await onSaveBill(bill);
    if (ok !== false) {
      clearTempFiles();
      clearTransientDiagnostics();
      setClearedAfterOcrMsg(null);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const activePreviewFile = tempFiles[previewPageIdx] || tempFiles[0];
  const activePreviewUrl = activePreviewFile ? activePreviewFile.data : '';

  const handleDownloadActiveFile = () => {
    if (!activePreviewFile || !activePreviewUrl) {
      onToast('Document preview unavailable.', 'error');
      return;
    }
    const a = document.createElement('a');
    a.href = activePreviewUrl;
    a.download = activePreviewFile.name || 'bill-document';
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.click();
  };

  return (
    <div className="grid lg:grid-cols-3 gap-6">
      {/* Left Sidebar Inputs */}
      <div className="lg:col-span-1 space-y-4">
        <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-3">
          <h3 className="font-display font-bold text-slate-900 flex items-center gap-2 text-sm">
            <IdCard className="w-4 h-4 text-blue-700" />
            <span>Beneficiary Details</span>
          </h3>
          <div>
            <label className="text-xs font-medium text-slate-600 mb-1 block">
              Employee Name
            </label>
            <input
              type="text"
              value={draft.empName}
              onChange={(e) => onChangeDraft((p) => ({ ...p, empName: e.target.value }))}
              placeholder="Full name"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
            />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-xs font-medium text-slate-600 mb-1 block">
                Rank / Designation
              </label>
              <input
                type="text"
                value={draft.empRank || ''}
                onChange={(e) => onChangeDraft((p) => ({ ...p, empRank: e.target.value }))}
                placeholder="e.g., Ct / ASI / SI"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600 mb-1 block">
                CISF Number
              </label>
              <input
                type="text"
                value={draft.cisfNo}
                onChange={(e) => onChangeDraft((p) => ({ ...p, cisfNo: e.target.value }))}
                placeholder="2100012345"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg font-mono"
              />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-xs font-medium text-slate-600 mb-1 block">
                Patient Name
              </label>
              <input
                type="text"
                value={draft.patientName || ''}
                onChange={(e) => onChangeDraft((p) => ({ ...p, patientName: e.target.value }))}
                placeholder="Defaults to Self if same"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600 mb-1 block">
                Relationship
              </label>
              <select
                value={draft.patientRelationship || ''}
                onChange={(e) =>
                  onChangeDraft((p) => ({ ...p, patientRelationship: e.target.value }))
                }
                aria-label="Patient Relationship"
                className="w-full px-2.5 py-2 text-sm border border-slate-300 rounded-lg bg-white"
              >
                <option value="">Not Verified</option>
                <option value="Self">Self</option>
                <option value="Spouse">Spouse</option>
                <option value="Son">Son</option>
                <option value="Daughter">Daughter</option>
                <option value="Father">Father</option>
                <option value="Mother">Mother</option>
              </select>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-xs font-medium text-slate-600 mb-1 block">
                Claim Ref No.
              </label>
              <input
                type="text"
                value={draft.billRef}
                onChange={(e) => onChangeDraft((p) => ({ ...p, billRef: e.target.value }))}
                placeholder="Auto if empty"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg font-mono"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600 mb-1 block">
                Basic Pay (₹)
              </label>
              <input
                type="number"
                value={draft.basicPay}
                onChange={(e) => onChangeDraft((p) => ({ ...p, basicPay: e.target.value }))}
                placeholder="e.g., 55000"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums"
              />
            </div>
          </div>
          <div className="p-3 bg-slate-50 rounded-lg border border-slate-200 flex items-center justify-between">
            <div>
              <div className="text-xs text-slate-500">Active Ward</div>
              <div
                className={`font-semibold text-sm ${
                  draft.wardOverride ? 'text-amber-700' : 'text-blue-800'
                }`}
              >
                {draft.wardOverride
                  ? `${draft.wardOverride} (Manual)`
                  : autoWard || 'GENERAL WARD (Default)'}
              </div>
            </div>
            <select
              value={draft.wardOverride}
              onChange={(e) => handleWardOverride(e.target.value)}
              aria-label="Manual ward override"
              className="px-2 py-1 text-xs border border-slate-300 rounded bg-white"
            >
              <option value="">Auto</option>
              <option value="GENERAL WARD">General</option>
              <option value="SEMI PRIVATE WARD">Semi-Private</option>
              <option value="PRIVATE WARD">Private</option>
            </select>
          </div>
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-3">
          <h3 className="font-display font-bold text-slate-900 flex items-center gap-2 text-sm">
            <Hospital className="w-4 h-4 text-amber-700" />
            <span>Hospital Details</span>
          </h3>
          <div>
            <label className="text-xs font-medium text-slate-600 mb-1 block">
              Hospital Name
            </label>
            <input
              type="text"
              value={draft.hospital}
              onChange={(e) => onChangeDraft((p) => ({ ...p, hospital: e.target.value }))}
              placeholder="Hospital name"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
            />
          </div>
          <div>
            <label className="text-xs font-medium text-slate-600 mb-1 block">City</label>
            <input
              type="text"
              value={draft.city}
              onChange={(e) => onChangeDraft((p) => ({ ...p, city: e.target.value }))}
              placeholder="City name"
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg"
            />
          </div>
          <div className="grid grid-cols-3 gap-2">
            <div>
              <label className="text-xs font-medium text-slate-600 mb-1 block">Class</label>
              <select
                value={draft.cityClass}
                onChange={(e) => onChangeDraft((p) => ({ ...p, cityClass: e.target.value }))}
                className="w-full px-2 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                <option>X-City</option>
                <option>Y-City</option>
                <option>Z-City</option>
              </select>
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600 mb-1 block">Tier</label>
              <select
                value={draft.tier}
                onChange={(e) => onChangeDraft((p) => ({ ...p, tier: e.target.value }))}
                className="w-full px-2 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                <option>TIER I</option>
                <option>TIER II</option>
                <option>TIER III</option>
              </select>
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600 mb-1 block">
                Facility
              </label>
              <select
                value={draft.facility}
                onChange={(e) => onChangeDraft((p) => ({ ...p, facility: e.target.value }))}
                className="w-full px-2 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                <option>NABH</option>
                <option>NON-NABH</option>
              </select>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-xs font-medium text-slate-600 mb-1 block">
                Hospital Bill No.
              </label>
              <input
                type="text"
                value={draft.hospitalBillNo || ''}
                onChange={(e) => onChangeDraft((p) => ({ ...p, hospitalBillNo: e.target.value }))}
                placeholder="Bill / Invoice No."
                className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg font-mono"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600 mb-1 block">
                Hospital Bill Date
              </label>
              <input
                type="text"
                value={draft.hospitalBillDate || ''}
                onChange={(e) =>
                  onChangeDraft((p) => ({ ...p, hospitalBillDate: e.target.value }))
                }
                onBlur={() =>
                  onChangeDraft((p) => ({
                    ...p,
                    hospitalBillDate: p.hospitalBillDate
                      ? normalizeBillDate(p.hospitalBillDate, p.hospitalBillDate.trim())
                      : '',
                  }))
                }
                placeholder="DD-MM-YYYY"
                className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg tabular-nums font-mono"
              />
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <div>
              <label className="text-xs font-medium text-slate-600 mb-1 block">
                Treatment From Date
              </label>
              <input
                type="text"
                value={treatmentPeriodParts.from}
                onChange={(e) =>
                  onChangeDraft((p) => {
                    const cur = parseTreatmentPeriodRange(p.treatmentPeriod);
                    return {
                      ...p,
                      treatmentPeriod: formatTreatmentPeriodRange(e.target.value, cur.to),
                    };
                  })
                }
                onBlur={(e) =>
                  onChangeDraft((p) => {
                    const cur = parseTreatmentPeriodRange(p.treatmentPeriod);
                    const normFrom = e.target.value.trim()
                      ? normalizeBillDate(e.target.value, e.target.value.trim())
                      : '';
                    return {
                      ...p,
                      treatmentPeriod: formatTreatmentPeriodRange(normFrom, cur.to),
                    };
                  })
                }
                placeholder="DD-MM-YYYY"
                className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg tabular-nums font-mono"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600 mb-1 block">
                Treatment To Date
              </label>
              <input
                type="text"
                value={treatmentPeriodParts.to}
                onChange={(e) =>
                  onChangeDraft((p) => {
                    const cur = parseTreatmentPeriodRange(p.treatmentPeriod);
                    return {
                      ...p,
                      treatmentPeriod: formatTreatmentPeriodRange(cur.from, e.target.value),
                    };
                  })
                }
                onBlur={(e) =>
                  onChangeDraft((p) => {
                    const cur = parseTreatmentPeriodRange(p.treatmentPeriod);
                    const normTo = e.target.value.trim()
                      ? normalizeBillDate(e.target.value, e.target.value.trim())
                      : '';
                    return {
                      ...p,
                      treatmentPeriod: formatTreatmentPeriodRange(cur.from, normTo),
                    };
                  })
                }
                placeholder="DD-MM-YYYY"
                className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg tabular-nums font-mono"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-slate-600 mb-1 block">
                Claim Type
              </label>
              <select
                value={draft.claimType || ''}
                onChange={(e) =>
                  onChangeDraft((p) => ({
                    ...p,
                    claimType: e.target.value as 'IPD' | 'OPD' | '',
                  }))
                }
                aria-label="Claim Type"
                className="w-full px-2.5 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                <option value="">Auto / Not Set</option>
                <option value="OPD">OPD</option>
                <option value="IPD">IPD</option>
              </select>
            </div>
          </div>
          <div className="text-[11px] bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5 text-slate-600">
            <span className="font-semibold text-slate-700">CGHS OM Ref:</span> {cghsOmRef}
          </div>
          {(treatmentPeriodAnalysis.crossesRevision || treatmentPeriodAnalysis.invalidRange) &&
            treatmentPeriodAnalysis.warning && (
              <div className="text-[11px] bg-amber-50 border border-amber-300 rounded-lg px-2.5 py-1.5 text-amber-900 flex items-start gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0 mt-0.5" />
                <span>{treatmentPeriodAnalysis.warning}</span>
              </div>
            )}
        </div>

        <div className="bg-white rounded-xl border border-slate-200 p-5">
          <div className="flex items-center justify-between gap-2 mb-3">
            <h3 className="font-display font-bold text-slate-900 flex items-center gap-2 text-sm">
              <Upload className="w-4 h-4 text-emerald-700" />
              <span>Medical Bill Input</span>
            </h3>
            <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded-lg text-xs">
              <button
                type="button"
                onClick={() => setInputMode('upload')}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                  inputMode === 'upload'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Scan / PDF
              </button>
              <button
                type="button"
                onClick={() => setInputMode('paste')}
                className={`px-2.5 py-1 rounded-md font-medium transition-colors ${
                  inputMode === 'paste'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Paste Text
              </button>
            </div>
          </div>

          {inputMode === 'upload' ? (
            <>
              <div
                onClick={() => fileInputRef.current?.click()}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  handleFilesSelected(e.dataTransfer.files);
                }}
                className={`border-2 border-dashed rounded-xl p-5 text-center cursor-pointer transition-colors ${
                  dragOver
                    ? 'border-blue-600 bg-blue-50'
                    : 'border-slate-300 hover:border-slate-400'
                }`}
              >
                <Upload className="w-7 h-7 text-slate-400 mx-auto mb-2" />
                <div className="text-xs font-medium text-slate-700">
                  Drop bill pages here in serial order or click to browse
                </div>
                <div className="text-[11px] text-slate-500 mt-1">
                  JPG, PNG, PDF · Multi-page sequential scan
                </div>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".jpg,.jpeg,.png,.pdf"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    handleFilesSelected(e.target.files);
                    e.target.value = '';
                  }}
                />
                <input
                  ref={replaceInputRef}
                  type="file"
                  accept=".jpg,.jpeg,.png,.pdf"
                  className="hidden"
                  onChange={(e) => {
                    handleReplaceFileSelected(e.target.files);
                    e.target.value = '';
                  }}
                />
              </div>

              {/* Mobile Camera Scanner (Device-Aware + WebRTC) & System Printer/Scanner Triggers */}
              <div className="mt-3 space-y-2">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={extracting}
                    onClick={handleOpenCameraScanner}
                    className="w-full py-2.5 px-3 bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white rounded-lg text-xs font-semibold flex items-center justify-center gap-2 transition-colors"
                  >
                    <Smartphone className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span className="truncate">Scan Documents Using Mobile Camera</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setSystemScannerOpen(true)}
                    className="w-full py-2.5 px-3 bg-blue-700 hover:bg-blue-800 text-white rounded-lg text-xs font-semibold flex items-center justify-center gap-2 transition-colors"
                  >
                    <Printer className="w-4 h-4 text-blue-100 shrink-0" />
                    <span className="truncate">Scan Using System Printer / Scanner</span>
                  </button>
                </div>

                {extracting && scanProgress && (
                  <div className="p-2.5 bg-blue-50 border border-blue-200 rounded-lg text-[11px] text-blue-900 flex items-center justify-between gap-2">
                    <span className="font-medium truncate">{scanProgress}</span>
                    <button
                      type="button"
                      onClick={handleCancelScan}
                      className="text-red-700 hover:underline font-semibold shrink-0"
                    >
                      Cancel
                    </button>
                  </div>
                )}

                {!extracting && (
                  <p className="text-[11px] text-slate-500 leading-snug">
                    {deviceCaps.isMobileOrTablet
                      ? 'Mobile detected: Opens rear camera directly with local browser OCR.'
                      : 'Desktop detected: Pairs phone via WebRTC live stream or uses local webcam with browser OCR.'}
                  </p>
                )}
              </div>

              {tempFiles.length > 0 && (
                <div className="mt-3 space-y-1.5">
                  {tempFiles.map((f, i) => (
                    <div
                      key={`${f.id || f.mobileDocId || f.name}-${i}`}
                      className="flex items-center gap-2 p-2 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                    >
                      <span className="font-mono text-[11px] font-semibold text-slate-500 shrink-0">
                        P{i + 1}
                      </span>
                      {f.type.startsWith('image') ? (
                        <img
                          src={f.data}
                          alt={f.name}
                          className="w-7 h-7 object-cover rounded border border-slate-300 bg-white shrink-0"
                        />
                      ) : (
                        <div className="w-7 h-7 rounded border border-red-200 bg-red-50 flex items-center justify-center shrink-0">
                          <FileText className="w-3.5 h-3.5 text-red-600" />
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setPreviewPageIdx(i);
                          setShowBillPreview(true);
                        }}
                        className="flex-1 truncate text-left text-slate-700 hover:text-blue-700 hover:underline"
                      >
                        {f.name}
                      </button>
                      {f.source === 'mobile' && (
                        <span
                          title="Received via mobile camera (memory only)"
                          className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 shrink-0"
                        >
                          Mobile
                        </span>
                      )}
                      <button
                        type="button"
                        onClick={() => {
                          setReplaceIndex(i);
                          replaceInputRef.current?.click();
                        }}
                        title="Replace file"
                        aria-label="Replace file"
                        className="text-slate-500 hover:text-blue-700 p-0.5"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          revokeBlobUrl(f.data);
                          setTempFiles((prev) => prev.filter((_, idx) => idx !== i));
                          if (previewPageIdx >= i && previewPageIdx > 0) {
                            setPreviewPageIdx(previewPageIdx - 1);
                          }
                        }}
                        aria-label="Remove file"
                        className="text-red-600 hover:text-red-800 p-0.5"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="mt-4 flex items-center gap-2">
                <button
                  type="button"
                  disabled={tempFiles.length === 0 || extracting}
                  onClick={handleProcessBill}
                  className="flex-1 bg-blue-700 hover:bg-blue-800 disabled:opacity-50 text-white py-2.5 px-4 rounded-lg text-sm font-semibold flex items-center justify-center gap-2"
                >
                  <Sparkles className="w-4 h-4" />
                  <span>
                    {extracting
                      ? scanProgress || 'Scanning Bill Serially...'
                      : 'Extract & Match Serially'}
                  </span>
                </button>
                {extracting && (
                  <button
                    type="button"
                    onClick={handleCancelScan}
                    className="px-3 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </>
          ) : (
            <>
              <textarea
                rows={7}
                value={pastedText}
                onChange={(e) => setPastedText(e.target.value)}
                placeholder={'Paste bill rows (tab or space separated):\n1\tICU Bed Charges (26-06-2026 to 27-06-2026)\t2 Days\t13,000\n2\tDoctor Visit Charge – Dr. Sanjeev Kumar\t1\t800'}
                className="w-full px-3 py-2 text-xs font-mono border border-slate-300 rounded-lg focus:ring-2 focus:ring-blue-600 outline-none"
              />
              <button
                type="button"
                disabled={!pastedText.trim() || extracting}
                onClick={handleProcessPastedBill}
                className="w-full mt-3 bg-blue-700 hover:bg-blue-800 disabled:opacity-50 text-white py-2.5 px-4 rounded-lg text-sm font-semibold flex items-center justify-center gap-2"
              >
                <Sparkles className="w-4 h-4" />
                <span>{extracting ? 'Parsing...' : 'Parse & Match Serially'}</span>
              </button>
            </>
          )}

          {clearedAfterOcrMsg && (
            <div className="mt-3 text-xs text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg p-2.5">
              {clearedAfterOcrMsg}
            </div>
          )}

          {extractError && (
            <div className="mt-3 text-xs text-red-800 bg-red-50 border border-red-200 rounded-lg p-2.5">
              {extractError}
            </div>
          )}

          <p className="mt-3 text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded-lg p-2.5">
            Items are extracted strictly top-to-bottom as printed on your bill for line-by-line cross-checking.
          </p>
        </div>
      </div>

      {/* Right Column: Summary + Bill Cross-Check Preview + Serial Audit Table */}
      <div className="lg:col-span-2 space-y-4">
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
          <div className="bg-white rounded-xl border border-slate-200 p-3">
            <div className="text-[11px] font-medium text-slate-500">CGHS Rate Admissible</div>
            <div className="font-display font-bold text-blue-700 tabular-nums mt-0.5 text-sm">
              {inr(summary.cghsMatchedAmount)}
            </div>
          </div>
          <div className="bg-white rounded-xl border border-emerald-200 p-3">
            <div className="text-[11px] font-medium text-emerald-700 flex items-center justify-between gap-1">
              <span>Medicine / Vaccine</span>
              {summary.medicineAllowedCount > 0 && (
                <span className="text-[10px] font-semibold bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded">
                  {summary.medicineAllowedCount}
                </span>
              )}
            </div>
            <div className="font-display font-bold text-emerald-700 tabular-nums mt-0.5 text-sm">
              {inr(summary.medicineAllowedAmount)}
            </div>
            {summary.consumablesAllowedAmount > 0 && (
              <div className="text-[10px] text-teal-700 tabular-nums mt-0.5">
                + Consumables: {inr(summary.consumablesAllowedAmount)}
              </div>
            )}
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-3">
            <div className="text-[11px] font-medium text-slate-500">Net Billed Amount</div>
            <div className="font-display font-bold text-slate-900 tabular-nums mt-0.5 text-sm">
              {inr(summary.netBilled)}
            </div>
            {summary.billAdjustments !== 0 && (
              <div className="text-[10px] text-slate-500 tabular-nums mt-0.5">
                Gross {inr(summary.grossBilled)} · Adj {inr(summary.billAdjustments)}
              </div>
            )}
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-3">
            <div className="text-[11px] font-medium text-slate-500">Total Deduction</div>
            <div className="font-display font-bold text-amber-700 tabular-nums mt-0.5 text-sm">
              {inr(summary.deduction)}
            </div>
            {summary.pendingVerificationAmount > 0 && (
              <div className="text-[10px] font-medium text-orange-700 tabular-nums mt-0.5">
                Pending Verify: {inr(summary.pendingVerificationAmount)}
              </div>
            )}
          </div>
          <div className="bg-emerald-50/70 rounded-xl border border-emerald-300 p-3 col-span-2 sm:col-span-1">
            <div className="text-[11px] font-semibold text-emerald-900">Final Admissible</div>
            <div className="font-display font-bold text-emerald-800 tabular-nums mt-0.5 text-sm">
              {inr(summary.payable)}
            </div>
            <div className="text-[10px] text-emerald-700 tabular-nums mt-0.5">
              Variance: {inr(summary.unreconciledDifference)}
            </div>
          </div>
        </div>

        {draft.entries.length > 0 && (
          <div className="bg-white rounded-xl border border-slate-200 px-3.5 py-2.5 flex items-center justify-between flex-wrap gap-2 text-[11px] tabular-nums">
            <div className="flex items-center gap-3 flex-wrap text-slate-600">
              <span>
                Ceiling Ded.: <strong className="text-amber-700">{inr(summary.cghsCeilingDeduction)}</strong>
              </span>
              <span>
                Non-Admissible: <strong className="text-red-700">{inr(summary.nonAdmissibleAmount)}</strong>
              </span>
              <span>
                In Package: <strong className="text-purple-700">{inr(summary.includedInPackageAmount)}</strong>
              </span>
              <span>
                Pending Verify ({summary.pendingVerificationCount}):{' '}
                <strong className={summary.pendingVerificationCount > 0 ? 'text-orange-700' : 'text-slate-700'}>
                  {inr(summary.pendingVerificationAmount)}
                </strong>
              </span>
            </div>
            <div
              className={`font-semibold px-2 py-0.5 rounded border ${
                readiness.canExportFinalPdf
                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                  : 'bg-amber-50 text-amber-800 border-amber-200'
              }`}
            >
              {readiness.canExportFinalPdf
                ? '100% Reconciled · Final PDF Ready'
                : `Final PDF Locked (${readiness.blockers.length} check${readiness.blockers.length === 1 ? '' : 's'})`}
            </div>
          </div>
        )}

        {packageAdvice.hasActivePackage && packageAdvice.subsumedCandidateRows.length > 0 && (
          <div className="bg-purple-50 border border-purple-200 rounded-xl px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap text-xs text-purple-900">
            <div>
              <span className="font-semibold">CGHS Package Check:</span>{' '}
              {packageAdvice.packageRowDescription} detected —{' '}
              {packageAdvice.subsumedCandidateRows.length} routine/consumable/medicine row(s) (Sr.{' '}
              {packageAdvice.subsumedCandidateRows.map((c) => c.idx + 1).join(', ')}) may be
              subsumed inside the package.
            </div>
            <button
              type="button"
              onClick={() =>
                handleMarkPackageSubsumedRows(
                  packageAdvice.subsumedCandidateRows.map((c) => c.idx)
                )
              }
              className="px-2.5 py-1 bg-purple-700 hover:bg-purple-800 text-white rounded-lg text-[11px] font-semibold shrink-0"
            >
              Mark Subsumed as Included in Package
            </button>
          </div>
        )}

        {/* Temporary Bill Scan Cross-Check Viewer (strictly in-memory until Final Save) */}
        {tempFiles.length > 0 && showBillPreview && activePreviewFile && (
          <div
            className={
              previewFullPage
                ? 'fixed inset-0 z-40 bg-white flex flex-col overflow-hidden'
                : 'bg-white rounded-xl border border-slate-200 overflow-hidden'
            }
          >
            <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between flex-wrap gap-2 bg-slate-50">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-xs font-semibold text-slate-800">
                  Temporary Bill Preview (Browser RAM Only · Cleared on Save)
                </span>
                <div className="flex items-center gap-1">
                  {tempFiles.map((f, idx) => (
                    <button
                      key={`${f.name}-tab-${idx}`}
                      type="button"
                      onClick={() => {
                        setPreviewPageIdx(idx);
                        setPreviewImgDims(null);
                      }}
                      className={`px-2 py-1 text-xs rounded font-medium ${
                        previewPageIdx === idx
                          ? 'bg-blue-700 text-white'
                          : 'bg-white border border-slate-300 text-slate-700 hover:bg-slate-100'
                      }`}
                    >
                      Page {idx + 1}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center gap-1.5">
                {activePreviewFile.type.startsWith('image/') && (
                  <>
                    <button
                      type="button"
                      onClick={() => setPreviewZoom((z) => Math.max(50, z - 25))}
                      title="Zoom out"
                      className="p-1.5 bg-white border border-slate-300 rounded hover:bg-slate-100 text-slate-700"
                    >
                      <ZoomOut className="w-3.5 h-3.5" />
                    </button>
                    <span className="text-xs font-mono tabular-nums text-slate-600 px-1">
                      {previewZoom}%
                    </span>
                    <button
                      type="button"
                      onClick={() => setPreviewZoom((z) => Math.min(250, z + 25))}
                      title="Zoom in"
                      className="p-1.5 bg-white border border-slate-300 rounded hover:bg-slate-100 text-slate-700"
                    >
                      <ZoomIn className="w-3.5 h-3.5" />
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={handleDownloadActiveFile}
                  title="Download temporary document"
                  className="px-2.5 py-1 bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 rounded text-xs font-medium flex items-center gap-1"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Download</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewFullPage((v) => !v)}
                  className="px-2.5 py-1 bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 rounded text-xs font-medium flex items-center gap-1"
                >
                  {previewFullPage ? (
                    <>
                      <Minimize2 className="w-3.5 h-3.5" />
                      <span>Exit Full Page</span>
                    </>
                  ) : (
                    <>
                      <Maximize2 className="w-3.5 h-3.5" />
                      <span>Full Page</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setPreviewFullPage(false);
                    setShowBillPreview(false);
                  }}
                  className="px-2 py-1 text-xs font-medium text-slate-600 hover:text-slate-900 flex items-center gap-1"
                >
                  <EyeOff className="w-3.5 h-3.5" />
                  <span>Hide Scan</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    clearTempFiles();
                    onToast('Temporary scanned bill cleared from memory.', 'info');
                  }}
                  className="px-2 py-1 text-xs font-medium text-red-700 hover:text-red-900"
                >
                  Clear Scan
                </button>
              </div>
            </div>

            <div
              className={
                previewFullPage
                  ? 'flex-1 overflow-auto bg-slate-100 p-4 flex justify-center'
                  : 'max-h-72 overflow-auto bg-slate-100 p-3 flex justify-center'
              }
            >
              {activePreviewFile.type.startsWith('image/') ? (
                <div
                  className="relative inline-block self-start"
                  style={{ width: `${previewZoom}%`, maxWidth: 'none' }}
                >
                  <img
                    src={activePreviewUrl}
                    alt={`Uploaded bill page ${previewPageIdx + 1}`}
                    onLoad={(e) => {
                      const el = e.currentTarget;
                      if (el.naturalWidth && el.naturalHeight) {
                        setPreviewImgDims({ w: el.naturalWidth, h: el.naturalHeight });
                      }
                    }}
                    className="w-full h-auto block rounded border border-slate-300 shadow-xs bg-white"
                  />
                  {(() => {
                    const activeEntry = activeRowIdx !== null ? draft.entries[activeRowIdx] : undefined;
                    const coords = activeEntry?.sourceCoords;
                    const region = ocrDiagnostics?.detectedRegions.find(
                      (r) => r.page === previewPageIdx + 1
                    );
                    if (!coords || coords.page !== previewPageIdx + 1 || !previewImgDims) {
                      return null;
                    }
                    // Map OCR space (~2800px height max) back proportionally into preview image percentages
                    const scaleMax = Math.max(previewImgDims.w, previewImgDims.h);
                    const normMax = scaleMax > 2800 ? 2800 : scaleMax < 2100 ? Math.min(2400, scaleMax * 2.4) : scaleMax;
                    const ocrW = Math.round((previewImgDims.w / Math.max(1, scaleMax)) * normMax);
                    const ocrH = Math.round((previewImgDims.h / Math.max(1, scaleMax)) * normMax);
                    const effW = Math.max(coords.x1, ocrW);
                    const effH = Math.max(region?.endY ? region.endY + 120 : coords.y1, ocrH);
                    const leftPct = Math.max(0, Math.min(95, (coords.x0 / effW) * 100));
                    const topPct = Math.max(0, Math.min(98, (coords.y0 / effH) * 100));
                    const widthPct = Math.max(5, Math.min(100 - leftPct, ((coords.x1 - coords.x0) / effW) * 100));
                    const heightPct = Math.max(1.2, Math.min(20, ((coords.y1 - coords.y0) / effH) * 100));
                    return (
                      <div
                        aria-hidden="true"
                        className="pointer-events-none absolute border-2 border-blue-600 bg-blue-500/15 rounded-xs"
                        style={{
                          left: `${leftPct}%`,
                          top: `${topPct}%`,
                          width: `${widthPct}%`,
                          height: `${heightPct}%`,
                        }}
                      />
                    );
                  })()}
                </div>
              ) : (
                <iframe
                  src={activePreviewUrl}
                  title={`Uploaded bill PDF page ${previewPageIdx + 1}`}
                  className={`w-full rounded border border-slate-300 bg-white ${
                    previewFullPage ? 'h-full min-h-[75vh]' : 'h-64'
                  }`}
                />
              )}
            </div>
          </div>
        )}

        {/* Collapsible Other Charges / Reconciliation Summary Panel */}
        {(otherCharges.length > 0 || sectionReconciliations.length > 0 || ocrDiagnostics?.hasContinuation) && (
          <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
            <button
              type="button"
              onClick={() => setOtherPanelOpen((v) => !v)}
              className="w-full px-4 py-3 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2 text-left"
            >
              <div className="flex items-center gap-2 flex-wrap">
                {otherPanelOpen ? (
                  <ChevronDown className="w-4 h-4 text-slate-600" />
                ) : (
                  <ChevronRight className="w-4 h-4 text-slate-600" />
                )}
                <span className="font-display font-bold text-slate-900 text-xs sm:text-sm">
                  Other Charges / Review &amp; Bill Reconciliation
                </span>
                {otherCharges.length > 0 && (
                  <span className="text-[11px] font-medium px-2 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-200">
                    {otherCharges.length} Administrative / Adjustment item(s)
                  </span>
                )}
                {ocrDiagnostics?.hasContinuation && (
                  <span className="text-[11px] font-medium px-2 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-200">
                    Continues on next page
                  </span>
                )}
              </div>
              <div className="flex items-center gap-3 text-xs tabular-nums">
                <span className="text-slate-600">
                  Medical: <strong className="text-slate-900">{inr(summary.billed)}</strong>
                </span>
                <span className="text-slate-600">
                  Other: <strong className="text-amber-700">{inr(otherChargesPendingTotal)}</strong>
                </span>
                <span className="text-slate-600">
                  Visible Total:{' '}
                  <strong className="text-blue-800">
                    {inr(summary.billed + otherChargesPendingTotal)}
                  </strong>
                </span>
              </div>
            </button>

            {otherPanelOpen && (
              <div className="p-4 space-y-3">
                {otherCharges.length > 0 && (
                  <div className="space-y-2">
                    <div className="text-xs text-slate-600">
                      Administrative fees and billing/rupee adjustments are separated from CGHS medical lines so they do not skew clinical ceilings. Choose whether to include or exclude each item:
                    </div>
                    <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg overflow-hidden">
                      {otherCharges.map((oc) => (
                        <div
                          key={oc.id}
                          className="px-3 py-2 bg-white flex items-center justify-between gap-3 flex-wrap text-xs"
                        >
                          <div className="flex-1 min-w-[200px]">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-mono text-slate-500">P{oc.billPage}</span>
                              <span className="font-semibold text-slate-900">{oc.treatment}</span>
                              <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 text-[10px] font-medium">
                                {oc.chargeNature === 'billing_adjustment'
                                  ? 'Billing Adjustment'
                                  : 'Administrative'}
                              </span>
                              {oc.sectionName && (
                                <span className="text-[11px] text-slate-500">({oc.sectionName})</span>
                              )}
                            </div>
                          </div>
                          <div className="font-semibold tabular-nums text-slate-900">
                            {inr(oc.billedAmount)}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => handleOtherChargeDecision(oc.id, 'included')}
                              className={`px-2 py-1 rounded text-[11px] font-semibold border ${
                                oc.decision === 'included'
                                  ? 'bg-emerald-700 text-white border-emerald-700'
                                  : 'bg-white text-emerald-800 border-emerald-300 hover:bg-emerald-50'
                              }`}
                            >
                              {oc.decision === 'included' ? 'Included' : 'Include in Audit'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleOtherChargeDecision(oc.id, 'excluded')}
                              className={`px-2 py-1 rounded text-[11px] font-semibold border ${
                                oc.decision === 'excluded'
                                  ? 'bg-slate-700 text-white border-slate-700'
                                  : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
                              }`}
                            >
                              {oc.decision === 'excluded' ? 'Excluded' : 'Exclude'}
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {sectionReconciliations.length > 0 && (
                  <div className="flex items-center gap-2 flex-wrap pt-1">
                    <span className="text-[11px] font-semibold text-slate-600">Section Totals:</span>
                    {sectionReconciliations.map((sr, i) => (
                      <span
                        key={`${sr.sectionName}-${i}`}
                        className={`text-[11px] px-2 py-0.5 rounded border tabular-nums ${
                          sr.matched
                            ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                            : 'bg-amber-50 text-amber-800 border-amber-200'
                        }`}
                      >
                        {sr.sectionName}: Printed {inr(sr.printedTotal)} / Extracted {inr(sr.extractedSum)}
                        {!sr.matched && ` (Diff ${inr(sr.difference)})`}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Inline Final-Save Validation Warning Banner */}
        {pendingSaveConfirm && saveValidationIssues.hasAny && (
          <div className="bg-amber-50 border border-amber-300 rounded-xl p-4 flex items-start justify-between gap-3 flex-wrap">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
              <div className="text-xs text-amber-900 space-y-1">
                <div className="font-semibold">
                  Review needed before Finalizing Bill (Save Draft remains always unlocked):
                </div>
                <ul className="list-disc pl-4 space-y-0.5">
                  {saveValidationIssues.unverifiedOcr > 0 && (
                    <li>{saveValidationIssues.unverifiedOcr} row(s) flagged &ldquo;Verify OCR&rdquo; (click Confirm in Status column).</li>
                  )}
                  {saveValidationIssues.manualReview > 0 && (
                    <li>{saveValidationIssues.manualReview} generic/ambiguous row(s) awaiting manual CGHS selection.</li>
                  )}
                  {saveValidationIssues.mismatchedSections > 0 && (
                    <li>{saveValidationIssues.mismatchedSections} section total mismatch(es) detected vs printed bill.</li>
                  )}
                  {saveValidationIssues.pendingOther > 0 && (
                    <li>{saveValidationIssues.pendingOther} Other Charge item(s) still awaiting Include/Exclude decision.</li>
                  )}
                </ul>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setPendingSaveConfirm(false)}
                className="px-3 py-1.5 bg-white border border-amber-300 text-amber-900 rounded-lg text-xs font-semibold hover:bg-amber-100"
              >
                Review Items
              </button>
              <button
                type="button"
                onClick={() => void handleSave(true)}
                className="px-3 py-1.5 bg-amber-700 text-white rounded-lg text-xs font-semibold hover:bg-amber-800"
              >
                Finalize &amp; Save Anyway
              </button>
            </div>
          </div>
        )}

        {/* Serial Audit Table */}
        <div
          className={
            entriesFullPage
              ? 'fixed inset-0 z-40 bg-white flex flex-col overflow-hidden'
              : 'bg-white rounded-xl border border-slate-200 overflow-hidden'
          }
        >
          <div className="p-4 border-b border-slate-200 flex items-center justify-between flex-wrap gap-3 bg-white">
            <div className="flex items-center gap-3 flex-wrap">
              <h3 className="font-display font-bold text-slate-900 text-sm">
                Serial Audit Entries{' '}
                <span className="font-normal text-slate-500 tabular-nums">
                  ({draft.entries.length} items in bill order)
                </span>
              </h3>
              {entriesFullPage && (
                <div className="flex items-center gap-3 text-xs bg-slate-50 border border-slate-200 rounded-lg px-3 py-1.5 tabular-nums flex-wrap">
                  <span>
                    Billed: <strong className="text-slate-900">{inr(summary.billed)}</strong>
                  </span>
                  <span>
                    CGHS: <strong className="text-blue-700">{inr(summary.cghsMatchedAmount)}</strong>
                  </span>
                  <span>
                    Medicine: <strong className="text-emerald-700">{inr(summary.medicineAllowedAmount)}</strong>
                  </span>
                  <span>
                    Admissible: <strong className="text-slate-900">{inr(summary.totalAdmissibleAmount)}</strong>
                  </span>
                  <span>
                    Deduct: <strong className="text-amber-700">{inr(summary.deduction)}</strong>
                  </span>
                  <span>
                    Final Payable: <strong className="text-emerald-800">{inr(summary.payable)}</strong>
                  </span>
                </div>
              )}
              {draft.editingBillId && (
                <span className="text-xs font-medium text-blue-700">
                  Editing {draft.billRef || draft.editingBillId}
                </span>
              )}
              {supabaseEnabled && draftSaveStatus === 'saving' && (
                <span className="text-xs text-blue-700 font-medium">Saving...</span>
              )}
              {supabaseEnabled && draftSaveStatus === 'saved' && (
                <span className="text-xs text-emerald-700 font-medium">Saved successfully</span>
              )}
              {supabaseEnabled && draftSaveStatus === 'error' && (
                <span className="text-xs text-red-700 font-medium">
                  Unable to save. Please retry
                </span>
              )}
              {tempFiles.length > 0 && !showBillPreview && !entriesFullPage && (
                <button
                  type="button"
                  onClick={() => setShowBillPreview(true)}
                  className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded text-xs font-medium flex items-center gap-1"
                >
                  <Eye className="w-3.5 h-3.5" />
                  <span>Show Bill Scan</span>
                </button>
              )}
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => setEntriesFullPage((v) => !v)}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1 whitespace-nowrap ${
                  entriesFullPage
                    ? 'bg-slate-800 hover:bg-slate-900 text-white'
                    : 'bg-slate-100 hover:bg-slate-200 text-slate-800'
                }`}
              >
                {entriesFullPage ? (
                  <>
                    <Minimize2 className="w-3.5 h-3.5" />
                    <span>Exit Full Page</span>
                  </>
                ) : (
                  <>
                    <Maximize2 className="w-3.5 h-3.5" />
                    <span>Full Page</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={handleRematchAll}
                disabled={draft.entries.length === 0}
                className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 text-slate-800 rounded-lg text-xs font-medium flex items-center gap-1 whitespace-nowrap"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Re-Match CGHS</span>
              </button>
              <button
                type="button"
                onClick={addManualEntry}
                className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-lg text-xs font-medium flex items-center gap-1 whitespace-nowrap"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Add Row</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  if (draft.entries.length === 0) {
                    onToast('No data to export.', 'warning');
                    return;
                  }
                  exportAuditExcel(reindexSerial(draft.entries), {
                    billRef: draft.billRef || 'Bill',
                    empName: draft.empName,
                    empRank: draft.empRank,
                    cisfNo: draft.cisfNo,
                    patientName: draft.patientName,
                    patientRelationship: draft.patientRelationship,
                    hospital: draft.hospital,
                    hospitalBillNo: draft.hospitalBillNo,
                    hospitalBillDate: draft.hospitalBillDate,
                    treatmentPeriod: draft.treatmentPeriod,
                    claimType: draft.claimType,
                    ward: activeWard,
                    tier: draft.tier,
                    facility: draft.facility,
                    city: draft.city,
                    cghsRateEffectiveDate: cghsOmRef,
                    auditedBy: currentUser.username,
                    isDraft: !readiness.canExportFinalPdf,
                  });
                  onLogAudit('EXPORT_EXCEL', `Exported Excel for ${draft.billRef || 'Bill'}`);
                  onToast('Excel exported.', 'success');
                }}
                className="px-3 py-1.5 bg-emerald-700 hover:bg-emerald-800 text-white rounded-lg text-xs font-medium flex items-center gap-1 whitespace-nowrap"
              >
                <FileSpreadsheet className="w-3.5 h-3.5" />
                <span>Excel</span>
              </button>
              <button
                type="button"
                disabled={draft.entries.length === 0}
                onClick={() => {
                  if (draft.entries.length === 0) {
                    onToast('No data to export.', 'warning');
                    return;
                  }
                  exportBillPdf(reindexSerial(draft.entries), {
                    billRef: draft.billRef || 'Bill',
                    empName: draft.empName,
                    empRank: draft.empRank,
                    cisfNo: draft.cisfNo,
                    patientName: draft.patientName,
                    patientRelationship: draft.patientRelationship,
                    hospital: draft.hospital,
                    hospitalBillNo: draft.hospitalBillNo,
                    hospitalBillDate: draft.hospitalBillDate,
                    treatmentPeriod: draft.treatmentPeriod,
                    claimType: draft.claimType,
                    ward: activeWard,
                    tier: draft.tier,
                    facility: draft.facility,
                    city: draft.city,
                    cghsRateEffectiveDate: cghsOmRef,
                    auditedBy: currentUser.username,
                    isDraft: true,
                  });
                  onLogAudit('EXPORT_DRAFT_PDF', `Exported Draft Scrutiny PDF for ${draft.billRef || 'Bill'}`);
                  onToast('Provisional Draft Scrutiny Sheet PDF exported.', 'info');
                }}
                title="Download Provisional Draft PDF (includes watermark if items are pending)"
                className="px-3 py-1.5 bg-slate-700 hover:bg-slate-800 disabled:opacity-50 text-white rounded-lg text-xs font-medium flex items-center gap-1 whitespace-nowrap"
              >
                <FileDown className="w-3.5 h-3.5" />
                <span>Draft PDF</span>
              </button>
              <button
                type="button"
                disabled={draft.entries.length === 0 || !readiness.canExportFinalPdf}
                title={
                  draft.entries.length === 0
                    ? 'Add audit rows first'
                    : !readiness.canExportFinalPdf
                      ? `Final PDF disabled: ${readiness.blockers.join(' | ')}`
                      : 'Generate Final Medical Reimbursement Scrutiny Sheet PDF'
                }
                onClick={() => {
                  if (draft.entries.length === 0) {
                    onToast('No data to export.', 'warning');
                    return;
                  }
                  if (!readiness.canExportFinalPdf) {
                    onToast(readiness.blockers[0] || 'Resolve pending items before Final PDF.', 'warning');
                    return;
                  }
                  exportBillPdf(reindexSerial(draft.entries), {
                    billRef: draft.billRef || 'Bill',
                    empName: draft.empName,
                    empRank: draft.empRank,
                    cisfNo: draft.cisfNo,
                    patientName: draft.patientName,
                    patientRelationship: draft.patientRelationship,
                    hospital: draft.hospital,
                    hospitalBillNo: draft.hospitalBillNo,
                    hospitalBillDate: draft.hospitalBillDate,
                    treatmentPeriod: draft.treatmentPeriod,
                    claimType: draft.claimType,
                    ward: activeWard,
                    tier: draft.tier,
                    facility: draft.facility,
                    city: draft.city,
                    cghsRateEffectiveDate: cghsOmRef,
                    auditedBy: currentUser.username,
                    isDraft: false,
                  });
                  onLogAudit('EXPORT_FINAL_PDF', `Exported Final Scrutiny PDF for ${draft.billRef || 'Bill'}`);
                  onToast('Final Scrutiny Sheet PDF exported.', 'success');
                }}
                className="px-3 py-1.5 bg-red-600 hover:bg-red-700 disabled:opacity-45 disabled:cursor-not-allowed text-white rounded-lg text-xs font-semibold flex items-center gap-1 whitespace-nowrap"
              >
                <FileDown className="w-3.5 h-3.5" />
                <span>Final PDF</span>
              </button>
              {supabaseEnabled && onSaveDraft && (
                <button
                  type="button"
                  disabled={draftSaveStatus === 'saving'}
                  onClick={() => void onSaveDraft()}
                  className="px-3 py-1.5 border border-slate-300 bg-white hover:bg-slate-100 disabled:opacity-50 text-slate-800 rounded-lg text-xs font-semibold flex items-center gap-1 whitespace-nowrap"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>{draftSaveStatus === 'saving' ? 'Saving...' : 'Save Draft'}</span>
                </button>
              )}
              <button
                type="button"
                disabled={savingBill}
                onClick={() => void handleSave()}
                className="px-3 py-1.5 bg-blue-700 hover:bg-blue-800 disabled:opacity-60 text-white rounded-lg text-xs font-semibold flex items-center gap-1 whitespace-nowrap"
              >
                <Save className="w-3.5 h-3.5" />
                <span>
                  {savingBill
                    ? 'Saving...'
                    : draft.editingBillId
                      ? 'Update Bill'
                      : 'Save Bill'}
                </span>
              </button>
            </div>
          </div>

          {draft.entries.length > 0 && !readiness.canExportFinalPdf && (
            <div className="px-4 py-2 bg-amber-50/90 border-b border-amber-200 text-[11px] text-amber-900 flex items-center gap-2 flex-wrap">
              <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0" />
              <span className="font-semibold">Final PDF Locked:</span>
              <span>{readiness.blockers.join(' · ')}</span>
            </div>
          )}

          <div className={entriesFullPage ? 'flex-1 overflow-auto' : 'overflow-auto max-h-[600px]'}>
            <table className="w-full text-xs">
              <thead className="bg-slate-900 text-white sticky top-0 z-10">
                <tr>
                  <th className="px-2 py-2.5 text-left whitespace-nowrap">Sr. #</th>
                  <th className="px-2 py-2.5 text-left min-w-[200px]">
                    Treatment / Test / Medicine (As Per Bill)
                  </th>
                  <th className="px-2 py-2.5 text-left min-w-[160px]">CGHS Name</th>
                  <th className="px-2 py-2.5 text-center">Qty</th>
                  <th className="px-2 py-2.5 text-right">Billed ₹</th>
                  <th className="px-2 py-2.5 text-left min-w-[100px]">CGHS Code</th>
                  <th
                    className="px-2 py-2.5 text-center whitespace-nowrap"
                    title={MEDICINE_TOOLTIP_TEXT}
                  >
                    💊 Medicine
                  </th>
                  <th className="px-2 py-2.5 text-right">CGHS ₹</th>
                  <th className="px-2 py-2.5 text-right">Ceiling</th>
                  <th className="px-2 py-2.5 text-right">Deduct</th>
                  <th className="px-2 py-2.5 text-right">Payable</th>
                  <th className="px-2 py-2.5 text-left">Status</th>
                  <th className="px-2 py-2.5 text-center whitespace-nowrap">Order / Act</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {draft.entries.length === 0 ? (
                  <tr>
                    <td colSpan={13} className="px-4 py-12 text-center text-slate-400">
                      Upload a medical bill or click &ldquo;Add Row&rdquo; to begin auditing.
                    </td>
                  </tr>
                ) : (
                  draft.entries.map((entry, idx) => {
                    const rowCls = resolveEntryClassification(entry);
                    const medAllowed = isEntryMedicineAllowed(entry);
                    const isSpecialManual =
                      rowCls === 'MEDICINE' ||
                      rowCls === 'VACCINE' ||
                      rowCls === 'CONSUMABLE' ||
                      rowCls === 'INCLUDED_IN_PACKAGE' ||
                      rowCls === 'NON_ADMISSIBLE' ||
                      rowCls === 'BILL_ADJUSTMENT';
                    const missingReason =
                      (rowCls === 'MEDICINE' ||
                        rowCls === 'VACCINE' ||
                        rowCls === 'CONSUMABLE' ||
                        rowCls === 'INCLUDED_IN_PACKAGE' ||
                        rowCls === 'NON_ADMISSIBLE') &&
                      !String(entry.medicine_approval_remarks || '').trim();
                    const assessment = assessMedicineCandidate(entry, draft.entries, idx);
                    const ceiling = calcCeiling(entry);
                    const payable = calcPayable(entry, ceiling);
                    const deduction = calcDeduction(entry, ceiling);
                    const statusColor =
                      rowCls === 'CGHS_PROCEDURE' ||
                      rowCls === 'MEDICINE' ||
                      rowCls === 'VACCINE' ||
                      rowCls === 'CONSUMABLE'
                        ? 'text-emerald-700 font-semibold'
                        : rowCls === 'NON_ADMISSIBLE' || entry.status === 'Not Found'
                          ? 'text-red-700 font-medium'
                          : rowCls === 'INCLUDED_IN_PACKAGE'
                            ? 'text-purple-700 font-medium'
                            : rowCls === 'BILL_ADJUSTMENT'
                              ? 'text-slate-700 font-medium'
                              : 'text-amber-700';

                    return (
                      <tr
                        key={`row-${idx}`}
                        onClick={() => setActiveRowIdx(idx)}
                        className={
                          activeRowIdx === idx ? 'bg-blue-50/60' : 'hover:bg-slate-50'
                        }
                      >
                        <td className="px-2 py-1.5 tabular-nums font-mono text-slate-700 whitespace-nowrap">
                          <span className="font-semibold">{idx + 1}</span>
                          {entry.billPage && (
                            <span className="text-[10px] text-slate-400 ml-1">
                              P{entry.billPage}
                            </span>
                          )}
                        </td>
                        <td className="px-2 py-1.5">
                          <div className="flex items-center gap-1">
                            <input
                              type="text"
                              value={entry.treatment}
                              onChange={(e) => updateEntry(idx, { treatment: e.target.value })}
                              className="w-full px-1.5 py-1 border border-transparent hover:border-slate-300 rounded text-xs font-medium text-slate-900"
                            />
                            {!medAllowed && assessment.isSuggestedMedicine && (
                              <span
                                title="Detected potential medicine/drug/vaccine — review and check 💊 Medicine if not listed in CGHS Rate List"
                                className="shrink-0 text-emerald-700"
                              >
                                <Pill className="w-3.5 h-3.5" />
                              </span>
                            )}
                            {(assessment.isConsumableOrAmbiguous ||
                              (medAllowed && assessment.hasPackageDuplicateWarning)) && (
                              <span
                                title={
                                  medAllowed && assessment.packageWarning
                                    ? assessment.packageWarning
                                    : assessment.consumableWarning || 'Verify admissibility'
                                }
                                className="shrink-0 text-amber-600"
                              >
                                <AlertTriangle className="w-3.5 h-3.5" />
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="text"
                            value={entry.cghsName}
                            readOnly={isSpecialManual}
                            onChange={(e) => updateEntry(idx, { cghsName: e.target.value })}
                            className={`w-full px-1.5 py-1 border border-transparent rounded text-xs ${
                              medAllowed || rowCls === 'CONSUMABLE'
                                ? 'text-emerald-800 font-medium bg-emerald-50/40'
                                : rowCls === 'INCLUDED_IN_PACKAGE'
                                  ? 'text-purple-800 font-medium bg-purple-50/40'
                                  : rowCls === 'NON_ADMISSIBLE'
                                    ? 'text-red-800 font-medium bg-red-50/40'
                                    : 'hover:border-slate-300'
                            }`}
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="number"
                            value={entry.qty}
                            onChange={(e) =>
                              updateEntry(idx, { qty: parseFloat(e.target.value) || 0 })
                            }
                            className="w-14 px-1 py-1 border border-transparent hover:border-slate-300 rounded text-xs text-center tabular-nums"
                          />
                        </td>
                        <td className="px-2 py-1.5 text-right tabular-nums">
                          <input
                            type="number"
                            value={entry.billedAmount}
                            onChange={(e) =>
                              updateEntry(idx, {
                                billedAmount: parseFloat(e.target.value) || 0,
                              })
                            }
                            className="w-20 px-1 py-1 border border-transparent hover:border-slate-300 rounded text-xs text-right tabular-nums"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <div className="flex items-center gap-1">
                            <input
                              type="text"
                              value={isSpecialManual ? 'N/A' : entry.cghsCode}
                              readOnly={isSpecialManual}
                              onChange={(e) => updateEntry(idx, { cghsCode: e.target.value })}
                              placeholder="—"
                              className={`w-20 px-1.5 py-1 border border-transparent rounded text-xs font-mono ${
                                isSpecialManual
                                  ? 'text-slate-500 bg-slate-50'
                                  : 'hover:border-slate-300'
                              }`}
                            />
                            {!isSpecialManual && entry.cghsCode && (
                              <button
                                type="button"
                                onClick={() => updateEntry(idx, { cghsCode: '' })}
                                title="Clear CGHS code & ceiling rate"
                                aria-label="Clear CGHS code"
                                className="text-slate-400 hover:text-red-600 p-0.5"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => {
                                setSelectorEntryIdx(idx);
                                setCghsSearch(entry.treatment);
                              }}
                              title="Search CGHS Master"
                              className="text-blue-700 hover:text-blue-900 p-1"
                            >
                              <Search className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                        <td
                          className="px-2 py-1.5 text-center whitespace-nowrap"
                          title={
                            !canApproveMedicine
                              ? 'Only authorized claim-processing operators can approve Medicine / Drug items.'
                              : assessment.isNonAdmissible
                                ? assessment.nonAdmissibleReason || 'Not admissible as medicine'
                                : MEDICINE_TOOLTIP_TEXT
                          }
                        >
                          <div className="inline-flex items-center justify-center gap-1">
                            <input
                              type="checkbox"
                              checked={medAllowed}
                              disabled={
                                !canApproveMedicine ||
                                (!medAllowed && assessment.isNonAdmissible)
                              }
                              aria-label={`Allow Medicine / Drug for row ${idx + 1}`}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => handleMedicineToggle(idx, e.target.checked)}
                              className="w-4 h-4 accent-emerald-600 rounded cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                            />
                            {medAllowed && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setMedicineRemarkIdx(idx);
                                  setMedicineRemarkInput(entry.medicine_approval_remarks || '');
                                }}
                                title={
                                  entry.medicine_approval_remarks
                                    ? `Remark: ${entry.medicine_approval_remarks}`
                                    : 'Add required scrutiny reason for Medicine approval'
                                }
                                aria-label={`Medicine approval remark for row ${idx + 1}`}
                                className={`p-0.5 rounded ${
                                  entry.medicine_approval_remarks
                                    ? 'text-emerald-700 bg-emerald-50'
                                    : 'text-amber-700 bg-amber-100 border border-amber-300'
                                }`}
                              >
                                <StickyNote className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                        <td className="px-2 py-1.5 text-right tabular-nums">
                          {isSpecialManual ? 'N/A' : formatRate(entry.cghsRate)}
                        </td>
                        <td className="px-2 py-1.5 text-right tabular-nums text-blue-700">
                          {ceiling !== null ? inr(ceiling) : '—'}
                        </td>
                        <td className="px-2 py-1.5 text-right tabular-nums text-amber-700">
                          {deduction > 0 ? inr(deduction) : '—'}
                        </td>
                        <td className="px-2 py-1.5 text-right tabular-nums font-semibold text-emerald-700">
                          {payable !== null ? inr(payable) : '—'}
                        </td>
                        <td className={`px-2 py-1.5 font-medium whitespace-nowrap ${statusColor}`}>
                          <div className="flex items-center gap-1.5">
                            <span>{medAllowed ? entry.status : entry.status}</span>
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleOpenScrutinyModal(idx);
                              }}
                              title="Classify row & enter scrutiny reason (Medicine, Consumable, In Package, Non-Admissible, Adjustment)"
                              className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold ${
                                missingReason
                                  ? 'bg-amber-100 text-amber-900 border-amber-400 hover:bg-amber-200'
                                  : 'bg-slate-100 text-slate-700 border-slate-300 hover:bg-slate-200'
                              }`}
                            >
                              {missingReason ? 'Add Reason' : 'Classify'}
                            </button>
                            {!isSpecialManual && entry.ocrUncertain && !entry.manuallyConfirmed && (
                              <>
                                <span
                                  title={
                                    entry.reviewReason ||
                                    (entry.ocrConfidence
                                      ? `Browser OCR confidence ${entry.ocrConfidence}% — verify text/amount`
                                      : 'Low OCR confidence — please verify row')
                                  }
                                  className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 text-[10px] font-semibold"
                                >
                                  Verify OCR
                                </span>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    confirmRowOcrAndRematch(idx);
                                  }}
                                  className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-800 border border-emerald-300 hover:bg-emerald-100 text-[10px] font-semibold"
                                >
                                  Confirm
                                </button>
                              </>
                            )}
                            {!isSpecialManual &&
                              !entry.ocrUncertain &&
                              entry.status === 'Pending' &&
                              entry.suggestedMatches &&
                              entry.suggestedMatches.length > 0 && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSelectorEntryIdx(idx);
                                    setCghsSearch(entry.treatment);
                                  }}
                                  title={entry.reviewReason || 'Select exact CGHS procedure'}
                                  className="px-1.5 py-0.5 rounded bg-blue-50 text-blue-800 border border-blue-300 hover:bg-blue-100 text-[10px] font-semibold"
                                >
                                  Select ({entry.suggestedMatches.length})
                                </button>
                              )}
                          </div>
                        </td>
                        <td className="px-2 py-1.5 text-center whitespace-nowrap">
                          <div className="inline-flex items-center gap-0.5">
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => moveEntry(idx, -1)}
                              title="Move up"
                              className="p-1 text-slate-500 hover:text-slate-900 disabled:opacity-30"
                            >
                              <ArrowUp className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === draft.entries.length - 1}
                              onClick={() => moveEntry(idx, 1)}
                              title="Move down"
                              className="p-1 text-slate-500 hover:text-slate-900 disabled:opacity-30"
                            >
                              <ArrowDown className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => insertEntryAfter(idx)}
                              title="Insert row below"
                              className="p-1 text-blue-700 hover:text-blue-900"
                            >
                              <Plus className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => deleteEntry(idx)}
                              aria-label="Delete row"
                              className="p-1 text-red-600 hover:text-red-800"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
              <tfoot className="bg-slate-100 font-bold text-slate-900 border-t border-slate-200">
                <tr>
                  <td colSpan={5} className="px-2 py-2.5 text-right">
                    TOTALS:
                  </td>
                  <td className="px-2 py-2.5 text-right tabular-nums">{inr(summary.billed)}</td>
                  <td colSpan={3} />
                  <td className="px-2 py-2.5 text-right tabular-nums text-blue-700">
                    {inr(summary.ceiling)}
                  </td>
                  <td className="px-2 py-2.5 text-right tabular-nums text-amber-700">
                    {inr(summary.deduction)}
                  </td>
                  <td className="px-2 py-2.5 text-right tabular-nums text-emerald-700">
                    {inr(summary.payable)}
                  </td>
                  <td colSpan={2} />
                </tr>
              </tfoot>
            </table>
          </div>
        </div>

        {/* Collapsible OCR Diagnostics Panel (Collapsed by Default, Memory-Only) */}
        {ocrDiagnostics && (
          <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
            <button
              type="button"
              onClick={() => setDiagnosticsPanelOpen((v) => !v)}
              className="w-full px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between gap-2 text-left text-xs"
            >
              <div className="flex items-center gap-2 flex-wrap">
                {diagnosticsPanelOpen ? (
                  <ChevronDown className="w-4 h-4 text-slate-600" />
                ) : (
                  <ChevronRight className="w-4 h-4 text-slate-600" />
                )}
                <Info className="w-3.5 h-3.5 text-slate-500" />
                <span className="font-semibold text-slate-800">OCR Diagnostics</span>
                <span className="text-slate-500 font-mono">
                  {ocrDiagnostics.documentType} · {ocrDiagnostics.stageLabel}
                </span>
                <span className="text-slate-500">
                  · Excluded {excludedItems.length} non-bill line(s)
                </span>
              </div>
              <span className="text-[11px] text-slate-500">
                {diagnosticsPanelOpen ? 'Hide' : 'Inspect (In-Memory Only)'}
              </span>
            </button>

            {diagnosticsPanelOpen && (
              <div className="p-4 space-y-3 text-xs">
                {ocrDiagnostics.detectedRegions.length > 0 && (
                  <div>
                    <div className="font-semibold text-slate-700 mb-1">Detected Table Regions</div>
                    <div className="grid sm:grid-cols-2 gap-2">
                      {ocrDiagnostics.detectedRegions.map((reg, i) => (
                        <div
                          key={`reg-${i}`}
                          className="p-2 bg-slate-50 border border-slate-200 rounded text-[11px] font-mono text-slate-700"
                        >
                          Page {reg.page}: Y[{reg.startY}..{reg.endY}] · Skew{' '}
                          {reg.skewCorrectedDeg ?? 0}° · Cols:{' '}
                          {reg.columnsDetected.join(', ') || 'Auto'}
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {excludedItems.length > 0 && (
                  <div>
                    <div className="font-semibold text-slate-700 mb-1">
                      Filtered Metadata / Totals / Headers ({excludedItems.length})
                    </div>
                    <div className="max-h-40 overflow-auto border border-slate-200 rounded divide-y divide-slate-100">
                      {excludedItems.map((ex) => (
                        <div
                          key={ex.id}
                          className="px-2.5 py-1.5 flex items-center justify-between gap-2 text-[11px]"
                        >
                          <span className="font-mono text-slate-700 truncate flex-1">
                            P{ex.billPage}: {ex.rawText}
                          </span>
                          <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 shrink-0">
                            {ex.category}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                {ocrDiagnostics.rawText && (
                  <div>
                    <div className="font-semibold text-slate-700 mb-1">
                      Raw Extracted Text (Never Saved to Database)
                    </div>
                    <pre className="max-h-44 overflow-auto p-2.5 bg-slate-900 text-slate-100 rounded text-[11px] font-mono whitespace-pre-wrap">
                      {ocrDiagnostics.rawText}
                    </pre>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* CGHS Code Selector Modal */}
      {selectorEntryIdx !== null && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-4xl w-full p-6">
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-display text-lg font-bold text-slate-900">
                Select CGHS Code ({draft.tier} · {draft.facility} · {activeWard})
              </h3>
              <button
                type="button"
                onClick={() => setSelectorEntryIdx(null)}
                aria-label="Close modal"
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            {(() => {
              const selEntry = draft.entries[selectorEntryIdx];
              const suggestions = selEntry?.suggestedMatches || [];
              if (suggestions.length === 0) return null;
              return (
                <div className="mb-3 p-3 bg-blue-50 border border-blue-200 rounded-lg">
                  <div className="text-xs font-semibold text-blue-900 mb-1.5 flex items-center gap-1.5">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>
                      Suggested CGHS Matches for &ldquo;{selEntry?.treatment}&rdquo; (Confirm manually):
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {suggestions.map((sug) => (
                      <button
                        key={`sug-${sug.cghsCode}-${sug.cghsName}`}
                        type="button"
                        onClick={() => {
                          updateEntry(selectorEntryIdx, {
                            cghsCode: sug.cghsCode,
                            cghsName: sug.cghsName,
                            cghsRate: sug.cghsRate,
                            speciality: sug.speciality,
                            status: 'Matched',
                            confidence: 'Manual Select',
                            manuallyConfirmed: true,
                          });
                          onLogAudit(
                            'CGHS_MANUAL_MATCH',
                            `Entry ${selectorEntryIdx + 1}: ${sug.cghsCode}`
                          );
                          setSelectorEntryIdx(null);
                        }}
                        className="px-2.5 py-1 bg-white hover:bg-blue-100 border border-blue-300 rounded text-xs text-slate-800 flex items-center gap-1.5"
                      >
                        <span className="font-mono font-semibold text-blue-800">{sug.cghsCode}</span>
                        <span className="truncate max-w-[240px]">{sug.cghsName}</span>
                        <span className="font-semibold text-emerald-700 tabular-nums">
                          {formatRate(sug.cghsRate)}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              );
            })()}
            <input
              type="text"
              value={cghsSearch}
              onChange={(e) => setCghsSearch(e.target.value)}
              placeholder="Search procedure or code..."
              className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg mb-3"
            />
            <div className="overflow-auto max-h-[380px] border border-slate-200 rounded-lg">
              <table className="w-full text-xs">
                <thead className="bg-slate-100 text-slate-700 sticky top-0">
                  <tr>
                    <th className="px-3 py-2 text-left">Code</th>
                    <th className="px-3 py-2 text-left">Procedure</th>
                    <th className="px-3 py-2 text-left">Speciality</th>
                    <th className="px-3 py-2 text-left">Ward</th>
                    <th className="px-3 py-2 text-right">Rate</th>
                    <th className="px-3 py-2 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {cghsModalMatches.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                        No matching CGHS rates found for {draft.tier} / {draft.facility} / {activeWard}.
                      </td>
                    </tr>
                  ) : (
                    cghsModalMatches.map((r) => (
                      <tr key={r.id} className="hover:bg-slate-50">
                        <td className="px-3 py-2 font-mono">{r.cghs_code}</td>
                        <td className="px-3 py-2">{r.procedure_name}</td>
                        <td className="px-3 py-2 text-slate-500">
                          {r.speciality_classification}
                        </td>
                        <td className="px-3 py-2 text-slate-500">{r.ward}</td>
                        <td className="px-3 py-2 text-right font-semibold tabular-nums text-emerald-700">
                          {formatRate(r.rate)}
                        </td>
                        <td className="px-3 py-2 text-right">
                          <button
                            type="button"
                            onClick={() => {
                              updateEntry(selectorEntryIdx, {
                                cghsCode: r.cghs_code,
                                cghsName: r.procedure_name,
                                cghsRate: r.rate,
                                speciality: r.speciality_classification,
                                status: 'Matched',
                                confidence: 'Manual Select',
                                manuallyConfirmed: true,
                              });
                              onLogAudit(
                                'CGHS_MANUAL_MATCH',
                                `Entry ${selectorEntryIdx + 1}: ${r.cghs_code}`
                              );
                              setSelectorEntryIdx(null);
                            }}
                            className="text-blue-700 hover:underline font-medium"
                          >
                            Select
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      <CameraScannerModal
        open={cameraScannerOpen}
        username={currentUser.username}
        billRef={draft.billRef}
        draftSessionId={draftSessionId}
        supabaseEnabled={supabaseEnabled}
        authedFetch={authedFetch}
        onClose={() => setCameraScannerOpen(false)}
        onExtractSerially={(pages) => {
          void handleCameraExtractSerially(pages);
        }}
        onLogAudit={onLogAudit}
        onToast={onToast}
      />

      <SystemScannerModal
        open={systemScannerOpen}
        username={currentUser.username}
        billRef={draft.billRef}
        authedFetch={authedFetch}
        onClose={() => setSystemScannerOpen(false)}
        onAddDocuments={handleIncomingSystemScanFiles}
      />

      {/* Compact Medicine Approval Remark & Admissibility Checklist Modal */}
      {medicineRemarkIdx !== null && draft.entries[medicineRemarkIdx] && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-md w-full p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="font-display text-base font-bold text-slate-900 flex items-center gap-2">
                <Pill className="w-4 h-4 text-emerald-700" />
                <span>Medicine / Drug Approval Note</span>
              </h3>
              <button
                type="button"
                onClick={() => setMedicineRemarkIdx(null)}
                aria-label="Close remark modal"
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="text-xs bg-slate-50 border border-slate-200 rounded-lg p-2.5 space-y-1">
              <div className="font-semibold text-slate-900">
                Row {medicineRemarkIdx + 1}: {draft.entries[medicineRemarkIdx].treatment}
              </div>
              <div className="text-slate-600 flex items-center justify-between">
                <span>Allowed Amount:</span>
                <strong className="text-emerald-700 tabular-nums">
                  {inr(draft.entries[medicineRemarkIdx].billedAmount)}
                </strong>
              </div>
              {draft.entries[medicineRemarkIdx].medicine_approved_by && (
                <div className="text-[11px] text-slate-500">
                  Approved by {draft.entries[medicineRemarkIdx].medicine_approved_by}
                  {draft.entries[medicineRemarkIdx].medicine_approved_at
                    ? ` on ${new Date(
                        String(draft.entries[medicineRemarkIdx].medicine_approved_at)
                      ).toLocaleString('en-IN')}`
                    : ''}
                </div>
              )}
            </div>
            {(() => {
              const target = draft.entries[medicineRemarkIdx];
              const assess = assessMedicineCandidate(target, draft.entries, medicineRemarkIdx);
              return (
                <>
                  {assess.consumableWarning && (
                    <div className="text-xs bg-amber-50 text-amber-800 border border-amber-200 rounded-lg p-2">
                      {assess.consumableWarning}
                    </div>
                  )}
                  {assess.packageWarning && (
                    <div className="text-xs bg-amber-50 text-amber-800 border border-amber-200 rounded-lg p-2">
                      {assess.packageWarning}
                    </div>
                  )}
                </>
              );
            })()}
            <div>
              <label className="text-xs font-medium text-slate-700 block mb-1">
                Optional Approval Remark (prescription verified / emergency medicine)
              </label>
              <input
                type="text"
                maxLength={250}
                value={medicineRemarkInput}
                onChange={(e) => setMedicineRemarkInput(e.target.value)}
                placeholder="e.g., Valid prescription & pharmacy voucher verified"
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
              />
            </div>
            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setMedicineRemarkIdx(null)}
                className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveMedicineRemark}
                className="px-3 py-1.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg"
              >
                Save Remark
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 8-Category Scrutiny Classification & Audit Reason Modal */}
      {scrutinyModalIdx !== null && draft.entries[scrutinyModalIdx] && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-lg w-full p-5 space-y-3.5">
            <div className="flex items-center justify-between">
              <h3 className="font-display text-base font-bold text-slate-900">
                Scrutiny Classification &amp; Audit Reason
              </h3>
              <button
                type="button"
                onClick={() => setScrutinyModalIdx(null)}
                aria-label="Close classification modal"
                className="text-slate-400 hover:text-slate-600"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="text-xs bg-slate-50 border border-slate-200 rounded-lg p-3 space-y-1">
              <div className="font-semibold text-slate-900">
                Row {scrutinyModalIdx + 1}: {draft.entries[scrutinyModalIdx].treatment}
              </div>
              <div className="text-slate-600 flex items-center justify-between">
                <span>Billed Amount:</span>
                <strong className="text-slate-900 tabular-nums">
                  {inr(draft.entries[scrutinyModalIdx].billedAmount)}
                </strong>
              </div>
              {draft.entries[scrutinyModalIdx].medicine_approved_by && (
                <div className="text-[11px] text-slate-500">
                  Last modified by {draft.entries[scrutinyModalIdx].medicine_approved_by}
                  {draft.entries[scrutinyModalIdx].medicine_approved_at
                    ? ` (${new Date(
                        String(draft.entries[scrutinyModalIdx].medicine_approved_at)
                      ).toLocaleString('en-IN')})`
                    : ''}
                </div>
              )}
            </div>

            <div>
              <label className="text-xs font-semibold text-slate-700 block mb-1">
                Scrutiny Classification
              </label>
              <select
                value={scrutinyClassInput}
                onChange={(e) => setScrutinyClassInput(e.target.value as AuditClassification)}
                aria-label="Scrutiny Classification"
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
              >
                {(Object.keys(CLASSIFICATION_LABELS) as AuditClassification[]).map((clsKey) => (
                  <option key={clsKey} value={clsKey}>
                    {CLASSIFICATION_LABELS[clsKey]}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="text-xs font-semibold text-slate-700 block mb-1">
                Scrutiny Reason / Audit Remark
              </label>
              <input
                type="text"
                maxLength={250}
                value={scrutinyReasonInput}
                onChange={(e) => setScrutinyReasonInput(e.target.value)}
                placeholder="e.g., Valid prescription verified / Subsumed under CGHS package / Non-admissible under rules"
                className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
              />
              <div className="flex flex-wrap gap-1.5 mt-2">
                {[
                  'Valid prescription & pharmacy voucher verified',
                  'Essential surgical consumable verified',
                  'Subsumed under CGHS package rate',
                  'Non-admissible administrative / personal charge',
                  'Hospital bill discount / concession adjustment',
                ].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setScrutinyReasonInput(preset)}
                    className="px-2 py-0.5 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 text-[10px]"
                  >
                    {preset}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setScrutinyModalIdx(null)}
                className="px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 rounded-lg"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveScrutinyClassification}
                className="px-3 py-1.5 text-xs font-semibold text-white bg-blue-700 hover:bg-blue-800 rounded-lg"
              >
                Apply Classification
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
