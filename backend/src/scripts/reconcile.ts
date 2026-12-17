import "dotenv/config";
import { prisma } from "../db";
import { runReconciliation } from "../lib/reconciliation";

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const json = process.argv.includes("--json");
  const trigger = "cli";
  const result = await runReconciliation({ dryRun, trigger });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `Reconciliation ${result.status}: checked=${result.checkedJobs} mismatches=${result.mismatchCount} ` +
        `repaired=${result.repairedCount} failed=${result.failedCount}${dryRun ? " (dry run)" : ""}`,
    );
    for (const audit of result.audits) {
      console.log(
        `  - [${audit.entity}.${audit.field}] local=${audit.localValue ?? "null"} chain=${audit.chainValue ?? "null"} ` +
          `repaired=${audit.repaired}${audit.reason ? ` (${audit.reason})` : ""}`,
      );
    }
  }
  if (result.status === "FAILED") process.exitCode = 1;
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
