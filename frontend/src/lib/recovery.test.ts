import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_RECOVERY_TTL_MS,
  DISPUTE_RESOLUTION_KEY,
  PENDING_DISPUTE_KEY,
  PENDING_ESCROW_KEY,
  RECOVERY_SCHEMA_VERSION,
  clearDisputeResolution,
  clearPendingDispute,
  clearPendingEscrow,
  readDisputeResolution,
  readPendingDispute,
  readPendingEscrow,
  saveDisputeResolution,
  savePendingDispute,
  savePendingEscrow,
  type PendingDisputeRecord,
  type PendingEscrowRecord,
} from "./recovery";

const WALLET = "GCLIENT";

function escrowRecord(overrides: Partial<PendingEscrowRecord> = {}): PendingEscrowRecord {
  const now = Date.now();
  return {
    version: RECOVERY_SCHEMA_VERSION,
    wallet: WALLET,
    createdAt: now,
    expiresAt: now + DEFAULT_RECOVERY_TTL_MS,
    stage: "funded",
    escrowId: "42",
    createTxHash: "CREATEHASH",
    fundTxHash: "FUNDHASH",
    assetSymbol: "USDC",
    tags: ["web-development"],
    form: {
      title: "Landing page",
      description: "A long enough description",
      freelancer: "GFREELANCER",
      expirySeconds: now / 1000 + 3600,
      milestones: [{ description: "Milestone 1", amount: "10", deadline: new Date(now).toISOString() }],
    },
    dbJobId: "job-1",
    ...overrides,
  };
}

function disputeRecord(overrides: Partial<PendingDisputeRecord> = {}): PendingDisputeRecord {
  const now = Date.now();
  return {
    version: RECOVERY_SCHEMA_VERSION,
    wallet: WALLET,
    createdAt: now,
    expiresAt: now + DEFAULT_RECOVERY_TTL_MS,
    stage: "raised",
    escrowId: "42",
    dbJobId: "job-1",
    reason: "The milestone was never delivered",
    openTxHash: "OPENHASH",
    raiseTxHash: "RAISEHASH",
    onChainDisputeId: "0",
    offChainDisputeId: "dispute-1",
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
});

describe("pending escrow recovery records (#509)", () => {
  it("round-trips explicit escrowId and dbJobId without overloading one id", () => {
    const record = escrowRecord({ escrowId: "99", dbJobId: "job-abc" });
    expect(savePendingEscrow(record)).toBe(true);

    const loaded = readPendingEscrow(WALLET);
    expect(loaded?.escrowId).toBe("99");
    expect(loaded?.dbJobId).toBe("job-abc");
    expect(loaded?.stage).toBe("funded");
    expect(loaded?.form.milestones).toHaveLength(1);
  });

  it("allows a null dbJobId before the off-chain row exists", () => {
    savePendingEscrow(escrowRecord({ stage: "created", fundTxHash: null, dbJobId: null }));
    const loaded = readPendingEscrow(WALLET);
    expect(loaded?.dbJobId).toBeNull();
    expect(loaded?.stage).toBe("created");
  });

  it("scopes records to the connected wallet", () => {
    savePendingEscrow(escrowRecord());
    expect(readPendingEscrow("GOTHER")).toBeNull();
    expect(readPendingEscrow(null)).toBeNull();
    // A different wallet must not erase the owner's record.
    expect(readPendingEscrow(WALLET)).not.toBeNull();
  });

  it("discards expired, corrupt, and wrong-version records", () => {
    const now = Date.now();
    savePendingEscrow(escrowRecord({ expiresAt: now - 1 }));
    expect(readPendingEscrow(WALLET, now)).toBeNull();
    expect(localStorage.getItem(PENDING_ESCROW_KEY)).toBeNull();

    localStorage.setItem(PENDING_ESCROW_KEY, "{not json");
    expect(readPendingEscrow(WALLET, now)).toBeNull();
    expect(localStorage.getItem(PENDING_ESCROW_KEY)).toBeNull();

    savePendingEscrow({ ...escrowRecord(), version: 99 } as unknown as PendingEscrowRecord);
    expect(readPendingEscrow(WALLET, now)).toBeNull();
    expect(localStorage.getItem(PENDING_ESCROW_KEY)).toBeNull();
  });

  it("rejects records with malformed identifiers", () => {
    savePendingEscrow(escrowRecord({ escrowId: "not-a-number" }));
    expect(readPendingEscrow(WALLET)).toBeNull();
  });

  it("clears the saved record", () => {
    savePendingEscrow(escrowRecord());
    clearPendingEscrow();
    expect(readPendingEscrow(WALLET)).toBeNull();
  });
});

describe("pending dispute recovery records (#509, #511)", () => {
  it("accepts onChainDisputeId 0 as a valid independent dispute id", () => {
    savePendingDispute(disputeRecord({ escrowId: "42", onChainDisputeId: "0" }));
    const loaded = readPendingDispute(WALLET);
    expect(loaded?.escrowId).toBe("42");
    expect(loaded?.onChainDisputeId).toBe("0");
  });

  it("supports all stages and expiry/wallet validation", () => {
    savePendingDispute(disputeRecord({ stage: "opened", onChainDisputeId: null }));
    expect(readPendingDispute(WALLET)?.stage).toBe("opened");

    savePendingDispute(disputeRecord({ expiresAt: Date.now() - 10 }));
    expect(readPendingDispute(WALLET)).toBeNull();
    expect(localStorage.getItem(PENDING_DISPUTE_KEY)).toBeNull();

    savePendingDispute(disputeRecord({ wallet: "GOTHER" }));
    expect(readPendingDispute(WALLET)).toBeNull();
  });

  it("clears pending dispute records", () => {
    savePendingDispute(disputeRecord());
    clearPendingDispute();
    expect(readPendingDispute(WALLET)).toBeNull();
  });
});

describe("dispute resolution recovery", () => {
  it("round-trips confirmed resolution details and scopes by wallet", () => {
    const now = Date.now();
    const saved = saveDisputeResolution({
      version: RECOVERY_SCHEMA_VERSION,
      wallet: WALLET,
      disputeId: "dispute-1",
      onChainDisputeId: "0",
      txHash: "RESOLVEHASH",
      status: "confirmed",
      clientShare: "2.5",
      freelancerShare: "7.5",
      confirmedAt: now,
      expiresAt: now + DEFAULT_RECOVERY_TTL_MS,
    });
    expect(saved).toBe(true);

    const loaded = readDisputeResolution(WALLET);
    expect(loaded?.txHash).toBe("RESOLVEHASH");
    expect(loaded?.onChainDisputeId).toBe("0");
    expect(readDisputeResolution("GOTHER")).toBeNull();

    clearDisputeResolution();
    expect(readDisputeResolution(WALLET)).toBeNull();
    expect(localStorage.getItem(DISPUTE_RESOLUTION_KEY)).toBeNull();
  });
});
