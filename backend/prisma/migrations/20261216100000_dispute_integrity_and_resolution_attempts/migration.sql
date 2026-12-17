-- Dispute integrity fixes (issues #513, #514, #515)
--
-- Dispute gains audit/verification fields and a resolution-attempt table so
-- POST /:id/resolve can record intent without marking the dispute resolved
-- before the transaction is confirmed on-chain.

-- CreateEnum
CREATE TYPE "ResolutionAttemptStatus" AS ENUM ('PENDING', 'CONFIRMED', 'FAILED', 'REJECTED');

-- AlterTable
ALTER TABLE "Dispute"
    ADD COLUMN "raiseTxHash" TEXT,
    ADD COLUMN "resolvedTxHash" TEXT,
    ADD COLUMN "resolvedByAddress" TEXT,
    ADD COLUMN "onChainVerifiedAt" TIMESTAMP(3),
    ADD COLUMN "verificationEvidence" JSONB;

-- CreateTable
CREATE TABLE "DisputeResolutionAttempt" (
    "id" TEXT NOT NULL,
    "disputeId" TEXT NOT NULL,
    "requestedByAddress" TEXT NOT NULL,
    "clientShare" DECIMAL(36,18) NOT NULL,
    "freelancerShare" DECIMAL(36,18) NOT NULL,
    "clientShareBase" TEXT NOT NULL,
    "freelancerShareBase" TEXT NOT NULL,
    "status" "ResolutionAttemptStatus" NOT NULL DEFAULT 'PENDING',
    "txHash" TEXT,
    "failureReason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "confirmedAt" TIMESTAMP(3),

    CONSTRAINT "DisputeResolutionAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Dispute_resolvedTxHash_key" ON "Dispute"("resolvedTxHash");

-- CreateIndex
CREATE UNIQUE INDEX "DisputeResolutionAttempt_txHash_key" ON "DisputeResolutionAttempt"("txHash");

-- CreateIndex
CREATE INDEX "DisputeResolutionAttempt_disputeId_status_idx" ON "DisputeResolutionAttempt"("disputeId", "status");

-- CreateIndex
CREATE INDEX "DisputeResolutionAttempt_disputeId_createdAt_idx" ON "DisputeResolutionAttempt"("disputeId", "createdAt");

-- AddForeignKey
ALTER TABLE "DisputeResolutionAttempt" ADD CONSTRAINT "DisputeResolutionAttempt_disputeId_fkey" FOREIGN KEY ("disputeId") REFERENCES "Dispute"("id") ON DELETE CASCADE ON UPDATE CASCADE;
