// Deploys AgentVault with the upgradeable BPF loader using only plain RPC calls
// (sendTransaction, getSignatureStatuses, getLatestBlockhash, getAccountInfo).
// Works on public RPCs that block indexed methods or rate-limit the Solana CLI.
//   RPC_URL=https://solana-testnet-rpc.publicnode.com node scripts/deploy-via-rpc.mjs
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  SYSVAR_RENT_PUBKEY,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import fs from "fs";
import os from "os";
import path from "path";

const RPC = process.env.RPC_URL ?? "https://solana-testnet-rpc.publicnode.com";
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const SO = "target/deploy/agent_vault.so";
const CHUNK = 1000;
const BATCH = 25;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readKp = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, "utf8"))));

const conn = new Connection(RPC, "confirmed");
const payer = readKp(path.join(os.homedir(), ".config/solana/id.json"));
const programKp = readKp("target/deploy/agent_vault-keypair.json");
const elf = fs.readFileSync(SO);

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };

const ix = {
  initializeBuffer: (buffer, authority) =>
    new TransactionInstruction({ programId: LOADER, keys: [{ pubkey: buffer, isSigner: false, isWritable: true }, { pubkey: authority, isSigner: false, isWritable: false }], data: u32(0) }),
  write: (buffer, authority, offset, bytes) =>
    new TransactionInstruction({
      programId: LOADER,
      keys: [{ pubkey: buffer, isSigner: false, isWritable: true }, { pubkey: authority, isSigner: true, isWritable: false }],
      data: Buffer.concat([u32(1), u32(offset), u64(bytes.length), bytes]),
    }),
  deploy: (payer, programData, program, buffer, authority, maxLen) =>
    new TransactionInstruction({
      programId: LOADER,
      keys: [
        { pubkey: payer, isSigner: true, isWritable: true },
        { pubkey: programData, isSigner: false, isWritable: true },
        { pubkey: program, isSigner: false, isWritable: true },
        { pubkey: buffer, isSigner: false, isWritable: true },
        { pubkey: SYSVAR_RENT_PUBKEY, isSigner: false, isWritable: false },
        { pubkey: SYSVAR_CLOCK_PUBKEY, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: authority, isSigner: true, isWritable: false },
      ],
      data: Buffer.concat([u32(2), u64(maxLen)]),
    }),
};

async function confirmAll(sigs, timeoutMs = 60_000) {
  const pending = new Set(sigs);
  const failed = [];
  const end = Date.now() + timeoutMs;
  while (pending.size && Date.now() < end) {
    const list = [...pending];
    for (let i = 0; i < list.length; i += 200) {
      const part = list.slice(i, i + 200);
      const { value } = await conn.getSignatureStatuses(part).catch(() => ({ value: [] }));
      value.forEach((st, j) => {
        if (!st) return;
        if (st.err) { failed.push(part[j]); pending.delete(part[j]); }
        else if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") pending.delete(part[j]);
      });
    }
    if (pending.size) await sleep(1500);
  }
  return { unconfirmed: [...pending], failed };
}

async function send(tx, signers) {
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  tx.sign(...signers);
  return conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
}

async function main() {
  const existing = await conn.getAccountInfo(programKp.publicKey);
  if (existing?.executable) { log("ALREADY-DEPLOYED", programKp.publicKey.toBase58()); return; }

  log(`rpc=${RPC}`);
  log(`program=${programKp.publicKey.toBase58()} size=${elf.length}`);
  log(`payer=${payer.publicKey.toBase58()} balance=${(await conn.getBalance(payer.publicKey)) / LAMPORTS_PER_SOL} SOL`);

  // 1. Buffer account
  const buffer = Keypair.generate();
  fs.writeFileSync(path.join(os.homedir(), ".agentvault-buffer.json"), JSON.stringify([...buffer.secretKey]));
  const bufLen = 37 + elf.length;
  const bufRent = await conn.getMinimumBalanceForRentExemption(bufLen);
  const s0 = await send(
    new Transaction().add(
      SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: buffer.publicKey, lamports: bufRent, space: bufLen, programId: LOADER }),
      ix.initializeBuffer(buffer.publicKey, payer.publicKey),
    ),
    [payer, buffer],
  );
  const c0 = await confirmAll([s0]);
  if (c0.unconfirmed.length || c0.failed.length) throw new Error(`buffer creation failed (${s0})`);
  log(`buffer ${buffer.publicKey.toBase58()} created`);

  // 2. Write the program in chunks, resending whatever does not land
  let todo = [];
  for (let off = 0; off < elf.length; off += CHUNK) todo.push(off);
  for (let round = 1; todo.length && round <= 8; round++) {
    log(`round ${round}: writing ${todo.length} chunks`);
    const { blockhash } = await conn.getLatestBlockhash("confirmed");
    const sigToOff = new Map();
    for (let i = 0; i < todo.length; i += BATCH) {
      await Promise.all(
        todo.slice(i, i + BATCH).map(async (off) => {
          const tx = new Transaction().add(ix.write(buffer.publicKey, payer.publicKey, off, elf.subarray(off, off + CHUNK)));
          tx.feePayer = payer.publicKey;
          tx.recentBlockhash = blockhash;
          tx.sign(payer);
          try {
            sigToOff.set(await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 2 }), off);
          } catch (e) {
            /* retried next round */
          }
        }),
      );
      await sleep(250);
    }
    const { unconfirmed, failed } = await confirmAll([...sigToOff.keys()], 45_000);
    const ok = new Set([...sigToOff.entries()].filter(([s]) => !unconfirmed.includes(s) && !failed.includes(s)).map(([, o]) => o));
    todo = todo.filter((o) => !ok.has(o));
    log(`round ${round}: ${ok.size} written, ${todo.length} left`);
  }
  if (todo.length) throw new Error(`${todo.length} chunks could not be written; buffer kept at ~/.agentvault-buffer.json`);

  // 3. Deploy from the buffer (its lamports go back to the payer)
  const [programData] = PublicKey.findProgramAddressSync([programKp.publicKey.toBuffer()], LOADER);
  const progRent = await conn.getMinimumBalanceForRentExemption(36);
  const s3 = await send(
    new Transaction().add(
      SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: programKp.publicKey, lamports: progRent, space: 36, programId: LOADER }),
      ix.deploy(payer.publicKey, programData, programKp.publicKey, buffer.publicKey, payer.publicKey, elf.length),
    ),
    [payer, programKp],
  );
  const c3 = await confirmAll([s3], 90_000);
  if (c3.failed.length) {
    const tx = await conn.getTransaction(s3, { maxSupportedTransactionVersion: 0 });
    throw new Error(`deploy failed: ${JSON.stringify(tx?.meta?.err)} ${tx?.meta?.logMessages?.slice(-3).join(" | ")}`);
  }
  if (c3.unconfirmed.length) throw new Error(`deploy not confirmed (${s3})`);
  const info = await conn.getAccountInfo(programKp.publicKey);
  log(info?.executable ? `DEPLOYED ${programKp.publicKey.toBase58()} (${s3})` : "DEPLOY-UNCLEAR");
  log(`payer balance now ${(await conn.getBalance(payer.publicKey)) / LAMPORTS_PER_SOL} SOL`);
}

main().catch((e) => {
  log("ERROR", e.message);
  process.exit(1);
});
