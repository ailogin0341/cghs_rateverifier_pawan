export type UserRole = 'admin' | 'user';
export type UserStatus = 'active' | 'inactive' | 'pending' | 'rejected';

export interface User {
  id?: string;
  username: string;
  passwordHash: string;
  fullName: string;
  email: string;
  mobile?: string;
  role: UserRole;
  status: UserStatus;
  mustChangePassword: boolean;
  failedAttempts: number;
  lockedUntil: string | null;
  lastLogin: string | null;
  lastPasswordChange?: string;
  registeredVia?: 'self' | 'admin';
  reviewedAt?: string | null;
  reviewedBy?: string | null;
  createdAt: string;
}

export interface CghsRate {
  id: string;
  sno: string;
  procedure_name: string;
  speciality_classification: string;
  tier: string;
  facility: string;
  ward: string;
  cghs_code: string;
  rate: number | string | null;
  source_file?: string;
  import_date?: string;
}

export interface AuditEntry {
  srNo: number;
  billPage?: number;
  date: string;
  treatment: string;
  cghsName: string;
  qty: number;
  billedRate: number;
  billedAmount: number;
  discount: number;
  cghsCode: string;
  cghsRate: number | string | null;
  speciality?: string;
  confidence: string;
  ocrConfidence?: number;
  ocrUncertain?: boolean;
  status: 'Matched' | 'Not Found' | 'Pending' | 'Unlisted';
  remarks: string;
}

export interface BillRecord {
  id: string;
  userId?: string;
  billRef: string;
  empName: string;
  cisfNo: string;
  hospital: string;
  city: string;
  cityClass: string;
  tier: string;
  facility: string;
  ward: string;
  basicPay: number;
  entries: AuditEntry[];
  totalBilled: number;
  totalPayable: number;
  totalDeduction: number;
  status: 'Finalized' | 'Draft';
  auditDate: string;
  auditedBy: string;
  createdAt?: string;
  updatedAt?: string;
  documents?: UploadedBillFile[];
}

export interface AuditLogEntry {
  timestamp: string;
  user: string;
  action: string;
  details: string;
  device: string;
}

export interface LoginHistoryEntry {
  timestamp: string;
  username: string;
  success: boolean;
  reason: string;
  device: string;
}

export interface ImportHistoryEntry {
  date: string;
  fileName: string;
  records: number;
  user: string;
  status: string;
}

export interface SystemConfig {
  aiProvider?: 'gemini' | 'openai';
  openaiKey: string;
  openaiModel: string;
  googleKey: string;
  slab1: number;
  slab2: number;
  sessionTimeout: number;
  maxAttempts: number;
  lockoutDuration: number;
  adminSecretKey: string;
  requireRegistrationApproval?: boolean;
}

export interface UploadedBillFile {
  id?: string;
  name: string;
  type: string;
  data: string; // signed URL or base64 data URL
  size?: number;
  storagePath?: string;
  bucketId?: string;
  signedUrl?: string;
  uploading?: boolean;
  uploadError?: string;
  mobileDocId?: string;
  source?: 'desktop' | 'mobile' | 'scanner';
}

export type MobileConnectionStatus =
  | 'waiting'
  | 'connecting'
  | 'camera_permission_required'
  | 'connected'
  | 'live_streaming'
  | 'interrupted'
  | 'reconnecting'
  | 'scanning'
  | 'uploading'
  | 'uploaded'
  | 'disconnected'
  | 'expired';

export interface MobileScannedDocument {
  id: string;
  name: string;
  type: string;
  size: number;
  dataUrl: string;
  pageCount: number;
  uploadedAt: string;
}

export interface MobileUploadProgress {
  current: number;
  total: number;
  percent: number;
}

export type AppPage =
  | 'dashboard'
  | 'newAudit'
  | 'billHistory'
  | 'allBills'
  | 'rateMaster'
  | 'masterImport'
  | 'claimUpload'
  | 'adminSettings'
  | 'userMgmt'
  | 'auditLog'
  | 'loginHistory';

export type ToastType = 'success' | 'error' | 'info' | 'warning';

export interface ToastMessage {
  id: string;
  message: string;
  type: ToastType;
}

export type MedicalClaimStatus =
  | 'Pending'
  | 'Partially Passed'
  | 'Passed'
  | 'Rejected'
  | 'Under Process';

export type PendingBillStatus =
  | 'Pending'
  | 'Not-Passed'
  | 'Passed'
  | 'Rejected'
  | 'Under Process';

export interface ClaimPersonnelInfo {
  cisfNo: string;
  rank: string;
  name: string;
}

export interface MedicalClaimSummary {
  totalClaims: number;
  totalClaimed: number;
  totalPassed: number;
  totalPending: number;
  pendingSectionCount?: number;
  pendingOnlyCount?: number;
  notPassedOnlyCount?: number;
  pendingOnlyAmount?: number;
  notPassedOnlyAmount?: number;
}

export interface MedicalClaimItem {
  id: string;
  srNo: number;
  subBillNo: string;
  cisfNo: string;
  rank: string;
  personnelName: string;
  patientRelation: string;
  amountClaimed: number;
  amountPassed: number;
  amountPending: number;
  claimStatus: MedicalClaimStatus;
  pendingStatus: PendingBillStatus;
  pendingOrNotPassedAmount: number;
  amountClassification: 'Pending' | 'Not-Passed' | 'None';
  includeInPendingSection: boolean;
  claimRef: string;
  remarks: string;
  hospitalName: string;
  sourceRow: number;
  updatedAt: string;
}

export type ClaimImportMode = 'replace' | 'update';

export interface ClaimPreviewRow {
  sourceRow: number;
  subBillNo: string;
  cisfNo: string;
  rank: string;
  name: string;
  patientRelation: string;
  amountClaimed: number;
  amountPassed: number;
  amountPending: number;
  claimStatus: MedicalClaimStatus;
  pendingStatus: PendingBillStatus;
  claimRef: string;
  remarks: string;
  maskedAccount: string;
  action: 'Insert' | 'Update' | 'Replace' | 'Duplicate (Skip)';
}

export type ClaimRejectionCategory =
  | 'missing_or_invalid'
  | 'duplicate'
  | 'conflict'
  | 'amount_mismatch';

export type ClaimRejectedDecision = 'valid_only' | 'include_rejected' | 'cancel';

export interface ClaimRejectedRow {
  rowNumber: number;
  subBillNo?: string;
  cisfNo: string;
  rank?: string;
  name: string;
  patientRelation?: string;
  amountClaimed?: number | string;
  amountPassed?: number | string;
  remarks?: string;
  reason: string;
  rejectionCategory?: ClaimRejectionCategory;
  canSafelyImport?: boolean;
  requiresCorrection?: boolean;
  existingClaimKey?: string;
}

export interface ClaimPreviewResponse {
  ok: boolean;
  fileName: string;
  mode: ClaimImportMode;
  totalRows: number;
  validCount: number;
  rejectedCount: number;
  duplicateCount: number;
  missingOrInvalidCount?: number;
  conflictCount?: number;
  safelyImportableRejectedCount?: number;
  willInsertCount: number;
  willUpdateCount: number;
  willSkipDuplicateCount?: number;
  willRemoveCount?: number;
  warnings: string[];
  previewTruncated: boolean;
  rejectedTruncated?: boolean;
  previewRows: ClaimPreviewRow[];
  rejectedRows: ClaimRejectedRow[];
}

export interface ClaimImportResponse {
  ok: boolean;
  cancelled?: boolean;
  error?: string;
  batchId?: string;
  fileName: string;
  mode: ClaimImportMode;
  totalRows: number;
  importedCount: number;
  updatedCount: number;
  rejectedCount: number;
  duplicateCount: number;
  rejectedNotImportedCount?: number;
  requiresCorrectionCount?: number;
  remainingUnprocessedCount?: number;
  rejectedAttemptedCount?: number;
  rejectedImportedCount?: number;
  storageSaved: boolean;
  warnings?: string[];
  rejectedRows: ClaimRejectedRow[];
}

export interface ClaimImportHistoryItem {
  id: string;
  fileName: string;
  importMode: ClaimImportMode;
  storageSaved: boolean;
  totalRows: number;
  importedCount: number;
  updatedCount: number;
  rejectedCount: number;
  duplicateCount: number;
  importedBy: string;
  status: string;
  errorSummary?: ClaimRejectedRow[];
  createdAt: string;
}

export interface ClaimPortalStats {
  totalClaims: number;
  uniquePersonnel: number;
  totalClaimed: number;
  totalPassed: number;
  totalPending: number;
}

