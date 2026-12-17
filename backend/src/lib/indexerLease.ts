/**
 * Database-backed leader election for the indexer (#504).
 *
 * Every replica tries to acquire a lease per (network, contract). Only the
 * owner whose lease is unexpired may advance the cursor, so two replicas
 * sharing one database cannot race each other on the same event stream.
 * Heartbeats renew the lease; when a leader dies, its lease expires and another
 * replica can take over.
 */

import { randomUUID } from "node:crypto";

export interface IndexerLeaseRow {
  id: string;
  network: string;
  contractId: string;
  ownerId: string;
  acquiredAt: Date;
  heartbeatAt: Date;
  expiresAt: Date;
}

export interface IndexerLeaseStore {
  tryAcquire(args: {
    id: string;
    network: string;
    contractId: string;
    ownerId: string;
    now: Date;
    expiresAt: Date;
  }): Promise<boolean>;
  renew(args: { id: string; ownerId: string; now: Date; expiresAt: Date }): Promise<boolean>;
  release(args: { id: string; ownerId: string; now: Date }): Promise<void>;
}

export interface LeaseManagerOptions {
  store?: IndexerLeaseStore | null;
  network: string;
  contractIds: readonly string[];
  ownerId?: string;
  ttlMs?: number;
  heartbeatMs?: number;
  now?: () => Date;
  log?: (message: string) => void;
}

export function newOwnerId(): string {
  return `${process.pid}-${randomUUID()}`;
}

export function leaseId(network: string, contractId: string): string {
  return `indexer:${network}:${contractId}`;
}

/** Prisma-backed lease store, or null when the model is unavailable (unit tests). */
export function createPrismaLeaseStore(prismaLike: any): IndexerLeaseStore | null {
  const model = prismaLike?.indexerLease;
  if (!model?.create || !model?.updateMany) return null;
  return {
    async tryAcquire({ id, network, contractId, ownerId, now, expiresAt }) {
      try {
        await model.create({
          data: { id, network, contractId, ownerId, acquiredAt: now, heartbeatAt: now, expiresAt },
        });
        return true;
      } catch (err: any) {
        if (err?.code !== "P2002" && !String(err?.message ?? "").includes("Unique constraint")) {
          // Fall through to the conditional takeover attempt: a concurrent
          // create may have raced us, which updateMany can still resolve.
        }
      }
      const result = await model.updateMany({
        where: { id, expiresAt: { lte: now } },
        data: { ownerId, network, contractId, acquiredAt: now, heartbeatAt: now, expiresAt },
      });
      return (result?.count ?? 0) > 0;
    },
    async renew({ id, ownerId, now, expiresAt }) {
      const result = await model.updateMany({
        where: { id, ownerId, expiresAt: { gt: now } },
        data: { heartbeatAt: now, expiresAt },
      });
      return (result?.count ?? 0) > 0;
    },
    async release({ id, ownerId, now }) {
      if (model.deleteMany) {
        await model.deleteMany({ where: { id, ownerId } });
      } else {
        await model.updateMany({
          where: { id, ownerId },
          data: { expiresAt: now, heartbeatAt: now },
        });
      }
    },
  };
}

export class IndexerLeaseManager {
  readonly ownerId: string;
  readonly network: string;
  readonly contractIds: string[];
  private readonly store: IndexerLeaseStore | null;
  private readonly ttlMs: number;
  private readonly heartbeatMs: number;
  private readonly now: () => Date;
  private readonly log: (message: string) => void;
  private held: Set<string> = new Set();
  private leader = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private inFlight: Promise<void> | null = null;
  private hasStore: boolean;

  constructor(options: LeaseManagerOptions) {
    this.store = options.store ?? null;
    this.hasStore = this.store !== null;
    this.network = options.network;
    this.contractIds = [...options.contractIds];
    this.ownerId = options.ownerId ?? newOwnerId();
    this.ttlMs = options.ttlMs ?? 30_000;
    this.heartbeatMs = options.heartbeatMs ?? Math.max(250, Math.floor(this.ttlMs / 3));
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (() => undefined);
    // Without a lease table (narrow unit-test mocks) the process is the leader.
    this.leader = !this.hasStore || this.contractIds.length === 0;
  }

  get isLeader(): boolean {
    return this.leader;
  }

  get leaseIds(): string[] {
    return this.contractIds.map((id) => leaseId(this.network, id));
  }

  get usesLease(): boolean {
    return this.hasStore && this.contractIds.length > 0;
  }

  async acquire(): Promise<boolean> {
    if (!this.hasStore || this.contractIds.length === 0) {
      this.leader = true;
      return true;
    }
    if (this.stopped) return false;
    try {
      const now = this.now();
      const expiresAt = new Date(now.getTime() + this.ttlMs);
      // Acquire sequentially in a stable order. Two replicas racing on a
      // multi-contract deployment then cannot each win a different contract
      // and deadlock leadership; the loser releases anything partial.
      let allOwned = true;
      for (const contractId of this.contractIds) {
        const id = leaseId(this.network, contractId);
        const owned = this.held.has(id)
          ? await this.store!.renew({ id, ownerId: this.ownerId, now, expiresAt })
          : await this.store!.tryAcquire({
              id,
              network: this.network,
              contractId,
              ownerId: this.ownerId,
              now,
              expiresAt,
            });
        if (owned) {
          this.held.add(id);
        } else {
          this.held.delete(id);
          allOwned = false;
          break;
        }
      }
      this.leader = allOwned;
      if (!this.leader) {
        await this.releaseOthers();
      }
      return this.leader;
    } catch (err) {
      this.log(`[indexer] lease acquire failed: ${err instanceof Error ? err.message : String(err)}`);
      this.leader = false;
      return false;
    }
  }

  start(): void {
    if (!this.hasStore || this.stopped) return;
    const tick = () => {
      if (this.stopped || this.inFlight) return;
      this.inFlight = this.heartbeat()
        .catch((err) =>
          this.log(
            `[indexer] lease heartbeat failed: ${err instanceof Error ? err.message : String(err)}`,
          ),
        )
        .finally(() => {
          this.inFlight = null;
        });
    };
    tick();
    this.timer = setInterval(tick, this.heartbeatMs);
    this.timer.unref?.();
  }

  private async heartbeat(): Promise<void> {
    if (!this.leader) {
      await this.acquire();
      return;
    }
    const now = this.now();
    const expiresAt = new Date(now.getTime() + this.ttlMs);
    let allHeld = true;
    for (const contractId of this.contractIds) {
      const id = leaseId(this.network, contractId);
      const owned = await this.store!.renew({ id, ownerId: this.ownerId, now, expiresAt });
      if (!owned) {
        allHeld = false;
        this.held.delete(id);
      }
    }
    if (!allHeld) {
      this.leader = false;
      this.log("[indexer] lost leader lease");
    }
  }

  private async releaseOthers(): Promise<void> {
    if (!this.store || this.held.size === 0) return;
    const now = this.now();
    for (const id of [...this.held]) {
      await this.store.release({ id, ownerId: this.ownerId, now }).catch(() => undefined);
    }
    this.held.clear();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.leader = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.inFlight;
    if (this.store && this.contractIds.length > 0) {
      const now = this.now();
      for (const contractId of this.contractIds) {
        const id = leaseId(this.network, contractId);
        await this.store.release({ id, ownerId: this.ownerId, now }).catch(() => undefined);
      }
    }
    this.held.clear();
  }
}
