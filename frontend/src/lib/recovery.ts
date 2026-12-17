/**
 * recovery.ts
 *
 * Durable, versioned recovery records for multi-step flows that span on-chain
 * transactions and off-chain API writes (issues #509, #511, #512).
 *
 * Contributor Notes:
 * - Database job ids and on-chain escrow/dispute ids are separate counters and
 *   are always stored in separate fields (`dbJobId` vs `escrowId`). `id` is
 *   never overloaded.
 * - Every record carries a schema `version`, the owning `wallet`, and an
 *   `expiresAt` timestamp. Records are validated on read: a wrong version,
 *   wallet, or an expired record is discarded instead of being replayed.
 * - Storage failures (quota, corrupt JSON) degrade to `null`; recovery must
 *   never break the primary form flow.
 */

export const RECOVERY_SCHEMA_VERSION = 1 as const;
export const DEFAULT_RECOVERY_TTL_MS = 24 * 60 * 60 * 1000;

export const PENDING_ESCROW_KEY = "postjob_pending_escrow";
export const PENDING_DISPUTE_KEY = "pending_dispute_recovery";
export const DISPUTE_RESOLUTION_KEY = "dispute_resolution_tx";

export type EscrowRecoveryStage = "created" | "funded";

export interface PendingEscrowMilestoneInput {
  description: string;
  amount: string;
  deadline: string;
}

export interface PendingEscrowForm {
  title: string;
  description: string;
  freelancer: string;
  expirySeconds: number;
  milestones: PendingEscrowMilestoneInput[];
}

export interface PendingEscrowRecord {
  version: typeof RECOVERY_SCHEMA_VERSION;
  wallet: string;
  createdAt: number;
  expiresAt: number;
  stage: EscrowRecoveryStage;
  /** On-chain escrow id (u64) as a decimal string. */
  escrowId: string;
  createTxHash: string;
  fundTxHash: string | null;
  assetSymbol: string;
  tags: string[];
  form: PendingEscrowForm;
  /** Off-chain job id, set once POST /api/jobs succeeded. */
  dbJobId: string | null;
}

export type DisputeRecoveryStage = "opened" | "raised" | "recorded";

export interface PendingDisputeRecord {
  version: typeof RECOVERY_SCHEMA_VERSION;
  wallet: string;
  createdAt: number;
  expiresAt: number;
  stage: DisputeRecoveryStage;
  escrowId: string;
  dbJobId: string | null;
  reason: string;
  openTxHash?: string;
  raiseTxHash?: string;
  onChainDisputeId: string | null;
  offChainDisputeId: string | null;
}

export interface DisputeResolutionRecord {
  version: typeof RECOVERY_SCHEMA_VERSION;
  wallet: string;
  disputeId: string;
  onChainDisputeId: string;
  txHash: string;
  status: "confirmed";
  clientShare: string;
  freelancerShare: string;
  confirmedAt: number;
  expiresAt: number;
}

function canUseStorage(): boolean {
  try {
    return typeof localStorage !== "undefined" && typeof localStorage.getItem === "function";
  } catch {
    return false;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function parseRaw(key: string): unknown {
  if (!canUseStorage()) return null;
  let raw: string | null;
  try {
    raw = localStorage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    safeRemove(key);
    return null;
  }
}

function safeRemove(key: string): void {
  if (!canUseStorage()) return;
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore storage failures.
  }
}

export function writeRecoveryRecord(key: string, record: unknown): boolean {
  if (!canUseStorage()) return false;
  try {
    localStorage.setItem(key, JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

export function clearRecoveryRecord(key: string): void {
  safeRemove(key);
}

function isExpired(expiresAt: number, now: number): boolean {
  return !Number.isFinite(expiresAt) || expiresAt <= now;
}

function hasValidEnvelope(
  value: unknown,
  wallet: string,
  now: number,
): value is Record<string, unknown> {
  if (!isObject(value)) return false;
  if (value.version !== RECOVERY_SCHEMA_VERSION) return false;
  if (!isNonEmptyString(value.wallet) || value.wallet !== wallet) return false;
  if (typeof value.expiresAt !== "number" || isExpired(value.expiresAt, now)) return false;
  return true;
}

function isPendingEscrowRecord(
  value: Record<string, unknown>,
  wallet: string,
  now: number,
): value is PendingEscrowRecord & Record<string, unknown> {
  if (!hasValidEnvelope(value, wallet, now)) return false;
  if (value.stage !== "created" && value.stage !== "funded") return false;
  if (!isNonEmptyString(value.escrowId) || !/^\d+$/.test(value.escrowId)) return false;
  if (!isNonEmptyString(value.createTxHash)) return false;
  if (value.fundTxHash !== null && typeof value.fundTxHash !== "string") return false;
  if (!isNonEmptyString(value.assetSymbol)) return false;
  if (!isStringArray(value.tags)) return false;
  if (value.dbJobId !== null && !isNonEmptyString(value.dbJobId)) return false;
  if (!isObject(value.form)) return false;
  const form = value.form;
  if (
    !isNonEmptyString(form.title) ||
    !isNonEmptyString(form.description) ||
    !isNonEmptyString(form.freelancer) ||
    typeof form.expirySeconds !== "number" ||
    !Number.isFinite(form.expirySeconds) ||
    !Array.isArray(form.milestones)
  ) {
    return false;
  }
  return form.milestones.every((milestone) => {
    if (!isObject(milestone)) return false;
    return (
      typeof milestone.description === "string" &&
      typeof milestone.amount === "string" &&
      typeof milestone.deadline === "string"
    );
  });
}

function isPendingDisputeRecord(
  value: Record<string, unknown>,
  wallet: string,
  now: number,
): value is PendingDisputeRecord & Record<string, unknown> {
  if (!hasValidEnvelope(value, wallet, now)) return false;
  if (value.stage !== "opened" && value.stage !== "raised" && value.stage !== "recorded") {
    return false;
  }
  if (!isNonEmptyString(value.escrowId) || !/^\d+$/.test(value.escrowId)) return false;
  if (!isNonEmptyString(value.reason)) return false;
  if (value.dbJobId !== null && !isNonEmptyString(value.dbJobId)) return false;
  if (
    value.onChainDisputeId !== null &&
    (!isNonEmptyString(value.onChainDisputeId) || !/^\d+$/.test(value.onChainDisputeId))
  ) {
    return false;
  }
  if (value.offChainDisputeId !== null && !isNonEmptyString(value.offChainDisputeId)) {
    return false;
  }
  if (value.openTxHash !== undefined && typeof value.openTxHash !== "string") return false;
  if (value.raiseTxHash !== undefined && typeof value.raiseTxHash !== "string") return false;
  return true;
}

/**
 * Read the pending escrow record if it is valid for `wallet` and not expired.
 * Corrupt, wrong-version, and expired entries are removed.
 */
export function readPendingEscrow(
  wallet: string | null,
  now = Date.now(),
): PendingEscrowRecord | null {
  const raw = parseRaw(PENDING_ESCROW_KEY);
  if (raw === null) return null;

  if (!isObject(raw) || raw.version !== RECOVERY_SCHEMA_VERSION) {
    safeRemove(PENDING_ESCROW_KEY);
    return null;
  }
  if (typeof raw.expiresAt === "number" && isExpired(raw.expiresAt, now)) {
    safeRemove(PENDING_ESCROW_KEY);
    return null;
  }
  // A disconnected visitor or a different wallet must not see or resume it.
  if (!wallet || !isPendingEscrowRecord(raw, wallet, now)) return null;
  return raw as PendingEscrowRecord;
}

export function savePendingEscrow(record: PendingEscrowRecord): boolean {
  return writeRecoveryRecord(PENDING_ESCROW_KEY, record);
}

export function clearPendingEscrow(): void {
  clearRecoveryRecord(PENDING_ESCROW_KEY);
}

/** Read the pending dispute recovery record for `wallet`, if still valid. */
export function readPendingDispute(
  wallet: string | null,
  now = Date.now(),
): PendingDisputeRecord | null {
  const raw = parseRaw(PENDING_DISPUTE_KEY);
  if (raw === null) return null;

  if (!isObject(raw) || raw.version !== RECOVERY_SCHEMA_VERSION) {
    safeRemove(PENDING_DISPUTE_KEY);
    return null;
  }
  if (typeof raw.expiresAt === "number" && isExpired(raw.expiresAt, now)) {
    safeRemove(PENDING_DISPUTE_KEY);
    return null;
  }
  if (!wallet || !isPendingDisputeRecord(raw, wallet, now)) return null;
  return raw as PendingDisputeRecord;
}

export function savePendingDispute(record: PendingDisputeRecord): boolean {
  return writeRecoveryRecord(PENDING_DISPUTE_KEY, record);
}

export function clearPendingDispute(): void {
  clearRecoveryRecord(PENDING_DISPUTE_KEY);
}

export function saveDisputeResolution(record: DisputeResolutionRecord): boolean {
  return writeRecoveryRecord(DISPUTE_RESOLUTION_KEY, record);
}

export function readDisputeResolution(
  wallet: string | null,
  now = Date.now(),
): DisputeResolutionRecord | null {
  const raw = parseRaw(DISPUTE_RESOLUTION_KEY);
  if (!isObject(raw) || raw.version !== RECOVERY_SCHEMA_VERSION) return null;
  if (!wallet || raw.wallet !== wallet) return null;
  if (typeof raw.expiresAt !== "number" || isExpired(raw.expiresAt, now)) return null;
  if (
    !isNonEmptyString(raw.disputeId) ||
    !isNonEmptyString(raw.onChainDisputeId) ||
    !isNonEmptyString(raw.txHash)
  ) {
    return null;
  }
  return raw as unknown as DisputeResolutionRecord;
}

export function clearDisputeResolution(): void {
  clearRecoveryRecord(DISPUTE_RESOLUTION_KEY);
}
