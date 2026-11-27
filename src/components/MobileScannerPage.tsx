import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  Crop,
  FilePlus2,
  FileText,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  Maximize,
  Plus,
  Power,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Sliders,
  Sparkles,
  Trash2,
  UploadCloud,
  Wifi,
  WifiOff,
  XCircle,
} from 'lucide-react';
import {
  DEFAULT_QUAD,
  FULL_QUAD,
  QuadCorners,
  ScanFilterMode,
  buildMultiPagePdf,
  detectDocumentQuad,
  warpPerspectiveAndEnhance,
} from '../utils/documentScanner';

interface MobileScannerPageProps {
  sessionId?: string;
  token?: string;
}

interface PairedSessionInfo {
  sessionId: string;
  ownerUsername: string;
  ownerFullName: string;
  draftSessionId: number;
  billRef: string;
  expiresAt: number;
}

interface PendingScannedItem {
  id: string;
  kind: 'image' | 'pdf';
  name: string;
  rawDataUrl: string;
  processedDataUrl: string;
  corners: QuadCorners;
  rotationDeg: number;
  filterMode: ScanFilterMode;
  width?: number;
  height?: number;
}

interface SyncedRemoteDoc {
  id: string;
  name: string;
  type: string;
  size: number;
  pageCount: number;
  uploadedAt: string;
}

type MobileStage =
  | 'code-entry'
  | 'pairing'
  | 'hub'
  | 'camera'
  | 'edit'
  | 'tray'
  | 'success'
  | 'error'
  | 'disconnected';

export function MobileScannerPage({ sessionId = '', token = '' }: MobileScannerPageProps) {
  const [stage, setStage] = useState<MobileStage>(
    sessionId && token ? 'pairing' : 'code-entry'
  );
  const [pairCodeInput, setPairCodeInput] = useState('');
  const [codeSubmitting, setCodeSubmitting] = useState(false);
  const [codeError, setCodeError] = useState('');
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [sessionInfo, setSessionInfo] = useState<PairedSessionInfo | null>(null);
  const activeSessionId = sessionInfo?.sessionId || sessionId || '';
  const mobileTokenRef = useRef<string>('');
  const wsRef = useRef<WebSocket | null>(null);
  const [wsConnected, setWsConnected] = useState(false);

  // Camera state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [cameraReady, setCameraReady] = useState(false);
  const [liveQuad, setLiveQuad] = useState<QuadCorners>(DEFAULT_QUAD);

  // Editor state (for current captured/selected image)
  const [editingItemId, setEditingItemId] = useState<string | null>(null);
  const [rawCaptureUrl, setRawCaptureUrl] = useState<string>('');
  const [cropCorners, setCropCorners] = useState<QuadCorners>(DEFAULT_QUAD);
  const [rotationDeg, setRotationDeg] = useState<number>(0);
  const [filterMode, setFilterMode] = useState<ScanFilterMode>('color');
  const [processedPreviewUrl, setProcessedPreviewUrl] = useState<string>('');
  const [processingPreview, setProcessingPreview] = useState(false);
  const [showEnhancedPreview, setShowEnhancedPreview] = useState(false);
  const cropBoxRef = useRef<HTMLDivElement | null>(null);
  const draggingCornerRef = useRef<number | null>(null);

  // Pending scanned tray + upload state
  const [tray, setTray] = useState<PendingScannedItem[]>([]);
  const [combineIntoPdf, setCombineIntoPdf] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [uploadPercent, setUploadPercent] = useState(0);
  const [syncedDocs, setSyncedDocs] = useState<SyncedRemoteDoc[]>([]);
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const nativeCameraInputRef = useRef<HTMLInputElement | null>(null);

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    setCameraReady(false);
  }, []);

  const notifyServerStatus = useCallback(
    async (
      status: 'connected' | 'scanning' | 'uploading' | 'uploaded',
      uploadProgress?: { current: number; total: number; percent: number } | null
    ) => {
      if (!mobileTokenRef.current || !activeSessionId) return;
      try {
        await fetch(
          `/api/mobile-scan/sessions/${encodeURIComponent(activeSessionId)}/mobile-status`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${mobileTokenRef.current}`,
            },
            body: JSON.stringify({ status, uploadProgress }),
          }
        );
      } catch {
        // non-fatal status ping failure
      }
    },
    [activeSessionId]
  );

  const getDeviceLabel = () => {
    const ua = navigator.userAgent || '';
    return /iPhone|iPad/i.test(ua)
      ? 'iPhone / iPad Browser'
      : /Android/i.test(ua)
        ? 'Android Mobile Browser'
        : 'Mobile Browser';
  };

  // Pair once on mount if QR params (sessionId + token) are provided
  useEffect(() => {
    if (!sessionId || !token) return;
    let cancelled = false;
    const pair = async () => {
      try {
        const resp = await fetch('/api/mobile-scan/pair', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ sessionId, token, deviceLabel: getDeviceLabel() }),
        });
        const data = (await resp.json()) as {
          mobileToken?: string;
          sessionInfo?: PairedSessionInfo;
          error?: string;
        };
        if (cancelled) return;
        if (!resp.ok || !data.mobileToken || !data.sessionInfo) {
          setErrorMsg(data.error || 'Unable to connect to scanning session.');
          setStage('error');
          return;
        }
        mobileTokenRef.current = data.mobileToken;
        setSessionInfo(data.sessionInfo);
        setStage('hub');
      } catch {
        if (!cancelled) {
          setErrorMsg('Network error while connecting to computer session.');
          setStage('error');
        }
      }
    };

    void pair();
    return () => {
      cancelled = true;
    };
  }, [sessionId, token]);

  const handlePairWithCode = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = pairCodeInput.replace(/\D/g, '');
    if (clean.length !== 6) {
      setCodeError('Enter the 6-digit connection code shown on your computer.');
      return;
    }
    setCodeError('');
    setCodeSubmitting(true);
    try {
      const resp = await fetch('/api/mobile-scan/pair', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairCode: clean, deviceLabel: getDeviceLabel() }),
      });
      const data = (await resp.json()) as {
        mobileToken?: string;
        sessionInfo?: PairedSessionInfo;
        error?: string;
      };
      if (!resp.ok || !data.mobileToken || !data.sessionInfo) {
        setCodeError(data.error || 'Invalid or expired 6-digit code.');
        return;
      }
      mobileTokenRef.current = data.mobileToken;
      setSessionInfo(data.sessionInfo);
      setStage('hub');
    } catch {
      setCodeError('Network error while connecting to computer.');
    } finally {
      setCodeSubmitting(false);
    }
  };

  // Connect WebSocket + polling fallback once paired
  useEffect(() => {
    if (!sessionInfo || !activeSessionId || !mobileTokenRef.current) return;
    if (stage === 'error' || stage === 'disconnected' || stage === 'code-entry') return;

    let active = true;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws/mobile-scanner`;

    const connectWs = () => {
      if (!active) return;
      try {
        const ws = new WebSocket(wsUrl);
        wsRef.current = ws;

        ws.onopen = () => {
          if (!active) {
            ws.close();
            return;
          }
          ws.send(
            JSON.stringify({
              type: 'auth',
              sessionId: activeSessionId,
              role: 'mobile',
              token: mobileTokenRef.current,
            })
          );
        };

        ws.onmessage = (evt) => {
          try {
            const msg = JSON.parse(String(evt.data || '{}')) as {
              type?: string;
              documents?: SyncedRemoteDoc[];
              docId?: string;
              status?: string;
            };
            if (msg.type === 'session:state') {
              setWsConnected(true);
              if (Array.isArray(msg.documents)) {
                setSyncedDocs(msg.documents);
              }
            } else if (msg.type === 'document:deleted' && msg.docId) {
              setSyncedDocs((prev) => prev.filter((d) => d.id !== msg.docId));
            } else if (msg.type === 'session:terminated') {
              stopCamera();
              setTray([]);
              mobileTokenRef.current = '';
              setWsConnected(false);
              setStage('disconnected');
            }
          } catch {
            // ignore malformed frame
          }
        };

        ws.onclose = () => {
          setWsConnected(false);
        };
      } catch {
        setWsConnected(false);
      }
    };

    connectWs();

    // Reliable polling fallback when WebSocket is disconnected
    const pollTimer = setInterval(async () => {
      if (!active || !mobileTokenRef.current) return;
      if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) return;
      try {
        const resp = await fetch(
          `/api/mobile-scan/sessions/${encodeURIComponent(activeSessionId)}/status`,
          {
            headers: { Authorization: `Bearer ${mobileTokenRef.current}` },
          }
        );
        if (resp.status === 401 || resp.status === 404 || resp.status === 410) {
          stopCamera();
          setTray([]);
          mobileTokenRef.current = '';
          setStage('disconnected');
          return;
        }
        if (resp.ok) {
          const data = (await resp.json()) as { documents?: SyncedRemoteDoc[] };
          if (Array.isArray(data.documents)) {
            setSyncedDocs(data.documents);
          }
        }
      } catch {
        // ignore transient poll hiccup
      }
    }, 3000);

    return () => {
      active = false;
      clearInterval(pollTimer);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [sessionInfo, activeSessionId, stage, stopCamera]);

  // Start rear camera when in camera stage
  const startCamera = useCallback(async () => {
    setCameraError(null);
    setCameraReady(false);
    stopCamera();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setCameraError(
        'Camera API requires HTTPS or is unsupported in this browser. You can upload directly from Gallery or Files.'
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
        setCameraReady(true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.toLowerCase().includes('permission') || msg.toLowerCase().includes('denied') || msg.toLowerCase().includes('notallowed')) {
        setCameraError(
          'Camera permission was denied. Allow camera access in browser settings or upload from your phone Gallery / File Manager below.'
        );
      } else {
        setCameraError(
          'Unable to access mobile camera on this device. Please use the Gallery / File Manager upload option below.'
        );
      }
    }
  }, [stopCamera]);

  useEffect(() => {
    if (stage === 'camera') {
      void startCamera();
    } else {
      stopCamera();
    }
    return () => {
      stopCamera();
    };
  }, [stage, startCamera, stopCamera]);

  // Real-time lightweight document boundary detection overlay on camera viewfinder
  useEffect(() => {
    if (stage !== 'camera' || !cameraReady) return;
    const timer = setInterval(() => {
      const video = videoRef.current;
      if (!video || video.readyState < 2) return;
      try {
        const quad = detectDocumentQuad(video);
        setLiveQuad(quad);
      } catch {
        // ignore transient detection error
      }
    }, 550);
    return () => clearInterval(timer);
  }, [stage, cameraReady]);

  // Update enhanced preview automatically when preview mode or filter/rotation changes
  const regeneratePreview = useCallback(
    async (
      rawUrl: string,
      corners: QuadCorners,
      rot: number,
      mode: ScanFilterMode
    ) => {
      setProcessingPreview(true);
      try {
        const res = await warpPerspectiveAndEnhance(rawUrl, corners, rot, mode);
        setProcessedPreviewUrl(res.dataUrl);
        return res;
      } finally {
        setProcessingPreview(false);
      }
    },
    []
  );

  const handleCapturePhoto = () => {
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
    const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
    const detected = detectDocumentQuad(canvas);

    setEditingItemId(null);
    setRawCaptureUrl(dataUrl);
    setCropCorners(detected);
    setRotationDeg(0);
    setFilterMode('color');
    setProcessedPreviewUrl('');
    setShowEnhancedPreview(false);
    setStage('edit');
    void notifyServerStatus('scanning');
  };

  // Drag crop corners smoothly on touch or mouse
  const updateCornerFromPointer = (clientX: number, clientY: number) => {
    const idx = draggingCornerRef.current;
    const box = cropBoxRef.current;
    if (idx === null || !box) return;
    const rect = box.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const nx = Math.max(0.01, Math.min(0.99, (clientX - rect.left) / rect.width));
    const ny = Math.max(0.01, Math.min(0.99, (clientY - rect.top) / rect.height));
    setCropCorners((prev) => {
      const next = [...prev] as QuadCorners;
      next[idx] = { x: nx, y: ny };
      return next;
    });
  };

  const handleTogglePreviewInEditor = async () => {
    if (showEnhancedPreview) {
      setShowEnhancedPreview(false);
      return;
    }
    await regeneratePreview(rawCaptureUrl, cropCorners, rotationDeg, filterMode);
    setShowEnhancedPreview(true);
  };

  const handleConfirmEditedPage = async () => {
    setProcessingPreview(true);
    try {
      const res = await warpPerspectiveAndEnhance(
        rawCaptureUrl,
        cropCorners,
        rotationDeg,
        filterMode
      );

      setTray((prev) => {
        if (editingItemId) {
          return prev.map((it) =>
            it.id === editingItemId
              ? {
                  ...it,
                  processedDataUrl: res.dataUrl,
                  corners: cropCorners,
                  rotationDeg,
                  filterMode,
                  width: res.width,
                  height: res.height,
                }
              : it
          );
        }
        const pageNum = prev.length + 1;
        return [
          ...prev,
          {
            id: `page-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            kind: 'image',
            name: `Bill_Scan_Page_${pageNum}.jpg`,
            rawDataUrl: rawCaptureUrl,
            processedDataUrl: res.dataUrl,
            corners: cropCorners,
            rotationDeg,
            filterMode,
            width: res.width,
            height: res.height,
          },
        ];
      });
      setStage('tray');
    } finally {
      setProcessingPreview(false);
    }
  };

  const handleGalleryFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    void notifyServerStatus('scanning');

    const newItems: PendingScannedItem[] = [];
    for (const file of files) {
      const dataUrl = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => resolve('');
        reader.readAsDataURL(file);
      });
      if (!dataUrl) continue;

      if (file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf')) {
        newItems.push({
          id: `pdf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          kind: 'pdf',
          name: file.name,
          rawDataUrl: dataUrl,
          processedDataUrl: dataUrl,
          corners: FULL_QUAD,
          rotationDeg: 0,
          filterMode: 'color',
        });
      } else if (file.type.startsWith('image/')) {
        // If single image selected, open directly in Crop/Enhance editor; if batch, auto-detect & enhance!
        if (files.length === 1) {
          const img = new Image();
          await new Promise<void>((resolve) => {
            img.onload = () => resolve();
            img.onerror = () => resolve();
            img.src = dataUrl;
          });
          const detected = detectDocumentQuad(img);
          setEditingItemId(null);
          setRawCaptureUrl(dataUrl);
          setCropCorners(detected);
          setRotationDeg(0);
          setFilterMode('color');
          setProcessedPreviewUrl('');
          setShowEnhancedPreview(false);
          setStage('edit');
          return;
        }
        newItems.push({
          id: `img-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          kind: 'image',
          name: file.name.replace(/\.[^.]+$/, '') + '.jpg',
          rawDataUrl: dataUrl,
          processedDataUrl: dataUrl,
          corners: FULL_QUAD,
          rotationDeg: 0,
          filterMode: 'color',
        });
      }
    }

    if (newItems.length > 0) {
      setTray((prev) => [...prev, ...newItems]);
      setStage('tray');
    }
  };

  const handleUploadDocuments = async () => {
    if (tray.length === 0 || !mobileTokenRef.current) return;
    setUploading(true);
    setUploadPercent(5);

    try {
      const imageItems = tray.filter((it) => it.kind === 'image');
      const pdfItems = tray.filter((it) => it.kind === 'pdf');

      const uploadFiles: Array<{
        name: string;
        type: string;
        dataUrl: string;
        pageCount: number;
      }> = [];

      if (imageItems.length > 0 && combineIntoPdf && imageItems.length > 1) {
        setUploadPercent(18);
        await notifyServerStatus('uploading', {
          current: 0,
          total: 1 + pdfItems.length,
          percent: 18,
        });
        const builtPdf = await buildMultiPagePdf(
          imageItems.map((p) => ({
            dataUrl: p.processedDataUrl,
            width: p.width,
            height: p.height,
          }))
        );
        const refTag = sessionInfo?.billRef
          ? sessionInfo.billRef.replace(/[^a-zA-Z0-9_-]/g, '_')
          : 'Medical_Bill';
        uploadFiles.push({
          name: `${refTag}_Scanned_${imageItems.length}pages.pdf`,
          type: 'application/pdf',
          dataUrl: builtPdf.dataUrl,
          pageCount: imageItems.length,
        });
      } else {
        for (let i = 0; i < imageItems.length; i++) {
          const item = imageItems[i];
          uploadFiles.push({
            name: item.name,
            type: 'image/jpeg',
            dataUrl: item.processedDataUrl,
            pageCount: 1,
          });
        }
      }

      for (const pdf of pdfItems) {
        uploadFiles.push({
          name: pdf.name,
          type: 'application/pdf',
          dataUrl: pdf.processedDataUrl,
          pageCount: 1,
        });
      }

      await notifyServerStatus('uploading', {
        current: 1,
        total: uploadFiles.length,
        percent: 25,
      });

      const responseData = await new Promise<{
        ok?: boolean;
        documents?: SyncedRemoteDoc[];
        error?: string;
      }>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(
          'POST',
          `/api/mobile-scan/sessions/${encodeURIComponent(activeSessionId)}/upload`
        );
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.setRequestHeader('Authorization', `Bearer ${mobileTokenRef.current}`);

        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable) {
            const pct = Math.min(96, Math.max(25, Math.round((ev.loaded / ev.total) * 95)));
            setUploadPercent(pct);
            void notifyServerStatus('uploading', {
              current: uploadFiles.length,
              total: uploadFiles.length,
              percent: pct,
            });
          }
        };

        xhr.onload = () => {
          try {
            const parsed = JSON.parse(xhr.responseText || '{}') as {
              ok?: boolean;
              documents?: SyncedRemoteDoc[];
              error?: string;
            };
            if (xhr.status >= 200 && xhr.status < 300) {
              resolve(parsed);
            } else {
              reject(new Error(parsed.error || `Upload failed (${xhr.status})`));
            }
          } catch {
            reject(new Error(`Upload failed (${xhr.status})`));
          }
        };

        xhr.onerror = () => reject(new Error('Network error during document upload.'));
        xhr.send(JSON.stringify({ files: uploadFiles }));
      });

      setUploadPercent(100);
      if (Array.isArray(responseData.documents)) {
        setSyncedDocs((prev) => [...prev, ...responseData.documents!]);
      }
      // Clear local captured image buffers from mobile memory after upload
      setTray([]);
      setRawCaptureUrl('');
      setProcessedPreviewUrl('');
      setStage('success');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to upload documents.');
    } finally {
      setUploading(false);
    }
  };

  const handleDeleteSyncedDoc = async (docId: string) => {
    if (!mobileTokenRef.current || !activeSessionId) return;
    try {
      const resp = await fetch(
        `/api/mobile-scan/sessions/${encodeURIComponent(activeSessionId)}/documents/${encodeURIComponent(docId)}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${mobileTokenRef.current}` },
        }
      );
      if (resp.ok) {
        setSyncedDocs((prev) => prev.filter((d) => d.id !== docId));
      }
    } catch {
      // ignore transient error
    }
  };

  const handleDisconnect = async () => {
    stopCamera();
    if (mobileTokenRef.current && activeSessionId) {
      try {
        await fetch(
          `/api/mobile-scan/sessions/${encodeURIComponent(activeSessionId)}/disconnect`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${mobileTokenRef.current}` },
          }
        );
      } catch {
        // ignore network error on disconnect
      }
    }
    mobileTokenRef.current = '';
    setTray([]);
    setRawCaptureUrl('');
    setProcessedPreviewUrl('');
    setStage('disconnected');
  };

  return (
    <div className="min-h-screen bg-slate-950 text-white flex flex-col">
      {/* Top Compact Mobile Header */}
      <header className="px-4 py-3 bg-slate-900 border-b border-slate-800 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-blue-700 flex items-center justify-center shrink-0">
            <Camera className="w-4 h-4 text-white" />
          </div>
          <div className="min-w-0">
            <div className="font-display font-bold text-sm truncate">
              CGHS Mobile Scanner
            </div>
            <div className="text-[11px] text-slate-400 truncate">
              {sessionInfo
                ? `${sessionInfo.ownerFullName}${sessionInfo.billRef ? ` · ${sessionInfo.billRef}` : ''}`
                : 'Connecting to computer...'}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {stage !== 'pairing' && stage !== 'error' && stage !== 'disconnected' && (
            <>
              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium ${
                  wsConnected
                    ? 'bg-emerald-900/70 text-emerald-300 border border-emerald-700/60'
                    : 'bg-slate-800 text-slate-300 border border-slate-700'
                }`}
              >
                {wsConnected ? <Wifi className="w-3 h-3" /> : <WifiOff className="w-3 h-3" />}
                <span>{wsConnected ? 'Live' : 'Sync'}</span>
              </span>
              <button
                type="button"
                onClick={handleDisconnect}
                title="Disconnect session"
                className="p-1.5 bg-slate-800 hover:bg-red-700 text-slate-200 rounded-lg"
              >
                <Power className="w-4 h-4" />
              </button>
            </>
          )}
        </div>
      </header>

      {/* Hidden Gallery / File Manager Picker + Native Mobile Camera Input */}
      <input
        ref={galleryInputRef}
        type="file"
        accept=".jpg,.jpeg,.png,.pdf,image/jpeg,image/png,application/pdf"
        multiple
        className="hidden"
        onChange={(e) => {
          void handleGalleryFiles(e.target.files);
          e.target.value = '';
        }}
      />
      <input
        ref={nativeCameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="hidden"
        onChange={(e) => {
          void handleGalleryFiles(e.target.files);
          e.target.value = '';
        }}
      />

      {/* Main Stage Body */}
      <main className="flex-1 flex flex-col">
        {stage === 'code-entry' && (
          <div className="flex-1 flex flex-col items-center justify-center p-6">
            <form
              onSubmit={handlePairWithCode}
              className="w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4 shadow-xl"
            >
              <div className="text-center space-y-1.5">
                <div className="w-12 h-12 rounded-xl bg-blue-700/30 border border-blue-600/50 flex items-center justify-center mx-auto">
                  <ShieldCheck className="w-6 h-6 text-blue-400" />
                </div>
                <h2 className="font-display font-bold text-lg text-white">
                  Connect to Computer
                </h2>
                <p className="text-xs text-slate-400">
                  Enter the 6-digit connection code shown in the Medical Bill Input QR popup on your computer.
                </p>
              </div>
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                value={pairCodeInput}
                onChange={(e) => setPairCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="6-Digit Code (e.g. 482915)"
                className="w-full px-4 py-3 text-center text-xl font-mono font-bold tracking-[0.3em] bg-slate-950 border border-slate-700 rounded-xl text-white focus:ring-2 focus:ring-blue-500 outline-none"
              />
              {codeError && (
                <div className="p-2.5 bg-red-950 border border-red-800 rounded-lg text-xs text-red-200 text-center">
                  {codeError}
                </div>
              )}
              <button
                type="submit"
                disabled={codeSubmitting || pairCodeInput.length !== 6}
                className="w-full py-3 px-4 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-xl text-sm font-semibold flex items-center justify-center gap-2"
              >
                {codeSubmitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Connecting...</span>
                  </>
                ) : (
                  <span>Connect Mobile Uploader</span>
                )}
              </button>
            </form>
          </div>
        )}

        {stage === 'pairing' && (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-3">
            <Loader2 className="w-10 h-10 text-blue-500 animate-spin" />
            <div className="font-semibold text-base">Establishing Secure Connection...</div>
            <p className="text-xs text-slate-400 max-w-xs">
              Verifying single-use QR session token with your computer browser.
            </p>
          </div>
        )}

        {stage === 'hub' && (
          <div className="flex-1 flex flex-col justify-between p-5 max-w-md w-full mx-auto gap-5">
            <div className="space-y-4 pt-2">
              <div className="p-3.5 rounded-xl bg-emerald-950/60 border border-emerald-800/70 flex items-center gap-2.5 text-xs text-emerald-200">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>
                  Connected to <strong>{sessionInfo?.ownerFullName}</strong>
                  {sessionInfo?.billRef ? ` · Bill ${sessionInfo.billRef}` : ''}. Files upload straight to Medical Bill Input.
                </span>
              </div>

              <div className="space-y-3">
                <button
                  type="button"
                  onClick={() => nativeCameraInputRef.current?.click()}
                  className="w-full p-4 rounded-2xl bg-blue-600 hover:bg-blue-500 text-white flex items-center gap-3.5 shadow-lg text-left"
                >
                  <div className="w-11 h-11 rounded-xl bg-white/15 flex items-center justify-center shrink-0">
                    <Camera className="w-6 h-6" />
                  </div>
                  <div className="flex-1">
                    <div className="font-display font-bold text-sm">
                      Take Photo with Phone Camera
                    </div>
                    <div className="text-xs text-blue-100 mt-0.5">
                      Opens your phone camera directly — works on all Android &amp; iPhone browsers
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => galleryInputRef.current?.click()}
                  className="w-full p-4 rounded-2xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-white flex items-center gap-3.5 text-left"
                >
                  <div className="w-11 h-11 rounded-xl bg-emerald-900/60 border border-emerald-700/60 flex items-center justify-center shrink-0">
                    <FolderOpen className="w-6 h-6 text-emerald-400" />
                  </div>
                  <div className="flex-1">
                    <div className="font-display font-bold text-sm">
                      Upload Image or PDF from Phone
                    </div>
                    <div className="text-xs text-slate-400 mt-0.5">
                      Pick multiple JPG, PNG, or PDF medical bills from Gallery or Files
                    </div>
                  </div>
                </button>

                <button
                  type="button"
                  onClick={() => setStage('camera')}
                  className="w-full p-3.5 rounded-2xl bg-slate-900 hover:bg-slate-800 border border-slate-800 text-slate-200 flex items-center gap-3.5 text-left"
                >
                  <div className="w-10 h-10 rounded-xl bg-slate-800 flex items-center justify-center shrink-0">
                    <Sparkles className="w-5 h-5 text-amber-400" />
                  </div>
                  <div className="flex-1">
                    <div className="font-semibold text-xs">
                      Live Auto-Edge Camera Scanner
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      Real-time browser viewfinder with automatic boundary detection
                    </div>
                  </div>
                </button>
              </div>
            </div>

            {tray.length > 0 && (
              <button
                type="button"
                onClick={() => setStage('tray')}
                className="w-full py-3.5 px-4 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-sm font-bold flex items-center justify-center gap-2"
              >
                <UploadCloud className="w-5 h-5" />
                <span>Review &amp; Upload ({tray.length} Page{tray.length > 1 ? 's' : ''})</span>
              </button>
            )}
          </div>
        )}

        {stage === 'error' && (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-4">
            <div className="w-14 h-14 rounded-full bg-red-950 border border-red-800 flex items-center justify-center">
              <XCircle className="w-8 h-8 text-red-400" />
            </div>
            <div className="font-display font-bold text-lg">Unable to Connect</div>
            <p className="text-sm text-slate-300 max-w-sm">{errorMsg}</p>
            <button
              type="button"
              onClick={() => setStage('code-entry')}
              className="px-4 py-2.5 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-semibold"
            >
              Connect Using 6-Digit Code Instead
            </button>
          </div>
        )}

        {stage === 'disconnected' && (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-4">
            <div className="w-14 h-14 rounded-full bg-slate-800 border border-slate-700 flex items-center justify-center">
              <Power className="w-7 h-7 text-slate-300" />
            </div>
            <div className="font-display font-bold text-lg">Session Disconnected</div>
            <p className="text-sm text-slate-300 max-w-sm">
              Your mobile camera connection has been terminated and temporary scan data cleared from this device.
            </p>
          </div>
        )}

        {/* STAGE: LIVE CAMERA VIEWFINDER */}
        {stage === 'camera' && (
          <div className="flex-1 flex flex-col justify-between bg-black">
            <div className="relative flex-1 flex items-center justify-center overflow-hidden min-h-[340px]">
              {cameraError ? (
                <div className="p-6 max-w-sm text-center space-y-4">
                  <div className="w-14 h-14 rounded-full bg-amber-950 border border-amber-700 flex items-center justify-center mx-auto">
                    <Camera className="w-7 h-7 text-amber-400" />
                  </div>
                  <div className="text-sm font-semibold text-white">Camera Unavailable</div>
                  <p className="text-xs text-slate-300 leading-relaxed">{cameraError}</p>
                  <div className="flex flex-col gap-2.5 pt-2">
                    <button
                      type="button"
                      onClick={() => galleryInputRef.current?.click()}
                      className="w-full py-3 px-4 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-sm font-semibold flex items-center justify-center gap-2"
                    >
                      <FolderOpen className="w-4 h-4" />
                      <span>Upload from Gallery / Files</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void startCamera()}
                      className="w-full py-2.5 px-4 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-medium flex items-center justify-center gap-2"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Retry Camera Permission</span>
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <video
                    ref={videoRef}
                    autoPlay
                    playsInline
                    muted
                    className="w-full h-full max-h-[72vh] object-contain"
                  />
                  {/* Real-time Document Boundary Overlay */}
                  {cameraReady && (
                    <svg
                      viewBox="0 0 100 100"
                      preserveAspectRatio="none"
                      className="absolute inset-0 w-full h-full pointer-events-none"
                    >
                      <polygon
                        points={liveQuad.map((p) => `${p.x * 100},${p.y * 100}`).join(' ')}
                        fill="rgba(16, 185, 129, 0.08)"
                        stroke="#10b981"
                        strokeWidth="0.6"
                      />
                    </svg>
                  )}
                  <div className="absolute top-3 left-3 right-3 flex items-center justify-between pointer-events-none">
                    <span className="px-2.5 py-1 rounded-full bg-slate-900/80 border border-slate-700 text-[11px] font-medium text-emerald-300 flex items-center gap-1.5">
                      <Sparkles className="w-3 h-3" />
                      <span>Auto Edge Detection Ready</span>
                    </span>
                    {tray.length > 0 && (
                      <span className="px-2.5 py-1 rounded-full bg-blue-700 text-white text-[11px] font-semibold">
                        {tray.length} Page{tray.length > 1 ? 's' : ''} Ready
                      </span>
                    )}
                  </div>
                </>
              )}
            </div>

            {/* Bottom Camera Controls */}
            <div className="p-4 bg-slate-900 border-t border-slate-800 flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => galleryInputRef.current?.click()}
                className="flex flex-col items-center justify-center gap-1 px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-medium min-w-[76px]"
              >
                <FolderOpen className="w-4 h-4 text-blue-400" />
                <span>Gallery/PDF</span>
              </button>

              <button
                type="button"
                disabled={!cameraReady}
                onClick={handleCapturePhoto}
                className="flex-1 max-w-[200px] py-3.5 px-4 rounded-2xl bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white font-semibold text-sm flex items-center justify-center gap-2 shadow-lg"
              >
                <Camera className="w-5 h-5" />
                <span>Capture Document</span>
              </button>

              <button
                type="button"
                disabled={tray.length === 0}
                onClick={() => setStage('tray')}
                className="flex flex-col items-center justify-center gap-1 px-3 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-600 disabled:opacity-40 text-white text-[11px] font-semibold min-w-[76px]"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>Review ({tray.length})</span>
              </button>
            </div>
          </div>
        )}

        {/* STAGE: INTERACTIVE CROP, ROTATE & ENHANCE EDITOR */}
        {stage === 'edit' && (
          <div className="flex-1 flex flex-col justify-between bg-slate-950">
            <div className="px-4 py-2.5 bg-slate-900 border-b border-slate-800 flex items-center justify-between gap-2 flex-wrap">
              <span className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
                <Crop className="w-4 h-4 text-emerald-400" />
                <span>
                  {showEnhancedPreview
                    ? 'Enhanced Scan Preview'
                    : 'Drag Corners to Adjust Document Crop'}
                </span>
              </span>
              <div className="flex items-center gap-1.5">
                {!showEnhancedPreview && (
                  <>
                    <button
                      type="button"
                      onClick={() => {
                        const img = new Image();
                        img.onload = () => setCropCorners(detectDocumentQuad(img));
                        img.src = rawCaptureUrl;
                      }}
                      className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 rounded text-[11px] font-medium text-emerald-300"
                    >
                      Auto Crop
                    </button>
                    <button
                      type="button"
                      onClick={() => setCropCorners(FULL_QUAD)}
                      className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 rounded text-[11px] font-medium text-slate-300 flex items-center gap-1"
                    >
                      <Maximize className="w-3 h-3" />
                      <span>Full</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => {
                    const nextRot = (rotationDeg + 90) % 360;
                    setRotationDeg(nextRot);
                    if (showEnhancedPreview) {
                      void regeneratePreview(rawCaptureUrl, cropCorners, nextRot, filterMode);
                    }
                  }}
                  className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 rounded text-[11px] font-medium text-slate-200 flex items-center gap-1"
                >
                  <RotateCw className="w-3 h-3" />
                  <span>Rotate</span>
                </button>
              </div>
            </div>

            {/* Canvas / Image Workspace */}
            <div className="flex-1 flex items-center justify-center p-3 overflow-hidden bg-black">
              {showEnhancedPreview ? (
                processingPreview ? (
                  <div className="flex flex-col items-center gap-2 text-slate-300">
                    <Loader2 className="w-8 h-8 animate-spin text-blue-500" />
                    <span className="text-xs">Correcting perspective &amp; enhancing...</span>
                  </div>
                ) : (
                  <img
                    src={processedPreviewUrl}
                    alt="Enhanced scanned document preview"
                    className="max-h-[60vh] max-w-full rounded border border-slate-700 object-contain bg-white"
                  />
                )
              ) : (
                <div
                  ref={cropBoxRef}
                  onPointerMove={(e) => updateCornerFromPointer(e.clientX, e.clientY)}
                  onPointerUp={() => {
                    draggingCornerRef.current = null;
                  }}
                  onPointerCancel={() => {
                    draggingCornerRef.current = null;
                  }}
                  className="relative inline-block max-w-full max-h-[60vh] touch-none select-none"
                >
                  <img
                    src={rawCaptureUrl}
                    alt="Captured bill for boundary adjustment"
                    draggable={false}
                    className="max-h-[60vh] max-w-full block rounded"
                  />
                  <svg
                    viewBox="0 0 100 100"
                    preserveAspectRatio="none"
                    className="absolute inset-0 w-full h-full pointer-events-none"
                  >
                    <polygon
                      points={cropCorners.map((p) => `${p.x * 100},${p.y * 100}`).join(' ')}
                      fill="rgba(37, 99, 235, 0.16)"
                      stroke="#34d399"
                      strokeWidth="0.7"
                    />
                  </svg>
                  {cropCorners.map((pt, idx) => (
                    <button
                      key={`handle-${idx}`}
                      type="button"
                      aria-label={`Corner handle ${idx + 1}`}
                      onPointerDown={(e) => {
                        e.currentTarget.setPointerCapture(e.pointerId);
                        draggingCornerRef.current = idx;
                      }}
                      onPointerMove={(e) => {
                        if (draggingCornerRef.current === idx) {
                          updateCornerFromPointer(e.clientX, e.clientY);
                        }
                      }}
                      onPointerUp={() => {
                        draggingCornerRef.current = null;
                      }}
                      style={{ left: `${pt.x * 100}%`, top: `${pt.y * 100}%` }}
                      className="absolute -translate-x-1/2 -translate-y-1/2 w-7 h-7 rounded-full bg-emerald-500 border-2 border-white shadow-lg touch-none cursor-grab active:cursor-grabbing"
                    />
                  ))}
                </div>
              )}
            </div>

            {/* Filter Modes & Action Bar */}
            <div className="p-4 bg-slate-900 border-t border-slate-800 space-y-3">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-[11px] font-semibold text-slate-400 flex items-center gap-1">
                  <Sliders className="w-3.5 h-3.5" />
                  <span>Scan Mode:</span>
                </span>
                <div className="flex items-center gap-1.5">
                  {(
                    [
                      { id: 'color', label: 'Color' },
                      { id: 'grayscale', label: 'Grayscale' },
                      { id: 'bw', label: 'Black & White' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => {
                        setFilterMode(m.id);
                        if (showEnhancedPreview) {
                          void regeneratePreview(rawCaptureUrl, cropCorners, rotationDeg, m.id);
                        }
                      }}
                      className={`px-3 py-1.5 rounded-lg text-xs font-medium ${
                        filterMode === m.id
                          ? 'bg-blue-600 text-white'
                          : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  onClick={() => setStage(editingItemId ? 'tray' : 'camera')}
                  className="py-2.5 px-3 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-semibold"
                >
                  Retake
                </button>
                <button
                  type="button"
                  onClick={() => void handleTogglePreviewInEditor()}
                  className="py-2.5 px-3 bg-slate-800 hover:bg-slate-700 text-blue-300 border border-slate-700 rounded-xl text-xs font-semibold"
                >
                  {showEnhancedPreview ? 'Edit Crop' : 'Preview Scan'}
                </button>
                <button
                  type="button"
                  disabled={processingPreview}
                  onClick={() => void handleConfirmEditedPage()}
                  className="py-2.5 px-3 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-xl text-xs font-semibold"
                >
                  {processingPreview ? 'Working...' : 'Keep Page'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* STAGE: PREVIEW TRAY & UPLOAD DOCUMENTS */}
        {stage === 'tray' && (
          <div className="flex-1 flex flex-col justify-between p-4 gap-4 max-w-xl w-full mx-auto">
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="font-display font-bold text-base">
                  Preview Scanned Documents ({tray.length})
                </h2>
                <span className="text-xs text-slate-400">Ready to upload</span>
              </div>

              {tray.length === 0 ? (
                <div className="bg-slate-900 border border-slate-800 rounded-xl p-8 text-center text-sm text-slate-400">
                  No pages scanned yet. Tap &ldquo;Add Another Page&rdquo; below.
                </div>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  {tray.map((item, idx) => (
                    <div
                      key={item.id}
                      className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden flex flex-col"
                    >
                      <div className="aspect-[3/4] bg-slate-950 flex items-center justify-center overflow-hidden relative">
                        {item.kind === 'image' ? (
                          <img
                            src={item.processedDataUrl}
                            alt={item.name}
                            className="w-full h-full object-contain bg-white"
                          />
                        ) : (
                          <div className="flex flex-col items-center gap-2 text-red-400 p-4">
                            <FileText className="w-10 h-10" />
                            <span className="text-xs text-slate-200 text-center break-all">
                              {item.name}
                            </span>
                          </div>
                        )}
                        <span className="absolute top-2 left-2 px-2 py-0.5 rounded bg-slate-900/85 text-[11px] font-mono font-semibold text-white">
                          Page {idx + 1}
                        </span>
                      </div>
                      <div className="p-2 flex items-center justify-between gap-1 border-t border-slate-800">
                        {item.kind === 'image' ? (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingItemId(item.id);
                              setRawCaptureUrl(item.rawDataUrl);
                              setCropCorners(item.corners);
                              setRotationDeg(item.rotationDeg);
                              setFilterMode(item.filterMode);
                              setProcessedPreviewUrl(item.processedDataUrl);
                              setShowEnhancedPreview(false);
                              setStage('edit');
                            }}
                            className="text-[11px] text-blue-400 hover:underline font-medium px-1"
                          >
                            Edit / Retake
                          </button>
                        ) : (
                          <span className="text-[11px] text-slate-400 px-1 truncate">PDF</span>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            setTray((prev) => prev.filter((p) => p.id !== item.id))
                          }
                          aria-label="Delete page"
                          className="p-1 text-red-400 hover:text-red-300"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {tray.filter((it) => it.kind === 'image').length > 1 && (
                <label className="flex items-center gap-2.5 p-3 bg-slate-900 border border-slate-800 rounded-xl text-xs text-slate-200 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={combineIntoPdf}
                    onChange={(e) => setCombineIntoPdf(e.target.checked)}
                    className="rounded border-slate-600 text-blue-600"
                  />
                  <FilePlus2 className="w-4 h-4 text-blue-400 shrink-0" />
                  <span>Combine multi-page scans into a single PDF document</span>
                </label>
              )}

              {errorMsg && (
                <div className="p-3 bg-red-950 border border-red-800 rounded-xl text-xs text-red-200">
                  {errorMsg}
                </div>
              )}

              {uploading && (
                <div className="p-3 bg-slate-900 border border-slate-800 rounded-xl space-y-2">
                  <div className="flex items-center justify-between text-xs font-semibold">
                    <span className="text-blue-300">Uploading to Computer...</span>
                    <span className="font-mono tabular-nums">{uploadPercent}%</span>
                  </div>
                  <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-blue-500 transition-all duration-200"
                      style={{ width: `${uploadPercent}%` }}
                    />
                  </div>
                </div>
              )}
            </div>

            <div className="space-y-2.5 pt-2">
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => setStage('camera')}
                  className="py-3 px-3 bg-slate-800 hover:bg-slate-700 text-white rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5"
                >
                  <Plus className="w-4 h-4" />
                  <span>Add Another Page</span>
                </button>
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => galleryInputRef.current?.click()}
                  className="py-3 px-3 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5"
                >
                  <ImageIcon className="w-4 h-4 text-blue-400" />
                  <span>Add from Gallery</span>
                </button>
              </div>
              <button
                type="button"
                disabled={tray.length === 0 || uploading}
                onClick={() => void handleUploadDocuments()}
                className="w-full py-3.5 px-4 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white rounded-xl text-sm font-bold flex items-center justify-center gap-2 shadow-lg"
              >
                {uploading ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Uploading Documents ({uploadPercent}%)...</span>
                  </>
                ) : (
                  <>
                    <UploadCloud className="w-5 h-5" />
                    <span>Upload Documents</span>
                  </>
                )}
              </button>
            </div>
          </div>
        )}

        {/* STAGE: UPLOAD SUCCESSFUL CONFIRMATION */}
        {stage === 'success' && (
          <div className="flex-1 flex flex-col justify-between p-5 max-w-xl w-full mx-auto gap-6">
            <div className="text-center space-y-3 pt-4">
              <div className="w-16 h-16 rounded-full bg-emerald-950 border border-emerald-700 flex items-center justify-center mx-auto">
                <CheckCircle2 className="w-9 h-9 text-emerald-400" />
              </div>
              <h2 className="font-display font-bold text-xl text-white">
                Upload Successful
              </h2>
              <p className="text-xs text-slate-300 max-w-sm mx-auto leading-relaxed">
                Your scanned documents have been sent directly to the Medical Bill Input section on your computer and OCR extraction has started automatically.
              </p>
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-900 border border-slate-800 text-[11px] text-emerald-300">
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>Temporary scan files cleared from this mobile browser</span>
              </div>
            </div>

            {syncedDocs.length > 0 && (
              <div className="bg-slate-900 border border-slate-800 rounded-xl p-3.5 space-y-2">
                <div className="text-xs font-semibold text-slate-300">
                  Synced Documents on Computer ({syncedDocs.length})
                </div>
                {syncedDocs.map((doc) => (
                  <div
                    key={doc.id}
                    className="flex items-center justify-between gap-2 p-2 bg-slate-950 border border-slate-800 rounded-lg text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-slate-200">{doc.name}</div>
                      <div className="text-[11px] text-slate-500">
                        {doc.pageCount} {doc.pageCount === 1 ? 'page' : 'pages'}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleDeleteSyncedDoc(doc.id)}
                      className="p-1 text-red-400 hover:text-red-300"
                      title="Delete from computer session"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            <div className="space-y-2.5">
              <button
                type="button"
                onClick={() => setStage('hub')}
                className="w-full py-3.5 px-4 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-sm font-semibold flex items-center justify-center gap-2"
              >
                <Camera className="w-4 h-4" />
                <span>Scan or Upload More Documents</span>
              </button>
              <button
                type="button"
                onClick={handleDisconnect}
                className="w-full py-3 px-4 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-semibold flex items-center justify-center gap-2"
              >
                <Power className="w-4 h-4" />
                <span>Done &amp; Disconnect Mobile</span>
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
