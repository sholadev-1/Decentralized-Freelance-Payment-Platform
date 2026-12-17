import { describe, it, expect, vi } from "vitest";
import { xdr } from "@stellar/stellar-sdk";
import {
  handleMilestoneReleased,
  handleResolved,
  type IndexerStore,
  type MilestoneReleaseStores,
} from "../indexer";
import { buildEscrowReceipt } from "../lib/receipt";

function makeResolutionStore() {
  const job: any = {
    id: "job_1",
    escrowId: 7n,
    asset: "USDC",
    status: "ACTIVE",
    totalAmount: "10",
    milestones: [
      {
        id: "m0",
        index: 0,
        amount: "10",
        status: "PENDING",
        releasedAmount: "0",
        releasedAt: null,
        releaseEventIds: [],
      },
    ],
    disputes: [],
  };
  const releases: any[] = [];
  const store: any = {
    job: {
      findUnique: vi.fn(async ({ where }: any) => (where.escrowId === 7n ? job : null)),
      update: vi.fn(async ({ data }: any) => {
        Object.assign(job, data);
        return job;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        if (where.escrowId === 7n) Object.assign(job, data);
        return { count: 1 };
      }),
    },
    milestone: {
      update: vi.fn(async ({ where, data }: any) => {
        const milestone = job.milestones.find((m: any) => m.id === where.id);
        if (milestone) Object.assign(milestone, data);
        return milestone;
      }),
    },
    dispute: {
      findFirst: vi.fn(async () => job.disputes[0] ?? null),
      updateMany: vi.fn(async ({ data }: any) => {
        if (job.disputes[0]) Object.assign(job.disputes[0], data);
        return { count: job.disputes.length };
      }),
    },
    milestoneRelease: {
      upsert: vi.fn(async ({ create }: any) => {
        if (!releases.find((r) => r.eventId === create.eventId)) releases.push(create);
        return create;
      }),
    },
  };
  return { store: store as unknown as IndexerStore, job, releases };
}

function releasedEvent(id: string, ledger: number, index: number, amount: bigint) {
  return {
    id,
    ledger,
    txHash: `tx-${id}`,
    topic: [xdr.ScVal.scvSymbol("milestone_released")],
    value: xdr.ScVal.scvVoid(),
  } as any;
}

describe("dispute resolution accounting (#502)", () => {
  it("preserves prior partial releases and stores exact resolution shares/provenance", async () => {
    const { store, job, releases } = makeResolutionStore();
    job.milestones[0].amount = "10";
    job.disputes.push({
      id: "d1",
      onChainId: 3n,
      jobId: "job_1",
      status: "RAISED",
      priorReleasedBaseUnits: null,
      preResolution: null,
    });

    // 4 USDC released partially before the dispute.
    await handleMilestoneReleased(
      { escrow_id: 7n, index: 0, amount: 40_000_000n },
      store as unknown as MilestoneReleaseStores,
      { ...releasedEvent("evt-partial", 50, 0, 40_000_000n), value: xdr.ScVal.scvVoid() } as any,
    );
    expect(job.milestones[0].releasedAmount).toBe("4");
    expect(job.milestones[0].status).toBe("PENDING");
    expect(job.milestones[0].releaseEventIds).toContain("evt-partial");
    expect(releases).toHaveLength(1);

    // Replaying the partial release event does not pay twice.
    await handleMilestoneReleased(
      { escrow_id: 7n, index: 0, amount: 40_000_000n },
      store as unknown as MilestoneReleaseStores,
      { ...releasedEvent("evt-partial", 50, 0, 40_000_000n), value: xdr.ScVal.scvVoid() } as any,
    );
    expect(job.milestones[0].releasedAmount).toBe("4");

    const resolutionEvent = {
      id: "evt-resolved",
      ledger: 60,
      txHash: "tx-resolved",
      topic: [xdr.ScVal.scvSymbol("resolved")],
      value: xdr.ScVal.scvVoid(),
    } as any;
    // Remaining 6 USDC splits 2 client / 4 freelancer.
    await handleResolved(
      7n,
      store,
      { client_share: 20_000_000n, freelancer_share: 40_000_000n },
      resolutionEvent,
    );

    expect(job.status).toBe("COMPLETED");
    expect(job.milestones[0]).toMatchObject({
      status: "RELEASED",
      releasedAmount: "10",
      preResolutionReleasedAmount: "4",
    });
    const dispute = job.disputes[0];
    expect(dispute.status).toBe("RESOLVED");
    expect(dispute.clientShareBaseUnits).toBe(20_000_000n);
    expect(dispute.freelancerShareBaseUnits).toBe(40_000_000n);
    expect(dispute.priorReleasedBaseUnits).toBe(40_000_000n);
    expect(dispute.resolutionLedger).toBe(60);
    expect(dispute.resolutionTxHash).toBe("tx-resolved");
    expect(dispute.resolutionEventId).toBe("evt-resolved");
    expect(String(dispute.clientShare)).toBe("2");
    expect(String(dispute.freelancerShare)).toBe("4");

    // Replaying the same resolution event is a no-op (no state rewrite).
    const updateCalls = (store.job.updateMany as any).mock.calls.length;
    await handleResolved(
      7n,
      store,
      { client_share: 20_000_000n, freelancer_share: 40_000_000n },
      resolutionEvent,
    );
    expect((store.job.updateMany as any).mock.calls.length).toBe(updateCalls);

    // Receipt reports exact shares and history, not percentages.
    const receipt = buildEscrowReceipt(
      7n,
      {
        id: "job_1",
        title: "T",
        description: "D",
        status: "COMPLETED",
        asset: "USDC",
        totalAmount: "10",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        expiresAt: null,
        client: null,
        freelancer: null,
        milestones: [
          {
            index: 0,
            description: null,
            amount: "10",
            status: "RELEASED",
            deadline: null,
            releasedAt: new Date("2026-01-02T00:00:00Z"),
            releasedAmount: "10",
            preResolutionReleasedAmount: "4",
          },
        ],
        disputes: [dispute],
      },
      [],
      new Date("2026-01-03T00:00:00Z"),
    );
    expect(receipt.dispute).toMatchObject({
      clientShare: "2",
      freelancerShare: "4",
      priorReleased: "4",
      clientShareBaseUnits: "20000000",
      freelancerShareBaseUnits: "40000000",
      priorReleasedBaseUnits: "40000000",
      resolutionLedger: 60,
      resolutionTxHash: "tx-resolved",
    });
    // Freelancer got 4 before + 4 at resolution = 8; client got 2.
    expect(receipt.totals).toEqual({ released: "8", outstanding: "0" });
    expect(receipt.milestones[0].preResolutionReleasedAmount).toBe("4");
  });

  it("falls back to exact share base units without float drift", () => {
    const receipt = buildEscrowReceipt(
      7n,
      {
        id: "job_1",
        title: "T",
        description: "D",
        status: "COMPLETED",
        asset: "USDC",
        totalAmount: "10",
        createdAt: new Date("2026-01-01T00:00:00Z"),
        expiresAt: null,
        client: null,
        freelancer: null,
        milestones: [
          {
            index: 0,
            description: null,
            amount: "10",
            status: "RELEASED",
            deadline: null,
            releasedAt: null,
            releasedAmount: "10",
          },
        ],
        disputes: [
          {
            id: "d1",
            onChainId: 1n,
            status: "RESOLVED",
            clientShare: null,
            freelancerShare: null,
            clientShareBaseUnits: 15_000_000n,
            freelancerShareBaseUnits: 85_000_000n,
            priorReleasedBaseUnits: 0n,
          },
        ],
      },
      [],
    );
    expect(receipt.dispute?.clientShare).toBe("1.5");
    expect(receipt.dispute?.freelancerShare).toBe("8.5");
    expect(receipt.totals).toEqual({ released: "8.5", outstanding: "0" });
  });
});
