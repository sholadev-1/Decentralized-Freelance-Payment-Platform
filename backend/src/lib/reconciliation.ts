/**
 * Chain-vs-database reconciliation (#503).
 *
 * The event indexer is the primary writer, but an event can be missed (deploy
 * downtime beyond the RPC retention window, a bug fixed later, a crashed poll).
 * This job reads the authoritative escrow and dispute views for every linked
 * job, compares status/milestones/participants/token/dispute shares with the
 * database, records per-field discrepancies with chain provenance, and repairs
 * drift through idempotent updates that mirror the event handlers.
 */

import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Networks,
  scValToNative,
  SorobanRpc,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { config } from "../config";
import { prisma } from "../db";
import { ASSETS, fromBaseUnits, toBaseUnits } from "./assets";
import { mapChainDisputeStatus, mapChainEscrowStatus } from "./disputeStatus";
import { setReconciliationMetrics } from "./metrics";

const SIMULATION_ONLY_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

export interface ChainMilestoneSnapshot {
  amount: bigint | number | string;
  released?: boolean;
  released_amount?: bigint | number | string;
  releasedAmount?: bigint | number | string;
  deadline?: bigint | number | string;
}

export interface ChainEscrowSnapshot {
  escrowId?: bigint | number | string;
  client?: string;
  freelancer?: string;
  token?: string;
  total_amount?: bigint | number | string;
  totalAmount?: bigint | number | string;
  status: unknown;
  milestones: ChainMilestoneSnapshot[];
}

export interface ChainDisputeSnapshot {
  id?: bigint | number | string;
  escrow_id?: bigint | number | string;
  escrowId?: bigint | number | string;
  raised_by?: string;
  raisedBy?: string;
  reason?: string;
  status: unknown;
  client_share?: bigint | number | string;
  freelancer_share?: bigint | number | string;
  clientShare?: bigint | number | string;
  freelancerShare?: bigint | number | string;
}

export interface ChainStateSnapshot<T> {
  state: T;
  /** Ledger at which the authoritative view was observed. */
  ledger?: number;
  txHash?: string | null;
  eventId?: string | null;
}

export interface OnChainStateReader {
  getLatestLedger?(): Promise<number | null>;
  getEscrow(escrowId: bigint): Promise<ChainStateSnapshot<ChainEscrowSnapshot> | null>;
  getDisputeForEscrow(
    escrowId: bigint,
  ): Promise<ChainStateSnapshot<ChainDisputeSnapshot> | null>;
}

export interface ReconciliationStore {
  job: {
    findMany(args?: any): Promise<any[]>;
    update?(args: any): Promise<any>;
    updateMany?(args: any): Promise<any>;
    findUnique?(args: any): Promise<any>;
  };
  milestone: {
    update(args: any): Promise<any>;
    updateMany?(args: any): Promise<any>;
  };
  dispute: {
    upsert?(args: any): Promise<any>;
    update?(args: any): Promise<any>;
    updateMany?(args: any): Promise<any>;
    findMany?(args: any): Promise<any>;
    findFirst?(args: any): Promise<any>;
  };
  reconciliationRun?: {
    create?(args: any): Promise<any>;
    update?(args: any): Promise<any>;
    findFirst?(args: any): Promise<any>;
  };
  reconciliationAudit?: {
    create?(args: any): Promise<any>;
    createMany?(args: any): Promise<any>;
    findMany?(args: any): Promise<any>;
  };
  notification?: {
    create?(args: any): Promise<any>;
    findUnique?(args: any): Promise<any>;
  };
}

export interface ReconciliationAuditEntry {
  runId?: string;
  jobId?: string;
  escrowId?: string;
  disputeId?: string;
  entity: "job" | "milestone" | "dispute" | "escrow" | string;
  field: string;
  localValue: string | null;
  chainValue: string | null;
  repaired: boolean;
  sourceLedger: number | null;
  sourceTxHash: string | null;
  sourceEventId: string | null;
  reason?: string | null;
}

export interface ReconciliationResult {
  runId?: string;
  status: "COMPLETED" | "FAILED";
  trigger: string;
  dryRun: boolean;
  startedAt: string;
  finishedAt: string;
  checkedJobs: number;
  mismatchCount: number;
  repairedCount: number;
  failedCount: number;
  mismatches: ReconciliationAuditEntry[];
  audits: ReconciliationAuditEntry[];
  error?: string;
}

export interface RunReconciliationOptions {
  reader?: OnChainStateReader;
  store?: ReconciliationStore;
  dryRun?: boolean;
  trigger?: string;
  now?: Date;
  log?: (message: string) => void;
  /** Optional fixed source ledger when a reader cannot report one. */
  latestLedger?: number;
}

/** Normalize a Soroban enum value into its plain variant name. */
export function normalizeChainEnum(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    return normalizeChainEnum(value[0]);
  }
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const key of ["tag", "name", "variant", "kind"]) {
      if (typeof obj[key] === "string") return obj[key] as string;
    }
    const keys = Object.keys(obj);
    if (keys.length === 1) return keys[0];
  }
  return null;
}

function asBase(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return null;
}

function asString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

function decimalsFor(asset: string): number {
  return ASSETS[String(asset).toUpperCase()]?.decimals ?? 7;
}

function toXdrArg(value: unknown): xdr.ScVal {
  if (value instanceof xdr.ScVal) return value;
  if (typeof value === "bigint" || typeof value === "number") {
    return nativeToScVal(BigInt(value), { type: "u64" });
  }
  if (typeof value === "string") {
    return Address.fromString(value).toScVal();
  }
  throw new Error(`Unsupported contract argument: ${String(value)}`);
}

/**
 * Default reader backed by read-only contract simulation (`escrow.get`,
 * `dispute.dispute_for` + `dispute.get`), the same pattern as contractFreshness.
 */
export class SorobanOnChainStateReader implements OnChainStateReader {
  private readonly escrowContractId: string;
  private readonly disputeContractId: string;
  private readonly readViewFn?: (
    contractId: string,
    method: string,
    args: xdr.ScVal[],
  ) => Promise<unknown>;
  private readonly server?: SorobanRpc.Server;
  private lastLedger: number | null = null;

  constructor(options: {
    escrowContractId?: string;
    disputeContractId?: string;
    sorobanServer?: SorobanRpc.Server;
    readView?: (contractId: string, method: string, args: xdr.ScVal[]) => Promise<unknown>;
  } = {}) {
    this.escrowContractId = options.escrowContractId ?? config.ESCROW_CONTRACT_ID ?? "";
    this.disputeContractId = options.disputeContractId ?? config.DISPUTE_CONTRACT_ID ?? "";
    this.server = options.sorobanServer;
    this.readViewFn = options.readView;
  }

  private get serverOrThrow(): SorobanRpc.Server {
    if (this.server) return this.server;
    return new SorobanRpc.Server(config.SOROBAN_RPC_URL, {
      allowHttp: config.SOROBAN_RPC_URL?.startsWith("http://") ?? false,
    });
  }

  private async readView(contractId: string, method: string, args: xdr.ScVal[]): Promise<unknown> {
    if (this.readViewFn) return this.readViewFn(contractId, method, args);
    if (!contractId) throw new Error(`${method}: contract id is not configured`);
    const network =
      config.STELLAR_NETWORK === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;
    const server = this.serverOrThrow;
    const account = new Account(SIMULATION_ONLY_SOURCE, "0");
    const contract = new Contract(contractId);
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: network })
      .addOperation(contract.call(method, ...args))
      .setTimeout(30)
      .build();
    const sim: any = await server.simulateTransaction(tx);
    if (typeof sim?.latestLedger === "number") {
      this.lastLedger = Math.max(this.lastLedger ?? 0, sim.latestLedger);
    }
    if (SorobanRpc.Api.isSimulationSuccess(sim) && sim.result) {
      return scValToNative(sim.result.retval);
    }
    throw new Error(
      `Simulation failed for ${method}: ${
        SorobanRpc.Api.isSimulationError(sim) ? sim.error : "unknown error"
      }`,
    );
  }

  async getLatestLedger(): Promise<number | null> {
    if (this.lastLedger !== null) return this.lastLedger;
    try {
      const tip = await this.serverOrThrow.getLatestLedger();
      this.lastLedger = tip.sequence;
      return tip.sequence;
    } catch {
      return null;
    }
  }

  async getEscrow(escrowId: bigint): Promise<ChainStateSnapshot<ChainEscrowSnapshot> | null> {
    if (!this.escrowContractId) return null;
    try {
      const raw = await this.readView(this.escrowContractId, "get", [
        nativeToScVal(escrowId, { type: "u64" }),
      ]);
      if (!raw || typeof raw !== "object") return null;
      const data = raw as Record<string, unknown>;
      const milestonesRaw = Array.isArray(data.milestones)
        ? (data.milestones as Array<Record<string, unknown>>)
        : [];
      const state: ChainEscrowSnapshot = {
        escrowId,
        client: asString(data.client) ?? undefined,
        freelancer: asString(data.freelancer) ?? undefined,
        token: asString(data.token) ?? undefined,
        total_amount: (data.total_amount ?? data.totalAmount ?? 0) as any,
        status: data.status,
        milestones: milestonesRaw.map((m) => ({
          amount: (m.amount ?? 0) as any,
          released: Boolean(m.released),
          released_amount: (m.released_amount ?? m.releasedAmount ?? 0) as any,
          releasedAmount: (m.releasedAmount ?? m.released_amount ?? 0) as any,
          deadline: m.deadline as any,
        })),
      };
      return { state, ledger: this.lastLedger ?? undefined };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/NotFound|not found|MissingValue/i.test(message)) return null;
      throw err;
    }
  }

  async getDisputeForEscrow(
    escrowId: bigint,
  ): Promise<ChainStateSnapshot<ChainDisputeSnapshot> | null> {
    if (!this.disputeContractId || !this.escrowContractId) return null;
    try {
      const disputeIdRaw = await this.readView(this.disputeContractId, "dispute_for", [
        toXdrArg(this.escrowContractId),
        nativeToScVal(escrowId, { type: "u64" }),
      ]);
      const disputeId = asBase(disputeIdRaw);
      if (disputeId === null) return null;
      const raw = await this.readView(this.disputeContractId, "get", [
        nativeToScVal(disputeId, { type: "u64" }),
      ]);
      if (!raw || typeof raw !== "object") return null;
      const data = raw as Record<string, unknown>;
      const state: ChainDisputeSnapshot = {
        id: disputeId,
        escrow_id: (data.escrow_id ?? data.escrowId ?? escrowId) as any,
        escrowId: (data.escrowId ?? data.escrow_id ?? escrowId) as any,
        raised_by: asString(data.raised_by ?? data.raisedBy) ?? undefined,
        raisedBy: asString(data.raisedBy ?? data.raised_by) ?? undefined,
        reason: asString(data.reason) ?? undefined,
        status: data.status,
        client_share: (data.client_share ?? data.clientShare ?? 0) as any,
        freelancer_share: (data.freelancer_share ?? data.freelancerShare ?? 0) as any,
        clientShare: (data.clientShare ?? data.client_share ?? 0) as any,
        freelancerShare: (data.freelancerShare ?? data.freelancer_share ?? 0) as any,
      };
      return { state, ledger: this.lastLedger ?? undefined };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/NotFound|not found|MissingValue|Error\(Contract, #1\)/i.test(message)) return null;
      throw err;
    }
  }
}

async function readJsonSafe(value: unknown): Promise<any> {
  try {
    return JSON.parse(
      JSON.stringify(value, (_key, val) => (typeof val === "bigint" ? val.toString() : val)),
    );
  } catch {
    return null;
  }
}

/**
 * Compare and (unless dryRun) repair one linked job against authoritative chain
 * snapshots. Pure enough to drive with injected reader/store in tests.
 */
function unwrapSnapshot<T>(value: any): ChainStateSnapshot<T> | null {
  if (value === null || value === undefined) return null;
  const ledger = value.ledger ?? value.sourceLedger;
  const txHash = value.txHash ?? value.sourceTxHash ?? null;
  const eventId = value.eventId ?? value.sourceEventId ?? null;
  if (value.state !== undefined) {
    return { state: value.state as T, ledger, txHash, eventId };
  }
  return { state: value as T, ledger, txHash, eventId };
}

export async function reconcileJob(
  job: any,
  rawChainEscrow: ChainStateSnapshot<ChainEscrowSnapshot> | null,
  rawChainDispute: ChainStateSnapshot<ChainDisputeSnapshot> | null,
  store: ReconciliationStore,
  options: { runId?: string; dryRun?: boolean; sourceLedger?: number | null; now?: Date } = {},
): Promise<ReconciliationAuditEntry[]> {
  const chainEscrow = unwrapSnapshot<ChainEscrowSnapshot>(rawChainEscrow);
  const chainDispute = unwrapSnapshot<ChainDisputeSnapshot>(rawChainDispute);
  const audits: ReconciliationAuditEntry[] = [];
  const dryRun = options.dryRun === true;
  const decimals = decimalsFor(job.asset);
  const jobId = String(job.id);
  const escrowId = job.escrowId !== null && job.escrowId !== undefined ? String(job.escrowId) : undefined;
  const sourceLedger =
    chainDispute?.ledger ?? chainEscrow?.ledger ?? options.sourceLedger ?? null;
  const sourceTxHash = chainDispute?.txHash ?? chainEscrow?.txHash ?? null;
  const sourceEventId = chainDispute?.eventId ?? chainEscrow?.eventId ?? null;

  const record = async (
    entry: Omit<ReconciliationAuditEntry, "runId" | "jobId" | "escrowId" | "sourceLedger" | "sourceTxHash" | "sourceEventId">,
  ) => {
    const audit: ReconciliationAuditEntry = {
      runId: options.runId,
      jobId,
      escrowId,
      sourceLedger,
      sourceTxHash,
      sourceEventId,
      ...entry,
    };
    audits.push(audit);
    if (!dryRun && store.reconciliationAudit?.create) {
      try {
        await store.reconciliationAudit.create({
          data: {
            runId: audit.runId ?? null,
            jobId: audit.jobId ?? null,
            escrowId: job.escrowId ?? null,
            disputeId: audit.disputeId ?? null,
            entity: audit.entity,
            field: audit.field,
            localValue: audit.localValue,
            chainValue: audit.chainValue,
            repaired: audit.repaired,
            sourceLedger: audit.sourceLedger,
            sourceTxHash: audit.sourceTxHash,
            sourceEventId: audit.sourceEventId,
            reason: audit.reason ?? null,
          },
        });
      } catch {
        // Auditing failure does not undo the repair.
      }
    }
  };

  if (!chainEscrow) {
    await record({
      entity: "escrow",
      field: "escrow",
      localValue: escrowId ?? null,
      chainValue: null,
      repaired: false,
      reason: "escrow not found on chain",
    });
    return audits;
  }

  const escrow = chainEscrow.state;
  const chainStatus = mapChainEscrowStatus(normalizeChainEnum(escrow.status));
  const localNormalized =
    job.status === "FUNDED" ? "ACTIVE" : (job.status as string);
  if (chainStatus && chainStatus !== localNormalized) {
    // A locally REFUNDED/CANCELLED job is terminal; only repair when chain is
    // authoritative and differs.
    const repaired = !dryRun;
    if (repaired && store.job.updateMany) {
      await store.job.updateMany({
        where: { id: job.id },
        data: { status: chainStatus },
      });
      job.status = chainStatus;
    } else if (repaired && store.job.update) {
      await store.job.update({ where: { id: job.id }, data: { status: chainStatus } });
      job.status = chainStatus;
    }
    await record({
      entity: "job",
      field: "status",
      localValue: localNormalized,
      chainValue: chainStatus,
      repaired,
    });
  }

  const chainTotal = asBase(escrow.total_amount ?? escrow.totalAmount);
  if (chainTotal !== null && Array.isArray(escrow.milestones)) {
    let milestoneSum = 0n;
    let allNumeric = escrow.milestones.length > 0;
    for (const m of escrow.milestones) {
      const amount = asBase(m.amount);
      if (amount === null) {
        allNumeric = false;
        break;
      }
      milestoneSum += amount;
    }
    if (allNumeric && milestoneSum !== chainTotal) {
      await record({
        entity: "escrow",
        field: "milestoneTotal",
        localValue: milestoneSum.toString(),
        chainValue: chainTotal.toString(),
        repaired: false,
        reason: "conservation violation: milestone amounts do not sum to escrow total",
      });
    }
  }
  if (chainTotal !== null) {
    const localTotal = toBaseUnits(String(job.totalAmount), decimals);
    if (localTotal !== chainTotal) {
      const repaired = !dryRun;
      if (repaired) {
        const next = fromBaseUnits(chainTotal, decimals);
        if (store.job.update) {
          await store.job.update({ where: { id: job.id }, data: { totalAmount: next } });
        }
        job.totalAmount = next;
      }
      await record({
        entity: "job",
        field: "totalAmount",
        localValue: localTotal.toString(),
        chainValue: chainTotal.toString(),
        repaired,
      });
    }
  }

  // Token matches the configured asset contract.
  if (escrow.token) {
    const expectedContracts = [
      config.USDC_CONTRACT_ID ? { symbol: "USDC", id: config.USDC_CONTRACT_ID } : null,
      config.XLM_CONTRACT_ID ? { symbol: "XLM", id: config.XLM_CONTRACT_ID } : null,
    ].filter(Boolean) as Array<{ symbol: string; id: string }>;
    if (expectedContracts.length > 0) {
      const expected = expectedContracts.find((c) => c.id === escrow.token);
      const localMatches = expected
        ? job.asset === expected.symbol
        : false;
      if (!localMatches) {
        const repaired = !dryRun && Boolean(expected);
        if (repaired && expected) {
          if (store.job.update) {
            await store.job.update({ where: { id: job.id }, data: { asset: expected.symbol } });
          }
          job.asset = expected.symbol;
        }
        await record({
          entity: "job",
          field: "token",
          localValue: String(job.asset),
          chainValue: String(escrow.token),
          repaired,
          ...(expected ? {} : { reason: "chain token does not match a configured asset" }),
        });
      }
    }
  }

  // Participants.
  const localClient = job.client?.stellarAddress ?? job.clientAddress ?? null;
  if (escrow.client && localClient && String(escrow.client) !== String(localClient)) {
    await record({
      entity: "job",
      field: "client",
      localValue: String(localClient),
      chainValue: String(escrow.client),
      repaired: false,
      reason: "participant mismatch requires manual review",
    });
  }
  const localFreelancer =
    job.freelancer?.stellarAddress ?? job.freelancerAddress ?? null;
  if (escrow.freelancer && localFreelancer && String(escrow.freelancer) !== String(localFreelancer)) {
    await record({
      entity: "job",
      field: "freelancer",
      localValue: String(localFreelancer),
      chainValue: String(escrow.freelancer),
      repaired: false,
      reason: "participant mismatch requires manual review",
    });
  }

  // Milestones: compare amounts, status and released amounts by index.
  const localMilestones: any[] = Array.isArray(job.milestones) ? [...job.milestones] : [];
  const chainMilestones = Array.isArray(escrow.milestones) ? escrow.milestones : [];
  if (localMilestones.length !== chainMilestones.length) {
    await record({
      entity: "milestone",
      field: "count",
      localValue: String(localMilestones.length),
      chainValue: String(chainMilestones.length),
      repaired: false,
      reason: "milestone breakdown differs; requires off-chain metadata review",
    });
  }
  const comparable = Math.min(localMilestones.length, chainMilestones.length);
  for (let i = 0; i < comparable; i++) {
    const local = localMilestones[i];
    const chain = chainMilestones[i];
    const chainAmount = asBase(chain.amount);
    if (chainAmount !== null) {
      const localAmount = toBaseUnits(String(local.amount), decimals);
      if (localAmount !== chainAmount) {
        const repaired = !dryRun;
        const next = fromBaseUnits(chainAmount, decimals);
        if (repaired) {
          await store.milestone.update({
            where: { id: local.id },
            data: { amount: next },
          });
          local.amount = next;
        }
        await record({
          entity: "milestone",
          field: `milestones[${local.index ?? i}].amount`,
          localValue: localAmount.toString(),
          chainValue: chainAmount.toString(),
          repaired,
        });
      }
    }

    const chainReleasedBase = asBase(chain.released_amount ?? chain.releasedAmount);
    const chainReleased = Boolean(chain.released) || (chainReleasedBase !== null && chainReleasedBase > 0n);
    const chainReleasedAmount =
      chainReleasedBase !== null && chainReleasedBase > 0n
        ? chainReleasedBase
        : chainReleased && chainAmount !== null
          ? chainAmount
          : 0n;
    const localReleasedBase = toBaseUnits(String(local.releasedAmount ?? "0"), decimals);
    if (chainReleased && chainReleasedAmount !== localReleasedBase) {
      const repaired = !dryRun;
      const next = fromBaseUnits(chainReleasedAmount, decimals);
      const full = chainAmount !== null && chainReleasedAmount >= chainAmount;
      if (repaired) {
        const data: Record<string, unknown> = { releasedAmount: next };
        if (full) {
          data.status = "RELEASED";
          if (!local.releasedAt) data.releasedAt = options.now ?? new Date();
          // Preserve the partial-release history when reconciliation settles a
          // milestone that had been paid down before resolution (#502/#503).
          if (
            (local.preResolutionReleasedAmount === null ||
              local.preResolutionReleasedAmount === undefined) &&
            localReleasedBase > 0n &&
            localReleasedBase < chainReleasedAmount
          ) {
            data.preResolutionReleasedAmount = fromBaseUnits(localReleasedBase, decimals);
            local.preResolutionReleasedAmount = data.preResolutionReleasedAmount;
          }
        }
        await store.milestone.update({ where: { id: local.id }, data });
        local.releasedAmount = next;
        if (full) {
          local.status = "RELEASED";
        }
      }
      await record({
        entity: "milestone",
        field: `milestones[${local.index ?? i}].releasedAmount`,
        localValue: localReleasedBase.toString(),
        chainValue: chainReleasedAmount.toString(),
        repaired,
      });
    } else if (!chainReleased && localReleasedBase > 0n && chainStatus !== "COMPLETED" && chainStatus !== "REFUNDED") {
      const repaired = !dryRun;
      if (repaired) {
        await store.milestone.update({
          where: { id: local.id },
          data: { releasedAmount: "0", status: "PENDING" },
        });
        local.releasedAmount = "0";
        local.status = "PENDING";
      }
      await record({
        entity: "milestone",
        field: `milestones[${local.index ?? i}].releasedAmount`,
        localValue: localReleasedBase.toString(),
        chainValue: "0",
        repaired,
      });
    }

    if (chainReleased && local.status !== "RELEASED") {
      const repaired = !dryRun;
      const previousStatus = String(local.status);
      if (repaired) {
        const data: Record<string, unknown> = {
          status: "RELEASED",
          releasedAt: local.releasedAt ?? options.now ?? new Date(),
        };
        if (
          (local.preResolutionReleasedAmount === null ||
            local.preResolutionReleasedAmount === undefined) &&
          localReleasedBase > 0n
        ) {
          data.preResolutionReleasedAmount = fromBaseUnits(localReleasedBase, decimals);
          local.preResolutionReleasedAmount = data.preResolutionReleasedAmount;
        }
        await store.milestone.update({ where: { id: local.id }, data });
        local.status = "RELEASED";
      }
      await record({
        entity: "milestone",
        field: `milestones[${local.index ?? i}].status`,
        localValue: previousStatus,
        chainValue: "RELEASED",
        repaired,
      });
    }
  }

  // Dispute state + exact shares.
  let localDispute: any = null;
  if (Array.isArray(job.disputes) && job.disputes.length > 0) {
    const chainId = asBase(chainDispute?.state.id);
    localDispute =
      (chainId !== null
        ? job.disputes.find((d: any) => d.onChainId !== null && BigInt(d.onChainId) === chainId)
        : null) ??
      job.disputes.find((d: any) => d.status !== "PENDING") ??
      job.disputes[0];
  }

  if (chainDispute && !localDispute) {
    const d = chainDispute.state;
    const chainId = asBase(d.id);
    const mappedStatus = mapChainDisputeStatus(normalizeChainEnum(d.status)) ?? "RAISED";
    const clientBase = asBase(d.client_share ?? d.clientShare);
    const freelancerBase = asBase(d.freelancer_share ?? d.freelancerShare);
    const upsertDispute = store.dispute.upsert?.bind(store.dispute);
    const repaired = !dryRun && typeof upsertDispute === "function";
    if (repaired && upsertDispute) {
      const created = await upsertDispute({
        where: { jobId: job.id },
        create: {
          jobId: job.id,
          onChainId: chainId,
          raisedByAddress: String(d.raised_by ?? d.raisedBy ?? ""),
          reason: String(d.reason ?? "Reconciled from chain"),
          status: mappedStatus,
          ...(mappedStatus === "RESOLVED" && clientBase !== null && freelancerBase !== null
            ? {
                clientShare: fromBaseUnits(clientBase, decimals),
                freelancerShare: fromBaseUnits(freelancerBase, decimals),
                clientShareBaseUnits: clientBase,
                freelancerShareBaseUnits: freelancerBase,
                resolvedAt: options.now ?? new Date(),
                resolutionLedger: sourceLedger,
                resolutionTxHash: sourceTxHash,
                resolutionEventId: sourceEventId,
              }
            : {}),
        },
        update: {
          onChainId: chainId,
          status: mappedStatus,
          ...(mappedStatus === "RESOLVED" && clientBase !== null && freelancerBase !== null
            ? {
                clientShare: fromBaseUnits(clientBase, decimals),
                freelancerShare: fromBaseUnits(freelancerBase, decimals),
                clientShareBaseUnits: clientBase,
                freelancerShareBaseUnits: freelancerBase,
                resolvedAt: options.now ?? new Date(),
                resolutionLedger: sourceLedger,
                resolutionTxHash: sourceTxHash,
                resolutionEventId: sourceEventId,
              }
            : {}),
        },
      });
      if (job.disputes) job.disputes.push(created);
      localDispute = created ?? { jobId: job.id, status: mappedStatus };
    }
    await record({
      entity: "dispute",
      field: "dispute",
      localValue: null,
      chainValue: String(chainId ?? ""),
      repaired,
    });
  } else if (chainDispute && localDispute) {
    const d = chainDispute.state;
    const chainId = asBase(d.id);
    const mappedStatus = mapChainDisputeStatus(normalizeChainEnum(d.status));
    const localStatus = localDispute.status as string;
    const refundException = localStatus === "REFUNDED" && chainStatus === "REFUNDED";
    if (chainId !== null && localDispute.onChainId === null) {
      const repaired = !dryRun;
      if (repaired) {
        if (typeof store.dispute.update === "function") {
          await store.dispute.update({ where: { id: localDispute.id }, data: { onChainId: chainId } });
        } else if (typeof store.dispute.upsert === "function") {
          await store.dispute.upsert({
            where: { jobId: job.id },
            create: {} as any,
            update: { onChainId: chainId },
          });
        }
        localDispute.onChainId = chainId;
      }
      await record({
        entity: "dispute",
        field: "onChainId",
        localValue: null,
        chainValue: String(chainId),
        repaired,
      });
    }
    if (mappedStatus && mappedStatus !== localStatus && !refundException) {
      const repaired = !dryRun;
      if (repaired) {
        const data: Record<string, unknown> = { status: mappedStatus };
        if (mappedStatus === "UNDER_REVIEW" && !localDispute.underReviewAt) {
          data.underReviewAt = options.now ?? new Date();
        }
        if (mappedStatus === "RESOLVED") {
          data.resolvedAt = options.now ?? new Date();
          data.resolutionLedger = sourceLedger;
          data.resolutionTxHash = sourceTxHash;
          data.resolutionEventId = sourceEventId;
        }
        await updateDispute(store, localDispute, data);
        Object.assign(localDispute, data);
      }
      await record({
        entity: "dispute",
        field: "status",
        localValue: localStatus,
        chainValue: mappedStatus,
        repaired,
      });
    }

    const sharesPresent =
      normalizeChainEnum(d.status)?.toLowerCase() === "resolved" ||
      mappedStatus === "RESOLVED" ||
      asBase(d.client_share ?? d.clientShare) !== null;
    if (sharesPresent) {
      const clientBase = asBase(d.client_share ?? d.clientShare) ?? 0n;
      const freelancerBase = asBase(d.freelancer_share ?? d.freelancerShare) ?? 0n;
      const localClientBase =
        localDispute.clientShareBaseUnits !== null && localDispute.clientShareBaseUnits !== undefined
          ? BigInt(String(localDispute.clientShareBaseUnits))
          : localDispute.clientShare !== null && localDispute.clientShare !== undefined
            ? toBaseUnits(String(localDispute.clientShare), decimals)
            : null;
      const localFreelancerBase =
        localDispute.freelancerShareBaseUnits !== null && localDispute.freelancerShareBaseUnits !== undefined
          ? BigInt(String(localDispute.freelancerShareBaseUnits))
          : localDispute.freelancerShare !== null && localDispute.freelancerShare !== undefined
            ? toBaseUnits(String(localDispute.freelancerShare), decimals)
            : null;

      const totalBase = chainTotal ?? toBaseUnits(String(job.totalAmount), decimals);
      const sharesSum = clientBase + freelancerBase;
      if (sharesSum > totalBase) {
        await record({
          entity: "dispute",
          field: "shares",
          localValue: `${localClientBase ?? "null"}/${localFreelancerBase ?? "null"}`,
          chainValue: `${clientBase}/${freelancerBase}`,
          repaired: false,
          reason: "conservation violation: shares exceed escrow total",
        });
      } else if (localClientBase !== clientBase || localFreelancerBase !== freelancerBase) {
        const repaired = !dryRun;
        if (repaired) {
          // Preserve what was already paid to the freelancer before resolution.
          let priorBase: bigint;
          if (
            localDispute.priorReleasedBaseUnits !== null &&
            localDispute.priorReleasedBaseUnits !== undefined
          ) {
            priorBase = BigInt(String(localDispute.priorReleasedBaseUnits));
          } else {
            priorBase = 0n;
            for (const milestone of localMilestones) {
              const pre = milestone.preResolutionReleasedAmount;
              const value =
                pre !== null && pre !== undefined
                  ? String(pre)
                  : localDispute.status === "RESOLVED"
                    ? "0"
                    : String(milestone.releasedAmount ?? "0");
              priorBase += toBaseUnits(value, decimals);
            }
            if (priorBase === 0n && sharesSum < totalBase) {
              priorBase = totalBase - sharesSum;
            }
          }
          if (priorBase + sharesSum > totalBase) {
            await record({
              entity: "dispute",
              field: "shares",
              localValue: `${localClientBase ?? "null"}/${localFreelancerBase ?? "null"}`,
              chainValue: `${clientBase}/${freelancerBase}`,
              repaired: false,
              reason: "conservation violation: prior releases + shares exceed escrow total",
            });
          } else {
            const data: Record<string, unknown> = {
              clientShare: fromBaseUnits(clientBase, decimals),
              freelancerShare: fromBaseUnits(freelancerBase, decimals),
              clientShareBaseUnits: clientBase,
              freelancerShareBaseUnits: freelancerBase,
              priorReleasedBaseUnits: priorBase,
            };
            await updateDispute(store, localDispute, data);
            Object.assign(localDispute, data);
          }
        }
        await record({
          entity: "dispute",
          field: "clientShare",
          localValue: localClientBase === null ? null : localClientBase.toString(),
          chainValue: clientBase.toString(),
          repaired,
        });
        if (localFreelancerBase !== freelancerBase) {
          await record({
            entity: "dispute",
            field: "freelancerShare",
            localValue: localFreelancerBase === null ? null : localFreelancerBase.toString(),
            chainValue: freelancerBase.toString(),
            repaired,
          });
        }
      }
    }
  } else if (!chainDispute && localDispute && localDispute.status !== "PENDING" && localDispute.status !== "REFUNDED") {
    await record({
      entity: "dispute",
      field: "dispute",
      localValue: String(localDispute.onChainId ?? localDispute.id ?? ""),
      chainValue: null,
      repaired: false,
      reason: "local dispute has no on-chain counterpart",
    });
  }

  return audits;
}

async function updateDispute(
  store: ReconciliationStore,
  dispute: any,
  data: Record<string, unknown>,
): Promise<void> {
  if (typeof store.dispute.update === "function" && dispute.id) {
    await store.dispute.update({ where: { id: dispute.id }, data });
  } else if (typeof store.dispute.updateMany === "function") {
    const where = dispute.jobId ? { jobId: dispute.jobId } : { id: dispute.id };
    await store.dispute.updateMany({ where, data });
  }
}

/**
 * Run one full reconciliation pass over every job linked to an escrow.
 */
export async function runReconciliation(
  options: RunReconciliationOptions = {},
): Promise<ReconciliationResult> {
  const store = (options.store ?? (prisma as unknown as ReconciliationStore)) as ReconciliationStore;
  const reader =
    options.reader ??
    new SorobanOnChainStateReader({
      escrowContractId: config.ESCROW_CONTRACT_ID,
      disputeContractId: config.DISPUTE_CONTRACT_ID,
    });
  const dryRun = options.dryRun === true;
  const trigger = options.trigger ?? "manual";
  const startedAt = options.now ?? new Date();
  const log = options.log ?? ((message: string) => console.log(message));
  let run: any = null;
  try {
    if (!dryRun && store.reconciliationRun?.create) {
      run = await store.reconciliationRun.create({
        data: {
          startedAt,
          status: "RUNNING",
          trigger,
        },
      });
    }
  } catch (err) {
    log(`[reconciliation] could not create run row: ${err instanceof Error ? err.message : String(err)}`);
  }
  const runId: string | undefined = run?.id;

  let checkedJobs = 0;
  let failedCount = 0;
  const audits: ReconciliationAuditEntry[] = [];
  let fatalError: string | undefined;

  try {
    const jobs = await store.job.findMany({
      where: { escrowId: { not: null } },
      include: {
        milestones: { orderBy: { index: "asc" } },
        disputes: { orderBy: { createdAt: "desc" } },
        client: true,
        freelancer: true,
      },
    });

    const latestLedger =
      options.latestLedger ?? (await reader.getLatestLedger?.().catch(() => null)) ?? null;

    for (const job of jobs) {
      checkedJobs++;
      try {
        const escrowId = BigInt(String(job.escrowId));
        let escrow: ChainStateSnapshot<ChainEscrowSnapshot> | null;
        let dispute: ChainStateSnapshot<ChainDisputeSnapshot> | null;
        try {
          escrow = await reader.getEscrow(escrowId);
        } catch (err) {
          failedCount++;
          audits.push({
            runId,
            jobId: String(job.id),
            escrowId: String(job.escrowId),
            entity: "escrow",
            field: "read",
            localValue: null,
            chainValue: null,
            repaired: false,
            sourceLedger: latestLedger,
            sourceTxHash: null,
            sourceEventId: null,
            reason: `chain read failed: ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }
        try {
          dispute = await reader.getDisputeForEscrow(escrowId);
        } catch (err) {
          failedCount++;
          audits.push({
            runId,
            jobId: String(job.id),
            escrowId: String(job.escrowId),
            entity: "dispute",
            field: "read",
            localValue: null,
            chainValue: null,
            repaired: false,
            sourceLedger: latestLedger,
            sourceTxHash: null,
            sourceEventId: null,
            reason: `chain read failed: ${err instanceof Error ? err.message : String(err)}`,
          });
          dispute = null;
        }
        const jobAudits = await reconcileJob(job, escrow, dispute, store, {
          runId,
          dryRun,
          sourceLedger: latestLedger,
          now: options.now,
        });
        audits.push(...jobAudits);
      } catch (err) {
        failedCount++;
        audits.push({
          runId,
          jobId: String(job.id),
          escrowId: job.escrowId !== null ? String(job.escrowId) : undefined,
          entity: "job",
          field: "reconcile",
          localValue: null,
          chainValue: null,
          repaired: false,
          sourceLedger: latestLedger,
          sourceTxHash: null,
          sourceEventId: null,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
    }
  } catch (err) {
    fatalError = err instanceof Error ? err.message : String(err);
  }

  const finishedAt = options.now ?? new Date();
  const repairedCount = audits.filter((a) => a.repaired).length;
  const mismatchCount = audits.length;
  const result: ReconciliationResult = {
    runId,
    status: fatalError ? "FAILED" : "COMPLETED",
    trigger,
    dryRun,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    checkedJobs,
    mismatchCount,
    repairedCount,
    failedCount,
    mismatches: audits,
    audits,
    ...(fatalError ? { error: fatalError } : {}),
  };

  try {
    if (!dryRun && runId && store.reconciliationRun?.update) {
      await store.reconciliationRun.update({
        where: { id: runId },
        data: {
          finishedAt,
          status: result.status,
          checkedJobs,
          mismatchCount,
          repairedCount,
          failedCount,
          error: fatalError ?? null,
          summary: await readJsonSafe({ audits }),
        },
      });
    }
  } catch (err) {
    log(`[reconciliation] could not update run row: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    setReconciliationMetrics({
      lastRunAt: finishedAt,
      mismatchCount,
      repairedCount,
      now: finishedAt,
    });
  } catch {
    // Metrics are best-effort.
  }

  log(
    `[reconciliation] ${result.status}: checked ${checkedJobs} job(s), ` +
      `${mismatchCount} mismatch(es), ${repairedCount} repaired, ${failedCount} failed` +
      (dryRun ? " (dry run)" : ""),
  );

  return result;
}

export interface ReconciliationJobOptions extends RunReconciliationOptions {
  intervalMs?: number;
  onRun?: (result: ReconciliationResult) => void | Promise<void>;
}

export interface ReconciliationJob {
  runOnce: () => Promise<ReconciliationResult | null>;
  stop: () => void;
}

/** Periodic reconciliation scheduler (timer unref'd, non-overlapping). */
export function startReconciliationJob(options: ReconciliationJobOptions = {}): ReconciliationJob {
  const intervalMs = options.intervalMs ?? config.RECONCILIATION_INTERVAL_MS ?? 5 * 60 * 1000;
  const log = options.log ?? ((message: string) => console.log(message));
  let running = false;
  let stopped = false;
  let inFlight: Promise<unknown> | null = null;

  const runOnce = async (): Promise<ReconciliationResult | null> => {
    if (running || stopped) return null;
    running = true;
    try {
      const result = await runReconciliation({
        ...options,
        trigger: options.trigger ?? "scheduled",
      });
      try {
        await options.onRun?.(result);
      } catch (err) {
        log(
          `[reconciliation] onRun callback failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return result;
    } catch (err) {
      log(
        `[reconciliation] scheduled run failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    } finally {
      running = false;
    }
  };

  if (intervalMs <= 0) {
    return { runOnce, stop: () => undefined };
  }

  inFlight = runOnce().finally(() => {
    inFlight = null;
  });
  const timer = setInterval(() => {
    if (stopped || inFlight) return;
    inFlight = runOnce().finally(() => {
      inFlight = null;
    });
  }, intervalMs);
  timer.unref?.();

  return {
    runOnce,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/** Latest reconciliation status for admin/health endpoints (#503). */
export async function getReconciliationStatus(options: {
  store?: Pick<ReconciliationStore, "reconciliationRun">;
  now?: Date;
  maxAgeMs?: number;
} = {}): Promise<{
  status: "ok" | "stale" | "degraded" | "never_run";
  lastRunAt: string | null;
  lastCompletedAt: string | null;
  ageMs: number | null;
  stale: boolean;
  mismatchCount: number;
  repairedCount: number;
  failedCount: number;
  checkedJobs: number;
  lastStatus: string | null;
  maxAgeMs: number;
}> {
  const model = options.store?.reconciliationRun ?? (prisma as any)?.reconciliationRun;
  const now = options.now ?? new Date();
  const maxAgeMs = options.maxAgeMs ?? config.RECONCILIATION_MAX_AGE_MS ?? 15 * 60 * 1000;
  let row: any = null;
  if (typeof model?.findFirst === "function") {
    try {
      row = await model.findFirst({ orderBy: { startedAt: "desc" } });
    } catch {
      row = null;
    }
  }
  if (!row) {
    return {
      status: "never_run",
      lastRunAt: null,
      lastCompletedAt: null,
      ageMs: null,
      stale: true,
      mismatchCount: 0,
      repairedCount: 0,
      failedCount: 0,
      checkedJobs: 0,
      lastStatus: null,
      maxAgeMs,
    };
  }
  const lastRunAtDate = row.finishedAt ?? row.startedAt ?? null;
  const ageMs = lastRunAtDate ? Math.max(0, now.getTime() - new Date(lastRunAtDate).getTime()) : null;
  const stale = ageMs === null || ageMs > maxAgeMs;
  const mismatchCount = Number(row.mismatchCount ?? 0);
  const lastStatus = row.status ?? null;
  const status =
    lastStatus === "FAILED"
      ? "degraded"
      : stale
        ? "stale"
        : mismatchCount > 0
          ? "degraded"
          : "ok";
  return {
    status,
    lastRunAt: row.startedAt ? new Date(row.startedAt).toISOString() : null,
    lastCompletedAt: row.finishedAt ? new Date(row.finishedAt).toISOString() : null,
    ageMs,
    stale,
    mismatchCount,
    repairedCount: Number(row.repairedCount ?? 0),
    failedCount: Number(row.failedCount ?? 0),
    checkedJobs: Number(row.checkedJobs ?? 0),
    lastStatus,
    maxAgeMs,
  };
}
