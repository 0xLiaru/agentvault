/**
 * AgentVault TypeScript SDK.
 *
 * The same client serves both sides; who signs is whoever the Anchor
 * provider's wallet is:
 *   - owner (human):  createVault, deposit, withdraw, setLimits, allow, disallow,
 *                     setPaused, setPolicy, approve, reject
 *   - agent (AI):     pay (autonomous), requestApproval, smartPay (tries pay,
 *                     falls back to an approval request when a rule blocks it)
 *
 * Requires `anchor build` to have produced target/idl and target/types.
 */
import { AnchorProvider, BN, Program } from "@anchor-lang/core";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  ConfirmOptions,
  Connection,
  Keypair,
  PublicKey,
  Signer,
  Transaction,
  TransactionSignature,
  VersionedTransaction,
} from "@solana/web3.js";
import idl from "../target/idl/agent_vault.json";
import type { AgentVault } from "../target/types/agent_vault";

export type { AgentVault };
export type PendingAccount = Awaited<ReturnType<Program<AgentVault>["account"]["pendingPayment"]["fetch"]>>;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * AnchorProvider that confirms transactions by polling getSignatureStatuses
 * instead of a websocket subscription. Public RPCs often drop or rate-limit
 * websockets; polling never hangs. Preflight errors still carry the program
 * logs, so Anchor turns them into typed errors as usual.
 */
export class PollingProvider extends AnchorProvider {
  private async sendRaw(raw: Uint8Array, opts: ConfirmOptions): Promise<TransactionSignature> {
    const conn = this.connection;
    const sig = await conn.sendRawTransaction(raw, {
      skipPreflight: opts.skipPreflight,
      preflightCommitment: opts.preflightCommitment ?? opts.commitment,
      maxRetries: 5,
    });
    const deadline = Date.now() + 75_000;
    let lastSend = Date.now();
    while (Date.now() < deadline) {
      const st = (await conn.getSignatureStatuses([sig]).catch(() => null))?.value[0];
      if (st?.err) throw new Error(`Transaction ${sig} failed: ${JSON.stringify(st.err)}`);
      if (st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized")) return sig;
      await sleep(800);
      if (Date.now() - lastSend > 5000) {
        conn.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {});
        lastSend = Date.now();
      }
    }
    throw new Error(`Transaction ${sig} was not confirmed in time`);
  }

  private prepare(tx: Transaction | VersionedTransaction, blockhash: string, signers?: Signer[]) {
    if (tx instanceof VersionedTransaction) {
      if (signers?.length) tx.sign(signers);
    } else {
      tx.feePayer = tx.feePayer ?? this.wallet.publicKey;
      tx.recentBlockhash = blockhash;
      signers?.forEach((s) => tx.partialSign(s));
    }
  }

  async sendAndConfirm(tx: Transaction | VersionedTransaction, signers?: Signer[], opts?: ConfirmOptions): Promise<TransactionSignature> {
    const o = { ...this.opts, ...opts };
    const { blockhash } = await this.connection.getLatestBlockhash(o.preflightCommitment);
    this.prepare(tx, blockhash, signers);
    const signed = await this.wallet.signTransaction(tx);
    return this.sendRaw(signed.serialize(), o);
  }

  /** Signs every transaction with one wallet approval, then sends them in order. */
  async sendAll<T extends Transaction | VersionedTransaction>(
    txWithSigners: { tx: T; signers?: Signer[] }[],
    opts?: ConfirmOptions,
  ): Promise<TransactionSignature[]> {
    const o = { ...this.opts, ...opts };
    const { blockhash } = await this.connection.getLatestBlockhash(o.preflightCommitment);
    txWithSigners.forEach(({ tx, signers }) => this.prepare(tx, blockhash, signers));
    const signed = await this.wallet.signAllTransactions(txWithSigners.map((t) => t.tx));
    const sigs: TransactionSignature[] = [];
    for (const t of signed) sigs.push(await this.sendRaw(t.serialize(), o));
    return sigs;
  }
}
export const AGENT_VAULT_IDL = idl;
export const PROGRAM_ID = new PublicKey(idl.address);

const VAULT_SEED = new TextEncoder().encode("vault");
const PENDING_SEED = new TextEncoder().encode("pending");
const POLICY_SEED = new TextEncoder().encode("policy");

/** Error codes the program returns when a rule blocks an autonomous payment. */
export const RULE_ERRORS = [
  "RecipientNotAllowed",
  "ExceedsPerTxLimit",
  "ExceedsDailyLimit",
  "OutsideActiveHours",
  "TooManyPaymentsToday",
  "ExceedsRecipientCap",
] as const;

export type PolicyAccount = Awaited<ReturnType<Program<AgentVault>["account"]["policy"]["fetch"]>>;

/** Extra rules for a vault (see `setPolicy`). Hours are UTC, 0–23. */
export type PolicyInput = {
  /** 0 = no limit */
  maxPaymentsPerDay: number;
  /** equal to activeToHour = any time; greater than it = the window wraps midnight */
  activeFromHour: number;
  activeToHour: number;
  caps: { recipient: PublicKey; dailyCap: BN }[];
};

export function findPolicyPda(vault: PublicKey, programId = PROGRAM_ID) {
  return PublicKey.findProgramAddressSync([POLICY_SEED, vault.toBuffer()], programId)[0];
}

export function findVaultPda(owner: PublicKey, agent: PublicKey, programId = PROGRAM_ID) {
  return PublicKey.findProgramAddressSync(
    [VAULT_SEED, owner.toBuffer(), agent.toBuffer()],
    programId,
  )[0];
}

export function findPendingPda(vault: PublicKey, id: BN | number, programId = PROGRAM_ID) {
  const idBuf = Uint8Array.from(new BN(id).toArray("le", 8));
  return PublicKey.findProgramAddressSync([PENDING_SEED, vault.toBuffer(), idBuf], programId)[0];
}

export function ata(mint: PublicKey, owner: PublicKey, tokenProgram = TOKEN_PROGRAM_ID) {
  return getAssociatedTokenAddressSync(mint, owner, true, tokenProgram, ASSOCIATED_TOKEN_PROGRAM_ID);
}

/** Returns the Anchor error code name (e.g. "RecipientNotAllowed") if there is one. */
export function errorCode(err: unknown): string | undefined {
  const e = err as any;
  return (
    e?.error?.errorCode?.code ??
    RULE_ERRORS.find((c) => String(e?.logs ?? e?.message ?? e).includes(c)) ??
    undefined
  );
}

export type SmartPayResult =
  | { status: "paid"; signature: string }
  | { status: "pending"; signature: string; pending: PublicKey; reason: string }
  | { status: "blocked"; reason: string };

export class AgentVaultClient {
  constructor(
    readonly program: Program<AgentVault>,
    readonly tokenProgram: PublicKey = TOKEN_PROGRAM_ID,
  ) {}

  /** Convenience: build a client that signs with `keypair` (e.g. the agent's key). */
  static fromKeypair(connection: Connection, keypair: Keypair, tokenProgram = TOKEN_PROGRAM_ID) {
    const provider = new PollingProvider(connection, keypairWallet(keypair), {
      commitment: "confirmed",
      preflightCommitment: "confirmed",
    });
    return new AgentVaultClient(new Program<AgentVault>(idl as AgentVault, provider), tokenProgram);
  }

  get signer(): PublicKey {
    return this.program.provider.publicKey!;
  }

  // ─────────── reads ───────────

  fetchVault(vault: PublicKey) {
    return this.program.account.vault.fetch(vault);
  }

  async vaultBalance(vault: PublicKey): Promise<bigint> {
    const v = await this.fetchVault(vault);
    // getAccount reads the token account with getAccountInfo, which every RPC allows.
    const acc = await getAccount(this.program.provider.connection, ata(v.mint, vault, this.tokenProgram), "confirmed", this.tokenProgram);
    return acc.amount;
  }

  /**
   * Open approval requests. Their addresses follow from the vault's request
   * counter, so this works on RPCs that disallow getProgramAccounts.
   */
  async listPending(vault: PublicKey): Promise<{ publicKey: PublicKey; account: PendingAccount }[]> {
    const v = await this.fetchVault(vault);
    const n = v.nextRequestId.toNumber();
    if (v.pendingCount === 0 || n === 0) return [];
    const keys = Array.from({ length: n }, (_, i) => findPendingPda(vault, i, this.program.programId));
    const rows: { publicKey: PublicKey; account: PendingAccount }[] = [];
    for (let i = 0; i < keys.length; i += 100) {
      const chunk = keys.slice(i, i + 100);
      const accounts = await this.program.account.pendingPayment.fetchMultiple(chunk);
      accounts.forEach((a, j) => a && rows.push({ publicKey: chunk[j], account: a as PendingAccount }));
    }
    return rows;
  }

  /** Vault accounts for the given addresses that belong to the connected wallet. */
  async fetchVaults(addresses: PublicKey[]) {
    if (addresses.length === 0) return [];
    const accounts = await this.program.account.vault.fetchMultiple(addresses);
    return accounts
      .map((account, i) => (account ? { publicKey: addresses[i], account } : null))
      .filter((r): r is NonNullable<typeof r> => !!r && r.account.owner.equals(this.signer));
  }

  /** The vault's extra rules, or null when the owner never set any. */
  fetchPolicy(vault: PublicKey) {
    return this.program.account.policy.fetchNullable(findPolicyPda(vault, this.program.programId));
  }

  /** How much the agent can still spend today without approval. */
  async remainingToday(vault: PublicKey): Promise<BN> {
    const v = await this.fetchVault(vault);
    const today = Math.floor(Date.now() / 1000 / 86_400);
    const spent = v.currentDay.toNumber() === today ? v.spentToday : new BN(0);
    return BN.max(v.dailyLimit.sub(spent), new BN(0));
  }

  // ─────────── owner ───────────

  async createVault(p: { agent: PublicKey; mint: PublicKey; dailyLimit: BN; perTxLimit: BN }) {
    const vault = findVaultPda(this.signer, p.agent, this.program.programId);
    const signature = await this.program.methods
      .initializeVault(p.dailyLimit, p.perTxLimit)
      .accountsPartial({
        owner: this.signer,
        agent: p.agent,
        mint: p.mint,
        vault,
        vaultTokenAccount: ata(p.mint, vault, this.tokenProgram),
        tokenProgram: this.tokenProgram,
      })
      .rpc();
    return { vault, signature };
  }

  async deposit(vault: PublicKey, amount: BN) {
    const { mint } = await this.fetchVault(vault);
    return this.program.methods
      .deposit(amount)
      .accountsPartial({
        depositor: this.signer,
        vault,
        mint,
        depositorTokenAccount: ata(mint, this.signer, this.tokenProgram),
        vaultTokenAccount: ata(mint, vault, this.tokenProgram),
        tokenProgram: this.tokenProgram,
      })
      .rpc();
  }

  async withdraw(vault: PublicKey, amount: BN) {
    const { mint } = await this.fetchVault(vault);
    return this.program.methods
      .withdraw(amount)
      .accountsPartial({
        owner: this.signer,
        vault,
        mint,
        vaultTokenAccount: ata(mint, vault, this.tokenProgram),
        ownerTokenAccount: ata(mint, this.signer, this.tokenProgram),
        tokenProgram: this.tokenProgram,
      })
      .rpc();
  }

  setLimits(vault: PublicKey, dailyLimit: BN, perTxLimit: BN) {
    return this.program.methods
      .updateLimits(dailyLimit, perTxLimit)
      .accountsPartial({ owner: this.signer, vault })
      .rpc();
  }

  allow(vault: PublicKey, recipient: PublicKey) {
    return this.program.methods
      .addToAllowlist(recipient)
      .accountsPartial({ owner: this.signer, vault })
      .rpc();
  }

  disallow(vault: PublicKey, recipient: PublicKey) {
    return this.program.methods
      .removeFromAllowlist(recipient)
      .accountsPartial({ owner: this.signer, vault })
      .rpc();
  }

  setPaused(vault: PublicKey, paused: boolean) {
    return this.program.methods
      .setPaused(paused)
      .accountsPartial({ owner: this.signer, vault })
      .rpc();
  }

  private policyMethod(vault: PublicKey, p: PolicyInput) {
    return this.program.methods
      .setPolicy(
        p.maxPaymentsPerDay,
        p.activeFromHour,
        p.activeToHour,
        p.caps.map((c) => ({ recipient: c.recipient, dailyCap: c.dailyCap })),
      )
      .accountsPartial({ owner: this.signer, vault, policy: findPolicyPda(vault, this.program.programId) });
  }

  /** Sets or replaces the vault's extra rules (payments per day, active hours, per-recipient caps). */
  setPolicy(vault: PublicKey, p: PolicyInput) {
    return this.policyMethod(vault, p).rpc();
  }

  /** The same as an instruction, to batch it with others in one transaction. */
  setPolicyIx(vault: PublicKey, p: PolicyInput) {
    return this.policyMethod(vault, p).instruction();
  }

  async approve(pending: PublicKey) {
    const p = await this.program.account.pendingPayment.fetch(pending);
    const v = await this.fetchVault(p.vault);
    return this.program.methods
      .approvePayment()
      .accountsPartial({
        owner: this.signer,
        vault: p.vault,
        mint: v.mint,
        pending,
        escrowTokenAccount: ata(v.mint, pending, this.tokenProgram),
        recipientTokenAccount: p.recipientTokenAccount,
        rentPayer: p.rentPayer,
        tokenProgram: this.tokenProgram,
      })
      .rpc();
  }

  async reject(pending: PublicKey) {
    const p = await this.program.account.pendingPayment.fetch(pending);
    const v = await this.fetchVault(p.vault);
    return this.program.methods
      .rejectPayment()
      .accountsPartial({
        owner: this.signer,
        vault: p.vault,
        mint: v.mint,
        pending,
        escrowTokenAccount: ata(v.mint, pending, this.tokenProgram),
        vaultTokenAccount: ata(v.mint, p.vault, this.tokenProgram),
        rentPayer: p.rentPayer,
        tokenProgram: this.tokenProgram,
      })
      .rpc();
  }

  // ─────────── agent ───────────

  /** Autonomous payment to `recipient` (a wallet). Throws if any rule blocks it. */
  async pay(vault: PublicKey, recipient: PublicKey, amount: BN, memo = "") {
    const { mint } = await this.fetchVault(vault);
    const recipientAta = ata(mint, recipient, this.tokenProgram);
    return this.program.methods
      .pay(amount, memo)
      .accountsPartial({
        agent: this.signer,
        vault,
        mint,
        vaultTokenAccount: ata(mint, vault, this.tokenProgram),
        recipientTokenAccount: recipientAta,
        policy: findPolicyPda(vault, this.program.programId),
        tokenProgram: this.tokenProgram,
      })
      .preInstructions([this.ensureAtaIx(recipientAta, recipient, mint)])
      .rpc();
  }

  /** Locks `amount` in escrow until the owner approves or rejects it. */
  async requestApproval(vault: PublicKey, recipient: PublicKey, amount: BN, memo = "") {
    const v = await this.fetchVault(vault);
    const pending = findPendingPda(vault, v.nextRequestId, this.program.programId);
    const recipientAta = ata(v.mint, recipient, this.tokenProgram);
    const signature = await this.program.methods
      .requestApproval(amount, memo)
      .accountsPartial({
        agent: this.signer,
        vault,
        mint: v.mint,
        vaultTokenAccount: ata(v.mint, vault, this.tokenProgram),
        recipientTokenAccount: recipientAta,
        pending,
        escrowTokenAccount: ata(v.mint, pending, this.tokenProgram),
        tokenProgram: this.tokenProgram,
      })
      .preInstructions([this.ensureAtaIx(recipientAta, recipient, v.mint)])
      .rpc();
    return { pending, signature };
  }

  /**
   * What an agent should normally call: pay if the rules allow it, otherwise
   * escalate to the owner. The program is the final judge either way — the
   * local pre-check only picks the path; it cannot let anything through.
   */
  async smartPay(vault: PublicKey, recipient: PublicKey, amount: BN, memo = ""): Promise<SmartPayResult> {
    const v = await this.fetchVault(vault);
    if (v.paused) return { status: "blocked", reason: "VaultPaused" };
    if ((await this.vaultBalance(vault)) < BigInt(amount.toString()))
      return { status: "blocked", reason: "InsufficientVaultBalance" };

    try {
      const signature = await this.pay(vault, recipient, amount, memo);
      return { status: "paid", signature };
    } catch (err) {
      const code = errorCode(err);
      if (!code || !(RULE_ERRORS as readonly string[]).includes(code)) throw err;
      if (v.pendingCount >= 5) return { status: "blocked", reason: "TooManyPending" };
      const { pending, signature } = await this.requestApproval(vault, recipient, amount, memo);
      return { status: "pending", signature, pending, reason: code };
    }
  }

  private ensureAtaIx(address: PublicKey, owner: PublicKey, mint: PublicKey) {
    return createAssociatedTokenAccountIdempotentInstruction(
      this.signer,
      address,
      owner,
      mint,
      this.tokenProgram,
      ASSOCIATED_TOKEN_PROGRAM_ID,
    );
  }
}

/** Minimal Anchor wallet backed by a Keypair (works in Node and the browser). */
export function keypairWallet(kp: Keypair) {
  const sign = <T extends Transaction | VersionedTransaction>(tx: T): T => {
    if (tx instanceof VersionedTransaction) tx.sign([kp]);
    else tx.partialSign(kp);
    return tx;
  };
  return {
    publicKey: kp.publicKey,
    payer: kp,
    signTransaction: async <T extends Transaction | VersionedTransaction>(tx: T) => sign(tx),
    signAllTransactions: async <T extends Transaction | VersionedTransaction>(txs: T[]) => txs.map(sign),
  };
}
