/**
 * Canonical mapping between the Soroban dispute contract's status enum and
 * the off-chain Prisma `DisputeStatus` (issue #501).
 *
 * The contract publishes `Raised`, `UnderReview`, `Resolved`; the database adds
 * `PENDING` (an off-chain intent with no on-chain id yet) and `REFUNDED`
 * (closed by an escrow refund rather than a panel ruling). Keeping the mapping
 * in one place prevents the indexer, API and reconciliation job from drifting.
 */

import type { DisputeStatus, JobStatus } from "@prisma/client";

export type ChainDisputeStatus = "Raised" | "UnderReview" | "Resolved";
export type ChainEscrowStatus =
  | "Created"
  | "Active"
  | "Completed"
  | "Disputed"
  | "Refunded"
  | "Cancelled";

export const DISPUTE_STATUS_FROM_CHAIN: Record<ChainDisputeStatus, DisputeStatus> = {
  Raised: "RAISED",
  UnderReview: "UNDER_REVIEW",
  Resolved: "RESOLVED",
};

export const CHAIN_STATUS_FROM_DISPUTE: Record<
  Exclude<DisputeStatus, "PENDING" | "REFUNDED">,
  ChainDisputeStatus
> = {
  RAISED: "Raised",
  UNDER_REVIEW: "UnderReview",
  RESOLVED: "Resolved",
};

/** Map an on-chain dispute status (either casing/spelling) to DB status. */
export function mapChainDisputeStatus(status: unknown): DisputeStatus | null {
  if (typeof status !== "string") return null;
  const normalized = status.replace(/[_\s-]/g, "").toLowerCase();
  if (normalized === "raised") return "RAISED";
  if (normalized === "underreview") return "UNDER_REVIEW";
  if (normalized === "resolved") return "RESOLVED";
  return null;
}

/** Reverse mapping used to compare local state with chain views. */
export function mapLocalDisputeStatus(status: DisputeStatus): ChainDisputeStatus | null {
  if (status === "PENDING" || status === "REFUNDED") return null;
  return CHAIN_STATUS_FROM_DISPUTE[status];
}

/** Map the escrow contract's status to the mirrored Job status. */
export function mapChainEscrowStatus(status: unknown): JobStatus | null {
  if (typeof status !== "string") return null;
  switch (status.trim().toLowerCase()) {
    case "created":
      return "CREATED";
    case "active":
    case "funded":
      return "ACTIVE";
    case "completed":
      return "COMPLETED";
    case "disputed":
      return "DISPUTED";
    case "refunded":
      return "REFUNDED";
    case "cancelled":
    case "canceled":
      return "CANCELLED";
    default:
      return null;
  }
}

export function mapLocalEscrowStatus(status: JobStatus): ChainEscrowStatus | null {
  switch (status) {
    case "CREATED":
      return "Created";
    case "FUNDED":
    case "ACTIVE":
      return "Active";
    case "COMPLETED":
      return "Completed";
    case "DISPUTED":
      return "Disputed";
    case "REFUNDED":
      return "Refunded";
    case "CANCELLED":
      return "Cancelled";
    default:
      return null;
  }
}

export interface ApprovalProgress {
  status: DisputeStatus;
  approvalCount: number;
  approvalThreshold: number | null;
  threshold: number | null;
  required: number | null;
  panelVersion: number;
  approvedBy: string[];
  remaining: number | null;
  quorumReached: boolean;
  underReviewAt: string | Date | null;
  lastApprovalEventId?: string | null;
  lastApprovalLedger?: number | null;
  lastApprovalTxHash?: string | null;
}

/** Build the serializable approval progress view returned by the API. */
export function buildApprovalProgress(dispute: {
  status: DisputeStatus;
  approvalCount?: number | null;
  approvalThreshold?: number | null;
  panelVersion?: number | null;
  approvedBy?: string[] | null;
  underReviewAt?: Date | string | null;
  lastApprovalEventId?: string | null;
  lastApprovalLedger?: number | null;
  lastApprovalTxHash?: string | null;
}): ApprovalProgress {
  const approvalCount = dispute.approvalCount ?? 0;
  const threshold = dispute.approvalThreshold ?? null;
  const remaining = threshold === null ? null : Math.max(0, threshold - approvalCount);
  return {
    status: dispute.status,
    approvalCount,
    approvalThreshold: threshold,
    threshold,
    required: threshold,
    panelVersion: dispute.panelVersion ?? 0,
    approvedBy: dispute.approvedBy ?? [],
    remaining,
    quorumReached: threshold !== null && approvalCount >= threshold,
    underReviewAt: dispute.underReviewAt ?? null,
    lastApprovalEventId: dispute.lastApprovalEventId ?? null,
    lastApprovalLedger: dispute.lastApprovalLedger ?? null,
    lastApprovalTxHash: dispute.lastApprovalTxHash ?? null,
  };
}
