export type UserRole = 'admin' | 'user' | 'writer';
export type UserStatus = 'active' | 'inactive' | 'pending' | 'rejected';

export const WRITER_COY_OPTIONS = [
  'HQrs-Coy',
  'OPS-Coy',
  'A-Coy',
  'B-Coy',
  'C-Coy',
  'Tower-Coy',
] as const;

export type CoyName = (typeof WRITER_COY_OPTIONS)[number];

export interface ApprovalHistoryRecord {
  decision: 'approved' | 'rejected' | 'status_updated';
  by: string;
  at: string;
  remarks?: string;
}

export interface User {
  id?: string;
  username: string;
  passwordHash: string;
  fullName: string;
  email: string;
  mobile?: string;
  role: UserRole;
  status: UserStatus;
  cisfNo?: string;
  rank?: string;
  coy?: CoyName | string;
  contactConsent?: boolean;
  rejectionRemarks?: string | null;
  approvalHistory?: ApprovalHistoryRecord[];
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

export type BillDocumentType =
  | 'hospital_services_splitup'
  | 'pharmacy_bill'
  | 'medicine_bill'
  | 'ipd_bill'
  | 'opd_bill'
  | 'diagnostic_bill'
  | 'pathology_bill'
  | 'lab_bill'
  | 'radiology_bill'
  | 'surgical_bill'
  | 'consultation_bill'
  | 'dental_bill'
  | 'physiotherapy_bill'
  | 'consumable_bill'
  | 'treatment_bill'
  | 'multi_page_bill'
  | 'prescription'
  | 'diagnostic_report'
  | 'payment_receipt'
  | 'discharge_summary'
  | 'unknown';

export type ChargeNature = 'medical' | 'administrative' | 'billing_adjustment';
export type QtySource = 'explicit' | 'derived_from_rate' | 'assumed' | 'uncertain';

export interface SourceBBox {
  page: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface CghsSuggestedMatch {
  cghsCode: string;
  cghsName: string;
  cghsRate: number | string | null;
  speciality?: string;
  confidence: string;
  reason?: string;
}

export interface OtherChargeItem {
  id: string;
  billPage: number;
  date?: string;
  treatment: string;
  sectionName?: string;
  chargeNature: 'administrative' | 'billing_adjustment';
  qty: number;
  tariffAmount?: number;
  discount?: number;
  billedAmount: number;
  decision: 'pending' | 'included' | 'excluded' | 'review';
  exclusionReason?: string;
  sourceCoords?: SourceBBox;
}

export interface ExcludedMetadataItem {
  id: string;
  billPage: number;
  rawText: string;
  category:
    | 'section_total'
    | 'section_header'
    | 'table_header'
    | 'metadata'
    | 'non_billed_clinical'
    | 'footer_noise';
  reason: string;
  amount?: number;
  date?: string;
  treatment?: string;
}

export interface SectionReconciliation {
  sectionName: string;
  billPage: number;
  printedTotal: number;
  extractedSum: number;
  difference: number;
  matched: boolean;
  itemCount: number;
}

export type AuditClassification =
  | 'CGHS_PROCEDURE'
  | 'MEDICINE'
  | 'VACCINE'
  | 'CONSUMABLE'
  | 'INCLUDED_IN_PACKAGE'
  | 'NON_ADMISSIBLE'
  | 'MANUAL_VERIFICATION'
  | 'BILL_ADJUSTMENT';

export type AuditEntryStatus =
  | 'Matched'
  | 'Not Found'
  | 'Pending'
  | 'Unlisted'
  | 'Medicine Allowed'
  | 'Vaccine Allowed'
  | 'Consumable Allowed'
  | 'Included in Package'
  | 'Non-Admissible'
  | 'Bill Adjustment';

export interface PreviousCghsMatchSnapshot {
  cghsCode: string;
  cghsName: string;
  cghsRate: number | string | null;
  speciality?: string;
  confidence: string;
  status: 'Matched' | 'Not Found' | 'Pending' | 'Unlisted';
  remarks: string;
  classification?: string;
  reviewReason?: string;
}

export type VerificationTier = 'verified' | 'review_required' | 'unreadable';

export interface MedicalSynonym {
  id: string;
  originalDescription: string;
  normalizedDescription: string;
  cghsProcedureName: string;
  cghsCode: string;
  itemCategory: AuditClassification | 'CGHS';
  verificationStatus: 'approved' | 'revoked';
  approvedBy: string;
  approvalTimestamp: string;
}

export interface AuditEntry {
  srNo: number;
  billPage?: number;
  date?: string;
  dateMissing?: boolean;
  treatment: string;
  rawTreatment?: string;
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
  ocrVerificationStatus?: VerificationTier;
  ocrVerificationReasons?: string[];
  ocrMathMismatch?: boolean;
  matchedViaSynonym?: boolean;
  status: AuditEntryStatus;
  remarks: string;
  classification?: AuditClassification | 'CGHS';
  packageCoveredBy?: string;
  cghsOmReference?: string;
  is_medicine_allowed?: boolean;
  isMedicineAllowed?: boolean;
  medicine_approved_amount?: number;
  medicine_approved_by?: string | null;
  medicine_approved_at?: string | null;
  medicine_approval_remarks?: string;
  previous_cghs_match?: PreviousCghsMatchSnapshot | null;
  previousCghsMatch?: PreviousCghsMatchSnapshot | null;
  qtySource?: QtySource;
  qtyUnit?: string;
  tariffAmount?: number;
  sectionName?: string;
  chargeNature?: ChargeNature;
  medicalCategory?: string;
  reviewReason?: string;
  manuallyConfirmed?: boolean;
  sourceCoords?: SourceBBox;
  suggestedMatches?: CghsSuggestedMatch[];
}

export interface BillRecord {
  id: string;
  userId?: string;
  billRef: string;
  empName: string;
  empRank?: string;
  patientName?: string;
  patientRelationship?: string;
  cisfNo: string;
  hospital: string;
  hospitalBillNo?: string;
  hospitalBillDate?: string;
  treatmentPeriod?: string;
  claimType?: 'IPD' | 'OPD' | '';
  city: string;
  cityClass: string;
  tier: string;
  facility: string;
  ward: string;
  basicPay: number;
  cghsRateEffectiveDate?: string;
  entries: AuditEntry[];
  grossBilledAmount?: number;
  billAdjustmentsAmount?: number;
  totalBilled: number;
  totalPayable: number;
  totalDeduction: number;
  cghsMatchedAmount?: number;
  medicineAllowedAmount?: number;
  consumablesAllowedAmount?: number;
  includedInPackageAmount?: number;
  nonAdmissibleAmount?: number;
  pendingVerificationAmount?: number;
  cghsCeilingDeduction?: number;
  totalAdmissibleAmount?: number;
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
  ocrMode?: 'local' | 'optional_ai';
  aiAssistanceEnabled?: boolean;
  aiProvider?: 'gemini' | 'openai';
  openaiKey: string;
  openaiModel: string;
  googleKey: string;
  slab1: number;
  slab2: number;
  sessionTimeout: number;
  maxAttempts: number;
  lockoutDuration: number;
  requireRegistrationApproval?: boolean;
}

export interface AdminRecoveryResetOutcomes {
  emailVerified: boolean;
  passwordUpdated: boolean;
  sessionsRevoked: boolean;
  securityNotificationSent: boolean;
  notificationProvider?: string | null;
  notificationDetail?: string;
}

export interface AdminRecoverySecurityPolicy {
  recoveryMethod: string;
  otpValidityMinutes: number;
  authTokenValidityMinutes: number;
  maxAttempts: number;
  lockoutDurationMinutes: number;
  automaticUnlockEnabled: boolean;
  resendIntervalSeconds: number;
  minPasswordLength: number;
  sessionRevocationOnReset: boolean;
  passwordChangeEmailAlertActive: boolean;
  passwordChangeEmailAlertProvider?: string | null;
  sqlMigrationApplied?: boolean;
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
  | 'wardCalculator'
  | 'writerDashboard'
  | 'writerDrafts'
  | 'writerForwarded'
  | 'coyNominalRollUpload'
  | 'coyMedicalClaimStatus'
  | 'unitMedicalClaimStatus'
  | 'myProfile'
  | 'accountSettings'
  | 'forwardedApplications'
  | 'newAudit'
  | 'billHistory'
  | 'allBills'
  | 'rateMaster'
  | 'masterImport'
  | 'claimUpload'
  | 'nominalRollUpload'
  | 'adminSettings'
  | 'userMgmt'
  | 'auditLog'
  | 'loginHistory'
  | 'monitoringOverview'
  | 'monitoringPersonnelHistory'
  | 'monitoringCoyUtilization'
  | 'monitoringSecurityLogs'
  | 'monitoringMisReports'
  | 'monitoringVisitorLocations'
  | 'portalUpdates'
  | 'medicalForms';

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
  | 'Under Process'
  | 'Returned'
  | 'Forwarded'
  | 'Accepted by Unit'
  | 'Pending Verification';

export type PendingBillStatus =
  | 'Pending'
  | 'Not-Passed'
  | 'Passed'
  | 'Rejected'
  | 'Under Process'
  | 'Returned'
  | 'Forwarded'
  | 'Accepted by Unit'
  | 'Pending Verification';

export interface ClaimPersonnelInfo {
  cisfNo: string;
  rank: string;
  name: string;
}

export interface MedicalClaimSummary {
  totalClaims: number;
  masterClaimsCount?: number;
  totalClaimed: number;
  totalPassed: number;
  totalPending: number;
  pendingSectionCount?: number;
  pendingOnlyCount?: number;
  notPassedOnlyCount?: number;
  pendingOnlyAmount?: number;
  notPassedOnlyAmount?: number;
  writerClaimsCount?: number;
  writerPendingCount?: number;
  writerPendingAmount?: number;
  writerReturnedCount?: number;
  verificationSource?: 'master' | 'nominal_roll';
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
  amountClassification: 'Pending' | 'Not-Passed' | 'Returned' | 'None';
  includeInPendingSection: boolean;
  claimRef: string;
  remarks: string;
  hospitalName: string;
  sourceRow: number;
  updatedAt: string;
  sourceType?: 'master' | 'writer';
  writerCoy?: string;
  writerStatus?: WriterClaimStatus;
  isReconciled?: boolean;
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
  | 'needs_review'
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
  claimRef?: string;
  hospitalName?: string;
  amountClaimed?: number | string;
  amountPassed?: number | string;
  excessAmount?: number;
  remarks?: string;
  reason: string;
  suggestedCorrection?: string;
  rejectionCategory?: ClaimRejectionCategory;
  canSafelyImport?: boolean;
  canApproveException?: boolean;
  requiresCorrection?: boolean;
  accountMissing?: boolean;
  existingClaimKey?: string;
}

export interface ClaimPreviewResponse {
  ok: boolean;
  fileName: string;
  mode: ClaimImportMode;
  totalRows: number;
  validCount: number;
  rejectedCount: number;
  needsReviewCount?: number;
  duplicateCount: number;
  missingOrInvalidCount?: number;
  conflictCount?: number;
  safelyImportableRejectedCount?: number;
  approvableExceptionCount?: number;
  willInsertCount: number;
  willUpdateCount: number;
  willSkipDuplicateCount?: number;
  willSkipUnchangedCount?: number;
  willRemoveCount?: number;
  matchedByResilientKeyCount?: number;
  excessInDbCount?: number;
  excelGrossAmount?: number;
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
  skippedUnchangedCount?: number;
  unchangedCount?: number;
  needsReviewCount?: number;
  rejectedCount: number;
  duplicateCount: number;
  excessInDbCount?: number;
  rejectedNotImportedCount?: number;
  requiresCorrectionCount?: number;
  remainingUnprocessedCount?: number;
  rejectedAttemptedCount?: number;
  rejectedImportedCount?: number;
  approvableExceptionCount?: number;
  excelGrossAmount?: number;
  storageSaved: boolean;
  warnings?: string[];
  rejectedRows: ClaimRejectedRow[];
  stats?: ClaimPortalStats;
  historyEntry?: ClaimImportHistoryItem;
  integrityCheck?: ClaimIntegrityCheckReport;
  reconcileStatus?: {
    isExactMatch: boolean;
    reconciliationMessage: string;
    countDiff: number;
    grossAmountDiff: number;
    missingInDbCount: number;
  };
}

export interface ClaimRecoveryEditableRow {
  rowNumber: number;
  subBillNo?: string;
  cisfNo: string;
  rank?: string;
  personnelName: string;
  patientRelation?: string;
  claimRef?: string;
  hospitalName?: string;
  amountClaimed: number | string;
  amountPassed: number | string;
  remarks?: string;
  accountNo?: string;
  approveMismatchException?: boolean;
  confirmSeparateClaim?: boolean;
}

export interface ClaimRecoverRowsResponse {
  ok: boolean;
  error?: string;
  batchId?: string;
  importedCount: number;
  updatedCount: number;
  unchangedCount: number;
  recoveredCount: number;
  recoveredRowNumbers: number[];
  failedRows: ClaimRejectedRow[];
  stats?: ClaimPortalStats;
  integrityCheck?: ClaimIntegrityCheckReport;
  historyEntry?: ClaimImportHistoryItem;
}

export interface ClaimImportHistoryItem {
  id: string;
  fileName: string;
  importMode: ClaimImportMode;
  storageSaved: boolean;
  totalRows: number;
  importedCount: number;
  updatedCount: number;
  unchangedCount?: number;
  needsReviewCount?: number;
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
  grossClaimed?: number;
  returnedCount?: number;
  returnedAmount?: number;
  unitPendingCount?: number;
  managementPendingCount?: number;
  ipdCount?: number;
  opdCount?: number;
  passedCount?: number;
  requiresReconciliation?: boolean;
  lastUpdated?: string | null;
}

export type ClaimAnalyticsStatusKey =
  | 'unit_pending'
  | 'management_pending'
  | 'passed'
  | 'returned';

export interface ClaimAnalyticsBreakdownItem {
  key: ClaimAnalyticsStatusKey;
  status: string;
  count: number;
  amountClaimed: number;
  amountPassed: number;
  amountPending: number;
  claimSharePct: number;
  amountSharePct: number;
}

export interface PublicClaimAnalyticsSummary {
  totalClaims: number;
  totalClaimed: number;
  totalPassed: number;
  totalPending: number;
  grossClaimed?: number;
  returnedCount?: number;
  returnedAmount?: number;
}

export interface PublicWriterPendingUnitSummary {
  count: number;
  totalAmount: number;
}

export interface ClaimIntegrityCheckItem {
  id: string;
  label: string;
  passed: boolean;
  expected?: string;
  actual?: string;
  detail: string;
}

export interface ClaimIntegrityCheckReport {
  allPassed: boolean;
  requiresReconciliation: boolean;
  reconciliationMessage: string;
  duplicateKeyCount: number;
  potentialDuplicateCount: number;
  checks: ClaimIntegrityCheckItem[];
  checkedAt: string;
}

export interface ClaimAnalyticsReconciliation {
  isComplete: boolean;
  classifiedClaims: number;
  totalClaims: number;
  unclassifiedCount: number;
  unclassifiedAmountClaimed: number;
  unclassifiedAmountPending: number;
  grandTotalClaimedAmount: number;
  eligibleClaimedAmount?: number;
  returnedClaimedAmount?: number;
  pendingCategoriesAmount: number;
  partialPassedPendingAmount: number;
  overPassedExcessAmount?: number;
  pendingAmountReconciled: boolean;
  eligibleEquationReconciled?: boolean;
  ipdOpdReconciled?: boolean;
  sharePctReconciled?: boolean;
  duplicateKeysDetected?: number;
  potentialDuplicatesDetected?: number;
  requiresReconciliation?: boolean;
  reconciliationMessage?: string;
  integrityChecks?: ClaimIntegrityCheckItem[];
  lastSuccessfulReconciliationAt?: string | null;
  lastSuccessfulReconciliationBy?: string | null;
}

export type ManagementPendingSubType = 'ipd' | 'opd';

export interface ManagementPendingSubBreakdownItem {
  key: ManagementPendingSubType;
  label: string;
  count: number;
  amountClaimed: number;
  amountPassed: number;
  amountPending: number;
  claimSharePct: number;
  amountSharePct: number;
}

export interface ManagementPendingClaimDetailRow {
  claimKey: string;
  subBillNo: string;
  cisfNo: string;
  rank: string;
  personnelName: string;
  patientRelation: string;
  hospitalName: string;
  amountClaimed: number;
  amountPassed: number;
  amountPending: number;
  remarks: string;
}

export interface ManagementPendingDetailsResponse {
  ok: boolean;
  claimType: ManagementPendingSubType;
  filters: {
    year: number | 'all';
    month: number | 'all';
  };
  totalCount: number;
  totalAmount: number;
  claims: ManagementPendingClaimDetailRow[];
}

export interface PublicClaimAnalyticsResponse {
  ok: boolean;
  filters: {
    year: number | 'all';
    month: number | 'all';
  };
  availableYears: number[];
  availableMonths?: number[];
  summary: PublicClaimAnalyticsSummary;
  breakdown: ClaimAnalyticsBreakdownItem[];
  managementPendingBreakdown?: ManagementPendingSubBreakdownItem[];
  reconciliation?: ClaimAnalyticsReconciliation;
  writerPendingUnitClaims?: PublicWriterPendingUnitSummary;
  rejectedImportSummary?: {
    count: number;
    reportedClaimedAmount: number;
    amountKnownCount: number;
    complete: boolean;
  };
  lastUpdated: string | null;
  source: string;
}

export type ClaimLockoutUnit = 'minutes' | 'hours';

export interface PublicClaimSecuritySettings {
  enabled: boolean;
  maxAttempts: number;
  lockoutDuration: number;
  lockoutUnit: ClaimLockoutUnit;
  updatedAt?: string;
  updatedBy?: string;
}

export interface BlockedClaimVerificationEntry {
  lockId: string;
  kind: 'cisf' | 'ip';
  cisfNo?: string;
  ipLabel?: string;
  failCount: number;
  maxAttempts: number;
  lastFailedAt: string;
  lockedUntil: string;
  remainingSeconds: number;
}

export interface ClaimUnlockAuditEntry {
  id?: number | string;
  username: string;
  action: string;
  activityType: string;
  maskedCisfNo: string;
  recordsCleared: number;
  details: string;
  createdAt: string;
}

export interface PublicWriterContact {
  fullName: string;
  coy: CoyName;
  mobile: string;
}

export interface PublicWriterContactsGroup {
  coy: CoyName;
  writers: PublicWriterContact[];
}

export type WriterClaimStatus =
  | 'Received'
  | 'Forwarded'
  | 'Under Review'
  | 'Accepted'
  | 'Returned';

export interface WriterVerificationChecklist {
  individualSignatureAvailable: boolean;
  amountTalliedWithBills: boolean;
  billSummaryAvailable: boolean;
  originalDocumentsAttached: boolean;
  coupleCaseDeclarationsSubmitted: boolean;
}

export interface WriterVerificationDeclaration {
  statement: string;
  checklist: WriterVerificationChecklist;
  mandatoryConfirmed: boolean;
  writerUserId: string;
  writerUsername: string;
  writerName: string;
  writerCoy: string;
  verifiedClaimIds: string[];
  totalClaimCount: number;
  declaredAt: string;
  forwardedAt: string;
}

export interface WriterClaimStatusHistoryItem {
  status: WriterClaimStatus;
  by: string;
  at: string;
  remarks?: string;
  declarationInvalidated?: boolean;
  verificationDeclaration?: WriterVerificationDeclaration | null;
}

export interface WriterClaimItem {
  id: string;
  cisfNo: string;
  rank: string;
  personnelName: string;
  hospitalName: string;
  patientRelation: string;
  amountClaimed: number;
}

export interface WriterClaimSubmission {
  id: string;
  writerUserId: string;
  writerUsername: string;
  writerName: string;
  writerCoy: CoyName | string;
  cisfNo: string;
  rank: string;
  personnelName: string;
  patientRelation: string;
  hospitalName: string;
  billNo: string;
  billDate: string;
  treatmentDetails: string;
  amountClaimed: number;
  claimItems?: WriterClaimItem[];
  totalClaims?: number;
  clientSubmissionId?: string;
  remarks: string;
  status: WriterClaimStatus;
  unitRemarks: string;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  forwardedAt?: string | null;
  verificationDeclaration?: WriterVerificationDeclaration | null;
  statusHistory: WriterClaimStatusHistoryItem[];
  createdAt: string;
  updatedAt: string;
}

export interface NominalRollPreviewRow {
  sourceRow: number;
  cisfNo: string;
  rank: string;
  fullName: string;
  maskedAccount?: string;
  hasAccountNo?: boolean;
  action: 'Insert' | 'Update';
}

export interface NominalRollRejectedRow {
  rowNumber: number;
  cisfNo: string;
  rank: string;
  fullName: string;
  maskedAccount?: string;
  reason: string;
}

export interface NominalRollPreviewResponse {
  ok: boolean;
  fileName: string;
  totalRows: number;
  validCount: number;
  willInsertCount: number;
  willUpdateCount: number;
  rejectedCount: number;
  skippedDuplicateCount?: number;
  conflictingDuplicateCount?: number;
  hasAccountColumn?: boolean;
  accountCount?: number;
  previewTruncated?: boolean;
  rejectedTruncated?: boolean;
  previewRows: NominalRollPreviewRow[];
  rejectedRows: NominalRollRejectedRow[];
}

export interface NominalRollImportResponse {
  ok: boolean;
  fileName: string;
  totalRows: number;
  insertedCount: number;
  updatedCount: number;
  rejectedCount: number;
  skippedDuplicateCount?: number;
  conflictingDuplicateCount?: number;
  reconciledNewArrivalsCount?: number;
  accountUpdatedCount?: number;
  rejectedTruncated?: boolean;
  rejectedRows: NominalRollRejectedRow[];
  totalRecords: number;
  lastUpdated: string | null;
  storageSaved: boolean;
}

export interface NominalRollLookupResponse {
  ok: boolean;
  found: boolean;
  cisfNo: string;
  rank?: string;
  fullName?: string;
  coy?: string;
  message?: string;
}

export type CoyNominalResolutionOption = '' | 'new_arrival' | 'check_cisf' | 'remove';

export type CoyNominalRowMatchType =
  | 'matched'
  | 'unmatched'
  | 'conflicting_duplicate'
  | 'invalid';

export interface CoyNominalRollPreviewItem {
  rowId: string;
  sourceRow: number;
  slNo: string;
  originalCisfNo: string;
  cisfNo: string;
  uploadedRank: string;
  uploadedName: string;
  rank: string;
  fullName: string;
  coy: CoyName | '';
  rawCoy: string;
  existingCoy: string;
  matchType: CoyNominalRowMatchType;
  coyAction: 'assign' | 'update' | 'unchanged' | 'new_arrival' | 'pending';
  resolution: CoyNominalResolutionOption;
  revalidatedMatched: boolean;
  validationError?: string;
}

export interface CoyNominalRollValidateResponse {
  ok: boolean;
  fileName: string;
  totalRows: number;
  matchedCount: number;
  unmatchedCount: number;
  identicalDuplicateSkippedCount: number;
  conflictingDuplicateCount: number;
  invalidCount: number;
  coyUpdatedCount: number;
  rows: CoyNominalRollPreviewItem[];
  skippedDuplicates: Array<{
    rowNumber: number;
    cisfNo: string;
    rank: string;
    fullName: string;
    coy: string;
  }>;
}

export interface CoyNominalRollConfirmResponse {
  ok: boolean;
  fileName: string;
  totalRows: number;
  matchedUpdatedCount: number;
  coyAssignedCount: number;
  coyChangedCount: number;
  coyUnchangedCount: number;
  newArrivalsConfirmedCount: number;
  correctedMatchedCount: number;
  skippedDuplicatesCount: number;
  removedCount: number;
  totalNominalRollRecords: number;
  lastUpdated: string | null;
  storageSaved: boolean;
}

export type CoyPersonnelClaimStatus =
  | 'Passed'
  | 'Pending'
  | 'Under Review'
  | 'Returned'
  | 'No Claims';

export interface CoyMedicalClaimDetailItem {
  id: string;
  subBillNo: string;
  hospitalName: string;
  patientRelation: string;
  amountClaimed: number;
  amountPassed: number;
  remainingAmount: number;
  status: 'Passed' | 'Pending' | 'Under Review' | 'Returned';
  claimDate: string;
  claimYear: number | null;
  remarks: string;
}

export interface CoyPersonnelClaimSummaryRow {
  cisfNo: string;
  rank: string;
  fullName: string;
  coy: CoyName | string;
  isNewArrival?: boolean;
  totalClaims: number;
  returnedClaimsCount: number;
  claimedAmount: number;
  passedAmount: number;
  pendingAmount: number;
  status: CoyPersonnelClaimStatus;
  claims: CoyMedicalClaimDetailItem[];
}

export interface CoyMedicalClaimStatusDashboardSummary {
  coy: CoyName | string;
  totalCoyPersonnel: number;
  personnelWithClaims: number;
  totalMedicalClaims: number;
  activeMedicalClaims: number;
  totalClaimedAmount: number;
  totalPassedAmount: number;
  totalPendingAmount: number;
  totalReturnedClaims: number;
}

export interface CoyMedicalClaimStatusResponse {
  ok: boolean;
  coy: CoyName | string;
  availableYears: number[];
  selectedYear: number | 'all';
  summary: CoyMedicalClaimStatusDashboardSummary;
  personnel: CoyPersonnelClaimSummaryRow[];
  lastUpdated: string | null;
}

export interface UnitMedicalClaimStatusDashboardSummary {
  totalUnitPersonnel: number;
  personnelWithClaims: number;
  totalMedicalClaims: number;
  activeMedicalClaims: number;
  totalClaimedAmount: number;
  totalPassedAmount: number;
  totalPendingAmount: number;
  totalReturnedClaims: number;
}

export interface UnitMedicalClaimStatusResponse {
  ok: boolean;
  availableCoys: string[];
  availableYears: number[];
  selectedYear: number | 'all';
  summary: UnitMedicalClaimStatusDashboardSummary;
  personnel: CoyPersonnelClaimSummaryRow[];
  lastUpdated: string | null;
}

export type WriterExcelBatchStatus = 'pending_confirmation' | 'confirmed';

export interface WriterExcelExportBatch {
  id: string;
  batchCode: string;
  status: WriterExcelBatchStatus;
  recordCount: number;
  totalAmount: number;
  claimIds: string[];
  exportedBy: string;
  exportedAt: string;
  confirmedBy?: string | null;
  confirmedAt?: string | null;
}

export interface WriterExcelExportSummary {
  totalAccepted: number;
  alreadyImported: number;
  newPendingImport: number;
  unexportedReadyCount: number;
  unexportedReadyAmount: number;
}

export interface WriterExcelExportSnapshotResponse {
  ok: boolean;
  summary: WriterExcelExportSummary;
  activeUnconfirmedBatch: WriterExcelExportBatch | null;
  history: WriterExcelExportBatch[];
}

export type WriterReconciliationUncertaintyReason =
  | 'hospital_missing_in_master'
  | 'multiple_writer_candidates'
  | 'multiple_master_candidates'
  | 'both_sides_ambiguous'
  | 'historical_record_updated';

export interface WriterReconciliationSummaryCounters {
  totalApplications: number;
  totalClaims: number;
  activeClaimsCount: number;
  acceptedClaimsCount: number;
  pendingVerificationClaimsCount: number;
  returnedClaimsCount: number;
  reconciledClaimsCount: number;
  unreconciledActiveCount: number;
  uniquePersonnelForwarded: number;
  personnelNotInMasterRegister: number;
  pendingConfirmationCount: number;
}

export interface WriterReconciliationReviewItem {
  id: string;
  claimId: string;
  applicationId: string;
  itemId: string;
  cisfNoNorm: string;
  medicalClaimKey: string;
  medicalBatchId: string;
  uncertaintyReason: WriterReconciliationUncertaintyReason;
  reviewStatus: 'pending_staff_confirmation' | 'confirmed' | 'dismissed';
  createdAt: string;
  writerClaim: {
    coy: string;
    writerName: string;
    cisfNo: string;
    rank: string;
    personnelName: string;
    hospitalName: string;
    patientRelation: string;
    amountClaimed: number;
    forwardedAt: string;
  };
  masterClaim: {
    subBillNo: string;
    cisfNo: string;
    rank: string;
    personnelName: string;
    hospitalName: string;
    patientRelation: string;
    amountClaimed: number;
    amountPassed: number;
    remarks: string;
    batchId: string;
    createdAt: string;
  };
}

export interface WriterReconciliationSnapshotResponse {
  ok: boolean;
  summary: WriterReconciliationSummaryCounters;
  pendingReviews: WriterReconciliationReviewItem[];
}

export type PortalUpdateCategory =
  | 'Portal Feature'
  | 'Security'
  | 'Performance'
  | 'Service'
  | 'UI Enhancement';

export type PortalUpdateStatus = 'draft' | 'published' | 'hidden';

export interface PublicPortalUpdateItem {
  id: string;
  title: string;
  category: PortalUpdateCategory;
  publishedAt: string;
  publishedDateLabel: string;
  isNew: boolean;
}

export interface AdminPortalUpdateItem {
  id: string;
  title: string;
  category: PortalUpdateCategory;
  status: PortalUpdateStatus;
  priority: number;
  isAutoDraft: boolean;
  sourceRef: string;
  internalNotes: string;
  publishedAt: string | null;
  publishedDateLabel: string;
  expiresAt: string | null;
  isExpired: boolean;
  isNew: boolean;
  createdBy: string;
  approvedBy: string;
  createdAt: string;
  updatedAt: string;
}

export type MedicalClaimFormStatus = 'draft' | 'published';

export interface PublicMedicalClaimFormItem {
  id: string;
  title: string;
  description: string;
  fileName: string;
  fileSizeBytes: number;
  version: number;
  downloadCount: number;
  publishedAt: string | null;
  updatedAt: string;
}

export interface AdminMedicalClaimFormItem extends PublicMedicalClaimFormItem {
  status: MedicalClaimFormStatus;
  displayOrder: number;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
}

export type ReconciliationDiscrepancyCategory =
  | 'matched'
  | 'missing_in_db'
  | 'duplicate_in_db'
  | 'excess_in_db'
  | 'status_mismatch'
  | 'amount_mismatch'
  | 'ipd_opd_mismatch'
  | 'date_period_mismatch'
  | 'field_mismatch';

export interface ReconciliationRecordSide {
  claimKey?: string;
  sourceRow?: number;
  subBillNo: string;
  cisfNo: string;
  rank: string;
  personnelName: string;
  patientRelation: string;
  amountClaimed: number;
  amountPassed: number;
  amountPending: number;
  statusCategory: ClaimAnalyticsStatusKey;
  statusLabel: string;
  managementType?: 'ipd' | 'opd' | null;
  claimRef: string;
  remarks: string;
  claimYear: number | null;
  claimMonth: number | null;
  maskedAccount: string;
}

export interface ExcelReconciliationRecordDiff {
  diffId: string;
  category: Exclude<ReconciliationDiscrepancyCategory, 'matched'>;
  categoryLabel: string;
  severity: 'high' | 'medium' | 'low';
  matchConfidence: string;
  targetClaimKey: string;
  excelRecord: ReconciliationRecordSide | null;
  databaseRecord: ReconciliationRecordSide | null;
  changedFields: string[];
  proposedAction: 'insert' | 'update' | 'remove_excess' | 'deduplicate' | 'review';
  proposedCorrectionSummary: string;
}

export interface ReconciliationCategoryComparisonRow {
  key: ClaimAnalyticsStatusKey | 'ipd' | 'opd' | 'grand_total';
  label: string;
  excelCount: number;
  dbCount: number;
  countDiff: number;
  excelAmountClaimed: number;
  dbAmountClaimed: number;
  amountClaimedDiff: number;
  excelAmountPassed: number;
  dbAmountPassed: number;
  excelAmountPending: number;
  dbAmountPending: number;
}

export interface ReconciliationSummaryCounters {
  excelClaimCount: number;
  dbClaimCount: number;
  countDiff: number;
  excelGrossAmount: number;
  dbGrossAmount: number;
  grossAmountDiff: number;
  excelEligibleClaimed: number;
  dbEligibleClaimed: number;
  eligibleClaimedDiff: number;
  excelPassedAmount: number;
  dbPassedAmount: number;
  passedAmountDiff: number;
  excelPendingAmount: number;
  dbPendingAmount: number;
  pendingAmountDiff: number;
  matchedCount: number;
  duplicateRecordsCount: number;
  missingInDbCount: number;
  excessInDbCount: number;
  statusMismatchCount: number;
  amountMismatchCount: number;
  ipdOpdMismatchCount: number;
  datePeriodMismatchCount: number;
  fieldMismatchCount: number;
  excelDuplicateRowsCount: number;
  unimportedExcelRowsCount?: number;
  unimportedExcelAmount?: number;
  excelTotalDataRows?: number;
}

export interface AdminReconciliationStateSnapshot {
  status: 'matched' | 'reconciliation_required' | 'not_run';
  requiresReconciliation: boolean;
  reconciliationMessage: string;
  fileName?: string;
  scopeYear?: number | 'all';
  scopeMonth?: number | 'all';
  lastReconciledAt: string | null;
  lastReconciledBy: string | null;
  lastCheckedAt: string | null;
  excelClaimCount: number | null;
  dbClaimCount: number;
  excelGrossAmount: number | null;
  dbGrossAmount: number;
  duplicateCount: number;
  missingCount: number;
  excessCount: number;
  statusMismatchCount: number;
  amountMismatchCount: number;
  lastBackupId?: string | null;
}

export interface AdminReconciliationStatusResponse {
  ok: boolean;
  liveStats: ClaimPortalStats;
  integrityCheck: ClaimIntegrityCheckReport;
  lastState: AdminReconciliationStateSnapshot;
  availableYears: number[];
  availableMonths: number[];
}

export interface ExcelReconciliationPreviewResponse {
  ok: boolean;
  fileName: string;
  scope: {
    year: number | 'all';
    month: number | 'all';
  };
  isExactMatch: boolean;
  reconciliationMessage: string;
  parsedValidExcelRows: number;
  excelTotalDataRows?: number;
  excelParserRejectedCount: number;
  excelNeedsReviewCount?: number;
  summary: ReconciliationSummaryCounters;
  categoryComparison: ReconciliationCategoryComparisonRow[];
  differences: ExcelReconciliationRecordDiff[];
  differencesTruncated: boolean;
  totalDifferencesCount: number;
  integrityCheck: ClaimIntegrityCheckReport;
  warnings: string[];
}

export interface ExcelReconciliationApplyRequest {
  fileName: string;
  fileBase64: string;
  scopeYear?: number | 'all';
  scopeMonth?: number | 'all';
  confirmReconciliation: boolean;
  selectedDiffIds?: string[];
  applyCategories?: {
    insertMissing?: boolean;
    updateMismatched?: boolean;
    deduplicateDb?: boolean;
    removeExcessDb?: boolean;
  };
}

export interface ExcelReconciliationApplyResponse {
  ok: boolean;
  backupId: string;
  backupRecordCount: number;
  appliedCount: number;
  insertedCount: number;
  updatedCount: number;
  deduplicatedCount: number;
  removedExcessCount: number;
  message: string;
  isExactMatchAfter: boolean;
  summaryAfter: ReconciliationSummaryCounters;
  categoryComparisonAfter: ReconciliationCategoryComparisonRow[];
  integrityCheckAfter: ClaimIntegrityCheckReport;
  liveStatsAfter: ClaimPortalStats;
  lastState: AdminReconciliationStateSnapshot;
}
