import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Camera,
  CheckCircle2,
  FileText,
  FolderOpen,
  Loader2,
  Printer,
  RefreshCw,
  RotateCw,
  ScanLine,
  Trash2,
  X,
} from 'lucide-react';
import { UploadedBillFile } from '../types/cghs';
import {
  FULL_QUAD,
  ScanFilterMode,
  buildMultiPagePdf,
  detectDocumentQuad,
  warpPerspectiveAndEnhance,
} from '../utils/documentScanner';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';

interface SystemScannerDevice {
  id: string;
  name: string;
  manufacturer: string;
  backend: 'windows-wia' | 'linux-sane';
}

interface DeviceDiscoveryResponse {
  platform: string;
  isCloudHosted: boolean;
  driverAvailable: boolean;
  driverName: string;
  devices: SystemScannerDevice[];
  hint: string;
}

interface ScannedQueueItem {
  id: string;
  kind: 'image' | 'pdf';
  name: string;
  mimeType: string;
  rawDataUrl: string;
  processedDataUrl: string;
  rotationDeg: number;
  filterMode: ScanFilterMode;
  size: number;
}

interface SystemScannerModalProps {
  open: boolean;
  username: string;
  billRef: string;
  authedFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  onClose: () => void;
  onAddDocuments: (files: UploadedBillFile[], autoOcr: boolean) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function SystemScannerModal({
  open,
  username,
  billRef,
  authedFetch,
  onClose,
  onAddDocuments,
}: SystemScannerModalProps) {
  const [discovering, setDiscovering] = useState(false);
  const [discovery, setDiscovery] = useState<DeviceDiscoveryResponse | null>(null);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string>('');
  const [dpi, setDpi] = useState<150 | 200 | 300>(200);
  const [colorMode, setColorMode] = useState<ScanFilterMode>('color');
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState<string>('');
  const [queue, setQueue] = useState<ScannedQueueItem[]>([]);
  const [combineIntoPdf, setCombineIntoPdf] = useState(false);
  const [autoOcr, setAutoOcr] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [processingItemId, setProcessingItemId] = useState<string | null>(null);

  // Optional USB Document Camera / Desktop Webcam fallback
  const [webcamOpen, setWebcamOpen] = useState(false);
  const [webcamReady, setWebcamReady] = useState(false);
  const [webcamError, setWebcamError] = useState<string>('');
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const filePickerRef = useRef<HTMLInputElement | null>(null);

  const stopWebcam = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    setWebcamReady(false);
  }, []);

  const refreshDevices = useCallback(async () => {
    setDiscovering(true);
    setScanError('');
    try {
      const doFetch = authedFetch || fetch;
      const resp = await doFetch('/api/system-scanner/devices');
      const { data, rawText, isJson } = await safeParseJsonResponse<
        DeviceDiscoveryResponse & { error?: string }
      >(resp);
      if (!resp.ok || !isJson || !data) {
        setScanError(
          extractSafeApiError(resp, data, rawText, 'Authentication required for system scanner.')
        );
        setDiscovery(null);
        return;
      }
      setDiscovery(data);
      if (data.devices && data.devices.length > 0) {
        setSelectedDeviceId((prev) =>
          data.devices.some((d) => d.id === prev) ? prev : data.devices[0].id
        );
      } else {
        setSelectedDeviceId('');
      }
    } catch {
      setScanError('Unable to reach system scanner service.');
    } finally {
      setDiscovering(false);
    }
  }, [authedFetch]);

  useEffect(() => {
    if (open) {
      void refreshDevices();
    } else {
      stopWebcam();
      setWebcamOpen(false);
    }
  }, [open, refreshDevices, stopWebcam]);

  useEffect(() => {
    if (!webcamOpen || !open) {
      stopWebcam();
      return;
    }
    let active = true;
    setWebcamError('');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setWebcamError('System webcam API is not available in this browser.');
      return;
    }
    void navigator.mediaDevices
      .getUserMedia({
        video: { width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false,
      })
      .then(async (stream) => {
        if (!active) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        streamRef.current = stream;
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          await videoRef.current.play();
          setWebcamReady(true);
        }
      })
      .catch(() => {
        if (active) {
          setWebcamError('Could not access system webcam/document camera.');
        }
      });

    return () => {
      active = false;
      stopWebcam();
    };
  }, [webcamOpen, open, stopWebcam]);

  if (!open) return null;

  const handleHardwareScan = async () => {
    if (!selectedDeviceId || scanning) return;
    setScanning(true);
    setScanError('');
    try {
      const doFetch = authedFetch || fetch;
      const resp = await doFetch('/api/system-scanner/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username,
          deviceId: selectedDeviceId,
          dpi,
          colorMode,
        }),
      });
      const { data, rawText, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        document?: {
          id: string;
          name: string;
          type: string;
          size: number;
          dataUrl: string;
        };
        error?: string;
      }>(resp);
      if (!resp.ok || !isJson || !data?.document) {
        setScanError(
          extractSafeApiError(resp, data, rawText, 'Scanner did not return an image.')
        );
        return;
      }

      const doc = data.document;
      setQueue((prev) => [
        ...prev,
        {
          id: doc.id,
          kind: 'image',
          name: doc.name,
          mimeType: doc.type,
          rawDataUrl: doc.dataUrl,
          processedDataUrl: doc.dataUrl,
          rotationDeg: 0,
          filterMode: colorMode,
          size: doc.size,
        },
      ]);
    } catch {
      setScanError('Network error communicating with system printer/scanner.');
    } finally {
      setScanning(false);
    }
  };

  const handleCaptureWebcam = async () => {
    const video = videoRef.current;
    if (!video || video.readyState < 2) return;
    const w = video.videoWidth || 1280;
    const h = video.videoHeight || 720;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.drawImage(video, 0, 0, w, h);
    const rawUrl = canvas.toDataURL('image/jpeg', 0.92);
    const quad = detectDocumentQuad(canvas);
    const enhanced = await warpPerspectiveAndEnhance(rawUrl, quad, 0, colorMode);

    setQueue((prev) => [
      ...prev,
      {
        id: `cam-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: 'image',
        name: `Scanner_Cam_Page_${prev.length + 1}.jpg`,
        mimeType: 'image/jpeg',
        rawDataUrl: rawUrl,
        processedDataUrl: enhanced.dataUrl,
        rotationDeg: 0,
        filterMode: colorMode,
        size: Math.round((enhanced.dataUrl.length * 3) / 4),
      },
    ]);
  };

  const handleImportScannedFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    setScanError('');
    const files = Array.from(fileList);
    const imported: ScannedQueueItem[] = [];

    for (const file of files) {
      const dataUrl = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => resolve('');
        reader.readAsDataURL(file);
      });
      if (!dataUrl) continue;

      const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
      imported.push({
        id: `imp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: isPdf ? 'pdf' : 'image',
        name: file.name,
        mimeType: isPdf ? 'application/pdf' : file.type || 'image/jpeg',
        rawDataUrl: dataUrl,
        processedDataUrl: dataUrl,
        rotationDeg: 0,
        filterMode: 'color',
        size: file.size,
      });
    }

    if (imported.length > 0) {
      setQueue((prev) => [...prev, ...imported]);
    }
  };

  const updateItemTransform = async (
    item: ScannedQueueItem,
    nextRot: number,
    nextFilter: ScanFilterMode
  ) => {
    if (item.kind !== 'image') return;
    setProcessingItemId(item.id);
    try {
      const res = await warpPerspectiveAndEnhance(
        item.rawDataUrl,
        FULL_QUAD,
        nextRot,
        nextFilter
      );
      setQueue((prev) =>
        prev.map((q) =>
          q.id === item.id
            ? {
                ...q,
                rotationDeg: nextRot,
                filterMode: nextFilter,
                processedDataUrl: res.dataUrl,
                mimeType: 'image/jpeg',
                size: Math.round((res.dataUrl.length * 3) / 4),
              }
            : q
        )
      );
    } finally {
      setProcessingItemId(null);
    }
  };

  const handleConfirmAdd = async () => {
    if (queue.length === 0 || submitting) return;
    setSubmitting(true);
    setScanError('');
    try {
      const imageItems = queue.filter((q) => q.kind === 'image');
      const pdfItems = queue.filter((q) => q.kind === 'pdf');
      const outFiles: UploadedBillFile[] = [];

      if (combineIntoPdf && imageItems.length > 1) {
        const mergedPdf = await buildMultiPagePdf(
          imageItems.map((it) => ({ dataUrl: it.processedDataUrl }))
        );
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        outFiles.push({
          name: `Printer_Scanned_Bill_${stamp}.pdf`,
          type: 'application/pdf',
          data: mergedPdf.dataUrl,
          source: 'scanner',
        });
      } else {
        for (const it of imageItems) {
          outFiles.push({
            name: it.name,
            type: it.mimeType || 'image/jpeg',
            data: it.processedDataUrl,
            source: 'scanner',
          });
        }
      }

      for (const p of pdfItems) {
        outFiles.push({
          name: p.name,
          type: 'application/pdf',
          data: p.processedDataUrl,
          source: 'scanner',
        });
      }

      onAddDocuments(outFiles, autoOcr);
      setQueue([]);
      onClose();
    } catch {
      setScanError('Failed to prepare scanned documents for upload.');
    } finally {
      setSubmitting(false);
    }
  };

  const devices = discovery?.devices || [];
  const hasHardwareScanner = devices.length > 0;

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/65 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
      <div className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-2xl w-full overflow-hidden my-auto">
        {/* Header */}
        <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-blue-700 flex items-center justify-center shrink-0">
              <Printer className="w-5 h-5 text-white" />
            </div>
            <div className="min-w-0">
              <h3 className="font-display font-bold text-base truncate">
                System Printer / Scanner Document Capture
              </h3>
              <p className="text-xs text-slate-300 truncate">
                {discovery?.driverName || 'Hardware Scanner'} · User{' '}
                <span className="font-mono text-white">{username}</span>
                {billRef ? ` · Bill ${billRef}` : ''}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close system scanner"
            className="p-1.5 text-slate-300 hover:text-white rounded-lg hover:bg-slate-800 shrink-0"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-5 max-h-[82vh] overflow-y-auto">
          {/* Hidden File Picker for Printer Scan Output / Folder */}
          <input
            ref={filePickerRef}
            type="file"
            accept=".jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf"
            multiple
            className="hidden"
            onChange={(e) => {
              void handleImportScannedFiles(e.target.files);
              e.target.value = '';
            }}
          />

          {/* Hardware Scanner Detection Panel */}
          <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-3.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 text-xs font-bold text-slate-800 uppercase tracking-wide">
                <ScanLine className="w-4 h-4 text-blue-700" />
                <span>Connected Printer / Flatbed Scanner</span>
              </div>
              <button
                type="button"
                onClick={() => void refreshDevices()}
                disabled={discovering}
                className="px-2.5 py-1.5 bg-white hover:bg-slate-100 border border-slate-300 rounded-lg text-xs font-medium text-slate-700 flex items-center gap-1.5"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${discovering ? 'animate-spin' : ''}`} />
                <span>{discovering ? 'Checking...' : 'Refresh Scanners'}</span>
              </button>
            </div>

            {discovery?.hint && (
              <div
                className={`p-3 rounded-lg border text-xs flex items-start gap-2 leading-relaxed ${
                  hasHardwareScanner
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                    : 'bg-amber-50 border-amber-200 text-amber-900'
                }`}
              >
                {hasHardwareScanner ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                ) : (
                  <AlertCircle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                )}
                <span>{discovery.hint}</span>
              </div>
            )}

            <div className="grid sm:grid-cols-3 gap-3">
              <div className="sm:col-span-3">
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                  Scanner / Multifunction Printer Device
                </label>
                <select
                  value={selectedDeviceId}
                  onChange={(e) => setSelectedDeviceId(e.target.value)}
                  disabled={!hasHardwareScanner || scanning}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-500"
                >
                  {hasHardwareScanner ? (
                    devices.map((dev) => (
                      <option key={dev.id} value={dev.id}>
                        {dev.name}
                        {dev.manufacturer ? ` (${dev.manufacturer})` : ''}
                      </option>
                    ))
                  ) : (
                    <option value="">No local WIA / SANE scanner detected</option>
                  )}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                  Scan Resolution
                </label>
                <select
                  value={dpi}
                  onChange={(e) => setDpi(Number(e.target.value) as 150 | 200 | 300)}
                  disabled={scanning}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                >
                  <option value={150}>150 DPI (Fast)</option>
                  <option value={200}>200 DPI (Standard OCR)</option>
                  <option value={300}>300 DPI (High Clarity)</option>
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                  Color Mode
                </label>
                <select
                  value={colorMode}
                  onChange={(e) => setColorMode(e.target.value as ScanFilterMode)}
                  disabled={scanning}
                  className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg bg-white"
                >
                  <option value="color">Color</option>
                  <option value="grayscale">Grayscale</option>
                  <option value="bw">Black &amp; White (Text)</option>
                </select>
              </div>

              <div className="flex items-end">
                <button
                  type="button"
                  onClick={() => void handleHardwareScan()}
                  disabled={!hasHardwareScanner || scanning}
                  className="w-full py-2 px-3 bg-blue-700 hover:bg-blue-800 disabled:opacity-50 text-white rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5"
                >
                  {scanning ? (
                    <>
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      <span>Scanning...</span>
                    </>
                  ) : (
                    <>
                      <ScanLine className="w-3.5 h-3.5" />
                      <span>Scan Page</span>
                    </>
                  )}
                </button>
              </div>
            </div>

            {/* Direct PC Scan Import + USB Document Camera */}
            <div className="pt-2 border-t border-slate-200 flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => filePickerRef.current?.click()}
                className="px-3 py-2 bg-white hover:bg-slate-100 border border-slate-300 text-slate-800 rounded-lg text-xs font-semibold flex items-center gap-1.5"
              >
                <FolderOpen className="w-3.5 h-3.5 text-blue-700" />
                <span>Import from Printer Scan Folder (JPG / PNG / PDF)</span>
              </button>
              <button
                type="button"
                onClick={() => setWebcamOpen((v) => !v)}
                className={`px-3 py-2 border rounded-lg text-xs font-semibold flex items-center gap-1.5 ${
                  webcamOpen
                    ? 'bg-slate-900 border-slate-900 text-white'
                    : 'bg-white hover:bg-slate-100 border-slate-300 text-slate-800'
                }`}
              >
                <Camera className="w-3.5 h-3.5" />
                <span>{webcamOpen ? 'Hide USB Camera' : 'Use USB Document Camera'}</span>
              </button>
            </div>
          </div>

          {/* Optional USB Camera Capture Box */}
          {webcamOpen && (
            <div className="bg-slate-950 rounded-xl p-3 space-y-2.5 text-white">
              {webcamError ? (
                <div className="p-3 bg-red-950 border border-red-800 rounded-lg text-xs text-red-200">
                  {webcamError}
                </div>
              ) : (
                <>
                  <div className="relative rounded-lg overflow-hidden bg-black max-h-56 flex items-center justify-center">
                    <video
                      ref={videoRef}
                      playsInline
                      muted
                      className="w-full max-h-56 object-contain"
                    />
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={!webcamReady}
                      onClick={() => void handleCaptureWebcam()}
                      className="px-3.5 py-2 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5"
                    >
                      <Camera className="w-3.5 h-3.5" />
                      <span>Capture Bill Page</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          )}

          {scanError && (
            <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800">
              {scanError}
            </div>
          )}

          {/* Scanned Pages Queue */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <h4 className="text-xs font-bold text-slate-800 uppercase tracking-wide">
                Scanned Pages Ready for Bill Input ({queue.length})
              </h4>
              {queue.filter((q) => q.kind === 'image').length > 1 && (
                <label className="flex items-center gap-1.5 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={combineIntoPdf}
                    onChange={(e) => setCombineIntoPdf(e.target.checked)}
                    className="rounded border-slate-300 text-blue-700"
                  />
                  <span>Combine images into 1 PDF</span>
                </label>
              )}
            </div>

            {queue.length === 0 ? (
              <div className="text-xs text-slate-400 bg-slate-50 border border-dashed border-slate-200 rounded-lg p-5 text-center">
                No pages scanned yet. Scan from a connected printer, capture via USB camera, or import files from your printer scan folder.
              </div>
            ) : (
              <div className="space-y-2">
                {queue.map((item, idx) => (
                  <div
                    key={item.id}
                    className="flex items-center gap-3 p-2.5 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    <span className="font-mono text-[11px] font-bold text-slate-500 shrink-0">
                      P{idx + 1}
                    </span>
                    {item.kind === 'image' ? (
                      <img
                        src={item.processedDataUrl}
                        alt={item.name}
                        className="w-12 h-14 object-cover rounded border border-slate-300 bg-white shrink-0"
                      />
                    ) : (
                      <div className="w-12 h-14 rounded border border-red-200 bg-red-50 flex items-center justify-center shrink-0">
                        <FileText className="w-5 h-5 text-red-600" />
                      </div>
                    )}
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="text-xs font-semibold text-slate-800 truncate">
                        {item.name}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        {formatBytes(item.size)}
                        {item.kind === 'image' && ` · ${item.filterMode.toUpperCase()} · ${item.rotationDeg}°`}
                      </div>
                      {item.kind === 'image' && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                          <button
                            type="button"
                            disabled={processingItemId === item.id}
                            onClick={() =>
                              void updateItemTransform(
                                item,
                                (item.rotationDeg + 90) % 360,
                                item.filterMode
                              )
                            }
                            className="px-2 py-0.5 bg-white hover:bg-slate-100 border border-slate-300 rounded text-[11px] text-slate-700 flex items-center gap-1"
                          >
                            <RotateCw className="w-3 h-3" />
                            <span>Rotate</span>
                          </button>
                          {(['color', 'grayscale', 'bw'] as ScanFilterMode[]).map((mode) => (
                            <button
                              key={mode}
                              type="button"
                              disabled={processingItemId === item.id}
                              onClick={() =>
                                void updateItemTransform(item, item.rotationDeg, mode)
                              }
                              className={`px-2 py-0.5 border rounded text-[11px] font-medium ${
                                item.filterMode === mode
                                  ? 'bg-blue-700 border-blue-700 text-white'
                                  : 'bg-white hover:bg-slate-100 border-slate-300 text-slate-700'
                              }`}
                            >
                              {mode === 'bw'
                                ? 'B&W'
                                : mode === 'grayscale'
                                  ? 'Gray'
                                  : 'Color'}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setQueue((prev) => prev.filter((q) => q.id !== item.id))
                      }
                      title="Remove scanned page"
                      className="p-1.5 text-red-600 hover:bg-red-50 rounded shrink-0"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <label className="flex items-center gap-2 text-xs text-slate-700 pt-1 cursor-pointer">
              <input
                type="checkbox"
                checked={autoOcr}
                onChange={(e) => setAutoOcr(e.target.checked)}
                className="rounded border-slate-300 text-blue-700"
              />
              <span>Automatically start Medical Bill OCR extraction after adding</span>
            </label>
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-3 flex-wrap">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 rounded-lg text-xs font-semibold"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={queue.length === 0 || submitting}
            onClick={() => void handleConfirmAdd()}
            className="px-4 py-2 bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5"
          >
            {submitting ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Adding...</span>
              </>
            ) : (
              <>
                <CheckCircle2 className="w-3.5 h-3.5" />
                <span>
                  Add {queue.length > 0 ? `${queue.length} ` : ''}Page
                  {queue.length === 1 ? '' : 's'} to Medical Bill Input
                </span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
