/**
 * disputeConfig.ts
 *
 * Fail-closed readers for arbitration and dispute-economics views on the
 * contracts. Unlike `getArbitratorPanel` (which intentionally falls back for
 * legacy callers), these helpers throw when an on-chain read fails so routes
 * can return an error instead of fabricated defaults (#518).
 */

import {
  Account,
  BASE_FEE,
  Contract,
  SorobanRpc,
  TransactionBuilder,
  scValToNative,
} from "@stellar/stellar-sdk";
import { config } from "../config";
import { networkPassphrase, sorobanServer } from "./soroban";

const SIMULATION_ONLY_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

async function simulateView(contractId: string, method: string): Promise<unknown> {
  if (!contractId) throw new Error(`No contract configured for ${method}`);
  const tx = new TransactionBuilder(new Account(SIMULATION_ONLY_SOURCE, "0"), {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(new Contract(contractId).call(method))
    .setTimeout(30)
    .build();
  const sim = await sorobanServer.simulateTransaction(tx);
  if (!SorobanRpc.Api.isSimulationSuccess(sim) || !sim.result) {
    throw new Error(`Simulation of ${method}() failed`);
  }
  return scValToNative(sim.result.retval);
}

export interface DisputeConsensusConfig {
  panel: string[];
  threshold: number;
  panelVersion: number;
}

export async function fetchDisputeConsensusConfig(
  contractId: string = config.DISPUTE_CONTRACT_ID,
): Promise<DisputeConsensusConfig> {
  const [rawPanel, rawThreshold, rawVersion] = await Promise.all([
    simulateView(contractId, "arbitrators"),
    simulateView(contractId, "threshold"),
    simulateView(contractId, "panel_version"),
  ]);
  if (!Array.isArray(rawPanel)) throw new Error("dispute.arbitrators() did not return a list");
  const threshold = Number(rawThreshold);
  const panelVersion = Number(rawVersion);
  if (!Number.isInteger(threshold) || threshold < 0) {
    throw new Error("dispute.threshold() did not return a non-negative integer");
  }
  if (!Number.isInteger(panelVersion) || panelVersion < 0) {
    throw new Error("dispute.panel_version() did not return a non-negative integer");
  }
  return {
    panel: rawPanel.map((addr) => String(addr)),
    threshold,
    panelVersion,
  };
}

export interface DisputeEconomics {
  bondAmount: string;
  maxActiveDisputesPerAddress: number;
}

export async function fetchDisputeEconomics(
  contractId: string = config.ESCROW_CONTRACT_ID,
): Promise<DisputeEconomics> {
  const [rawBond, rawLimit] = await Promise.all([
    simulateView(contractId, "dispute_bond"),
    simulateView(contractId, "max_active_disputes"),
  ]);
  const bond = typeof rawBond === "bigint" ? rawBond : BigInt(rawBond as string | number);
  const limit = Number(rawLimit);
  if (bond < 0n) throw new Error("escrow.dispute_bond() returned a negative amount");
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error("escrow.max_active_disputes() returned an invalid limit");
  }
  return {
    bondAmount: bond.toString(),
    maxActiveDisputesPerAddress: limit,
  };
}
