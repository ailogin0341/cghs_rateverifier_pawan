import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Download,
  Eye,
  EyeOff,
  FileDown,
  FileSpreadsheet,
  FileText,
  Hospital,
  IdCard,
  Maximize2,
  Minimize2,
  Plus,
  Printer,
  QrCode,
  RefreshCw,
  Save,
  Search,
  Smartphone,
  Sparkles,
  Trash2,
  Upload,
  Wifi,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  AuditEntry,
  BillRecord,
  CghsRate,
  MobileConnectionStatus,
  MobileScannedDocument,
  MobileUploadProgress,
  SystemConfig,
  UploadedBillFile,
  User,
} from '../types/cghs';
import { MobileQrModal } from './MobileQrModal';
import { SystemScannerModal } from './SystemScannerModal';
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
  parsePastedBillText,
} from '../utils/calculations';

export interface AuditDraft {
  editingBillId?: string;
  originalAuditDate?: string;
  originalAuditedBy?: string;
  empName: string;
  cisfNo: string;
  billRef: string;
  basicPay: string;
  wardOverride: string;
  hospital: string;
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
  config: SystemConfig;
  currentUser: User;
  supabaseEnabled?: boolean;
  savingBill?: boolean;
  draftSaveStatus?: 'idle' | 'saving' | 'saved' | 'error';
  onSaveDraft?: () => Promise<boolean> | void;
  onUploadDocument?: (
    file: UploadedBillFile,
    recordId?: string,
    pageOrder?: number
  ) => Promise<UploadedBillFile>;
  onDeleteDocument?: (docId: string) => Promise<void>;
  onRefreshDocumentUrl?: (docId: string) => Promise<string | null>;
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
  savingBill = false,
  draftSaveStatus = 'idle',
  onSaveDraft,
  onUploadDocument,
  onDeleteDocument,
  onRefreshDocumentUrl,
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

  const [showBillPreview, setShowBillPreview] = useState(true);
  const [previewFullPage, setPreviewFullPage] = useState(false);
  const [entriesFullPage, setEntriesFullPage] = useState(false);
  const [previewPageIdx, setPreviewPageIdx] = useState(0);
  const [previewZoom, setPreviewZoom] = useState(100);
  const [activeRowIdx, setActiveRowIdx] = useState<number | null>(null);
  const [inputMode, setInputMode] = useState<'upload' | 'paste'>('upload');
  const [pastedText, setPastedText] = useState('');
  const [extractError, setExtractError] = useState<string | null>(null);

  // Mobile Camera QR Scanner & System Printer Scanner state
  const [systemScannerOpen, setSystemScannerOpen] = useState(false);
  const [mobileModalOpen, setMobileModalOpen] = useState(false);
  const [mobileSessionId, setMobileSessionId] = useState<string | null>(null);
  const [mobilePairCode, setMobilePairCode] = useState<string>('');
  const [mobileScanUrl, setMobileScanUrl] = useState<string>('');
  const [mobilePortalUrl, setMobilePortalUrl] = useState<string>('');
  const [mobileStatus, setMobileStatus] = useState<MobileConnectionStatus>('waiting');
  const [mobileDeviceLabel, setMobileDeviceLabel] = useState<string>('');
  const [mobileUploadProgress, setMobileUploadProgress] = useState<MobileUploadProgress | null>(null);
  const [mobileDocs, setMobileDocs] = useState<MobileScannedDocument[]>([]);
  const [mobileWsConnected, setMobileWsConnected] = useState(false);
  const [mobileQrExpiresAt, setMobileQrExpiresAt] = useState<number | null>(null);
  const [creatingMobileSession, setCreatingMobileSession] = useState(false);
  const desktopTokenRef = useRef<string>('');
  const mobileWsRef = useRef<WebSocket | null>(null);
  const seenMobileDocIdsRef = useRef<Set<string>>(new Set());
  const draftFilesRef = useRef<UploadedBillFile[]>(draft.files);
  draftFilesRef.current = draft.files;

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
    const src = file.data && file.data.startsWith('data:') ? file.data : file.signedUrl || file.data;
    if (!src) return file;
    if (src.startsWith('data:')) {
      return { ...file, data: src };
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
    const file = await ensureDataUrlForOcr(rawFile);
    if (!file.type.startsWith('image/')) return file;
    // Skip re-encoding already small images (< 300KB base64)
    if (file.data.length < 400_000) return file;

    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const maxDim = 1600;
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
            resolve(file);
            return;
          }
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, width, height);
          ctx.drawImage(img, 0, 0, width, height);
          const compressedData = canvas.toDataURL('image/jpeg', 0.84);
          if (compressedData.length < file.data.length) {
            resolve({ ...file, type: 'image/jpeg', data: compressedData });
          } else {
            resolve(file);
          }
        } catch {
          resolve(file);
        }
      };
      img.onerror = () => resolve(file);
      img.src = file.data;
    });
  };

  const uploadFilesAndTrack = async (
    rawFiles: UploadedBillFile[],
    mode: 'append' | 'replace',
    replaceTargetIdx = 0
  ) => {
    if (rawFiles.length === 0) return;
    if (!supabaseEnabled || !onUploadDocument) {
      if (mode === 'replace') {
        const replacement = rawFiles[0];
        onChangeDraft((prev) => ({
          ...prev,
          files: prev.files.map((item, idx) => (idx === replaceTargetIdx ? replacement : item)),
        }));
      } else {
        onChangeDraft((prev) => ({ ...prev, files: [...prev.files, ...rawFiles] }));
      }
      return;
    }

    const tempKeys = rawFiles.map(
      (_, idx) => `temp-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`
    );
    const oldReplacedFile = mode === 'replace' ? draftFilesRef.current[replaceTargetIdx] : undefined;

    if (mode === 'replace') {
      const placeholder: UploadedBillFile = {
        ...rawFiles[0],
        id: tempKeys[0],
        uploading: true,
        uploadError: undefined,
      };
      onChangeDraft((prev) => ({
        ...prev,
        files: prev.files.map((item, idx) => (idx === replaceTargetIdx ? placeholder : item)),
      }));
    } else {
      const placeholders: UploadedBillFile[] = rawFiles.map((f, idx) => ({
        ...f,
        id: tempKeys[idx],
        uploading: true,
        uploadError: undefined,
      }));
      onChangeDraft((prev) => ({
        ...prev,
        files: [...prev.files, ...placeholders],
      }));
    }

    const recordId = draft.editingBillId || 'draft';
    const baseOrder = mode === 'replace' ? replaceTargetIdx + 1 : draftFilesRef.current.length + 1;

    for (let i = 0; i < rawFiles.length; i++) {
      const raw = rawFiles[i];
      const tempKey = tempKeys[i];
      try {
        const uploaded = await onUploadDocument(raw, recordId, baseOrder + i);
        onChangeDraft((prev) => ({
          ...prev,
          files: prev.files.map((f) =>
            f.id === tempKey
              ? {
                  ...uploaded,
                  mobileDocId: raw.mobileDocId || uploaded.mobileDocId,
                  uploading: false,
                  uploadError: undefined,
                }
              : f
          ),
        }));
        if (mode === 'replace' && oldReplacedFile?.id && onDeleteDocument) {
          void onDeleteDocument(oldReplacedFile.id).catch(() => {});
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Upload failed';
        onChangeDraft((prev) => ({
          ...prev,
          files: prev.files.map((f) =>
            f.id === tempKey ? { ...f, uploading: false, uploadError: errMsg } : f
          ),
        }));
        onToast(`Document upload failed (${raw.name}): ${errMsg}`, 'error');
      }
    }
  };

  const handleFilesSelected = (fileList: FileList | null) => {
    if (!fileList) return;
    const filesArr = Array.from(fileList);
    // Read files sequentially so page upload order is preserved deterministically
    const readSequentially = async () => {
      const loaded: UploadedBillFile[] = [];
      for (const file of filesArr) {
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () =>
            resolve(typeof reader.result === 'string' ? reader.result : '');
          reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
          reader.readAsDataURL(file);
        });
        if (dataUrl) {
          loaded.push({
            name: file.name,
            type: file.type,
            size: file.size,
            data: dataUrl,
            source: 'desktop',
          });
        }
      }
      if (loaded.length > 0) {
        setShowBillPreview(true);
        await uploadFilesAndTrack(loaded, 'append');
      }
    };
    void readSequentially();
  };

  const handleReplaceFileSelected = (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0 || replaceIndex === null) return;
    const targetIdx = replaceIndex;
    setReplaceIndex(null);
    const file = fileList[0];
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = typeof reader.result === 'string' ? reader.result : '';
      if (!dataUrl) return;
      setPreviewPageIdx(targetIdx);
      setShowBillPreview(true);
      void uploadFilesAndTrack(
        [{ name: file.name, type: file.type, size: file.size, data: dataUrl, source: 'desktop' }],
        'replace',
        targetIdx
      );
      onToast(`Replaced page ${targetIdx + 1} with ${file.name}.`, 'info');
    };
    reader.readAsDataURL(file);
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
  ): Promise<AuditEntry[]> => {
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
              'Extract EVERY line item from the medical bill image/document strictly in the EXACT top-to-bottom serial order as printed on the bill. Do NOT group by category, do NOT sort alphabetically, and do NOT reorder items. Each JSON item must be: {"srNo": number, "date": string, "treatment": string, "qty": number, "unitRate": number, "amount": number, "discount": number, "netAmount": number}. Preserve exact printed line sequence. Return ONLY a valid JSON array.',
          },
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: file.data } }],
          },
        ],
        max_tokens: 4000,
      }),
    });

    if (!resp.ok) throw new Error(`API error (${resp.status}) on page ${pageNum}`);
    const data = await resp.json();
    const text = data.choices?.[0]?.message?.content || '';
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) throw new Error(`Could not parse AI response for page ${pageNum}`);
    const parsed = JSON.parse(jsonMatch[0]) as Array<Record<string, unknown>>;
    return parsed.map((it, i) => ({
      srNo: i + 1,
      billPage: pageNum,
      date: String(it.date || ''),
      treatment: String(it.treatment || ''),
      cghsName: '',
      qty: Number(it.qty) || 1,
      billedRate: Number(it.unitRate) || 0,
      billedAmount: Number(it.netAmount || it.amount) || 0,
      discount: Number(it.discount) || 0,
      cghsCode: '',
      cghsRate: null,
      confidence: '',
      status: 'Pending',
      remarks: `Page ${pageNum} (bill serial)`,
    }));
  };

  interface ExtractedBillMeta {
    patientName?: string;
    hospitalName?: string;
    billNumber?: string;
    billDate?: string;
  }

  const applyExtractedBillMeta = (meta?: ExtractedBillMeta) => {
    if (!meta) return;
    onChangeDraft((prev) => ({
      ...prev,
      empName: prev.empName.trim() ? prev.empName : (meta.patientName || '').trim(),
      hospital: prev.hospital.trim() ? prev.hospital : (meta.hospitalName || '').trim(),
      billRef: prev.billRef.trim() ? prev.billRef : (meta.billNumber || '').trim(),
    }));
  };

  const extractWithServerGemini = async (
    payload: {
      files?: UploadedBillFile[];
      rawText?: string;
      pageOffset?: number;
    },
    signal?: AbortSignal
  ): Promise<{ entries: AuditEntry[]; billMeta?: ExtractedBillMeta }> => {
    const resp = await fetch('/api/extract-bill', {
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
        date?: string;
        treatment?: string;
        qty?: number;
        unitRate?: number;
        amount?: number;
        discount?: number;
        netAmount?: number;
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
    const fallbackDate = (data.billMeta?.billDate || '').trim();
    const entries: AuditEntry[] = items.map((it, idx) => {
      const qty = Number(it.qty) > 0 ? Number(it.qty) : 1;
      const billedAmount = Number(it.netAmount ?? it.amount) || 0;
      const billedRate = Number(it.unitRate) || (qty > 0 ? billedAmount / qty : billedAmount);
      return {
        srNo: idx + 1,
        billPage: Number(it.billPage) || 1,
        date: String(it.date || fallbackDate || ''),
        treatment: String(it.treatment || '').trim(),
        cghsName: '',
        qty,
        billedRate,
        billedAmount,
        discount: Number(it.discount) || 0,
        cghsCode: '',
        cghsRate: null,
        confidence: '',
        status: 'Pending',
        remarks: `Page ${Number(it.billPage) || 1} (bill serial)`,
      };
    });
    return { entries, billMeta: data.billMeta };
  };

  const extractFilesWithServerParallel = async (
    files: UploadedBillFile[],
    signal: AbortSignal,
    startPageOffset = 1
  ): Promise<{ entries: AuditEntry[]; billMeta?: ExtractedBillMeta }> => {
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
    const resultsByPage: AuditEntry[][] = new Array(total);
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
            hospitalName: combinedMeta.hospitalName || pageRes.billMeta.hospitalName,
            billNumber: combinedMeta.billNumber || pageRes.billMeta.billNumber,
            billDate: combinedMeta.billDate || pageRes.billMeta.billDate,
          };
        }
        resultsByPage[idx] = pageRes.entries.map((e) => ({
          ...e,
          billPage: pageNum,
          remarks: `Page ${pageNum} (bill serial)`,
        }));
        completed += 1;
        setScanProgress(`Scanning ${completed} / ${total} pages...`);
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, total) }, () => worker()));
    return { entries: reindexSerial(resultsByPage.flat()), billMeta: combinedMeta };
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
    try {
      let extracted: AuditEntry[] = [];
      let extractedMeta: ExtractedBillMeta | undefined;
      const pageOffset = options?.pageOffset || 1;
      const useOpenAi =
        config.aiProvider === 'openai' &&
        Boolean(config.openaiKey && config.openaiKey.trim().startsWith('sk-'));

      if (useOpenAi) {
        try {
          for (let pageIdx = 0; pageIdx < targetFiles.length; pageIdx++) {
            if (controller.signal.aborted) {
              throw new DOMException('Scan cancelled', 'AbortError');
            }
            setScanProgress(`Scanning page ${pageOffset + pageIdx}...`);
            const optimized = await compressImageForOcr(targetFiles[pageIdx]);
            const pageEntries = await extractSinglePageWithOpenAI(
              optimized,
              pageOffset + pageIdx
            );
            extracted.push(...pageEntries);
          }
          extracted = reindexSerial(extracted);
        } catch (openAiErr) {
          if (openAiErr instanceof DOMException && openAiErr.name === 'AbortError') {
            throw openAiErr;
          }
          const errMsg = openAiErr instanceof Error ? openAiErr.message : '';
          onToast(
            errMsg.includes('429')
              ? 'OpenAI rate limit (429) hit — switching to built-in bill scanner...'
              : 'OpenAI scan failed — switching to built-in bill scanner...',
            'warning'
          );
          const res = await extractFilesWithServerParallel(
            targetFiles,
            controller.signal,
            pageOffset
          );
          extracted = res.entries;
          extractedMeta = res.billMeta;
        }
      } else {
        const res = await extractFilesWithServerParallel(
          targetFiles,
          controller.signal,
          pageOffset
        );
        extracted = res.entries;
        extractedMeta = res.billMeta;
      }

      applyExtractedBillMeta(extractedMeta);

      if (extracted.length === 0) {
        const msg = 'No line items were detected in the uploaded bill.';
        setExtractError(msg);
        onToast(msg, 'warning');
        return;
      }

      const matched = matchEntriesWithMaster(
        extracted,
        cghsMaster,
        draft.tier,
        draft.facility,
        activeWard
      );
      onChangeDraft((prev) => ({
        ...prev,
        entries: options?.appendToExisting
          ? reindexSerial([...prev.entries, ...matched])
          : reindexSerial(matched),
      }));
      setShowBillPreview(true);
      onToast(`Extracted ${matched.length} bill items serially.`, 'success');
      onLogAudit(
        'BILL_EXTRACT',
        `Extracted ${matched.length} entries serially across ${targetFiles.length} file(s)`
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
    await runOcrOnFiles(draft.files, { appendToExisting: false, pageOffset: 1 });
  };

  const runOcrRef = useRef(runOcrOnFiles);
  runOcrRef.current = runOcrOnFiles;

  // ---------- MOBILE CAMERA QR SCANNER HANDLERS & SYNC ----------
  const handleIncomingMobileDocs = (incoming: MobileScannedDocument[]) => {
    const fresh = incoming.filter((d) => !seenMobileDocIdsRef.current.has(d.id));
    if (fresh.length === 0) return;

    for (const d of fresh) {
      seenMobileDocIdsRef.current.add(d.id);
    }

    setMobileDocs((prev) => {
      const existingIds = new Set(prev.map((p) => p.id));
      const toAdd = fresh.filter((d) => !existingIds.has(d.id));
      return toAdd.length > 0 ? [...prev, ...toAdd] : prev;
    });

    const newBillFiles: UploadedBillFile[] = fresh.map((d) => ({
      name: d.name,
      type: d.type,
      data: d.dataUrl,
      mobileDocId: d.id,
      source: 'mobile',
    }));

    const priorCount = draftFilesRef.current.length;
    setInputMode('upload');
    setShowBillPreview(true);
    setPreviewPageIdx(priorCount);
    void uploadFilesAndTrack(newBillFiles, 'append');

    onLogAudit(
      'MOBILE_SCAN_UPLOAD',
      `Received ${fresh.length} scanned document(s) via mobile camera`
    );
    onToast(
      `Received ${fresh.length} scanned document(s) from mobile. Starting OCR extraction...`,
      'success'
    );

    // Automatically initiate OCR and AI extraction on the newly uploaded documents
    void runOcrRef.current(newBillFiles, {
      appendToExisting: priorCount > 0,
      pageOffset: priorCount + 1,
    });
  };

  const handleIncomingSystemScanFiles = (
    scannedFiles: UploadedBillFile[],
    autoOcr: boolean
  ) => {
    if (scannedFiles.length === 0) return;
    const priorCount = draftFilesRef.current.length;
    setInputMode('upload');
    setShowBillPreview(true);
    setPreviewPageIdx(priorCount);
    void uploadFilesAndTrack(scannedFiles, 'append');

    onLogAudit(
      'SYSTEM_SCANNER_UPLOAD',
      `Added ${scannedFiles.length} document(s) from system printer/scanner`
    );
    onToast(
      autoOcr
        ? `Added ${scannedFiles.length} scanned page(s) from printer/scanner. Starting OCR extraction...`
        : `Added ${scannedFiles.length} scanned page(s) to Medical Bill Input.`,
      'success'
    );

    if (autoOcr) {
      void runOcrRef.current(scannedFiles, {
        appendToExisting: priorCount > 0,
        pageOffset: priorCount + 1,
      });
    }
  };

  const handleDeletedMobileDoc = (docId: string) => {
    setMobileDocs((prev) => prev.filter((d) => d.id !== docId));
    const targetFile = draftFilesRef.current.find((f) => f.mobileDocId === docId);
    if (targetFile?.id && !targetFile.id.startsWith('temp-') && onDeleteDocument) {
      void onDeleteDocument(targetFile.id).catch(() => {});
    }
    onChangeDraft((prev) => ({
      ...prev,
      files: prev.files.filter((f) => f.mobileDocId !== docId),
    }));
  };

  const createNewMobileSession = async () => {
    if (creatingMobileSession) return;
    setCreatingMobileSession(true);
    try {
      // Terminate prior session cleanly if one exists
      if (mobileSessionId && desktopTokenRef.current) {
        void fetch(
          `/api/mobile-scan/sessions/${encodeURIComponent(mobileSessionId)}/disconnect`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${desktopTokenRef.current}`,
              'x-cghs-user': currentUser.username,
            },
          }
        ).catch(() => {});
      }

      const resp = await fetch('/api/mobile-scan/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: currentUser.username,
          fullName: currentUser.fullName,
          draftSessionId,
          billRef: draft.billRef,
        }),
      });
      const data = (await resp.json()) as {
        sessionId?: string;
        pairCode?: string;
        desktopToken?: string;
        scanUrl?: string;
        mobilePortalUrl?: string;
        qrExpiresAt?: number;
        status?: MobileConnectionStatus;
        error?: string;
      };
      if (!resp.ok || !data.sessionId || !data.desktopToken || !data.scanUrl) {
        throw new Error(data.error || 'Failed to create mobile scan session.');
      }

      desktopTokenRef.current = data.desktopToken;
      setMobileSessionId(data.sessionId);
      setMobilePairCode(data.pairCode || '');
      setMobileScanUrl(data.scanUrl);
      setMobilePortalUrl(data.mobilePortalUrl || '');
      setMobileQrExpiresAt(data.qrExpiresAt || null);
      setMobileStatus(data.status || 'waiting');
      setMobileDeviceLabel('');
      setMobileUploadProgress(null);
      setMobileDocs([]);
      setMobileModalOpen(true);
      onLogAudit('MOBILE_QR_CREATED', `Created mobile scanner QR for bill session #${draftSessionId}`);
    } catch (err) {
      onToast(
        err instanceof Error ? err.message : 'Unable to initialize mobile scanner.',
        'error'
      );
    } finally {
      setCreatingMobileSession(false);
    }
  };

  const handleOpenMobileScanner = () => {
    if (
      mobileSessionId &&
      desktopTokenRef.current &&
      mobileStatus !== 'disconnected' &&
      mobileStatus !== 'expired'
    ) {
      setMobileModalOpen(true);
      return;
    }
    void createNewMobileSession();
  };

  const handleDisconnectMobile = async () => {
    const sid = mobileSessionId;
    const tok = desktopTokenRef.current;
    if (mobileWsRef.current) {
      mobileWsRef.current.close();
      mobileWsRef.current = null;
    }
    setMobileWsConnected(false);
    setMobileStatus('disconnected');
    if (sid && tok) {
      try {
        await fetch(`/api/mobile-scan/sessions/${encodeURIComponent(sid)}/disconnect`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tok}`,
            'x-cghs-user': currentUser.username,
          },
        });
      } catch {
        // ignore network errors
      }
      onLogAudit('MOBILE_DISCONNECT', `Disconnected mobile scanner session ${sid.slice(0, 8)}`);
    }
    desktopTokenRef.current = '';
    setMobileSessionId(null);
    setMobilePairCode('');
    setMobileScanUrl('');
    setMobilePortalUrl('');
    setMobileModalOpen(false);
    onToast('Mobile scanner session disconnected.', 'info');
  };

  const handleDeleteSyncedDoc = async (docId: string) => {
    handleDeletedMobileDoc(docId);
    if (mobileSessionId && desktopTokenRef.current) {
      try {
        await fetch(
          `/api/mobile-scan/sessions/${encodeURIComponent(mobileSessionId)}/documents/${encodeURIComponent(docId)}`,
          {
            method: 'DELETE',
            headers: {
              Authorization: `Bearer ${desktopTokenRef.current}`,
              'x-cghs-user': currentUser.username,
            },
          }
        );
      } catch {
        // ignore transient errors
      }
    }
  };

  // Real-time WebSocket + polling fallback for active mobile scan session
  useEffect(() => {
    const sid = mobileSessionId;
    const tok = desktopTokenRef.current;
    if (!sid || !tok) return;

    let active = true;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws/mobile-scanner`;

    try {
      const ws = new WebSocket(wsUrl);
      mobileWsRef.current = ws;

      ws.onopen = () => {
        if (!active) {
          ws.close();
          return;
        }
        ws.send(
          JSON.stringify({
            type: 'auth',
            sessionId: sid,
            role: 'desktop',
            token: tok,
            username: currentUser.username,
          })
        );
      };

      ws.onmessage = (evt) => {
        if (!active) return;
        try {
          const msg = JSON.parse(String(evt.data || '{}')) as {
            type?: string;
            status?: MobileConnectionStatus;
            mobileDeviceLabel?: string;
            uploadProgress?: MobileUploadProgress | null;
            documents?: MobileScannedDocument[];
            docId?: string;
          };

          if (msg.type === 'session:state') {
            setMobileWsConnected(true);
            if (msg.status) setMobileStatus(msg.status);
            if (msg.mobileDeviceLabel !== undefined) setMobileDeviceLabel(msg.mobileDeviceLabel);
            if (msg.uploadProgress !== undefined) setMobileUploadProgress(msg.uploadProgress);
            if (Array.isArray(msg.documents) && msg.documents.length > 0) {
              handleIncomingMobileDocs(msg.documents);
            }
          } else if (msg.type === 'session:status') {
            if (msg.status) setMobileStatus(msg.status);
            if (msg.mobileDeviceLabel !== undefined) setMobileDeviceLabel(msg.mobileDeviceLabel);
            if (msg.uploadProgress !== undefined) setMobileUploadProgress(msg.uploadProgress);
          } else if (msg.type === 'documents:uploaded') {
            if (msg.status) setMobileStatus(msg.status);
            if (msg.uploadProgress !== undefined) setMobileUploadProgress(msg.uploadProgress);
            if (Array.isArray(msg.documents)) {
              handleIncomingMobileDocs(msg.documents);
            }
          } else if (msg.type === 'document:deleted' && msg.docId) {
            handleDeletedMobileDoc(msg.docId);
          } else if (msg.type === 'session:terminated') {
            setMobileWsConnected(false);
            setMobileStatus(msg.status === 'expired' ? 'expired' : 'disconnected');
          }
        } catch {
          // ignore malformed frame
        }
      };

      ws.onclose = () => {
        if (active) setMobileWsConnected(false);
      };
    } catch {
      setMobileWsConnected(false);
    }

    // Periodic polling fallback if WebSocket is unavailable or interrupted
    const pollTimer = setInterval(async () => {
      if (!active || !desktopTokenRef.current) return;
      if (mobileWsRef.current && mobileWsRef.current.readyState === WebSocket.OPEN) return;

      try {
        const resp = await fetch(`/api/mobile-scan/sessions/${encodeURIComponent(sid)}/status`, {
          headers: {
            Authorization: `Bearer ${desktopTokenRef.current}`,
            'x-cghs-user': currentUser.username,
          },
        });
        if (!active) return;
        if (resp.status === 404 || resp.status === 410) {
          setMobileStatus('expired');
          return;
        }
        if (resp.ok) {
          const data = (await resp.json()) as {
            status?: MobileConnectionStatus;
            mobileDeviceLabel?: string;
            uploadProgress?: MobileUploadProgress | null;
            documents?: MobileScannedDocument[];
          };
          if (data.status) setMobileStatus(data.status);
          if (data.mobileDeviceLabel !== undefined) setMobileDeviceLabel(data.mobileDeviceLabel);
          if (data.uploadProgress !== undefined) setMobileUploadProgress(data.uploadProgress);
          if (Array.isArray(data.documents) && data.documents.length > 0) {
            handleIncomingMobileDocs(data.documents);
          }
        }
      } catch {
        // ignore transient poll error
      }
    }, 2500);

    return () => {
      active = false;
      clearInterval(pollTimer);
      if (mobileWsRef.current) {
        mobileWsRef.current.close();
        mobileWsRef.current = null;
      }
    };
  }, [mobileSessionId, currentUser.username]);

  // Ensure active mobile session is cleanly terminated if user leaves New Audit or starts a new bill
  useEffect(() => {
    return () => {
      const sid = mobileSessionId;
      const tok = desktopTokenRef.current;
      if (sid && tok) {
        void fetch(`/api/mobile-scan/sessions/${encodeURIComponent(sid)}/disconnect`, {
          method: 'POST',
          keepalive: true,
          headers: {
            Authorization: `Bearer ${tok}`,
            'x-cghs-user': currentUser.username,
          },
        }).catch(() => {});
      }
    };
  }, [mobileSessionId, currentUser.username]);

  const handleProcessPastedBill = async () => {
    if (!pastedText.trim()) {
      onToast('Paste the bill lines first.', 'warning');
      return;
    }
    setExtracting(true);
    setExtractError(null);
    try {
      let extracted = parsePastedBillText(pastedText);
      if (extracted.length === 0) {
        const res = await extractWithServerGemini({ rawText: pastedText });
        extracted = res.entries;
        applyExtractedBillMeta(res.billMeta);
      }
      if (extracted.length === 0) {
        const msg = 'Could not detect line items from pasted text.';
        setExtractError(msg);
        onToast(msg, 'warning');
        return;
      }
      const matched = matchEntriesWithMaster(
        extracted,
        cghsMaster,
        draft.tier,
        draft.facility,
        activeWard
      );
      onChangeDraft((prev) => ({ ...prev, entries: reindexSerial(matched) }));
      onToast(`Parsed ${matched.length} bill items serially.`, 'success');
      onLogAudit('BILL_PASTE_PARSE', `Parsed ${matched.length} entries serially from pasted text`);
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
      const prevCode = next[idx].cghsCode;
      const updated = { ...next[idx], ...patch };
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
      next[idx] = updated;
      return { ...prev, entries: next };
    });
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
        date: prev.entries[afterIdx]?.date || new Date().toISOString().slice(0, 10),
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
          date: new Date().toISOString().slice(0, 10),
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

  const summary = useMemo(() => {
    let billed = 0,
      ceiling = 0,
      deduction = 0,
      payable = 0;
    draft.entries.forEach((e) => {
      billed += Number(e.billedAmount) || 0;
      const c = calcCeiling(e);
      const p = calcPayable(e, c);
      const d = calcDeduction(e, c);
      if (c !== null) ceiling += c;
      if (p !== null) payable += p;
      deduction += d;
    });
    return { billed, ceiling, deduction, payable };
  }, [draft.entries]);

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

  const handleSave = async () => {
    if (savingBill) return;
    if (draft.files.some((f) => f.uploading)) {
      onToast('Please wait for document uploads to finish before saving.', 'warning');
      return;
    }
    if (draft.entries.length === 0) {
      onToast('No entries to save.', 'warning');
      return;
    }
    const todayIso = new Date().toISOString().slice(0, 10);
    const normalizedEntries = reindexSerial(draft.entries).map((e) => ({
      ...e,
      date: e.date && e.date.trim() ? e.date.trim() : todayIso,
    }));
    const billRef = draft.billRef.trim() || 'BILL-' + Date.now();
    const bill: BillRecord = {
      id: draft.editingBillId || 'bill-' + Date.now(),
      billRef,
      empName: draft.empName.trim() || 'Unknown',
      cisfNo: draft.cisfNo.trim(),
      hospital: draft.hospital.trim() || 'Unknown',
      city: draft.city.trim(),
      cityClass: draft.cityClass,
      tier: draft.tier,
      facility: draft.facility,
      ward: activeWard,
      basicPay: Number(draft.basicPay) || 0,
      entries: normalizedEntries,
      totalBilled: summary.billed,
      totalPayable: summary.payable,
      totalDeduction: summary.deduction,
      status: 'Finalized',
      auditDate: draft.originalAuditDate || new Date().toISOString(),
      auditedBy: draft.originalAuditedBy || currentUser.username,
      documents: draft.files.filter((f) => !f.uploading),
    };
    const ok = await onSaveBill(bill);
    if (ok !== false) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const activePreviewFile = draft.files[previewPageIdx] || draft.files[0];
  const activePreviewUrl = activePreviewFile
    ? activePreviewFile.signedUrl || activePreviewFile.data
    : '';

  const handleDownloadActiveFile = async () => {
    if (!activePreviewFile) return;
    let url = activePreviewUrl;
    if (activePreviewFile.id && !activePreviewFile.id.startsWith('temp-') && onRefreshDocumentUrl) {
      const freshUrl = await onRefreshDocumentUrl(activePreviewFile.id);
      if (freshUrl) url = freshUrl;
    }
    if (!url) {
      onToast('Document URL unavailable. Please retry.', 'error');
      return;
    }
    const a = document.createElement('a');
    a.href = url;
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
            <div>
              <label className="text-xs font-medium text-slate-600 mb-1 block">
                Bill Ref No.
              </label>
              <input
                type="text"
                value={draft.billRef}
                onChange={(e) => onChangeDraft((p) => ({ ...p, billRef: e.target.value }))}
                placeholder="Auto if empty"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg font-mono"
              />
            </div>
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

              {/* Mobile Camera QR Scanner & System Printer/Scanner Triggers */}
              <div className="mt-3 space-y-2">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={creatingMobileSession}
                    onClick={handleOpenMobileScanner}
                    className="w-full py-2.5 px-3 bg-slate-900 hover:bg-slate-800 disabled:opacity-60 text-white rounded-lg text-xs font-semibold flex items-center justify-center gap-2 transition-colors"
                  >
                    <Smartphone className="w-4 h-4 text-emerald-400 shrink-0" />
                    <span className="truncate">
                      {creatingMobileSession
                        ? 'Generating QR...'
                        : 'Scan Documents Using Mobile Camera'}
                    </span>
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

                {mobileSessionId && mobileStatus !== 'disconnected' && (
                  <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg text-[11px] flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => setMobileModalOpen(true)}
                      className="flex items-center gap-1.5 text-left font-medium text-slate-800 hover:text-blue-700 min-w-0"
                    >
                      <QrCode className="w-3.5 h-3.5 text-blue-700 shrink-0" />
                      <span className="truncate">
                        {mobileStatus === 'waiting' && 'Waiting for Mobile Connection'}
                        {mobileStatus === 'connected' && 'Mobile Connected'}
                        {mobileStatus === 'scanning' && 'Document Scanning in Progress'}
                        {mobileStatus === 'uploading' &&
                          `Uploading (${mobileUploadProgress?.percent || 0}%)...`}
                        {mobileStatus === 'uploaded' && 'Document Uploaded Successfully'}
                        {mobileStatus === 'expired' && 'QR Session Expired'}
                      </span>
                    </button>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Wifi
                        className={`w-3.5 h-3.5 ${
                          mobileWsConnected ? 'text-emerald-600' : 'text-slate-400'
                        }`}
                      />
                      <button
                        type="button"
                        onClick={() => setMobileModalOpen(true)}
                        className="text-blue-700 hover:underline font-semibold"
                      >
                        QR
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {draft.files.length > 0 && (
                <div className="mt-3 space-y-1.5">
                  {draft.files.map((f, i) => (
                    <div
                      key={`${f.id || f.mobileDocId || f.name}-${i}`}
                      className="flex items-center gap-2 p-2 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                    >
                      <span className="font-mono text-[11px] font-semibold text-slate-500 shrink-0">
                        P{i + 1}
                      </span>
                      {f.type.startsWith('image') ? (
                        <img
                          src={f.signedUrl || f.data}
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
                      {f.uploading && (
                        <span className="text-[10px] font-medium text-blue-700 shrink-0">
                          Uploading...
                        </span>
                      )}
                      {!f.uploading && f.uploadError && (
                        <span
                          title={f.uploadError}
                          className="text-[10px] font-medium text-red-600 shrink-0"
                        >
                          Upload failed
                        </span>
                      )}
                      {f.source === 'mobile' && (
                        <span
                          title="Uploaded via mobile camera"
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
                          if (f.mobileDocId) {
                            void handleDeleteSyncedDoc(f.mobileDocId);
                          } else {
                            if (f.id && !f.id.startsWith('temp-') && onDeleteDocument) {
                              void onDeleteDocument(f.id).catch(() => {});
                            }
                            onChangeDraft((p) => ({
                              ...p,
                              files: p.files.filter((_, idx) => idx !== i),
                            }));
                          }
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
                  disabled={draft.files.length === 0 || extracting}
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
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <div className="bg-white rounded-xl border border-slate-200 p-3.5">
            <div className="text-xs text-slate-500">Total Billed</div>
            <div className="font-display font-bold text-slate-900 tabular-nums mt-0.5">
              {inr(summary.billed)}
            </div>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-3.5">
            <div className="text-xs text-slate-500">CGHS Ceiling</div>
            <div className="font-display font-bold text-blue-700 tabular-nums mt-0.5">
              {inr(summary.ceiling)}
            </div>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-3.5">
            <div className="text-xs text-slate-500">Deduction</div>
            <div className="font-display font-bold text-amber-700 tabular-nums mt-0.5">
              {inr(summary.deduction)}
            </div>
          </div>
          <div className="bg-white rounded-xl border border-slate-200 p-3.5">
            <div className="text-xs text-slate-500">Net Payable</div>
            <div className="font-display font-bold text-emerald-700 tabular-nums mt-0.5">
              {inr(summary.payable)}
            </div>
          </div>
        </div>

        {/* Uploaded Bill Scan Cross-Check Viewer */}
        {draft.files.length > 0 && showBillPreview && activePreviewFile && (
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
                  Uploaded Bill Scan (Cross-Check Reference)
                </span>
                <div className="flex items-center gap-1">
                  {draft.files.map((f, idx) => (
                    <button
                      key={`${f.name}-tab-${idx}`}
                      type="button"
                      onClick={() => setPreviewPageIdx(idx)}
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
                  onClick={() => void handleDownloadActiveFile()}
                  title="Download attached document"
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
                <img
                  src={activePreviewUrl}
                  alt={`Uploaded bill page ${previewPageIdx + 1}`}
                  style={{ width: `${previewZoom}%`, maxWidth: 'none' }}
                  onError={() => {
                    if (
                      activePreviewFile.id &&
                      !activePreviewFile.id.startsWith('temp-') &&
                      onRefreshDocumentUrl
                    ) {
                      void onRefreshDocumentUrl(activePreviewFile.id);
                    }
                  }}
                  className="rounded border border-slate-300 shadow-xs bg-white self-start"
                />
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
                <div className="flex items-center gap-4 text-xs bg-slate-50 border border-slate-200 rounded-lg px-3 py-1.5 tabular-nums">
                  <span>
                    Billed: <strong className="text-slate-900">{inr(summary.billed)}</strong>
                  </span>
                  <span>
                    Ceiling: <strong className="text-blue-700">{inr(summary.ceiling)}</strong>
                  </span>
                  <span>
                    Deduct: <strong className="text-amber-700">{inr(summary.deduction)}</strong>
                  </span>
                  <span>
                    Payable: <strong className="text-emerald-700">{inr(summary.payable)}</strong>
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
              {draft.files.length > 0 && !showBillPreview && !entriesFullPage && (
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
                    empName: draft.empName,
                    hospital: draft.hospital,
                    ward: activeWard,
                    billRef: draft.billRef || 'Bill',
                    auditedBy: currentUser.username,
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
                onClick={() => {
                  if (draft.entries.length === 0) {
                    onToast('No data to export.', 'warning');
                    return;
                  }
                  exportBillPdf(reindexSerial(draft.entries), {
                    billRef: draft.billRef || 'Bill',
                    empName: draft.empName,
                    cisfNo: draft.cisfNo,
                    hospital: draft.hospital,
                    ward: activeWard,
                    auditedBy: currentUser.username,
                  });
                  onLogAudit('EXPORT_PDF', `Exported PDF for ${draft.billRef || 'Bill'}`);
                  onToast('PDF exported.', 'success');
                }}
                className="px-3 py-1.5 bg-red-600 hover:bg-red-700 text-white rounded-lg text-xs font-medium flex items-center gap-1 whitespace-nowrap"
              >
                <FileDown className="w-3.5 h-3.5" />
                <span>PDF</span>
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

          <div className={entriesFullPage ? 'flex-1 overflow-auto' : 'overflow-auto max-h-[600px]'}>
            <table className="w-full text-xs">
              <thead className="bg-slate-900 text-white sticky top-0 z-10">
                <tr>
                  <th className="px-2 py-2.5 text-left whitespace-nowrap">Sr. #</th>
                  <th className="px-2 py-2.5 text-left">Date</th>
                  <th className="px-2 py-2.5 text-left min-w-[170px]">
                    Treatment (As Per Bill)
                  </th>
                  <th className="px-2 py-2.5 text-left min-w-[140px]">CGHS Name</th>
                  <th className="px-2 py-2.5 text-center">Qty</th>
                  <th className="px-2 py-2.5 text-right">Billed ₹</th>
                  <th className="px-2 py-2.5 text-left min-w-[100px]">CGHS Code</th>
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
                    const ceiling = calcCeiling(entry);
                    const payable = calcPayable(entry, ceiling);
                    const deduction = calcDeduction(entry, ceiling);
                    const statusColor =
                      entry.status === 'Matched'
                        ? 'text-emerald-700'
                        : entry.status === 'Not Found'
                          ? 'text-red-700'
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
                          {entry.billPage && draft.files.length > 1 && (
                            <span className="text-[10px] text-slate-400 ml-1">
                              P{entry.billPage}
                            </span>
                          )}
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="text"
                            value={entry.date}
                            onChange={(e) => updateEntry(idx, { date: e.target.value })}
                            className="w-24 px-1.5 py-1 border border-transparent hover:border-slate-300 rounded text-xs tabular-nums"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="text"
                            value={entry.treatment}
                            onChange={(e) => updateEntry(idx, { treatment: e.target.value })}
                            className="w-full px-1.5 py-1 border border-transparent hover:border-slate-300 rounded text-xs font-medium text-slate-900"
                          />
                        </td>
                        <td className="px-2 py-1.5">
                          <input
                            type="text"
                            value={entry.cghsName}
                            onChange={(e) => updateEntry(idx, { cghsName: e.target.value })}
                            className="w-full px-1.5 py-1 border border-transparent hover:border-slate-300 rounded text-xs"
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
                              value={entry.cghsCode}
                              onChange={(e) => updateEntry(idx, { cghsCode: e.target.value })}
                              placeholder="—"
                              className="w-20 px-1.5 py-1 border border-transparent hover:border-slate-300 rounded text-xs font-mono"
                            />
                            {entry.cghsCode && (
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
                        <td className="px-2 py-1.5 text-right tabular-nums">
                          {formatRate(entry.cghsRate)}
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
                          {entry.status}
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
                  <td colSpan={2} />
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
                                status: 'Matched',
                                confidence: 'Manual Select',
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

      <MobileQrModal
        open={mobileModalOpen}
        sessionId={mobileSessionId}
        pairCode={mobilePairCode}
        scanUrl={mobileScanUrl}
        mobilePortalUrl={mobilePortalUrl}
        status={mobileStatus}
        mobileDeviceLabel={mobileDeviceLabel}
        uploadProgress={mobileUploadProgress}
        documents={mobileDocs}
        wsConnected={mobileWsConnected}
        qrExpiresAt={mobileQrExpiresAt}
        billRef={draft.billRef}
        username={currentUser.username}
        onClose={() => {
          setMobileModalOpen(false);
          if (mobileStatus === 'waiting') {
            void handleDisconnectMobile();
          }
        }}
        onDisconnect={() => void handleDisconnectMobile()}
        onRegenerateQr={() => void createNewMobileSession()}
        onDeleteDocument={(docId) => void handleDeleteSyncedDoc(docId)}
        onPreviewDocument={(doc) => {
          const foundIdx = draft.files.findIndex((f) => f.mobileDocId === doc.id);
          if (foundIdx >= 0) {
            setPreviewPageIdx(foundIdx);
            setShowBillPreview(true);
          }
          setMobileModalOpen(false);
        }}
      />

      <SystemScannerModal
        open={systemScannerOpen}
        username={currentUser.username}
        billRef={draft.billRef}
        onClose={() => setSystemScannerOpen(false)}
        onAddDocuments={handleIncomingSystemScanFiles}
      />
    </div>
  );
}
