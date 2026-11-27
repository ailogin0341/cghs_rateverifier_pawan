import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Eye,
  FileText,
  Loader2,
  Power,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Trash2,
  UploadCloud,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import {
  MobileConnectionStatus,
  MobileScannedDocument,
  MobileUploadProgress,
} from '../types/cghs';

interface MobileQrModalProps {
  open: boolean;
  sessionId: string | null;
  pairCode?: string;
  scanUrl: string;
  mobilePortalUrl?: string;
  status: MobileConnectionStatus;
  mobileDeviceLabel: string;
  uploadProgress: MobileUploadProgress | null;
  documents: MobileScannedDocument[];
  wsConnected: boolean;
  qrExpiresAt: number | null;
  billRef: string;
  username: string;
  onClose: () => void;
  onDisconnect: () => void;
  onRegenerateQr: () => void;
  onDeleteDocument: (docId: string) => void;
  onPreviewDocument: (doc: MobileScannedDocument) => void;
}

const STATUS_DISPLAY: Record<
  MobileConnectionStatus,
  { label: string; bg: string; border: string; text: string; pulse?: boolean }
> = {
  waiting: {
    label: 'Waiting for Mobile Connection',
    bg: 'bg-amber-50',
    border: 'border-amber-200',
    text: 'text-amber-800',
    pulse: true,
  },
  connected: {
    label: 'Mobile Connected',
    bg: 'bg-emerald-50',
    border: 'border-emerald-200',
    text: 'text-emerald-800',
  },
  scanning: {
    label: 'Document Scanning in Progress',
    bg: 'bg-blue-50',
    border: 'border-blue-200',
    text: 'text-blue-800',
    pulse: true,
  },
  uploading: {
    label: 'Uploading Documents...',
    bg: 'bg-indigo-50',
    border: 'border-indigo-200',
    text: 'text-indigo-800',
    pulse: true,
  },
  uploaded: {
    label: 'Document Uploaded Successfully',
    bg: 'bg-emerald-50',
    border: 'border-emerald-300',
    text: 'text-emerald-900',
  },
  disconnected: {
    label: 'Mobile Disconnected',
    bg: 'bg-slate-100',
    border: 'border-slate-300',
    text: 'text-slate-700',
  },
  expired: {
    label: 'QR Session Expired',
    bg: 'bg-red-50',
    border: 'border-red-200',
    text: 'text-red-800',
  },
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function MobileQrModal({
  open,
  sessionId,
  pairCode,
  scanUrl,
  mobilePortalUrl,
  status,
  mobileDeviceLabel,
  uploadProgress,
  documents,
  wsConnected,
  qrExpiresAt,
  billRef,
  username,
  onClose,
  onDisconnect,
  onRegenerateQr,
  onDeleteDocument,
  onPreviewDocument,
}: MobileQrModalProps) {
  const [qrDataUrl, setQrDataUrl] = useState<string>('');
  const [copied, setCopied] = useState(false);
  const [showLinkPanel, setShowLinkPanel] = useState(false);
  const [remainingSec, setRemainingSec] = useState<number>(0);

  useEffect(() => {
    if (!open || !scanUrl) {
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
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [open, scanUrl]);

  useEffect(() => {
    if (!open || !qrExpiresAt || status !== 'waiting') {
      setRemainingSec(0);
      return;
    }
    const update = () => {
      const diff = Math.max(0, Math.floor((qrExpiresAt - Date.now()) / 1000));
      setRemainingSec(diff);
    };
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [open, qrExpiresAt, status]);

  if (!open) return null;

  const badge = STATUS_DISPLAY[status];
  const mins = Math.floor(remainingSec / 60);
  const secs = String(remainingSec % 60).padStart(2, '0');

  const handleCopyLink = async () => {
    if (!scanUrl) return;
    try {
      await navigator.clipboard.writeText(scanUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2200);
    } catch {
      setShowLinkPanel(true);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/65 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
      <div className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-2xl w-full overflow-hidden my-auto">
        {/* Header */}
        <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-blue-700 flex items-center justify-center shrink-0">
              <Smartphone className="w-5 h-5 text-white" />
            </div>
            <div className="min-w-0">
              <h3 className="font-display font-bold text-base truncate">
                Mobile Camera Document Scanner
              </h3>
              <p className="text-xs text-slate-300 truncate">
                Bound to user <span className="font-mono text-white">{username}</span>
                {billRef ? ` · Bill ${billRef}` : ''}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <span
              className={`hidden sm:inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium ${
                wsConnected
                  ? 'bg-emerald-900/60 text-emerald-200 border border-emerald-700/60'
                  : 'bg-slate-800 text-slate-300 border border-slate-700'
              }`}
            >
              {wsConnected ? <Wifi className="w-3 h-3" /> : <WifiOff className="w-3 h-3" />}
              <span>{wsConnected ? 'Live Sync' : 'Polling Sync'}</span>
            </span>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close scanner"
              className="p-1.5 text-slate-300 hover:text-white rounded-lg hover:bg-slate-800"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        <div className="p-6 space-y-5 max-h-[82vh] overflow-y-auto">
          {/* Live Status Banner */}
          <div
            className={`px-4 py-3 rounded-xl border ${badge.bg} ${badge.border} ${badge.text} flex items-center justify-between gap-3 flex-wrap`}
          >
            <div className="flex items-center gap-2.5 text-sm font-semibold">
              {status === 'waiting' || status === 'scanning' || status === 'uploading' ? (
                <Loader2 className="w-4 h-4 animate-spin shrink-0" />
              ) : status === 'connected' || status === 'uploaded' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <WifiOff className="w-4 h-4 shrink-0" />
              )}
              <span>{badge.label}</span>
              {mobileDeviceLabel && status !== 'waiting' && status !== 'expired' && (
                <span className="text-xs font-normal opacity-80">({mobileDeviceLabel})</span>
              )}
            </div>
            {status === 'waiting' && remainingSec > 0 && (
              <span className="text-xs font-mono font-semibold tabular-nums">
                QR expires in {mins}:{secs}
              </span>
            )}
          </div>

          {/* Upload Progress Bar */}
          {uploadProgress && (status === 'uploading' || status === 'uploaded') && (
            <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 space-y-2">
              <div className="flex items-center justify-between text-xs font-medium text-slate-700">
                <span className="flex items-center gap-1.5">
                  <UploadCloud className="w-4 h-4 text-blue-700" />
                  <span>
                    {status === 'uploading'
                      ? `Receiving document ${uploadProgress.current} of ${uploadProgress.total}...`
                      : `Received ${uploadProgress.total} document(s) into Medical Bill Input`}
                  </span>
                </span>
                <span className="font-mono font-semibold text-blue-700 tabular-nums">
                  {uploadProgress.percent}%
                </span>
              </div>
              <div className="w-full h-2 bg-slate-200 rounded-full overflow-hidden">
                <div
                  className={`h-full transition-all duration-300 ${
                    status === 'uploaded' ? 'bg-emerald-600' : 'bg-blue-700'
                  }`}
                  style={{ width: `${Math.min(100, Math.max(0, uploadProgress.percent))}%` }}
                />
              </div>
            </div>
          )}

          {/* QR Code + Connection Instructions */}
          <div className="grid sm:grid-cols-5 gap-5 items-center">
            <div className="sm:col-span-2 flex flex-col items-center justify-center bg-slate-50 border border-slate-200 rounded-xl p-4">
              {status === 'expired' || status === 'disconnected' ? (
                <div className="w-48 h-48 flex flex-col items-center justify-center text-center gap-3 text-slate-500">
                  <QrCode className="w-10 h-10 text-slate-400" />
                  <p className="text-xs">
                    {status === 'expired'
                      ? 'This QR code has expired.'
                      : 'Mobile scanner disconnected.'}
                  </p>
                  <button
                    type="button"
                    onClick={onRegenerateQr}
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
                    alt="Mobile camera scanner QR code"
                    className="w-48 h-48 rounded-lg border border-slate-200 bg-white p-1.5"
                  />
                  <span className="mt-2 text-[11px] font-mono text-slate-500">
                    Session {sessionId ? sessionId.slice(0, 8) : ''}
                  </span>
                </>
              ) : (
                <div className="w-48 h-48 flex items-center justify-center text-slate-400">
                  <Loader2 className="w-6 h-6 animate-spin" />
                </div>
              )}

              {pairCode && status === 'waiting' && (
                <div className="mt-3 w-full bg-white border border-blue-200 rounded-lg px-3 py-2 text-center shadow-xs">
                  <div className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                    6-Digit Connection Code
                  </div>
                  <div className="font-mono text-xl font-bold tracking-[0.25em] text-blue-800 mt-0.5 select-all">
                    {pairCode.slice(0, 3)} {pairCode.slice(3)}
                  </div>
                  {mobilePortalUrl && (
                    <div className="text-[10px] text-slate-500 mt-1 break-all">
                      Or open <span className="font-mono text-slate-700">{mobilePortalUrl}</span>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="sm:col-span-3 space-y-3">
              <div className="text-sm font-semibold text-slate-900">
                Scan QR code OR enter the 6-digit code on mobile
              </div>
              <ol className="text-xs text-slate-600 space-y-2 list-decimal list-inside leading-relaxed">
                <li>
                  Scan the QR code with your phone camera, <strong>or</strong> open{' '}
                  <span className="font-mono text-slate-800">
                    {mobilePortalUrl || '/mobile'}
                  </span>{' '}
                  and enter the <strong>6-digit code</strong>.
                </li>
                <li>
                  Tap <strong>Take Photo with Phone Camera</strong> (works on all Android/iPhone browsers) or <strong>Upload Image or PDF from Phone</strong>.
                </li>
                <li>
                  Tap <strong>Upload Documents</strong> — files sync directly into{' '}
                  <strong>Medical Bill Input</strong> and start OCR automatically.
                </li>
              </ol>

              <div className="pt-1 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowLinkPanel((v) => !v);
                    void handleCopyLink();
                  }}
                  disabled={!scanUrl || status === 'expired' || status === 'disconnected'}
                  className="px-3 py-2 bg-blue-700 hover:bg-blue-800 disabled:opacity-50 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5"
                >
                  <Smartphone className="w-3.5 h-3.5" />
                  <span>Connect Mobile Camera</span>
                </button>
                <button
                  type="button"
                  onClick={handleCopyLink}
                  disabled={!scanUrl || status === 'expired' || status === 'disconnected'}
                  className="px-3 py-2 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 text-slate-800 rounded-lg text-xs font-medium flex items-center gap-1.5"
                >
                  {copied ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-700" />
                      <span className="text-emerald-700">Copied Link</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copy Secure URL</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={onRegenerateQr}
                  className="px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-medium flex items-center gap-1.5"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>New QR</span>
                </button>
                {scanUrl && status !== 'expired' && status !== 'disconnected' && (
                  <a
                    href={scanUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-lg text-xs font-medium flex items-center gap-1.5"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>Open Scanner Tab</span>
                  </a>
                )}
              </div>

              {showLinkPanel && scanUrl && (
                <div className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg text-[11px] font-mono text-slate-600 break-all space-y-1">
                  <div>
                    <span className="font-semibold text-slate-700">QR URL:</span> {scanUrl}
                  </div>
                  {mobilePortalUrl && (
                    <div>
                      <span className="font-semibold text-slate-700">Mobile Portal:</span>{' '}
                      {mobilePortalUrl}
                    </div>
                  )}
                </div>
              )}

              {scanUrl.includes('ais-dev-') && (
                <div className="flex items-start gap-2 text-[11px] text-amber-900 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2 leading-relaxed">
                  <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                  <div>
                    <strong>Why Mobile Shows Google 403:</strong> Google AI Studio&apos;s{' '}
                    <span className="font-mono">ais-dev-</span> Dev Sandbox blocks external phones at Google&apos;s proxy before reaching the app. Click <strong>Deploy</strong> (or <strong>Share</strong>) in AI Studio to get your public URL, or run locally on PC Wi-Fi where the LAN URL + 6-digit code connect directly without Google login.
                  </div>
                </div>
              )}

              <div className="flex items-center gap-1.5 text-[11px] text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-2.5 py-1.5">
                <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                <span>
                  Single-use QR &amp; 6-digit code bound exclusively to your current audit session.
                </span>
              </div>
            </div>
          </div>

          {/* Synced Uploaded Documents List */}
          <div className="border-t border-slate-200 pt-4">
            <div className="flex items-center justify-between mb-2.5">
              <h4 className="text-xs font-bold text-slate-800 uppercase tracking-wide">
                Uploaded Documents from Mobile ({documents.length})
              </h4>
              {documents.length > 0 && (
                <span className="text-[11px] text-emerald-700 font-medium">
                  Synced with Medical Bill Input
                </span>
              )}
            </div>

            {documents.length === 0 ? (
              <div className="text-xs text-slate-400 bg-slate-50 border border-dashed border-slate-200 rounded-lg p-4 text-center">
                No documents uploaded from mobile yet. Captured bills will appear here automatically.
              </div>
            ) : (
              <div className="grid sm:grid-cols-2 gap-2.5">
                {documents.map((doc) => (
                  <div
                    key={doc.id}
                    className="flex items-center gap-2.5 p-2 bg-slate-50 border border-slate-200 rounded-lg"
                  >
                    {doc.type.startsWith('image/') ? (
                      <img
                        src={doc.dataUrl}
                        alt={doc.name}
                        className="w-10 h-10 object-cover rounded border border-slate-300 bg-white shrink-0"
                      />
                    ) : (
                      <div className="w-10 h-10 rounded border border-red-200 bg-red-50 flex items-center justify-center shrink-0">
                        <FileText className="w-5 h-5 text-red-600" />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-medium text-slate-800 truncate">
                        {doc.name}
                      </div>
                      <div className="text-[11px] text-slate-500">
                        {formatBytes(doc.size)} · {doc.pageCount}{' '}
                        {doc.pageCount === 1 ? 'page' : 'pages'}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => onPreviewDocument(doc)}
                      title="Preview document"
                      className="p-1.5 text-blue-700 hover:bg-blue-50 rounded"
                    >
                      <Eye className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => onDeleteDocument(doc.id)}
                      title="Remove document"
                      className="p-1.5 text-red-600 hover:bg-red-50 rounded"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-3 flex-wrap">
          <button
            type="button"
            onClick={onDisconnect}
            disabled={status === 'disconnected' || status === 'expired'}
            className="px-3.5 py-2 border border-red-300 bg-white hover:bg-red-50 disabled:opacity-40 text-red-700 rounded-lg text-xs font-semibold flex items-center gap-1.5"
          >
            <Power className="w-3.5 h-3.5" />
            <span>Disconnect Mobile</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-semibold"
          >
            Close Scanner
          </button>
        </div>
      </div>
    </div>
  );
}
