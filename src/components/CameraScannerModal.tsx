import React, { useCallback, useEffect, useRef, useState } from 'react';
import QRCode from 'qrcode';
import type { RealtimeChannel } from '@supabase/supabase-js';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Camera,
  Check,
  CheckCircle2,
  Copy,
  Crop,
  Expand,
  Flashlight,
  FolderOpen,
  GripVertical,
  Laptop,
  Loader2,
  Maximize,
  Minimize2,
  Power,
  QrCode,
  RefreshCw,
  RotateCw,
  ShieldCheck,
  Sliders,
  Smartphone,
  Sparkles,
  SwitchCamera,
  Trash2,
  UploadCloud,
  Video,
  Wifi,
  WifiOff,
  X,
  ZoomIn,
} from 'lucide-react';
import { getBrowserSupabaseClient } from '../lib/supabaseClient';
import {
  MobileConnectionStatus,
  UploadedBillFile,
} from '../types/cghs';
import {
  detectDeviceCapabilities,
  type PreferredScanMode,
} from '../utils/deviceDetection';
import {
  DEFAULT_QUAD,
  FULL_QUAD,
  QuadCorners,
  ScanFilterMode,
  detectDocumentQuad,
  warpPerspectiveAndEnhance,
} from '../utils/documentScanner';
import {
  attachDataChannelReceiver,
  createRealtimeSignallingChannel,
  sendRealtimeSignal,
  type IceServerConfig,
} from '../utils/webrtcScanner';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';

export interface CapturedScanPage {
  id: string;
  name: string;
  type: string;
  size: number;
  rawUrl: string;
  processedUrl: string;
  blob: Blob;
  corners: QuadCorners;
  rotationDeg: number;
  filterMode: ScanFilterMode;
  source: 'mobile' | 'desktop';
}

interface CameraScannerModalProps {
  open: boolean;
  username: string;
  billRef: string;
  draftSessionId: number;
  supabaseEnabled: boolean;
  authedFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  onClose: () => void;
  onExtractSerially: (pages: UploadedBillFile[]) => void;
  onLogAudit: (action: string, details: string) => void;
  onToast: (msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}

const PRIVACY_NOTICE =
  'Your medical bill images are processed temporarily in your browser and are not uploaded to or stored on our server. Only extracted medical bill data is submitted for audit processing.';

const CONNECTION_BADGES: Record<
  MobileConnectionStatus,
  { label: string; bg: string; border: string; text: string; spin?: boolean }
> = {
  waiting: {
    label: 'Waiting for Mobile Device',
    bg: 'bg-amber-50',
    border: 'border-amber-200',
    text: 'text-amber-800',
    spin: true,
  },
  connecting: {
    label: 'Connecting',
    bg: 'bg-blue-50',
    border: 'border-blue-200',
    text: 'text-blue-800',
    spin: true,
  },
  camera_permission_required: {
    label: 'Camera Permission Required',
    bg: 'bg-amber-50',
    border: 'border-amber-300',
    text: 'text-amber-900',
  },
  connected: {
    label: 'Mobile Camera Connected',
    bg: 'bg-emerald-50',
    border: 'border-emerald-200',
    text: 'text-emerald-800',
  },
  live_streaming: {
    label: 'Live Streaming',
    bg: 'bg-emerald-50',
    border: 'border-emerald-300',
    text: 'text-emerald-900',
  },
  interrupted: {
    label: 'Connection Interrupted',
    bg: 'bg-amber-50',
    border: 'border-amber-300',
    text: 'text-amber-900',
  },
  reconnecting: {
    label: 'Reconnecting',
    bg: 'bg-blue-50',
    border: 'border-blue-200',
    text: 'text-blue-800',
    spin: true,
  },
  scanning: {
    label: 'Live Streaming',
    bg: 'bg-emerald-50',
    border: 'border-emerald-300',
    text: 'text-emerald-900',
  },
  uploading: {
    label: 'Receiving Page (P2P)',
    bg: 'bg-indigo-50',
    border: 'border-indigo-200',
    text: 'text-indigo-800',
    spin: true,
  },
  uploaded: {
    label: 'Page Received in Browser RAM',
    bg: 'bg-emerald-50',
    border: 'border-emerald-200',
    text: 'text-emerald-800',
  },
  expired: {
    label: 'Session Expired',
    bg: 'bg-red-50',
    border: 'border-red-200',
    text: 'text-red-800',
  },
  disconnected: {
    label: 'Disconnected',
    bg: 'bg-slate-100',
    border: 'border-slate-300',
    text: 'text-slate-700',
  },
};

function dataUrlToBlob(dataUrl: string): Blob {
  const parts = dataUrl.split(',');
  const mime = parts[0]?.match(/data:([^;]+)/)?.[1] || 'image/jpeg';
  const bin = atob(parts[1] || '');
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export function CameraScannerModal({
  open,
  username,
  billRef,
  draftSessionId,
  supabaseEnabled,
  authedFetch,
  onClose,
  onExtractSerially,
  onLogAudit,
  onToast,
}: CameraScannerModalProps) {
  const caps = React.useMemo(() => detectDeviceCapabilities(), []);
  const [scanMode, setScanMode] = useState<PreferredScanMode>(() => caps.recommendedMode);
  const [fullScreen, setFullScreen] = useState(false);

  // Captured pages kept strictly in browser memory (Blob + objectURL)
  const [pages, setPages] = useState<CapturedScanPage[]>([]);
  const [editingPageId, setEditingPageId] = useState<string | null>(null);
  const [rawEditUrl, setRawEditUrl] = useState('');
  const [cropCorners, setCropCorners] = useState<QuadCorners>(DEFAULT_QUAD);
  const [rotationDeg, setRotationDeg] = useState(0);
  const [filterMode, setFilterMode] = useState<ScanFilterMode>('color');
  const [showEnhanced, setShowEnhanced] = useState(false);
  const [enhancedPreviewUrl, setEnhancedPreviewUrl] = useState('');
  const [processingEdit, setProcessingEdit] = useState(false);
  const cropBoxRef = useRef<HTMLDivElement | null>(null);
  const draggingCornerRef = useRef<number | null>(null);
  const dragPageIdxRef = useRef<number | null>(null);

  // Local Direct Camera / Webcam state
  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>(
    caps.isMobileOrTablet ? 'environment' : 'user'
  );
  const [localCamReady, setLocalCamReady] = useState(false);
  const [localCamError, setLocalCamError] = useState<string | null>(null);
  const [liveQuad, setLiveQuad] = useState<QuadCorners>(DEFAULT_QUAD);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [zoomRange, setZoomRange] = useState<{ min: number; max: number; step: number } | null>(
    null
  );
  const [zoomValue, setZoomValue] = useState(1);
  const nativeFileInputRef = useRef<HTMLInputElement | null>(null);
  const galleryFileInputRef = useRef<HTMLInputElement | null>(null);

  // Desktop QR + WebRTC state
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [pairCode, setPairCode] = useState('');
  const [scanUrl, setScanUrl] = useState('');
  const [mobilePortalUrl, setMobilePortalUrl] = useState('');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [qrExpiresAt, setQrExpiresAt] = useState<number | null>(null);
  const [remainingSec, setRemainingSec] = useState(0);
  const [creatingSession, setCreatingSession] = useState(false);
  const creatingSessionRef = useRef(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [status, setStatus] = useState<MobileConnectionStatus>('waiting');
  const [mobileDeviceLabel, setMobileDeviceLabel] = useState('');
  const [copied, setCopied] = useState(false);
  const [realtimeReady, setRealtimeReady] = useState(false);
  const [p2pTransfer, setP2pTransfer] = useState<{ percent: number; name: string } | null>(null);

  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteStreamRef = useRef<MediaStream | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const channelRef = useRef<RealtimeChannel | null>(null);
  const iceServersRef = useRef<IceServerConfig[]>([
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  ]);
  const pendingIceRef = useRef<RTCIceCandidateInit[]>([]);
  const objectUrlsRef = useRef<Set<string>>(new Set());

  const trackUrl = (url: string) => {
    if (url.startsWith('blob:')) objectUrlsRef.current.add(url);
    return url;
  };

  const revokeUrl = (url?: string) => {
    if (url && url.startsWith('blob:')) {
      URL.revokeObjectURL(url);
      objectUrlsRef.current.delete(url);
    }
  };

  const stopLocalCamera = useCallback(() => {
    if (localStreamRef.current) {
      for (const t of localStreamRef.current.getTracks()) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
      localStreamRef.current = null;
    }
    if (localVideoRef.current) {
      localVideoRef.current.srcObject = null;
    }
    setLocalCamReady(false);
    setTorchOn(false);
    setTorchSupported(false);
    setZoomRange(null);
  }, []);

  const cleanupWebRtc = useCallback(() => {
    if (dcRef.current) {
      try {
        dcRef.current.close();
      } catch {
        // ignore
      }
      dcRef.current = null;
    }
    if (pcRef.current) {
      try {
        pcRef.current.close();
      } catch {
        // ignore
      }
      pcRef.current = null;
    }
    if (remoteStreamRef.current) {
      for (const t of remoteStreamRef.current.getTracks()) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
      remoteStreamRef.current = null;
    }
    if (remoteVideoRef.current) {
      remoteVideoRef.current.srcObject = null;
    }
    if (channelRef.current) {
      const sb = getBrowserSupabaseClient();
      if (sb) {
        void sb.removeChannel(channelRef.current);
      } else {
        void channelRef.current.unsubscribe();
      }
      channelRef.current = null;
    }
    pendingIceRef.current = [];
    setRealtimeReady(false);
  }, []);

  const purgeAllSessionMemory = useCallback(() => {
    stopLocalCamera();
    cleanupWebRtc();
    for (const url of objectUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    objectUrlsRef.current.clear();
    setPages([]);
    setEditingPageId(null);
    setRawEditUrl('');
    setEnhancedPreviewUrl('');
    setShowEnhanced(false);
    setP2pTransfer(null);
  }, [stopLocalCamera, cleanupWebRtc]);

  // Reset to recommended mode whenever modal opens
  useEffect(() => {
    if (!open) {
      stopLocalCamera();
      cleanupWebRtc();
      return;
    }
    setScanMode(caps.recommendedMode);
    setFacingMode(caps.isMobileOrTablet ? 'environment' : 'user');
    setSessionError(null);
  }, [open, caps.recommendedMode, caps.isMobileOrTablet, stopLocalCamera, cleanupWebRtc]);

  // Unmount cleanup
  useEffect(() => {
    return () => {
      purgeAllSessionMemory();
    };
  }, [purgeAllSessionMemory]);

  // Start local camera when in direct-camera or local-webcam mode (and not editing a single page)
  const startLocalCamera = useCallback(async () => {
    stopLocalCamera();
    setLocalCamError(null);

    if (!caps.isSecureContext) {
      setLocalCamError(
        'Camera access requires HTTPS. Please open this portal over HTTPS or use the native camera upload option below.'
      );
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setLocalCamError(
        'Live camera streaming is unsupported in this browser. Tap "Capture via Device Camera" below to scan pages.'
      );
      return;
    }

    const constraintsList: MediaStreamConstraints[] = [
      {
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      },
      {
        video: { facingMode },
        audio: false,
      },
      { video: true, audio: false },
    ];

    let acquired: MediaStream | null = null;
    let lastErr: unknown = null;
    for (const c of constraintsList) {
      try {
        acquired = await navigator.mediaDevices.getUserMedia(c);
        break;
      } catch (err) {
        lastErr = err;
      }
    }

    if (!acquired) {
      const msg = lastErr instanceof Error ? lastErr.message : '';
      if (/permission|denied|notallowed/i.test(msg)) {
        setLocalCamError(
          'Camera permission was denied. Allow camera access in browser settings or use "Capture via Device Camera" below.'
        );
      } else if (/notfound|devicenotfound/i.test(msg)) {
        setLocalCamError(
          'No camera detected on this device. Connect a camera or switch to "QR + Phone Live Stream".'
        );
      } else {
        setLocalCamError(
          'Unable to start live camera preview on this device. You can still use "Capture via Device Camera" or "Upload from Gallery".'
        );
      }
      return;
    }

    localStreamRef.current = acquired;
    const videoTrack = acquired.getVideoTracks()[0];
    if (videoTrack && typeof videoTrack.getCapabilities === 'function') {
      try {
        const trackCaps = videoTrack.getCapabilities() as MediaTrackCapabilities & {
          torch?: boolean;
          zoom?: { min?: number; max?: number; step?: number };
        };
        setTorchSupported(Boolean(trackCaps.torch));
        if (trackCaps.zoom && typeof trackCaps.zoom.max === 'number' && trackCaps.zoom.max > 1) {
          setZoomRange({
            min: trackCaps.zoom.min ?? 1,
            max: trackCaps.zoom.max,
            step: trackCaps.zoom.step ?? 0.1,
          });
          setZoomValue(trackCaps.zoom.min ?? 1);
        }
      } catch {
        // capabilities optional
      }
    }

    if (localVideoRef.current) {
      localVideoRef.current.srcObject = acquired;
      try {
        await localVideoRef.current.play();
      } catch {
        // play may auto-resolve via autoPlay attribute on iOS
      }
      setLocalCamReady(true);
    } else {
      for (const t of acquired.getTracks()) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
    }
  }, [stopLocalCamera, caps.isSecureContext, facingMode]);

  useEffect(() => {
    if (!open) return;
    if ((scanMode === 'direct-camera' || scanMode === 'local-webcam') && !editingPageId) {
      void startLocalCamera();
    } else {
      stopLocalCamera();
    }
  }, [open, scanMode, editingPageId, startLocalCamera, stopLocalCamera]);

  // Real-time document quad overlay on local viewfinder
  useEffect(() => {
    if (!open || !localCamReady || editingPageId) return;
    if (scanMode !== 'direct-camera' && scanMode !== 'local-webcam') return;
    const timer = setInterval(() => {
      const v = localVideoRef.current;
      if (!v || v.readyState < 2) return;
      try {
        setLiveQuad(detectDocumentQuad(v));
      } catch {
        // ignore transient frame error
      }
    }, 600);
    return () => clearInterval(timer);
  }, [open, localCamReady, editingPageId, scanMode]);

  const handleToggleTorch = async () => {
    const track = localStreamRef.current?.getVideoTracks()[0];
    if (!track || !torchSupported) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchOn(next);
    } catch {
      onToast('Flash/torch control is unavailable on this camera.', 'warning');
    }
  };

  const handleZoomChange = async (val: number) => {
    setZoomValue(val);
    const track = localStreamRef.current?.getVideoTracks()[0];
    if (!track) return;
    try {
      await track.applyConstraints({
        advanced: [{ zoom: val } as MediaTrackConstraintSet],
      });
    } catch {
      // ignore if unsupported dynamically
    }
  };

  const handleTapFocus = async () => {
    const track = localStreamRef.current?.getVideoTracks()[0];
    if (!track) return;
    try {
      await track.applyConstraints({
        advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
      });
      onToast('Auto-focus refreshed.', 'info');
    } catch {
      // optional capability
    }
  };

  // Capture high-res frame from local camera into RAM Blob
  const handleLocalCapture = () => {
    const v = localVideoRef.current;
    if (!v || v.readyState < 2) return;

    const w = v.videoWidth || 1280;
    const h = v.videoHeight || 720;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(v, 0, 0, w, h);
    const detected = detectDocumentQuad(canvas);

    canvas.toBlob(
      (blob) => {
        canvas.width = 0;
        canvas.height = 0;
        if (!blob) return;
        const url = trackUrl(URL.createObjectURL(blob));
        const pageNum = pages.length + 1;
        const newPage: CapturedScanPage = {
          id: `scan-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: `Bill_Scan_Page_${pageNum}.jpg`,
          type: 'image/jpeg',
          size: blob.size,
          rawUrl: url,
          processedUrl: url,
          blob,
          corners: detected,
          rotationDeg: 0,
          filterMode: 'color',
          source: scanMode === 'direct-camera' ? 'mobile' : 'desktop',
        };
        setPages((prev) => [...prev, newPage]);
        // Open crop/enhance editor immediately so user can verify/adjust corners or keep right away
        setEditingPageId(newPage.id);
        setRawEditUrl(url);
        setCropCorners(detected);
        setRotationDeg(0);
        setFilterMode('color');
        setEnhancedPreviewUrl('');
        setShowEnhanced(false);
      },
      'image/jpeg',
      0.92
    );
  };

  const handleFallbackNativeFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const filesArr = Array.from(fileList).filter((f) => f.type.startsWith('image/'));
    if (filesArr.length === 0) {
      onToast('Select JPG or PNG images for camera scan.', 'warning');
      return;
    }

    const added: CapturedScanPage[] = [];
    for (let i = 0; i < filesArr.length; i++) {
      const f = filesArr[i];
      const url = trackUrl(URL.createObjectURL(f));
      const img = new Image();
      await new Promise<void>((resolve) => {
        img.onload = () => resolve();
        img.onerror = () => resolve();
        img.src = url;
      });
      const detected = img.naturalWidth > 0 ? detectDocumentQuad(img) : FULL_QUAD;
      added.push({
        id: `scan-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
        name: `Bill_Scan_Page_${pages.length + i + 1}.jpg`,
        type: f.type || 'image/jpeg',
        size: f.size,
        rawUrl: url,
        processedUrl: url,
        blob: f,
        corners: detected,
        rotationDeg: 0,
        filterMode: 'color',
        source: scanMode === 'qr-webrtc' ? 'mobile' : 'desktop',
      });
    }

    setPages((prev) => [...prev, ...added]);
    if (added.length === 1) {
      const only = added[0];
      setEditingPageId(only.id);
      setRawEditUrl(only.rawUrl);
      setCropCorners(only.corners);
      setRotationDeg(0);
      setFilterMode('color');
      setEnhancedPreviewUrl('');
      setShowEnhanced(false);
    }
  };

  // ---------- DESKTOP QR + WEBRTC + SUPABASE REALTIME SIGNALLING ----------
  const createQrSession = useCallback(async () => {
    if (creatingSessionRef.current) return;
    creatingSessionRef.current = true;
    setCreatingSession(true);
    setSessionError(null);
    cleanupWebRtc();

    try {
      const doFetch = authedFetch || fetch;
      const resp = await doFetch('/api/mobile-scan/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username,
          fullName: username,
          draftSessionId,
          billRef,
        }),
      });
      const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<{
        sessionId?: string;
        pairCode?: string;
        scanUrl?: string;
        mobilePortalUrl?: string;
        qrExpiresAt?: number;
        status?: MobileConnectionStatus;
        iceServers?: IceServerConfig[];
        error?: string;
      }>(resp);

      // If API returned HTML (e.g., static preview or SPA fallback without /api backend),
      // immediately open the browser's built-in camera scanner instead of failing.
      if (!isJson) {
        const fallbackMode: PreferredScanMode = caps.isMobileOrTablet
          ? 'direct-camera'
          : 'local-webcam';
        setSessionError(null);
        setScanMode(fallbackMode);
        onToast(
          'Opened local camera directly (mobile QR pairing endpoint unavailable on this host).',
          'info'
        );
        return;
      }

      const data = parsedData ?? {};
      if (!resp.ok || !data.sessionId || !data.scanUrl) {
        throw new Error(
          extractSafeApiError(resp, data, rawText, 'Unable to generate mobile pairing QR.')
        );
      }

      if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
        iceServersRef.current = data.iceServers;
      }

      setSessionId(data.sessionId);
      setPairCode(data.pairCode || '');
      setScanUrl(data.scanUrl);
      setMobilePortalUrl(data.mobilePortalUrl || '');
      setQrExpiresAt(data.qrExpiresAt || Date.now() + 5 * 60 * 1000);
      setStatus(data.status || 'waiting');
      setMobileDeviceLabel('');
      onLogAudit('MOBILE_QR_CREATED', `Created WebRTC QR pairing session ${data.sessionId.slice(0, 8)}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create mobile scan session.';
      setSessionError(msg);
      onToast(msg, 'error');
    } finally {
      creatingSessionRef.current = false;
      setCreatingSession(false);
    }
  }, [cleanupWebRtc, authedFetch, username, draftSessionId, billRef, caps.isMobileOrTablet, onLogAudit, onToast]);

  // Clear sessionError when modal closes or scanMode changes
  useEffect(() => {
    if (!open || scanMode !== 'qr-webrtc') {
      setSessionError(null);
    }
  }, [open, scanMode]);

  // Auto-create QR session once when opening in QR+WebRTC mode (never retry loop on error)
  useEffect(() => {
    if (!open || scanMode !== 'qr-webrtc') return;
    if (sessionError) return;
    if (!sessionId || status === 'disconnected' || status === 'expired') {
      void createQrSession();
    }
  }, [open, scanMode, sessionId, status, sessionError, createQrSession]);

  // Render QR image from scanUrl
  useEffect(() => {
    if (!open || scanMode !== 'qr-webrtc' || !scanUrl) {
      setQrDataUrl('');
      return;
    }
    let cancelled = false;
    QRCode.toDataURL(scanUrl, {
      width: 240,
      margin: 2,
      errorCorrectionLevel: 'M',
      color: { dark: '#0f172a', light: '#ffffff' },
    })
      .then((u) => {
        if (!cancelled) setQrDataUrl(u);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [open, scanMode, scanUrl]);

  // 5-minute countdown timer while waiting
  useEffect(() => {
    if (!open || !qrExpiresAt || status !== 'waiting') {
      setRemainingSec(0);
      return;
    }
    const tick = () => {
      const rem = Math.max(0, Math.floor((qrExpiresAt - Date.now()) / 1000));
      setRemainingSec(rem);
      if (rem === 0) {
        setStatus('expired');
      }
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [open, qrExpiresAt, status]);

  // Setup Supabase Realtime Private Signalling + Desktop WebRTC Answerer
  useEffect(() => {
    if (!open || scanMode !== 'qr-webrtc' || !sessionId) return;

    const sb = getBrowserSupabaseClient();
    if (!sb || !supabaseEnabled) {
      // Fallback gentle status poll when Supabase is disabled
      const poll = setInterval(async () => {
        try {
          const doFetch = authedFetch || fetch;
          const r = await doFetch(`/api/mobile-scan/sessions/${encodeURIComponent(sessionId)}/status`);
          if (r.ok) {
            const { data: d } = await safeParseJsonResponse<{
              status?: MobileConnectionStatus;
              mobileDeviceLabel?: string;
            }>(r);
            if (d?.status) setStatus(d.status);
            if (d?.mobileDeviceLabel) setMobileDeviceLabel(d.mobileDeviceLabel);
          }
        } catch {
          // ignore
        }
      }, 3000);
      return () => clearInterval(poll);
    }

    let active = true;
    const topic = `camera-scan:${sessionId}`;

    const ensurePeerConnection = () => {
      if (pcRef.current) return pcRef.current;

      const pc = new RTCPeerConnection({
        iceServers: iceServersRef.current,
        iceCandidatePoolSize: 4,
      });
      pcRef.current = pc;

      pc.onicecandidate = (ev) => {
        if (ev.candidate) {
          void sendRealtimeSignal(channelRef.current, {
            kind: 'ice',
            candidate: ev.candidate.toJSON(),
          });
        }
      };

      pc.ontrack = (ev) => {
        const stream = ev.streams?.[0] || new MediaStream([ev.track]);
        remoteStreamRef.current = stream;
        if (remoteVideoRef.current) {
          remoteVideoRef.current.srcObject = stream;
          void remoteVideoRef.current.play().catch(() => {});
        }
        setStatus('live_streaming');
      };

      pc.ondatachannel = (ev) => {
        const dc = ev.channel;
        dcRef.current = dc;
        attachDataChannelReceiver(dc, {
          onProgress: (percent, name) => {
            setP2pTransfer({ percent, name });
          },
          onFileReceived: (received) => {
            trackUrl(received.objectUrl);
            setP2pTransfer(null);
            setPages((prev) => [
              ...prev,
              {
                id: `p2p-${received.transferId}`,
                name: received.name,
                type: received.mimeType,
                size: received.size,
                rawUrl: received.objectUrl,
                processedUrl: received.objectUrl,
                blob: received.blob,
                corners: FULL_QUAD,
                rotationDeg: 0,
                filterMode: 'color',
                source: 'mobile',
              },
            ]);
            onToast(`Received "${received.name}" directly via P2P into browser RAM.`, 'success');
          },
          onError: (err) => {
            setP2pTransfer(null);
            onToast(err, 'error');
          },
        });
      };

      pc.onconnectionstatechange = () => {
        if (!active) return;
        const state = pc.connectionState;
        if (state === 'connected') {
          setStatus((prev) => (prev === 'live_streaming' ? 'live_streaming' : 'connected'));
        } else if (state === 'disconnected') {
          setStatus('interrupted');
        } else if (state === 'failed') {
          setStatus('reconnecting');
        } else if (state === 'closed') {
          setStatus('disconnected');
        }
      };

      return pc;
    };

    const channel = createRealtimeSignallingChannel(
      sb,
      topic,
      async (payload) => {
        if (!active) return;
        if (payload.kind === 'ready') {
          setStatus('connecting');
          if (payload.deviceLabel) setMobileDeviceLabel(payload.deviceLabel);
        } else if (payload.kind === 'status') {
          if (payload.deviceLabel) setMobileDeviceLabel(payload.deviceLabel);
          setStatus(payload.status);
        } else if (payload.kind === 'offer') {
          try {
            const pc = ensurePeerConnection();
            await pc.setRemoteDescription(new RTCSessionDescription(payload.sdp));
            for (const c of pendingIceRef.current) {
              await pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
            }
            pendingIceRef.current = [];
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            await sendRealtimeSignal(channel, { kind: 'answer', sdp: answer });
            setStatus((prev) => (prev === 'live_streaming' ? 'live_streaming' : 'connected'));
          } catch {
            setStatus('interrupted');
          }
        } else if (payload.kind === 'ice') {
          const pc = pcRef.current;
          if (pc && pc.remoteDescription) {
            await pc.addIceCandidate(new RTCIceCandidate(payload.candidate)).catch(() => {});
          } else {
            pendingIceRef.current.push(payload.candidate);
          }
        } else if (payload.kind === 'terminate') {
          cleanupWebRtc();
          setStatus('disconnected');
          onToast('Mobile camera disconnected.', 'info');
        }
      },
      (subscribed) => {
        if (active) setRealtimeReady(subscribed);
      }
    );
    channelRef.current = channel;

    // Lightweight metadata status sync every 4s (never transfers image bytes)
    const statusPoll = setInterval(async () => {
      if (!active) return;
      try {
        const doFetch = authedFetch || fetch;
        const r = await doFetch(`/api/mobile-scan/sessions/${encodeURIComponent(sessionId)}/status`);
        if (!active) return;
        if (r.status === 404 || r.status === 410) {
          setStatus('expired');
          return;
        }
        if (r.ok) {
          const { data: d } = await safeParseJsonResponse<{
            status?: MobileConnectionStatus;
            mobileDeviceLabel?: string;
          }>(r);
          if (d?.mobileDeviceLabel) setMobileDeviceLabel(d.mobileDeviceLabel);
          if (d?.status && !pcRef.current) {
            setStatus(d.status);
          }
        }
      } catch {
        // ignore transient poll hiccup
      }
    }, 4000);

    return () => {
      active = false;
      clearInterval(statusPoll);
      cleanupWebRtc();
    };
  }, [open, scanMode, sessionId, supabaseEnabled, authedFetch, cleanupWebRtc, onToast]);

  useEffect(() => {
    if (status === 'disconnected' || status === 'expired') {
      cleanupWebRtc();
    }
  }, [status, cleanupWebRtc]);

  useEffect(() => {
    if (
      (status === 'live_streaming' || status === 'connected') &&
      remoteVideoRef.current &&
      remoteStreamRef.current &&
      remoteVideoRef.current.srcObject !== remoteStreamRef.current
    ) {
      remoteVideoRef.current.srcObject = remoteStreamRef.current;
      void remoteVideoRef.current.play().catch(() => {});
    }
  }, [status, scanMode, editingPageId]);

  const handleDisconnectMobile = async () => {
    const sid = sessionId;
    if (channelRef.current) {
      await sendRealtimeSignal(channelRef.current, { kind: 'terminate', reason: 'Desktop disconnected' });
    }
    cleanupWebRtc();
    setStatus('disconnected');
    if (sid) {
      try {
        const doFetch = authedFetch || fetch;
        await doFetch(`/api/mobile-scan/sessions/${encodeURIComponent(sid)}/disconnect`, {
          method: 'POST',
        });
      } catch {
        // ignore network disconnect error
      }
      onLogAudit('MOBILE_DISCONNECT', `Disconnected WebRTC camera session ${sid.slice(0, 8)}`);
    }
    setSessionId(null);
  };

  const handleRemoteCapture = async () => {
    if (dcRef.current && dcRef.current.readyState === 'open') {
      dcRef.current.send(JSON.stringify({ kind: 'capture-request' }));
      onToast('Capture command sent to phone camera.', 'info');
      return;
    }
    if (channelRef.current) {
      await sendRealtimeSignal(channelRef.current, { kind: 'capture-request' });
      onToast('Capture command sent to phone camera.', 'info');
    }
  };

  // ---------- PAGE CROP / ROTATE / ENHANCE EDITOR ----------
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

  const regenerateEditPreview = async (
    srcUrl: string,
    corners: QuadCorners,
    rot: number,
    mode: ScanFilterMode
  ) => {
    setProcessingEdit(true);
    try {
      const res = await warpPerspectiveAndEnhance(srcUrl, corners, rot, mode);
      setEnhancedPreviewUrl(res.dataUrl);
      return res;
    } finally {
      setProcessingEdit(false);
    }
  };

  const handleSaveEditedPage = async () => {
    if (!editingPageId || !rawEditUrl) return;
    setProcessingEdit(true);
    try {
      const res = await warpPerspectiveAndEnhance(rawEditUrl, cropCorners, rotationDeg, filterMode);
      const blob = dataUrlToBlob(res.dataUrl);
      const nextUrl = trackUrl(URL.createObjectURL(blob));
      setPages((prev) =>
        prev.map((p) => {
          if (p.id !== editingPageId) return p;
          if (p.processedUrl !== p.rawUrl) revokeUrl(p.processedUrl);
          return {
            ...p,
            processedUrl: nextUrl,
            blob,
            size: blob.size,
            corners: cropCorners,
            rotationDeg,
            filterMode,
          };
        })
      );
      setEditingPageId(null);
      setEnhancedPreviewUrl('');
      setShowEnhanced(false);
    } finally {
      setProcessingEdit(false);
    }
  };

  const movePage = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    setPages((prev) => {
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const handleReorderDrop = (dropIdx: number) => {
    const dragIdx = dragPageIdxRef.current;
    dragPageIdxRef.current = null;
    if (dragIdx === null || dragIdx === dropIdx) return;
    setPages((prev) => {
      const copy = [...prev];
      const [item] = copy.splice(dragIdx, 1);
      copy.splice(dropIdx, 0, item);
      return copy;
    });
  };

  const handleDeletePage = (id: string) => {
    setPages((prev) =>
      prev.filter((p) => {
        if (p.id === id) {
          revokeUrl(p.rawUrl);
          if (p.processedUrl !== p.rawUrl) revokeUrl(p.processedUrl);
          return false;
        }
        return true;
      })
    );
  };

  const handleCancelAndClear = () => {
    if (sessionId) {
      void handleDisconnectMobile();
    }
    purgeAllSessionMemory();
    onClose();
  };

  const handleFinishAndExtract = () => {
    if (pages.length === 0) {
      onToast('Capture or add at least one document page first.', 'warning');
      return;
    }
    // Hand over fresh Blob copies for browser-local OCR, then release camera & WebRTC tracks
    const files: UploadedBillFile[] = pages.map((p, idx) => {
      const handoffUrl = URL.createObjectURL(p.blob);
      return {
        id: `cam-${Date.now()}-${idx}`,
        name: `Page_${idx + 1}_${p.name}`,
        type: p.type || 'image/jpeg',
        size: p.blob.size,
        data: handoffUrl,
        source: p.source,
      };
    });
    purgeAllSessionMemory();
    onClose();
    onExtractSerially(files);
  };

  if (!open) return null;

  const badge = CONNECTION_BADGES[status] || CONNECTION_BADGES.waiting;
  const mins = Math.floor(remainingSec / 60);
  const secs = String(remainingSec % 60).padStart(2, '0');

  return (
    <div
      className={`fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center ${
        fullScreen ? 'p-0' : 'p-2 sm:p-4'
      }`}
    >
      <div
        className={`bg-white flex flex-col overflow-hidden shadow-2xl border border-slate-200 ${
          fullScreen ? 'w-full h-full rounded-none' : 'max-w-5xl w-full max-h-[94vh] rounded-2xl'
        }`}
      >
        {/* Header Bar */}
        <div className="px-4 sm:px-6 py-3.5 bg-slate-900 text-white flex items-center justify-between gap-3 flex-wrap shrink-0">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-blue-700 flex items-center justify-center shrink-0">
              <Camera className="w-5 h-5 text-white" />
            </div>
            <div className="min-w-0">
              <h3 className="font-display font-bold text-sm sm:text-base truncate">
                Smart Document Camera Scanner
              </h3>
              <p className="text-[11px] text-slate-300 truncate">
                {username}
                {billRef ? ` · Bill ${billRef}` : ''} · Browser-Local OCR (Zero Server Image Storage)
              </p>
            </div>
          </div>

          {/* Mode Selector + Fullscreen + Close */}
          <div className="flex items-center gap-2 flex-wrap">
            <div className="flex items-center bg-slate-800 p-0.5 rounded-lg text-[11px]">
              <button
                type="button"
                onClick={() => {
                  setEditingPageId(null);
                  setScanMode('direct-camera');
                }}
                className={`px-2.5 py-1 rounded-md font-medium flex items-center gap-1 transition-colors ${
                  scanMode === 'direct-camera'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                <Smartphone className="w-3.5 h-3.5" />
                <span>Direct Camera</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditingPageId(null);
                  setScanMode('qr-webrtc');
                }}
                className={`px-2.5 py-1 rounded-md font-medium flex items-center gap-1 transition-colors ${
                  scanMode === 'qr-webrtc'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                <QrCode className="w-3.5 h-3.5" />
                <span>QR + Live Phone</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setEditingPageId(null);
                  setFacingMode('user');
                  setScanMode('local-webcam');
                }}
                className={`hidden sm:flex px-2.5 py-1 rounded-md font-medium items-center gap-1 transition-colors ${
                  scanMode === 'local-webcam'
                    ? 'bg-blue-600 text-white'
                    : 'text-slate-300 hover:text-white'
                }`}
              >
                <Laptop className="w-3.5 h-3.5" />
                <span>Webcam</span>
              </button>
            </div>

            <button
              type="button"
              onClick={() => setFullScreen((v) => !v)}
              title={fullScreen ? 'Exit full screen' : 'Full screen'}
              className="p-1.5 text-slate-300 hover:text-white rounded-lg hover:bg-slate-800"
            >
              {fullScreen ? <Minimize2 className="w-4 h-4" /> : <Expand className="w-4 h-4" />}
            </button>
            <button
              type="button"
              onClick={handleCancelAndClear}
              aria-label="Close scanner"
              className="p-1.5 text-slate-300 hover:text-white rounded-lg hover:bg-slate-800"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Hidden Native Camera & Gallery Fallbacks */}
        <input
          ref={nativeFileInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          className="hidden"
          onChange={(e) => {
            void handleFallbackNativeFiles(e.target.files);
            e.target.value = '';
          }}
        />
        <input
          ref={galleryFileInputRef}
          type="file"
          accept=".jpg,.jpeg,.png,image/jpeg,image/png"
          multiple
          className="hidden"
          onChange={(e) => {
            void handleFallbackNativeFiles(e.target.files);
            e.target.value = '';
          }}
        />

        {/* Scrollable Workspace Body */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4">
          {/* Mandatory Privacy Notice */}
          <div className="flex items-start gap-2.5 px-3.5 py-2.5 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900">
            <ShieldCheck className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
            <span>{PRIVACY_NOTICE}</span>
          </div>

          {/* EDITOR MODE (Crop / Rotate / Perspective / Filter) */}
          {editingPageId ? (
            <div className="bg-slate-950 rounded-xl overflow-hidden border border-slate-800 text-white">
              <div className="px-4 py-2.5 bg-slate-900 border-b border-slate-800 flex items-center justify-between gap-2 flex-wrap">
                <span className="text-xs font-semibold flex items-center gap-1.5">
                  <Crop className="w-4 h-4 text-emerald-400" />
                  <span>
                    {showEnhanced
                      ? 'Enhanced Document Preview'
                      : 'Drag 4 Corners to Crop & Align Bill Page'}
                  </span>
                </span>
                <div className="flex items-center gap-1.5">
                  {!showEnhanced && (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          const img = new Image();
                          img.onload = () => setCropCorners(detectDocumentQuad(img));
                          img.src = rawEditUrl;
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
                      if (showEnhanced) {
                        void regenerateEditPreview(rawEditUrl, cropCorners, nextRot, filterMode);
                      }
                    }}
                    className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 rounded text-[11px] font-medium text-slate-200 flex items-center gap-1"
                  >
                    <RotateCw className="w-3 h-3" />
                    <span>Rotate 90°</span>
                  </button>
                </div>
              </div>

              <div className="p-3 flex items-center justify-center bg-black min-h-[280px] max-h-[52vh] overflow-hidden">
                {showEnhanced ? (
                  processingEdit ? (
                    <div className="flex flex-col items-center gap-2 text-slate-300">
                      <Loader2 className="w-7 h-7 animate-spin text-blue-400" />
                      <span className="text-xs">Applying perspective correction &amp; enhancement...</span>
                    </div>
                  ) : (
                    <img
                      src={enhancedPreviewUrl}
                      alt="Enhanced document preview"
                      className="max-h-[48vh] max-w-full object-contain rounded bg-white"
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
                    className="relative inline-block max-w-full max-h-[48vh] touch-none select-none"
                  >
                    <img
                      src={rawEditUrl}
                      alt="Document crop workspace"
                      draggable={false}
                      className="max-h-[48vh] max-w-full block rounded"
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
                        key={`crop-pt-${idx}`}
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
                        className="absolute -translate-x-1/2 -translate-y-1/2 w-7 h-7 rounded-full bg-emerald-500 border-2 border-white shadow-lg touch-none cursor-grab"
                      />
                    ))}
                  </div>
                )}
              </div>

              <div className="px-4 py-3 bg-slate-900 border-t border-slate-800 flex items-center justify-between gap-3 flex-wrap">
                <div className="flex items-center gap-1.5">
                  <Sliders className="w-3.5 h-3.5 text-slate-400" />
                  {(
                    [
                      { id: 'color', label: 'Color' },
                      { id: 'grayscale', label: 'Grayscale' },
                      { id: 'bw', label: 'B&W Crisp' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => {
                        setFilterMode(m.id);
                        if (showEnhanced) {
                          void regenerateEditPreview(rawEditUrl, cropCorners, rotationDeg, m.id);
                        }
                      }}
                      className={`px-2.5 py-1 rounded text-xs font-medium ${
                        filterMode === m.id
                          ? 'bg-blue-600 text-white'
                          : 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      handleDeletePage(editingPageId);
                      setEditingPageId(null);
                    }}
                    className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-semibold"
                  >
                    Retake
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      if (showEnhanced) {
                        setShowEnhanced(false);
                      } else {
                        await regenerateEditPreview(rawEditUrl, cropCorners, rotationDeg, filterMode);
                        setShowEnhanced(true);
                      }
                    }}
                    className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-blue-300 border border-slate-700 rounded-lg text-xs font-semibold"
                  >
                    {showEnhanced ? 'Adjust Crop' : 'Preview'}
                  </button>
                  <button
                    type="button"
                    disabled={processingEdit}
                    onClick={() => void handleSaveEditedPage()}
                    className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white rounded-lg text-xs font-semibold"
                  >
                    {processingEdit ? 'Applying...' : 'Keep Page'}
                  </button>
                </div>
              </div>
            </div>
          ) : scanMode === 'direct-camera' || scanMode === 'local-webcam' ? (
            /* DIRECT DEVICE CAMERA / LOCAL WEBCAM VIEWFINDER */
            <div className="bg-slate-950 rounded-xl overflow-hidden border border-slate-800 text-white">
              <div className="relative bg-black flex items-center justify-center min-h-[290px] max-h-[52vh] overflow-hidden">
                {localCamError ? (
                  <div className="p-6 max-w-md text-center space-y-3">
                    <AlertTriangle className="w-9 h-9 text-amber-400 mx-auto" />
                    <div className="text-sm font-semibold">Camera Access Notice</div>
                    <p className="text-xs text-slate-300 leading-relaxed">{localCamError}</p>
                    <div className="flex flex-wrap justify-center gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => nativeFileInputRef.current?.click()}
                        className="px-4 py-2 bg-blue-600 hover:bg-blue-500 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5"
                      >
                        <Camera className="w-4 h-4" />
                        <span>Capture via Device Camera</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => galleryFileInputRef.current?.click()}
                        className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-semibold flex items-center gap-1.5"
                      >
                        <FolderOpen className="w-4 h-4" />
                        <span>Choose from Gallery</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => void startLocalCamera()}
                        className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-lg text-xs"
                      >
                        Retry
                      </button>
                    </div>
                  </div>
                ) : (
                  <>
                    <video
                      ref={localVideoRef}
                      autoPlay
                      playsInline
                      muted
                      onClick={() => void handleTapFocus()}
                      className="w-full max-h-[52vh] object-contain"
                    />
                    {localCamReady && (
                      <>
                        {/* Alignment guides + detected quad */}
                        <svg
                          viewBox="0 0 100 100"
                          preserveAspectRatio="none"
                          className="absolute inset-0 w-full h-full pointer-events-none"
                        >
                          <rect
                            x="6"
                            y="6"
                            width="88"
                            height="88"
                            rx="2"
                            fill="none"
                            stroke="rgba(255,255,255,0.28)"
                            strokeWidth="0.4"
                            strokeDasharray="2 2"
                          />
                          <polygon
                            points={liveQuad.map((p) => `${p.x * 100},${p.y * 100}`).join(' ')}
                            fill="rgba(16, 185, 129, 0.08)"
                            stroke="#10b981"
                            strokeWidth="0.6"
                          />
                        </svg>
                        <div className="absolute top-3 left-3 right-3 flex items-center justify-between pointer-events-none">
                          <span className="px-2.5 py-1 rounded-full bg-slate-900/80 border border-emerald-600/60 text-[11px] font-medium text-emerald-300 flex items-center gap-1.5">
                            <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                            <span>Camera Active · Tap video to refocus</span>
                          </span>
                          <span className="px-2.5 py-1 rounded-full bg-slate-900/80 border border-slate-700 text-[11px] text-slate-200">
                            {facingMode === 'environment' ? 'Rear Camera' : 'Front Camera'}
                          </span>
                        </div>
                      </>
                    )}
                  </>
                )}
              </div>

              {/* Camera Hardware Controls */}
              <div className="px-4 py-3 bg-slate-900 border-t border-slate-800 flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={() =>
                      setFacingMode((m) => (m === 'environment' ? 'user' : 'environment'))
                    }
                    className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-medium flex items-center gap-1.5"
                  >
                    <SwitchCamera className="w-4 h-4 text-blue-400" />
                    <span>Switch Camera</span>
                  </button>
                  {torchSupported && (
                    <button
                      type="button"
                      onClick={() => void handleToggleTorch()}
                      className={`px-3 py-2 rounded-lg text-xs font-medium flex items-center gap-1.5 ${
                        torchOn
                          ? 'bg-amber-500 text-slate-950'
                          : 'bg-slate-800 hover:bg-slate-700 text-slate-200'
                      }`}
                    >
                      <Flashlight className="w-4 h-4" />
                      <span>{torchOn ? 'Flash On' : 'Flash'}</span>
                    </button>
                  )}
                  {zoomRange && (
                    <label className="flex items-center gap-1.5 px-2.5 py-1.5 bg-slate-800 rounded-lg text-xs text-slate-200">
                      <ZoomIn className="w-3.5 h-3.5 text-slate-400" />
                      <input
                        type="range"
                        min={zoomRange.min}
                        max={zoomRange.max}
                        step={zoomRange.step}
                        value={zoomValue}
                        onChange={(e) => void handleZoomChange(parseFloat(e.target.value))}
                        className="w-20 accent-blue-500"
                      />
                    </label>
                  )}
                  <button
                    type="button"
                    onClick={() => galleryFileInputRef.current?.click()}
                    className="px-3 py-2 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg text-xs font-medium flex items-center gap-1.5"
                  >
                    <FolderOpen className="w-4 h-4 text-emerald-400" />
                    <span>Gallery</span>
                  </button>
                </div>

                <button
                  type="button"
                  disabled={!localCamReady}
                  onClick={handleLocalCapture}
                  className="px-5 py-2.5 bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white rounded-xl text-sm font-bold flex items-center gap-2 shadow-lg"
                >
                  <Camera className="w-4 h-4" />
                  <span>Capture Page {pages.length + 1}</span>
                </button>
              </div>
            </div>
          ) : (
            /* DESKTOP QR + WEBRTC LIVE STREAM MODE */
            <div className="space-y-4">
              {/* Live Connection Status Banner */}
              <div
                className={`px-4 py-3 rounded-xl border ${badge.bg} ${badge.border} ${badge.text} flex items-center justify-between gap-3 flex-wrap`}
              >
                <div className="flex items-center gap-2 text-xs sm:text-sm font-semibold">
                  {badge.spin ? (
                    <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                  ) : status === 'connected' || status === 'live_streaming' || status === 'uploaded' ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0" />
                  ) : (
                    <WifiOff className="w-4 h-4 shrink-0" />
                  )}
                  <span>{badge.label}</span>
                  {mobileDeviceLabel && status !== 'waiting' && status !== 'expired' && (
                    <span className="text-xs font-normal opacity-80">({mobileDeviceLabel})</span>
                  )}
                </div>

                <div className="flex items-center gap-3 text-xs">
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded font-medium ${
                      realtimeReady
                        ? 'bg-emerald-100 text-emerald-800'
                        : 'bg-slate-200 text-slate-700'
                    }`}
                  >
                    <Wifi className="w-3 h-3" />
                    <span>{realtimeReady ? 'WebRTC Signalling Ready' : 'Initializing Signalling'}</span>
                  </span>
                  {status === 'waiting' && remainingSec > 0 && (
                    <span className="font-mono font-semibold tabular-nums">
                      Expires {mins}:{secs}
                    </span>
                  )}
                </div>
              </div>

              {sessionError && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-xl text-xs text-red-800 flex items-center justify-between gap-2 flex-wrap">
                  <span className="flex-1 min-w-[200px]">{sessionError}</span>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => {
                        setSessionError(null);
                        setScanMode('local-webcam');
                      }}
                      className="px-3 py-1 bg-white border border-red-300 text-red-800 hover:bg-red-100 rounded-lg font-semibold"
                    >
                      Use Desktop Camera
                    </button>
                    <button
                      type="button"
                      onClick={() => void createQrSession()}
                      className="px-3 py-1 bg-red-700 hover:bg-red-800 text-white rounded-lg font-semibold"
                    >
                      Retry
                    </button>
                  </div>
                </div>
              )}

              {p2pTransfer && (
                <div className="p-3 bg-blue-50 border border-blue-200 rounded-xl space-y-1.5">
                  <div className="flex items-center justify-between text-xs font-semibold text-blue-900">
                    <span className="flex items-center gap-1.5">
                      <UploadCloud className="w-4 h-4" />
                      <span>Receiving {p2pTransfer.name} over WebRTC P2P...</span>
                    </span>
                    <span className="font-mono tabular-nums">{p2pTransfer.percent}%</span>
                  </div>
                  <div className="w-full h-1.5 bg-blue-200 rounded-full overflow-hidden">
                    <div
                      className="h-full bg-blue-700 transition-all duration-150"
                      style={{ width: `${p2pTransfer.percent}%` }}
                    />
                  </div>
                </div>
              )}

              {/* Live WebRTC Mobile Video Preview when streaming, else QR Pairing Panel */}
              {status === 'live_streaming' || status === 'connected' ? (
                <div className="bg-slate-950 rounded-xl overflow-hidden border border-slate-800 text-white">
                  <div className="relative bg-black min-h-[280px] max-h-[48vh] flex items-center justify-center">
                    <video
                      ref={remoteVideoRef}
                      autoPlay
                      playsInline
                      muted
                      className="w-full max-h-[48vh] object-contain"
                    />
                    <div className="absolute top-3 left-3 right-3 flex items-center justify-between pointer-events-none">
                      <span className="px-2.5 py-1 rounded-full bg-slate-900/80 border border-emerald-600/60 text-[11px] font-medium text-emerald-300 flex items-center gap-1.5">
                        <Video className="w-3.5 h-3.5" />
                        <span>Mobile Live Stream Active (P2P Encrypted)</span>
                      </span>
                    </div>
                  </div>
                  <div className="px-4 py-3 bg-slate-900 border-t border-slate-800 flex items-center justify-between gap-2 flex-wrap">
                    <button
                      type="button"
                      onClick={() => void handleDisconnectMobile()}
                      className="px-3.5 py-2 bg-slate-800 hover:bg-red-700 text-slate-200 rounded-lg text-xs font-semibold flex items-center gap-1.5"
                    >
                      <Power className="w-3.5 h-3.5" />
                      <span>Disconnect Mobile Camera</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleRemoteCapture()}
                      className="px-5 py-2.5 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-bold flex items-center gap-2 shadow-lg"
                    >
                      <Camera className="w-4 h-4" />
                      <span>Capture Page From Phone</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="grid sm:grid-cols-5 gap-5 items-center bg-slate-50 border border-slate-200 rounded-xl p-4">
                  <div className="sm:col-span-2 flex flex-col items-center justify-center bg-white border border-slate-200 rounded-xl p-4">
                    {status === 'expired' || status === 'disconnected' ? (
                      <div className="w-44 h-44 flex flex-col items-center justify-center text-center gap-3 text-slate-500">
                        <QrCode className="w-10 h-10 text-slate-400" />
                        <p className="text-xs">
                          {status === 'expired' ? 'QR pairing expired.' : 'Mobile disconnected.'}
                        </p>
                        <button
                          type="button"
                          onClick={() => void createQrSession()}
                          className="px-3 py-1.5 bg-blue-700 hover:bg-blue-800 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span>Generate New QR</span>
                        </button>
                      </div>
                    ) : qrDataUrl ? (
                      <>
                        <img
                          src={qrDataUrl}
                          alt="Mobile camera WebRTC pairing QR code"
                          className="w-44 h-44 rounded-lg border border-slate-200 bg-white p-1"
                        />
                        {pairCode && (
                          <div className="mt-2.5 w-full bg-blue-50 border border-blue-200 rounded-lg px-3 py-1.5 text-center">
                            <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                              6-Digit Pairing Code
                            </div>
                            <div className="font-mono text-lg font-bold tracking-[0.25em] text-blue-800 select-all">
                              {pairCode.slice(0, 3)} {pairCode.slice(3)}
                            </div>
                          </div>
                        )}
                      </>
                    ) : (
                      <div className="w-44 h-44 flex items-center justify-center text-slate-400">
                        <Loader2 className="w-6 h-6 animate-spin" />
                      </div>
                    )}
                  </div>

                  <div className="sm:col-span-3 space-y-3">
                    <div className="text-sm font-bold text-slate-900">
                      Pair Your Phone Camera (Live WebRTC + P2P Transfer)
                    </div>
                    <ol className="text-xs text-slate-600 space-y-1.5 list-decimal list-inside leading-relaxed">
                      <li>
                        Scan the QR code with your phone, or visit{' '}
                        <span className="font-mono text-slate-800">
                          {mobilePortalUrl || '/mobile'}
                        </span>{' '}
                        and enter the <strong>6-digit code</strong>.
                      </li>
                      <li>
                        Sign in with your portal account on mobile (single-use authorized pairing) and tap{' '}
                        <strong>Confirm &amp; Connect Camera</strong>.
                      </li>
                      <li>
                        Your live mobile camera preview streams directly to this browser over WebRTC — capture multiple pages and run local OCR with zero server image uploads.
                      </li>
                    </ol>
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={!scanUrl || status === 'expired' || status === 'disconnected'}
                        onClick={async () => {
                          try {
                            await navigator.clipboard.writeText(scanUrl);
                            setCopied(true);
                            setTimeout(() => setCopied(false), 2000);
                          } catch {
                            // ignore clipboard denied
                          }
                        }}
                        className="px-3 py-1.5 bg-blue-700 hover:bg-blue-800 disabled:opacity-50 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5"
                      >
                        {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                        <span>{copied ? 'Copied URL' : 'Copy Pairing URL'}</span>
                      </button>
                      <button
                        type="button"
                        disabled={creatingSession}
                        onClick={() => void createQrSession()}
                        className="px-3 py-1.5 bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 rounded-lg text-xs font-medium flex items-center gap-1.5"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        <span>Regenerate QR</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => galleryFileInputRef.current?.click()}
                        className="px-3 py-1.5 bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 rounded-lg text-xs font-medium flex items-center gap-1.5"
                      >
                        <FolderOpen className="w-3.5 h-3.5" />
                        <span>Add Local Photo</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Multi-Page Captured Queue (Drag-and-drop reorderable thumbnails) */}
          <div className="border-t border-slate-200 pt-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <h4 className="text-xs font-bold text-slate-800 uppercase tracking-wide">
                Captured Bill Pages in Browser RAM ({pages.length})
              </h4>
              {pages.length > 1 && (
                <span className="text-[11px] text-slate-500">
                  Drag cards or use arrows to reorder serial pages before OCR
                </span>
              )}
            </div>

            {pages.length === 0 ? (
              <div className="p-4 bg-slate-50 border border-dashed border-slate-300 rounded-xl text-center text-xs text-slate-500">
                No pages captured yet. Capture one or more bill pages above to review, crop, reorder, and extract serially.
              </div>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                {pages.map((p, idx) => (
                  <div
                    key={p.id}
                    draggable
                    onDragStart={() => {
                      dragPageIdxRef.current = idx;
                    }}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={() => handleReorderDrop(idx)}
                    className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-xs flex flex-col cursor-grab active:cursor-grabbing"
                  >
                    <div className="aspect-[3/4] bg-slate-100 relative overflow-hidden flex items-center justify-center">
                      <img
                        src={p.processedUrl}
                        alt={`Page ${idx + 1}`}
                        className="w-full h-full object-contain bg-white"
                      />
                      <span className="absolute top-1.5 left-1.5 px-2 py-0.5 rounded bg-slate-900/85 text-white font-mono text-[10px] font-bold flex items-center gap-1">
                        <GripVertical className="w-3 h-3 opacity-70" />
                        <span>Page {idx + 1}</span>
                      </span>
                    </div>
                    <div className="p-2 flex items-center justify-between gap-1 border-t border-slate-100 bg-slate-50">
                      <button
                        type="button"
                        onClick={() => {
                          setEditingPageId(p.id);
                          setRawEditUrl(p.rawUrl);
                          setCropCorners(p.corners);
                          setRotationDeg(p.rotationDeg);
                          setFilterMode(p.filterMode);
                          setEnhancedPreviewUrl('');
                          setShowEnhanced(false);
                        }}
                        className="text-[11px] font-semibold text-blue-700 hover:underline px-1"
                      >
                        Crop / Filter
                      </button>
                      <div className="flex items-center gap-0.5">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => movePage(idx, -1)}
                          aria-label="Move page earlier"
                          className="p-1 text-slate-500 hover:text-slate-900 disabled:opacity-30"
                        >
                          <ArrowUp className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === pages.length - 1}
                          onClick={() => movePage(idx, 1)}
                          aria-label="Move page later"
                          className="p-1 text-slate-500 hover:text-slate-900 disabled:opacity-30"
                        >
                          <ArrowDown className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeletePage(p.id)}
                          aria-label="Delete page"
                          className="p-1 text-red-600 hover:text-red-800"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Footer Actions */}
        <div className="px-4 sm:px-6 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-3 flex-wrap shrink-0">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleCancelAndClear}
              className="px-4 py-2 bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 rounded-lg text-xs font-semibold"
            >
              Cancel &amp; Clear
            </button>
            {sessionId && status !== 'disconnected' && status !== 'expired' && (
              <button
                type="button"
                onClick={() => void handleDisconnectMobile()}
                className="px-3.5 py-2 border border-red-300 bg-white hover:bg-red-50 text-red-700 rounded-lg text-xs font-semibold flex items-center gap-1.5"
              >
                <Power className="w-3.5 h-3.5" />
                <span>Disconnect Mobile</span>
              </button>
            )}
          </div>

          <button
            type="button"
            disabled={pages.length === 0}
            onClick={handleFinishAndExtract}
            className="px-5 py-2.5 bg-blue-700 hover:bg-blue-800 disabled:opacity-45 text-white rounded-xl text-xs sm:text-sm font-bold flex items-center gap-2 shadow-sm"
          >
            <Sparkles className="w-4 h-4" />
            <span>
              Extract &amp; Match Serially ({pages.length} Page{pages.length === 1 ? '' : 's'})
            </span>
          </button>
        </div>
      </div>
    </div>
  );
}
