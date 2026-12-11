import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Camera,
  CheckCircle2,
  Crop,
  Flashlight,
  FolderOpen,
  Loader2,
  Lock,
  Maximize,
  Power,
  RefreshCw,
  RotateCw,
  Send,
  ShieldCheck,
  Sliders,
  SwitchCamera,
  Trash2,
  UploadCloud,
  Wifi,
  WifiOff,
  XCircle,
  ZoomIn,
} from 'lucide-react';
import { getBrowserSupabaseClient } from '../lib/supabaseClient';
import { detectDeviceCapabilities } from '../utils/deviceDetection';
import {
  DEFAULT_QUAD,
  FULL_QUAD,
  QuadCorners,
  ScanFilterMode,
  detectDocumentQuad,
  warpPerspectiveAndEnhance,
} from '../utils/documentScanner';
import {
  createRealtimeSignallingChannel,
  sendBlobOverDataChannel,
  sendRealtimeSignal,
  type IceServerConfig,
} from '../utils/webrtcScanner';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';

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
  realtimeTopic?: string;
}

interface PendingPage {
  id: string;
  name: string;
  rawUrl: string;
  processedUrl: string;
  blob: Blob;
  corners: QuadCorners;
  rotationDeg: number;
  filterMode: ScanFilterMode;
}

type MobileStage =
  | 'auth'
  | 'code-entry'
  | 'pairing'
  | 'confirm-camera'
  | 'camera'
  | 'edit'
  | 'tray'
  | 'error'
  | 'disconnected';

const PRIVACY_NOTICE =
  'Your medical bill images are processed temporarily in your browser and are not uploaded to or stored on our server. Only extracted medical bill data is submitted for audit processing.';

function dataUrlToBlob(dataUrl: string): Blob {
  const parts = dataUrl.split(',');
  const mime = parts[0]?.match(/data:([^;]+)/)?.[1] || 'image/jpeg';
  const bin = atob(parts[1] || '');
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export function MobileScannerPage({ sessionId = '', token = '' }: MobileScannerPageProps) {
  const caps = React.useMemo(() => detectDeviceCapabilities(), []);
  const [stage, setStage] = useState<MobileStage>('pairing');
  const [supabaseEnabled, setSupabaseEnabled] = useState<boolean | null>(null);
  const [sbClient, setSbClient] = useState<SupabaseClient | null>(null);
  const accessTokenRef = useRef<string>('');
  const [signedInUsername, setSignedInUsername] = useState<string>('');

  // Login form state (when mobile browser is not authenticated yet)
  const [loginIdentifier, setLoginIdentifier] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState('');

  // Pairing state
  const [pairCodeInput, setPairCodeInput] = useState('');
  const [codeSubmitting, setCodeSubmitting] = useState(false);
  const [codeError, setCodeError] = useState('');
  const [errorMsg, setErrorMsg] = useState('');
  const [sessionInfo, setSessionInfo] = useState<PairedSessionInfo | null>(null);
  const activeSessionId = sessionInfo?.sessionId || sessionId || '';

  // WebRTC & Realtime Signalling state
  const [realtimeReady, setRealtimeReady] = useState(false);
  const [rtcState, setRtcState] = useState<'idle' | 'connecting' | 'live' | 'interrupted'>('idle');
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const dcRef = useRef<RTCDataChannel | null>(null);
  const channelRef = useRef<RealtimeChannel | null>(null);
  const iceServersRef = useRef<IceServerConfig[]>([
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  ]);

  // Camera state
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [facingMode, setFacingMode] = useState<'environment' | 'user'>('environment');
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [liveQuad, setLiveQuad] = useState<QuadCorners>(DEFAULT_QUAD);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);
  const [zoomRange, setZoomRange] = useState<{ min: number; max: number; step: number } | null>(
    null
  );
  const [zoomValue, setZoomValue] = useState(1);

  // Page tray & editor state (strictly in browser RAM)
  const [tray, setTray] = useState<PendingPage[]>([]);
  const [editingPageId, setEditingPageId] = useState<string | null>(null);
  const [rawEditUrl, setRawEditUrl] = useState('');
  const [cropCorners, setCropCorners] = useState<QuadCorners>(DEFAULT_QUAD);
  const [rotationDeg, setRotationDeg] = useState(0);
  const [filterMode, setFilterMode] = useState<ScanFilterMode>('color');
  const [showEnhanced, setShowEnhanced] = useState(false);
  const [enhancedPreviewUrl, setEnhancedPreviewUrl] = useState('');
  const [processingEdit, setProcessingEdit] = useState(false);
  const [sendingPages, setSendingPages] = useState(false);
  const [sendPercent, setSendPercent] = useState(0);
  const [sentCount, setSentCount] = useState(0);
  const cropBoxRef = useRef<HTMLDivElement | null>(null);
  const draggingCornerRef = useRef<number | null>(null);
  const objectUrlsRef = useRef<Set<string>>(new Set());
  const galleryInputRef = useRef<HTMLInputElement | null>(null);
  const nativeCameraInputRef = useRef<HTMLInputElement | null>(null);
  const captureFrameRef = useRef<() => void>(() => {});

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

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      for (const t of streamRef.current.getTracks()) {
        try {
          t.stop();
        } catch {
          // ignore
        }
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraReady(false);
    setTorchOn(false);
    setTorchSupported(false);
    setZoomRange(null);
  }, []);

  const cleanupPeerAndRealtime = useCallback(() => {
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
    if (channelRef.current) {
      if (sbClient) {
        void sbClient.removeChannel(channelRef.current);
      } else {
        void channelRef.current.unsubscribe();
      }
      channelRef.current = null;
    }
    setRealtimeReady(false);
    setRtcState('idle');
  }, [sbClient]);

  const purgeAllMemory = useCallback(() => {
    stopCamera();
    cleanupPeerAndRealtime();
    for (const url of objectUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    objectUrlsRef.current.clear();
    setTray([]);
    setRawEditUrl('');
    setEnhancedPreviewUrl('');
  }, [stopCamera, cleanupPeerAndRealtime]);

  useEffect(() => {
    const onUnload = () => purgeAllMemory();
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('beforeunload', onUnload);
      purgeAllMemory();
    };
  }, [purgeAllMemory]);

  const authedApiFetch = useCallback(async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers || {});
    if (accessTokenRef.current) {
      headers.set('Authorization', `Bearer ${accessTokenRef.current}`);
    }
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return fetch(url, { ...init, headers });
  }, []);

  const updateServerSessionStatus = useCallback(
    async (
      status:
        | 'connecting'
        | 'camera_permission_required'
        | 'connected'
        | 'live_streaming'
        | 'interrupted'
        | 'reconnecting'
    ) => {
      if (!activeSessionId) return;
      try {
        await authedApiFetch(`/api/mobile-scan/sessions/${encodeURIComponent(activeSessionId)}/status`, {
          method: 'POST',
          body: JSON.stringify({ status, mobileDeviceLabel: caps.deviceLabel }),
        });
      } catch {
        // non-fatal status ping
      }
    },
    [activeSessionId, authedApiFetch, caps.deviceLabel]
  );

  // Pair via QR token or 6-digit code
  const performPair = useCallback(
    async (params: { sid?: string; tok?: string; code?: string }) => {
      setStage('pairing');
      setCodeError('');
      setErrorMsg('');
      try {
        const resp = await authedApiFetch('/api/mobile-scan/pair', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: params.sid,
            token: params.tok,
            pairCode: params.code,
            deviceLabel: caps.deviceLabel,
          }),
        });
        const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          sessionInfo?: PairedSessionInfo;
          realtimeTopic?: string;
          iceServers?: IceServerConfig[];
          error?: string;
        }>(resp);
        const data = parsedData ?? {};

        if (resp.status === 401) {
          setStage('auth');
          return;
        }
        if (!resp.ok || !isJson || !data.sessionInfo) {
          const msg = extractSafeApiError(
            resp,
            data,
            rawText,
            'Unable to pair with desktop audit session.'
          );
          if (params.code) {
            setCodeError(msg);
            setStage('code-entry');
          } else {
            setErrorMsg(msg);
            setStage('error');
          }
          return;
        }

        if (Array.isArray(data.iceServers) && data.iceServers.length > 0) {
          iceServersRef.current = data.iceServers;
        }
        setSessionInfo({
          ...data.sessionInfo,
          realtimeTopic: data.realtimeTopic || data.sessionInfo.realtimeTopic,
        });
        setStage('confirm-camera');
      } catch {
        const msg = 'Network error while pairing with desktop browser.';
        if (params.code) {
          setCodeError(msg);
          setStage('code-entry');
        } else {
          setErrorMsg(msg);
          setStage('error');
        }
      }
    },
    [authedApiFetch, caps.deviceLabel]
  );

  // 1. Bootstrap backend Supabase status & verify mobile user auth before pairing
  useEffect(() => {
    let active = true;
    const init = async () => {
      try {
        const resp = await fetch('/api/supabase/status');
        const { data: parsedStatus, isJson } = await safeParseJsonResponse<{
          enabled?: boolean;
          url?: string;
          anonKey?: string;
        }>(resp);
        const status = parsedStatus ?? {};
        if (!active) return;

        const isSb = Boolean(resp.ok && isJson && status.enabled);
        setSupabaseEnabled(isSb);

        if (isSb) {
          const client = getBrowserSupabaseClient(status.url, status.anonKey);
          setSbClient(client);
          if (client) {
            const { data } = await client.auth.getSession();
            const tok = data?.session?.access_token || '';
            if (!tok) {
              setStage('auth');
              return;
            }
            accessTokenRef.current = tok;
            setSignedInUsername(data?.session?.user?.email || 'Authenticated User');
          } else {
            setStage('auth');
            return;
          }
        }

        if (sessionId && token) {
          await performPair({ sid: sessionId, tok: token });
        } else {
          setStage('code-entry');
        }
      } catch {
        if (!active) return;
        setSupabaseEnabled(false);
        if (sessionId && token) {
          await performPair({ sid: sessionId, tok: token });
        } else {
          setStage('code-entry');
        }
      }
    };

    void init();
    return () => {
      active = false;
    };
  }, [sessionId, token, performPair]);

  const handleMobileLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loginIdentifier.trim() || !loginPassword) {
      setLoginError('Enter your username or email and password.');
      return;
    }
    setLoginBusy(true);
    setLoginError('');
    try {
      const resp = await fetch('/api/supabase/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identifier: loginIdentifier.trim(),
          password: loginPassword,
          device: caps.deviceLabel,
          loginMode: 'mobile_scanner',
        }),
      });
      const { data: parsedData, rawText, isJson } = await safeParseJsonResponse<{
        accessToken?: string;
        refreshToken?: string;
        user?: { username?: string; fullName?: string; status?: string; role?: string };
        error?: string;
      }>(resp);
      const data = parsedData ?? {};
      if (!resp.ok || !isJson || !data.accessToken || !data.user) {
        setLoginError(extractSafeApiError(resp, data, rawText, 'Invalid credentials.'));
        return;
      }
      if (data.user.role === 'writer') {
        setLoginError(
          'Access Denied. You are not authorized to log in through this portal. Please use the appropriate login page.'
        );
        return;
      }
      if (data.user.status && data.user.status !== 'active') {
        setLoginError('Your account is not active.');
        return;
      }

      accessTokenRef.current = data.accessToken;
      setSignedInUsername(data.user.fullName || data.user.username || 'User');
      if (sbClient && data.refreshToken) {
        await sbClient.auth
          .setSession({
            access_token: data.accessToken,
            refresh_token: data.refreshToken,
          })
          .catch(() => {});
      }

      if (sessionId && token) {
        await performPair({ sid: sessionId, tok: token });
      } else {
        setStage('code-entry');
      }
    } catch {
      setLoginError('Unable to reach authentication server.');
    } finally {
      setLoginBusy(false);
    }
  };

  const handlePairWithCode = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = pairCodeInput.replace(/\D/g, '');
    if (clean.length !== 6) {
      setCodeError('Enter the 6-digit pairing code shown on your computer.');
      return;
    }
    setCodeSubmitting(true);
    try {
      await performPair({ code: clean });
    } finally {
      setCodeSubmitting(false);
    }
  };

  // Start rear camera + stream live WebRTC track & RTCDataChannel to desktop
  const connectCameraAndWebRtc = useCallback(async () => {
    setCameraError(null);
    setCameraReady(false);
    stopCamera();

    if (!caps.isSecureContext) {
      setCameraError('Live camera requires HTTPS. Please use the HTTPS URL or capture via Device Camera below.');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraError('Camera API unsupported here. Use Capture via Device Camera or Gallery below.');
      return;
    }

    await updateServerSessionStatus('camera_permission_required');

    const constraintsList: MediaStreamConstraints[] = [
      {
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      },
      { video: { facingMode }, audio: false },
      { video: true, audio: false },
    ];

    let stream: MediaStream | null = null;
    let lastErr: unknown = null;
    for (const c of constraintsList) {
      try {
        stream = await navigator.mediaDevices.getUserMedia(c);
        break;
      } catch (err) {
        lastErr = err;
      }
    }

    if (!stream) {
      const msg = lastErr instanceof Error ? lastErr.message : '';
      setCameraError(
        /permission|denied|notallowed/i.test(msg)
          ? 'Camera permission denied. Allow camera access in your browser settings or upload from Gallery.'
          : 'Unable to access phone camera. You can still upload from Gallery or native Camera below.'
      );
      return;
    }

    streamRef.current = stream;
    const track = stream.getVideoTracks()[0];
    if (track && typeof track.getCapabilities === 'function') {
      try {
        const trackCaps = track.getCapabilities() as MediaTrackCapabilities & {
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
        // optional capabilities
      }
    }

    if (videoRef.current) {
      videoRef.current.srcObject = stream;
      try {
        await videoRef.current.play();
      } catch {
        // autoPlay handles iOS Safari
      }
      setCameraReady(true);
    }

    // Start WebRTC connection to desktop if Supabase Realtime signalling is active
    if (sbClient && sessionInfo) {
      const topic = sessionInfo.realtimeTopic || `camera-scan:${sessionInfo.sessionId}`;
      setRtcState('connecting');

      if (pcRef.current) {
        // Replace track if camera was switched front/rear
        const sender = pcRef.current.getSenders().find((s) => s.track?.kind === 'video');
        if (sender && track) {
          await sender.replaceTrack(track).catch(() => {});
          return;
        }
      }

      const pc = new RTCPeerConnection({
        iceServers: iceServersRef.current,
        iceCandidatePoolSize: 4,
      });
      pcRef.current = pc;

      for (const t of stream.getTracks()) {
        pc.addTrack(t, stream);
      }

      const dc = pc.createDataChannel('cghs-scan-p2p', { ordered: true });
      dc.binaryType = 'arraybuffer';
      dcRef.current = dc;
      dc.onmessage = (ev) => {
        if (typeof ev.data === 'string') {
          try {
            const msg = JSON.parse(ev.data) as { kind?: string };
            if (msg.kind === 'capture-request') {
              captureFrameRef.current();
            }
          } catch {
            // ignore
          }
        }
      };

      pc.onicecandidate = (ev) => {
        if (ev.candidate) {
          void sendRealtimeSignal(channelRef.current, {
            kind: 'ice',
            candidate: ev.candidate.toJSON(),
          });
        }
      };

      pc.onconnectionstatechange = () => {
        if (pc.connectionState === 'connected') {
          setRtcState('live');
          void updateServerSessionStatus('live_streaming');
        } else if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
          setRtcState('interrupted');
          void updateServerSessionStatus('interrupted');
        }
      };

      const channel =
        channelRef.current ||
        createRealtimeSignallingChannel(
          sbClient,
          topic,
          async (payload) => {
            if (payload.kind === 'answer' && pcRef.current) {
              await pcRef.current
                .setRemoteDescription(new RTCSessionDescription(payload.sdp))
                .catch(() => {});
            } else if (payload.kind === 'ice' && pcRef.current) {
              await pcRef.current
                .addIceCandidate(new RTCIceCandidate(payload.candidate))
                .catch(() => {});
            } else if (payload.kind === 'capture-request') {
              captureFrameRef.current();
            } else if (payload.kind === 'terminate') {
              purgeAllMemory();
              setStage('disconnected');
            }
          },
          async (ok) => {
            setRealtimeReady(ok);
            if (ok && pcRef.current) {
              await sendRealtimeSignal(channel, { kind: 'ready', deviceLabel: caps.deviceLabel });
              const offer = await pcRef.current.createOffer();
              await pcRef.current.setLocalDescription(offer);
              await sendRealtimeSignal(channel, { kind: 'offer', sdp: offer });
              await sendRealtimeSignal(channel, {
                kind: 'status',
                status: 'live_streaming',
                deviceLabel: caps.deviceLabel,
              });
              await updateServerSessionStatus('live_streaming');
            }
          }
        );
      channelRef.current = channel;
    }
  }, [
    stopCamera,
    caps.isSecureContext,
    caps.deviceLabel,
    facingMode,
    sbClient,
    sessionInfo,
    updateServerSessionStatus,
    purgeAllMemory,
  ]);

  const captureFrameFromLiveVideo = useCallback(() => {
    const v = videoRef.current;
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
        const page: PendingPage = {
          id: `mob-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: `Mobile_Page_${tray.length + 1}.jpg`,
          rawUrl: url,
          processedUrl: url,
          blob,
          corners: detected,
          rotationDeg: 0,
          filterMode: 'color',
        };
        setTray((prev) => [...prev, page]);
        setEditingPageId(page.id);
        setRawEditUrl(url);
        setCropCorners(detected);
        setRotationDeg(0);
        setFilterMode('color');
        setEnhancedPreviewUrl('');
        setShowEnhanced(false);
        setStage('edit');
      },
      'image/jpeg',
      0.92
    );
  }, [tray.length]);

  captureFrameRef.current = captureFrameFromLiveVideo;

  // Keep camera stream running during camera / edit / tray stages for uninterrupted WebRTC
  useEffect(() => {
    if (stage === 'camera' && !streamRef.current) {
      void connectCameraAndWebRtc();
    }
  }, [stage, connectCameraAndWebRtc]);

  // Switch front/rear camera cleanly
  useEffect(() => {
    if (stage === 'camera' && streamRef.current) {
      void connectCameraAndWebRtc();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [facingMode]);

  // Document edge quad overlay interval
  useEffect(() => {
    if (stage !== 'camera' || !cameraReady) return;
    const timer = setInterval(() => {
      const v = videoRef.current;
      if (!v || v.readyState < 2) return;
      try {
        setLiveQuad(detectDocumentQuad(v));
      } catch {
        // ignore
      }
    }, 600);
    return () => clearInterval(timer);
  }, [stage, cameraReady]);

  const handleToggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || !torchSupported) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchOn(next);
    } catch {
      // ignore
    }
  };

  const handleZoomChange = async (val: number) => {
    setZoomValue(val);
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    try {
      await track.applyConstraints({
        advanced: [{ zoom: val } as MediaTrackConstraintSet],
      });
    } catch {
      // ignore
    }
  };

  const handleFallbackFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const filesArr = Array.from(fileList).filter((f) => f.type.startsWith('image/'));
    if (filesArr.length === 0) return;

    const added: PendingPage[] = [];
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
        id: `mob-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
        name: `Mobile_Page_${tray.length + i + 1}.jpg`,
        rawUrl: url,
        processedUrl: url,
        blob: f,
        corners: detected,
        rotationDeg: 0,
        filterMode: 'color',
      });
    }
    setTray((prev) => [...prev, ...added]);
    if (added.length === 1) {
      const only = added[0];
      setEditingPageId(only.id);
      setRawEditUrl(only.rawUrl);
      setCropCorners(only.corners);
      setRotationDeg(0);
      setFilterMode('color');
      setEnhancedPreviewUrl('');
      setShowEnhanced(false);
      setStage('edit');
    } else {
      setStage('tray');
    }
  };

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

  const handleSaveEdit = async () => {
    if (!editingPageId || !rawEditUrl) return;
    setProcessingEdit(true);
    try {
      const res = await warpPerspectiveAndEnhance(rawEditUrl, cropCorners, rotationDeg, filterMode);
      const blob = dataUrlToBlob(res.dataUrl);
      const nextUrl = trackUrl(URL.createObjectURL(blob));
      setTray((prev) =>
        prev.map((p) => {
          if (p.id !== editingPageId) return p;
          if (p.processedUrl !== p.rawUrl) revokeUrl(p.processedUrl);
          return {
            ...p,
            processedUrl: nextUrl,
            blob,
            corners: cropCorners,
            rotationDeg,
            filterMode,
          };
        })
      );
      setEditingPageId(null);
      setEnhancedPreviewUrl('');
      setShowEnhanced(false);
      setStage('tray');
    } finally {
      setProcessingEdit(false);
    }
  };

  const moveTrayPage = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    setTray((prev) => {
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const handleSendPagesP2P = async () => {
    if (tray.length === 0) return;
    const dc = dcRef.current;
    if (!dc || dc.readyState !== 'open') {
      setErrorMsg(
        'Peer-to-peer WebRTC DataChannel to desktop is not open yet. Ensure your computer still has the QR Live Stream modal open.'
      );
      return;
    }

    setSendingPages(true);
    setSendPercent(5);
    setErrorMsg('');

    try {
      for (let i = 0; i < tray.length; i++) {
        const page = tray[i];
        await sendBlobOverDataChannel(
          dc,
          page.blob,
          { name: page.name, mimeType: page.blob.type || 'image/jpeg', pageOrder: i + 1 },
          (pct) => {
            const overall = Math.round(((i + pct / 100) / tray.length) * 100);
            setSendPercent(overall);
          }
        );
      }

      // Immediately clear transferred blobs & object URLs from mobile browser memory
      for (const p of tray) {
        revokeUrl(p.rawUrl);
        if (p.processedUrl !== p.rawUrl) revokeUrl(p.processedUrl);
      }
      setSentCount((c) => c + tray.length);
      setTray([]);
      setSendPercent(100);
      setStage('camera');
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to transfer images via P2P.');
    } finally {
      setSendingPages(false);
    }
  };

  const handleDisconnect = async () => {
    if (channelRef.current) {
      await sendRealtimeSignal(channelRef.current, { kind: 'terminate', reason: 'Mobile disconnected' });
    }
    if (activeSessionId) {
      try {
        await authedApiFetch(
          `/api/mobile-scan/sessions/${encodeURIComponent(activeSessionId)}/disconnect`,
          { method: 'POST' }
        );
      } catch {
        // ignore network error on disconnect
      }
    }
    purgeAllMemory();
    setStage('disconnected');
  };

  return (
    <div className="min-h-screen bg-slate-950 text-white flex flex-col">
      {/* Compact Header */}
      <header className="px-4 py-3 bg-slate-900 border-b border-slate-800 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-8 h-8 rounded-lg bg-blue-700 flex items-center justify-center shrink-0">
            <Camera className="w-4 h-4 text-white" />
          </div>
          <div className="min-w-0">
            <div className="font-display font-bold text-sm truncate">CGHS Mobile Camera</div>
            <div className="text-[11px] text-slate-400 truncate">
              {sessionInfo
                ? `${sessionInfo.ownerFullName}${sessionInfo.billRef ? ` · ${sessionInfo.billRef}` : ''}`
                : signedInUsername || 'Secure P2P Camera Pairing'}
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {stage !== 'auth' && stage !== 'pairing' && stage !== 'disconnected' && stage !== 'error' && (
            <>
              <span
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium ${
                  rtcState === 'live'
                    ? 'bg-emerald-900/70 text-emerald-300 border border-emerald-700/60'
                    : realtimeReady
                      ? 'bg-blue-900/60 text-blue-300 border border-blue-700/60'
                      : 'bg-slate-800 text-slate-300 border border-slate-700'
                }`}
              >
                {rtcState === 'live' || realtimeReady ? (
                  <Wifi className="w-3 h-3" />
                ) : (
                  <WifiOff className="w-3 h-3" />
                )}
                <span>
                  {rtcState === 'live' ? 'Live P2P' : realtimeReady ? 'Paired' : 'Connecting'}
                </span>
              </span>
              <button
                type="button"
                onClick={() => void handleDisconnect()}
                title="Disconnect Mobile Camera"
                className="p-1.5 bg-slate-800 hover:bg-red-700 text-slate-200 rounded-lg"
              >
                <Power className="w-4 h-4" />
              </button>
            </>
          )}
        </div>
      </header>

      {/* Hidden Fallback Inputs */}
      <input
        ref={galleryInputRef}
        type="file"
        accept="image/jpeg,image/png,.jpg,.jpeg,.png"
        multiple
        className="hidden"
        onChange={(e) => {
          void handleFallbackFiles(e.target.files);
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
          void handleFallbackFiles(e.target.files);
          e.target.value = '';
        }}
      />

      <main className="flex-1 flex flex-col">
        {/* STAGE 1: AUTHENTICATION GATE */}
        {stage === 'auth' && (
          <div className="flex-1 flex items-center justify-center p-5">
            <form
              onSubmit={handleMobileLogin}
              className="w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4 shadow-xl"
            >
              <div className="text-center space-y-1.5">
                <div className="w-12 h-12 rounded-xl bg-blue-700/30 border border-blue-600/50 flex items-center justify-center mx-auto">
                  <Lock className="w-6 h-6 text-blue-400" />
                </div>
                <h2 className="font-display font-bold text-lg">Sign In to Authorize Camera</h2>
                <p className="text-xs text-slate-400">
                  Sign in with your portal account to authorize joining your desktop audit session.
                </p>
              </div>
              <div className="space-y-2.5">
                <input
                  type="text"
                  value={loginIdentifier}
                  onChange={(e) => setLoginIdentifier(e.target.value)}
                  placeholder="Username or Email"
                  className="w-full px-3.5 py-2.5 bg-slate-950 border border-slate-700 rounded-xl text-sm text-white outline-none focus:ring-2 focus:ring-blue-500"
                />
                <input
                  type="password"
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  placeholder="Password"
                  className="w-full px-3.5 py-2.5 bg-slate-950 border border-slate-700 rounded-xl text-sm text-white outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
              {loginError && (
                <div className="p-2.5 bg-red-950 border border-red-800 rounded-lg text-xs text-red-200">
                  {loginError}
                </div>
              )}
              <button
                type="submit"
                disabled={loginBusy}
                className="w-full py-3 px-4 bg-blue-600 hover:bg-blue-500 disabled:opacity-50 text-white rounded-xl text-sm font-semibold flex items-center justify-center gap-2"
              >
                {loginBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <ShieldCheck className="w-4 h-4" />}
                <span>{loginBusy ? 'Signing In...' : 'Sign In & Continue'}</span>
              </button>
            </form>
          </div>
        )}

        {/* STAGE 2: 6-DIGIT PAIRING CODE ENTRY */}
        {stage === 'code-entry' && (
          <div className="flex-1 flex items-center justify-center p-5">
            <form
              onSubmit={handlePairWithCode}
              className="w-full max-w-sm bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4 shadow-xl"
            >
              <div className="text-center space-y-1.5">
                <div className="w-12 h-12 rounded-xl bg-blue-700/30 border border-blue-600/50 flex items-center justify-center mx-auto">
                  <ShieldCheck className="w-6 h-6 text-blue-400" />
                </div>
                <h2 className="font-display font-bold text-lg">Pair Mobile Camera</h2>
                <p className="text-xs text-slate-400">
                  Enter the 6-digit pairing code shown on your desktop Medical Bill Input scanner popup.
                </p>
              </div>
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                value={pairCodeInput}
                onChange={(e) => setPairCodeInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="6-Digit Code"
                className="w-full px-4 py-3 text-center text-xl font-mono font-bold tracking-[0.3em] bg-slate-950 border border-slate-700 rounded-xl text-white outline-none focus:ring-2 focus:ring-blue-500"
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
                {codeSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <span>Pair With Desktop</span>}
              </button>
            </form>
          </div>
        )}

        {/* STAGE 3: PAIRING LOADER */}
        {stage === 'pairing' && (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-3">
            <Loader2 className="w-10 h-10 text-blue-500 animate-spin" />
            <div className="font-semibold text-base">Verifying Single-Use Pairing Session...</div>
            <p className="text-xs text-slate-400 max-w-xs">
              Validating cryptographic QR token &amp; checking session authorization.
            </p>
          </div>
        )}

        {/* STAGE 4: EXPLICIT USER CONFIRMATION BEFORE CAMERA ACTIVATION */}
        {stage === 'confirm-camera' && (
          <div className="flex-1 flex items-center justify-center p-5">
            <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-6 space-y-4 shadow-xl">
              <div className="flex items-center gap-3">
                <div className="w-11 h-11 rounded-xl bg-emerald-900/50 border border-emerald-700 flex items-center justify-center shrink-0">
                  <CheckCircle2 className="w-6 h-6 text-emerald-400" />
                </div>
                <div>
                  <h2 className="font-display font-bold text-base">Session Paired Successfully</h2>
                  <p className="text-xs text-slate-400">
                    Desktop User: <strong className="text-slate-200">{sessionInfo?.ownerFullName}</strong>
                    {sessionInfo?.billRef ? ` · Bill ${sessionInfo.billRef}` : ''}
                  </p>
                </div>
              </div>

              <div className="p-3 rounded-xl bg-emerald-950/60 border border-emerald-800/70 text-xs text-emerald-200 leading-relaxed flex items-start gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                <span>{PRIVACY_NOTICE}</span>
              </div>

              <p className="text-xs text-slate-300 leading-relaxed">
                Tap below to activate your phone camera and stream securely peer-to-peer to your desktop browser. No photos are stored on any server.
              </p>

              <div className="space-y-2 pt-1">
                <button
                  type="button"
                  onClick={() => setStage('camera')}
                  className="w-full py-3.5 px-4 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-sm font-bold flex items-center justify-center gap-2 shadow-lg"
                >
                  <Camera className="w-5 h-5" />
                  <span>Confirm &amp; Connect Camera</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleDisconnect()}
                  className="w-full py-2.5 px-4 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-semibold"
                >
                  Cancel &amp; Disconnect
                </button>
              </div>
            </div>
          </div>
        )}

        {/* STAGE 5: LIVE MOBILE CAMERA + WEBRTC STREAM */}
        {stage === 'camera' && (
          <div className="flex-1 flex flex-col justify-between bg-black">
            {sentCount > 0 && (
              <div className="px-4 py-2 bg-emerald-950 border-b border-emerald-800 text-xs text-emerald-200 flex items-center justify-between">
                <span>Sent {sentCount} page(s) directly to desktop browser RAM.</span>
                <span className="text-emerald-400 font-semibold">Mobile memory cleared</span>
              </div>
            )}
            <div className="relative flex-1 flex items-center justify-center overflow-hidden min-h-[320px]">
              {cameraError ? (
                <div className="p-6 max-w-sm text-center space-y-3">
                  <AlertTriangle className="w-10 h-10 text-amber-400 mx-auto" />
                  <div className="text-sm font-semibold">Camera Unavailable</div>
                  <p className="text-xs text-slate-300">{cameraError}</p>
                  <div className="flex flex-col gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => nativeCameraInputRef.current?.click()}
                      className="w-full py-3 px-4 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-semibold"
                    >
                      Take Photo with Device Camera
                    </button>
                    <button
                      type="button"
                      onClick={() => galleryInputRef.current?.click()}
                      className="w-full py-2.5 px-4 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-semibold"
                    >
                      Choose Photo from Gallery
                    </button>
                    <button
                      type="button"
                      onClick={() => void connectCameraAndWebRtc()}
                      className="w-full py-2 px-4 bg-slate-800 text-slate-300 rounded-xl text-xs flex items-center justify-center gap-1"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      <span>Retry Camera</span>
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
                    className="w-full h-full max-h-[68vh] object-contain"
                  />
                  {cameraReady && (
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
                  )}
                  <div className="absolute top-3 left-3 right-3 flex items-center justify-between gap-2">
                    <span className="px-2.5 py-1 rounded-full bg-slate-900/80 border border-slate-700 text-[11px] font-medium text-emerald-300 flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                      <span>{rtcState === 'live' ? 'Live Streaming to PC' : 'Camera Ready'}</span>
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          setFacingMode((m) => (m === 'environment' ? 'user' : 'environment'))
                        }
                        aria-label="Switch front or rear camera"
                        className="p-2 rounded-full bg-slate-900/80 border border-slate-700 text-white"
                      >
                        <SwitchCamera className="w-4 h-4" />
                      </button>
                      {torchSupported && (
                        <button
                          type="button"
                          onClick={() => void handleToggleTorch()}
                          aria-label="Toggle flash"
                          className={`p-2 rounded-full border ${
                            torchOn
                              ? 'bg-amber-500 border-amber-400 text-slate-950'
                              : 'bg-slate-900/80 border-slate-700 text-white'
                          }`}
                        >
                          <Flashlight className="w-4 h-4" />
                        </button>
                      )}
                    </div>
                  </div>
                  {zoomRange && (
                    <div className="absolute bottom-3 left-4 right-4 flex items-center gap-2 bg-slate-900/75 px-3 py-1.5 rounded-full">
                      <ZoomIn className="w-3.5 h-3.5 text-slate-300 shrink-0" />
                      <input
                        type="range"
                        min={zoomRange.min}
                        max={zoomRange.max}
                        step={zoomRange.step}
                        value={zoomValue}
                        onChange={(e) => void handleZoomChange(parseFloat(e.target.value))}
                        className="flex-1 accent-blue-500"
                      />
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="p-4 bg-slate-900 border-t border-slate-800 flex items-center justify-between gap-2.5">
              <button
                type="button"
                onClick={() => galleryInputRef.current?.click()}
                className="flex flex-col items-center justify-center gap-1 px-3 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-medium min-w-[74px]"
              >
                <FolderOpen className="w-4 h-4 text-blue-400" />
                <span>Gallery</span>
              </button>
              <button
                type="button"
                disabled={!cameraReady}
                onClick={captureFrameFromLiveVideo}
                className="flex-1 max-w-[200px] py-3.5 px-4 rounded-2xl bg-blue-600 hover:bg-blue-500 disabled:opacity-40 text-white font-semibold text-sm flex items-center justify-center gap-2 shadow-lg"
              >
                <Camera className="w-5 h-5" />
                <span>Capture Page</span>
              </button>
              <button
                type="button"
                disabled={tray.length === 0}
                onClick={() => setStage('tray')}
                className="flex flex-col items-center justify-center gap-1 px-3 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-600 disabled:opacity-40 text-white text-[11px] font-semibold min-w-[74px]"
              >
                <CheckCircle2 className="w-4 h-4" />
                <span>Send ({tray.length})</span>
              </button>
            </div>
          </div>
        )}

        {/* STAGE 6: CROP / ROTATE / ENHANCE EDITOR */}
        {stage === 'edit' && (
          <div className="flex-1 flex flex-col justify-between bg-slate-950">
            <div className="px-4 py-2.5 bg-slate-900 border-b border-slate-800 flex items-center justify-between gap-2 flex-wrap">
              <span className="text-xs font-semibold text-slate-200 flex items-center gap-1.5">
                <Crop className="w-4 h-4 text-emerald-400" />
                <span>{showEnhanced ? 'Enhanced Preview' : 'Drag 4 Corners to Crop'}</span>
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
                      className="px-2.5 py-1 bg-slate-800 rounded text-[11px] text-emerald-300"
                    >
                      Auto
                    </button>
                    <button
                      type="button"
                      onClick={() => setCropCorners(FULL_QUAD)}
                      className="px-2.5 py-1 bg-slate-800 rounded text-[11px] text-slate-300 flex items-center gap-1"
                    >
                      <Maximize className="w-3 h-3" />
                      <span>Full</span>
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setRotationDeg((r) => (r + 90) % 360)}
                  className="px-2.5 py-1 bg-slate-800 rounded text-[11px] text-slate-200 flex items-center gap-1"
                >
                  <RotateCw className="w-3 h-3" />
                  <span>Rotate</span>
                </button>
              </div>
            </div>

            <div className="flex-1 flex items-center justify-center p-3 bg-black overflow-hidden">
              {showEnhanced ? (
                processingEdit ? (
                  <Loader2 className="w-8 h-8 animate-spin text-blue-400" />
                ) : (
                  <img
                    src={enhancedPreviewUrl}
                    alt="Enhanced preview"
                    className="max-h-[58vh] max-w-full rounded bg-white object-contain"
                  />
                )
              ) : (
                <div
                  ref={cropBoxRef}
                  onPointerMove={(e) => updateCornerFromPointer(e.clientX, e.clientY)}
                  onPointerUp={() => {
                    draggingCornerRef.current = null;
                  }}
                  className="relative inline-block max-w-full max-h-[58vh] touch-none select-none"
                >
                  <img
                    src={rawEditUrl}
                    alt="Crop workspace"
                    draggable={false}
                    className="max-h-[58vh] max-w-full block rounded"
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
                      key={`mob-pt-${idx}`}
                      type="button"
                      aria-label={`Handle ${idx + 1}`}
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
                      className="absolute -translate-x-1/2 -translate-y-1/2 w-7 h-7 rounded-full bg-emerald-500 border-2 border-white shadow-lg touch-none"
                    />
                  ))}
                </div>
              )}
            </div>

            <div className="p-4 bg-slate-900 border-t border-slate-800 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-slate-400 flex items-center gap-1">
                  <Sliders className="w-3.5 h-3.5" />
                  <span>Filter:</span>
                </span>
                <div className="flex items-center gap-1.5">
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
                      onClick={() => setFilterMode(m.id)}
                      className={`px-2.5 py-1 rounded-lg text-xs font-medium ${
                        filterMode === m.id ? 'bg-blue-600 text-white' : 'bg-slate-800 text-slate-300'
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
                  onClick={() => {
                    setTray((prev) => prev.filter((p) => p.id !== editingPageId));
                    setEditingPageId(null);
                    setStage('camera');
                  }}
                  className="py-2.5 px-3 bg-slate-800 text-slate-200 rounded-xl text-xs font-semibold"
                >
                  Retake
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    if (showEnhanced) {
                      setShowEnhanced(false);
                    } else {
                      setProcessingEdit(true);
                      try {
                        const res = await warpPerspectiveAndEnhance(
                          rawEditUrl,
                          cropCorners,
                          rotationDeg,
                          filterMode
                        );
                        setEnhancedPreviewUrl(res.dataUrl);
                        setShowEnhanced(true);
                      } finally {
                        setProcessingEdit(false);
                      }
                    }
                  }}
                  className="py-2.5 px-3 bg-slate-800 text-blue-300 border border-slate-700 rounded-xl text-xs font-semibold"
                >
                  {showEnhanced ? 'Edit Crop' : 'Preview'}
                </button>
                <button
                  type="button"
                  disabled={processingEdit}
                  onClick={() => void handleSaveEdit()}
                  className="py-2.5 px-3 bg-emerald-600 text-white rounded-xl text-xs font-semibold"
                >
                  {processingEdit ? 'Working...' : 'Keep Page'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* STAGE 7: MULTI-PAGE REVIEW & P2P TRANSFER */}
        {stage === 'tray' && (
          <div className="flex-1 flex flex-col justify-between p-4 gap-4 max-w-xl w-full mx-auto">
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="font-display font-bold text-base">
                  Pages Ready for Desktop ({tray.length})
                </h2>
                <span className="text-[11px] text-emerald-300">Direct WebRTC P2P</span>
              </div>

              <div className="grid grid-cols-2 gap-3">
                {tray.map((item, idx) => (
                  <div
                    key={item.id}
                    className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden flex flex-col"
                  >
                    <div className="aspect-[3/4] bg-slate-950 relative flex items-center justify-center">
                      <img
                        src={item.processedUrl}
                        alt={item.name}
                        className="w-full h-full object-contain bg-white"
                      />
                      <span className="absolute top-2 left-2 px-2 py-0.5 rounded bg-slate-900/85 text-[11px] font-mono font-semibold text-white">
                        Page {idx + 1}
                      </span>
                    </div>
                    <div className="p-2 flex items-center justify-between gap-1 border-t border-slate-800">
                      <button
                        type="button"
                        onClick={() => {
                          setEditingPageId(item.id);
                          setRawEditUrl(item.rawUrl);
                          setCropCorners(item.corners);
                          setRotationDeg(item.rotationDeg);
                          setFilterMode(item.filterMode);
                          setShowEnhanced(false);
                          setStage('edit');
                        }}
                        className="text-[11px] text-blue-400 hover:underline px-1"
                      >
                        Crop
                      </button>
                      <div className="flex items-center gap-0.5">
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => moveTrayPage(idx, -1)}
                          className="p-1 text-slate-400 disabled:opacity-30"
                        >
                          <ArrowUp className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === tray.length - 1}
                          onClick={() => moveTrayPage(idx, 1)}
                          className="p-1 text-slate-400 disabled:opacity-30"
                        >
                          <ArrowDown className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            revokeUrl(item.rawUrl);
                            if (item.processedUrl !== item.rawUrl) revokeUrl(item.processedUrl);
                            setTray((prev) => prev.filter((p) => p.id !== item.id));
                          }}
                          className="p-1 text-red-400"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              {errorMsg && (
                <div className="p-3 bg-red-950 border border-red-800 rounded-xl text-xs text-red-200">
                  {errorMsg}
                </div>
              )}

              {sendingPages && (
                <div className="p-3 bg-slate-900 border border-slate-800 rounded-xl space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-blue-300">Streaming directly to PC browser...</span>
                    <span className="font-mono">{sendPercent}%</span>
                  </div>
                  <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                    <div className="h-full bg-blue-500" style={{ width: `${sendPercent}%` }} />
                  </div>
                </div>
              )}
            </div>

            <div className="space-y-2.5">
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  disabled={sendingPages}
                  onClick={() => setStage('camera')}
                  className="py-3 px-3 bg-slate-800 text-white rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5"
                >
                  <Camera className="w-4 h-4" />
                  <span>Add Page</span>
                </button>
                <button
                  type="button"
                  disabled={sendingPages}
                  onClick={() => galleryInputRef.current?.click()}
                  className="py-3 px-3 bg-slate-800 text-slate-200 rounded-xl text-xs font-semibold flex items-center justify-center gap-1.5"
                >
                  <FolderOpen className="w-4 h-4 text-blue-400" />
                  <span>Gallery</span>
                </button>
              </div>
              <button
                type="button"
                disabled={tray.length === 0 || sendingPages}
                onClick={() => void handleSendPagesP2P()}
                className="w-full py-3.5 px-4 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-45 text-white rounded-xl text-sm font-bold flex items-center justify-center gap-2 shadow-lg"
              >
                {sendingPages ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin" />
                    <span>Sending P2P ({sendPercent}%)...</span>
                  </>
                ) : (
                  <>
                    <Send className="w-4 h-4" />
                    <span>Send {tray.length} Page(s) to Desktop Browser</span>
                  </>
                )}
              </button>
            </div>
          </div>
        )}

        {/* STAGE 8: ERROR */}
        {stage === 'error' && (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-4">
            <div className="w-14 h-14 rounded-full bg-red-950 border border-red-800 flex items-center justify-center">
              <XCircle className="w-8 h-8 text-red-400" />
            </div>
            <div className="font-display font-bold text-lg">Pairing Failed</div>
            <p className="text-sm text-slate-300 max-w-sm">{errorMsg}</p>
            <div className="flex flex-wrap gap-2 justify-center">
              <button
                type="button"
                onClick={() => setStage('code-entry')}
                className="px-4 py-2.5 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-semibold"
              >
                Enter 6-Digit Code
              </button>
              {supabaseEnabled && (
                <button
                  type="button"
                  onClick={() => setStage('auth')}
                  className="px-4 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-semibold"
                >
                  Switch Account
                </button>
              )}
            </div>
          </div>
        )}

        {/* STAGE 9: DISCONNECTED */}
        {stage === 'disconnected' && (
          <div className="flex-1 flex flex-col items-center justify-center p-6 text-center gap-4">
            <div className="w-14 h-14 rounded-full bg-slate-800 border border-slate-700 flex items-center justify-center">
              <Power className="w-7 h-7 text-slate-300" />
            </div>
            <div className="font-display font-bold text-lg">Camera Disconnected</div>
            <p className="text-sm text-slate-300 max-w-sm">
              Your mobile camera stream has ended and all temporary scan data has been cleared from browser RAM.
            </p>
          </div>
        )}
      </main>
    </div>
  );
}
