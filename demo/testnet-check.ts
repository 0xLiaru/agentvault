/**
 * End-to-end check on a public network (default: Solana Testnet via publicnode).
 * Uses ~0.05 test SOL from ~/.config/solana/id.json; no faucet needed.
 *   npx ts-node demo/testnet-check.ts
 */
import { BN } from "@anchor-lang/core";
import {
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
} from "@solana/spl-token";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import fs from "fs";
import os from "os";
import path from "path";
import { AgentVaultClient, ata, errorCode } from "../sdk";

const RPC = process.env.RPC_URL ?? "https://solana-testnet-rpc.publicnode.com";
const CLUSTER = process.env.CLUSTER ?? "testnet";
const USDC = (n: number) => new BN(Math.round(n * 1_000_000));
const tx = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=${CLUSTER}`;

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const ownerKp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(path.join(os.homedir(), ".config/solana/id.json"), "utf8"))));
  const agentKp = Keypair.generate();
  const owner = AgentVaultClient.fromKeypair(conn, ownerKp);
  const agent = AgentVaultClient.fromKeypair(conn, agentKp);
  const merchant = Keypair.generate().publicKey;
  const attacker = Keypair.generate().publicKey;
  console.log(`owner ${ownerKp.publicKey.toBase58()} · ${(await conn.getBalance(ownerKp.publicKey)) / LAMPORTS_PER_SOL} SOL`);

  // Demo USDC + fund the agent's fee account (owner signs alone: mint derived with a seed)
  const seed = `av-check-${Date.now().toString(36)}`;
  const mint = await PublicKey.createWithSeed(ownerKp.publicKey, seed, TOKEN_PROGRAM_ID);
  const ownerAta = ata(mint, ownerKp.publicKey);
  const s1 = await owner.program.provider.sendAndConfirm!(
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
      SystemProgram.transfer({ fromPubkey: ownerKp.publicKey, toPubkey: agentKp.publicKey, lamports: 0.02 * LAMPORTS_PER_SOL }),
    ),
  );
  console.log(`1. demo USDC + agent funded      ${tx(s1)}`);

  const { vault, signature: s2 } = await owner.createVault({ agent: agentKp.publicKey, mint, dailyLimit: USDC(2), perTxLimit: USDC(0.5) });
  console.log(`2. vault created                 ${tx(s2)}`);
  console.log(`3. deposit 20 USDC               ${tx(await owner.deposit(vault, USDC(20)))}`);
  console.log(`4. allowlist merchant            ${tx(await owner.allow(vault, merchant))}`);

  const a = await agent.smartPay(vault, merchant, USDC(0.1), "weather api");
  console.log(`5. agent pays 0.10 → ${a.status.padEnd(8)}   ${"signature" in a ? tx(a.signature) : a.reason}`);

  const b = await agent.smartPay(vault, merchant, USDC(5), "dataset");
  console.log(`6. agent asks 5.00 → ${b.status.padEnd(8)}   ${"signature" in b ? tx(b.signature) : b.reason}`);
  if (b.status === "pending") console.log(`7. owner approves                ${tx(await owner.approve(b.pending))}`);

  const c = await agent.smartPay(vault, attacker, USDC(10), "prompt injection");
  console.log(`8. attacker 10.00 → ${c.status.padEnd(8)}    ${"signature" in c ? tx(c.signature) : c.reason}`);
  if (c.status === "pending") console.log(`9. owner rejects                 ${tx(await owner.reject(c.pending))}`);

  // Extra rules: at most 3 payments a day, and at most 0.25 a day to the merchant
  const s10 = await owner.setPolicy(vault, { maxPaymentsPerDay: 3, activeFromHour: 0, activeToHour: 0, caps: [{ recipient: merchant, dailyCap: USDC(0.25) }] });
  console.log(`10. policy: 3 payments/day, merchant cap 0.25  ${tx(s10)}`);
  console.log(`11. agent pays 0.10 (1st today)  ${tx(await agent.pay(vault, merchant, USDC(0.1), "log query 1"))}`);
  const d = await agent.smartPay(vault, merchant, USDC(0.2), "over the merchant cap");
  console.log(`12. 0.20 more → ${d.status} (${"reason" in d ? d.reason : ""})`);
  if (d.status !== "pending" || d.reason !== "ExceedsRecipientCap") throw new Error("expected the merchant cap to escalate to approval");
  console.log(`    owner rejects                ${tx(await owner.reject(d.pending))}`);
  await agent.pay(vault, merchant, USDC(0.01), "log query 2");
  await agent.pay(vault, merchant, USDC(0.01), "log query 3");
  try {
    await agent.pay(vault, merchant, USDC(0.01), "log query 4");
    throw new Error("a 4th payment today went through");
  } catch (e) {
    if (errorCode(e) !== "TooManyPaymentsToday") throw e;
    console.log(`13. 4th payment today refused: TooManyPaymentsToday`);
  }
  const policy = await owner.fetchPolicy(vault);
  console.log(`    policy on-chain: ${policy!.paymentsToday}/${policy!.maxPaymentsPerDay} payments today`);

  console.log(`vault balance ${Number(await owner.vaultBalance(vault)) / 1e6} USDC · vault ${vault.toBase58()}`);
  console.log("CHECK-OK");
}

main().catch((e) => {
  console.error("CHECK-FAILED", e?.message ?? e);
  process.exit(1);
});
