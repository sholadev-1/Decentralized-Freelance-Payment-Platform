import "dotenv/config";
import { initTracing, shutdownTracing } from "./lib/tracing";
import { createApp } from "./app";
import { config } from "./config";
import { prisma } from "./db";
import { startIndexer } from "./indexer";
import { createShutdownHandler } from "./lib/shutdown";
import { startCleanupJob } from "./lib/cleanup";
import { startWebhookRetryWorker } from "./lib/webhooks";
import { startReconciliationJob } from "./lib/reconciliation";
import { verifyContractConfigurationSync } from "./lib/contractFreshness";

async function main() {
  await initTracing();
  await prisma.$connect();

  // Automated contract configuration drift check (issue #316)
  if (config.ESCROW_CONTRACT_ID || config.DISPUTE_CONTRACT_ID) {
    try {
      await verifyContractConfigurationSync({
        escrowContractId: config.ESCROW_CONTRACT_ID,
        disputeContractId: config.DISPUTE_CONTRACT_ID,
        arbitratorAddresses: config.ARBITRATOR_ADDRESSES,
      });
    } catch (err) {
      console.warn("[config] Contract configuration verification warning:", err);
    }
  }

  const app = await createApp();
  // Keep the `listen` handle: closing it is what lets in-flight requests finish
  // instead of being cut off mid-response (issue #26).
  const server = app.listen(config.PORT, () => {
    console.log(`Backend running on port ${config.PORT} [${config.NODE_ENV}]`);
  });

  // The handle is what a SIGTERM uses to clear the polling interval.
  const indexer = startIndexer();

  // Housekeeping: delete expired AuthNonce and UserSession rows periodically.
  const cleanup = startCleanupJob({
    stores: {
      authNonce: prisma.authNonce,
      userSession: prisma.userSession,
    },
    intervalMs: config.CLEANUP_INTERVAL_MS,
  });

  // Automated webhook delivery retry worker with exponential backoff (issue #379)
  const webhookRetry = startWebhookRetryWorker({
    store: prisma,
  });

  // Periodic on-chain vs database reconciliation (#503). Only runs when at
  // least one contract is configured; dry-run/admin/CLI remain available.
  const reconciliation =
    config.ESCROW_CONTRACT_ID && config.RECONCILIATION_INTERVAL_MS > 0
      ? startReconciliationJob({ trigger: "scheduled" })
      : { stop: () => undefined };

  const shutdown = createShutdownHandler({
    stopIndexer: () => {
      cleanup.stop();
      webhookRetry.stop();
      reconciliation.stop();
      return indexer.stop();
    },
    closeServer: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
    disconnect: async () => {
      await prisma.$disconnect();
      await shutdownTracing();
    },
    exit: (code) => process.exit(code),
  });

  // Render (and `docker stop`) send SIGTERM; Ctrl+C sends SIGINT. Both drain.
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
