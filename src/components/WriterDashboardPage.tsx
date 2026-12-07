import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Edit2,
  Eye,
  FileText,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Send,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  AppPage,
  NominalRollLookupResponse,
  User,
  WRITER_COY_OPTIONS,
  WriterClaimItem,
  WriterClaimStatus,
  WriterClaimSubmission,
  WriterVerificationChecklist,
  WriterVerificationDeclaration,
} from '../types/cghs';
import { inr } from '../utils/calculations';
import { extractSafeApiError, safeParseJsonResponse } from '../utils/safeJson';
import {
  WRITER_CLAIM_STATUS_BADGE,
  WRITER_VERIFICATION_CHECKBOXES,
  buildWriterClaimsSignature,
  buildWriterVerificationStatement,
  createEmptyVerificationChecklist,
  formatDateDDMMYYYY,
  getApplicationClaimItems,
  getApplicationGrandTotal,
  getApplicationTotalClaims,
  getReturnReason,
  getWriterPresentStatusMeta,
  isMandatoryVerificationComplete,
  notifyWriterClaimsUpdated,
  readLocalWriterClaims,
  validateWriterDraftItemsClient,
  writeLocalWriterClaims,
} from '../utils/writerClaimHelpers';
import {
  ConsolidatedForwardedClaimsTable,
  ForwardedApplicationDetailsModal,
} from './ConsolidatedForwardedClaimsTable';
import { readLocalNominalRoll } from './NominalRollUploadPage';

export {
  WRITER_CLAIM_STATUS_BADGE,
  formatDateDDMMYYYY,
  getApplicationClaimItems,
  getApplicationGrandTotal,
  getApplicationTotalClaims,
  getReturnReason,
  getWriterPresentStatusMeta,
  notifyWriterClaimsUpdated,
  readLocalWriterClaims,
  writeLocalWriterClaims,
};

function createClientSubmissionId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `sub_${crypto.randomUUID().replace(/-/g, '')}`;
  }
  return `sub_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
}

function sanitizePositiveAmountInput(raw: string): string {
  const cleaned = raw.replace(/[^0-9.]/g, '');
  const parts = cleaned.split('.');
  if (parts.length <= 1) return cleaned;
  return `${parts[0]}.${parts.slice(1).join('').slice(0, 2)}`;
}

export interface WriterWorkspaceContextValue {
  claims: WriterClaimSubmission[];
  loading: boolean;
  draftCount: number;
  forwardedActiveCount: number;
  returnedCount: number;
  hasUnsavedChanges: boolean;
  detailClaim: WriterClaimSubmission | null;
  setDetailClaim: React.Dispatch<React.SetStateAction<WriterClaimSubmission | null>>;

  // Builder state
  editingClaim: WriterClaimSubmission | null;
  draftClaims: WriterClaimItem[];
  editingDraftItemId: string | null;
  cisfNo: string;
  rank: string;
  personnelName: string;
  hospitalName: string;
  setHospitalName: React.Dispatch<React.SetStateAction<string>>;
  patientRelation: string;
  setPatientRelation: React.Dispatch<React.SetStateAction<string>>;
  amountInput: string;
  setAmountInput: React.Dispatch<React.SetStateAction<string>>;
  nominalStatus: 'idle' | 'loading' | 'verified' | 'not_found' | 'error';
  nominalError: string;
  isNominalVerified: boolean;
  parsedEntryAmount: number;
  draftGrandTotal: number;
  saving: boolean;
  busyId: string | null;

  // Bulk Verification modal state
  forwardModalTarget:
    | { mode: 'builder' }
    | { mode: 'quick'; claim: WriterClaimSubmission }
    | null;
  modalItems: WriterClaimItem[];
  modalGrandTotal: number;
  modalValidationError: string | null;
  verificationChecklist: WriterVerificationChecklist;
  setVerificationChecklist: React.Dispatch<React.SetStateAction<WriterVerificationChecklist>>;
  isDeclarationReadyForForward: boolean;

  // Unsaved confirmation modal state
  pendingDiscardAction: {
    title: string;
    message: string;
    confirmLabel: string;
    onConfirm: () => void;
  } | null;
  setPendingDiscardAction: React.Dispatch<
    React.SetStateAction<{
      title: string;
      message: string;
      confirmLabel: string;
      onConfirm: () => void;
    } | null>
  >;

  // Actions
  loadClaims: (silent?: boolean) => Promise<void>;
  handleCisfInputChange: (rawValue: string) => void;
  clearEntryFields: () => void;
  resetEntireBuilder: () => void;
  requestResetBuilder: () => void;
  handleAddOrUpdateClaim: () => void;
  handleEditDraftItem: (item: WriterClaimItem) => void;
  handleRemoveDraftItem: (itemId: string) => void;
  handleLoadApplicationForEdit: (
    claim: WriterClaimSubmission,
    onLoaded?: () => void
  ) => void;
  handleSubmitApplication: (
    forwardImmediately: boolean,
    declaration?: WriterVerificationDeclaration
  ) => Promise<void>;
  openBuilderForwardModal: () => void;
  openQuickForwardModal: (claim: WriterClaimSubmission) => void;
  closeForwardModal: () => void;
  handleConfirmVerifiedForward: () => Promise<void>;
}

interface UseWriterWorkspaceParams {
  enabled: boolean;
  currentUser: User | null;
  supabaseEnabled: boolean;
  sbFetch: (url: string, init?: RequestInit) => Promise<Response>;
  onLogAudit: (action: string, details: string) => void;
  onToast: (msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
}

export function useWriterWorkspace({
  enabled,
  currentUser,
  supabaseEnabled,
  sbFetch,
  onLogAudit,
  onToast,
}: UseWriterWorkspaceParams): WriterWorkspaceContextValue {
  const [claims, setClaims] = useState<WriterClaimSubmission[]>([]);
  const [loading, setLoading] = useState<boolean>(false);
  const [detailClaim, setDetailClaim] = useState<WriterClaimSubmission | null>(null);

  const [editingClaim, setEditingClaim] = useState<WriterClaimSubmission | null>(null);
  const [draftClaims, setDraftClaims] = useState<WriterClaimItem[]>([]);
  const [editingDraftItemId, setEditingDraftItemId] = useState<string | null>(null);
  const [clientSubmissionId, setClientSubmissionId] = useState<string>(() =>
    createClientSubmissionId()
  );

  const [cisfNo, setCisfNo] = useState('');
  const [rank, setRank] = useState('');
  const [personnelName, setPersonnelName] = useState('');
  const [hospitalName, setHospitalName] = useState('');
  const [patientRelation, setPatientRelation] = useState('');
  const [amountInput, setAmountInput] = useState('');

  const [nominalStatus, setNominalStatus] = useState<
    'idle' | 'loading' | 'verified' | 'not_found' | 'error'
  >('idle');
  const [nominalVerifiedCisf, setNominalVerifiedCisf] = useState('');
  const [nominalError, setNominalError] = useState('');
  const lookupSeqRef = useRef(0);

  const [saving, setSaving] = useState(false);
  const submittingRef = useRef(false);
  const [forwardModalTarget, setForwardModalTarget] = useState<
    { mode: 'builder' } | { mode: 'quick'; claim: WriterClaimSubmission } | null
  >(null);
  const [verificationChecklist, setVerificationChecklist] = useState<WriterVerificationChecklist>(
    () => createEmptyVerificationChecklist()
  );
  const [verifiedClaimsSnapshot, setVerifiedClaimsSnapshot] = useState<string>('');

  const [busyId, setBusyId] = useState<string | null>(null);
  const quickForwardRef = useRef(false);
  const [pendingDiscardAction, setPendingDiscardAction] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    onConfirm: () => void;
  } | null>(null);

  const currentUsername = currentUser?.username || '';
  const currentUserId = currentUser?.id || currentUsername;
  const currentUserFullName = currentUser?.fullName || '';
  const currentUserCoy = currentUser?.coy || WRITER_COY_OPTIONS[0];

  const clearEntryFields = useCallback(() => {
    lookupSeqRef.current += 1;
    setEditingDraftItemId(null);
    setCisfNo('');
    setRank('');
    setPersonnelName('');
    setNominalStatus('idle');
    setNominalVerifiedCisf('');
    setNominalError('');
    setHospitalName('');
    setPatientRelation('');
    setAmountInput('');
  }, []);

  const resetVerificationState = useCallback(() => {
    setVerificationChecklist(createEmptyVerificationChecklist());
    setVerifiedClaimsSnapshot('');
  }, []);

  const resetEntireBuilder = useCallback(() => {
    setEditingClaim(null);
    setDraftClaims([]);
    setClientSubmissionId(createClientSubmissionId());
    clearEntryFields();
    setForwardModalTarget(null);
    resetVerificationState();
  }, [clearEntryFields, resetVerificationState]);

  const loadClaims = useCallback(
    async (silent = false) => {
      if (!enabled || !currentUsername) {
        setClaims([]);
        setLoading(false);
        return;
      }
      if (!silent) {
        setLoading(true);
      }
      if (!supabaseEnabled) {
        const local = readLocalWriterClaims().filter(
          (c) => c.writerUsername.toLowerCase() === currentUsername.toLowerCase()
        );
        setClaims(local);
        if (!silent) {
          setLoading(false);
        }
        return;
      }

      try {
        const resp = await sbFetch('/api/writer/claims');
        const { data, rawText, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          claims?: WriterClaimSubmission[];
          error?: string;
        }>(resp);
        if (!resp.ok || !isJson) {
          if (!silent) {
            onToast(
              extractSafeApiError(resp, data, rawText, 'Unable to load Writer claims.'),
              'error'
            );
          }
        } else {
          setClaims(Array.isArray(data?.claims) ? data.claims : []);
        }
      } catch {
        if (!silent) {
          onToast('Unable to reach server while loading Writer claims.', 'error');
        }
      } finally {
        if (!silent) {
          setLoading(false);
        }
      }
    },
    [enabled, currentUsername, supabaseEnabled, sbFetch, onToast]
  );

  // Reset workspace when Writer signs out or switches user
  useEffect(() => {
    if (!enabled || !currentUsername) {
      setClaims([]);
      setDetailClaim(null);
      setPendingDiscardAction(null);
      resetEntireBuilder();
      return;
    }
    void loadClaims(false);
  }, [enabled, currentUsername, loadClaims, resetEntireBuilder]);

  useEffect(() => {
    if (!enabled || !currentUsername) return;
    const handleSilentRefresh = () => {
      void loadClaims(true);
    };
    const handleVisibility = () => {
      if (typeof document !== 'undefined' && !document.hidden) {
        void loadClaims(true);
      }
    };

    window.addEventListener('cisf:writer-claims-updated', handleSilentRefresh);
    window.addEventListener('focus', handleSilentRefresh);
    document.addEventListener('visibilitychange', handleVisibility);

    let bc: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        bc = new BroadcastChannel('cisf-writer-claims');
        bc.onmessage = () => {
          void loadClaims(true);
        };
      } catch {
        bc = null;
      }
    }

    const pollId = window.setInterval(() => {
      if (!document.hidden) {
        void loadClaims(true);
      }
    }, 15000);

    return () => {
      window.removeEventListener('cisf:writer-claims-updated', handleSilentRefresh);
      window.removeEventListener('focus', handleSilentRefresh);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.clearInterval(pollId);
      if (bc) bc.close();
    };
  }, [enabled, currentUsername, loadClaims]);

  // Automatic Nominal Roll lookup when a valid 9-digit CISF No. is entered
  useEffect(() => {
    if (!enabled) return;
    const cleanCisf = cisfNo.trim();
    if (!/^\d{9}$/.test(cleanCisf)) {
      return;
    }

    const seq = ++lookupSeqRef.current;
    const controller = new AbortController();
    setNominalStatus('loading');
    setNominalError('');
    setNominalVerifiedCisf('');
    setRank('');
    setPersonnelName('');

    const runLookup = async () => {
      if (!supabaseEnabled) {
        const localMap = readLocalNominalRoll();
        const found = localMap[cleanCisf];
        if (lookupSeqRef.current !== seq) return;
        if (found && found.rank && found.fullName) {
          setRank(found.rank);
          setPersonnelName(found.fullName);
          setNominalVerifiedCisf(cleanCisf);
          setNominalStatus('verified');
        } else {
          setRank('');
          setPersonnelName('');
          setNominalVerifiedCisf('');
          setNominalStatus('not_found');
          setNominalError('CISF No. not found in Nominal Roll. Please contact Admin/User.');
        }
        return;
      }

      try {
        const resp = await sbFetch(
          `/api/nominal-roll/lookup?cisfNo=${encodeURIComponent(cleanCisf)}`,
          { signal: controller.signal, cache: 'no-store' }
        );
        const { data, rawText, isJson } = await safeParseJsonResponse<
          NominalRollLookupResponse & { error?: string }
        >(resp);
        if (lookupSeqRef.current !== seq || controller.signal.aborted) return;

        if (!resp.ok || !isJson || !data?.ok) {
          setRank('');
          setPersonnelName('');
          setNominalVerifiedCisf('');
          setNominalStatus('error');
          setNominalError(
            extractSafeApiError(resp, data, rawText, 'Unable to verify CISF No. in Nominal Roll.')
          );
          return;
        }

        if (data.found && data.rank && data.fullName) {
          setRank(data.rank);
          setPersonnelName(data.fullName);
          setNominalVerifiedCisf(cleanCisf);
          setNominalStatus('verified');
          setNominalError('');
        } else {
          setRank('');
          setPersonnelName('');
          setNominalVerifiedCisf('');
          setNominalStatus('not_found');
          setNominalError(
            data.message || 'CISF No. not found in Nominal Roll. Please contact Admin/User.'
          );
        }
      } catch (err) {
        if ((err as { name?: string } | null)?.name === 'AbortError') return;
        if (lookupSeqRef.current !== seq) return;
        setRank('');
        setPersonnelName('');
        setNominalVerifiedCisf('');
        setNominalStatus('error');
        setNominalError('Unable to verify CISF No. against Nominal Roll. Please retry.');
      }
    };

    void runLookup();
    return () => {
      controller.abort();
    };
  }, [enabled, cisfNo, supabaseEnabled, sbFetch]);

  const handleCisfInputChange = useCallback((rawValue: string) => {
    const nextCisf = rawValue.replace(/\D/g, '').slice(0, 9);
    lookupSeqRef.current += 1;
    setCisfNo(nextCisf);
    setRank('');
    setPersonnelName('');
    setNominalVerifiedCisf('');
    setNominalError('');
    if (nextCisf.length < 9) {
      setNominalStatus('idle');
    }
  }, []);

  const isNominalVerified =
    nominalStatus === 'verified' &&
    nominalVerifiedCisf === cisfNo.trim() &&
    Boolean(rank.trim()) &&
    Boolean(personnelName.trim());

  const parsedEntryAmount = useMemo(() => {
    if (!amountInput.trim()) return NaN;
    const n = Number(amountInput);
    return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : NaN;
  }, [amountInput]);

  const draftGrandTotal = useMemo(
    () =>
      Math.round(
        draftClaims.reduce((sum, item) => sum + (Number(item.amountClaimed) || 0), 0) * 100
      ) / 100,
    [draftClaims]
  );

  const draftClaimsSignature = useMemo(
    () => buildWriterClaimsSignature(draftClaims),
    [draftClaims]
  );

  useEffect(() => {
    setVerificationChecklist(createEmptyVerificationChecklist());
    setVerifiedClaimsSnapshot('');
    setForwardModalTarget((prev) => (prev?.mode === 'builder' ? null : prev));
  }, [draftClaimsSignature]);

  const hasUnsavedChanges = useMemo(() => {
    if (!enabled) return false;
    const hasFieldInput = Boolean(
      cisfNo.trim() ||
        hospitalName.trim() ||
        patientRelation.trim() ||
        amountInput.trim() ||
        editingDraftItemId
    );
    if (hasFieldInput) return true;
    if (!editingClaim) {
      return draftClaims.length > 0;
    }
    const baseSig = buildWriterClaimsSignature(getApplicationClaimItems(editingClaim));
    return draftClaimsSignature !== baseSig;
  }, [
    enabled,
    cisfNo,
    hospitalName,
    patientRelation,
    amountInput,
    editingDraftItemId,
    editingClaim,
    draftClaims.length,
    draftClaimsSignature,
  ]);

  const requestResetBuilder = useCallback(() => {
    if (saving) return;
    if (hasUnsavedChanges) {
      setPendingDiscardAction({
        title: 'Discard Unsaved Application Data?',
        message:
          'You have unsaved claim entries or edits in the Medical Application Form. Resetting will clear this unsaved work.',
        confirmLabel: 'Reset Form',
        onConfirm: () => {
          resetEntireBuilder();
          setPendingDiscardAction(null);
        },
      });
      return;
    }
    resetEntireBuilder();
  }, [saving, hasUnsavedChanges, resetEntireBuilder]);

  const modalItems = useMemo(() => {
    if (!forwardModalTarget) return [];
    return forwardModalTarget.mode === 'builder'
      ? draftClaims
      : getApplicationClaimItems(forwardModalTarget.claim);
  }, [forwardModalTarget, draftClaims]);

  const modalGrandTotal = useMemo(
    () =>
      Math.round(
        modalItems.reduce((sum, item) => sum + (Number(item.amountClaimed) || 0), 0) * 100
      ) / 100,
    [modalItems]
  );

  const modalCurrentSignature = useMemo(
    () => buildWriterClaimsSignature(modalItems),
    [modalItems]
  );

  const modalValidationError = useMemo(() => {
    if (!forwardModalTarget) return null;
    if (forwardModalTarget.mode === 'builder' && editingDraftItemId) {
      return 'Please finish or cancel editing the selected claim row before forwarding.';
    }
    const itemError = validateWriterDraftItemsClient(modalItems);
    if (itemError) return itemError;
    if (!supabaseEnabled) {
      const localNom = readLocalNominalRoll();
      for (const it of modalItems) {
        const nom = localNom[it.cisfNo];
        if (!nom || !nom.rank || !nom.fullName) {
          return `CISF No. not found in Nominal Roll. Please contact Admin/User. (${it.cisfNo})`;
        }
      }
    }
    return null;
  }, [forwardModalTarget, editingDraftItemId, modalItems, supabaseEnabled]);

  const isDeclarationReadyForForward = Boolean(
    forwardModalTarget &&
      modalItems.length > 0 &&
      !modalValidationError &&
      verifiedClaimsSnapshot &&
      modalCurrentSignature === verifiedClaimsSnapshot &&
      isMandatoryVerificationComplete(verificationChecklist)
  );

  const handleAddOrUpdateClaim = useCallback(() => {
    const cleanCisf = cisfNo.trim();
    const cleanRank = rank.trim();
    const cleanName = personnelName.trim();
    const cleanHospital = hospitalName.replace(/\s+/g, ' ').trim();
    const cleanPatient = patientRelation.replace(/\s+/g, ' ').trim();

    if (!/^\d{9}$/.test(cleanCisf)) {
      onToast('Please enter a valid 9-digit CISF No.', 'error');
      return;
    }
    if (!isNominalVerified || !cleanRank || !cleanName) {
      onToast('CISF No. not found in Nominal Roll. Please contact Admin/User.', 'error');
      return;
    }
    if (cleanHospital.length < 2) {
      onToast('Please enter the Name of Hospital/Laboratory.', 'error');
      return;
    }
    if (cleanPatient.length < 2) {
      onToast('Please enter Patient Name & Relation.', 'error');
      return;
    }
    if (!Number.isFinite(parsedEntryAmount) || parsedEntryAmount <= 0) {
      onToast('Please enter a valid positive numeric Amount.', 'error');
      return;
    }

    if (editingDraftItemId) {
      setDraftClaims((prev) =>
        prev.map((item) =>
          item.id === editingDraftItemId
            ? {
                ...item,
                cisfNo: cleanCisf,
                rank: cleanRank,
                personnelName: cleanName,
                hospitalName: cleanHospital,
                patientRelation: cleanPatient,
                amountClaimed: parsedEntryAmount,
              }
            : item
        )
      );
      onToast('Claim record updated in preview table.', 'success');
    } else {
      if (draftClaims.length >= 100) {
        onToast('Maximum 100 claim records allowed per application.', 'error');
        return;
      }
      const nextItem: WriterClaimItem = {
        id: `ci_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        cisfNo: cleanCisf,
        rank: cleanRank,
        personnelName: cleanName,
        hospitalName: cleanHospital,
        patientRelation: cleanPatient,
        amountClaimed: parsedEntryAmount,
      };
      setDraftClaims((prev) => [...prev, nextItem]);
      onToast(`Claim added (${cleanCisf} · ${inr(parsedEntryAmount)}).`, 'success');
    }

    clearEntryFields();
    resetVerificationState();
  }, [
    cisfNo,
    rank,
    personnelName,
    hospitalName,
    patientRelation,
    isNominalVerified,
    parsedEntryAmount,
    editingDraftItemId,
    draftClaims.length,
    onToast,
    clearEntryFields,
    resetVerificationState,
  ]);

  const handleEditDraftItem = useCallback(
    (item: WriterClaimItem) => {
      lookupSeqRef.current += 1;
      resetVerificationState();
      setEditingDraftItemId(item.id);
      setCisfNo(item.cisfNo);
      setRank('');
      setPersonnelName('');
      setNominalStatus('idle');
      setNominalVerifiedCisf('');
      setNominalError('');
      setHospitalName(item.hospitalName);
      setPatientRelation(item.patientRelation);
      setAmountInput(item.amountClaimed.toFixed(2));
    },
    [resetVerificationState]
  );

  const handleRemoveDraftItem = useCallback(
    (itemId: string) => {
      resetVerificationState();
      setDraftClaims((prev) => prev.filter((item) => item.id !== itemId));
      if (editingDraftItemId === itemId) {
        clearEntryFields();
      }
    },
    [editingDraftItemId, clearEntryFields, resetVerificationState]
  );

  const applyLoadApplicationForEdit = useCallback(
    (claim: WriterClaimSubmission, onLoaded?: () => void) => {
      const items = getApplicationClaimItems(claim);
      resetVerificationState();
      setForwardModalTarget(null);
      setEditingClaim(claim);
      setDraftClaims(items);
      setClientSubmissionId(claim.clientSubmissionId || createClientSubmissionId());
      clearEntryFields();
      onLoaded?.();
    },
    [clearEntryFields, resetVerificationState]
  );

  const handleLoadApplicationForEdit = useCallback(
    (claim: WriterClaimSubmission, onLoaded?: () => void) => {
      if (hasUnsavedChanges && editingClaim?.id !== claim.id) {
        setPendingDiscardAction({
          title: 'Replace Unsaved Application Entry?',
          message:
            'You have unsaved work in the Medical Application Entry form. Loading this application for editing will replace your current unsaved entries.',
          confirmLabel: 'Load for Editing',
          onConfirm: () => {
            applyLoadApplicationForEdit(claim, onLoaded);
            setPendingDiscardAction(null);
          },
        });
        return;
      }
      applyLoadApplicationForEdit(claim, onLoaded);
    },
    [hasUnsavedChanges, editingClaim?.id, applyLoadApplicationForEdit]
  );

  const openBuilderForwardModal = useCallback(() => {
    if (saving || submittingRef.current) return;
    if (draftClaims.length === 0) {
      onToast('Please add at least one claim record using "Add Claim".', 'error');
      return;
    }
    if (editingDraftItemId) {
      onToast('Please finish or cancel editing the selected claim row before forwarding.', 'warning');
      return;
    }
    const validationErr = validateWriterDraftItemsClient(draftClaims);
    if (validationErr) {
      onToast(validationErr, 'error');
      return;
    }
    if (!supabaseEnabled) {
      const localNom = readLocalNominalRoll();
      for (const it of draftClaims) {
        const nom = localNom[it.cisfNo];
        if (!nom || !nom.rank || !nom.fullName) {
          onToast(
            `CISF No. not found in Nominal Roll. Please contact Admin/User. (${it.cisfNo})`,
            'error'
          );
          return;
        }
      }
    }
    setVerificationChecklist(createEmptyVerificationChecklist());
    setVerifiedClaimsSnapshot(draftClaimsSignature);
    setForwardModalTarget({ mode: 'builder' });
  }, [saving, draftClaims, editingDraftItemId, supabaseEnabled, draftClaimsSignature, onToast]);

  const openQuickForwardModal = useCallback(
    (claim: WriterClaimSubmission) => {
      if (busyId || quickForwardRef.current || saving || submittingRef.current) return;
      if (claim.status !== 'Received' && claim.status !== 'Returned') {
        onToast('Only Draft or Returned applications can be forwarded.', 'error');
        return;
      }
      const items = getApplicationClaimItems(claim);
      const validationErr = validateWriterDraftItemsClient(items);
      if (validationErr) {
        onToast(validationErr, 'error');
        return;
      }
      if (!supabaseEnabled) {
        const localNom = readLocalNominalRoll();
        for (const it of items) {
          const nom = localNom[it.cisfNo];
          if (!nom || !nom.rank || !nom.fullName) {
            onToast(
              `CISF No. not found in Nominal Roll. Please contact Admin/User. (${it.cisfNo})`,
              'error'
            );
            return;
          }
        }
      }
      setVerificationChecklist(createEmptyVerificationChecklist());
      setVerifiedClaimsSnapshot(buildWriterClaimsSignature(items));
      setForwardModalTarget({ mode: 'quick', claim });
    },
    [busyId, saving, supabaseEnabled, onToast]
  );

  const closeForwardModal = useCallback(() => {
    if (saving || Boolean(busyId)) return;
    setForwardModalTarget(null);
    resetVerificationState();
  }, [saving, busyId, resetVerificationState]);

  const buildVerificationDeclarationPayload = useCallback(
    (
      items: WriterClaimItem[],
      checklist: WriterVerificationChecklist,
      nowIso: string
    ): WriterVerificationDeclaration => ({
      statement: buildWriterVerificationStatement(items.length),
      checklist: {
        individualSignatureAvailable: checklist.individualSignatureAvailable === true,
        amountTalliedWithBills: checklist.amountTalliedWithBills === true,
        billSummaryAvailable: checklist.billSummaryAvailable === true,
        originalDocumentsAttached: checklist.originalDocumentsAttached === true,
        coupleCaseDeclarationsSubmitted: Boolean(checklist.coupleCaseDeclarationsSubmitted),
      },
      mandatoryConfirmed: isMandatoryVerificationComplete(checklist),
      writerUserId: currentUserId,
      writerUsername: currentUsername,
      writerName: currentUserFullName,
      writerCoy: String(currentUserCoy),
      verifiedClaimIds: items.map((it) => it.id),
      totalClaimCount: items.length,
      declaredAt: nowIso,
      forwardedAt: nowIso,
    }),
    [currentUserId, currentUsername, currentUserFullName, currentUserCoy]
  );

  const handleSubmitApplication = useCallback(
    async (forwardImmediately: boolean, declaration?: WriterVerificationDeclaration) => {
      if (submittingRef.current || saving) return;
      if (draftClaims.length === 0) {
        onToast('Please add at least one claim record using "Add Claim".', 'error');
        return;
      }
      if (editingDraftItemId) {
        onToast('Please finish or cancel editing the selected claim row before submitting.', 'warning');
        return;
      }
      if (forwardImmediately) {
        if (
          !declaration ||
          !isMandatoryVerificationComplete(declaration.checklist) ||
          declaration.totalClaimCount !== draftClaims.length ||
          buildWriterClaimsSignature(draftClaims) !== verifiedClaimsSnapshot
        ) {
          onToast(
            'Bulk Verification & Declaration must be confirmed for all current claims before forwarding.',
            'error'
          );
          openBuilderForwardModal();
          return;
        }
      }

      submittingRef.current = true;
      setSaving(true);
      const nowIso = new Date().toISOString();
      const nextStatus: WriterClaimStatus = forwardImmediately ? 'Forwarded' : 'Received';
      const primary = draftClaims[0];
      const autoRef =
        editingClaim?.billNo ||
        `APP-${nowIso.slice(0, 10).replace(/-/g, '')}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

      try {
        if (!supabaseEnabled) {
          const localNom = readLocalNominalRoll();
          const verifiedItems: WriterClaimItem[] = [];
          for (const item of draftClaims) {
            const nom = localNom[item.cisfNo];
            if (!nom || !nom.rank || !nom.fullName) {
              onToast(
                `CISF No. not found in Nominal Roll. Please contact Admin/User. (${item.cisfNo})`,
                'error'
              );
              return;
            }
            const amt = Number(item.amountClaimed);
            if (!Number.isFinite(amt) || amt <= 0) {
              onToast(`Invalid positive Amount for CISF ${item.cisfNo}.`, 'error');
              return;
            }
            verifiedItems.push({
              ...item,
              rank: nom.rank,
              personnelName: nom.fullName,
              amountClaimed: Math.round(amt * 100) / 100,
            });
          }
          const grandTotal =
            Math.round(verifiedItems.reduce((s, it) => s + it.amountClaimed, 0) * 100) / 100;
          const all = readLocalWriterClaims();

          if (!editingClaim && all.some((c) => c.clientSubmissionId === clientSubmissionId)) {
            onToast('Application already submitted.', 'info');
            resetEntireBuilder();
            return;
          }

          if (editingClaim) {
            const finalDeclaration =
              forwardImmediately && declaration
                ? {
                    ...declaration,
                    verifiedClaimIds: verifiedItems.map((it) => it.id),
                    totalClaimCount: verifiedItems.length,
                    declaredAt: nowIso,
                    forwardedAt: nowIso,
                  }
                : null;
            const updated: WriterClaimSubmission = {
              ...editingClaim,
              cisfNo: verifiedItems[0].cisfNo,
              rank: verifiedItems[0].rank,
              personnelName: verifiedItems[0].personnelName,
              hospitalName: verifiedItems[0].hospitalName,
              patientRelation: verifiedItems[0].patientRelation,
              amountClaimed: grandTotal,
              claimItems: verifiedItems,
              totalClaims: verifiedItems.length,
              status: nextStatus,
              forwardedAt: forwardImmediately ? nowIso : editingClaim.forwardedAt,
              verificationDeclaration: finalDeclaration,
              updatedAt: nowIso,
              statusHistory: [
                ...(editingClaim.statusHistory || []),
                {
                  status: nextStatus,
                  by: currentUsername,
                  at: nowIso,
                  remarks: forwardImmediately
                    ? `Forwarded to Unit Administration (${verifiedItems.length} claim${verifiedItems.length === 1 ? '' : 's'}) with Bulk Verification & Declaration`
                    : `Saved draft (${verifiedItems.length} claim${verifiedItems.length === 1 ? '' : 's'})`,
                  ...(forwardImmediately && finalDeclaration
                    ? { verificationDeclaration: finalDeclaration }
                    : editingClaim.verificationDeclaration
                      ? { declarationInvalidated: true }
                      : {}),
                },
              ],
            };
            const nextAll = all.map((c) => (c.id === editingClaim.id ? updated : c));
            writeLocalWriterClaims(nextAll);
            setClaims(
              nextAll.filter(
                (c) => c.writerUsername.toLowerCase() === currentUsername.toLowerCase()
              )
            );
            onLogAudit(
              forwardImmediately ? 'WRITER_CLAIM_FORWARD' : 'WRITER_CLAIM_EDIT',
              `${forwardImmediately ? 'Forwarded' : 'Updated'} application ${updated.billNo} (${verifiedItems.length} claims, ${inr(grandTotal)})`
            );
            onToast(
              forwardImmediately
                ? `Application ${updated.billNo} forwarded to Unit Administration (${verifiedItems.length} claims).`
                : `Draft application ${updated.billNo} updated.`,
              'success'
            );
            if (forwardImmediately) notifyWriterClaimsUpdated();
          } else {
            const finalDeclaration =
              forwardImmediately && declaration
                ? {
                    ...declaration,
                    verifiedClaimIds: verifiedItems.map((it) => it.id),
                    totalClaimCount: verifiedItems.length,
                    declaredAt: nowIso,
                    forwardedAt: nowIso,
                  }
                : null;
            const created: WriterClaimSubmission = {
              id: `wc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
              writerUserId: currentUserId,
              writerUsername: currentUsername,
              writerName: currentUserFullName,
              writerCoy: currentUserCoy,
              cisfNo: verifiedItems[0].cisfNo,
              rank: verifiedItems[0].rank,
              personnelName: verifiedItems[0].personnelName,
              patientRelation: verifiedItems[0].patientRelation,
              hospitalName: verifiedItems[0].hospitalName,
              billNo: autoRef,
              billDate: nowIso.slice(0, 10),
              treatmentDetails: '',
              amountClaimed: grandTotal,
              claimItems: verifiedItems,
              totalClaims: verifiedItems.length,
              clientSubmissionId,
              remarks: '',
              status: nextStatus,
              forwardedAt: forwardImmediately ? nowIso : null,
              verificationDeclaration: finalDeclaration,
              reviewedBy: null,
              reviewedAt: null,
              unitRemarks: '',
              createdAt: nowIso,
              updatedAt: nowIso,
              statusHistory: [
                {
                  status: 'Received',
                  by: currentUsername,
                  at: nowIso,
                  remarks: `Application logged with ${verifiedItems.length} claim${verifiedItems.length === 1 ? '' : 's'}`,
                },
                ...(forwardImmediately && finalDeclaration
                  ? [
                      {
                        status: 'Forwarded' as const,
                        by: currentUsername,
                        at: nowIso,
                        remarks: `Forwarded to Unit Administration (${verifiedItems.length} claim${verifiedItems.length === 1 ? '' : 's'}) with Bulk Verification & Declaration`,
                        verificationDeclaration: finalDeclaration,
                      },
                    ]
                  : []),
              ],
            };
            const nextAll = [created, ...all];
            writeLocalWriterClaims(nextAll);
            setClaims(
              nextAll.filter(
                (c) => c.writerUsername.toLowerCase() === currentUsername.toLowerCase()
              )
            );
            onLogAudit(
              forwardImmediately ? 'WRITER_CLAIM_FORWARD' : 'WRITER_CLAIM_CREATE',
              `${forwardImmediately ? 'Forwarded' : 'Saved'} application ${autoRef} (${verifiedItems.length} claims, ${inr(grandTotal)})`
            );
            onToast(
              forwardImmediately
                ? `Application ${autoRef} forwarded to Unit Administration (${verifiedItems.length} claims).`
                : `Application saved under Saved Drafts.`,
              'success'
            );
            if (forwardImmediately) notifyWriterClaimsUpdated();
          }
          resetEntireBuilder();
          return;
        }

        const payloadClaims = draftClaims.map((it) => ({
          id: it.id,
          cisfNo: it.cisfNo,
          hospitalName: it.hospitalName,
          patientRelation: it.patientRelation,
          amountClaimed: it.amountClaimed,
        }));

        if (editingClaim) {
          const saveResp = await sbFetch(
            `/api/writer/claims/${encodeURIComponent(editingClaim.id)}`,
            {
              method: 'PUT',
              body: JSON.stringify({
                action: 'save',
                claims: payloadClaims,
              }),
            }
          );
          const { data: savedData, rawText, isJson } = await safeParseJsonResponse<{
            ok?: boolean;
            claim?: WriterClaimSubmission;
            error?: string;
          }>(saveResp);
          if (!saveResp.ok || !isJson || !savedData?.claim) {
            onToast(
              extractSafeApiError(saveResp, savedData, rawText, 'Failed to update application.'),
              'error'
            );
            return;
          }

          let finalClaim = savedData.claim;
          if (forwardImmediately && declaration) {
            const savedItems = getApplicationClaimItems(finalClaim);
            const forwardDeclaration: WriterVerificationDeclaration = {
              ...declaration,
              verifiedClaimIds: savedItems.map((it) => it.id),
              totalClaimCount: savedItems.length,
            };
            const fwdResp = await sbFetch(
              `/api/writer/claims/${encodeURIComponent(editingClaim.id)}`,
              {
                method: 'PUT',
                body: JSON.stringify({
                  action: 'forward',
                  verificationDeclaration: forwardDeclaration,
                }),
              }
            );
            const { data: fwdData, rawText: fwdRaw, isJson: fwdJson } =
              await safeParseJsonResponse<{
                ok?: boolean;
                claim?: WriterClaimSubmission;
                error?: string;
              }>(fwdResp);
            if (!fwdResp.ok || !fwdJson || !fwdData?.claim) {
              onToast(
                extractSafeApiError(
                  fwdResp,
                  fwdData,
                  fwdRaw,
                  'Application saved, but forwarding failed.'
                ),
                'error'
              );
              setClaims((prev) => prev.map((c) => (c.id === editingClaim.id ? finalClaim : c)));
              return;
            }
            finalClaim = fwdData.claim;
          }

          setClaims((prev) => prev.map((c) => (c.id === editingClaim.id ? finalClaim : c)));
          onLogAudit(
            forwardImmediately ? 'WRITER_CLAIM_FORWARD' : 'WRITER_CLAIM_EDIT',
            `${forwardImmediately ? 'Forwarded' : 'Updated'} application ${finalClaim.billNo || finalClaim.id} (${getApplicationTotalClaims(finalClaim)} claims)`
          );
          onToast(
            forwardImmediately
              ? `Application forwarded to Unit Administration (${getApplicationTotalClaims(finalClaim)} claims).`
              : 'Application draft updated.',
            'success'
          );
          if (forwardImmediately) notifyWriterClaimsUpdated();
        } else {
          const resp = await sbFetch('/api/writer/claims', {
            method: 'POST',
            body: JSON.stringify({
              claims: payloadClaims,
              clientSubmissionId,
              cisfNo: primary.cisfNo,
              hospitalName: primary.hospitalName,
              patientRelation: primary.patientRelation,
              amountClaimed: draftGrandTotal,
              forwardImmediately,
              ...(forwardImmediately && declaration ? { verificationDeclaration: declaration } : {}),
            }),
          });
          const { data, rawText, isJson } = await safeParseJsonResponse<{
            ok?: boolean;
            claim?: WriterClaimSubmission;
            duplicatePrevented?: boolean;
            error?: string;
          }>(resp);
          if (!resp.ok || !isJson || !data?.claim) {
            onToast(
              extractSafeApiError(resp, data, rawText, 'Failed to submit application.'),
              'error'
            );
            return;
          }
          setClaims((prev) => {
            const exists = prev.some((c) => c.id === data.claim!.id);
            return exists
              ? prev.map((c) => (c.id === data.claim!.id ? data.claim! : c))
              : [data.claim!, ...prev];
          });
          if (!data.duplicatePrevented) {
            onLogAudit(
              forwardImmediately ? 'WRITER_CLAIM_FORWARD' : 'WRITER_CLAIM_CREATE',
              `${forwardImmediately ? 'Forwarded' : 'Saved'} application ${data.claim.billNo || data.claim.id} (${getApplicationTotalClaims(data.claim)} claims, ${inr(getApplicationGrandTotal(data.claim))})`
            );
            onToast(
              forwardImmediately
                ? `Application forwarded to Unit Administration (${getApplicationTotalClaims(data.claim)} claims · ${inr(getApplicationGrandTotal(data.claim))}).`
                : `Draft application saved (${getApplicationTotalClaims(data.claim)} claims).`,
              'success'
            );
            if (forwardImmediately) notifyWriterClaimsUpdated();
          }
        }

        resetEntireBuilder();
      } catch {
        onToast('Network error while submitting Writer application.', 'error');
      } finally {
        submittingRef.current = false;
        setSaving(false);
      }
    },
    [
      saving,
      draftClaims,
      editingDraftItemId,
      verifiedClaimsSnapshot,
      editingClaim,
      supabaseEnabled,
      clientSubmissionId,
      currentUsername,
      currentUserId,
      currentUserFullName,
      currentUserCoy,
      draftGrandTotal,
      sbFetch,
      onLogAudit,
      onToast,
      openBuilderForwardModal,
      resetEntireBuilder,
    ]
  );

  const handleQuickForward = useCallback(
    async (claim: WriterClaimSubmission, declaration?: WriterVerificationDeclaration) => {
      if (busyId || quickForwardRef.current) return;
      const items = getApplicationClaimItems(claim);
      if (
        !declaration ||
        !isMandatoryVerificationComplete(declaration.checklist) ||
        declaration.totalClaimCount !== items.length ||
        buildWriterClaimsSignature(items) !== verifiedClaimsSnapshot
      ) {
        onToast('Bulk Verification & Declaration must be completed before forwarding.', 'error');
        openQuickForwardModal(claim);
        return;
      }

      quickForwardRef.current = true;
      setBusyId(claim.id);
      const nowIso = new Date().toISOString();

      try {
        if (!supabaseEnabled) {
          const localNom = readLocalNominalRoll();
          const verifiedItems: WriterClaimItem[] = [];
          for (const it of items) {
            const nom = localNom[it.cisfNo];
            if (!nom) {
              onToast(
                `CISF No. not found in Nominal Roll. Please contact Admin/User. (${it.cisfNo})`,
                'error'
              );
              return;
            }
            verifiedItems.push({ ...it, rank: nom.rank, personnelName: nom.fullName });
          }
          const grandTotal =
            Math.round(verifiedItems.reduce((s, it) => s + it.amountClaimed, 0) * 100) / 100;
          const finalDeclaration: WriterVerificationDeclaration = {
            ...declaration,
            verifiedClaimIds: verifiedItems.map((it) => it.id),
            totalClaimCount: verifiedItems.length,
            declaredAt: nowIso,
            forwardedAt: nowIso,
          };
          const all = readLocalWriterClaims();
          const updated: WriterClaimSubmission = {
            ...claim,
            cisfNo: verifiedItems[0].cisfNo,
            rank: verifiedItems[0].rank,
            personnelName: verifiedItems[0].personnelName,
            amountClaimed: grandTotal,
            claimItems: verifiedItems,
            totalClaims: verifiedItems.length,
            status: 'Forwarded',
            forwardedAt: nowIso,
            verificationDeclaration: finalDeclaration,
            updatedAt: nowIso,
            statusHistory: [
              ...(claim.statusHistory || []),
              {
                status: 'Forwarded',
                by: currentUsername,
                at: nowIso,
                remarks: `Forwarded to Unit Administration (${verifiedItems.length} claim${verifiedItems.length === 1 ? '' : 's'}) with Bulk Verification & Declaration`,
                verificationDeclaration: finalDeclaration,
              },
            ],
          };
          const nextAll = all.map((c) => (c.id === claim.id ? updated : c));
          writeLocalWriterClaims(nextAll);
          setClaims((prev) => prev.map((c) => (c.id === claim.id ? updated : c)));
          onLogAudit(
            'WRITER_CLAIM_FORWARD',
            `Forwarded application ${claim.billNo || claim.id} (${verifiedItems.length} claims)`
          );
          onToast(`Application forwarded to Unit Administration.`, 'success');
          notifyWriterClaimsUpdated();
          setForwardModalTarget(null);
          resetVerificationState();
          return;
        }

        const resp = await sbFetch(`/api/writer/claims/${encodeURIComponent(claim.id)}`, {
          method: 'PUT',
          body: JSON.stringify({
            action: 'forward',
            verificationDeclaration: declaration,
          }),
        });
        const { data, rawText, isJson } = await safeParseJsonResponse<{
          ok?: boolean;
          claim?: WriterClaimSubmission;
          error?: string;
        }>(resp);
        if (!resp.ok || !isJson || !data?.claim) {
          onToast(
            extractSafeApiError(resp, data, rawText, 'Unable to forward application.'),
            'error'
          );
          return;
        }
        setClaims((prev) => prev.map((c) => (c.id === claim.id ? data.claim! : c)));
        onLogAudit(
          'WRITER_CLAIM_FORWARD',
          `Forwarded application ${claim.billNo || claim.id} (${getApplicationTotalClaims(data.claim)} claims)`
        );
        onToast(`Application forwarded to Unit Administration.`, 'success');
        notifyWriterClaimsUpdated();
        setForwardModalTarget(null);
        resetVerificationState();
      } catch {
        onToast('Network error while forwarding application.', 'error');
      } finally {
        quickForwardRef.current = false;
        setBusyId(null);
      }
    },
    [
      busyId,
      verifiedClaimsSnapshot,
      supabaseEnabled,
      currentUsername,
      sbFetch,
      onLogAudit,
      onToast,
      openQuickForwardModal,
      resetVerificationState,
    ]
  );

  const handleConfirmVerifiedForward = useCallback(async () => {
    if (!forwardModalTarget || !isDeclarationReadyForForward) return;
    const nowIso = new Date().toISOString();
    const declaration = buildVerificationDeclarationPayload(
      modalItems,
      verificationChecklist,
      nowIso
    );
    if (forwardModalTarget.mode === 'builder') {
      await handleSubmitApplication(true, declaration);
    } else {
      await handleQuickForward(forwardModalTarget.claim, declaration);
    }
  }, [
    forwardModalTarget,
    isDeclarationReadyForForward,
    buildVerificationDeclarationPayload,
    modalItems,
    verificationChecklist,
    handleSubmitApplication,
    handleQuickForward,
  ]);

  const draftCount = useMemo(
    () => claims.filter((c) => c.status === 'Received').length,
    [claims]
  );
  const forwardedActiveCount = useMemo(
    () => claims.filter((c) => c.status === 'Forwarded' || c.status === 'Under Review').length,
    [claims]
  );
  const returnedCount = useMemo(
    () => claims.filter((c) => c.status === 'Returned').length,
    [claims]
  );

  return {
    claims,
    loading,
    draftCount,
    forwardedActiveCount,
    returnedCount,
    hasUnsavedChanges,
    detailClaim,
    setDetailClaim,
    editingClaim,
    draftClaims,
    editingDraftItemId,
    cisfNo,
    rank,
    personnelName,
    hospitalName,
    setHospitalName,
    patientRelation,
    setPatientRelation,
    amountInput,
    setAmountInput,
    nominalStatus,
    nominalError,
    isNominalVerified,
    parsedEntryAmount,
    draftGrandTotal,
    saving,
    busyId,
    forwardModalTarget,
    modalItems,
    modalGrandTotal,
    modalValidationError,
    verificationChecklist,
    setVerificationChecklist,
    isDeclarationReadyForForward,
    pendingDiscardAction,
    setPendingDiscardAction,
    loadClaims,
    handleCisfInputChange,
    clearEntryFields,
    resetEntireBuilder,
    requestResetBuilder,
    handleAddOrUpdateClaim,
    handleEditDraftItem,
    handleRemoveDraftItem,
    handleLoadApplicationForEdit,
    handleSubmitApplication,
    openBuilderForwardModal,
    openQuickForwardModal,
    closeForwardModal,
    handleConfirmVerifiedForward,
  };
}

interface WriterSharedModalsProps {
  currentUser: User;
  workspace: WriterWorkspaceContextValue;
}

export function WriterSharedModals({ currentUser, workspace }: WriterSharedModalsProps) {
  const {
    detailClaim,
    setDetailClaim,
    forwardModalTarget,
    modalItems,
    modalGrandTotal,
    modalValidationError,
    verificationChecklist,
    setVerificationChecklist,
    isDeclarationReadyForForward,
    saving,
    busyId,
    closeForwardModal,
    handleConfirmVerifiedForward,
    pendingDiscardAction,
    setPendingDiscardAction,
  } = workspace;

  return (
    <>
      <ForwardedApplicationDetailsModal
        claim={detailClaim}
        canReview={false}
        onClose={() => setDetailClaim(null)}
      />

      {/* Bulk Verification & Declaration Confirmation Modal */}
      {forwardModalTarget && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={closeForwardModal}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="bulk-verification-modal-title"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-2xl border border-slate-200 shadow-2xl max-w-2xl w-full max-h-[92vh] flex flex-col overflow-hidden"
          >
            <div className="px-5 py-4 bg-gradient-to-r from-[#FB920B] to-[#D96802] text-white flex items-center justify-between border-b-4 border-[#FACC15] shrink-0">
              <div>
                <h3
                  id="bulk-verification-modal-title"
                  className="font-display text-base font-extrabold"
                >
                  Bulk Verification &amp; Declaration
                </h3>
                <p className="text-[11px] text-amber-50">
                  Mandatory verification prior to forwarding {modalItems.length} medical claim
                  {modalItems.length === 1 ? '' : 's'}
                </p>
              </div>
              <button
                type="button"
                disabled={saving || Boolean(busyId)}
                onClick={closeForwardModal}
                aria-label="Close Bulk Verification & Declaration modal"
                className="p-1 text-white/85 hover:text-white rounded"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4 text-xs">
              <div className="bg-amber-50 border border-amber-200 rounded-lg p-3.5 space-y-1.5 text-slate-800">
                <div>
                  Please complete bulk verification before forwarding from{' '}
                  <strong>{currentUser.coy || 'Company Writer'}</strong> to Unit Administration:
                </div>
                <div className="flex flex-wrap items-center gap-4 pt-1 font-semibold">
                  <span>
                    Total Medical Claims:{' '}
                    <strong className="text-slate-900 tabular-nums">{modalItems.length}</strong>
                  </span>
                  <span>
                    Grand Total Amount:{' '}
                    <strong className="text-emerald-800 font-mono tabular-nums">
                      {inr(modalGrandTotal)}
                    </strong>
                  </span>
                </div>
              </div>

              {modalValidationError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-red-300 bg-red-50 px-3.5 py-2.5 text-red-800 font-medium"
                >
                  <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                  <span>{modalValidationError}</span>
                </div>
              )}

              <div className="border border-slate-200 rounded-xl p-4 bg-slate-50/70 space-y-3">
                <p className="text-xs sm:text-sm font-bold text-slate-900 leading-snug">
                  {buildWriterVerificationStatement(modalItems.length)}
                </p>

                <div className="space-y-2">
                  {WRITER_VERIFICATION_CHECKBOXES.map((item) => {
                    const checked = Boolean(verificationChecklist[item.key]);
                    const inputId = `bulk-verify-${item.key}`;
                    return (
                      <label
                        key={item.key}
                        htmlFor={inputId}
                        className={`flex items-start gap-2.5 p-2.5 rounded-lg border cursor-pointer transition-colors select-none ${
                          checked
                            ? 'bg-emerald-50/80 border-emerald-300 text-slate-900'
                            : 'bg-white border-slate-200 text-slate-800 hover:bg-slate-50'
                        }`}
                      >
                        <input
                          id={inputId}
                          type="checkbox"
                          checked={checked}
                          disabled={saving || Boolean(busyId)}
                          onChange={(e) =>
                            setVerificationChecklist((prev) => ({
                              ...prev,
                              [item.key]: e.target.checked,
                            }))
                          }
                          className="mt-0.5 h-4 w-4 rounded border-slate-300 text-emerald-700 focus:ring-amber-600 shrink-0"
                        />
                        <span className="leading-snug flex-1">
                          <span className="font-semibold">{item.number}.</span> {item.label}{' '}
                          {item.required ? (
                            <span className="text-[11px] font-semibold text-red-600">
                              * Mandatory
                            </span>
                          ) : (
                            <span className="text-[11px] font-medium text-slate-500">
                              (Optional)
                            </span>
                          )}
                        </span>
                      </label>
                    );
                  })}
                </div>

                <p className="text-[11px] text-slate-600">
                  This single collective declaration covers all{' '}
                  <strong className="text-slate-900">{modalItems.length}</strong> medical claim
                  {modalItems.length === 1 ? '' : 's'} below. If any claim fails verification,
                  click <strong>Cancel</strong> and correct or remove that claim before forwarding.
                </p>
              </div>

              <div className="max-h-44 overflow-y-auto border border-slate-200 rounded-lg divide-y divide-slate-100">
                {modalItems.map((it, idx) => (
                  <div key={it.id} className="px-3 py-2 flex items-center justify-between gap-2">
                    <div className="min-w-0">
                      <div className="font-semibold text-slate-900 truncate">
                        {idx + 1}. {it.rank} {it.personnelName}{' '}
                        <span className="font-mono text-slate-500">({it.cisfNo})</span>
                      </div>
                      <div className="text-slate-600 truncate">
                        {it.hospitalName} · {it.patientRelation}
                      </div>
                    </div>
                    <div className="font-mono font-bold text-slate-900 shrink-0 tabular-nums">
                      {inr(it.amountClaimed)}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-between gap-2 flex-wrap shrink-0">
              <span className="text-[11px] text-slate-500">
                {isMandatoryVerificationComplete(verificationChecklist)
                  ? 'All 4 mandatory verifications confirmed.'
                  : 'Select all 4 mandatory checkboxes to enable forwarding.'}
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={saving || Boolean(busyId)}
                  onClick={closeForwardModal}
                  className="px-4 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-lg"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={!isDeclarationReadyForForward || saving || Boolean(busyId)}
                  onClick={() => void handleConfirmVerifiedForward()}
                  className="px-4 py-2 text-xs font-bold text-white bg-[#D96802] hover:bg-[#B45309] disabled:opacity-50 disabled:cursor-not-allowed rounded-lg inline-flex items-center gap-1.5"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>
                    {saving || Boolean(busyId)
                      ? 'Forwarding...'
                      : `Confirm & Forward ${modalItems.length} Claims`}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Unsaved Changes Confirmation Modal */}
      {pendingDiscardAction && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setPendingDiscardAction(null)}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="unsaved-warning-title"
            onClick={(e) => e.stopPropagation()}
            className="bg-white rounded-xl border border-slate-200 shadow-2xl max-w-md w-full overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-200 flex items-center gap-2.5 bg-amber-50">
              <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0" />
              <h3 id="unsaved-warning-title" className="font-display text-sm font-bold text-slate-900">
                {pendingDiscardAction.title}
              </h3>
            </div>
            <div className="p-5 text-xs text-slate-700 leading-relaxed">
              {pendingDiscardAction.message}
            </div>
            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingDiscardAction(null)}
                className="px-3.5 py-2 text-xs font-semibold text-slate-700 bg-white border border-slate-300 hover:bg-slate-100 rounded-lg"
              >
                Keep Working
              </button>
              <button
                type="button"
                onClick={pendingDiscardAction.onConfirm}
                className="px-3.5 py-2 text-xs font-bold text-white bg-amber-600 hover:bg-amber-700 rounded-lg"
              >
                {pendingDiscardAction.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

interface WriterApplicationEntryViewProps {
  currentUser: User;
  workspace: WriterWorkspaceContextValue;
}

export function WriterApplicationEntryView({
  currentUser,
  workspace,
}: WriterApplicationEntryViewProps) {
  const formSectionRef = useRef<HTMLElement>(null);
  const {
    editingClaim,
    draftClaims,
    editingDraftItemId,
    cisfNo,
    rank,
    personnelName,
    hospitalName,
    setHospitalName,
    patientRelation,
    setPatientRelation,
    amountInput,
    setAmountInput,
    nominalStatus,
    nominalError,
    isNominalVerified,
    parsedEntryAmount,
    draftGrandTotal,
    saving,
    hasUnsavedChanges,
    handleCisfInputChange,
    clearEntryFields,
    requestResetBuilder,
    handleAddOrUpdateClaim,
    handleEditDraftItem,
    handleRemoveDraftItem,
    handleSubmitApplication,
    openBuilderForwardModal,
  } = workspace;

  return (
    <div className="space-y-6">
      <section
        ref={formSectionRef}
        className="bg-white rounded-xl border border-slate-200 overflow-hidden"
      >
        <div className="px-5 py-3.5 bg-gradient-to-r from-[#FB920B] to-[#D96802] text-white flex flex-wrap items-center justify-between gap-3 border-b-4 border-[#FACC15]">
          <div>
            <h3 className="font-display text-base sm:text-lg font-extrabold">
              {editingClaim
                ? `Edit Medical Application (${editingClaim.billNo || editingClaim.id})`
                : 'Medical Application Entry'}
            </h3>
            <p className="text-xs text-amber-50">
              {currentUser.coy || 'Company Writer'} Intake · Add one or more claim records and forward to Unit Administration
            </p>
          </div>
          <div className="flex items-center gap-2">
            {hasUnsavedChanges && (
              <span className="text-[11px] font-medium bg-white/15 px-2.5 py-1 rounded text-white">
                Unsaved entries
              </span>
            )}
            {(editingClaim || hasUnsavedChanges) && (
              <button
                type="button"
                disabled={saving}
                onClick={requestResetBuilder}
                className="px-3 py-1.5 rounded-lg bg-white/15 hover:bg-white/25 text-white text-xs font-semibold inline-flex items-center gap-1.5"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Reset Form</span>
              </button>
            )}
          </div>
        </div>

        <div className="p-5 space-y-4">
          {/* Six Claim Data Fields */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
            <div>
              <label
                htmlFor="writer-cisf-no"
                className="text-xs font-semibold text-slate-700 mb-1 block"
              >
                1. CISF No. <span className="text-red-600">*</span>
              </label>
              <input
                id="writer-cisf-no"
                type="text"
                inputMode="numeric"
                maxLength={9}
                value={cisfNo}
                onChange={(e) => handleCisfInputChange(e.target.value)}
                placeholder="Enter 9-digit CISF No. (e.g. 094512345)"
                className="w-full px-3 py-2 text-sm font-mono border border-slate-300 rounded-lg focus:ring-2 focus:ring-amber-600 outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="writer-rank"
                className="text-xs font-semibold text-slate-700 mb-1 block"
              >
                2. Rank <span className="text-slate-400 font-normal">(Auto-fetched)</span>
              </label>
              <input
                id="writer-rank"
                type="text"
                value={rank}
                readOnly
                tabIndex={-1}
                placeholder="Auto-fetched from Nominal Roll"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-slate-100 text-slate-800 cursor-not-allowed select-none"
              />
            </div>

            <div>
              <label
                htmlFor="writer-name"
                className="text-xs font-semibold text-slate-700 mb-1 block"
              >
                3. Name <span className="text-slate-400 font-normal">(Auto-fetched)</span>
              </label>
              <input
                id="writer-name"
                type="text"
                value={personnelName}
                readOnly
                tabIndex={-1}
                placeholder="Auto-fetched from Nominal Roll"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg bg-slate-100 text-slate-800 cursor-not-allowed select-none"
              />
            </div>

            <div>
              <label
                htmlFor="writer-hospital"
                className="text-xs font-semibold text-slate-700 mb-1 block"
              >
                4. Name of Hospital/Laboratory <span className="text-red-600">*</span>
              </label>
              <input
                id="writer-hospital"
                type="text"
                maxLength={200}
                value={hospitalName}
                onChange={(e) => setHospitalName(e.target.value)}
                placeholder="Enter Hospital or Laboratory Name"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-amber-600 outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="writer-patient-relation"
                className="text-xs font-semibold text-slate-700 mb-1 block"
              >
                5. Patient Name &amp; Relation <span className="text-red-600">*</span>
              </label>
              <input
                id="writer-patient-relation"
                type="text"
                maxLength={160}
                value={patientRelation}
                onChange={(e) => setPatientRelation(e.target.value)}
                placeholder="e.g. Rajesh Kumar (Self) / Sunita (Spouse)"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg focus:ring-2 focus:ring-amber-600 outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="writer-amount"
                className="text-xs font-semibold text-slate-700 mb-1 flex items-center justify-between gap-2"
              >
                <span>
                  6. Amount (₹) <span className="text-red-600">*</span>
                </span>
                {Number.isFinite(parsedEntryAmount) && (
                  <span className="font-mono text-[11px] font-bold text-emerald-700 tabular-nums">
                    {inr(parsedEntryAmount)}
                  </span>
                )}
              </label>
              <input
                id="writer-amount"
                type="text"
                inputMode="decimal"
                value={amountInput}
                onChange={(e) => setAmountInput(sanitizePositiveAmountInput(e.target.value))}
                placeholder="e.g. 12500.00"
                className="w-full px-3 py-2 text-sm border border-slate-300 rounded-lg tabular-nums focus:ring-2 focus:ring-amber-600 outline-none"
              />
            </div>
          </div>

          {nominalStatus === 'loading' && (
            <div className="flex items-center gap-2 text-xs text-blue-700 bg-blue-50 border border-blue-200 rounded-lg px-3 py-2">
              <RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
              <span>Looking up CISF No. in Nominal Roll Master...</span>
            </div>
          )}

          {nominalStatus === 'verified' && (
            <div className="flex items-center gap-2 text-xs font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
              <ShieldCheck className="w-4 h-4 text-emerald-700 shrink-0" />
              <span>
                Personnel verified from Nominal Roll: <strong>{rank} {personnelName}</strong>
              </span>
            </div>
          )}

          {nominalStatus === 'not_found' && (
            <div
              role="alert"
              className="flex items-center gap-2 text-xs font-semibold text-red-800 bg-red-50 border border-red-300 rounded-lg px-3 py-2.5"
            >
              <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
              <span>CISF No. not found in Nominal Roll. Please contact Admin/User.</span>
            </div>
          )}

          {nominalStatus === 'error' && nominalError && (
            <div
              role="alert"
              className="flex items-center gap-2 text-xs font-medium text-red-800 bg-red-50 border border-red-300 rounded-lg px-3 py-2.5"
            >
              <AlertCircle className="w-4 h-4 text-red-600 shrink-0" />
              <span>{nominalError}</span>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            {editingDraftItemId && (
              <button
                type="button"
                onClick={clearEntryFields}
                className="px-3.5 py-2 rounded-lg text-xs font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200"
              >
                Cancel Edit
              </button>
            )}
            <button
              type="button"
              disabled={!isNominalVerified || saving}
              onClick={handleAddOrUpdateClaim}
              className="px-4 py-2 rounded-lg text-xs sm:text-sm font-bold text-white bg-[#0B2347] hover:bg-[#102E5C] disabled:opacity-50 inline-flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4" />
              <span>{editingDraftItemId ? 'Update Claim' : 'Add Claim'}</span>
            </button>
          </div>

          {/* Application Claims Preview */}
          <div className="border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-bold text-slate-800">
                Application Claims Preview ({draftClaims.length})
              </div>
              <div className="flex items-center gap-4 text-xs">
                <span className="text-slate-600">
                  Total Claims:{' '}
                  <strong className="text-slate-900 tabular-nums">{draftClaims.length}</strong>
                </span>
                <span className="text-slate-600">
                  Grand Total Amount:{' '}
                  <strong className="text-emerald-800 font-mono tabular-nums">
                    {inr(draftGrandTotal)}
                  </strong>
                </span>
              </div>
            </div>

            {draftClaims.length === 0 ? (
              <div className="px-4 py-8 text-center text-xs text-slate-500">
                No claim records added yet. Enter a valid 9-digit CISF No., fill Hospital/Laboratory, Patient Name &amp; Relation, Amount, and click <strong>Add Claim</strong>.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead className="bg-slate-100 text-slate-700 text-xs font-semibold border-b border-slate-200">
                    <tr>
                      <th className="px-3.5 py-2.5 text-left">CISF No.</th>
                      <th className="px-3.5 py-2.5 text-left">Rank</th>
                      <th className="px-3.5 py-2.5 text-left">Name</th>
                      <th className="px-3.5 py-2.5 text-left">Name of Hospital/Laboratory</th>
                      <th className="px-3.5 py-2.5 text-left">Patient Name &amp; Relation</th>
                      <th className="px-3.5 py-2.5 text-right">Amount</th>
                      <th className="px-3.5 py-2.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {draftClaims.map((item) => (
                      <tr
                        key={item.id}
                        className={
                          editingDraftItemId === item.id ? 'bg-amber-50/70' : 'hover:bg-slate-50'
                        }
                      >
                        <td className="px-3.5 py-2.5 text-xs font-mono font-semibold text-slate-800 whitespace-nowrap">
                          {item.cisfNo}
                        </td>
                        <td className="px-3.5 py-2.5 text-xs text-slate-800 whitespace-nowrap">
                          {item.rank}
                        </td>
                        <td className="px-3.5 py-2.5 text-xs font-medium text-slate-900">
                          {item.personnelName}
                        </td>
                        <td className="px-3.5 py-2.5 text-xs text-slate-700">
                          {item.hospitalName}
                        </td>
                        <td className="px-3.5 py-2.5 text-xs text-slate-700">
                          {item.patientRelation}
                        </td>
                        <td className="px-3.5 py-2.5 text-xs font-semibold text-right tabular-nums text-slate-900 whitespace-nowrap">
                          {inr(item.amountClaimed)}
                        </td>
                        <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => {
                                handleEditDraftItem(item);
                                formSectionRef.current?.scrollIntoView({
                                  behavior: 'smooth',
                                  block: 'start',
                                });
                              }}
                              title="Edit claim record"
                              className="px-2 py-1 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded inline-flex items-center gap-1"
                            >
                              <Edit2 className="w-3 h-3" />
                              <span>Edit</span>
                            </button>
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => handleRemoveDraftItem(item.id)}
                              title="Remove claim record"
                              className="px-2 py-1 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 rounded inline-flex items-center gap-1"
                            >
                              <Trash2 className="w-3 h-3" />
                              <span>Remove</span>
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="bg-slate-50 border-t border-slate-200 text-xs font-bold text-slate-900">
                    <tr>
                      <td colSpan={4} className="px-3.5 py-2.5 text-slate-700">
                        Total Claims: <span className="tabular-nums">{draftClaims.length}</span>
                      </td>
                      <td className="px-3.5 py-2.5 text-right text-slate-700">Grand Total</td>
                      <td className="px-3.5 py-2.5 text-right tabular-nums text-emerald-800 whitespace-nowrap">
                        {inr(draftGrandTotal)}
                      </td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <p className="text-[11px] text-slate-500">
              Rank and Name are strictly verified from the Nominal Roll Master and cannot be overridden manually.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={saving || draftClaims.length === 0 || Boolean(editingDraftItemId)}
                onClick={() => void handleSubmitApplication(false)}
                className="px-4 py-2 text-xs sm:text-sm font-semibold text-slate-800 border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50 rounded-lg"
              >
                {saving ? 'Saving...' : 'Save Draft'}
              </button>
              <button
                type="button"
                disabled={saving || draftClaims.length === 0 || Boolean(editingDraftItemId)}
                onClick={openBuilderForwardModal}
                className="px-4 py-2 text-xs sm:text-sm font-bold text-white bg-[#D96802] hover:bg-[#B45309] disabled:opacity-50 rounded-lg inline-flex items-center gap-1.5"
              >
                <Send className="w-4 h-4" />
                <span>{saving ? 'Forwarding...' : 'Forward Application'}</span>
              </button>
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

interface WriterSavedDraftsViewProps {
  workspace: WriterWorkspaceContextValue;
  onNavigateToEntry: () => void;
}

export function WriterSavedDraftsView({
  workspace,
  onNavigateToEntry,
}: WriterSavedDraftsViewProps) {
  const [searchTerm, setSearchTerm] = useState('');
  const {
    claims,
    loading,
    busyId,
    loadClaims,
    setDetailClaim,
    handleLoadApplicationForEdit,
    openQuickForwardModal,
  } = workspace;

  const draftApplications = useMemo(() => {
    const drafts = claims
      .filter((c) => c.status === 'Received')
      .slice()
      .sort((a, b) => {
        const ta = new Date(a.updatedAt || a.createdAt || 0).getTime();
        const tb = new Date(b.updatedAt || b.createdAt || 0).getTime();
        return (Number.isNaN(tb) ? 0 : tb) - (Number.isNaN(ta) ? 0 : ta);
      });
    const q = searchTerm.trim().toLowerCase();
    if (!q) return drafts;
    return drafts.filter((c) => {
      const items = getApplicationClaimItems(c);
      if (String(c.billNo || '').toLowerCase().includes(q)) return true;
      return items.some(
        (it) =>
          it.cisfNo.toLowerCase().includes(q) ||
          it.personnelName.toLowerCase().includes(q) ||
          it.hospitalName.toLowerCase().includes(q) ||
          it.patientRelation.toLowerCase().includes(q)
      );
    });
  }, [claims, searchTerm]);

  const totalDraftClaims = useMemo(
    () => draftApplications.reduce((s, c) => s + getApplicationTotalClaims(c), 0),
    [draftApplications]
  );
  const totalDraftAmount = useMemo(
    () =>
      Math.round(
        draftApplications.reduce((s, c) => s + getApplicationGrandTotal(c), 0) * 100
      ) / 100,
    [draftApplications]
  );

  return (
    <section className="bg-white rounded-xl border border-slate-200 overflow-hidden">
      <div className="px-5 py-4 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-lg bg-amber-50 border border-amber-200 flex items-center justify-center shrink-0">
            <FileText className="w-4 h-4 text-amber-700" />
          </div>
          <div>
            <h3 className="font-display font-bold text-slate-900 text-base">Saved Drafts</h3>
            <p className="text-xs text-slate-500">
              Review, edit, or forward draft medical claim applications pending submission
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search CISF No., Name, Hospital..."
              aria-label="Search saved drafts"
              className="pl-8 pr-3 py-1.5 text-xs border border-slate-300 rounded-lg bg-white text-slate-800 w-56 focus:ring-2 focus:ring-amber-600 outline-none"
            />
          </div>

          <button
            type="button"
            onClick={() => void loadClaims(false)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded-lg disabled:opacity-60"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>

          <button
            type="button"
            onClick={onNavigateToEntry}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-[#0B2347] hover:bg-[#102E5C] rounded-lg"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>New Entry</span>
          </button>
        </div>
      </div>

      <div className="px-5 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between flex-wrap gap-2 text-xs">
        <span className="text-slate-600">
          Draft Applications:{' '}
          <strong className="font-mono text-slate-900 tabular-nums">
            {draftApplications.length}
          </strong>{' '}
          · Total Claim Rows:{' '}
          <strong className="font-mono text-slate-900 tabular-nums">{totalDraftClaims}</strong>
        </span>
        <span className="text-slate-700">
          Draft Total Value:{' '}
          <strong className="font-mono font-bold text-emerald-800 tabular-nums">
            {inr(totalDraftAmount)}
          </strong>
        </span>
      </div>

      {loading && claims.length === 0 ? (
        <div className="px-5 py-12 text-center text-sm text-slate-500">
          Loading saved drafts...
        </div>
      ) : draftApplications.length === 0 ? (
        <div className="px-5 py-12 text-center text-xs text-slate-500 space-y-3">
          <p>No saved draft applications found.</p>
          <button
            type="button"
            onClick={onNavigateToEntry}
            className="px-3.5 py-2 text-xs font-semibold text-white bg-[#D96802] hover:bg-[#B45309] rounded-lg inline-flex items-center gap-1.5"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>Go to Medical Application Entry</span>
          </button>
        </div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse min-w-[820px]">
            <thead className="bg-slate-100/90 text-slate-700 font-semibold border-b border-slate-200">
              <tr>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">SL No.</th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">Last Saved</th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">Application Ref</th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">Personnel &amp; CISF No.</th>
                <th className="px-3 py-2.5 text-left whitespace-nowrap">Hospital / Patient Details</th>
                <th className="px-3 py-2.5 text-center whitespace-nowrap">Claims</th>
                <th className="px-3 py-2.5 text-right whitespace-nowrap">Amount (₹)</th>
                <th className="px-3 py-2.5 text-right whitespace-nowrap">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {draftApplications.map((claim, idx) => {
                const items = getApplicationClaimItems(claim);
                const first = items[0];
                const grandTotal = getApplicationGrandTotal(claim);
                const savedAt = formatDateDDMMYYYY(claim.updatedAt || claim.createdAt);

                return (
                  <tr key={claim.id} className="hover:bg-slate-50/80 align-top">
                    <td className="px-3 py-2.5 font-mono text-slate-500 tabular-nums whitespace-nowrap">
                      {idx + 1}
                    </td>
                    <td className="px-3 py-2.5 text-slate-700 tabular-nums whitespace-nowrap">
                      {savedAt}
                    </td>
                    <td className="px-3 py-2.5 font-mono font-semibold text-slate-800 whitespace-nowrap">
                      {claim.billNo || claim.id}
                    </td>
                    <td className="px-3 py-2.5">
                      {first ? (
                        <div>
                          <div className="font-medium text-slate-900">
                            {first.rank} {first.personnelName}
                          </div>
                          <div className="font-mono text-slate-500">
                            {first.cisfNo}
                            {items.length > 1 ? ` (+${items.length - 1} more)` : ''}
                          </div>
                        </div>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-slate-700">
                      {first ? (
                        <div>
                          <div className="font-medium text-slate-800">{first.hospitalName}</div>
                          <div className="text-slate-500">{first.patientRelation}</div>
                        </div>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td className="px-3 py-2.5 text-center font-mono font-semibold text-slate-900 tabular-nums">
                      {items.length}
                    </td>
                    <td className="px-3 py-2.5 text-right font-mono font-semibold text-slate-900 tabular-nums whitespace-nowrap">
                      {inr(grandTotal)}
                    </td>
                    <td className="px-3 py-2.5 text-right whitespace-nowrap">
                      <div className="inline-flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => setDetailClaim(claim)}
                          className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-blue-700 bg-blue-50 hover:bg-blue-100 border border-blue-200 rounded"
                        >
                          <Eye className="w-3 h-3" />
                          <span>View</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            handleLoadApplicationForEdit(claim, () => onNavigateToEntry())
                          }
                          className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-slate-700 bg-slate-100 hover:bg-slate-200 rounded"
                        >
                          <Edit2 className="w-3 h-3" />
                          <span>Edit</span>
                        </button>
                        <button
                          type="button"
                          disabled={busyId === claim.id}
                          onClick={() => openQuickForwardModal(claim)}
                          className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-white bg-[#D96802] hover:bg-[#B45309] disabled:opacity-50 rounded"
                        >
                          <Send className="w-3 h-3" />
                          <span>{busyId === claim.id ? '...' : 'Forward'}</span>
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

interface WriterForwardedApplicationsViewProps {
  currentUser: User;
  workspace: WriterWorkspaceContextValue;
  onNavigateToEntry: () => void;
}

export function WriterForwardedApplicationsView({
  currentUser,
  workspace,
  onNavigateToEntry,
}: WriterForwardedApplicationsViewProps) {
  const {
    claims,
    loading,
    busyId,
    loadClaims,
    setDetailClaim,
    handleLoadApplicationForEdit,
    openQuickForwardModal,
  } = workspace;

  return (
    <ConsolidatedForwardedClaimsTable
      claims={claims}
      currentUser={currentUser}
      loading={loading}
      title="Forwarded Applications"
      subtitle="Live status tracking of medical claim applications forwarded by you (auto-syncs with Unit Administration)"
      emptyMessage="No forwarded claims match the current filter."
      allowDraftTab={false}
      busyClaimId={busyId}
      onRefresh={() => void loadClaims(false)}
      onViewDetails={(claim) => setDetailClaim(claim)}
      onWriterEditClaim={(claim) =>
        handleLoadApplicationForEdit(claim, () => onNavigateToEntry())
      }
      onWriterForwardClaim={openQuickForwardModal}
    />
  );
}

interface WriterDashboardPageProps {
  currentUser: User;
  supabaseEnabled: boolean;
  sbFetch: (url: string, init?: RequestInit) => Promise<Response>;
  onLogAudit: (action: string, details: string) => void;
  onToast: (msg: string, type?: 'success' | 'error' | 'info' | 'warning') => void;
  activeSection?: Extract<AppPage, 'writerDashboard' | 'writerDrafts' | 'writerForwarded'>;
  onNavigate?: (page: AppPage) => void;
}

export function WriterDashboardPage({
  currentUser,
  supabaseEnabled,
  sbFetch,
  onLogAudit,
  onToast,
  activeSection = 'writerDashboard',
  onNavigate,
}: WriterDashboardPageProps) {
  const workspace = useWriterWorkspace({
    enabled: true,
    currentUser,
    supabaseEnabled,
    sbFetch,
    onLogAudit,
    onToast,
  });

  return (
    <>
      {activeSection === 'writerDrafts' ? (
        <WriterSavedDraftsView
          workspace={workspace}
          onNavigateToEntry={() => onNavigate?.('writerDashboard')}
        />
      ) : activeSection === 'writerForwarded' ? (
        <WriterForwardedApplicationsView
          currentUser={currentUser}
          workspace={workspace}
          onNavigateToEntry={() => onNavigate?.('writerDashboard')}
        />
      ) : (
        <WriterApplicationEntryView currentUser={currentUser} workspace={workspace} />
      )}
      <WriterSharedModals currentUser={currentUser} workspace={workspace} />
    </>
  );
}
