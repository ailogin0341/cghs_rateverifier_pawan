import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Clock,
  Code2,
  Download,
  Eye,
  EyeOff,
  FileCheck2,
  FileDown,
  FileText,
  Headphones,
  Home,
  Hourglass,
  Info,
  Lock,
  LogIn,
  MapPin,
  Phone,
  Search,
  Shield,
  ShieldCheck,
  Smartphone,
  SquarePen,
  User as UserIcon,
  UserCheck,
  UserPlus,
  UserRound,
  X,
} from 'lucide-react';
import guardApronImg from '../assets/images/cisf_guard_apron_1795940332419.jpg';
import medicalHeroImg from '../assets/images/cisf_medical_healthcare_1795940332405.jpg';
import cisfLogoPng from '../../image/logo-cisf.png';
import {
  PublicMedicalClaimFormItem,
  PublicWriterContact,
  PublicWriterContactsGroup,
  WRITER_COY_OPTIONS,
} from '../types/cghs';
import { safeParseJsonResponse } from '../utils/safeJson';
import { ABOUT_SEO, HOME_SEO, USER_GUIDE_SEO, applyDocumentSeo } from '../utils/seo';
import { AboutPortalSection } from './AboutPortalSection';
import { LatestPortalUpdatesTicker } from './LatestPortalUpdatesTicker';
import { MedicalClaimAnalytics } from './MedicalClaimAnalytics';
import { mountSevaSathiTour } from './SevaSathiTour';

interface LoginScreenProps {
  needsInitialAdmin?: boolean;
  hasPrivateModalOpen?: boolean;
  localWritersFallback?: PublicWriterContact[];
  onLogin: (
    username: string,
    password: string,
    rememberMe: boolean,
    loginMode?: 'admin' | 'user' | 'writer'
  ) => Promise<{
    ok: boolean;
    error?: string;
    lockedMessage?: string;
    registrationStatus?: 'pending' | 'rejected';
    rejectionReason?: string;
  }>;
  onOpenForgot: (mode?: 'admin' | 'user' | 'writer') => void;
  onOpenRegister: () => void;
  onOpenAdminSetup?: () => void;
  onOpenClaimStatus?: () => void;
}

type SignInMode = 'admin' | 'user' | 'writer' | null;
type PublicViewMode = 'home' | 'about';

function formatHeaderMedicalUpdatedIst(isoStr: string | null): string {
  if (!isoStr) return 'Awaiting Register Upload';
  const ms = Date.parse(isoStr);
  if (!Number.isFinite(ms)) return 'Awaiting Register Upload';
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }).formatToParts(new Date(ms));

    const get = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((p) => p.type === type)?.value || '';
    const day = get('day');
    const month = get('month');
    const year = get('year');
    const hour = get('hour');
    const minute = get('minute');
    const dayPeriod = get('dayPeriod').toUpperCase();
    if (day && month && year && hour && minute) {
      return `${day}.${month}.${year} | ${hour}:${minute}${dayPeriod ? ` ${dayPeriod}` : ''}`;
    }
    return new Date(ms).toLocaleString('en-IN');
  } catch {
    return new Date(ms).toLocaleString('en-IN');
  }
}

function IndianTricolourSvg() {
  return (
    <svg
      viewBox="0 0 48 30"
      className="w-10 h-6 rounded-[3px] border border-white/30 shadow-2xs shrink-0"
      role="img"
      aria-label="Indian Tricolour"
    >
      <rect x="0" y="0" width="48" height="10" fill="#FF9933" />
      <rect x="0" y="10" width="48" height="10" fill="#FFFFFF" />
      <rect x="0" y="20" width="48" height="10" fill="#138808" />
      <circle cx="24" cy="15" r="3.6" fill="none" stroke="#000080" strokeWidth="0.9" />
      <circle cx="24" cy="15" r="0.8" fill="#000080" />
    </svg>
  );
}

function CoyWriterContactsTicker({
  localWritersFallback,
}: {
  localWritersFallback?: PublicWriterContact[];
}) {
  const [writers, setWriters] = useState<PublicWriterContact[]>([]);
  const [loading, setLoading] = useState(true);
  const [isPaused, setIsPaused] = useState(false);

  useEffect(() => {
    let active = true;

    const buildFallbackWriters = (): PublicWriterContact[] => {
      const list = Array.isArray(localWritersFallback) ? localWritersFallback : [];
      const ordered: PublicWriterContact[] = [];
      for (const coy of WRITER_COY_OPTIONS) {
        const matches = list
          .filter((w) => w.coy === coy && Boolean(w.fullName) && Boolean(w.mobile))
          .map((w) => ({ fullName: w.fullName, coy: w.coy, mobile: w.mobile }))
          .sort((a, b) => a.fullName.localeCompare(b.fullName));
        ordered.push(...matches);
      }
      return ordered;
    };

    const loadContacts = async () => {
      try {
        const resp = await fetch('/api/public/writers/contacts', { cache: 'no-store' });
        const { data, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          writersByCoy?: PublicWriterContactsGroup[];
          groups?: PublicWriterContactsGroup[];
          writers?: PublicWriterContact[];
        }>(resp);
        if (!active) return;

        const sourceGroups = Array.isArray(data?.writersByCoy)
          ? data.writersByCoy
          : Array.isArray(data?.groups)
            ? data.groups
            : null;

        if (resp.ok && isJson && data?.ok) {
          const ordered: PublicWriterContact[] = [];
          if (sourceGroups) {
            for (const coy of WRITER_COY_OPTIONS) {
              const found = sourceGroups.find((g) => g.coy === coy);
              if (Array.isArray(found?.writers)) {
                for (const w of found.writers) {
                  if (w?.fullName && w?.mobile) {
                    ordered.push({ fullName: w.fullName, coy, mobile: w.mobile });
                  }
                }
              }
            }
          } else if (Array.isArray(data?.writers)) {
            for (const coy of WRITER_COY_OPTIONS) {
              for (const w of data.writers) {
                if (w?.coy === coy && w?.fullName && w?.mobile) {
                  ordered.push({ fullName: w.fullName, coy, mobile: w.mobile });
                }
              }
            }
          }
          setWriters(ordered);
        } else {
          setWriters(buildFallbackWriters());
        }
      } catch {
        if (active) {
          setWriters(buildFallbackWriters());
        }
      } finally {
        if (active) setLoading(false);
      }
    };

    void loadContacts();

    const onRefreshEvent = () => {
      void loadContacts();
    };
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void loadContacts();
    };

    window.addEventListener('focus', onRefreshEvent);
    window.addEventListener('cisf:writers-updated', onRefreshEvent);
    document.addEventListener('visibilitychange', onVisibility);

    const pollId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadContacts();
      }
    }, 15000);

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel('cisf-writer-contacts');
        channel.onmessage = () => {
          void loadContacts();
        };
      } catch {
        channel = null;
      }
    }

    return () => {
      active = false;
      window.removeEventListener('focus', onRefreshEvent);
      window.removeEventListener('cisf:writers-updated', onRefreshEvent);
      document.removeEventListener('visibilitychange', onVisibility);
      window.clearInterval(pollId);
      if (channel) channel.close();
    };
  }, [localWritersFallback]);

  const segmentRepeatCount = writers.length > 0 ? Math.max(1, Math.ceil(6 / writers.length)) : 0;
  const segmentItems: PublicWriterContact[] = [];
  for (let i = 0; i < segmentRepeatCount; i++) {
    segmentItems.push(...writers);
  }

  const speedClass =
    segmentItems.length > 16
      ? 'cisf-writer-marquee-track-lg'
      : segmentItems.length > 8
        ? 'cisf-writer-marquee-track-md'
        : '';

  const renderTickerSegment = (prefix: string, ariaHidden?: boolean) => (
    <div className="flex items-center shrink-0" aria-hidden={ariaHidden || undefined}>
      {segmentItems.map((w, idx) => {
        const sanitizedTel = w.mobile.replace(/[^\d+]/g, '');
        return (
          <span
            key={`${prefix}-${w.coy}-${w.fullName}-${idx}`}
            className="inline-flex items-center whitespace-nowrap shrink-0 text-xs sm:text-[13px]"
          >
            <span className="inline-flex items-center gap-1.5">
              <span className="font-extrabold text-[#FFD21F] tracking-wide">{w.coy}</span>
              <span className="text-white/45 font-normal" aria-hidden="true">
                |
              </span>
              <span className="font-semibold text-white">{w.fullName}</span>
              <span className="text-white/45 font-normal" aria-hidden="true">
                |
              </span>
              {sanitizedTel ? (
                <a
                  href={`tel:${sanitizedTel}`}
                  tabIndex={ariaHidden ? -1 : undefined}
                  className="font-mono font-bold text-white hover:text-[#FFD21F] transition-colors tabular-nums"
                >
                  {w.mobile}
                </a>
              ) : (
                <span className="font-mono font-bold text-white tabular-nums">{w.mobile}</span>
              )}
            </span>
            <span className="text-[#FFD21F]/75 mx-4 sm:mx-6 select-none font-bold" aria-hidden="true">
              •
            </span>
          </span>
        );
      })}
    </div>
  );

  return (
    <section
      id="portal-helpline"
      aria-label="Company Writer Contact Ticker and Helpline"
      className="w-full max-w-full scroll-mt-4"
    >
      <div className="h-[44px] w-full max-w-full rounded-xl border border-[#1D3B6E] bg-gradient-to-r from-[#082653] via-[#0B3C82] to-[#082653] shadow-xs overflow-hidden flex items-center">
        {/* Fixed Left Label */}
        <div className="shrink-0 z-10 h-full px-3 sm:px-4 bg-[#061C3E] border-r-2 border-[#FFD21F] flex items-center gap-2">
          <Phone className="w-3.5 h-3.5 text-[#FFD21F] shrink-0" />
          <span className="font-display text-[11px] sm:text-xs font-extrabold tracking-wider text-[#FFD21F] uppercase whitespace-nowrap">
            COY WRITERS
          </span>
        </div>

        {/* Continuous Right-to-Left River-Flow Viewport */}
        <div
          className="cisf-writer-marquee-viewport flex-1 min-w-0 h-full overflow-hidden flex items-center relative select-none"
          onMouseEnter={() => setIsPaused(true)}
          onMouseLeave={() => setIsPaused(false)}
          onTouchStart={() => setIsPaused(true)}
          onTouchEnd={() => setIsPaused(false)}
          onTouchCancel={() => setIsPaused(false)}
        >
          {loading ? (
            <div className="px-4 text-xs text-slate-200 whitespace-nowrap truncate">
              Loading approved Company Writers...
            </div>
          ) : writers.length === 0 ? (
            <div className="px-4 text-xs sm:text-[13px] font-medium text-white whitespace-nowrap truncate">
              No registered Company Writer available at present.
            </div>
          ) : (
            <>
              <div
                className="pointer-events-none absolute inset-y-0 left-0 w-4 sm:w-6 bg-gradient-to-r from-[#082653] to-transparent z-10"
                aria-hidden="true"
              />
              <div
                className="pointer-events-none absolute inset-y-0 right-0 w-4 sm:w-6 bg-gradient-to-l from-[#082653] to-transparent z-10"
                aria-hidden="true"
              />
              <div
                className={`cisf-writer-marquee-track ${speedClass} ${isPaused ? 'is-paused' : ''}`}
              >
                {renderTickerSegment('primary')}
                {renderTickerSegment('duplicate', true)}
              </div>
            </>
          )}
        </div>
      </div>
    </section>
  );
}

let homepageVisitTrackSent = false;

export function LoginScreen({
  needsInitialAdmin = false,
  hasPrivateModalOpen = false,
  localWritersFallback,
  onLogin,
  onOpenForgot,
  onOpenRegister,
  onOpenAdminSetup,
  onOpenClaimStatus,
}: LoginScreenProps) {
  const [signInMode, setSignInMode] = useState<SignInMode>(null);
  const [publicView, setPublicView] = useState<PublicViewMode>(() => {
    if (typeof window === 'undefined') return 'home';
    return window.location.pathname.replace(/\/+$/, '') === '/about' ? 'about' : 'home';
  });
  const [guideDialogOpen, setGuideDialogOpen] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false;
    return window.location.pathname.replace(/\/+$/, '') === '/user-guide';
  });

  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [lockoutMsg, setLockoutMsg] = useState<string | null>(null);
  const [registrationNotice, setRegistrationNotice] = useState<{
    status: 'pending' | 'rejected';
    message: string;
    reason?: string;
  } | null>(null);

  const [guardImgError, setGuardImgError] = useState(false);
  const [medImgError, setMedImgError] = useState(false);

  const [medicalDataLastUpdated, setMedicalDataLastUpdated] = useState<string | null>(null);
  const [analyticsServiceOk, setAnalyticsServiceOk] = useState<boolean | null>(null);
  const [healthEndpointOk, setHealthEndpointOk] = useState<boolean | null>(null);

  const [publishedForms, setPublishedForms] = useState<PublicMedicalClaimFormItem[]>([]);
  const [formsModalOpen, setFormsModalOpen] = useState(false);
  const [formsLoading, setFormsLoading] = useState(false);
  const [formDownloadNotice, setFormDownloadNotice] = useState<string | null>(null);
  const [previewForm, setPreviewForm] = useState<PublicMedicalClaimFormItem | null>(null);

  // The public-only tour is removed whenever a login, guide or download dialog opens.
  useEffect(() => {
    if (publicView !== 'home' || signInMode || guideDialogOpen || hasPrivateModalOpen || formsModalOpen || previewForm) return;
    const root = document.getElementById('portal-top');
    if (!root) return;
    return mountSevaSathiTour(root);
  }, [publicView, signInMode, guideDialogOpen, hasPrivateModalOpen, formsModalOpen, previewForm]);

  const fetchPublishedMedicalForms = useCallback(async (): Promise<PublicMedicalClaimFormItem[]> => {
    try {
      const resp = await fetch('/api/public/medical-forms', { cache: 'no-store' });
      const { data, isJson } = await safeParseJsonResponse<{
        ok?: boolean;
        forms?: PublicMedicalClaimFormItem[];
      }>(resp);
      if (resp.ok && isJson && data?.ok && Array.isArray(data.forms)) {
        setPublishedForms(data.forms);
        return data.forms;
      }
    } catch {
      // keep existing forms state on transient network failure
    }
    return [];
  }, []);

  useEffect(() => {
    void fetchPublishedMedicalForms();
    const onRefresh = () => {
      void fetchPublishedMedicalForms();
    };
    window.addEventListener('focus', onRefresh);
    window.addEventListener('cisf:medical-forms-changed', onRefresh);

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        channel = new BroadcastChannel('cisf-medical-forms');
        channel.onmessage = onRefresh;
      } catch {
        channel = null;
      }
    }

    return () => {
      window.removeEventListener('focus', onRefresh);
      window.removeEventListener('cisf:medical-forms-changed', onRefresh);
      if (channel) channel.close();
    };
  }, [fetchPublishedMedicalForms]);

  useEffect(() => {
    if (homepageVisitTrackSent || typeof window === 'undefined') return;
    if (window.navigator?.webdriver) return;
    const pathname = (window.location.pathname || '/').replace(/\/+$/, '') || '/';
    if (pathname !== '/') return;
    const hash = window.location.hash || '';
    if (hash.includes('access_token=') || hash.includes('type=recovery')) return;

    homepageVisitTrackSent = true;
    void fetch('/api/public/visitor-track', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      keepalive: true,
    }).catch(() => {});
  }, []);

  useEffect(() => {
    let active = true;
    const checkHealth = async () => {
      try {
        const resp = await fetch('/api/health', { cache: 'no-store' });
        if (active) setHealthEndpointOk(resp.ok);
      } catch {
        if (active) setHealthEndpointOk(false);
      }
    };
    void checkHealth();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const syncPublicPath = () => {
      const p = window.location.pathname.replace(/\/+$/, '') || '/';
      setPublicView(p === '/about' ? 'about' : 'home');
      setGuideDialogOpen(p === '/user-guide');
    };
    window.addEventListener('popstate', syncPublicPath);
    return () => window.removeEventListener('popstate', syncPublicPath);
  }, []);

  useEffect(() => {
    if (hasPrivateModalOpen || signInMode) {
      applyDocumentSeo({
        title:
          signInMode === 'admin'
            ? 'Admin Login — CISF Medical Claim Portal'
            : signInMode === 'writer'
              ? 'Writer Login — CISF Medical Claim Portal'
              : signInMode === 'user'
                ? 'User Login — CISF Medical Claim Portal'
                : 'Account Access — CISF Medical Claim Portal',
        robots: 'noindex, nofollow',
      });
      return;
    }
    if (guideDialogOpen) {
      applyDocumentSeo(USER_GUIDE_SEO);
      return;
    }
    if (publicView === 'about') {
      applyDocumentSeo(ABOUT_SEO);
      return;
    }
    applyDocumentSeo(HOME_SEO);
  }, [hasPrivateModalOpen, signInMode, guideDialogOpen, publicView]);

  useEffect(() => {
    if (!signInMode && !guideDialogOpen && !formsModalOpen && !previewForm) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (previewForm) {
          setPreviewForm(null);
          return;
        }
        setFormsModalOpen(false);
        setSignInMode(null);
        setGuideDialogOpen(false);
        if (typeof window !== 'undefined' && window.location.pathname.replace(/\/+$/, '') === '/user-guide') {
          window.history.pushState({}, '', '/');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [signInMode, guideDialogOpen, formsModalOpen, previewForm]);

  const formatPdfFileSize = (bytes: number): string => {
    if (!Number.isFinite(bytes) || bytes <= 0) return 'PDF';
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  };

  const triggerFormPdfDownload = (form: PublicMedicalClaimFormItem) => {
    const fileUrl = `/api/public/medical-forms/${encodeURIComponent(form.id)}/file?disposition=attachment&v=${encodeURIComponent(String(form.version || 1))}`;
    const anchor = document.createElement('a');
    anchor.href = fileUrl;
    anchor.download = form.fileName || 'CISF_Medical_Claim_Form.pdf';
    anchor.rel = 'noopener';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  };

  const handleMedicalFormDownloadClick = async () => {
    setFormDownloadNotice(null);
    setFormsLoading(true);
    try {
      const latestForms = await fetchPublishedMedicalForms();
      const formsToUse = latestForms.length > 0 ? latestForms : publishedForms;
      if (formsToUse.length === 0) {
        setFormDownloadNotice(
          'No medical claim form is currently published. Please check back shortly or contact the Unit Accounts Section.'
        );
        return;
      }
      if (formsToUse.length === 1) {
        triggerFormPdfDownload(formsToUse[0]);
        return;
      }
      setFormsModalOpen(true);
    } finally {
      setFormsLoading(false);
    }
  };

  const handleAnalyticsStatusSync = useCallback(
    (status: { lastUpdated: string | null; serviceAvailable: boolean }) => {
      setMedicalDataLastUpdated(status.lastUpdated);
      setAnalyticsServiceOk(status.serviceAvailable);
    },
    []
  );

  const isServiceLive =
    analyticsServiceOk === true || (analyticsServiceOk === null && healthEndpointOk === true);

  const openSignInModal = (mode: 'admin' | 'user' | 'writer') => {
    setErrorMsg(null);
    setLockoutMsg(null);
    setRegistrationNotice(null);
    setSignInMode(mode);
  };

  const openAboutView = () => {
    setGuideDialogOpen(false);
    setPublicView('about');
    if (typeof window !== 'undefined') {
      if (window.location.pathname.replace(/\/+$/, '') !== '/about') {
        window.history.pushState({}, '', '/about');
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const handleBackHome = () => {
    setGuideDialogOpen(false);
    setPublicView('home');
    if (typeof window !== 'undefined') {
      const p = window.location.pathname.replace(/\/+$/, '') || '/';
      if (p === '/about' || p === '/user-guide') {
        window.history.pushState({}, '', '/');
      }
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const openUserGuide = () => {
    setPublicView('home');
    setGuideDialogOpen(true);
    if (typeof window !== 'undefined' && window.location.pathname.replace(/\/+$/, '') !== '/user-guide') {
      window.history.pushState({}, '', '/user-guide');
    }
  };

  const closeUserGuide = () => {
    setGuideDialogOpen(false);
    if (typeof window !== 'undefined' && window.location.pathname.replace(/\/+$/, '') === '/user-guide') {
      window.history.pushState({}, '', '/');
    }
  };

  const scrollToTarget = (id: string) => {
    if (publicView !== 'home') {
      setPublicView('home');
      window.setTimeout(() => {
        const el = document.getElementById(id);
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }, 60);
      return;
    }
    const el = document.getElementById(id);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setLockoutMsg(null);
    setRegistrationNotice(null);

    const trimmedUser = username.trim();
    if (!trimmedUser || !password) {
      setErrorMsg('Please enter both username and password.');
      return;
    }

    setSubmitting(true);
    try {
      const result = await onLogin(
        trimmedUser,
        password,
        rememberMe,
        signInMode ?? undefined
      );
      if (!result.ok) {
        if (result.lockedMessage) {
          setLockoutMsg(result.lockedMessage);
        } else if (
          result.registrationStatus === 'pending' ||
          result.registrationStatus === 'rejected'
        ) {
          setRegistrationNotice({
            status: result.registrationStatus,
            message: result.error || '',
            reason: result.rejectionReason,
          });
        } else {
          setErrorMsg(result.error || 'Invalid username or password.');
        }
      } else {
        setSignInMode(null);
      }
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Unable to complete sign-in. Please try again.'
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      id="portal-top"
      className="min-h-[min(100dvh,920px)] flex flex-col bg-[#F0F6FC] text-slate-900 overflow-x-clip"
    >
      {/* ==================== 1. HEADER & CISF BRANDING ==================== */}
      <header className="bg-[#082653] text-white shadow-sm">
        {/* Subtle top Indian tricolour accent */}
        <div
          className="h-1 w-full bg-gradient-to-r from-[#FF9933] via-white to-[#138808]"
          aria-hidden="true"
        />

        <div className="max-w-[1400px] mx-auto px-4 sm:px-6 lg:px-8 py-3 sm:py-3.5">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
            {/* Left: Original CISF Logo + Portal Title & Unit */}
            <div className="flex items-center gap-3.5 sm:gap-4 min-w-0">
              <div className="w-14 h-14 sm:w-16 sm:h-16 p-1 rounded-xl bg-white border-2 border-[#FFD21F] shadow-sm flex items-center justify-center shrink-0">
                <img
                  src={cisfLogoPng}
                  alt="CISF Protection and Security Logo"
                  referrerPolicy="no-referrer"
                  className="w-full h-full object-contain block"
                />
              </div>

              <div className="min-w-0">
                <h1 className="font-display text-xl sm:text-2xl lg:text-[28px] font-extrabold tracking-tight text-white leading-tight">
                  CISF Medical Claim Portal
                </h1>
                <div className="mt-0.5 flex items-center gap-2">
                  <span className="h-[2px] w-5 bg-[#FFD21F] shrink-0" />
                  <span className="font-display text-xs sm:text-sm font-bold text-[#FFD21F] tracking-wide">
                    CISF Unit ASG Nagpur
                  </span>
                </div>
              </div>
            </div>

            {/* Right: Developer Credit + Live Medical Data Timestamp */}
            <div className="flex flex-col sm:flex-row md:flex-col sm:items-center md:items-end justify-between gap-1.5 md:text-right border-t border-white/10 pt-2.5 md:border-t-0 md:pt-0">
              <div data-seva-sathi="developer" className="text-xs leading-snug">
                <span className="text-[10px] font-bold uppercase tracking-wider text-blue-200 block sm:inline md:block sm:mr-1.5">
                  Developed by
                </span>
                <span className="font-semibold text-white">ASI/Min Pawan Kumar Choubey</span>
              </div>

              <div data-seva-sathi="updated" className="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg bg-[#0C336E] border border-[#FFD21F]/45 text-[11px] sm:text-xs font-semibold text-white tabular-nums self-start sm:self-auto md:self-end">
                <span
                  className={`inline-flex items-center gap-1 font-bold ${
                    isServiceLive
                      ? 'text-emerald-300'
                      : analyticsServiceOk === false
                        ? 'text-amber-300'
                        : 'text-slate-300'
                  }`}
                  title={isServiceLive ? 'Live portal service active' : 'Checking service status'}
                >
                  <span
                    className={`w-2 h-2 rounded-full shrink-0 ${
                      isServiceLive
                        ? 'bg-[#22C55E]'
                        : analyticsServiceOk === false
                          ? 'bg-amber-400'
                          : 'bg-slate-400'
                    }`}
                  />
                </span>
                <Clock className="w-3.5 h-3.5 text-[#FFD21F] shrink-0" />
                <span>
                  <span className="text-[#FFD21F] font-bold">Medical Data Updated:</span>{' '}
                  {formatHeaderMedicalUpdatedIst(medicalDataLastUpdated)}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* ==================== 2. NAVIGATION BAR ==================== */}
        <nav
          aria-label="Primary portal navigation"
          className="bg-[#061D42] border-t border-white/10 border-b-[3px] border-b-[#FFD21F]"
        >
          <div className="max-w-[1400px] mx-auto px-4 sm:px-6 lg:px-8">
            <div className="flex items-center justify-between gap-2 py-2 overflow-x-auto no-scrollbar">
              <div className="flex items-center gap-1.5 sm:gap-2">
                <a
                  href="/"
                  onClick={(event) => {
                    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    handleBackHome();
                  }}
                  aria-current={publicView === 'home' ? 'page' : undefined}
                  className={`min-h-[36px] px-3.5 py-1.5 rounded-lg text-xs sm:text-[13px] inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    publicView === 'home'
                      ? 'bg-[#FFD21F] text-[#082653] font-extrabold shadow-2xs'
                      : 'text-blue-100 hover:text-white hover:bg-white/10 font-semibold'
                  }`}
                >
                  <Home
                    className={`w-3.5 h-3.5 shrink-0 ${
                      publicView === 'home' ? 'text-[#082653]' : 'text-[#FFD21F]'
                    }`}
                  />
                  <span>Home</span>
                </a>

                <a
                  href="/about"
                  onClick={(event) => {
                    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    openAboutView();
                  }}
                  aria-current={publicView === 'about' ? 'page' : undefined}
                  className={`min-h-[36px] px-3.5 py-1.5 rounded-lg text-xs sm:text-[13px] inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                    publicView === 'about'
                      ? 'bg-[#FFD21F] text-[#082653] font-extrabold shadow-2xs'
                      : 'text-blue-100 hover:text-white hover:bg-white/10 font-semibold'
                  }`}
                >
                  <Info
                    className={`w-3.5 h-3.5 shrink-0 ${
                      publicView === 'about' ? 'text-[#082653]' : 'text-[#FFD21F]'
                    }`}
                  />
                  <span>About Portal</span>
                </a>

                <a
                  href="/user-guide"
                  onClick={(event) => {
                    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    openUserGuide();
                  }}
                  className="min-h-[36px] px-3.5 py-1.5 rounded-lg text-blue-100 hover:text-white hover:bg-white/10 font-semibold text-xs sm:text-[13px] inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
                >
                  <BookOpen className="w-3.5 h-3.5 shrink-0 text-[#FFD21F]" />
                  <span>User Guide</span>
                </a>

                <button
                  type="button"
                  onClick={() => scrollToTarget('portal-helpline')}
                  className="min-h-[36px] px-3.5 py-1.5 rounded-lg text-blue-100 hover:text-white hover:bg-white/10 font-semibold text-xs sm:text-[13px] inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
                >
                  <Headphones className="w-3.5 h-3.5 shrink-0 text-[#FFD21F]" />
                  <span>Helpline</span>
                </button>
              </div>

              <button
                type="button"
                onClick={() => scrollToTarget('claim-analytics')}
                className="hidden sm:inline-flex min-h-[36px] px-3 py-1.5 rounded-lg border border-white/20 bg-white/10 hover:bg-white/20 text-white font-semibold text-xs items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
              >
                <span>Live Claim Statistics</span>
                <ArrowRight className="w-3.5 h-3.5 text-[#FFD21F]" />
              </button>
            </div>
          </div>
        </nav>
      </header>

      {publicView === 'about' ? (
        <AboutPortalSection onBackHome={handleBackHome} />
      ) : (
        <>
          {/* ==================== 3. HERO BANNER WITH ORIGINAL CISF & MEDICAL IMAGES ==================== */}
          <section
            aria-label="Portal Introduction"
            className="relative overflow-hidden bg-gradient-to-r from-[#082653] via-[#0B3C82] to-[#0759C7] text-white border-b border-blue-950/40"
          >
        {/* Subtle ambient lighting glow */}
        <div
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_center,rgba(255,210,31,0.10)_0%,transparent_65%)]"
          aria-hidden="true"
        />

        <div className="max-w-[1400px] mx-auto relative">
          {/* Mobile (< md): Both original images always visible side-by-side with smooth navy gradient blend */}
          <div className="md:hidden grid grid-cols-2 h-28 sm:h-32 relative overflow-hidden border-b border-[#FFD21F]/25">
            <div className="relative h-full overflow-hidden">
              {!guardImgError ? (
                <img
                  src={guardApronImg}
                  alt="CISF personnel standing at airport duty"
                  referrerPolicy="no-referrer"
                  onError={() => setGuardImgError(true)}
                  className="w-full h-full object-cover object-top block"
                />
              ) : (
                <div className="w-full h-full bg-[#082653] flex items-center justify-center">
                  <Shield className="w-8 h-8 text-[#FFD21F]" />
                </div>
              )}
              <div
                className="absolute inset-0 bg-gradient-to-t from-[#082653]/85 via-[#082653]/20 to-transparent"
                aria-hidden="true"
              />
            </div>

            <div className="relative h-full overflow-hidden border-l border-[#FFD21F]/30">
              {!medImgError ? (
                <img
                  src={medicalHeroImg}
                  alt="Medical stethoscope and healthcare symbols"
                  referrerPolicy="no-referrer"
                  onError={() => setMedImgError(true)}
                  className="w-full h-full object-cover object-center block"
                />
              ) : (
                <div className="w-full h-full bg-[#0759C7] flex items-center justify-center">
                  <FileCheck2 className="w-8 h-8 text-white" />
                </div>
              )}
              <div
                className="absolute inset-0 bg-gradient-to-t from-[#082653]/80 via-[#082653]/15 to-transparent"
                aria-hidden="true"
              />
            </div>
          </div>

          {/* Desktop & Tablet (md+): Left CISF Image | Center Copy | Right Medical Image */}
          <div className="grid grid-cols-1 md:grid-cols-[190px_1fr_190px] lg:grid-cols-[210px_1fr_210px] xl:grid-cols-[290px_1fr_290px] md:min-h-[214px] lg:min-h-[224px] items-stretch">
            {/* Left Side: Original CISF Personnel at Airport Image */}
            <div className="hidden md:block relative overflow-hidden">
              {!guardImgError ? (
                <img
                  src={guardApronImg}
                  alt="CISF personnel standing at airport duty"
                  referrerPolicy="no-referrer"
                  onError={() => setGuardImgError(true)}
                  className="absolute inset-0 w-full h-full object-cover object-top block"
                />
              ) : (
                <div className="w-full h-full bg-[#082653] flex items-center justify-center">
                  <Shield className="w-10 h-10 text-[#FFD21F]" />
                </div>
              )}
              <div
                className="absolute inset-0 bg-gradient-to-r from-[#082653]/15 via-[#082653]/35 to-[#092F6B]"
                aria-hidden="true"
              />
              <div
                className="absolute inset-y-0 right-0 w-14 bg-gradient-to-l from-[#092F6B] to-transparent"
                aria-hidden="true"
              />
            </div>

            {/* Center: Portal Heading, Supporting Subtitle & 4 Core Service Pillars */}
            <div className="min-w-0 px-4 sm:px-6 py-4 sm:py-5 flex flex-col justify-center items-center text-center relative z-10 space-y-2.5">
              <div className="inline-flex items-center gap-2 text-[11px] sm:text-xs font-bold uppercase tracking-wider text-[#FFD21F]">
                <span className="inline-flex h-2 w-4 overflow-hidden rounded-[2px] border border-white/35">
                  <span className="w-1/3 bg-[#FF9933]" />
                  <span className="w-1/3 bg-white" />
                  <span className="w-1/3 bg-[#138808]" />
                </span>
              </div>

              <h2 className="font-display text-xl sm:text-2xl lg:text-[28px] font-extrabold text-white leading-tight text-balance max-w-xl">
                Secure, Transparent &amp; Accessible Medical Claim Services
              </h2>

              <div className="w-16 h-[2px] bg-gradient-to-r from-[#FF9933] via-[#FFD21F] to-[#138808] rounded-full" />

              {/* Four Non-Overlapping Service Pillar Badges */}
              <div className="w-full max-w-2xl grid grid-cols-2 lg:flex lg:flex-nowrap lg:items-stretch lg:justify-center gap-2.5 pt-1">
                <div className="min-h-[38px] rounded-lg bg-white/10 border border-white/25 px-3 py-2 flex items-center justify-center gap-2 backdrop-blur-[1px]">
                  <Eye className="w-4 h-4 text-[#FFD21F] shrink-0" />
                  <span className="text-[11px] sm:text-xs font-bold text-white whitespace-nowrap">
                    Transparency
                  </span>
                </div>
                <div className="min-h-[38px] rounded-lg bg-white/10 border border-white/25 px-3 py-2 flex items-center justify-center gap-2 backdrop-blur-[1px]">
                  <Smartphone className="w-4 h-4 text-[#FFD21F] shrink-0" />
                  <span className="text-[11px] sm:text-xs font-bold text-white whitespace-nowrap">
                    Accessibility
                  </span>
                </div>
                <div className="min-h-[38px] rounded-lg bg-white/10 border border-white/25 px-3 py-2 flex items-center justify-center gap-2 backdrop-blur-[1px]">
                  <ShieldCheck className="w-4 h-4 text-[#FFD21F] shrink-0" />
                  <span className="text-[11px] sm:text-xs font-bold text-white whitespace-nowrap">
                    Accountability
                  </span>
                </div>
                <div className="min-h-[38px] rounded-lg bg-white/10 border border-white/25 px-3 py-2 flex items-center justify-center gap-2 backdrop-blur-[1px]">
                  <UserCheck className="w-4 h-4 text-[#FFD21F] shrink-0" />
                  <span className="text-[11px] sm:text-xs font-bold text-white whitespace-nowrap">
                    User Friendly
                  </span>
                </div>
              </div>
            </div>

            {/* Right Side: Original Medical Stethoscope & Healthcare Image */}
            <div className="hidden md:block relative overflow-hidden">
              {!medImgError ? (
                <img
                  src={medicalHeroImg}
                  alt="Medical stethoscope and healthcare symbols"
                  referrerPolicy="no-referrer"
                  onError={() => setMedImgError(true)}
                  className="absolute inset-0 w-full h-full object-cover object-center block"
                />
              ) : (
                <div className="w-full h-full bg-[#0759C7] flex items-center justify-center">
                  <FileCheck2 className="w-10 h-10 text-white" />
                </div>
              )}
              <div
                className="absolute inset-0 bg-gradient-to-l from-[#0759C7]/15 via-[#093A85]/40 to-[#093A85]"
                aria-hidden="true"
              />
              <div
                className="absolute inset-y-0 left-0 w-14 bg-gradient-to-r from-[#093A85] to-transparent"
                aria-hidden="true"
              />
            </div>
          </div>
        </div>

        {/* Subtle golden bottom accent */}
        <div
          className="h-[2px] w-full bg-gradient-to-r from-[#082653] via-[#FFD21F] to-[#0759C7]"
          aria-hidden="true"
        />
      </section>

      {/* ==================== MAIN CONTENT ==================== */}
      <main className="max-w-[1400px] w-full mx-auto px-4 sm:px-6 lg:px-8 pt-4 pb-5 sm:pt-5 sm:pb-6 space-y-5">
        {/* 4. CONTINUOUS FLOATING LATEST PORTAL UPDATES TICKER */}
        <LatestPortalUpdatesTicker />

        {/* 5, 6, 7 & 8. LIVE MEDICAL CLAIM ANALYTICS (3D PIE + FINANCIAL SUMMARY + COY WRITER PENDING + DETAILED IPD/OPD) */}
        <MedicalClaimAnalytics onStatusSync={handleAnalyticsStatusSync} />

        {/* 6. HIGHLIGHTED PUBLIC CLAIM STATUS & MEDICAL CLAIM FORM DOWNLOAD CTA */}
        <section aria-label="Check Your Medical Claim Status">
          <div className="relative rounded-2xl bg-gradient-to-r from-[#082653] via-[#0B3C82] to-[#0759C7] text-white px-5 sm:px-8 py-5 sm:py-6 border border-cyan-400/40 shadow-[0_8px_28px_-10px_rgba(7,89,199,0.45)] overflow-hidden">
            {/* Row 1: Check Your Medical Claim Status */}
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 sm:gap-6">
              <div className="flex items-start sm:items-center gap-4 min-w-0">
                <div className="w-12 h-12 rounded-xl bg-white/15 border border-cyan-300/35 flex items-center justify-center shrink-0">
                  <Search className="w-6 h-6 text-[#FFD21F]" />
                </div>
                <div className="min-w-0">
                  <h2 className="font-display text-lg sm:text-2xl font-extrabold text-white leading-tight">
                    Check Your Medical Claim Status
                  </h2>
                  <p className="mt-1 text-xs sm:text-sm text-blue-100">
                    Track your medical claim instantly. No login required.
                  </p>
                </div>
              </div>

              <button
                type="button"
                data-seva-sathi="claim"
                onClick={() => onOpenClaimStatus?.()}
                className="min-h-[46px] md:min-w-[272px] px-6 py-2.5 rounded-xl bg-[#FFD21F] hover:bg-[#FACC15] text-[#082653] font-extrabold text-sm sm:text-base transition-colors inline-flex items-center justify-center gap-2.5 whitespace-nowrap shrink-0 shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white cursor-pointer"
              >
                <Search className="w-4 h-4 shrink-0" />
                <span>Check Claim Status</span>
                <ArrowRight className="w-4 h-4 shrink-0" />
              </button>
            </div>

            {/* Subtle Horizontal Divider */}
            <div className="my-4 h-px w-full bg-white/15" aria-hidden="true" />

            {/* Row 2: Download Medical Claim Form */}
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 sm:gap-6">
              <div className="flex items-start sm:items-center gap-4 min-w-0">
                <div className="w-12 h-12 rounded-xl bg-white/15 border border-cyan-300/35 flex items-center justify-center shrink-0">
                  <FileDown className="w-6 h-6 text-[#FFD21F]" />
                </div>
                <div className="min-w-0">
                  <h3 className="font-display text-base sm:text-xl font-extrabold text-white leading-tight">
                    Medical Claim Form
                  </h3>
                  <p className="mt-0.5 text-xs sm:text-sm text-blue-100">
                    Download the latest medical claim format in PDF.
                  </p>
                  <p className="mt-1 text-[11px] sm:text-xs font-semibold text-blue-100/90">
                    Free Download &bull; PDF Format &bull; No Login Required
                  </p>
                </div>
              </div>

              <button
                type="button"
                data-seva-sathi="form"
                disabled={formsLoading}
                onClick={() => void handleMedicalFormDownloadClick()}
                className="min-h-[46px] md:min-w-[272px] px-5 sm:px-6 py-2.5 rounded-xl bg-white hover:bg-emerald-50 text-[#15803D] font-extrabold text-sm sm:text-base transition-colors inline-flex items-center justify-center gap-2.5 whitespace-nowrap shrink-0 shadow-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:opacity-75 cursor-pointer"
              >
                <Download className="w-4 h-4 shrink-0 text-[#16A34A]" />
                <span>{formsLoading ? 'Preparing PDF...' : 'Download Medical Claim Form'}</span>
              </button>
            </div>

            {formDownloadNotice && (
              <div
                role="status"
                className="mt-3 rounded-xl bg-[#061D42]/80 border border-amber-300/40 px-3.5 py-2 text-xs text-amber-100 flex items-center justify-between gap-3"
              >
                <span>{formDownloadNotice}</span>
                <button
                  type="button"
                  onClick={() => setFormDownloadNotice(null)}
                  aria-label="Dismiss notice"
                  className="text-amber-200 hover:text-white shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}
          </div>
        </section>

        {/* 7. PORTAL ACCESS SECTION (4 EQUAL CARDS) */}
        <section aria-label="Portal Access">
          <div className="flex items-center justify-between gap-2 mb-3.5">
            <h2 className="font-display text-lg sm:text-xl font-extrabold text-[#082653]">
              Portal Access
            </h2>
            <span className="text-xs font-semibold text-slate-500">
              Select your role to continue
            </span>
          </div>

          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-5 items-stretch">
            {/* Card 1: Admin Login */}
            <article className="bg-white rounded-2xl border border-slate-200/90 shadow-xs hover:shadow-md hover:-translate-y-0.5 transition-all flex flex-col overflow-hidden">
              <div className="bg-gradient-to-br from-[#0759C7] to-[#082653] text-white p-3.5 sm:p-5 flex-1 flex flex-col justify-between gap-3">
                <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-xl bg-white/15 border border-white/20 flex items-center justify-center shrink-0">
                  <Shield className="w-5 h-5 sm:w-6 sm:h-6 text-white" />
                </div>
                <div>
                  <h3 className="font-display text-sm sm:text-lg font-extrabold leading-tight">
                    Admin Login
                  </h3>
                  <p className="text-[11px] sm:text-xs text-blue-100 mt-1 leading-snug">
                    Authorised Administrator Access
                  </p>
                </div>
              </div>
              <div className="p-3 sm:p-4 bg-white space-y-2">
                <button
                  type="button"
                  onClick={() => openSignInModal('admin')}
                  className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-[#0759C7] hover:bg-[#0546A0] text-white font-bold text-xs sm:text-sm transition-colors flex items-center justify-center gap-1.5 whitespace-nowrap"
                >
                  <LogIn className="w-4 h-4 shrink-0" />
                  <span>Admin Login</span>
                </button>
                {needsInitialAdmin && onOpenAdminSetup && (
                  <button
                    type="button"
                    onClick={onOpenAdminSetup}
                    className="w-full min-h-[36px] px-2.5 py-1.5 rounded-lg text-[11px] font-semibold text-amber-900 bg-amber-50 hover:bg-amber-100 border border-amber-200 transition-colors"
                  >
                    First-Time Admin Setup
                  </button>
                )}
              </div>
            </article>

            {/* Card 2: User Login */}
            <article className="bg-white rounded-2xl border border-slate-200/90 shadow-xs hover:shadow-md hover:-translate-y-0.5 transition-all flex flex-col overflow-hidden">
              <div className="bg-gradient-to-br from-[#16A34A] to-[#15803D] text-white p-3.5 sm:p-5 flex-1 flex flex-col justify-between gap-3">
                <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-xl bg-white/15 border border-white/20 flex items-center justify-center shrink-0">
                  <UserRound className="w-5 h-5 sm:w-6 sm:h-6 text-white" />
                </div>
                <div>
                  <h3 className="font-display text-sm sm:text-lg font-extrabold leading-tight">
                    User Login
                  </h3>
                  <p className="text-[11px] sm:text-xs text-emerald-50 mt-1 leading-snug">
                    Registered User Access
                  </p>
                </div>
              </div>
              <div className="p-3 sm:p-4 bg-white">
                <button
                  type="button"
                  onClick={() => openSignInModal('user')}
                  className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-[#16A34A] hover:bg-[#15803D] text-white font-bold text-xs sm:text-sm transition-colors flex items-center justify-center gap-1.5 whitespace-nowrap"
                >
                  <LogIn className="w-4 h-4 shrink-0" />
                  <span>User Login</span>
                </button>
              </div>
            </article>

            {/* Card 3: Writer Login */}
            <article className="bg-white rounded-2xl border border-slate-200/90 shadow-xs hover:shadow-md hover:-translate-y-0.5 transition-all flex flex-col overflow-hidden">
              <div className="bg-gradient-to-br from-[#7C3AED] to-[#5B21B6] text-white p-3.5 sm:p-5 flex-1 flex flex-col justify-between gap-3">
                <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-xl bg-white/15 border border-white/20 flex items-center justify-center shrink-0">
                  <SquarePen className="w-5 h-5 sm:w-6 sm:h-6 text-white" />
                </div>
                <div>
                  <h3 className="font-display text-sm sm:text-lg font-extrabold leading-tight">
                    Writer Login
                  </h3>
                  <p className="text-[11px] sm:text-xs text-purple-100 mt-1 leading-snug">
                    Company / Unit Writer Access
                  </p>
                </div>
              </div>
              <div className="p-3 sm:p-4 bg-white">
                <button
                  type="button"
                  onClick={() => openSignInModal('writer')}
                  className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-[#7C3AED] hover:bg-[#6D28D9] text-white font-bold text-xs sm:text-sm transition-colors flex items-center justify-center gap-1.5 whitespace-nowrap"
                >
                  <LogIn className="w-4 h-4 shrink-0" />
                  <span>Writer Login</span>
                </button>
              </div>
            </article>

            {/* Card 4: New User Registration */}
            <article className="bg-white rounded-2xl border border-slate-200/90 shadow-xs hover:shadow-md hover:-translate-y-0.5 transition-all flex flex-col overflow-hidden">
              <div className="bg-gradient-to-br from-[#F59E0B] to-[#D97706] text-white p-3.5 sm:p-5 flex-1 flex flex-col justify-between gap-3">
                <div className="w-10 h-10 sm:w-11 sm:h-11 rounded-xl bg-white/20 border border-white/25 flex items-center justify-center shrink-0">
                  <UserPlus className="w-5 h-5 sm:w-6 sm:h-6 text-white" />
                </div>
                <div>
                  <h3 className="font-display text-sm sm:text-lg font-extrabold leading-tight">
                    New User Registration
                  </h3>
                  <p className="text-[11px] sm:text-xs text-amber-50 mt-1 leading-snug">
                    Register as User or Writer
                  </p>
                </div>
              </div>
              <div className="p-3 sm:p-4 bg-white">
                <button
                  type="button"
                  onClick={onOpenRegister}
                  className="w-full min-h-[44px] px-3 py-2 rounded-xl bg-[#D97706] hover:bg-[#B45309] text-white font-bold text-xs sm:text-sm transition-colors flex items-center justify-center gap-1.5 whitespace-nowrap"
                >
                  <UserPlus className="w-4 h-4 shrink-0" />
                  <span>Register Now</span>
                </button>
              </div>
            </article>
          </div>
        </section>

        {/* 8. PUBLIC INFORMATION LINKS */}
        <section aria-label="Public Information">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3.5">
            <button
              type="button"
              onClick={openAboutView}
              className="rounded-xl bg-white border border-slate-200/90 hover:border-[#0759C7]/45 hover:bg-[#F8FBFF] p-4 text-left transition-all flex items-center gap-3.5 group cursor-pointer"
            >
              <div className="w-10 h-10 rounded-xl bg-[#F0F6FC] text-[#0759C7] border border-blue-200/80 flex items-center justify-center shrink-0">
                <Info className="w-5 h-5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="font-display text-sm font-extrabold text-[#082653] group-hover:text-[#0759C7]">
                  About Portal
                </div>
                <div className="text-xs text-slate-600 truncate">
                  Unit ASG Nagpur medical reimbursement overview
                </div>
              </div>
              <ArrowRight className="w-4 h-4 text-slate-400 group-hover:text-[#0759C7] shrink-0" />
            </button>

            <button
              type="button"
              onClick={openUserGuide}
              className="rounded-xl bg-white border border-slate-200/90 hover:border-[#0759C7]/45 hover:bg-[#F8FBFF] p-4 text-left transition-all flex items-center gap-3.5 group cursor-pointer"
            >
              <div className="w-10 h-10 rounded-xl bg-emerald-50 text-[#16A34A] border border-emerald-200/80 flex items-center justify-center shrink-0">
                <BookOpen className="w-5 h-5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="font-display text-sm font-extrabold text-[#082653] group-hover:text-[#16A34A]">
                  User Guide
                </div>
                <div className="text-xs text-slate-600 truncate">
                  Step-by-step claim status &amp; portal guide
                </div>
              </div>
              <ArrowRight className="w-4 h-4 text-slate-400 group-hover:text-[#16A34A] shrink-0" />
            </button>

            <a
              href="tel:+917021257563"
              className="rounded-xl bg-white border border-slate-200/90 hover:border-[#0759C7]/45 hover:bg-[#F8FBFF] p-4 text-left transition-all flex items-center gap-3.5 group"
            >
              <div className="w-10 h-10 rounded-xl bg-amber-50 text-amber-700 border border-amber-200/80 flex items-center justify-center shrink-0">
                <Phone className="w-5 h-5" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="font-display text-sm font-extrabold text-[#082653] group-hover:text-[#0759C7]">
                  Helpline &amp; Support
                </div>
                <div className="text-xs font-bold text-[#0759C7] tabular-nums">
                  +91 7021257563
                </div>
              </div>
              <ArrowRight className="w-4 h-4 text-slate-400 group-hover:text-[#0759C7] shrink-0" />
            </a>
          </div>
        </section>

        {/* 9. COY WRITER CONTACT TICKER */}
        <CoyWriterContactsTicker localWritersFallback={localWritersFallback} />
      </main>
        </>
      )}

      {/* ==================== 10. PREMIUM FOOTER ==================== */}
      <footer className="mt-auto bg-[#082653] text-white">
        <div
          className="h-1.5 w-full bg-gradient-to-r from-[#FF9933] via-white to-[#138808]"
          aria-hidden="true"
        />
        <div className="max-w-[1400px] mx-auto px-4 sm:px-6 lg:px-8 py-5">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-center text-xs sm:text-sm">
            {/* Brand & Motto */}
            <div className="space-y-1">
              <div className="font-display text-sm sm:text-base font-extrabold text-white">
                CISF Medical Claim Portal
              </div>
              <div className="text-xs font-semibold text-[#FFD21F]">
                Safe • Secure • Transparent
              </div>
              <div className="text-xs text-blue-200 flex items-center gap-1.5">
                <MapPin className="w-3.5 h-3.5 text-[#FFD21F] shrink-0" />
                <span>CISF Unit ASG Nagpur &bull; Medical Reimbursement Portal</span>
              </div>
              <div className="text-[11px] text-blue-200/85">
                CGHS Rate Verifier Pawan (Unit Information Initiative)
              </div>
            </div>

            {/* Developer Credit */}
            <div className="md:border-x md:border-white/15 md:px-5 space-y-1">
              <div className="inline-flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-[#FFD21F]">
                <Code2 className="w-3.5 h-3.5 shrink-0" />
                <span>Designed &amp; Developed by</span>
              </div>
              <div className="font-bold text-white">ASI/Min Pawan Kumar Choubey</div>
              <div className="text-xs text-blue-200 italic">Together for Better Service</div>
            </div>

            {/* Support & Tricolour */}
            <div className="flex flex-col md:items-end gap-1.5">
              <a
                href="tel:+917021257563"
                className="inline-flex items-center gap-2 font-extrabold text-white hover:text-[#FFD21F] transition-colors tabular-nums"
              >
                <Phone className="w-4 h-4 text-[#FFD21F] shrink-0" />
                <span>+91 7021257563</span>
              </a>
              <span className="text-xs text-blue-200">
                Unit Medical Claim Section Support
              </span>
              <div className="pt-0.5 flex items-center gap-2.5">
                <span className="text-xs italic text-white/90">Serving the Nation with Pride</span>
                <IndianTricolourSvg />
              </div>
            </div>
          </div>
        </div>
      </footer>

      {/* ==================== USER GUIDE MODAL ==================== */}
      {guideDialogOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/65 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={closeUserGuide}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="public-info-modal-title"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-lg w-full overflow-hidden"
          >
            <div className="bg-gradient-to-r from-[#082653] to-[#0759C7] px-5 py-4 text-white border-b-[3px] border-[#FFD21F] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <BookOpen className="w-5 h-5 text-[#FFD21F]" />
                <h2 id="public-info-modal-title" className="font-display text-base sm:text-lg font-extrabold">
                  Portal User Guide — CISF ASG Nagpur
                </h2>
              </div>
              <button
                type="button"
                onClick={closeUserGuide}
                aria-label="Close dialog"
                className="p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/15 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 sm:p-6 space-y-4 text-sm text-slate-700 max-h-[80vh] overflow-y-auto">
              <div className="space-y-2.5 text-xs sm:text-sm">
                <div className="rounded-xl border border-slate-200 bg-[#F0F6FC] p-3">
                  <div className="font-bold text-[#082653]">1. Check CISF Nagpur Medical Claim Status (No Login Required)</div>
                  <p className="text-slate-600 mt-0.5">
                    Click <strong>Check Claim Status</strong> on the CISF Medical Claim Portal
                    homepage and enter your 9-digit CISF Number along with the last 4 digits of
                    your registered bank account.
                  </p>
                </div>
                <div className="rounded-xl border border-slate-200 bg-[#F8FBFF] p-3">
                  <div className="font-bold text-[#082653]">2. CISF Medical Claim Form Download (No Login Required)</div>
                  <p className="text-slate-600 mt-0.5">
                    Click <strong>Download Medical Claim Form</strong> in the blue homepage banner to
                    download the latest official blank PDF format directly. When multiple formats are
                    available, use <strong>Preview</strong> or <strong>Download</strong> from the list.
                  </p>
                </div>
                <div className="rounded-xl border border-slate-200 bg-[#F8FBFF] p-3">
                  <div className="font-bold text-[#082653]">3. Role-Based Portal Access</div>
                  <p className="text-slate-600 mt-0.5">
                    Use <strong>Admin Login</strong>, <strong>User Login</strong>, or{' '}
                    <strong>Writer Login</strong> with approved credentials, or apply via{' '}
                    <strong>New User Registration</strong>.
                  </p>
                </div>
              </div>

              <div className="space-y-2">
                <div className="text-xs font-bold uppercase tracking-wider text-slate-500">
                  Workflow Walkthrough Video
                </div>
                <video
                  controls
                  preload="metadata"
                  className="w-full rounded-xl border border-slate-200 bg-slate-950"
                  src="/user-workflow-guide.mp4"
                >
                  Your browser does not support video playback.
                </video>
              </div>

              <div className="pt-2 flex justify-end">
                <button
                  type="button"
                  onClick={closeUserGuide}
                  className="px-4 py-2 rounded-lg bg-[#082653] hover:bg-[#0759C7] text-white text-xs font-bold transition-colors"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ==================== MULTIPLE PUBLISHED MEDICAL FORMS MODAL ==================== */}
      {formsModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/65 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setFormsModalOpen(false)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="public-forms-modal-title"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-2xl w-full overflow-hidden"
          >
            <div className="bg-gradient-to-r from-[#082653] to-[#0759C7] px-5 py-4 text-white border-b-[3px] border-[#FFD21F] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <FileDown className="w-5 h-5 text-[#FFD21F] shrink-0" />
                <div className="min-w-0">
                  <h2 id="public-forms-modal-title" className="font-display text-base sm:text-lg font-extrabold truncate">
                    Medical Claim Forms (PDF)
                  </h2>
                  <p className="text-[11px] text-blue-100">
                    Free Download &bull; Latest Official Formats &bull; No Login Required
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setFormsModalOpen(false)}
                aria-label="Close forms dialog"
                className="p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/15 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-4 sm:p-5 max-h-[72vh] overflow-y-auto divide-y divide-slate-200">
              {publishedForms.map((form) => (
                <div
                  key={form.id}
                  className="py-3.5 first:pt-0 last:pb-0 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <FileText className="w-4 h-4 text-[#0759C7] shrink-0" />
                      <h3 className="font-display text-sm font-extrabold text-[#082653] break-words">
                        {form.title}
                      </h3>
                      <span className="px-1.5 py-0.5 rounded bg-blue-50 text-[#0759C7] border border-blue-200 text-[10px] font-bold tabular-nums">
                        v{form.version}
                      </span>
                    </div>
                    {form.description && (
                      <p className="text-xs text-slate-600 leading-relaxed">{form.description}</p>
                    )}
                    <div className="text-[11px] text-slate-500 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="font-medium text-slate-700 break-all">{form.fileName}</span>
                      <span>&bull;</span>
                      <span className="tabular-nums">{formatPdfFileSize(form.fileSizeBytes)}</span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => setPreviewForm(form)}
                      className="px-3 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-[#082653] text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Eye className="w-3.5 h-3.5 text-[#0759C7]" />
                      <span>Preview</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => triggerFormPdfDownload(form)}
                      className="px-3.5 py-2 rounded-lg bg-[#16A34A] hover:bg-[#15803D] text-white text-xs font-bold inline-flex items-center gap-1.5 shadow-xs cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" />
                      <span>Download</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* ==================== PUBLIC PDF PREVIEW MODAL ==================== */}
      {previewForm && (
        <div
          className="fixed inset-0 z-[60] bg-slate-900/75 backdrop-blur-[2px] flex items-center justify-center p-3 sm:p-6"
          onClick={() => setPreviewForm(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="public-pdf-preview-title"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-4xl w-full h-[85vh] flex flex-col overflow-hidden"
          >
            <div className="bg-gradient-to-r from-[#082653] to-[#0759C7] px-4 sm:px-5 py-3.5 text-white border-b-[3px] border-[#FFD21F] flex items-center justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <h3 id="public-pdf-preview-title" className="font-display text-sm sm:text-base font-extrabold truncate">
                  {previewForm.title}
                </h3>
                <div className="text-[11px] text-blue-100 truncate">
                  {previewForm.fileName} &bull; {formatPdfFileSize(previewForm.fileSizeBytes)}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => triggerFormPdfDownload(previewForm)}
                  className="px-3 py-1.5 rounded-lg bg-white hover:bg-emerald-50 text-[#15803D] text-xs font-extrabold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5 text-[#16A34A]" />
                  <span>Download PDF</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPreviewForm(null)}
                  aria-label="Close PDF preview"
                  className="p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/15"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            <div className="flex-1 bg-slate-100 relative overflow-hidden">
              <iframe
                title={`Preview ${previewForm.title}`}
                src={`/api/public/medical-forms/${encodeURIComponent(previewForm.id)}/file?disposition=inline&v=${encodeURIComponent(String(previewForm.version || 1))}`}
                className="w-full h-full border-0"
              />
            </div>

            <div className="px-4 py-2.5 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600 shrink-0">
              <span>If inline preview does not appear on your mobile browser, tap Download PDF above.</span>
              <button
                type="button"
                onClick={() => setPreviewForm(null)}
                className="px-3 py-1 rounded border border-slate-300 bg-white text-slate-700 font-semibold"
              >
                Close Preview
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== SIGN-IN MODAL (ADMIN, USER & WRITER LOGIN) ==================== */}
      {signInMode && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/65 backdrop-blur-[2px] flex items-center justify-center p-4"
          onClick={() => setSignInMode(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="portal-signin-heading"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-md w-full overflow-hidden"
          >
            {/* Modal Header */}
            <div
              className={`px-6 py-4 text-white flex items-center justify-between gap-3 border-b-4 border-[#FFD21F] ${
                signInMode === 'admin'
                  ? 'bg-gradient-to-r from-[#0759C7] to-[#082653]'
                  : signInMode === 'writer'
                    ? 'bg-gradient-to-r from-[#7C3AED] to-[#5B21B6]'
                    : 'bg-gradient-to-r from-[#16A34A] to-[#15803D]'
              }`}
            >
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-lg bg-white/15 flex items-center justify-center shrink-0">
                  {signInMode === 'admin' ? (
                    <Shield className="w-5 h-5" />
                  ) : signInMode === 'writer' ? (
                    <SquarePen className="w-5 h-5" />
                  ) : (
                    <UserRound className="w-5 h-5" />
                  )}
                </div>
                <div>
                  <h2 id="portal-signin-heading" className="font-display text-lg font-extrabold leading-tight">
                    {signInMode === 'admin'
                      ? 'Admin Login'
                      : signInMode === 'writer'
                        ? 'Writer Login'
                        : 'User Login'}
                  </h2>
                  <p className="text-xs text-white/90">
                    {signInMode === 'admin'
                      ? 'Administrator access to claim data & portal controls'
                      : signInMode === 'writer'
                        ? 'Sign in with your approved Writer credentials'
                        : 'Sign in with your approved account credentials'}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSignInMode(null)}
                aria-label="Close sign in dialog"
                className="p-1.5 rounded-lg text-white/80 hover:text-white hover:bg-white/15 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Modal Form */}
            <form onSubmit={handleSubmit} className="p-6 space-y-4">
              <div>
                <label
                  htmlFor="loginUsername"
                  className="text-sm font-medium text-slate-700 mb-1.5 block"
                >
                  Email or Username
                </label>
                <div className="relative">
                  <UserIcon className="w-4 h-4 absolute left-3.5 top-3.5 text-slate-400" />
                  <input
                    id="loginUsername"
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="Enter registered email or username"
                    required
                    autoFocus
                    autoComplete="username"
                    className="w-full pl-10 pr-4 py-2.5 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-[#0759C7] focus:border-[#0759C7] outline-none text-slate-900"
                  />
                </div>
              </div>

              <div>
                <label
                  htmlFor="loginPassword"
                  className="text-sm font-medium text-slate-700 mb-1.5 block"
                >
                  Password
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 absolute left-3.5 top-3.5 text-slate-400" />
                  <input
                    id="loginPassword"
                    type={showPassword ? 'text' : 'password'}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Enter password"
                    required
                    autoComplete="current-password"
                    className="w-full pl-10 pr-11 py-2.5 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-[#0759C7] focus:border-[#0759C7] outline-none text-slate-900"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((prev) => !prev)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-3 top-2.5 p-1 text-slate-400 hover:text-slate-600"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              <div className="flex items-center justify-between pt-0.5">
                <label className="flex items-center gap-2 text-sm text-slate-600 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                    className="rounded border-slate-300 text-[#0759C7] focus:ring-[#0759C7]"
                  />
                  <span>Remember me</span>
                </label>
                <button
                  type="button"
                  onClick={() => {
                    const currentMode = signInMode || undefined;
                    setSignInMode(null);
                    onOpenForgot(currentMode);
                  }}
                  className="text-sm font-medium text-[#0759C7] hover:underline whitespace-nowrap shrink-0"
                >
                  Forgot password?
                </button>
              </div>

              {registrationNotice?.status === 'pending' && (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 bg-amber-50 border border-amber-300 text-amber-900 text-sm p-3.5 rounded-lg"
                >
                  <Hourglass className="w-4 h-4 text-amber-700 mt-0.5 shrink-0" />
                  <span className="font-medium leading-snug">{registrationNotice.message}</span>
                </div>
              )}

              {registrationNotice?.status === 'rejected' && (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 bg-red-50 border border-red-300 text-red-900 text-sm p-3.5 rounded-lg"
                >
                  <AlertCircle className="w-4 h-4 text-red-700 mt-0.5 shrink-0" />
                  <div className="space-y-1.5">
                    <p className="font-medium leading-snug">{registrationNotice.message}</p>
                    {registrationNotice.reason && (
                      <p className="text-xs text-red-800 bg-red-100/70 border border-red-200 rounded px-2.5 py-1">
                        <span className="font-semibold">Reason:</span> {registrationNotice.reason}
                      </p>
                    )}
                  </div>
                </div>
              )}

              {errorMsg && (
                <div
                  role="alert"
                  className="flex items-start gap-2 bg-red-50 border border-red-200 text-red-800 text-sm p-3 rounded-lg"
                >
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                  <span>{errorMsg}</span>
                </div>
              )}

              {lockoutMsg && (
                <div
                  role="alert"
                  className="flex items-start gap-2 bg-amber-50 border border-amber-200 text-amber-900 text-sm p-3 rounded-lg"
                >
                  <Hourglass className="w-4 h-4 mt-0.5 shrink-0" />
                  <span>{lockoutMsg}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={submitting}
                className={`w-full py-2.5 px-4 rounded-lg text-sm font-semibold text-white transition-colors flex items-center justify-center gap-2 whitespace-nowrap disabled:opacity-60 ${
                  signInMode === 'admin'
                    ? 'bg-[#0759C7] hover:bg-[#0546A0]'
                    : signInMode === 'writer'
                      ? 'bg-[#7C3AED] hover:bg-[#6D28D9]'
                      : 'bg-[#16A34A] hover:bg-[#15803D]'
                }`}
              >
                <LogIn className="w-4 h-4 shrink-0" />
                <span>{submitting ? 'Signing In...' : 'Sign In Securely'}</span>
              </button>

              <div className="pt-2 border-t border-slate-100 flex flex-col gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setSignInMode(null);
                    onOpenRegister();
                  }}
                  className="w-full border border-slate-300 hover:bg-slate-50 text-slate-800 py-2 px-4 rounded-lg text-xs font-semibold transition-colors flex items-center justify-center gap-2 whitespace-nowrap"
                >
                  <UserPlus className="w-4 h-4 text-[#0759C7]" />
                  <span>New User? Register Account</span>
                </button>

                {needsInitialAdmin && onOpenAdminSetup && (
                  <button
                    type="button"
                    onClick={() => {
                      setSignInMode(null);
                      onOpenAdminSetup();
                    }}
                    className="w-full border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-900 py-2 px-4 rounded-lg text-xs font-semibold transition-colors flex items-center justify-center gap-2 whitespace-nowrap"
                  >
                    <Shield className="w-4 h-4 text-amber-700" />
                    <span>First-Time Admin Setup</span>
                  </button>
                )}
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
