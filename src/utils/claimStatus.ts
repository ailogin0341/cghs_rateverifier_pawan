import type {
  MedicalClaimItem,
  MedicalClaimStatus,
  MedicalClaimSummary,
  PendingBillStatus,
} from '../types/cghs';

export type DerivedClaimStatus = MedicalClaimStatus;

export interface BillPendingEvaluation {
  claimStatus: MedicalClaimStatus;
  pendingStatus: PendingBillStatus;
  pendingOrNotPassedAmount: number;
  amountClassification: 'Pending' | 'Not-Passed' | 'Returned' | 'None';
  includeInPendingSection: boolean;
}

export function roundClaimCurrency(val: number): number {
  return Math.round((Number(val) || 0) * 100) / 100;
}

export function isReturnedClaimRemark(remarks?: string): boolean {
  const text = String(remarks || '').trim();
  if (!text) return false;
  return /return(?:ed)?/i.test(text);
}

/**
 * Deterministic claim status and remaining amount calculation:
 * - Passed Amount > 0  -> claimStatus = "Passed"
 * - Passed Amount <= 0 -> claimStatus = "Pending"
 * - Actual Claim Amount > Passed Amount -> remaining = claimed - passed
 *     - When Passed Amount > 0 -> marked as "Not-Passed" ("Not Passed" in UI)
 *     - When Passed Amount <= 0 -> marked as "Pending"
 * - Actual Claim Amount === Passed Amount (or remaining <= 0) -> remaining = ₹0
 */
export function evaluateIndividualBillStatusAndAmounts(
  amountClaimed: number,
  amountPassed: number,
  _explicitOverride?: string,
  _remarks?: string
): BillPendingEvaluation {
  const claimed = roundClaimCurrency(Math.max(0, Number(amountClaimed) || 0));
  const passed = roundClaimCurrency(Math.max(0, Number(amountPassed) || 0));
  const remaining = roundClaimCurrency(Math.max(0, claimed - passed));

  if (passed > 0) {
    if (remaining <= 0) {
      return {
        claimStatus: 'Passed',
        pendingStatus: 'Passed',
        pendingOrNotPassedAmount: 0,
        amountClassification: 'None',
        includeInPendingSection: false,
      };
    }

    return {
      claimStatus: 'Passed',
      pendingStatus: 'Not-Passed',
      pendingOrNotPassedAmount: remaining,
      amountClassification: 'Not-Passed',
      includeInPendingSection: true,
    };
  }

  if (claimed > 0) {
    return {
      claimStatus: 'Pending',
      pendingStatus: 'Pending',
      pendingOrNotPassedAmount: claimed,
      amountClassification: 'Pending',
      includeInPendingSection: true,
    };
  }

  return {
    claimStatus: 'Pending',
    pendingStatus: 'Pending',
    pendingOrNotPassedAmount: 0,
    amountClassification: 'None',
    includeInPendingSection: false,
  };
}

export function evaluatePortalClaimStatusAndAmounts(
  amountClaimed: number,
  amountPassed: number,
  explicitOverride?: string,
  remarks?: string
): BillPendingEvaluation {
  const baseEval = evaluateIndividualBillStatusAndAmounts(
    amountClaimed,
    amountPassed,
    explicitOverride,
    remarks
  );

  const passed = roundClaimCurrency(Math.max(0, Number(amountPassed) || 0));
  if (passed <= 0 && isReturnedClaimRemark(remarks)) {
    const claimed = roundClaimCurrency(Math.max(0, Number(amountClaimed) || 0));
    return {
      claimStatus: 'Returned',
      pendingStatus: 'Returned',
      pendingOrNotPassedAmount: claimed,
      amountClassification: claimed > 0 ? 'Returned' : 'None',
      includeInPendingSection: false,
    };
  }

  return baseEval;
}

export function computeClaimStatus(
  amountClaimed: number,
  amountPassed: number,
  explicitOverride?: string,
  remarks?: string
): MedicalClaimStatus {
  return evaluateIndividualBillStatusAndAmounts(
    amountClaimed,
    amountPassed,
    explicitOverride,
    remarks
  ).claimStatus;
}

export function normalizeClaimItemForClient(item: MedicalClaimItem): MedicalClaimItem {
  const safeItem = item && typeof item === 'object' ? item : ({} as MedicalClaimItem);
  const amountClaimed = roundClaimCurrency(Math.max(0, Number(safeItem.amountClaimed) || 0));

  if (safeItem.sourceType === 'writer') {
    const isReturned =
      safeItem.claimStatus === 'Returned' || safeItem.writerStatus === 'Returned';
    const claimStatus: MedicalClaimStatus =
      safeItem.claimStatus === 'Forwarded' ||
      safeItem.claimStatus === 'Accepted by Unit' ||
      safeItem.claimStatus === 'Pending Verification' ||
      safeItem.claimStatus === 'Returned'
        ? safeItem.claimStatus
        : safeItem.writerStatus === 'Accepted'
          ? 'Accepted by Unit'
          : safeItem.writerStatus === 'Under Review'
            ? 'Pending Verification'
            : safeItem.writerStatus === 'Returned'
              ? 'Returned'
              : 'Forwarded';

    return {
      ...safeItem,
      sourceType: 'writer',
      subBillNo: '',
      amountClaimed,
      amountPassed: 0,
      amountPending: isReturned ? 0 : amountClaimed,
      claimStatus,
      pendingStatus: claimStatus,
      pendingOrNotPassedAmount: isReturned ? 0 : amountClaimed,
      amountClassification: isReturned ? 'Returned' : amountClaimed > 0 ? 'Pending' : 'None',
      includeInPendingSection: !isReturned && amountClaimed > 0,
    };
  }

  const amountPassed = roundClaimCurrency(Math.max(0, Number(safeItem.amountPassed) || 0));
  const amountPending = roundClaimCurrency(Math.max(0, amountClaimed - amountPassed));
  const evalResult = evaluatePortalClaimStatusAndAmounts(
    amountClaimed,
    amountPassed,
    undefined,
    safeItem.remarks
  );

  return {
    ...safeItem,
    sourceType: 'master',
    amountClaimed,
    amountPassed,
    amountPending,
    claimStatus: evalResult.claimStatus,
    pendingStatus: evalResult.pendingStatus,
    pendingOrNotPassedAmount: evalResult.pendingOrNotPassedAmount,
    amountClassification: evalResult.amountClassification,
    includeInPendingSection: evalResult.includeInPendingSection,
  };
}

export function summarizeNormalizedClaims(claims: MedicalClaimItem[]): MedicalClaimSummary {
  let masterClaimsCount = 0;
  let totalClaimed = 0;
  let totalPassed = 0;
  let totalPending = 0;
  let pendingSectionCount = 0;
  let pendingOnlyCount = 0;
  let notPassedOnlyCount = 0;
  let pendingOnlyAmount = 0;
  let notPassedOnlyAmount = 0;

  let writerClaimsCount = 0;
  let writerPendingCount = 0;
  let writerPendingAmount = 0;
  let writerReturnedCount = 0;

  for (const c of claims) {
    if (c.sourceType === 'writer') {
      writerClaimsCount += 1;
      const isWriterReturned = c.claimStatus === 'Returned' || c.writerStatus === 'Returned';
      if (isWriterReturned) {
        writerReturnedCount += 1;
      } else {
        writerPendingCount += 1;
        writerPendingAmount = roundClaimCurrency(writerPendingAmount + c.amountClaimed);
      }
      continue;
    }

    masterClaimsCount += 1;
    const isReturned =
      c.claimStatus === 'Returned' ||
      (c.amountPassed <= 0 && isReturnedClaimRemark(c.remarks));

    if (!isReturned) {
      totalClaimed = roundClaimCurrency(totalClaimed + c.amountClaimed);
      totalPending = roundClaimCurrency(totalPending + c.amountPending);
    }
    totalPassed = roundClaimCurrency(totalPassed + c.amountPassed);

    if (!isReturned && c.includeInPendingSection) {
      pendingSectionCount += 1;
      if (c.pendingStatus === 'Not-Passed') {
        notPassedOnlyCount += 1;
        notPassedOnlyAmount = roundClaimCurrency(notPassedOnlyAmount + c.pendingOrNotPassedAmount);
      } else {
        pendingOnlyCount += 1;
        pendingOnlyAmount = roundClaimCurrency(pendingOnlyAmount + c.pendingOrNotPassedAmount);
      }
    }
  }

  return {
    totalClaims: masterClaimsCount + writerClaimsCount,
    masterClaimsCount,
    totalClaimed,
    totalPassed,
    totalPending,
    pendingSectionCount,
    pendingOnlyCount,
    notPassedOnlyCount,
    pendingOnlyAmount,
    notPassedOnlyAmount,
    writerClaimsCount,
    writerPendingCount,
    writerPendingAmount,
    writerReturnedCount,
  };
}
