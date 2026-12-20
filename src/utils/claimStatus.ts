import type {
  MedicalClaimItem,
  MedicalClaimStatus,
  MedicalClaimSummary,
  PendingBillStatus,
} from '../types/cghs.ts';

import { paiseToRupees, toPaise } from './currency.ts';

export type DerivedClaimStatus = MedicalClaimStatus;

export interface BillPendingEvaluation {
  claimStatus: MedicalClaimStatus;
  pendingStatus: PendingBillStatus;
  pendingOrNotPassedAmount: number;
  amountClassification: 'Pending' | 'Not-Passed' | 'Returned' | 'None';
  includeInPendingSection: boolean;
}

export function roundClaimCurrency(val: number): number {
  return paiseToRupees(toPaise(val));
}

export function isReturnedClaimRemark(remarks?: string): boolean {
  const text = String(remarks || '').trim();
  if (!text) return false;
  return /return(?:ed)?/i.test(text);
}

/**
 * Deterministic claim status and remaining amount calculation using exact paise math:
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
  const claimedPaise = Math.max(0, toPaise(amountClaimed));
  const passedPaise = Math.max(0, toPaise(amountPassed));
  const remainingPaise = Math.max(0, claimedPaise - passedPaise);
  const remaining = paiseToRupees(remainingPaise);

  if (passedPaise > 0) {
    if (remainingPaise <= 0) {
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

  if (claimedPaise > 0) {
    return {
      claimStatus: 'Pending',
      pendingStatus: 'Pending',
      pendingOrNotPassedAmount: paiseToRupees(claimedPaise),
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

  const passedPaise = Math.max(0, toPaise(amountPassed));
  if (passedPaise <= 0 && isReturnedClaimRemark(remarks)) {
    const claimedPaise = Math.max(0, toPaise(amountClaimed));
    return {
      claimStatus: 'Returned',
      pendingStatus: 'Returned',
      pendingOrNotPassedAmount: paiseToRupees(claimedPaise),
      amountClassification: claimedPaise > 0 ? 'Returned' : 'None',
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
  const amountClaimedPaise = Math.max(0, toPaise(safeItem.amountClaimed));
  const amountClaimed = paiseToRupees(amountClaimedPaise);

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
      amountClassification: isReturned ? 'Returned' : amountClaimedPaise > 0 ? 'Pending' : 'None',
      includeInPendingSection: !isReturned && amountClaimedPaise > 0,
    };
  }

  const amountPassedPaise = Math.max(0, toPaise(safeItem.amountPassed));
  const amountPassed = paiseToRupees(amountPassedPaise);
  const amountPending = paiseToRupees(Math.max(0, amountClaimedPaise - amountPassedPaise));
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
  let totalClaimedPaise = 0;
  let totalPassedPaise = 0;
  let totalPendingPaise = 0;
  let pendingSectionCount = 0;
  let pendingOnlyCount = 0;
  let notPassedOnlyCount = 0;
  let pendingOnlyPaise = 0;
  let notPassedOnlyPaise = 0;

  let writerClaimsCount = 0;
  let writerPendingCount = 0;
  let writerPendingPaise = 0;
  let writerReturnedCount = 0;

  for (const c of claims) {
    if (c.sourceType === 'writer') {
      writerClaimsCount += 1;
      const isWriterReturned = c.claimStatus === 'Returned' || c.writerStatus === 'Returned';
      if (isWriterReturned) {
        writerReturnedCount += 1;
      } else {
        writerPendingCount += 1;
        writerPendingPaise += toPaise(c.amountClaimed);
      }
      continue;
    }

    masterClaimsCount += 1;
    const claimedPaise = Math.max(0, toPaise(c.amountClaimed));
    const passedPaise = Math.max(0, toPaise(c.amountPassed));
    const pendingPaise = Math.max(0, toPaise(c.amountPending));
    const isReturned =
      c.claimStatus === 'Returned' ||
      (passedPaise <= 0 && isReturnedClaimRemark(c.remarks));

    if (!isReturned) {
      totalClaimedPaise += claimedPaise;
      totalPendingPaise += pendingPaise;
    }
    totalPassedPaise += passedPaise;

    if (!isReturned && c.includeInPendingSection) {
      pendingSectionCount += 1;
      const remPaise = Math.max(0, toPaise(c.pendingOrNotPassedAmount));
      if (c.pendingStatus === 'Not-Passed') {
        notPassedOnlyCount += 1;
        notPassedOnlyPaise += remPaise;
      } else {
        pendingOnlyCount += 1;
        pendingOnlyPaise += remPaise;
      }
    }
  }

  return {
    totalClaims: masterClaimsCount + writerClaimsCount,
    masterClaimsCount,
    totalClaimed: paiseToRupees(totalClaimedPaise),
    totalPassed: paiseToRupees(totalPassedPaise),
    totalPending: paiseToRupees(totalPendingPaise),
    pendingSectionCount,
    pendingOnlyCount,
    notPassedOnlyCount,
    pendingOnlyAmount: paiseToRupees(pendingOnlyPaise),
    notPassedOnlyAmount: paiseToRupees(notPassedOnlyPaise),
    writerClaimsCount,
    writerPendingCount,
    writerPendingAmount: paiseToRupees(writerPendingPaise),
    writerReturnedCount,
  };
}
