// Waits until the deployer wallet has enough SOL, deploys AgentVault, then
// refunds what is left to whoever funded it.
//   node scripts/deploy-when-funded.mjs testnet
//   node scripts/deploy-when-funded.mjs devnet
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const CLUSTER = process.argv[2] ?? "testnet";
// publicnode: the official testnet RPC rate-limits deploy traffic hard (429).
const RPC = process.env.RPC_URL ?? { testnet: "https://solana-testnet-rpc.publicnode.com", devnet: "https://api.devnet.solana.com" }[CLUSTER];
if (!RPC) throw new Error(`Unknown cluster ${CLUSTER}`);

const SO = "target/deploy/agent_vault.so";
const PROGRAM_KEYPAIR = "target/deploy/agent_vault-keypair.json";
const KEEP_LAMPORTS = 0.02 * LAMPORTS_PER_SOL;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readKp = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, "utf8"))));

const conn = new Connection(RPC, "confirmed");
const payer = readKp(path.join(os.homedir(), ".config/solana/id.json"));
const programId = readKp(PROGRAM_KEYPAIR).publicKey;

async function deployed() {
  const info = await conn.getAccountInfo(programId).catch(() => null);
  return !!info?.executable;
}

async function funder() {
  // Most recent wallet that sent SOL to the deployer.
  const sigs = await conn.getSignaturesForAddress(payer.publicKey, { limit: 25 });
  for (const s of sigs) {
    const tx = await conn.getParsedTransaction(s.signature, { maxSupportedTransactionVersion: 0 }).catch(() => null);
    for (const ix of tx?.transaction.message.instructions ?? []) {
      const p = ix.parsed;
      if (ix.program === "system" && p?.type === "transfer" && p.info.destination === payer.publicKey.toBase58()) {
        return new PublicKey(p.info.source);
      }
    }
  }
  return null;
}

async function main() {
  const size = fs.statSync(SO).size;
  const need =
    (await conn.getMinimumBalanceForRentExemption(size + 45)) + // program data
    (await conn.getMinimumBalanceForRentExemption(size + 37)) + // temporary buffer
    0.05 * LAMPORTS_PER_SOL; // fees
  log(`cluster=${CLUSTER} program=${programId.toBase58()}`);
  log(`deployer=${payer.publicKey.toBase58()} needs ${(need / LAMPORTS_PER_SOL).toFixed(3)} SOL`);

  if (await deployed()) {
    log("ALREADY-DEPLOYED");
    return;
  }

  let last = -1;
  for (;;) {
    const bal = await conn.getBalance(payer.publicKey).catch(() => 0);
    if (bal !== last) {
      log(`balance ${(bal / LAMPORTS_PER_SOL).toFixed(3)} SOL`);
      last = bal;
    }
    if (bal >= need) break;
    await sleep(10_000);
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    log(`deploying (attempt ${attempt})…`);
    const r = spawnSync(
      "solana",
      ["program", "deploy", SO, "--program-id", PROGRAM_KEYPAIR, "-u", RPC, "--use-rpc", "--max-sign-attempts", "50", "--keypair", path.join(os.homedir(), ".config/solana/id.json")],
      { encoding: "utf8" },
    );
    log((r.stdout + r.stderr).trim().split("\n").slice(-4).join(" | "));
    if (await deployed()) break;
    // Recover rent from any half-written buffer before retrying.
    spawnSync("solana", ["program", "close", "--buffers", "-u", RPC, "--keypair", path.join(os.homedir(), ".config/solana/id.json")], { encoding: "utf8" });
  }

  if (!(await deployed())) {
    log("DEPLOY-FAILED");
    process.exit(1);
  }
  log(`DEPLOYED ${programId.toBase58()} on ${CLUSTER}`);

  const to = await funder();
  const bal = await conn.getBalance(payer.publicKey);
  if (to && bal > KEEP_LAMPORTS + 5000) {
    const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: to, lamports: bal - KEEP_LAMPORTS - 5000 }));
    const sig = await sendAndConfirmTransaction(conn, tx, [payer]);
    log(`REFUNDED ${((bal - KEEP_LAMPORTS) / LAMPORTS_PER_SOL).toFixed(3)} SOL to ${to.toBase58()} (${sig})`);
  }
}

main().catch((e) => {
  log("ERROR", e?.message ?? e);
  process.exit(1);
});
