import {
  WriterClaimItem,
  WriterClaimStatus,
  WriterClaimStatusHistoryItem,
  WriterClaimSubmission,
  WriterVerificationChecklist,
  WriterVerificationDeclaration,
} from '../types/cghs';

const LOCAL_WRITER_CLAIMS_KEY = 'cghs_writer_claims_v1';

export const WRITER_VERIFICATION_CHECKBOXES: ReadonlyArray<{
  key: keyof WriterVerificationChecklist;
  number: number;
  label: string;
  required: boolean;
}> = [
  {
    key: 'individualSignatureAvailable',
    number: 1,
    label: 'Individual’s signature is available in each application.',
    required: true,
  },
  {
    key: 'amountTalliedWithBills',
    number: 2,
    label:
      'The claimed amount in each application has been tallied with the respective bills and found correct.',
    required: true,
  },
  {
    key: 'billSummaryAvailable',
    number: 3,
    label:
      'Bill summary is available in each application (on the back leaf or on a separate sheet).',
    required: true,
  },
  {
    key: 'originalDocumentsAttached',
    number: 4,
    label:
      'All original prescriptions, reports and bills are attached to the respective applications.',
    required: true,
  },
  {
    key: 'coupleCaseDeclarationsSubmitted',
    number: 5,
    label: 'Couple case declarations have been submitted in all applicable cases.',
    required: false,
  },
];

export function createEmptyVerificationChecklist(): WriterVerificationChecklist {
  return {
    individualSignatureAvailable: false,
    amountTalliedWithBills: false,
    billSummaryAvailable: false,
    originalDocumentsAttached: false,
    coupleCaseDeclarationsSubmitted: false,
  };
}

export function isMandatoryVerificationComplete(
  checklist: WriterVerificationChecklist
): boolean {
  return (
    checklist.individualSignatureAvailable === true &&
    checklist.amountTalliedWithBills === true &&
    checklist.billSummaryAvailable === true &&
    checklist.originalDocumentsAttached === true
  );
}

export function buildWriterVerificationStatement(claimCount: number): string {
  return `I hereby certify that I have individually verified all ${claimCount} medical claims being forwarded and confirm the following:`;
}

export function buildWriterClaimsSignature(items: WriterClaimItem[]): string {
  return JSON.stringify(
    items.map((it) => ({
      id: String(it.id || ''),
      cisfNo: String(it.cisfNo || '').trim(),
      rank: String(it.rank || '').trim(),
      personnelName: String(it.personnelName || '').trim(),
      hospitalName: String(it.hospitalName || '').replace(/\s+/g, ' ').trim(),
      patientRelation: String(it.patientRelation || '').replace(/\s+/g, ' ').trim(),
      amountClaimed: Math.round((Number(it.amountClaimed) || 0) * 100) / 100,
    }))
  );
}

export function validateWriterDraftItemsClient(items: WriterClaimItem[]): string | null {
  if (!Array.isArray(items) || items.length === 0) {
    return 'At least one claim record is required before forwarding.';
  }
  if (items.length > 100) {
    return 'Maximum 100 claim records are allowed per application.';
  }
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    if (!/^\d{9}$/.test(String(it.cisfNo || '').trim())) {
      return `Claim #${i + 1}: CISF No. must be a valid 9-digit number.`;
    }
    if (!String(it.rank || '').trim() || !String(it.personnelName || '').trim()) {
      return `Claim #${i + 1}: Personnel Rank and Name must be verified from Nominal Roll.`;
    }
    const hospital = String(it.hospitalName || '').replace(/\s+/g, ' ').trim();
    if (hospital.length < 2 || hospital.length > 200) {
      return `Claim #${i + 1}: Name of Hospital/Laboratory must be between 2 and 200 characters.`;
    }
    const patient = String(it.patientRelation || '').replace(/\s+/g, ' ').trim();
    if (patient.length < 2 || patient.length > 160) {
      return `Claim #${i + 1}: Patient Name & Relation must be between 2 and 160 characters.`;
    }
    const amt = Number(it.amountClaimed);
    if (!Number.isFinite(amt) || amt <= 0 || amt > 100_000_000) {
      return `Claim #${i + 1}: Amount must be a valid positive number.`;
    }
  }
  return null;
}

export function extractActiveVerificationDeclaration(
  statusHistory?: WriterClaimStatusHistoryItem[],
  explicit?: WriterVerificationDeclaration | null
): WriterVerificationDeclaration | null {
  if (Array.isArray(statusHistory)) {
    for (let i = statusHistory.length - 1; i >= 0; i -= 1) {
      const entry = statusHistory[i];
      if (!entry) continue;
      if (entry.declarationInvalidated) {
        return null;
      }
      if (entry.verificationDeclaration) {
        return entry.verificationDeclaration;
      }
    }
  }
  return explicit || null;
}

export function getApplicationClaimItems(claim: WriterClaimSubmission): WriterClaimItem[] {
  if (Array.isArray(claim.claimItems) && claim.claimItems.length > 0) {
    return claim.claimItems.map((it, idx) => ({
      id: it.id || `${claim.id}-${idx + 1}`,
      cisfNo: String(it.cisfNo || claim.cisfNo || ''),
      rank: String(it.rank || ''),
      personnelName: String(it.personnelName || ''),
      hospitalName: String(it.hospitalName || ''),
      patientRelation: String(it.patientRelation || 'Self'),
      amountClaimed: Number(it.amountClaimed) || 0,
    }));
  }
  return [
    {
      id: `${claim.id}-1`,
      cisfNo: claim.cisfNo,
      rank: claim.rank,
      personnelName: claim.personnelName,
      hospitalName: claim.hospitalName,
      patientRelation: claim.patientRelation || 'Self',
      amountClaimed: Number(claim.amountClaimed) || 0,
    },
  ];
}

export function getApplicationTotalClaims(claim: WriterClaimSubmission): number {
  if (Array.isArray(claim.claimItems) && claim.claimItems.length > 0) {
    return claim.claimItems.length;
  }
  return typeof claim.totalClaims === 'number' && claim.totalClaims > 0 ? claim.totalClaims : 1;
}

export function getApplicationGrandTotal(claim: WriterClaimSubmission): number {
  if (Array.isArray(claim.claimItems) && claim.claimItems.length > 0) {
    return (
      Math.round(
        claim.claimItems.reduce((s, it) => s + (Number(it.amountClaimed) || 0), 0) * 100
      ) / 100
    );
  }
  return Math.round((Number(claim.amountClaimed) || 0) * 100) / 100;
}

export function readLocalWriterClaims(): WriterClaimSubmission[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(LOCAL_WRITER_CLAIMS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as WriterClaimSubmission[]) : [];
  } catch {
    return [];
  }
}

export function writeLocalWriterClaims(rows: WriterClaimSubmission[]) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOCAL_WRITER_CLAIMS_KEY, JSON.stringify(rows));
  } catch {
    // ignore storage quota errors
  }
}

export function notifyWriterClaimsUpdated() {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new Event('cisf:writer-claims-updated'));
  } catch {
    // ignore event errors
  }
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel('cisf-writer-claims');
      ch.postMessage({ updatedAt: Date.now() });
      ch.close();
    } catch {
      // ignore broadcast channel errors
    }
  }
}

export const WRITER_CLAIM_STATUS_BADGE: Record<
  WriterClaimStatus,
  { bg: string; text: string; border: string }
> = {
  Received: {
    bg: 'bg-slate-100',
    text: 'text-slate-800',
    border: 'border-slate-200',
  },
  Forwarded: {
    bg: 'bg-blue-50',
    text: 'text-blue-800',
    border: 'border-blue-200',
  },
  'Under Review': {
    bg: 'bg-amber-50',
    text: 'text-amber-800',
    border: 'border-amber-200',
  },
  Accepted: {
    bg: 'bg-emerald-50',
    text: 'text-emerald-800',
    border: 'border-emerald-200',
  },
  Returned: {
    bg: 'bg-red-50',
    text: 'text-red-800',
    border: 'border-red-200',
  },
};

export function formatDateDDMMYYYY(raw?: string | null): string {
  if (!raw) return '—';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return '—';
  const dd = String(dt.getDate()).padStart(2, '0');
  const mm = String(dt.getMonth() + 1).padStart(2, '0');
  const yyyy = dt.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

export function getReturnReason(claim: WriterClaimSubmission): string {
  if (claim.unitRemarks && claim.unitRemarks.trim()) {
    return claim.unitRemarks.trim();
  }
  if (Array.isArray(claim.statusHistory)) {
    for (let i = claim.statusHistory.length - 1; i >= 0; i -= 1) {
      const entry = claim.statusHistory[i];
      if (entry.status === 'Returned' && entry.remarks && entry.remarks.trim()) {
        return entry.remarks.trim();
      }
    }
  }
  return '';
}

export function getWriterPresentStatusMeta(status: WriterClaimStatus): {
  label: 'Accepted' | 'Returned' | 'Pending' | 'Draft';
  badgeClass: string;
} {
  if (status === 'Accepted') {
    return {
      label: 'Accepted',
      badgeClass: 'bg-emerald-50 text-emerald-800 border-emerald-200',
    };
  }
  if (status === 'Returned') {
    return {
      label: 'Returned',
      badgeClass: 'bg-red-50 text-red-800 border-red-200',
    };
  }
  if (status === 'Received') {
    return {
      label: 'Draft',
      badgeClass: 'bg-slate-100 text-slate-700 border-slate-200',
    };
  }
  return {
    label: 'Pending',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
  };
}
