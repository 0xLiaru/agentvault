// Upgrades the deployed AgentVault program in place using only plain RPC calls
// (sendTransaction, getSignatureStatuses, getLatestBlockhash, getAccountInfo, getBalance),
// for public RPCs that block the Solana CLI's deploy path.
//   1. write the new build (target/deploy/agent_vault.so) to a buffer account
//   2. extend the program account if the new build is larger
//   3. swap the build in; the buffer's lamports come back to the payer
// The payer must be the program's upgrade authority (~/.config/solana/id.json).
//   RPC_URL=https://solana-testnet-rpc.publicnode.com node scripts/upgrade-via-rpc.mjs [--wait]
// --wait: poll until the payer holds enough SOL, then upgrade.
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
const PROGRAMDATA_HEADER = 45;
const BUFFER_HEADER = 37;
const MIN_EXTEND = 10_240; // SIMD-0431
const CHUNK = 1000;
const BATCH = 25;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readKp = (f) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f, "utf8"))));
const sol = (l) => (l / LAMPORTS_PER_SOL).toFixed(4);

const conn = new Connection(RPC, "confirmed");
const payer = readKp(path.join(os.homedir(), ".config/solana/id.json"));
const programId = readKp("target/deploy/agent_vault-keypair.json").publicKey;
const [programData] = PublicKey.findProgramAddressSync([programId.toBuffer()], LOADER);
const elf = fs.readFileSync("target/deploy/agent_vault.so");

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const acc = (pubkey, isWritable = false, isSigner = false) => ({ pubkey, isSigner, isWritable });
const loaderIx = (keys, data) => new TransactionInstruction({ programId: LOADER, keys, data });

const ix = {
  initializeBuffer: (buffer, authority) => loaderIx([acc(buffer, true), acc(authority)], u32(0)),
  write: (buffer, authority, offset, bytes) =>
    loaderIx([acc(buffer, true), acc(authority, false, true)], Buffer.concat([u32(1), u32(offset), u64(bytes.length), bytes])),
  upgrade: (buffer, spill, authority) =>
    loaderIx(
      [acc(programData, true), acc(programId, true), acc(buffer, true), acc(spill, true), acc(SYSVAR_RENT_PUBKEY), acc(SYSVAR_CLOCK_PUBKEY), acc(authority, false, true)],
      u32(3),
    ),
  close: (buffer, recipient, authority) => loaderIx([acc(buffer, true), acc(recipient, true), acc(authority, false, true)], u32(5)),
  extend: (payerKey, bytes) =>
    loaderIx([acc(programData, true), acc(programId, true), acc(SystemProgram.programId), acc(payerKey, true, true)], Buffer.concat([u32(6), u32(bytes)])),
  extendChecked: (authority, payerKey, bytes) =>
    loaderIx(
      [acc(programData, true), acc(programId, true), acc(authority, false, true), acc(SystemProgram.programId), acc(payerKey, true, true)],
      Buffer.concat([u32(9), u32(bytes)]),
    ),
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

async function sendOne(instructions, signers, what) {
  const tx = new Transaction().add(...instructions);
  tx.feePayer = payer.publicKey;
  tx.recentBlockhash = (await conn.getLatestBlockhash("confirmed")).blockhash;
  tx.sign(...signers);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true, maxRetries: 3 });
  const c = await confirmAll([sig], 90_000);
  if (c.failed.length) {
    const t = await conn.getTransaction(sig, { maxSupportedTransactionVersion: 0 }).catch(() => null);
    throw new Error(`${what} failed: ${JSON.stringify(t?.meta?.err)} ${(t?.meta?.logMessages ?? []).slice(-3).join(" | ")}`);
  }
  if (c.unconfirmed.length) throw new Error(`${what} not confirmed (${sig})`);
  return sig;
}

async function main() {
  const current = await conn.getAccountInfo(programData);
  if (!current) throw new Error(`program ${programId.toBase58()} is not deployed on this cluster`);
  const deployedLen = current.data.length - PROGRAMDATA_HEADER;
  const deployed = current.data.subarray(PROGRAMDATA_HEADER, PROGRAMDATA_HEADER + elf.length);
  if (deployedLen >= elf.length && deployed.equals(elf) && current.data.subarray(PROGRAMDATA_HEADER + elf.length).every((b) => b === 0)) {
    log("ALREADY-UP-TO-DATE", programId.toBase58());
    return;
  }

  const extendBy = PROGRAMDATA_HEADER + elf.length > current.data.length
    ? Math.max(MIN_EXTEND, Math.ceil((PROGRAMDATA_HEADER + elf.length - current.data.length) / 1024) * 1024)
    : 0;
  const bufLen = BUFFER_HEADER + elf.length;
  const bufRent = await conn.getMinimumBalanceForRentExemption(bufLen);
  const newDataRent = await conn.getMinimumBalanceForRentExemption(current.data.length + extendBy);
  const extendRent = Math.max(0, newDataRent - current.lamports);
  const fees = (Math.ceil(elf.length / CHUNK) + 10) * 5000 * 2; // writes, resends and the rest
  const needed = bufRent + extendRent + fees;

  log(`rpc=${RPC}`);
  log(`program=${programId.toBase58()} deployed=${deployedLen} bytes, new build=${elf.length} bytes, extend by ${extendBy}`);
  log(`needs ~${sol(needed)} SOL (buffer ${sol(bufRent)}, comes back after the upgrade; extension ${sol(extendRent)}; fees)`);

  let balance = await conn.getBalance(payer.publicKey);
  while (balance < needed) {
    if (!process.argv.includes("--wait")) throw new Error(`payer ${payer.publicKey.toBase58()} has ${sol(balance)} SOL, needs ~${sol(needed)}`);
    log(`waiting for ${sol(needed - balance)} more SOL at ${payer.publicKey.toBase58()}`);
    await sleep(15_000);
    balance = await conn.getBalance(payer.publicKey).catch(() => balance);
  }
  log(`payer ${payer.publicKey.toBase58()} balance=${sol(balance)} SOL`);

  // 1. Buffer with the new build
  const buffer = Keypair.generate();
  fs.writeFileSync(path.join(os.homedir(), ".agentvault-upgrade-buffer.json"), JSON.stringify([...buffer.secretKey]));
  await sendOne(
    [
      SystemProgram.createAccount({ fromPubkey: payer.publicKey, newAccountPubkey: buffer.publicKey, lamports: bufRent, space: bufLen, programId: LOADER }),
      ix.initializeBuffer(buffer.publicKey, payer.publicKey),
    ],
    [payer, buffer],
    "buffer creation",
  );
  log(`buffer ${buffer.publicKey.toBase58()} created`);

  try {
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
            } catch {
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
    if (todo.length) throw new Error(`${todo.length} chunks could not be written`);

    // 2. Room for the larger build
    if (extendBy > 0) {
      try {
        await sendOne([ix.extendChecked(payer.publicKey, payer.publicKey, extendBy)], [payer], "extend (checked)");
      } catch (e) {
        log(`checked extend unavailable (${e.message.slice(0, 80)}), using ExtendProgram`);
        await sendOne([ix.extend(payer.publicKey, extendBy)], [payer], "extend");
      }
      log(`program account extended by ${extendBy} bytes`);
      await sleep(3000); // an extended program can be upgraded from the next slot on
    }

    // 3. Swap the build in
    const sig = await sendOne([ix.upgrade(buffer.publicKey, payer.publicKey, payer.publicKey)], [payer], "upgrade");
    const after = await conn.getAccountInfo(programData);
    const same = after?.data.subarray(PROGRAMDATA_HEADER, PROGRAMDATA_HEADER + elf.length).equals(elf);
    log(same ? `UPGRADED ${programId.toBase58()} (${sig})` : `UPGRADE-UNCLEAR (${sig})`);
  } catch (e) {
    // Give the buffer's lamports back before failing.
    await sendOne([ix.close(buffer.publicKey, payer.publicKey, payer.publicKey)], [payer], "buffer close").catch(() => {});
    throw e;
  }
  log(`payer balance now ${sol(await conn.getBalance(payer.publicKey))} SOL`);
}

main().catch((e) => {
  log("ERROR", e.message);
  process.exit(1);
});
