-- Issue #517: cursor-stable evidence pagination index and content checksum.
ALTER TABLE "DisputeEvidence" ADD COLUMN "checksum" TEXT;
DROP INDEX IF EXISTS "DisputeEvidence_disputeId_createdAt_idx";
CREATE INDEX "DisputeEvidence_disputeId_createdAt_id_idx"
  ON "DisputeEvidence"("disputeId", "createdAt", "id");

-- Issue #519: persisted arbitrator approvals keyed by (dispute, panel version, arbitrator).
CREATE TABLE "DisputeApproval" (
  "id" TEXT NOT NULL,
  "disputeId" TEXT NOT NULL,
  "panelVersion" INTEGER NOT NULL,
  "arbitrator" TEXT NOT NULL,
  "clientShare" DECIMAL(36,18) NOT NULL,
  "freelancerShare" DECIMAL(36,18) NOT NULL,
  "eventId" TEXT NOT NULL,
  "txHash" TEXT,
  "ledger" BIGINT NOT NULL,
  "approvedAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DisputeApproval_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DisputeApproval_disputeId_panelVersion_arbitrator_key"
  ON "DisputeApproval"("disputeId", "panelVersion", "arbitrator");
CREATE UNIQUE INDEX "DisputeApproval_eventId_key" ON "DisputeApproval"("eventId");
CREATE INDEX "DisputeApproval_disputeId_panelVersion_idx"
  ON "DisputeApproval"("disputeId", "panelVersion");

ALTER TABLE "DisputeApproval"
  ADD CONSTRAINT "DisputeApproval_disputeId_fkey"
  FOREIGN KEY ("disputeId") REFERENCES "Dispute"("id") ON DELETE CASCADE ON UPDATE CASCADE;
