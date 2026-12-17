/**
 * disputeVerification.ts
 *
 * Chain-backed checks for the two places where the off-chain dispute mirror
 * could otherwise be made to disagree with the contracts (issues #513, #514,
 * #515):
 *
 * - linking a dispute id (`POST /:id/sync`, `/reconcile`) reads the on-chain
 *   `DisputeData` and the `dispute_for(escrow_contract, escrow_id)` mapping, so
 *   a participant cannot attach a foreign or nonexistent dispute;
 * - resolving a dispute validates the escrow's remaining balance from chain
 *   before building `arbitrate`, and confirms the submitted transaction through
 *   Soroban RPC before the DB is marked RESOLVED.
 *
 * Reads go through `readContractView` (simulation only). The API never submits a
 * transaction and never holds a wallet key.
 */

import {
  Address,
  TransactionBuilder,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { config } from "../config";
import { AppError } from "../middleware/errorHandler";
import { scAddress, scU64 } from "./scval";
import { networkPassphrase, readContractView, sorobanServer } from "./soroban";

export interface OnChainDispute {
  disputeId: bigint;
  escrowId: bigint;
  escrowContract: string;
  raisedBy: string;
  reason: string;
  status: "Raised" | "UnderReview" | "Resolved" | string;
  raisedAt: bigint;
  clientShare: bigint;
  freelancerShare: bigint;
}

export interface OnChainEscrowMilestone {
  amount: bigint;
  released: boolean;
  releasedAmount: bigint;
  deadline: bigint;
}

export interface OnChainEscrow {
  client: string;
  freelancer: string;
  token: string;
  totalAmount: bigint;
  milestones: OnChainEscrowMilestone[];
  status: string;
  createdAt: bigint;
  expiry: bigint;
}

function asBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  return null;
}

function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  return String(value);
}

/** Unit enums decode as `["Raised"]` from `scValToNative`, or as a string. */
export function normalizeOnChainStatus(value: unknown): string {
  if (Array.isArray(value) && value.length > 0) return String(value[0]);
  if (typeof value === "string") return value;
  return "";
}

export function normalizeAddress(value: string): string {
  try {
    return Address.fromString(value).toString();
  } catch {
    return value.trim();
  }
}

export function decodeOnChainDispute(
  raw: unknown,
  fallbackId?: bigint,
): OnChainDispute | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const escrowId = asBigInt(record.escrow_id ?? record.escrowId);
  if (escrowId === null) return null;
  const disputeId = asBigInt(record.dispute_id ?? record.disputeId) ?? fallbackId;
  if (disputeId === undefined) return null;
  const milestonesStatus = record.status;
  return {
    disputeId,
    escrowId,
    escrowContract: asString(record.escrow_contract ?? record.escrowContract),
    raisedBy: asString(record.raised_by ?? record.raisedBy),
    reason: asString(record.reason),
    status: normalizeOnChainStatus(milestonesStatus) || "Unknown",
    raisedAt: asBigInt(record.raised_at ?? record.raisedAt) ?? 0n,
    clientShare: asBigInt(record.client_share ?? record.clientShare) ?? 0n,
    freelancerShare: asBigInt(record.freelancer_share ?? record.freelancerShare) ?? 0n,
  };
}

export function decodeOnChainEscrow(raw: unknown): OnChainEscrow | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const rawMilestones = record.milestones;
  if (!Array.isArray(rawMilestones)) return null;
  const milestones: OnChainEscrowMilestone[] = [];
  for (const item of rawMilestones) {
    if (!item || typeof item !== "object") return null;
    const milestone = item as Record<string, unknown>;
    const amount = asBigInt(milestone.amount);
    const releasedAmount = asBigInt(milestone.released_amount ?? milestone.releasedAmount);
    if (amount === null || releasedAmount === null) return null;
    milestones.push({
      amount,
      released: Boolean(milestone.released),
      releasedAmount,
      deadline: asBigInt(milestone.deadline) ?? 0n,
    });
  }
  return {
    client: asString(record.client),
    freelancer: asString(record.freelancer),
    token: asString(record.token),
    totalAmount: asBigInt(record.total_amount ?? record.totalAmount) ?? 0n,
    milestones,
    status: normalizeOnChainStatus(record.status) || "Unknown",
    createdAt: asBigInt(record.created_at ?? record.createdAt) ?? 0n,
    expiry: asBigInt(record.expiry) ?? 0n,
  };
}

/** Remaining escrow balance in base units (`sum(amount - released_amount)`). */
export function remainingEscrowBalance(escrow: OnChainEscrow): bigint {
  return escrow.milestones.reduce(
    (total, milestone) => total + (milestone.amount - milestone.releasedAmount),
    0n,
  );
}

/** Read `dispute.get(id)`. `null` means the contract rejected the call. */
export async function fetchOnChainDispute(
  disputeId: bigint,
): Promise<OnChainDispute | null> {
  if (disputeId < 0n) return null;
  const raw = await readContractView(
    config.DISPUTE_CONTRACT_ID,
    "get",
    [scU64(disputeId)],
  );
  return decodeOnChainDispute(raw, disputeId);
}

/** Read `escrow.get(id)`. `null` means the escrow does not exist / call failed. */
export async function fetchOnChainEscrow(
  escrowId: bigint,
): Promise<OnChainEscrow | null> {
  const raw = await readContractView(
    config.ESCROW_CONTRACT_ID,
    "get",
    [scU64(escrowId)],
  );
  return decodeOnChainEscrow(raw);
}

/** Read `dispute.dispute_for(escrow_contract, escrow_id)`. */
export async function fetchDisputeIdForEscrow(
  escrowId: bigint,
  escrowContract: string = config.ESCROW_CONTRACT_ID,
): Promise<bigint | null> {
  const raw = await readContractView(
    config.DISPUTE_CONTRACT_ID,
    "dispute_for",
    [scAddress(escrowContract), scU64(escrowId)],
  );
  return asBigInt(raw);
}

export interface DisputeVerificationEvidence {
  disputeId: string;
  escrowId: string;
  escrowContract: string;
  raisedBy: string;
  disputeForId: string;
  verifiedAt: string;
}

export interface VerifyDisputeOwnershipInput {
  onChainId: bigint;
  escrowId: bigint;
  escrowContract?: string;
  /** The job's client and freelancer addresses (whichever exist). */
  participants: Array<string | null | undefined>;
}

export interface VerifiedDispute {
  dispute: OnChainDispute;
  evidence: DisputeVerificationEvidence;
}

/**
 * Prove that `onChainId` belongs to this escrow on this escrow contract and was
 * raised by one of the job's participants, and that `dispute_for` maps the
 * escrow back to the same id. Throws a typed 4xx on any mismatch.
 */
export async function verifyDisputeOwnership(
  input: VerifyDisputeOwnershipInput,
): Promise<VerifiedDispute> {
  const escrowContract = input.escrowContract ?? config.ESCROW_CONTRACT_ID;
  const dispute = await fetchOnChainDispute(input.onChainId);
  if (!dispute) {
    throw new AppError(400, "On-chain dispute not found");
  }
  if (dispute.escrowId !== input.escrowId) {
    throw new AppError(409, "On-chain dispute belongs to a different escrow");
  }
  if (
    normalizeAddress(dispute.escrowContract) !== normalizeAddress(escrowContract)
  ) {
    throw new AppError(409, "On-chain dispute belongs to a different escrow contract");
  }
  const participants = input.participants
    .filter((address): address is string => Boolean(address))
    .map(normalizeAddress);
  if (!participants.includes(normalizeAddress(dispute.raisedBy))) {
    throw new AppError(409, "On-chain dispute was raised by a non-participant");
  }
  const mappedId = await fetchDisputeIdForEscrow(input.escrowId, escrowContract);
  if (mappedId === null) {
    throw new AppError(409, "No on-chain dispute mapping found for this escrow");
  }
  if (mappedId !== input.onChainId) {
    throw new AppError(
      409,
      "On-chain dispute mapping does not point to this dispute id",
    );
  }
  const verifiedAt = new Date().toISOString();
  return {
    dispute,
    evidence: {
      disputeId: dispute.disputeId.toString(),
      escrowId: dispute.escrowId.toString(),
      escrowContract: normalizeAddress(dispute.escrowContract),
      raisedBy: normalizeAddress(dispute.raisedBy),
      disputeForId: mappedId.toString(),
      verifiedAt,
    },
  };
}

export function mapOnChainDisputeStatus(
  status: string,
): "RAISED" | "UNDER_REVIEW" | "RESOLVED" {
  switch (status) {
    case "UnderReview":
      return "UNDER_REVIEW";
    case "Resolved":
      return "RESOLVED";
    case "Raised":
    default:
      return "RAISED";
  }
}

export interface VerifyResolutionTransactionInput {
  txHash: string;
  disputeId: bigint;
  clientShare: bigint;
  freelancerShare: bigint;
  contractId?: string;
}

export type ResolutionTxVerification =
  | { ok: true; txHash: string; confirmedAt: Date }
  | { ok: false; code: "NOT_FOUND" | "FAILED" | "MISMATCH"; message: string };

interface Invocation {
  contractId: string;
  method: string;
  args: unknown[];
}

function decodeInvocation(transaction: unknown): Invocation | null {
  if (!transaction || typeof transaction !== "object") return null;
  const tx = transaction as { toEnvelope?: () => xdr.TransactionEnvelope };
  if (typeof tx.toEnvelope !== "function") return null;
  let envelope: xdr.TransactionEnvelope;
  try {
    envelope = tx.toEnvelope();
  } catch {
    return null;
  }
  let innerEnvelope = envelope;
  try {
    if (envelope.switch().name !== "envelopeTypeTx") {
      const inner = envelope.v1().tx();
      // Fee-bump envelopes are not used by the platform; a non-standard
      // envelope is treated as a mismatch rather than guessed at.
      if (!inner) return null;
    }
    innerEnvelope = envelope;
  } catch {
    return null;
  }
  let operations: xdr.Operation[];
  try {
    operations = innerEnvelope.v1().tx().operations();
  } catch {
    return null;
  }
  for (const operation of operations) {
    try {
      const body = operation.body();
      if (body.switch().name !== "invokeHostFunction") continue;
      const invoke = body.invokeHostFunctionOp().hostFunction().invokeContract();
      const contractId = Address.fromScAddress(invoke.contractAddress()).toString();
      const method = invoke.functionName().toString();
      const args = invoke.args().map((arg) => scValToNative(arg));
      return { contractId, method, args };
    } catch {
      // Try the next operation; non-contract operations are possible.
    }
  }
  return null;
}

/**
 * Confirm that `txHash` is a successful `dispute.arbitrate(disputeId,
 * clientShare, freelancerShare)` transaction on this deployment's dispute
 * contract. NOT_FOUND / FAILED / mismatched transactions are returned as
 * structured outcomes so the route can persist attempt failure state while
 * leaving the dispute itself untouched.
 */
export async function verifyResolutionTransaction(
  input: VerifyResolutionTransactionInput,
): Promise<ResolutionTxVerification> {
  const txHash = input.txHash.trim();
  let result: Awaited<ReturnType<typeof sorobanServer.getTransaction>>;
  try {
    result = await sorobanServer.getTransaction(txHash);
  } catch (err) {
    throw new AppError(
      503,
      `Soroban RPC is unavailable while verifying the resolution transaction: ${
        err instanceof Error ? err.message : String(err)
      }`,
      "SERVICE_UNAVAILABLE",
    );
  }

  const status = String((result as { status?: unknown })?.status ?? "").toUpperCase();
  if (status.includes("NOT_FOUND")) {
    return {
      ok: false,
      code: "NOT_FOUND",
      message: "Resolution transaction is not confirmed yet",
    };
  }
  if (!status.endsWith("SUCCESS")) {
    return {
      ok: false,
      code: "FAILED",
      message: "Resolution transaction failed on-chain",
    };
  }

  const envelopeXdr = (result as { envelopeXdr?: unknown }).envelopeXdr;
  let decoded: unknown = null;
  if (envelopeXdr) {
    try {
      // SDK `getTransaction` returns an already-decoded envelope; raw RPC
      // responses carry base64, and `fromXDR` accepts either at runtime.
      decoded = TransactionBuilder.fromXDR(
        envelopeXdr as unknown as Parameters<typeof TransactionBuilder.fromXDR>[0],
        networkPassphrase,
      );
    } catch {
      decoded = null;
    }
  }
  const invocation = decodeInvocation(decoded);
  if (!invocation) {
    return {
      ok: false,
      code: "MISMATCH",
      message: "Resolution transaction envelope does not contain an arbitrate invocation",
    };
  }

  const expectedContract = input.contractId ?? config.DISPUTE_CONTRACT_ID;
  if (
    normalizeAddress(invocation.contractId) !== normalizeAddress(expectedContract) ||
    invocation.method !== "arbitrate" ||
    invocation.args.length !== 3
  ) {
    return {
      ok: false,
      code: "MISMATCH",
      message: "Transaction is not a dispute.arbitrate call on the configured dispute contract",
    };
  }
  const [txDisputeId, txClientShare, txFreelancerShare] = invocation.args.map(asBigInt);
  if (
    txDisputeId !== input.disputeId ||
    txClientShare !== input.clientShare ||
    txFreelancerShare !== input.freelancerShare
  ) {
    return {
      ok: false,
      code: "MISMATCH",
      message: "Transaction split does not match the pending resolution attempt",
    };
  }
  return { ok: true, txHash, confirmedAt: new Date() };
}
