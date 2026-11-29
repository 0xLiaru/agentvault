/**
 * End-to-end check of the demo cloud provider's payment verification (HTTP 402),
 * against a local validator and the running dashboard.
 *   RPC_URL=http://127.0.0.1:8899 APP_URL=http://localhost:3000 npx ts-node demo/paywall-check.ts
 */
import { BN } from "@anchor-lang/core";
import {
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  createTransferCheckedInstruction,
} from "@solana/spl-token";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import fs from "fs";
import os from "os";
import path from "path";
import { AgentVaultClient, ata } from "../sdk";

const RPC = process.env.RPC_URL ?? "http://127.0.0.1:8899";
const APP = process.env.APP_URL ?? "http://localhost:3000";
const NETWORK = process.env.NETWORK ?? "localnet";
const USDC = (n: number) => new BN(Math.round(n * 1_000_000));
let failed = 0;

function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
  if (!ok) failed++;
}

async function call(service: string, sig?: string) {
  const res = await fetch(`${APP}/api/cloud/${service}?network=${NETWORK}`, { headers: sig ? { "X-Payment": sig } : {} });
  return { status: res.status, body: (await res.json()) as any };
}

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const ownerKp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(os.homedir(), ".config/solana/id.json"), "utf8"))));
  const agentKp = Keypair.generate();
  await conn.confirmTransaction(await conn.requestAirdrop(ownerKp.publicKey, 2 * LAMPORTS_PER_SOL), "confirmed");
  await conn.confirmTransaction(await conn.requestAirdrop(agentKp.publicKey, LAMPORTS_PER_SOL), "confirmed");
  const owner = AgentVaultClient.fromKeypair(conn, ownerKp);
  const agent = AgentVaultClient.fromKeypair(conn, agentKp);

  // 1. Unpaid request
  const first = await call("vm");
  check("unpaid request gets 402 with a price", first.status === 402 && first.body.price === 0.1, first.body.error);
  const provider = new PublicKey(first.body.payTo);

  // Demo token, vault with the provider allowlisted
  const seed = `av-check-${Date.now().toString(36)}`;
  const mint = await PublicKey.createWithSeed(ownerKp.publicKey, seed, TOKEN_PROGRAM_ID);
  const ownerAta = ata(mint, ownerKp.publicKey);
  await owner.program.provider.sendAndConfirm!(
    new Transaction().add(
      SystemProgram.createAccountWithSeed({
        fromPubkey: ownerKp.publicKey,
        basePubkey: ownerKp.publicKey,
        seed,
        newAccountPubkey: mint,
        space: MINT_SIZE,
        lamports: await conn.getMinimumBalanceForRentExemption(MINT_SIZE),
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeMint2Instruction(mint, 6, ownerKp.publicKey, null),
      createAssociatedTokenAccountIdempotentInstruction(ownerKp.publicKey, ownerAta, ownerKp.publicKey, mint),
      createMintToInstruction(mint, ownerAta, ownerKp.publicKey, 100_000_000),
    ),
  );
  const { vault } = await owner.createVault({ agent: agentKp.publicKey, mint, dailyLimit: USDC(20), perTxLimit: USDC(0.5) });
  await owner.deposit(vault, USDC(30));
  await owner.allow(vault, provider);

  // 2. Valid payment through AgentVault
  const paid = await agent.pay(vault, provider, USDC(0.1), "check: vm");
  const ok = await call("vm", paid);
  check("valid AgentVault payment unlocks the server", ok.status === 200 && !!ok.body.instanceId, ok.body.instanceId ?? ok.body.error);

  // 3. Replay
  const replay = await call("vm", paid);
  check("the same payment cannot be used twice", replay.status === 402 && replay.body.error === "payment_already_used", replay.body.error);

  // 3b. The log-search API (0.01 per query) takes the same kind of payment
  const q = await agent.pay(vault, provider, USDC(0.01), "check: log query");
  const logs = await call("logs", q);
  check("a paid log query is answered", logs.status === 200 && logs.body.queryId?.startsWith("q-"), logs.body.queryId ?? logs.body.error);
  const vmWithLogPayment = await call("vm", (await agent.pay(vault, provider, USDC(0.01), "check: too little for a server")));
  check("a log-sized payment does not buy a server", vmWithLogPayment.status === 402 && vmWithLogPayment.body.error === "underpaid", vmWithLogPayment.body.error);

  // 4. Underpaid
  const small = await agent.pay(vault, provider, USDC(0.05), "check: underpaid");
  const under = await call("vm", small);
  check("an underpaid request is refused", under.status === 402 && under.body.error === "underpaid", under.body.error);

  // 5. Paid, but not through AgentVault (plain token transfer from the owner)
  const providerAta = ata(mint, provider);
  const direct = await owner.program.provider.sendAndConfirm!(
    new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(ownerKp.publicKey, providerAta, provider, mint),
      createTransferCheckedInstruction(ownerAta, mint, providerAta, ownerKp.publicKey, 100_000, 6),
    ),
  );
  const outside = await call("vm", direct);
  check("a payment outside AgentVault is refused", outside.status === 402 && outside.body.error === "not_paid_through_agentvault", outside.body.error);

  // 6. Over the per-payment limit: escrow, owner approves, the approval is the payment
  const req = await agent.requestApproval(vault, provider, USDC(5), "check: cluster");
  const approveSig = await owner.approve(req.pending);
  const cluster = await call("cluster", approveSig);
  check("the owner's approval transaction unlocks the GPU cluster", cluster.status === 200 && !!cluster.body.clusterId, cluster.body.clusterId ?? cluster.body.error);

  // 7. Rejected escrow is not a payment
  const req2 = await agent.requestApproval(vault, provider, USDC(5), "check: rejected");
  const rejectSig = await owner.reject(req2.pending);
  const rejected = await call("cluster", rejectSig);
  check("a rejected request does not unlock anything", rejected.status === 402 && rejected.body.error === "underpaid", rejected.body.error);

  console.log(failed ? `\n${failed} CHECK(S) FAILED` : "\nALL PAYWALL CHECKS PASSED");
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error("CHECK-ERROR", e?.message ?? e);
  process.exit(1);
});
