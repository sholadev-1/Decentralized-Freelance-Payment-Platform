import { describe, it, expect, vi } from "vitest";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { ContractEventLike } from "../lib/events";
import { dispatchEvent, handleApproved, type IndexerStore } from "../indexer";
import {
  buildApprovalProgress,
  mapChainDisputeStatus,
  mapChainEscrowStatus,
  mapLocalDisputeStatus,
} from "../lib/disputeStatus";

function mapVal(entries: Record<string, xdr.ScVal>): xdr.ScVal {
  return xdr.ScVal.scvMap(
    Object.entries(entries).map(
      ([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val }),
    ),
  );
}

const ARB1 = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const ARB2 = "GBPLJHDI6RPLS4EEJJTM7EVEV3UNTXLFAACWA63QSTHGLWH5RO3LQ75B";

function approvedEvent(id: string, disputeId: bigint, arbitrator: string): ContractEventLike {
  return {
    id,
    ledger: 100,
    topic: [xdr.ScVal.scvSymbol("approved"), nativeToScVal(disputeId, { type: "u64" })],
    value: mapVal({
      arbitrator: Address.fromString(arbitrator).toScVal(),
    }),
  };
}

function makeStore(dispute: any) {
  const state = { dispute, config: null as any, approvals: [] as any[], configEvents: [] as any[] };
  const store: any = {
    job: {
      findUnique: vi.fn(),
    },
    dispute: {
      findFirst: vi.fn(async () => state.dispute),
      update: vi.fn(async ({ data }: any) => {
        Object.assign(state.dispute, data);
        return state.dispute;
      }),
      updateMany: vi.fn(async ({ data }: any) => {
        if (data && state.dispute && data.status && Array.isArray(data.status.in)) {
          if (data.status.in.includes(state.dispute.status)) Object.assign(state.dispute, data);
          return { count: 1 };
        }
        Object.assign(state.dispute, data);
        return { count: 1 };
      }),
    },
    disputeConfigState: {
      findUnique: vi.fn(async () => state.config),
      upsert: vi.fn(async ({ create, update }: any) => {
        state.config = { ...(state.config ?? create), ...update };
        return state.config;
      }),
    },
    disputeApproval: {
      upsert: vi.fn(async ({ create }: any) => {
        state.approvals.push(create);
        return create;
      }),
    },
    configEvent: {
      upsert: vi.fn(async ({ create }: any) => {
        state.configEvents.push(create);
        return create;
      }),
    },
  };
  return { store: store as IndexerStore, state };
}

describe("dispute approval progress (#501)", () => {
  it("maps chain and local dispute/escrow statuses consistently", () => {
    expect(mapChainDisputeStatus("Raised")).toBe("RAISED");
    expect(mapChainDisputeStatus("UnderReview")).toBe("UNDER_REVIEW");
    expect(mapChainDisputeStatus("Resolved")).toBe("RESOLVED");
    expect(mapLocalDisputeStatus("UNDER_REVIEW")).toBe("UnderReview");
    expect(mapChainEscrowStatus("Disputed")).toBe("DISPUTED");
    expect(mapChainEscrowStatus("Cancelled")).toBe("CANCELLED");
  });

  it("moves RAISED -> UNDER_REVIEW on first approval and records votes idempotently", async () => {
    const { store, state } = makeStore({
      id: "dispute_1",
      onChainId: 7n,
      jobId: "job_1",
      job: { escrowId: 12n },
      status: "RAISED",
      approvalCount: 0,
      approvedBy: [],
      panelVersion: 0,
      approvalThreshold: null,
      lastApprovalEventId: null,
    });
    state.config = { id: "main", threshold: 2, panelVersion: 0, arbitrators: [ARB1, ARB2] };

    const first = approvedEvent("evt-approved-1", 7n, ARB1);
    await dispatchEvent(first, store);
    expect(state.dispute.status).toBe("UNDER_REVIEW");
    expect(state.dispute.approvalCount).toBe(1);
    expect(state.dispute.approvalThreshold).toBe(2);
    expect(state.dispute.approvedBy).toEqual([ARB1]);
    expect(state.dispute.underReviewAt).toBeInstanceOf(Date);
    expect(state.dispute.lastApprovalEventId).toBe("evt-approved-1");
    expect(state.dispute.lastApprovalLedger).toBe(100);
    expect(state.approvals).toHaveLength(1);

    // Replaying the same event id is a no-op.
    await dispatchEvent(first, store);
    expect(state.dispute.approvalCount).toBe(1);

    // Second distinct arbitrator increments progress.
    await dispatchEvent(approvedEvent("evt-approved-2", 7n, ARB2), store);
    expect(state.dispute.approvalCount).toBe(2);
    expect(state.dispute.approvedBy).toEqual([ARB1, ARB2]);
    expect(buildApprovalProgress(state.dispute).quorumReached).toBe(true);
  });

  it("ignores duplicate votes by the same arbitrator in the same panel version", async () => {
    const { store, state } = makeStore({
      id: "dispute_1",
      onChainId: 7n,
      jobId: "job_1",
      status: "UNDER_REVIEW",
      approvalCount: 1,
      approvedBy: [ARB1],
      panelVersion: 0,
      lastApprovalEventId: "evt-approved-1",
    });
    await handleApproved(
      { dispute_id: 7n, arbitrator: ARB1 },
      store,
      approvedEvent("evt-approved-2", 7n, ARB1),
    );
    expect(state.dispute.approvalCount).toBe(1);
  });

  it("threshold change preserves votes; arbitrator removal resets progress and panel version", async () => {
    const { store, state } = makeStore({
      id: "dispute_1",
      onChainId: 7n,
      jobId: "job_1",
      status: "UNDER_REVIEW",
      approvalCount: 1,
      approvedBy: [ARB1],
      panelVersion: 0,
      approvalThreshold: 2,
    });
    state.config = { id: "main", threshold: 2, panelVersion: 0, arbitrators: [ARB1, ARB2] };

    await dispatchEvent(
      {
        id: "evt-threshold",
        ledger: 101,
        topic: [xdr.ScVal.scvSymbol("threshold_updated"), Address.fromString(ARB1).toScVal()],
        value: mapVal({
          old_threshold: nativeToScVal(2, { type: "u32" }),
          new_threshold: nativeToScVal(3, { type: "u32" }),
        }),
      },
      store,
    );
    expect(state.config.threshold).toBe(3);
    expect(state.dispute.approvalCount).toBe(1);
    expect(state.dispute.approvalThreshold).toBe(3);

    await dispatchEvent(
      {
        id: "evt-remove",
        ledger: 102,
        topic: [xdr.ScVal.scvSymbol("arbitrator_removed"), Address.fromString(ARB1).toScVal()],
        value: mapVal({
          arbitrator: Address.fromString(ARB2).toScVal(),
          panel_size: nativeToScVal(1, { type: "u32" }),
        }),
      },
      store,
    );
    expect(state.config.panelVersion).toBe(1);
    expect(state.dispute.panelVersion).toBe(1);
    expect(state.dispute.approvalCount).toBe(0);
    expect(state.dispute.approvedBy).toEqual([]);
    expect(state.configEvents).toHaveLength(2);
  });

  it("adding an arbitrator does not reset in-flight approval progress", async () => {
    const { store, state } = makeStore({
      id: "dispute_1",
      onChainId: 7n,
      jobId: "job_1",
      status: "UNDER_REVIEW",
      approvalCount: 1,
      approvedBy: [ARB1],
      panelVersion: 0,
      approvalThreshold: 2,
    });
    state.config = { id: "main", threshold: 2, panelVersion: 0, arbitrators: [ARB1] };
    await dispatchEvent(
      {
        id: "evt-add",
        ledger: 103,
        topic: [xdr.ScVal.scvSymbol("arbitrator_added"), Address.fromString(ARB1).toScVal()],
        value: mapVal({
          arbitrator: Address.fromString(ARB2).toScVal(),
          panel_size: nativeToScVal(2, { type: "u32" }),
        }),
      },
      store,
    );
    expect(state.config.arbitrators).toContain(ARB2);
    expect(state.dispute.approvalCount).toBe(1);
    expect(state.dispute.panelVersion).toBe(0);
  });
});
