import { describe, it, expect, vi, afterEach } from "vitest";
import {
  getReconciliationStatus,
  reconcileJob,
  runReconciliation,
  startReconciliationJob,
  type OnChainStateReader,
  type ReconciliationStore,
} from "../lib/reconciliation";
import { checkRetentionWindowAlert } from "../lib/alerts";

function makeJob(overrides: Record<string, any> = {}): any {
  return {
    id: "job_1",
    escrowId: 7n,
    asset: "USDC",
    status: "ACTIVE",
    totalAmount: "10",
    client: { stellarAddress: "GCLIENT" },
    freelancer: { stellarAddress: "GFREELANCER" },
    milestones: [
      {
        id: "m0",
        index: 0,
        amount: "4",
        status: "PENDING",
        releasedAmount: "0",
        releasedAt: null,
      },
      {
        id: "m1",
        index: 1,
        amount: "6",
        status: "PENDING",
        releasedAmount: "0",
        releasedAt: null,
      },
    ],
    disputes: [],
    ...overrides,
  };
}

function makeStore(jobs: any[]) {
  const audits: any[] = [];
  const runs: any[] = [];
  const store: any = {
    job: {
      findMany: vi.fn(async () => jobs),
      update: vi.fn(async ({ where, data }: any) => {
        const job = jobs.find((j) => j.id === where.id);
        if (job) Object.assign(job, data);
        return job;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const job = jobs.find((j) => j.id === where.id);
        if (job) Object.assign(job, data);
        return { count: job ? 1 : 0 };
      }),
    },
    milestone: {
      update: vi.fn(async ({ where, data }: any) => {
        const milestone = jobs.flatMap((j) => j.milestones).find((m) => m.id === where.id);
        if (milestone) Object.assign(milestone, data);
        return milestone;
      }),
    },
    dispute: {
      upsert: vi.fn(async ({ where, create, update }: any) => {
        const job = jobs.find((j) => j.id === where.jobId);
        if (!job) throw new Error("no job");
        const existing = job.disputes[0];
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const created = { id: "d1", ...create };
        job.disputes.push(created);
        return created;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const dispute = jobs.flatMap((j) => j.disputes).find((d) => d.id === where.id);
        if (dispute) Object.assign(dispute, data);
        return dispute;
      }),
      updateMany: vi.fn(async ({ data }: any) => ({ count: 1, data })),
    },
    reconciliationAudit: {
      create: vi.fn(async ({ data }: any) => {
        audits.push(data);
        return data;
      }),
    },
    reconciliationRun: {
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `run_${runs.length + 1}`, ...data };
        runs.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: any) => {
        const row = runs.find((r) => r.id === where.id);
        if (row) Object.assign(row, data);
        return row;
      }),
      findFirst: vi.fn(async () => runs[runs.length - 1] ?? null),
    },
  };
  return { store: store as unknown as ReconciliationStore, audits, runs, raw: store };
}

function reader(escrow: any, dispute: any = null): OnChainStateReader {
  return {
    getLatestLedger: async () => 500,
    getEscrow: async () => escrow,
    getDisputeForEscrow: async () => dispute,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("reconciliation job (#503)", () => {
  const chainEscrow = {
    state: {
      escrowId: 7n,
      client: "GCLIENT",
      freelancer: "GFREELANCER",
      total_amount: 100_000_000n,
      status: "Completed",
      milestones: [
        { amount: 40_000_000n, released: true, released_amount: 40_000_000n },
        { amount: 60_000_000n, released: true, released_amount: 60_000_000n },
      ],
    },
    ledger: 490,
    txHash: "tx-resolve",
    eventId: "evt-resolve",
  };

  it("repairs a missed resolution with exact shares, history and provenance", async () => {
    const job = makeJob({
      status: "DISPUTED",
      milestones: [
        { id: "m0", index: 0, amount: "4", status: "PENDING", releasedAmount: "4", releasedAt: null, preResolutionReleasedAmount: null },
        { id: "m1", index: 1, amount: "6", status: "PENDING", releasedAmount: "0", releasedAt: null, preResolutionReleasedAmount: null },
      ],
      disputes: [
        {
          id: "d1",
          onChainId: 3n,
          jobId: "job_1",
          status: "UNDER_REVIEW",
          clientShare: null,
          freelancerShare: null,
          clientShareBaseUnits: null,
          freelancerShareBaseUnits: null,
          priorReleasedBaseUnits: null,
        },
      ],
    });
    const { store, audits } = makeStore([job]);
    const chainDispute = {
      state: { id: 3n, status: "Resolved", client_share: 20_000_000n, freelancer_share: 40_000_000n },
      ledger: 490,
      txHash: "tx-resolve",
      eventId: "evt-resolve",
    };

    const result = await runReconciliation({
      store,
      reader: reader(chainEscrow, chainDispute),
      now: new Date("2026-12-16T00:00:00Z"),
      log: () => undefined,
    });

    expect(result.status).toBe("COMPLETED");
    expect(result.checkedJobs).toBe(1);
    expect(result.mismatchCount).toBeGreaterThan(0);
    expect(result.repairedCount).toBeGreaterThan(0);
    expect(job.status).toBe("COMPLETED");
    expect(job.milestones[0]).toMatchObject({
      status: "RELEASED",
      releasedAmount: "4",
      preResolutionReleasedAmount: "4",
    });
    expect(job.milestones[1]).toMatchObject({ status: "RELEASED", releasedAmount: "6" });
    expect(job.disputes[0]).toMatchObject({
      status: "RESOLVED",
      clientShareBaseUnits: 20_000_000n,
      freelancerShareBaseUnits: 40_000_000n,
      priorReleasedBaseUnits: 40_000_000n,
      resolutionLedger: 490,
      resolutionTxHash: "tx-resolve",
      resolutionEventId: "evt-resolve",
    });
    const repairedAudit = audits.find((a) => a.field === "status" && a.entity === "dispute");
    expect(repairedAudit).toMatchObject({
      repaired: true,
      sourceLedger: 490,
      sourceTxHash: "tx-resolve",
    });

    // Replaying the run finds the database converged and makes no further repairs.
    const second = await runReconciliation({
      store,
      reader: reader(chainEscrow, chainDispute),
      log: () => undefined,
    });
    expect(second.repairedCount).toBe(0);
    expect(job.disputes[0].priorReleasedBaseUnits).toBe(40_000_000n);
  });

  it("supports dry-run reporting drift without mutating rows", async () => {
    const job = makeJob({ status: "ACTIVE" });
    const { store, audits, runs } = makeStore([job]);
    const result = await runReconciliation({
      store,
      reader: reader(chainEscrow),
      dryRun: true,
      log: () => undefined,
    });
    expect(result.dryRun).toBe(true);
    expect(result.repairedCount).toBe(0);
    expect(result.mismatchCount).toBeGreaterThan(0);
    expect(job.status).toBe("ACTIVE");
    expect(audits).toHaveLength(0);
    expect(runs).toHaveLength(0);
  });

  it("flags a conservation violation instead of corrupting shares", async () => {
    const job = makeJob({
      status: "DISPUTED",
      disputes: [
        { id: "d1", onChainId: 3n, jobId: "job_1", status: "UNDER_REVIEW" },
      ],
    });
    const { store } = makeStore([job]);
    const chainDispute = {
      state: { id: 3n, status: "Resolved", client_share: 90_000_000n, freelancer_share: 30_000_000n },
      ledger: 490,
    };
    const audits = await reconcileJob(job, chainEscrow, chainDispute, store, { dryRun: false });
    expect(job.disputes[0].clientShareBaseUnits).toBeUndefined();
    expect(audits.some((a) => a.reason?.includes("conservation violation"))).toBe(true);
  });

  it("reports freshness/mismatch status and metrics", async () => {
    const { store, runs } = makeStore([makeJob()]);
    await runReconciliation({
      store,
      reader: reader({
        state: {
          total_amount: 100_000_000n,
          status: "Active",
          milestones: [
            { amount: 40_000_000n, released: false, released_amount: 0n },
            { amount: 60_000_000n, released: false, released_amount: 0n },
          ],
        },
      }),
      now: new Date("2026-12-16T12:00:00Z"),
      log: () => undefined,
    });
    const status = await getReconciliationStatus({
      store,
      now: new Date("2026-12-16T12:01:00Z"),
      maxAgeMs: 60_000,
    });
    expect(status.lastStatus).toBe("COMPLETED");
    expect(status.stale).toBe(false);
    expect(status.ageMs).toBe(60_000);
    expect(runs).toHaveLength(1);
  });

  it("runs on a schedule and stops cleanly", async () => {
    vi.useFakeTimers();
    try {
      const job = makeJob();
      const { store } = makeStore([job]);
      const onRun = vi.fn();
      const scheduled = startReconciliationJob({
        store,
        reader: reader({
          state: {
            total_amount: 100_000_000n,
            status: "Active",
            milestones: [
              { amount: 40_000_000n, released: false, released_amount: 0n },
              { amount: 60_000_000n, released: false, released_amount: 0n },
            ],
          },
        }),
        intervalMs: 5_000,
        onRun,
        log: () => undefined,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(onRun).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(onRun).toHaveBeenCalledTimes(2);
      scheduled.stop();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(onRun).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("emits a critical retention-window alert webhook", async () => {
    const fetchFn = vi.fn(async () => ({ ok: true }) as Response);
    const result = await checkRetentionWindowAlert(
      { cursorLedger: 100, earliestAvailableLedger: 500, latestLedger: 620, gapLedgers: 400 },
      { webhookUrl: "https://hooks.example/alert", fetchFn },
    );
    expect(result.alerted).toBe(true);
    expect(result.webhookSent).toBe(true);
    const body = JSON.parse((fetchFn.mock.calls[0] as any)[1].body);
    expect(body.type).toBe("INDEXER_RETENTION_GAP");
    expect(body.severity).toBe("critical");
    expect(body.details.gapLedgers).toBe(400);
  });
});
