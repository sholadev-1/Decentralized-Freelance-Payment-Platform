/**
 * soroban.ts
 *
 * The one Soroban RPC client and the one transaction builder the API uses.
 *
 * Every route that hands the client an unsigned transaction does the same four
 * things: fetch the source account, build a single-operation transaction,
 * simulate it so the footprint and fees are correct, and assemble the result
 * into XDR. That sequence used to be copied into `routes/escrow.ts`,
 * `routes/disputes.ts` and twice into `routes/reputation.ts` (issue #36). A fix
 * to one copy — a different timeout, a new fee strategy, a missing simulation
 * check — would not reach the others, and a contract error could surface as a
 * raw `HostError` from whichever copy had not learned to translate it.
 *
 * Keeping it here also means one `server` instance, so a change to the RPC URL
 * or a future transport tweak applies everywhere at once.
 */

import {
  Account,
  BASE_FEE,
  Contract,
  Networks,
  SorobanRpc,
  TransactionBuilder,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { config } from "../config";
import { friendlyContractError } from "./contractErrors";
import { AppError } from "../middleware/errorHandler";

/** The single RPC client for the configured Soroban network. */
export const sorobanServer = new SorobanRpc.Server(config.SOROBAN_RPC_URL);

/**
 * Check connectivity and responsiveness of the configured Soroban RPC endpoint (issue #268).
 * Executes getLatestLedger() with a 3-second timeout guard.
 */
export async function checkSorobanRpcHealth(server: SorobanRpc.Server = sorobanServer): Promise<boolean> {
  try {
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Soroban RPC health check timed out")), 3000),
    );
    await Promise.race([server.getLatestLedger(), timeout]);
    return true;
  } catch {
    return false;
  }
}

/** The passphrase the transaction must be signed against. */
export const networkPassphrase =
  config.STELLAR_NETWORK === "mainnet" ? Networks.PUBLIC : Networks.TESTNET;

export interface BuildTxOptions {
  /**
   * The error table of the contract being called (`ESCROW_ERROR_MESSAGES`,
   * `DISPUTE_ERROR_MESSAGES`, `REPUTATION_ERROR_MESSAGES`). A contract rejection
   * is a caller mistake — wrong state, not a party — so it is answered as a
   * named 400 rather than a raw host string. Omit it for a contract whose
   * errors have no table yet; the generic translation still applies.
   */
  messages?: Record<number, string>;
  /**
   * Optional prefix for the 400 message. `reputation.ts` historically prefixed
   * its simulation failures with "Simulation failed: "; keeping the option
   * preserves that response text while the implementation is shared.
   */
  errorPrefix?: string;
}

/**
 * Build and simulate a single-operation Soroban transaction, returning the
 * assembled XDR for the wallet to sign.
 *
 * A simulation error is thrown as an `AppError(400)`, so the error handler
 * returns a client-facing message and the route never persists state for a
 * transaction that could not succeed.
 */
export async function buildTx(
  sourceAddress: string,
  operation: xdr.Operation,
  options: BuildTxOptions = {},
): Promise<string> {
  const account = await sorobanServer.getAccount(sourceAddress);
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase })
    .addOperation(operation)
    .setTimeout(30)
    .build();

  const simulation = await sorobanServer.simulateTransaction(tx);
  if ("error" in simulation) {
    const friendly = friendlyContractError(simulation.error, options.messages);
    throw new AppError(
      400,
      options.errorPrefix ? `${options.errorPrefix}: ${friendly}` : friendly,
    );
  }

  return SorobanRpc.assembleTransaction(tx, simulation).build().toXDR();
}

/** Read-only source account used for simulation-only contract view calls. */
export const SIMULATION_ONLY_SOURCE =
  "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

/**
 * Simulate a contract view call and decode its return value.
 *
 * Returns `null` when the contract rejects the call (for example `NotFound` on
 * a missing dispute) so callers can answer "not found" without treating it as
 * an RPC outage. A transport failure is surfaced as a typed 503 instead.
 */
export async function readContractView(
  contractId: string,
  method: string,
  args: xdr.ScVal[] = [],
  server: SorobanRpc.Server = sorobanServer,
): Promise<unknown | null> {
  let tx;
  try {
    tx = new TransactionBuilder(new Account(SIMULATION_ONLY_SOURCE, "0"), {
      fee: BASE_FEE,
      networkPassphrase,
    })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
  } catch (err) {
    throw new AppError(
      500,
      `Could not build ${method} read: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let simulation: Awaited<ReturnType<SorobanRpc.Server["simulateTransaction"]>>;
  try {
    simulation = await server.simulateTransaction(tx);
  } catch (err) {
    throw new AppError(
      503,
      `Soroban RPC is unavailable while reading ${method}: ${
        err instanceof Error ? err.message : String(err)
      }`,
      "SERVICE_UNAVAILABLE",
    );
  }

  if (!simulation || "error" in simulation) return null;
  const retval = (simulation as { result?: { retval?: xdr.ScVal } }).result?.retval;
  if (!retval) return null;
  try {
    return scValToNative(retval);
  } catch {
    return null;
  }
}
