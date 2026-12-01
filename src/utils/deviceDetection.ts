export type PreferredScanMode = 'direct-camera' | 'qr-webrtc' | 'local-webcam';

export interface DeviceCapabilities {
  isMobileOrTablet: boolean;
  isIos: boolean;
  isAndroid: boolean;
  hasTouch: boolean;
  hasMediaDevices: boolean;
  supportsWebRtc: boolean;
  isSecureContext: boolean;
  recommendedMode: PreferredScanMode;
  deviceLabel: string;
}

export function isMobileOrTabletDevice(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return false;
  }
  const ua = navigator.userAgent || '';
  const uaMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile|Tablet/i.test(
    ua
  );
  // iPadOS 13+ reports Macintosh UA with maxTouchPoints > 1
  const ipadDesktopMode =
    /Macintosh/i.test(ua) && typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 1;
  const coarsePointer =
    typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;
  const smallViewport = window.innerWidth <= 900 && (navigator.maxTouchPoints || 0) > 0;

  return Boolean(uaMobile || ipadDesktopMode || (coarsePointer && smallViewport));
}

export function detectDeviceCapabilities(): DeviceCapabilities {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return {
      isMobileOrTablet: false,
      isIos: false,
      isAndroid: false,
      hasTouch: false,
      hasMediaDevices: false,
      supportsWebRtc: false,
      isSecureContext: false,
      recommendedMode: 'qr-webrtc',
      deviceLabel: 'Desktop Browser',
    };
  }

  const ua = navigator.userAgent || '';
  const isIos =
    /iPhone|iPad|iPod/i.test(ua) ||
    (/Macintosh/i.test(ua) && (navigator.maxTouchPoints || 0) > 1);
  const isAndroid = /Android/i.test(ua);
  const isMobileOrTablet = isMobileOrTabletDevice();
  const hasTouch = (navigator.maxTouchPoints || 0) > 0 || 'ontouchstart' in window;
  const hasMediaDevices = Boolean(
    typeof navigator.mediaDevices !== 'undefined' &&
      typeof navigator.mediaDevices.getUserMedia === 'function'
  );
  const supportsWebRtc = Boolean(
    typeof window.RTCPeerConnection !== 'undefined'
  );
  const hostname = window.location.hostname;
  const isLocalHost = hostname === 'localhost' || hostname === '127.0.0.1';
  const isSecureContext = Boolean(window.isSecureContext || isLocalHost);

  const deviceLabel = isIos
    ? 'iPhone / iPad Safari'
    : isAndroid
      ? 'Android Mobile Chrome'
      : isMobileOrTablet
        ? 'Mobile Tablet Browser'
        : 'Desktop Browser';

  return {
    isMobileOrTablet,
    isIos,
    isAndroid,
    hasTouch,
    hasMediaDevices,
    supportsWebRtc,
    isSecureContext,
    recommendedMode: isMobileOrTablet ? 'direct-camera' : 'qr-webrtc',
    deviceLabel,
  };
}
