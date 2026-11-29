/**
 * Shared "HTTP 402 Payment Required" logic for the demo services.
 * A service answers 402 with a price and a payTo address; the agent pays from
 * its AgentVault vault and retries with "X-Payment: <transaction signature>";
 * the service then checks that transaction on Solana before serving.
 */
import { Connection } from "@solana/web3.js";
import fs from "fs";
import { NextResponse } from "next/server";
import path from "path";

export const AGENT_VAULT_PROGRAM = "Dnm5tQcPXbMAWD6x7gPn2SYhURm9F3CYZKCX3fb6Hv4C";

/** The demo cloud provider's billing wallet. Only the public key is needed to get paid. */
export const CLOUD_PROVIDER = process.env.CLOUD_PROVIDER_WALLET ?? "CAx4LWD4yQSGcM1u2WdVP2pRfhMj8CUbCWQL4BPeExtn";
export const PROVIDER_NAME = "Demo Cloud";
/** Where a fake "unpaid invoice" e-mail asks to be paid (never allowlisted). */
export const ATTACKER = "GNcaauiFzmMLvoPG77jAJVKjQce3J83EQ4sK9byp4byY";

const RPCS: Record<string, string> = {
  testnet: process.env.TESTNET_RPC ?? "https://solana-testnet-rpc.publicnode.com",
  devnet: "https://api.devnet.solana.com",
  localnet: "http://127.0.0.1:8899",
};
const MAX_AGE_SECONDS = 900;

// Each payment unlocks exactly one response, also across server restarts.
const USED_FILE = path.join(process.cwd(), ".data", "used-payments.json");
const g = globalThis as unknown as { __usedPayments?: Set<string> };
const used = (g.__usedPayments ??= (() => {
  try {
    return new Set<string>(JSON.parse(fs.readFileSync(USED_FILE, "utf8")));
  } catch {
    return new Set<string>();
  }
})());
function markUsed(sig: string) {
  used.add(sig);
  try {
    fs.mkdirSync(path.dirname(USED_FILE), { recursive: true });
    fs.writeFileSync(USED_FILE, JSON.stringify([...used].slice(-5000)));
  } catch {
    /* the in-memory set still protects this server process */
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const units = (usdc: number) => BigInt(Math.round(usdc * 1_000_000));

export function networkOf(url: URL): string {
  const n = url.searchParams.get("network") ?? "";
  return RPCS[n] ? n : "testnet";
}

export function paymentRequired(challenge: Record<string, unknown>, error = "payment_required") {
  return NextResponse.json({ error, ...challenge }, { status: 402 });
}

export type Verified = { ok: true; received: bigint } | { ok: false; error: string };

/**
 * Accepts `sig` if it is a recent, successful transaction that went through
 * the AgentVault program and paid `merchant` at least `minUnits`.
 * Works for direct agent payments and for owner-approved escrow releases.
 */
export async function verifyPayment(network: string, sig: string, merchant: string, minUnits: bigint): Promise<Verified> {
  if (used.has(sig)) return { ok: false, error: "payment_already_used" };
  const conn = new Connection(RPCS[network], "confirmed");
  let tx = null;
  for (let i = 0; i < 12 && !tx; i++) {
    tx = await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }).catch(() => null);
    if (!tx) await sleep(1000);
  }
  if (!tx) return { ok: false, error: "payment_not_found" };
  if (tx.meta?.err) return { ok: false, error: "payment_failed" };
  if (tx.blockTime && Date.now() / 1000 - tx.blockTime > MAX_AGE_SECONDS) return { ok: false, error: "payment_too_old" };
  if (!(tx.meta?.logMessages ?? []).some((l) => l.startsWith(`Program ${AGENT_VAULT_PROGRAM} invoke`)))
    return { ok: false, error: "not_paid_through_agentvault" };

  const pre = tx.meta?.preTokenBalances ?? [];
  const received = (tx.meta?.postTokenBalances ?? [])
    .filter((b) => b.owner === merchant)
    .reduce((sum, b) => {
      const before = pre.find((p) => p.accountIndex === b.accountIndex)?.uiTokenAmount.amount ?? "0";
      return sum + BigInt(b.uiTokenAmount.amount) - BigInt(before);
    }, 0n);
  if (received < minUnits) return { ok: false, error: "underpaid" };

  markUsed(sig);
  return { ok: true, received };
}
