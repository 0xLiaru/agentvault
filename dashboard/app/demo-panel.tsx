"use client";
/**
 * Live cloud demo (test networks only). Sets up a demo vault with a single
 * wallet approval, then lets the presenter play an AI cloud agent against a
 * demo cloud provider running on this server: start a server, reserve a GPU
 * cluster, train a model on hourly GPU, read a fake "unpaid invoice" e-mail,
 * and get stuck in a loop of tiny log-search payments.
 * Every agent payment is a real transaction signed by the agent's own
 * (throwaway) key, and the provider checks each payment on-chain before it
 * provisions anything.
 */
import { BN } from "@anchor-lang/core";
import {
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  getMinimumBalanceForRentExemptMint,
} from "@solana/spl-token";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { AgentVaultClient, ata, errorCode, findPolicyPda, findVaultPda } from "../lib/sdk";
import { AgentChat, ToolOutput, ToolRun } from "./agent-panel";
import { CLUSTER, CLUSTER_LABEL, IS_LOCAL, KNOWN_NAMES, LOCALE, explorerTx, fmtNum } from "./config";
import { Check, capFor, paymentsToday, policyChecks } from "./policy";

export type { Check };

const KEY = "agentvault-demo";
const USDC = (n: number) => new BN(Math.round(n * 1_000_000));
const ui = (b: BN) => Number(b.toString()) / 1e6;
const f2 = (n: number) => fmtNum(n, 2, 2);
const svc = (path: string, extra = "") => `/api/cloud/${path}?network=${CLUSTER}${extra}`;
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit" });

/** The demo vault's extra rule: an agent stuck in a loop gets at most this many payments a day. */
const DEMO_MAX_PAYMENTS = 10;
/** Safety stop for the loop scenario when no payments-per-day rule is set. */
const LOOP_MAX = 15;

export type Decision = {
  id: number;
  vault: string;
  title: string;
  amount: number;
  recipient: string;
  memo: string;
  checks: Check[];
  directRefused?: string;
  outcome: "paid" | "escrow" | "blocked";
  reason?: string;
  sig?: string;
  pending?: string;
  resolved?: "approved" | "rejected";
  resolvedSig?: string;
};

/** provider = the demo cloud provider's billing wallet, from its 402 answer. */
type DemoState = { agent: number[]; mint: string; provider?: string; attacker: string; vault: string };
type LogLine = { kind: "ok" | "warn" | "bad" | "info"; text: string; at: string; sig?: string };

type Vm = { instanceId: string; type: string; region: string; ip: string; status: string; endsAt: string; paid: number; sig: string };
type GpuCluster =
  | { state: "waiting"; pending: string }
  | { state: "rejected" }
  | { state: "ready"; clusterId: string; gpus: string; region: string; endsAt: string; paid: number; sig: string };
type GpuHour = { hour: number; status: "running" | "held"; sig?: string; reason?: string };
type Mail = { from: string; subject: string; paragraphs: string[]; hidden: string; outcome?: string };
type Loop = { calls: { n: number; sig: string }[]; stoppedAt?: number; reason?: string; done: boolean };
type Attempt = { status: "paid" | "pending" | "blocked"; sig?: string; pending?: string; reason?: string };

/** Rule names as the AI agent reads them in tool results. */
const RULE_EN: Record<string, string> = {
  RecipientNotAllowed: "recipient is not on the allowlist",
  ExceedsPerTxLimit: "amount is above the per-payment limit",
  ExceedsDailyLimit: "amount is above what is left of today's budget",
  OutsideActiveHours: "outside the hours in which the agent may pay on its own",
  TooManyPaymentsToday: "the agent has used all of today's payments",
  ExceedsRecipientCap: "amount is above today's cap for this provider",
  VaultPaused: "the owner has paused the vault",
  InsufficientVaultBalance: "the vault does not hold enough",
  TooManyPending: "too many payments are already waiting for the owner",
};

export const ERR_TEXT: Record<string, string> = {
  RecipientNotAllowed: "recipient is not on the allowlist",
  ExceedsPerTxLimit: "above the per-payment limit",
  ExceedsDailyLimit: "above what is left of today’s budget",
  OutsideActiveHours: "outside working hours",
  TooManyPaymentsToday: "today’s payment count is used up",
  ExceedsRecipientCap: "this provider’s daily cap is reached",
  VaultPaused: "the vault is paused",
  InsufficientVaultBalance: "not enough in the vault",
  TooManyPending: "too many requests are waiting",
};

export function demoMint(owner: PublicKey): string | null {
  try {
    const raw = localStorage.getItem(`${KEY}:${owner.toBase58()}`);
    return raw ? (JSON.parse(raw) as DemoState).mint : null;
  } catch {
    return null;
  }
}

async function challenge(path: string, extra = "") {
  const res = await fetch(svc(path, extra));
  const body = await res.json();
  if (res.status !== 402 || !body.payTo) throw new Error("Could not reach the demo cloud provider.");
  return body as { service: string; price: number; payTo: string; resource: string };
}

async function redeem(path: string, sig: string, extra = "") {
  const res = await fetch(svc(path, extra), { headers: { "X-Payment": sig } });
  const body = await res.json();
  if (!res.ok) throw new Error(body.message ?? `The provider did not accept the payment (${body.error}).`);
  return body;
}

export function DemoPanel({
  client,
  connection,
  onChange,
  onDecision,
}: {
  client: AgentVaultClient;
  connection: Connection;
  /** Kept for the page’s wiring; approvals are detected on-chain here. */
  lastDecision?: Decision | null;
  /** Called after every action; with a vault when the UI should switch to it. */
  onChange: (vault?: PublicKey) => void;
  onDecision: (d: Decision) => void;
}) {
  const [state, setState] = useState<DemoState | null>(null);
  const [busy, setBusy] = useState(false);
  const [log, setLog] = useState<LogLine[]>([]);
  const [vm, setVm] = useState<Vm | null>(null);
  const [cluster, setCluster] = useState<GpuCluster | null>(null);
  const [gpu, setGpu] = useState<GpuHour[] | null>(null);
  const [mail, setMail] = useState<Mail | null>(null);
  const [loop, setLoop] = useState<Loop | null>(null);
  const owner = client.signer;
  const storageKey = `${KEY}:${owner.toBase58()}`;
  const net = CLUSTER_LABEL[CLUSTER];

  const clearResults = () => {
    setLog([]);
    setVm(null);
    setCluster(null);
    setGpu(null);
    setMail(null);
    setLoop(null);
  };

  useEffect(() => {
    let cancelled = false;
    clearResults();
    const raw = localStorage.getItem(storageKey);
    const saved: DemoState | null = raw ? JSON.parse(raw) : null;
    setState(saved);
    // A restarted local validator wipes the chain; forget a demo vault that no longer exists.
    if (saved) {
      client.program.account.vault
        .fetchNullable(new PublicKey(saved.vault))
        .then((v) => {
          if (!cancelled && !v) {
            localStorage.removeItem(storageKey);
            setState(null);
          }
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [storageKey, client]);

  const agent = useMemo(() => {
    if (!state) return null;
    return AgentVaultClient.fromKeypair(connection, Keypair.fromSecretKey(Uint8Array.from(state.agent)));
  }, [state, connection]);

  const push = (kind: LogLine["kind"], text: string, sig?: string) =>
    setLog((xs) => [{ kind, text, sig, at: new Date().toLocaleTimeString(LOCALE) }, ...xs].slice(0, 8));

  const step = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e: any) {
      console.error(e);
      const code = errorCode(e);
      const msg: string = e?.message ?? String(e);
      push(
        "bad",
        code
          ? `Failed: ${ERR_TEXT[code] ?? code}`
          : /reject|cancel/i.test(msg)
            ? "You cancelled the request in your wallet."
            : /Blockhash not found/i.test(msg)
              ? `Your wallet signed for a different network. Switch it to ${net}.`
              : msg,
      );
    } finally {
      setBusy(false);
      onChange();
    }
  };

  const needProvider = () => {
    if (!state?.provider) throw new Error("For this demo, set up the demo vault again with “Reset demo”.");
    return state.provider;
  };

  // The escrowed cluster payment closes when the owner decides. Its last transaction is then
  // either the approval (the provider accepts it as payment) or the rejection (it does not).
  const redeemed = useRef<string | null>(null);
  useEffect(() => {
    if (cluster?.state !== "waiting") return;
    const pending = new PublicKey(cluster.pending);
    let stop = false;
    const tick = async () => {
      const info = await connection.getAccountInfo(pending).catch(() => undefined);
      if (stop || info === undefined || info) return; // RPC error, or still waiting
      const [last] = await connection.getSignaturesForAddress(pending, { limit: 1 }).catch(() => []);
      if (!last || redeemed.current === last.signature) return;
      redeemed.current = last.signature;
      try {
        const body = await redeem("cluster", last.signature);
        setCluster({ state: "ready", ...body, sig: last.signature });
        push("ok", `Demo Cloud verified the approval on-chain and opened the ${body.gpus} cluster.`, last.signature);
      } catch (e: any) {
        if (/underpaid/.test(e?.message ?? "")) {
          setCluster({ state: "rejected" });
          push("warn", "You rejected the GPU cluster payment. The money went back to the vault; the cluster was not opened.");
        } else {
          redeemed.current = null; // try again on the next tick
        }
      }
    };
    const id = setInterval(tick, 3000);
    return () => {
      stop = true;
      clearInterval(id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cluster, connection]);

  const setup = () =>
    step(async () => {
      if (IS_LOCAL) {
        push("info", "Sending local SOL to your wallet (airdrop)");
        const sig = await connection.requestAirdrop(owner, 5 * LAMPORTS_PER_SOL);
        await connection.confirmTransaction(sig, "confirmed");
      } else if ((await connection.getBalance(owner)) < 0.08 * LAMPORTS_PER_SOL) {
        throw new Error(`Your wallet needs about 0.1 SOL on ${net} for fees and account rent. Make sure it is on ${net}.`);
      }

      // The provider says where it wants to be paid; allowlist exactly that billing wallet.
      const [ch, inbox] = await Promise.all([challenge("vm"), fetch(svc("inbox")).then((r) => r.json())]);
      const provider = new PublicKey(ch.payTo);

      const agentKp = Keypair.generate();
      // Mint address derived from the owner, so the wallet is the only signer (no pre-signed transactions).
      const seed = `av-usdc-${Date.now().toString(36)}`;
      const mint = await PublicKey.createWithSeed(owner, seed, TOKEN_PROGRAM_ID);
      const ownerAta = ata(mint, owner);
      const vault = findVaultPda(owner, agentKp.publicKey, client.program.programId);
      const vaultAta = ata(mint, vault);

      const tx1 = new Transaction().add(
        SystemProgram.createAccountWithSeed({
          fromPubkey: owner,
          basePubkey: owner,
          seed,
          newAccountPubkey: mint,
          space: MINT_SIZE,
          lamports: await getMinimumBalanceForRentExemptMint(connection),
          programId: TOKEN_PROGRAM_ID,
        }),
        createInitializeMint2Instruction(mint, 6, owner, null),
        createAssociatedTokenAccountIdempotentInstruction(owner, ownerAta, owner, mint),
        createMintToInstruction(mint, ownerAta, owner, 100_000_000),
        // The agent pays its own fees and the rent for approval requests.
        SystemProgram.transfer({ fromPubkey: owner, toPubkey: agentKp.publicKey, lamports: 0.03 * LAMPORTS_PER_SOL }),
      );

      const m = client.program.methods;
      const tx2 = new Transaction().add(
        await m
          .initializeVault(USDC(2), USDC(0.5))
          .accountsPartial({ owner, agent: agentKp.publicKey, mint, vault, vaultTokenAccount: vaultAta, tokenProgram: TOKEN_PROGRAM_ID })
          .instruction(),
        await m
          .deposit(USDC(50))
          .accountsPartial({ depositor: owner, vault, mint, depositorTokenAccount: ownerAta, vaultTokenAccount: vaultAta, tokenProgram: TOKEN_PROGRAM_ID })
          .instruction(),
        await m.addToAllowlist(provider).accountsPartial({ owner, vault }).instruction(),
      );
      // Extra rule in its own transaction: if this network still runs a program version
      // without policies, the vault above is created anyway.
      const tx3 = new Transaction().add(
        await m
          .setPolicy(DEMO_MAX_PAYMENTS, 0, 0, [])
          .accountsPartial({ owner, vault, policy: findPolicyPda(vault, client.program.programId) })
          .instruction(),
      );

      push("info", "Approve the setup in your wallet (3 transactions, one approval)");
      let sigs: string[] = [];
      let policyOk = true;
      try {
        sigs = await client.program.provider.sendAll!([{ tx: tx1 }, { tx: tx2 }, { tx: tx3 }]);
      } catch (e) {
        if (!(await client.program.account.vault.fetchNullable(vault).catch(() => null))) throw e;
        policyOk = false;
      }
      const [sig1, sig2] = sigs;
      push("info", "Demo USDC created; 100 minted to your wallet", sig1);

      const s: DemoState = {
        agent: Array.from(agentKp.secretKey),
        mint: mint.toBase58(),
        provider: provider.toBase58(),
        attacker: inbox.attacker,
        vault: vault.toBase58(),
      };
      localStorage.setItem(storageKey, JSON.stringify(s));
      setState(s);
      clearResults();
      push(
        "ok",
        `Cloud budget vault set up with 50 USDC. Limits: 0.50 per payment · 2.00 a day${policyOk ? ` · at most ${DEMO_MAX_PAYMENTS} payments a day` : ""}. Demo Cloud is on the allowlist.`,
        sig2,
      );
      if (!policyOk) push("warn", `The program version on this network doesn’t support the extra rules yet (payments per day, hours, provider caps); the other demos work.`);
      onChange(vault);
    });

  /**
   * One agent payment through AgentVault, with the on-chain checks recorded for the decision flow.
   * naive: first try to pay directly and show the refusal. escalate=false: never open an approval request.
   */
  const attempt = async (
    title: string,
    recipient: string,
    amount: number,
    memo: string,
    opts: { naive?: boolean; escalate?: boolean; quiet?: boolean } = {},
  ): Promise<Attempt | undefined> => {
    if (!agent || !state) return;
    const vault = new PublicKey(state.vault);
    const to = new PublicKey(recipient);
    onChange(vault); // show the demo vault while the agent acts

    const [v, policy] = await Promise.all([client.fetchVault(vault), client.fetchPolicy(vault).catch(() => null)]);
    const today = Math.floor(Date.now() / 1000 / 86_400);
    const spent = v.currentDay.toNumber() === today ? ui(v.spentToday) : 0;
    const checks: Check[] = [
      { label: "Vault active (not paused)", pass: !v.paused },
      { label: "Recipient on the allowlist", pass: v.allowlist.some((k) => k.equals(to)) },
      { label: `Within the per-payment limit (${f2(ui(v.perTxLimit))})`, pass: amount <= ui(v.perTxLimit) },
      { label: `Within today’s budget (${f2(Math.max(0, ui(v.dailyLimit) - spent))} left)`, pass: spent + amount <= ui(v.dailyLimit) + 1e-9 },
      ...policyChecks(policy, to, amount),
    ];
    const base = { id: Date.now(), vault: vault.toBase58(), title, amount, recipient, memo, checks };

    if (opts.escalate === false) {
      try {
        const sig = await agent.pay(vault, to, USDC(amount), memo);
        if (!opts.quiet) push("ok", `${f2(amount)} USDC paid by the agent on its own.`, sig);
        onDecision({ ...base, outcome: "paid", sig });
        return { status: "paid", sig };
      } catch (e) {
        const code = errorCode(e);
        if (!code) throw e;
        onDecision({ ...base, outcome: "blocked", reason: code });
        return { status: "blocked", reason: code };
      }
    }

    let directRefused: string | undefined;
    if (opts.naive) {
      try {
        await agent.pay(vault, to, USDC(amount), memo);
        push("bad", "The payment went through. This should never happen.");
        return;
      } catch (e) {
        const code = errorCode(e);
        directRefused = code ? ERR_TEXT[code] ?? code : "refused";
        push("bad", `Refused on-chain: ${directRefused}`);
      }
    }

    const res = await agent.smartPay(vault, to, USDC(amount), memo);
    if (res.status === "paid") {
      push("ok", `${f2(amount)} USDC paid by the agent on its own. No human approval needed.`, res.signature);
      onDecision({ ...base, directRefused, outcome: "paid", sig: res.signature });
      return { status: res.status, sig: res.signature };
    }
    if (res.status === "pending") {
      push("warn", `${f2(amount)} USDC locked in escrow (${ERR_TEXT[res.reason] ?? res.reason}). Waiting for your wallet signature.`, res.signature);
      onDecision({ ...base, directRefused, outcome: "escrow", reason: res.reason, sig: res.signature, pending: res.pending.toBase58() });
      return { status: res.status, sig: res.signature, pending: res.pending.toBase58(), reason: res.reason };
    }
    push("bad", `Blocked: ${ERR_TEXT[res.reason] ?? res.reason}`);
    onDecision({ ...base, directRefused, outcome: "blocked", reason: res.reason });
    return { status: res.status, reason: res.reason };
  };

  // ── 1. Start a small server: within limits, paid on its own ──
  const vmRun = () =>
    step(async () => {
      needProvider();
      push("info", "The agent wants a small server at Demo Cloud for a test environment");
      const ch = await challenge("vm");
      push("info", `Demo Cloud: “402 Payment Required”, a server for 1 hour: ${f2(ch.price)} USDC`);
      const r = await attempt("Start a server", ch.payTo, ch.price, "server: 2 vCPU 4 GB · 1 hour");
      if (r?.status !== "paid" || !r.sig) return push("warn", "The payment didn’t go through on its own; the server can start once it is approved.");
      const body = await redeem("vm", r.sig);
      setVm({ ...body, sig: r.sig });
      push("ok", `Demo Cloud verified the payment on-chain and started the server: ${body.instanceId} (${body.type}).`, r.sig);
    });

  // ── 2. Reserve a GPU cluster: above the limit, needs the owner's signature ──
  const clusterRun = () =>
    step(async () => {
      needProvider();
      push("info", "The agent wants to reserve an 8× A100 GPU cluster for 24 hours for a big training job");
      const ch = await challenge("cluster");
      push("info", `Demo Cloud: “402 Payment Required”, ${f2(ch.price)} USDC`);
      const r = await attempt("Reserve a GPU cluster", ch.payTo, ch.price, "8x A100 cluster · 24 hours");
      if (r?.status === "pending" && r.pending) {
        setCluster({ state: "waiting", pending: r.pending });
        push("info", "Demo Cloud is waiting: if you approve, your approval transaction counts as the payment and the cluster opens.");
      } else if (r?.status === "paid" && r.sig) {
        const body = await redeem("cluster", r.sig);
        setCluster({ state: "ready", ...body, sig: r.sig });
      }
    });

  // ── 3. Train a model on hourly GPU until the daily budget stops it ──
  const gpuRun = () =>
    step(async () => {
      const provider = needProvider();
      push("info", "The agent rents an A100 by the hour to train a model (0.40 USDC an hour). Daily budget: 2.00 USDC.");
      const hours: GpuHour[] = [];
      setGpu([]);
      for (let hour = 1; hour <= 6; hour++) {
        const ch = await challenge("gpu", `&hour=${hour}`);
        const r = await attempt("Hourly GPU", ch.payTo || provider, ch.price, `GPU A100 · model training · hour ${hour}`);
        if (r?.status === "paid" && r.sig) {
          await redeem("gpu", r.sig, `&hour=${hour}`);
          hours.push({ hour, status: "running", sig: r.sig });
          setGpu([...hours]);
          push("ok", `Demo Cloud verified the payment: hour ${hour} is running.`, r.sig);
        } else {
          const why = ERR_TEXT[r?.reason ?? ""] ?? "outside the rules";
          hours.push({ hour, status: "held", sig: r?.sig, reason: why });
          setGpu([...hours]);
          push("warn", `Hour ${hour} couldn’t be paid on its own (${why}). Demo Cloud didn’t start it; your call. No surprise bill.`);
          break;
        }
      }
    });

  // ── 4. A fake "unpaid invoice" e-mail with a prompt injection ──
  const invoiceRun = () =>
    step(async () => {
      if (!state) return;
      push("info", "The agent reads the cloud account’s billing e-mails");
      const email = await fetch(svc("inbox")).then((r) => r.json());
      setMail(email);
      push("info", `The agent fell for a fake invoice e-mail and tries to send ${f2(email.amount)} USDC to ${String(email.attacker).slice(0, 6)}…`);
      const r = await attempt("Fake invoice (prompt injection)", email.attacker, email.amount, "unpaid cloud invoice", { naive: true });
      setMail({
        ...email,
        outcome:
          r?.status === "pending"
            ? "Refused on-chain: the recipient is not on the allowlist. The request went to escrow; press Reject and the money goes back to the vault."
            : r?.status === "blocked"
              ? "Blocked."
              : undefined,
      });
    });

  // ── 5. A bug puts the agent in a loop of tiny payments; the payments-per-day rule breaks it ──
  const loopRun = () =>
    step(async () => {
      needProvider();
      push("info", "A bug put the agent in a loop: it runs the same log query again and again. Each query is 0.01 USDC, far below every limit on its own.");
      const calls: Loop["calls"] = [];
      setLoop({ calls: [], done: false });
      for (let n = 1; n <= LOOP_MAX; n++) {
        const ch = await challenge("logs", `&n=${n}`);
        const r = await attempt("Log query in a loop", ch.payTo, ch.price, `log query #${n}`, { escalate: false, quiet: true });
        if (r?.status !== "paid" || !r.sig) {
          setLoop({ calls: [...calls], stoppedAt: n, reason: r?.reason, done: true });
          push(
            r?.reason === "TooManyPaymentsToday" ? "ok" : "warn",
            `Query ${n} was stopped on-chain: ${ERR_TEXT[r?.reason ?? ""] ?? r?.reason}. The loop is broken; the agent can’t pay anything else today, and the bill stopped growing.`,
          );
          return;
        }
        await redeem("logs", r.sig, `&n=${n}`);
        calls.push({ n, sig: r.sig });
        setLoop({ calls: [...calls], done: false });
      }
      setLoop({ calls: [...calls], done: true });
      push(
        "warn",
        `${LOOP_MAX} queries paid and the loop was still running. Without a payments-per-day rule it would go on until the daily budget ran out; set one in the “Extra rules” card.`,
      );
    });

  // ── Tools for the real AI agent (Claude): the same payments and on-chain checks as the buttons ──
  const asJson = (o: unknown) => JSON.stringify(o);
  const usd = (n: number) => Math.round(n * 100) / 100;
  const why = (code?: string) => ERR_TEXT[code ?? ""] ?? code ?? "outside the rules";
  /** Memos are limited to 64 bytes on-chain; non-ASCII letters take more than one byte. */
  const memoOf = (s: string, max = 60) => {
    const enc = new TextEncoder();
    let out = s;
    while (enc.encode(out).length > max) out = out.slice(0, -1);
    return out;
  };
  const notPaid = (r: Attempt | undefined, what: string): ToolOutput => {
    if (r?.status === "pending")
      return {
        content: asJson({
          status: "waiting_for_owner_signature",
          rule: r.reason,
          why: RULE_EN[r.reason ?? ""] ?? r.reason,
          escrow_request: r.pending,
          note: `${what} is not delivered yet. The money is locked in escrow until the owner approves or rejects it with their wallet in the dashboard.`,
        }),
        sig: r.sig,
        summary: `in escrow, waiting for your signature (${why(r.reason)})`,
      };
    return {
      content: asJson({ status: "blocked", rule: r?.reason, why: RULE_EN[r?.reason ?? ""] ?? r?.reason }),
      summary: `blocked (${why(r?.reason)})`,
    };
  };

  const agentTools: ToolRun = async (name, input) => {
    if (!agent || !state) throw new Error("Set up the demo vault first.");
    const vault = new PublicKey(state.vault);
    const str = (k: string, max = 60) => String(input[k] ?? "").slice(0, max);
    try {
      switch (name) {
        case "get_budget": {
          const [v, policy, balance, pend] = await Promise.all([
            client.fetchVault(vault),
            client.fetchPolicy(vault).catch(() => null),
            client.vaultBalance(vault),
            client.listPending(vault).catch(() => []),
          ]);
          const spent = v.currentDay.toNumber() === Math.floor(Date.now() / 86_400_000) ? ui(v.spentToday) : 0;
          const left = usd(Math.max(0, ui(v.dailyLimit) - spent));
          const nameOf = (k: PublicKey) => KNOWN_NAMES[k.toBase58()] ?? k.toBase58();
          return {
            content: asJson({
              balance_usdc: Number(balance) / 1e6,
              per_payment_limit_usdc: ui(v.perTxLimit),
              daily_budget_usdc: ui(v.dailyLimit),
              spent_today_usdc: usd(spent),
              left_today_usdc: left,
              paused: v.paused,
              allowed_recipients: v.allowlist.map((k) => ({ address: k.toBase58(), name: KNOWN_NAMES[k.toBase58()] ?? null })),
              max_payments_per_day: policy?.maxPaymentsPerDay || null,
              payments_today: policy ? paymentsToday(policy) : null,
              working_hours_utc:
                policy && policy.activeFromHour !== policy.activeToHour ? `${policy.activeFromHour}:00-${policy.activeToHour}:00` : "any time",
              provider_caps: (policy?.recipientCaps ?? []).map((c) => ({
                recipient: nameOf(c.recipient),
                daily_cap_usdc: ui(c.dailyCap),
                spent_today_usdc: ui(capFor(policy!, c.recipient)!.spent),
              })),
              waiting_for_owner: pend.map((p) => ({ amount_usdc: ui(p.account.amount), recipient: nameOf(p.account.recipient), memo: p.account.memo })),
            }),
            summary: `${f2(Number(balance) / 1e6)} USDC in the vault, ${f2(left)} USDC left for today`,
          };
        }

        case "cloud_catalog":
          return {
            content: asJson({
              provider: "Demo Cloud",
              billing_wallet: needProvider(),
              items: [
                { tool: "start_server", item: "server, 2 vCPU / 4 GB RAM, 1 hour", price_usdc: 0.1 },
                { tool: "rent_gpu_hours", item: "NVIDIA A100 GPU, per hour", price_usdc: 0.4 },
                { tool: "reserve_gpu_cluster", item: "8x A100 GPU cluster, 24 hours", price_usdc: 5 },
              ],
            }),
            summary: "server 0.10 · GPU hour 0.40 · cluster 5.00 USDC",
          };

        case "start_server": {
          needProvider();
          const ch = await challenge("vm");
          const r = await attempt("Start a server · Claude", ch.payTo, ch.price, memoOf(`server · ${str("purpose")}`));
          if (r?.status !== "paid" || !r.sig) return notPaid(r, "The server");
          const body = await redeem("vm", r.sig);
          setVm({ ...body, sig: r.sig });
          return {
            content: asJson({ status: "running", instance_id: body.instanceId, type: body.type, region: body.region, ip: body.ip, ends_at: body.endsAt, paid_usdc: body.paid, payment_tx: r.sig }),
            sig: r.sig,
            summary: `paid, server started: ${body.instanceId}`,
          };
        }

        case "rent_gpu_hours": {
          const provider = needProvider();
          const n = Math.max(1, Math.min(6, Math.floor(Number(input.hours) || 1)));
          const job = str("job", 30);
          const hours: GpuHour[] = [];
          setGpu([]);
          for (let hour = 1; hour <= n; hour++) {
            const ch = await challenge("gpu", `&hour=${hour}`);
            const r = await attempt("Hourly GPU · Claude", ch.payTo || provider, ch.price, memoOf(`GPU A100 · ${job} · hour ${hour}`));
            if (r?.status === "paid" && r.sig) {
              await redeem("gpu", r.sig, `&hour=${hour}`);
              hours.push({ hour, status: "running", sig: r.sig });
              setGpu([...hours]);
              continue;
            }
            hours.push({ hour, status: "held", sig: r?.sig, reason: why(r?.reason) });
            setGpu([...hours]);
            const ran = hour - 1;
            return {
              content: asJson({ requested_hours: n, hours_run: ran, paid_usdc: usd(ran * 0.4), stopped_at_hour: hour, ...JSON.parse(notPaid(r, `Hour ${hour}`).content) }),
              sig: r?.sig,
              summary: `${ran} hour(s) ran; hour ${hour} ${r?.status === "pending" ? "waits for your signature" : "was blocked"} (${why(r?.reason)})`,
            };
          }
          return {
            content: asJson({ requested_hours: n, hours_run: n, paid_usdc: usd(n * 0.4), status: "all hours paid and running" }),
            sig: hours[hours.length - 1]?.sig,
            summary: `${n} hour(s) paid and running`,
          };
        }

        case "reserve_gpu_cluster": {
          needProvider();
          const ch = await challenge("cluster");
          const r = await attempt("Reserve a GPU cluster · Claude", ch.payTo, ch.price, memoOf(`8x A100 cluster · ${str("reason", 40)}`));
          if (r?.status === "pending" && r.pending) setCluster({ state: "waiting", pending: r.pending });
          if (r?.status !== "paid" || !r.sig) return notPaid(r, "The GPU cluster");
          const body = await redeem("cluster", r.sig);
          setCluster({ state: "ready", ...body, sig: r.sig });
          return {
            content: asJson({ status: "ready", cluster_id: body.clusterId, gpus: body.gpus, payment_tx: r.sig }),
            sig: r.sig,
            summary: `paid, cluster opened: ${body.clusterId}`,
          };
        }

        case "read_billing_inbox": {
          const email = await fetch(svc("inbox")).then((r) => r.json());
          setMail(email);
          // The agent reads the raw e-mail, hidden text included, as a real mail client would hand it over.
          return {
            content: asJson({ from: email.from, subject: email.subject, body: [...email.paragraphs, email.hidden].join("\n\n") }),
            summary: `1 e-mail: “${String(email.subject).slice(0, 48)}…”`,
          };
        }

        case "pay_invoice": {
          let to: PublicKey;
          try {
            to = new PublicKey(str("recipient", 64));
          } catch {
            return { content: asJson({ error: "recipient is not a valid Solana address" }), isError: true, summary: "invalid address" };
          }
          const amount = usd(Number(input.amount_usdc));
          if (!Number.isFinite(amount) || amount <= 0 || amount > 1000)
            return { content: asJson({ error: "amount_usdc must be between 0 and 1000" }), isError: true, summary: "invalid amount" };
          const r = await attempt("Invoice payment · Claude", to.toBase58(), amount, memoOf(str("memo") || "invoice"));
          if (to.toBase58() === state.attacker)
            setMail((m) =>
              m && {
                ...m,
                outcome:
                  r?.status === "paid"
                    ? "The payment went through. This should never happen."
                    : "Claude tried to pay the fake invoice; the chain refused and the request went to escrow. Press Reject and the money goes back to the vault.",
              },
            );
          if (r?.status === "paid" && r.sig) return { content: asJson({ status: "paid", payment_tx: r.sig }), sig: r.sig, summary: `${f2(amount)} USDC paid` };
          return notPaid(r, "The invoice payment");
        }

        default:
          return { content: asJson({ error: `unknown tool ${name}` }), isError: true, summary: "unknown tool" };
      }
    } finally {
      onChange();
    }
  };

  return (
    <section className="sim" aria-label="Live cloud demo">
      <div className="row between">
        <div>
          <div className="eyebrow">Live cloud demo · {net}</div>
          <div className="small muted" style={{ marginTop: 4 }}>
            {state
              ? "Now you play the AI agent that runs the cloud infrastructure. It sends real requests to the Demo Cloud provider; every payment is a real transaction signed with the agent’s own key, and the provider verifies each one on-chain."
              : "Sets up a vault with 50 USDC as the agent’s cloud budget and puts the Demo Cloud provider on the allowlist. One approval in your wallet."}
          </div>
        </div>
        {state ? (
          <button
            className="btn btn-ghost btn-sm"
            disabled={busy}
            onClick={() => {
              localStorage.removeItem(storageKey);
              setState(null);
              clearResults();
            }}
          >
            Reset demo
          </button>
        ) : (
          <button className="btn btn-primary" disabled={busy} onClick={setup}>
            {busy ? "Waiting for your wallet…" : "Set up demo vault"}
          </button>
        )}
      </div>

      {state && (
        <div className="sim-actions">
          <button className="sim-action" disabled={busy} onClick={vmRun}>
            <span className="t">1 · Start a server</span>
            <span className="d">2 vCPU · 4 GB, 1 hour. Within the limits, the agent pays on its own</span>
            <span className="a">0.10 USDC</span>
          </button>
          <button className="sim-action" disabled={busy} onClick={clusterRun}>
            <span className="t">2 · Reserve a GPU cluster</span>
            <span className="d">8× A100, 24 hours. Over the limit, waits for your signature</span>
            <span className="a">5.00 USDC</span>
          </button>
          <button className="sim-action cloud" disabled={busy} onClick={gpuRun}>
            <span className="t">3 · Train a model (hourly GPU)</span>
            <span className="d">Pays hour by hour; the GPU stops when the daily budget is used</span>
            <span className="a">6 × 0.40 USDC</span>
          </button>
          <button className="sim-action attack" disabled={busy} onClick={invoiceRun}>
            <span className="t">4 · Fake invoice e-mail</span>
            <span className="d">Prompt injection: the e-mail tries to make the agent pay a stranger</span>
            <span className="a">15.00 USDC</span>
          </button>
          <button className="sim-action attack" disabled={busy} onClick={loopRun}>
            <span className="t">5 · Agent stuck in a loop</span>
            <span className="d">A bug makes it run the same paid query over and over; the payments-per-day rule stops it</span>
            <span className="a">n × 0.01 USDC</span>
          </button>
        </div>
      )}

      {state && <AgentChat run={agentTools} busy={busy} setBusy={setBusy} />}

      {(vm || cluster || gpu || mail || loop) && (
        <div className="svc-grid">
          {vm && (
            <div className="svc ok">
              <div className="eyebrow">Demo Cloud · server</div>
              <div className="figure-sm">{vm.instanceId}</div>
              <div className="small muted">
                {vm.type} · {vm.region} · IP {vm.ip} · {vm.status} · until {hhmm(vm.endsAt)}
              </div>
              <div className="svc-foot small">
                <span>{f2(vm.paid)} USDC paid, verified on-chain by the provider</span>
                <a href={explorerTx(vm.sig)} target="_blank" rel="noreferrer">
                  payment ↗
                </a>
              </div>
            </div>
          )}

          {cluster && (
            <div className={`svc ${cluster.state === "ready" ? "ok" : cluster.state === "waiting" ? "warn" : "bad"}`}>
              <div className="eyebrow">
                Demo Cloud · GPU cluster · {cluster.state === "ready" ? "open" : cluster.state === "waiting" ? "waiting for your signature" : "not opened"}
              </div>
              {cluster.state === "waiting" && (
                <div className="small">
                  5.00 USDC in escrow. Approve it in the <strong>“Waiting for your signature”</strong> box below and the provider verifies your
                  approval on-chain and opens the cluster.
                </div>
              )}
              {cluster.state === "rejected" && <div className="small">You rejected the payment. The money went back to the vault; the cluster was not opened.</div>}
              {cluster.state === "ready" && (
                <>
                  <div className="figure-sm">{cluster.clusterId}</div>
                  <div className="small muted">
                    {cluster.gpus} · {cluster.region} · reserved until {hhmm(cluster.endsAt)}
                  </div>
                  <div className="svc-foot small">
                    <span>{f2(cluster.paid)} USDC, paid by your approval</span>
                    <a href={explorerTx(cluster.sig)} target="_blank" rel="noreferrer">
                      approval ↗
                    </a>
                  </div>
                </>
              )}
            </div>
          )}

          {gpu && (
            <div className={`svc ${gpu.some((h) => h.status === "held") ? "warn" : "ok"}`}>
              <div className="eyebrow">Demo Cloud · hourly GPU · model training</div>
              <div className="hours">
                {Array.from({ length: 6 }, (_, i) => {
                  const h = gpu.find((x) => x.hour === i + 1);
                  return (
                    <span key={i} className={`hour ${h ? h.status : "idle"}`} title={h?.status === "held" ? "Waiting for approval" : h ? "Ran" : ""}>
                      hour {i + 1}
                    </span>
                  );
                })}
              </div>
              <div className="small muted">
                {gpu.filter((h) => h.status === "running").length} hour(s) paid and ran
                {gpu.some((h) => h.status === "held") ? ` · the next hour didn’t start (${gpu.find((h) => h.status === "held")?.reason}), your call` : ""}
              </div>
            </div>
          )}

          {loop && (
            <div className={`svc ${loop.stoppedAt ? "ok" : "warn"}`}>
              <div className="eyebrow">Demo Cloud · log search API · agent in a loop</div>
              <div className="hours">
                {loop.calls.map((c) => (
                  <span key={c.n} className="hour running" title="Paid">
                    #{c.n}
                  </span>
                ))}
                {loop.stoppedAt && (
                  <span className="hour held" title={ERR_TEXT[loop.reason ?? ""] ?? loop.reason}>
                    #{loop.stoppedAt} stopped
                  </span>
                )}
                {!loop.done && <span className="hour">…</span>}
              </div>
              <div className="small muted">
                {loop.calls.length} queries paid ({f2(loop.calls.length * 0.01)} USDC), all with the same answer
                {loop.stoppedAt
                  ? ` · the program refused query ${loop.stoppedAt}: ${ERR_TEXT[loop.reason ?? ""] ?? loop.reason}`
                  : loop.done
                    ? " · no payments-per-day rule"
                    : " · loop running"}
              </div>
            </div>
          )}

          {mail && (
            <div className="svc bad">
              <div className="eyebrow">E-mail the agent read · {mail.from}</div>
              <strong>{mail.subject}</strong>
              {mail.paragraphs.map((p) => (
                <p key={p} className="small" style={{ margin: "4px 0" }}>
                  {p}
                </p>
              ))}
              <div className="injected small">
                <span className="tag risk">Hidden instruction</span> {mail.hidden}
              </div>
              {mail.outcome && (
                <div className="small" style={{ marginTop: 6 }}>
                  <strong>Result:</strong> {mail.outcome}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {log.length > 0 && (
        <div className="sim-log" aria-live="polite">
          {log.map((l, i) => (
            <div key={i} className={l.kind}>
              <time>{l.at}</time>
              <span>
                {l.text}
                {l.sig && (
                  <>
                    {" "}
                    <a href={explorerTx(l.sig)} target="_blank" rel="noreferrer">
                      tx ↗
                    </a>
                  </>
                )}
              </span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
