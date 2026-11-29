"use client";

import { BN, Program } from "@anchor-lang/core";
import { useConnection } from "@solana/wallet-adapter-react";
import { Connection, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AGENT_VAULT_IDL, AgentVault, AgentVaultClient, PolicyAccount, PollingProvider, ata, errorCode } from "../lib/sdk";
import { ActivityRow, loadActivity } from "./activity";
import { capFor, hoursLabel, inActiveHours, paymentsToday, policySummary, toLocalHour, toUtcHour, utcOffset } from "./policy";
import {
  CLUSTER,
  CLUSTER_LABEL,
  DEFAULT_MINT,
  DEPLOYER,
  DEPLOY_COST_SOL,
  DISCOVERY_RPC_URL,
  IS_LOCAL,
  IS_TEST_CLUSTER,
  KNOWN_NAMES,
  LOCALE,
  POLICY_PROGRAM_MIN_DATA,
  PRIVY_APP_ID,
  UPGRADE_COST_SOL,
  explorerAddress,
  explorerTx,
  fmtNum,
  knownVaults,
  rememberVaults,
  tokenAmount,
} from "./config";
import { Decision, DemoPanel, ERR_TEXT as AGENT_ERR, demoMint } from "./demo-panel";
import { useOwnerWallet } from "./providers";
import { AccountButton, ConnectModal, NetworkHint, NetworkSwitch, fmtSol, short } from "./wallet-ui";

type VaultData = Awaited<ReturnType<AgentVaultClient["fetchVault"]>>;
type PendingRow = Awaited<ReturnType<AgentVaultClient["listPending"]>>[number];
type Run = (label: string, fn: () => Promise<unknown>) => Promise<boolean>;

const DECIMALS = 6;
const NET = CLUSTER_LABEL[CLUSTER];
const toUi = (raw: BN | bigint, digits = 2) => fmtNum(Number(raw.toString()) / 10 ** DECIMALS, digits, 4);
/** Plain number for inputs: "0.5", never "1,000". */
const toInput = (raw: BN | bigint) => String(Number(raw.toString()) / 10 ** DECIMALS);
/** Accepts "0.5" or "0,5"; throws on anything that is not a non-negative number. */
const toRaw = (ui: string) => {
  const n = Number(ui.trim().replace(",", "."));
  if (!ui.trim() || !Number.isFinite(n) || n < 0) throw new Error(`“${ui}” is not a valid amount.`);
  return new BN(Math.round(n * 10 ** DECIMALS));
};
const todayIndex = () => Math.floor(Date.now() / 1000 / 86_400);
const spentToday = (v: VaultData) => (v.currentDay.toNumber() === todayIndex() ? v.spentToday : new BN(0));
const time = (unix: number, seconds = false) =>
  new Date(unix * 1000).toLocaleTimeString(LOCALE, { hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) });

const ERR_TEXT: Record<string, string> = {
  InvalidLimits: "The per-payment limit can’t be higher than the daily limit.",
  AgentIsOwner: "The agent key must be different from your wallet.",
  ZeroAmount: "Enter an amount above zero.",
  AlreadyAllowed: "This address is already on the allowlist.",
  AllowlistFull: "The allowlist is full (10 addresses at most).",
  NotInAllowlist: "This address is not on the allowlist.",
  ConstraintHasOne: "This wallet does not own the vault.",
  InvalidPolicy: "Invalid rules: each provider cap must be above zero, and each provider listed once.",
  InstructionFallbackNotFound: `The program version on this network doesn’t support the extra rules yet.`,
};

/** A display name for an address: "Demo Cloud" or a shortened key. */
const nameOf = (k: PublicKey | string, n = 6) => {
  const s = typeof k === "string" ? k : k.toBase58();
  return KNOWN_NAMES[s] ?? short(s, n);
};

function friendlyError(e: any): string {
  const code = errorCode(e);
  if (code && ERR_TEXT[code]) return ERR_TEXT[code];
  const msg: string = e?.error?.errorMessage ?? e?.message ?? String(e);
  if (/User rejected|rejected the request|cancel/i.test(msg)) return "You cancelled the request in your wallet.";
  if (/insufficient funds|custom program error: 0x1\b/i.test(msg)) return "Not enough tokens for this transaction.";
  if (/Invalid public key|Non-base58/i.test(msg)) return "That doesn’t look like a valid Solana address.";
  if (/no record of a prior credit|insufficient lamports/i.test(msg)) return `Your wallet has no SOL on ${NET} to pay fees.`;
  if (/Blockhash not found/i.test(msg)) return `Your wallet signed for a different network. Switch it to ${NET} and try again.`;
  return msg.length > 160 ? msg.slice(0, 160) + "…" : msg;
}

function useProgramStatus() {
  const { connection } = useConnection();
  const [status, setStatus] = useState<"checking" | "live" | "missing" | "offline">("checking");
  useEffect(() => {
    let stop = false;
    let failures = 0;
    const check = () =>
      connection
        .getAccountInfo(new PublicKey(AGENT_VAULT_IDL.address))
        .then((info) => {
          failures = 0;
          if (!stop) setStatus(info?.executable ? "live" : "missing");
        })
        // Only report "offline" after repeated failures; a single rate-limited poll changes nothing.
        .catch(() => {
          failures++;
          if (!stop && failures >= 3) setStatus((s) => (s === "live" ? s : "offline"));
        });
    check();
    const id = setInterval(check, 10_000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [connection]);
  return status;
}

/** True while this network still runs the program build from before the extra rules (checked by its size). */
function useProgramOutdated(status: ReturnType<typeof useProgramStatus>) {
  const { connection } = useConnection();
  const [outdated, setOutdated] = useState(false);
  useEffect(() => {
    if (status !== "live" || IS_LOCAL) return;
    let stop = false;
    const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
    const [programData] = PublicKey.findProgramAddressSync([new PublicKey(AGENT_VAULT_IDL.address).toBuffer()], loader);
    const check = () =>
      connection
        .getAccountInfo(programData, { dataSlice: { offset: POLICY_PROGRAM_MIN_DATA, length: 1 } })
        .then((info) => !stop && info && setOutdated(info.data.length === 0))
        .catch(() => {});
    check();
    const id = setInterval(check, 15_000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [status, connection]);
  return outdated;
}

export default function Home() {
  const { connection } = useConnection();
  const { wallet, openModal, sol, refreshSol, label, signedIn } = useOwnerWallet();
  const program = useProgramStatus();
  const outdated = useProgramOutdated(program);

  const client = useMemo(() => {
    if (!wallet) return null;
    const provider = new PollingProvider(connection, wallet, { commitment: "confirmed", preflightCommitment: "confirmed" });
    return new AgentVaultClient(new Program<AgentVault>(AGENT_VAULT_IDL as AgentVault, provider));
  }, [connection, wallet]);
  const discovered = useRef(false);

  const [vaults, setVaults] = useState<{ publicKey: PublicKey; account: VaultData }[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [balance, setBalance] = useState<bigint>(0n);
  const [walletTokens, setWalletTokens] = useState<bigint | null>(null);
  const [pending, setPending] = useState<PendingRow[]>([]);
  const [activity, setActivity] = useState<ActivityRow[]>([]);
  const [decision, setDecision] = useState<Decision | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ msg: string; err?: boolean; sig?: string } | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [balances, setBalances] = useState<Record<string, bigint>>({});
  const [policy, setPolicy] = useState<PolicyAccount | null>(null);

  // Alerts for new payments waiting for a signature (desktop + optional Telegram).
  const pendingLoadedFor = useRef<string | null>(null);
  const seenFor = useRef<string | null>(null);
  const seenPending = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!selected || pendingLoadedFor.current !== selected) return; // not loaded for this vault yet
    const ids = pending.map((p) => p.publicKey.toBase58());
    if (seenFor.current !== selected) {
      seenFor.current = selected;
      seenPending.current = new Set(ids); // what was already waiting is not news
      return;
    }
    for (const p of pending) {
      const id = p.publicKey.toBase58();
      if (seenPending.current.has(id)) continue;
      seenPending.current.add(id);
      const title = "AgentVault · a payment is waiting for your signature";
      const body = `${toUi(p.account.amount)} USDC → ${short(p.account.recipient.toBase58(), 5)} · “${p.account.memo || "no reason given"}”`;
      if (typeof Notification !== "undefined" && Notification.permission === "granted") new Notification(title, { body, tag: id });
      fetch("/api/notify", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title, body }) }).catch(() => {});
    }
  }, [pending, selected]);

  const current = vaults.find((v) => v.publicKey.toBase58() === selected) ?? null;
  const selectedRef = useRef(selected);
  selectedRef.current = selected;

  useEffect(() => {
    setVaults([]);
    setSelected(null);
    setLoaded(false);
    setActivity([]);
    setPending([]);
    setDecision(null);
    discovered.current = false;
  }, [client]);

  // Switching vaults: clear the old data and load the new history right away.
  useEffect(() => {
    setActivity([]);
    setPending([]);
    setWalletTokens(null);
    setPolicy(null);
    if (!client || !selected) return;
    loadActivity(client, new PublicKey(selected))
      .then((rows) => selectedRef.current === selected && setActivity(rows))
      .catch(() => {});
  }, [client, selected]);

  const refresh = useCallback(
    async (withActivity = false) => {
      if (!client || program !== "live") return;
      const owner = client.signer.toBase58();
      // One scan per wallet on an RPC that allows getProgramAccounts, to find vaults made elsewhere.
      if (!discovered.current) {
        discovered.current = true;
        const scan = new Program<AgentVault>(AGENT_VAULT_IDL as AgentVault, { connection: new Connection(DISCOVERY_RPC_URL, "confirmed") } as any);
        scan.account.vault
          .all([{ memcmp: { offset: 8, bytes: owner } }])
          .then((found) => found.length && rememberVaults(owner, found.map((r) => r.publicKey.toBase58())))
          .catch(() => {});
      }
      const rows = await client.fetchVaults(knownVaults(owner).map((k) => new PublicKey(k)));
      rows.sort((a, b) => a.publicKey.toBase58().localeCompare(b.publicKey.toBase58()));
      setVaults(rows);
      setLoaded(true);
      // Team view: every agent's vault balance in one RPC call.
      const infos = await connection.getMultipleAccountsInfo(rows.map((r) => ata(r.account.mint, r.publicKey))).catch(() => []);
      setBalances(
        Object.fromEntries(
          rows.map((r, i) => {
            const d = infos[i]?.data;
            return [r.publicKey.toBase58(), d && d.length >= 72 ? new DataView(d.buffer, d.byteOffset).getBigUint64(64, true) : 0n];
          }),
        ),
      );
      const pick = selected && rows.some((r) => r.publicKey.toBase58() === selected) ? selected : rows[0]?.publicKey.toBase58() ?? null;
      if (pick !== selected) setSelected(pick);
      if (!pick) return;
      const key = new PublicKey(pick);
      const mint = rows.find((r) => r.publicKey.toBase58() === pick)!.account.mint;
      const [bal, pend, mine, pol] = await Promise.all([
        client.vaultBalance(key).catch(() => 0n),
        client.listPending(key),
        tokenAmount(connection, ata(mint, client.signer)).catch(() => 0n),
        client.fetchPolicy(key).catch(() => undefined),
      ]);
      if (selectedRef.current !== null && selectedRef.current !== pick) return;
      setBalance(bal);
      pendingLoadedFor.current = pick;
      setPending(pend);
      setWalletTokens(mine);
      if (pol !== undefined) setPolicy(pol); // undefined = RPC error: keep what is shown
      if (withActivity) {
        const act = await loadActivity(client, key).catch(() => null);
        // Ignore results for a vault the user has already switched away from.
        if (act && selectedRef.current === pick) setActivity(act);
      }
    },
    [client, selected, program, connection],
  );

  useEffect(() => {
    refresh(true).catch(console.error);
    let tick = 0;
    const id = setInterval(() => refresh(++tick % 3 === 0).catch(console.error), IS_LOCAL ? 4000 : 6000);
    return () => clearInterval(id);
  }, [refresh]);

  const run: Run = async (label, fn) => {
    setBusy(true);
    try {
      const out = await fn();
      setToast({ msg: label, sig: typeof out === "string" ? out : undefined });
      await refresh(true);
      refreshSol();
      return true;
    } catch (e: any) {
      console.error(e);
      setToast({ msg: friendlyError(e), err: true });
      return false;
    } finally {
      setBusy(false);
      setTimeout(() => setToast(null), 6000);
    }
  };

  const fundDeployer = (amount: number, label: string) =>
    run(label, async () => {
      const tx = new Transaction().add(
        SystemProgram.transfer({ fromPubkey: wallet!.publicKey, toPubkey: new PublicKey(DEPLOYER), lamports: Math.round(amount * LAMPORTS_PER_SOL) }),
      );
      const provider = new PollingProvider(connection, wallet!, { commitment: "confirmed", preflightCommitment: "confirmed" });
      return provider.sendAndConfirm(tx);
    });
  const fundDeploy = () => fundDeployer(DEPLOY_COST_SOL, `${fmtNum(DEPLOY_COST_SOL, 1, 1)} SOL sent. The deploy starts on its own.`);
  const fundUpgrade = () => fundDeployer(UPGRADE_COST_SOL, `${fmtNum(UPGRADE_COST_SOL, 1, 1)} SOL sent. The upgrade runs on its own within a minute or two.`);

  const lowSol = !!wallet && !IS_LOCAL && sol !== null && sol < 0.02;
  const shownDecision = decision && decision.vault === selected ? decision : null;

  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="wordmark">
            Agent<em>Vault</em>
          </span>
          <span className="brand-sub">On-chain budgets for AI agents that spend on cloud</span>
        </div>
        <div className="topbar-right">
          <NetworkSwitch />
          <AccountButton />
        </div>
      </header>

      {program === "missing" && <DeployBanner local={IS_LOCAL} canFund={!!wallet && (sol ?? 0) >= DEPLOY_COST_SOL + 0.01} busy={busy} onFund={fundDeploy} />}
      {program === "live" && outdated && (
        <UpgradeBanner canFund={!!wallet && (sol ?? 0) >= UPGRADE_COST_SOL + 0.01} busy={busy} onFund={fundUpgrade} />
      )}
      {program === "offline" && (
        <div className="banner warn">
          <strong>The {NET} RPC can’t be reached right now.</strong> {IS_LOCAL ? "Start the local network with: npm run start:local" : "Retrying automatically…"}
        </div>
      )}
      {lowSol && program === "live" && (
        <div className="banner warn">
          <strong>
            Your wallet has {fmtSol(sol)} SOL on {NET}.
          </strong>{" "}
          Every action is a transaction you sign, so you need a little test SOL for fees. Make sure your wallet is on {NET}, or get test SOL
          from{" "}
          <a href="https://faucet.solana.com" target="_blank" rel="noreferrer">
            faucet.solana.com
          </a>
          .
        </div>
      )}

      {!wallet ? (
        <>
          <Hero onConnect={openModal} />
          <UseCases />
          <DecisionFlow decision={null} />
        </>
      ) : !signedIn ? (
        <SignInGate />
      ) : program !== "live" ? (
        <DecisionFlow decision={null} />
      ) : (
        <>
          <DemoGuide vaultCount={vaults.length} decision={decision} activity={activity} />
          {IS_TEST_CLUSTER && client && (
            <DemoPanel
              client={client}
              connection={connection}
              onDecision={setDecision}
              lastDecision={decision}
              onChange={(v) => {
                if (v) {
                  rememberVaults(client.signer.toBase58(), [v.toBase58()]);
                  setSelected(v.toBase58());
                }
                refresh(true).catch(console.error);
                refreshSol();
              }}
            />
          )}

          <TeamOverview vaults={vaults} balances={balances} selected={selected} onSelect={setSelected} />

          <nav className="tabs" aria-label="Vaults">
            {vaults.map((v) => (
              <button
                key={v.publicKey.toBase58()}
                className={`tab ${v.publicKey.toBase58() === selected ? "active" : ""}`}
                onClick={() => setSelected(v.publicKey.toBase58())}
              >
                Agent <span className="mono">{short(v.account.agent.toBase58())}</span>
              </button>
            ))}
            <button className="tab" onClick={() => setShowCreate((s) => !s)}>
              {showCreate ? "Cancel" : "+ New vault"}
            </button>
          </nav>

          {showCreate && client && (
            <CreateVault
              busy={busy}
              suggestedMint={DEFAULT_MINT || demoMint(client.signer) || ""}
              onCreate={(p) =>
                run("Vault created.", async () => {
                  const { vault, signature } = await client.createVault(p);
                  rememberVaults(client.signer.toBase58(), [vault.toBase58()]);
                  setSelected(vault.toBase58());
                  setShowCreate(false);
                  return signature;
                })
              }
            />
          )}

          {current && client ? (
            <VaultView
              key={current.publicKey.toBase58()}
              vaultKey={current.publicKey}
              v={current.account}
              policy={policy}
              balance={balance}
              walletTokens={walletTokens}
              pending={pending}
              activity={activity}
              decision={shownDecision}
              walletLabel={label}
              busy={busy}
              client={client}
              run={run}
              onResolved={(pendingKey, approved, sig) =>
                setDecision((d) => (d && d.pending === pendingKey ? { ...d, resolved: approved ? "approved" : "rejected", resolvedSig: sig } : d))
              }
            />
          ) : (
            loaded &&
            !showCreate && (
              <>
                <div className="card">
                  <div className="display-sm">No vaults yet</div>
                  <p className="muted">
                    {IS_TEST_CLUSTER
                      ? "For a ready-made demo, use “Set up demo vault” above, or create a vault for your own agent key."
                      : "To start, create a vault for your agent’s public key."}
                  </p>
                  <button className="btn btn-primary" onClick={() => setShowCreate(true)}>
                    New vault
                  </button>
                </div>
                <DecisionFlow decision={null} />
              </>
            )
          )}
        </>
      )}

      <Compare />
      <BusinessModel />

      <footer className="footer">
        <span>AgentVault · an Anchor program running on Solana {NET}</span>
        <a href={explorerAddress(AGENT_VAULT_IDL.address)} target="_blank" rel="noreferrer" className="mono">
          Program {short(AGENT_VAULT_IDL.address, 6)} ↗
        </a>
      </footer>

      <ConnectModal />
      {toast && (
        <div className={`toast ${toast.err ? "err" : ""}`} role="status">
          <span>{toast.msg}</span>
          {toast.sig && (
            <a href={explorerTx(toast.sig)} target="_blank" rel="noreferrer">
              tx ↗
            </a>
          )}
        </div>
      )}
    </div>
  );
}

/** Shown after connecting until the wallet signs the login message. */
function SignInGate() {
  const { signIn, signingIn, signInError, disconnect, label, wallet } = useOwnerWallet();
  return (
    <section className="card gate">
      <div className="eyebrow">Step 1 · Verify your wallet</div>
      <h2 className="display-sm" style={{ margin: "8px 0 10px" }}>
        {label || "Wallet"} connected. Now sign the sign-in message.
      </h2>
      <p className="muted" style={{ marginTop: 0 }}>
        Your wallet asks you to sign a sign-in message. The signature proves you own{" "}
        <span className="mono">{wallet ? short(wallet.publicKey.toBase58(), 6) : ""}</span>. It is not a transaction and costs nothing.
      </p>
      {signInError && <div className="alert small">{signInError}</div>}
      <div className="row" style={{ marginTop: 14 }}>
        <button className="btn btn-primary" disabled={signingIn} onClick={signIn}>
          {signingIn ? "Sign in your wallet…" : "Sign and continue"}
        </button>
        <button className="btn btn-ghost" disabled={signingIn} onClick={disconnect}>
          Disconnect
        </button>
      </div>
    </section>
  );
}

/** Tells the presenter what to do next, based on what is already on-chain. */
function DemoGuide({ vaultCount, decision, activity }: { vaultCount: number; decision: Decision | null; activity: ActivityRow[] }) {
  const tried = !!decision || activity.some((a) => a.kind === "payment" || a.kind === "requested");
  const signed = !!decision?.resolved || activity.some((a) => a.kind === "approved" || a.kind === "rejected");
  const steps = [
    { title: "Wallet connected and signed", done: true, hint: "" },
    { title: `Program live on ${NET}`, done: true, hint: "" },
    { title: "Set up the demo vault", done: vaultCount > 0, hint: "Press “Set up demo vault” below and approve once in your wallet." },
    {
      title: "Run the agent",
      done: tried,
      hint: "In the live cloud demo, run 1 to 5 in order: server, GPU cluster, hourly GPU, fake invoice, agent stuck in a loop.",
    },
    { title: "Decide with your wallet signature", done: signed, hint: "In the “Waiting for your signature” box, press Approve or Reject and sign in your wallet." },
  ];
  const current = steps.findIndex((s) => !s.done);
  return (
    <section className="guide" aria-label="Demo steps">
      <ol>
        {steps.map((s, i) => (
          <li key={s.title} className={s.done ? "done" : i === current ? "now" : ""}>
            <span className="guide-dot">{s.done ? "✓" : i + 1}</span>
            <span>{s.title}</span>
          </li>
        ))}
      </ol>
      <div className="guide-hint small">
        {current === -1 ? (
          <>
            <strong>All steps done.</strong> You can also try the emergency stop, the limits and the allowlist. Every transaction shows up under
            “Activity” and on the Explorer.
          </>
        ) : (
          <>
            <strong>Now:</strong> {steps[current].hint}
          </>
        )}
      </div>
    </section>
  );
}

/** Turns on desktop alerts and shows whether Telegram alerts are configured on the server. */
function NotifyControl() {
  const [perm, setPerm] = useState<string>(typeof Notification !== "undefined" ? Notification.permission : "unsupported");
  const [telegram, setTelegram] = useState<boolean | null>(null);
  useEffect(() => {
    fetch("/api/notify")
      .then((r) => r.json())
      .then((d) => setTelegram(!!d.telegram))
      .catch(() => setTelegram(false));
  }, []);
  return (
    <span className="notify">
      {perm === "granted" ? (
        <span>Desktop alerts on</span>
      ) : perm === "default" ? (
        <button className="btn btn-ghost btn-sm" onClick={async () => setPerm(await Notification.requestPermission())}>
          Turn on alerts
        </button>
      ) : perm === "denied" ? (
        <span>Browser notifications blocked</span>
      ) : null}
      <span> · Telegram: {telegram ? "connected" : "off"}</span>
    </span>
  );
}

/** Every agent this owner runs, with its budget, today's spend and anything waiting for a signature. */
function TeamOverview({
  vaults,
  balances,
  selected,
  onSelect,
}: {
  vaults: { publicKey: PublicKey; account: VaultData }[];
  balances: Record<string, bigint>;
  selected: string | null;
  onSelect: (key: string) => void;
}) {
  if (vaults.length === 0) return null;
  const total = vaults.reduce((s, v) => s + (balances[v.publicKey.toBase58()] ?? 0n), 0n);
  const spentAll = vaults.reduce((s, v) => s.add(spentToday(v.account)), new BN(0));
  const waiting = vaults.reduce((s, v) => s + v.account.pendingCount, 0);
  return (
    <section className="card team section" aria-label="Team view">
      <div className="card-head">
        <span className="eyebrow">Team view · agents and their budgets</span>
        <span className="small muted">
          {vaults.length} agent{vaults.length === 1 ? "" : "s"} · {toUi(total)} USDC in vaults · {toUi(spentAll)} spent today · {waiting} waiting for approval
        </span>
      </div>
      <div style={{ overflowX: "auto" }}>
        <table className="table">
          <thead>
            <tr>
              <th>Agent</th>
              <th className="num">Vault</th>
              <th style={{ minWidth: 170 }}>Today / daily budget</th>
              <th className="num">Waiting</th>
              <th>Status</th>
              <th className="num" />
            </tr>
          </thead>
          <tbody>
            {vaults.map((v) => {
              const key = v.publicKey.toBase58();
              const spent = spentToday(v.account);
              const limit = Number(v.account.dailyLimit.toString());
              const pct = limit ? Math.min(100, (Number(spent.toString()) / limit) * 100) : 0;
              return (
                <tr key={key} className={key === selected ? "sel" : ""}>
                  <td className="mono">{short(v.account.agent.toBase58(), 5)}</td>
                  <td className="num">{toUi(balances[key] ?? 0n)}</td>
                  <td>
                    <div className={`meter thin ${pct >= 80 ? "hot" : ""}`}>
                      <span style={{ width: `${pct}%` }} />
                    </div>
                    <span className="small muted">
                      {toUi(spent)} / {toUi(v.account.dailyLimit)}
                    </span>
                  </td>
                  <td className="num">{v.account.pendingCount > 0 ? <span className="tag risk">{v.account.pendingCount}</span> : "0"}</td>
                  <td>
                    <span className={`status ${v.account.paused ? "paused" : "live"}`}>{v.account.paused ? "Paused" : "Active"}</span>
                  </td>
                  <td className="num">
                    <button className="btn btn-ghost btn-sm" onClick={() => onSelect(key)} disabled={key === selected}>
                      {key === selected ? "Open" : "Open it"}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function DeployBanner({ local, canFund, busy, onFund }: { local: boolean; canFund: boolean; busy: boolean; onFund: () => void }) {
  const [copied, setCopied] = useState(false);
  const cost = fmtNum(DEPLOY_COST_SOL, 1, 1);
  if (local) {
    return (
      <div className="banner warn">
        <strong>The AgentVault program is not loaded on the local validator.</strong> Run: <span className="mono">RESET=1 npm run start:local</span>
      </div>
    );
  }
  return (
    <div className="banner">
      <div>
        <div className="eyebrow">One-time setup · {NET}</div>
        <strong className="banner-title">The AgentVault program is not deployed on {NET} yet.</strong>
        <p className="small" style={{ margin: "6px 0 0" }}>
          Deploying costs about {cost} test SOL. Send it to the deployer wallet; the program deploys itself within a minute and what is left can
          be sent back. Test SOL has no real value.
        </p>
        <div className="row small" style={{ marginTop: 10 }}>
          <span className="muted">Deployer</span>
          <span className="mono break">{DEPLOYER}</span>
          <button
            className="btn btn-ghost btn-sm"
            onClick={async () => {
              await navigator.clipboard.writeText(DEPLOYER);
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            }}
          >
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </div>
      <button className="btn btn-primary" disabled={busy || !canFund} onClick={onFund} title={canFund ? "" : `Connect a wallet with at least ${cost} SOL on ${NET}`}>
        Send {cost} SOL from my wallet
      </button>
    </div>
  );
}

/** The network still runs the build without extra rules; the deployer upgrades it once funded. */
function UpgradeBanner({ canFund, busy, onFund }: { canFund: boolean; busy: boolean; onFund: () => void }) {
  const cost = fmtNum(UPGRADE_COST_SOL, 1, 1);
  return (
    <div className="banner">
      <div>
        <div className="eyebrow">Program upgrade · {NET}</div>
        <strong className="banner-title">The AgentVault program on {NET} is an older version.</strong>
        <p className="small" style={{ margin: "6px 0 0" }}>
          The extra rules (payments per day, working hours, provider caps) and the “Agent stuck in a loop” demo need the upgrade. It takes about
          {cost} test SOL; once the deployer wallet is funded it runs on its own within a minute or two, and about 1 SOL can be sent back. All
          the other demos work with the older version.
        </p>
        <div className="row small" style={{ marginTop: 10 }}>
          <span className="muted">Deployer</span>
          <span className="mono break">{DEPLOYER}</span>
        </div>
      </div>
      <button className="btn btn-primary" disabled={busy || !canFund} onClick={onFund} title={canFund ? "" : `Connect a wallet with at least ${cost} SOL on ${NET}`}>
        Send {cost} SOL from my wallet
      </button>
    </div>
  );
}

function Hero({ onConnect }: { onConnect: () => void }) {
  return (
    <section className="hero">
      <div>
        <div className="eyebrow">For teams that let AI agents run their cloud</div>
        <h1 className="display" style={{ marginTop: 14 }}>
          Give your agent a budget, <em>not your credit card.</em>
        </h1>
        <p className="lede">
          AI agents now start servers, rent GPUs and pay invoices. AgentVault keeps the agent’s cloud budget in a Solana program: the agent spends
          only within the limits you set, and everything else waits in escrow until you sign with your wallet. Neither a runaway loop nor a fake
          invoice can talk the code into paying.
        </p>
        <div className="row">
          <button className="btn btn-primary" onClick={onConnect}>
            Connect wallet
          </button>
          <span className="small muted">
            {PRIVY_APP_ID ? "E-mail or Phantom through Privy" : "Phantom, Solflare or any Solana wallet"} · {NET}
          </span>
        </div>
        <NetworkHint />
      </div>
      <div className="rules">
        <ol>
          {[
            ["Per-payment limit", "The most expensive thing the agent can buy on its own: a server, a GPU hour."],
            ["Daily budget", "What the agent can spend on cloud in a day without asking you."],
            ["Allowlist", "The cloud providers the agent can pay. Everyone else is blocked."],
            ["Human approval", "Big reservations and unknown recipients wait for your wallet signature."],
            ["Extra rules", "Payments per day, working hours and a daily cap per provider."],
            ["Emergency stop", "One signature freezes all of the agent’s spending."],
          ].map(([t, d], i) => (
            <li key={t}>
              <span className="n">0{i + 1}</span>
              <div>
                <strong>{t}</strong>
                <p>{d}</p>
              </div>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function UseCases() {
  const cases = [
    {
      t: "Servers and GPUs on demand",
      d: "The agent starts servers and rents GPUs as it needs them, paying by the hour. Small payments go through on their own; big reservations wait for your signature.",
    },
    {
      t: "A hard budget, no surprise bill",
      d: "AWS and Azure budget tools send alerts by default; even with automatic actions set up, billing data arrives hours late, so spending can cross the limit. AgentVault checks each payment before the money is spent: when the budget is used, the next hour never starts.",
      n: "Works today with GPU and cloud providers that take crypto payments. On the roadmap for AWS and Azure: a gateway that starts a resource only once an AgentVault payment arrives.",
    },
    {
      t: "An allowlist against fake invoices",
      d: "The agent can only pay cloud providers on the allowlist. A fake invoice e-mail or a prompt injection can’t send the money anywhere else.",
    },
  ];
  return (
    <section className="usecases section" aria-label="Use cases">
      <div className="eyebrow">Use cases</div>
      <div className="usecase-grid">
        {cases.map((c) => (
          <div className="usecase" key={c.t}>
            <strong>{c.t}</strong>
            <p>{c.d}</p>
            {c.n && <p className="small muted">{c.n}</p>}
          </div>
        ))}
      </div>
    </section>
  );
}

/** How AgentVault differs from what teams use today, without overstating what the others lack. */
function Compare() {
  const rows = [
    {
      who: "Wallet infrastructure",
      names: "Turnkey · Coinbase Developer Platform",
      them: "Keeps the agent’s key in secure infrastructure and applies policies before signing. The rules run on the vendor’s servers or enclave.",
      us: "The rules live in an open-source Solana program. You don’t have to trust anyone; anyone can read and verify the program.",
    },
    {
      who: "Smart accounts and agent wallets",
      names: "Squads · Crossmint",
      them: "Offer amount limits, daily caps and allowlists on Solana. A payment outside the limits is refused or needs a separate multisig proposal.",
      us: "Over a limit, the money moves to escrow; the owner approves with a wallet signature, and that approval is the provider’s proof of payment. Payments per day (which breaks loops), working hours and provider caps are on-chain too.",
    },
    {
      who: "Cloud budget tools",
      names: "AWS Budgets · Azure Cost Management",
      them: "Read billing data, which arrives hours late; alerts and automatic actions run after the money is spent.",
      us: "The decision comes before the spending: no payment, no resource. The limit is a hard stop, not an alert.",
    },
  ];
  return (
    <section className="usecases section" aria-label="How it differs">
      <div className="eyebrow">How it differs</div>
      <div className="compare">
        {rows.map((r) => (
          <div className="compare-row" key={r.who}>
            <div>
              <strong>{r.who}</strong>
              <div className="small muted mono">{r.names}</div>
            </div>
            <p className="small">{r.them}</p>
            <p className="small us">
              <span className="tag ok">AgentVault</span> {r.us}
            </p>
          </div>
        ))}
      </div>
    </section>
  );
}

function BusinessModel() {
  const items = [
    {
      t: "Team dashboard",
      d: "The program is open source and free. Revenue comes from the dashboard teams use to run their agent fleet: team view, Telegram/Slack approvals, reports and an audit trail.",
      n: "Example price: free up to 2 agents, then $10 per agent per month.",
    },
    {
      t: "Provider payment kit",
      d: "An HTTP 402 payment kit for GPU, cloud and API providers: it verifies on-chain that a payment passed the AgentVault rules, so taking agents as customers becomes safe.",
      n: "Example: 0.5% per verified payment.",
    },
    {
      t: "AWS / Azure gateway",
      d: "On the roadmap: a gateway that starts resources in the customer’s cloud account only once an AgentVault payment arrives, and stops them when the budget ends. The agent never sees cloud keys.",
      n: "Revenue: a fee on managed spend.",
    },
  ];
  return (
    <section className="usecases section" aria-label="Business model">
      <div className="eyebrow">Business model</div>
      <div className="usecase-grid">
        {items.map((c) => (
          <div className="usecase" key={c.t}>
            <strong>{c.t}</strong>
            <p>{c.d}</p>
            <p className="small muted">{c.n}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

/** The on-chain decision path, lit up for the agent's last payment attempt. */
function DecisionFlow({ decision }: { decision: Decision | null }) {
  const d = decision;
  const steps: { label: string; pass?: boolean }[] = d
    ? d.checks
    : [
        { label: "Vault active (not paused)" },
        { label: "Recipient on the allowlist" },
        { label: "Within the per-payment limit" },
        { label: "Within today’s budget" },
        { label: "Extra rules: hours, payments per day, provider cap" },
      ];
  const stopped = d?.outcome === "blocked" && d.reason !== "VaultPaused";

  return (
    <section className="card flow section" aria-label="How a payment gets decided">
      <div className="card-head">
        <div>
          <div className="eyebrow">{d ? "How the agent’s last payment was decided" : "How every agent payment gets decided"}</div>
          {d ? (
            <div className="row" style={{ marginTop: 8, gap: 12 }}>
              <span className="figure-sm">{fmtNum(d.amount, 2, 2)} USDC</span>
              <span className="memo">“{d.memo}”</span>
              <span className="mono small muted">→ {short(d.recipient, 5)}</span>
            </div>
          ) : (
            <div className="small muted" style={{ marginTop: 6 }}>
              These checks run inside the Solana program on every payment. The agent can’t skip them.
            </div>
          )}
        </div>
        {d?.sig && (
          <a className="small mono" href={explorerTx(d.sig)} target="_blank" rel="noreferrer">
            tx ↗
          </a>
        )}
      </div>

      <ol className="flow-steps">
        <li className="flow-step done">
          <span className="flow-dot">1</span>
          <div>
            <strong>The agent asks to pay</strong>
            <div className="small muted">
              Signed with the agent’s own key.{d?.directRefused ? ` The direct payment was refused on-chain: ${d.directRefused}.` : ""}
            </div>
          </div>
        </li>
        {steps.map((s, i) => (
          <li key={s.label} className={`flow-step ${s.pass === undefined ? "" : s.pass ? "pass" : "fail"}`}>
            <span className="flow-dot">{i + 2}</span>
            <div>
              <strong>{s.label}</strong>
              <div className="small muted">{s.pass === undefined ? "Checked on-chain" : s.pass ? "Passed" : "Failed: the agent can’t pay this on its own"}</div>
            </div>
          </li>
        ))}
      </ol>

      <div className="flow-outcomes">
        <div className={`outcome ${d ? (d.outcome === "paid" ? "on ok" : "off") : ""}`}>
          <div className="eyebrow">If every check passes</div>
          <strong>Paid automatically</strong>
          <div className="small muted">No human approval needed. The payment counts against the daily limit.</div>
        </div>
        <div className={`outcome ${d ? (d.outcome === "escrow" ? "on warn" : "off") : ""}`}>
          <div className="eyebrow">If any check fails</div>
          <strong>Held in escrow, needs your signature</strong>
          <div className="small muted">
            {d?.outcome === "escrow"
              ? d.resolved
                ? d.resolved === "approved"
                  ? "Approved with your wallet signature; the payment went to the recipient."
                  : "Rejected with your wallet signature; the money went back to the vault."
                : `Reason: ${AGENT_ERR[d.reason ?? ""] ?? d.reason}. Waiting for your signature below.`
              : "The money moves from the vault into an escrow account. Only your wallet can release it or send it back."}
          </div>
          {d?.resolvedSig && (
            <a className="small mono" href={explorerTx(d.resolvedSig)} target="_blank" rel="noreferrer">
              signature tx ↗
            </a>
          )}
        </div>
        <div className={`outcome ${d ? (d.outcome === "blocked" ? "on bad" : "off") : ""}`}>
          <div className="eyebrow">{stopped ? "If a rule stops the agent" : "If the vault is paused"}</div>
          <strong>Blocked</strong>
          <div className="small muted">
            {stopped
              ? `Reason: ${AGENT_ERR[d!.reason ?? ""] ?? d!.reason}. No money left the vault.`
              : "After an emergency stop the agent can neither pay nor ask for approval."}
          </div>
        </div>
      </div>
    </section>
  );
}

function PolicyStrip({ v, policy, pendingCount }: { v: VaultData; policy: PolicyAccount | null; pendingCount: number }) {
  const spent = spentToday(v);
  const extra = policySummary(policy);
  return (
    <section className="policy section" aria-label="Active rules">
      <div className="policy-item">
        <div className="eyebrow">Per-payment limit</div>
        <div className="figure-sm">{toUi(v.perTxLimit)}</div>
        <div className="small muted">Anything above needs your signature</div>
      </div>
      <div className="policy-item">
        <div className="eyebrow">Daily budget</div>
        <div className="figure-sm">{toUi(v.dailyLimit)}</div>
        <div className="small muted">{toUi(spent)} used today</div>
      </div>
      <div className="policy-item">
        <div className="eyebrow">Allowlist</div>
        <div className="figure-sm">{v.allowlist.length}</div>
        <div className="small muted">Anyone else needs your signature</div>
      </div>
      <div className="policy-item">
        <div className="eyebrow">Extra rules</div>
        <div className="figure-sm">{extra.count}</div>
        <div className="small muted">{extra.text}</div>
      </div>
      <div className="policy-item">
        <div className="eyebrow">Human approval</div>
        <div className="figure-sm">{pendingCount}</div>
        <div className="small muted">payment(s) waiting for your signature</div>
      </div>
      <div className={`policy-item ${v.paused ? "danger" : ""}`}>
        <div className="eyebrow">Emergency stop</div>
        <div className="figure-sm">{v.paused ? "On" : "Off"}</div>
        <div className="small muted">{v.paused ? "Agent frozen" : "Agent can spend"}</div>
      </div>
      <div className="policy-foot small muted">
        <span className="status live">Enforced on-chain</span> Every rule is checked by the Solana program, not by the agent.
        <NotifyControl />
      </div>
    </section>
  );
}

function SignDialog({
  p,
  action,
  known,
  walletLabel,
  busy,
  onCancel,
  onConfirm,
}: {
  p: PendingRow;
  action: "approve" | "reject";
  known: boolean;
  walletLabel: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const approve = action === "approve";
  return (
    <div className="modal-backdrop" onMouseDown={busy ? undefined : onCancel}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="sign-title" onMouseDown={(e) => e.stopPropagation()}>
        <div className="eyebrow">Human approval · wallet signature</div>
        <h2 id="sign-title" className="display-sm" style={{ margin: "6px 0 14px" }}>
          {approve ? "Approve this payment?" : "Reject this payment?"}
        </h2>
        <dl className="sign-summary">
          <div>
            <dt>Amount</dt>
            <dd className="figure-sm">{toUi(p.account.amount)} USDC</dd>
          </div>
          <div>
            <dt>Recipient</dt>
            <dd className="mono break">
              {p.account.recipient.toBase58()}{" "}
              {known ? <span className="tag ok">Allowed</span> : <span className="tag risk">Unknown recipient</span>}
            </dd>
          </div>
          <div>
            <dt>Agent’s reason</dt>
            <dd className="memo">“{p.account.memo || "none"}”</dd>
          </div>
          <div>
            <dt>Request</dt>
            <dd className="mono small">
              #{p.account.id.toString()} · escrow {short(p.publicKey.toBase58(), 5)}
            </dd>
          </div>
        </dl>
        <p className="small muted">
          {approve
            ? "Your wallet will ask for a signature. The escrowed money goes to the recipient and your signature is recorded on Solana."
            : "Your wallet will ask for a signature. The escrowed money goes back to the vault."}
        </p>
        <div className="row" style={{ justifyContent: "flex-end", marginTop: 8 }}>
          <button className="btn" disabled={busy} onClick={onCancel}>
            Cancel
          </button>
          <button className={`btn ${approve ? "btn-accent" : "btn-danger"}`} disabled={busy} onClick={onConfirm}>
            {busy ? "Confirm in your wallet…" : `Sign with ${walletLabel || "your wallet"} and ${approve ? "approve" : "reject"}`}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Extra on-chain rules: payments per day, working hours, a daily cap per provider.
 * Hours are entered in local time and stored in UTC, which is what the program uses.
 */
function PolicyCard({
  vaultKey,
  v,
  policy,
  busy,
  client,
  run,
}: {
  vaultKey: PublicKey;
  v: VaultData;
  policy: PolicyAccount | null;
  busy: boolean;
  client: AgentVaultClient;
  run: Run;
}) {
  const timed = !!policy && policy.activeFromHour !== policy.activeToHour;
  const [maxPay, setMaxPay] = useState(String(policy?.maxPaymentsPerDay ?? 0));
  const [anyTime, setAnyTime] = useState(!timed);
  const [from, setFrom] = useState(timed ? toLocalHour(policy!.activeFromHour) : 9);
  const [to, setTo] = useState(timed ? toLocalHour(policy!.activeToHour) : 18);
  const [caps, setCaps] = useState(
    (policy?.recipientCaps ?? []).map((c) => ({ recipient: c.recipient.toBase58(), amount: toInput(c.dailyCap) })),
  );
  const [error, setError] = useState<string | null>(null);
  const allowed = v.allowlist.map((k) => k.toBase58());
  const offset = utcOffset();
  const hourOptions = Array.from({ length: 24 }, (_, h) => (
    <option key={h} value={h}>
      {String(h).padStart(2, "0")}:00
    </option>
  ));

  const save = () => {
    try {
      setError(null);
      const n = Number(maxPay.trim() || "0");
      if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error("Payments per day must be a whole number from 0 to 65535.");
      if (!anyTime && from === to) throw new Error("Start and end can’t be the same hour; to allow any time, tick “Any time”.");
      const parsed = caps.map((c) => ({ recipient: new PublicKey(c.recipient), dailyCap: toRaw(c.amount) }));
      if (parsed.some((c) => c.dailyCap.isZero())) throw new Error("A provider cap must be above zero.");
      if (new Set(caps.map((c) => c.recipient)).size !== caps.length) throw new Error("Give each provider only one cap.");
      run("Extra rules updated on-chain.", () =>
        client.setPolicy(vaultKey, {
          maxPaymentsPerDay: n,
          activeFromHour: anyTime ? 0 : toUtcHour(from),
          activeToHour: anyTime ? 0 : toUtcHour(to),
          caps: parsed,
        }),
      );
    } catch (e: any) {
      setError(e?.message ?? String(e));
    }
  };

  return (
    <section className="card col-12 policy-card">
      <div className="card-head">
        <span className="eyebrow">Extra rules · on-chain</span>
        <span className="small muted">Apply to payments the agent makes on its own; anything outside waits for your signature</span>
      </div>
      <div className="policy-cols">
        <div className="policy-now">
          <div className="pn-row">
            <span className="muted small">Payments today</span>
            <strong className="mono">
              {policy ? paymentsToday(policy) : 0}
              {policy?.maxPaymentsPerDay ? ` / ${policy.maxPaymentsPerDay}` : " · no limit"}
            </strong>
          </div>
          <div className="pn-row">
            <span className="muted small">Working hours</span>
            <strong>
              {policy ? hoursLabel(policy.activeFromHour, policy.activeToHour) : "any time"}
              {timed && (
                <span className={`tag ${inActiveHours(policy!.activeFromHour, policy!.activeToHour) ? "ok" : "risk"}`} style={{ marginLeft: 8 }}>
                  {inActiveHours(policy!.activeFromHour, policy!.activeToHour) ? "open now" : "closed now"}
                </span>
              )}
            </strong>
          </div>
          {(policy?.recipientCaps ?? []).length === 0 ? (
            <div className="pn-row">
              <span className="muted small">Provider cap</span>
              <strong>none</strong>
            </div>
          ) : (
            policy!.recipientCaps.map((c) => {
              const s = capFor(policy!, c.recipient)!;
              return (
                <div className="pn-row" key={c.recipient.toBase58()}>
                  <span className="muted small">{nameOf(c.recipient, 5)} cap</span>
                  <strong className="mono">
                    {toUi(s.spent)} / {toUi(c.dailyCap)}
                  </strong>
                </div>
              );
            })
          )}
          <p className="small muted" style={{ margin: "10px 0 0" }}>
            Counters reset at 00:00 UTC. Hours are shown in your local time (UTC{offset >= 0 ? "+" : ""}
            {offset}).
          </p>
        </div>

        <div className="policy-edit">
          <div className="row-end">
            <div className="field" style={{ maxWidth: 220 }}>
              <label htmlFor="pol-max">Max payments a day</label>
              <input id="pol-max" className="input mono" inputMode="numeric" value={maxPay} onChange={(e) => setMaxPay(e.target.value)} />
            </div>
            <div className="field">
              <label>Working hours (local)</label>
              <div className="row" style={{ gap: 8 }}>
                <select className="input mono select" disabled={anyTime} value={from} onChange={(e) => setFrom(Number(e.target.value))} aria-label="Start hour">
                  {hourOptions}
                </select>
                <span className="muted">–</span>
                <select className="input mono select" disabled={anyTime} value={to} onChange={(e) => setTo(Number(e.target.value))} aria-label="End hour">
                  {hourOptions}
                </select>
                <label className="check small">
                  <input type="checkbox" checked={anyTime} onChange={(e) => setAnyTime(e.target.checked)} /> Any time
                </label>
              </div>
            </div>
          </div>
          <div className="small muted" style={{ margin: "6px 0 12px" }}>
            0 = no limit. Example: 10 payments a day stops an agent stuck in a loop from draining the budget in small payments.
          </div>

          <div className="field">
            <label>Daily cap per provider</label>
          </div>
          {caps.length === 0 && <div className="empty-line">No caps. Any allowed provider can receive the whole daily budget.</div>}
          {caps.map((c, i) => (
            <div className="row cap-row" key={i}>
              <select
                className="input mono select"
                value={c.recipient}
                onChange={(e) => setCaps(caps.map((x, j) => (j === i ? { ...x, recipient: e.target.value } : x)))}
                aria-label="Provider"
              >
                {[...new Set([c.recipient, ...allowed])].map((a) => (
                  <option key={a} value={a}>
                    {nameOf(a, 6)}
                  </option>
                ))}
              </select>
              <div className="input-wrap" style={{ flex: 1, minWidth: 120 }}>
                <input
                  className="input mono"
                  inputMode="decimal"
                  value={c.amount}
                  onChange={(e) => setCaps(caps.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))}
                  aria-label="Daily cap"
                />
                <span className="suffix">USDC</span>
              </div>
              <button className="btn btn-ghost btn-sm" onClick={() => setCaps(caps.filter((_, j) => j !== i))}>
                Remove
              </button>
            </div>
          ))}
          <div className="row" style={{ marginTop: 10 }}>
            <button
              className="btn btn-sm"
              disabled={caps.length >= Math.min(10, allowed.length) || allowed.length === 0}
              onClick={() => {
                const free = allowed.find((a) => !caps.some((c) => c.recipient === a));
                if (free) setCaps([...caps, { recipient: free, amount: "1" }]);
              }}
              title={allowed.length === 0 ? "Add a provider to the allowlist first" : ""}
            >
              + Add cap
            </button>
            <button className="btn btn-primary" style={{ marginLeft: "auto" }} disabled={busy} onClick={save}>
              Save rules
            </button>
          </div>
          {error && (
            <div className="small" style={{ color: "var(--danger)", marginTop: 10 }}>
              {error}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}

/** Rule fields only (not today's counters): the policy form starts over when these change on-chain. */
const policyKey = (p: PolicyAccount | null) =>
  p ? [p.maxPaymentsPerDay, p.activeFromHour, p.activeToHour, ...p.recipientCaps.map((c) => `${c.recipient.toBase58()}:${c.dailyCap.toString()}`)].join("|") : "none";

function VaultView({
  vaultKey,
  v,
  policy,
  balance,
  walletTokens,
  pending,
  activity,
  decision,
  walletLabel,
  busy,
  client,
  run,
  onResolved,
}: {
  vaultKey: PublicKey;
  v: VaultData;
  policy: PolicyAccount | null;
  balance: bigint;
  walletTokens: bigint | null;
  pending: PendingRow[];
  activity: ActivityRow[];
  decision: Decision | null;
  walletLabel: string;
  busy: boolean;
  client: AgentVaultClient;
  run: Run;
  onResolved: (pending: string, approved: boolean, sig?: string) => void;
}) {
  const spent = spentToday(v);
  const limit = Number(v.dailyLimit.toString());
  const pct = limit === 0 ? 0 : Math.min(100, (Number(spent.toString()) / limit) * 100);
  const left = BN.max(v.dailyLimit.sub(spent), new BN(0));
  const [daily, setDaily] = useState(toInput(v.dailyLimit));
  const [perTx, setPerTx] = useState(toInput(v.perTxLimit));
  const [newAllowed, setNewAllowed] = useState("");
  const [amount, setAmount] = useState("");
  const [confirm, setConfirm] = useState<{ p: PendingRow; action: "approve" | "reject" } | null>(null);
  const allowed = new Set(v.allowlist.map((k) => k.toBase58()));
  const limitsDirty = daily !== toInput(v.dailyLimit) || perTx !== toInput(v.perTxLimit);

  /** Why a request needed approval, when the recipient itself is known (best guess from today's state). */
  const limitReason = (p: PendingRow) => {
    if (p.account.amount.gt(v.perTxLimit)) return "Over the per-payment limit";
    if (policy) {
      const at = new Date(p.account.createdAt.toNumber() * 1000);
      if (!inActiveHours(policy.activeFromHour, policy.activeToHour, at)) return "Outside working hours";
      if (policy.maxPaymentsPerDay > 0 && paymentsToday(policy) >= policy.maxPaymentsPerDay) return "Daily payment count used up";
      const cap = capFor(policy, p.account.recipient);
      if (cap && cap.spent.add(p.account.amount).gt(cap.cap)) return "Over the provider cap";
    }
    return "Over the daily budget";
  };

  return (
    <>
      <PolicyStrip v={v} policy={policy} pendingCount={pending.length} />

      {pending.length > 0 && (
        <section className="approvals" aria-label="Waiting for approval">
          <div className="approvals-head">
            <span className="count">{pending.length}</span>
            <div>
              <div className="eyebrow" style={{ color: "var(--warn)" }}>
                Waiting for your signature
              </div>
              <div className="small muted">These payments are held in escrow on-chain. Nothing moves until you sign.</div>
            </div>
          </div>
          {pending.map((p) => {
            const known = allowed.has(p.account.recipient.toBase58());
            return (
              <div className="approval" key={p.publicKey.toBase58()}>
                <div>
                  <div className="row" style={{ gap: 14 }}>
                    <span className="figure-sm">{toUi(p.account.amount)} USDC</span>
                    <span className="memo">“{p.account.memo || "no reason given"}”</span>
                  </div>
                  <div className="approval-meta small">
                    <span className="muted">recipient</span>
                    <a className="mono" href={explorerAddress(p.account.recipient.toBase58())} target="_blank" rel="noreferrer">
                      {short(p.account.recipient.toBase58(), 6)}
                    </a>
                    {known ? (
                      <>
                        <span className="tag ok">Allowed</span>
                        <span className="tag neutral">{limitReason(p)}</span>
                      </>
                    ) : (
                      <span className="tag risk">Unknown recipient</span>
                    )}
                    <span className="muted">
                      · #{p.account.id.toString()} · {time(p.account.createdAt.toNumber())}
                    </span>
                  </div>
                </div>
                <div className="row">
                  <button className="btn" disabled={busy} onClick={() => setConfirm({ p, action: "reject" })}>
                    Reject
                  </button>
                  <button className="btn btn-accent" disabled={busy} onClick={() => setConfirm({ p, action: "approve" })}>
                    Approve
                  </button>
                </div>
              </div>
            );
          })}
        </section>
      )}

      <DecisionFlow decision={decision} />

      <div className="grid section">
        <section className="card col-4">
          <div className="card-head">
            <span className="eyebrow">Vault balance</span>
            <span className={`status ${v.paused ? "paused" : "live"}`}>{v.paused ? "Paused" : "Active"}</span>
          </div>
          <div className="figure">
            {toUi(balance)}
            <span className="unit">USDC</span>
          </div>
          <div className="small muted" style={{ marginTop: 6 }}>
            {toUi(v.totalSpent)} spent in total · {walletTokens === null ? "…" : toUi(walletTokens)} in your wallet
          </div>
          <hr className="rule" />
          <div className="field">
            <label htmlFor="amt">Amount</label>
            <div className="input-wrap">
              <input id="amt" className="input mono" inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
              <span className="suffix">USDC</span>
            </div>
          </div>
          <div className="row" style={{ marginTop: 10 }}>
            <button
              className="btn btn-primary"
              style={{ flex: 1 }}
              disabled={busy || !amount}
              onClick={() =>
                run("Deposited to the vault.", async () => {
                  const sig = await client.deposit(vaultKey, toRaw(amount));
                  setAmount("");
                  return sig;
                })
              }
            >
              Deposit
            </button>
            <button
              className="btn"
              style={{ flex: 1 }}
              disabled={busy || !amount}
              onClick={() =>
                run("Withdrawn to your wallet.", async () => {
                  const sig = await client.withdraw(vaultKey, toRaw(amount));
                  setAmount("");
                  return sig;
                })
              }
            >
              Withdraw
            </button>
          </div>
          <hr className="rule" />
          {v.paused ? (
            <button className="btn btn-accent btn-block" disabled={busy} onClick={() => run("The agent can spend again.", () => client.setPaused(vaultKey, false))}>
              Resume agent
            </button>
          ) : (
            <button
              className="btn btn-danger btn-block"
              disabled={busy}
              onClick={() => run("Agent frozen. It can neither pay nor ask for approval.", () => client.setPaused(vaultKey, true))}
            >
              Emergency stop
            </button>
          )}
          <dl className="small" style={{ margin: "16px 0 0", display: "grid", gap: 6 }}>
            <div className="row between">
              <dt className="muted">Vault</dt>
              <dd style={{ margin: 0 }}>
                <a className="mono" href={explorerAddress(vaultKey.toBase58())} target="_blank" rel="noreferrer">
                  {short(vaultKey.toBase58(), 6)}
                </a>
              </dd>
            </div>
            <div className="row between">
              <dt className="muted">Agent key</dt>
              <dd style={{ margin: 0 }}>
                <a className="mono" href={explorerAddress(v.agent.toBase58())} target="_blank" rel="noreferrer">
                  {short(v.agent.toBase58(), 6)}
                </a>
              </dd>
            </div>
          </dl>
        </section>

        <section className="card col-4">
          <div className="card-head">
            <span className="eyebrow">Spent today</span>
            <span className="small muted">Resets at 00:00 UTC</span>
          </div>
          <div className="figure">
            {toUi(spent)}
            <span className="unit">/ {toUi(v.dailyLimit)}</span>
          </div>
          <div className={`meter ${pct >= 80 ? "hot" : ""}`}>
            <span style={{ width: `${pct}%` }} />
          </div>
          <div className="small muted">The agent has {toUi(left)} USDC left for today</div>
          <hr className="rule" />
          <div className="row-end">
            <div className="field">
              <label htmlFor="daily">Daily budget</label>
              <div className="input-wrap">
                <input id="daily" className="input mono" inputMode="decimal" value={daily} onChange={(e) => setDaily(e.target.value)} />
                <span className="suffix">USDC</span>
              </div>
            </div>
            <div className="field">
              <label htmlFor="pertx">Per payment</label>
              <div className="input-wrap">
                <input id="pertx" className="input mono" inputMode="decimal" value={perTx} onChange={(e) => setPerTx(e.target.value)} />
                <span className="suffix">USDC</span>
              </div>
            </div>
          </div>
          <button
            className="btn btn-primary btn-block"
            style={{ marginTop: 12 }}
            disabled={busy || !limitsDirty}
            onClick={() => run("Limits updated on-chain.", () => client.setLimits(vaultKey, toRaw(daily), toRaw(perTx)))}
          >
            Save limits
          </button>
        </section>

        <section className="card col-4">
          <div className="card-head">
            <span className="eyebrow">Allowlist</span>
            <span className="small muted mono">{v.allowlist.length}/10</span>
          </div>
          {v.allowlist.length === 0 ? (
            <div className="empty-line">Empty. Every payment will need your signature.</div>
          ) : (
            <ul className="list">
              {v.allowlist.map((k) => (
                <li key={k.toBase58()}>
                  <a className="mono small" href={explorerAddress(k.toBase58())} target="_blank" rel="noreferrer">
                    {KNOWN_NAMES[k.toBase58()] ? `${KNOWN_NAMES[k.toBase58()]} · ${short(k.toBase58(), 4)}` : short(k.toBase58(), 6)}
                  </a>
                  <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => run("Removed from the allowlist.", () => client.disallow(vaultKey, k))}>
                    Remove
                  </button>
                </li>
              ))}
            </ul>
          )}
          <hr className="rule" />
          <div className="field">
            <label htmlFor="allow">Add recipient</label>
            <input id="allow" className="input mono" placeholder="Wallet address" value={newAllowed} onChange={(e) => setNewAllowed(e.target.value)} />
          </div>
          <button
            className="btn btn-block"
            style={{ marginTop: 10 }}
            disabled={busy || !newAllowed.trim()}
            onClick={() =>
              run("Added to the allowlist.", async () => {
                const sig = await client.allow(vaultKey, new PublicKey(newAllowed.trim()));
                setNewAllowed("");
                return sig;
              })
            }
          >
            Add to allowlist
          </button>
        </section>

        <PolicyCard key={policyKey(policy)} vaultKey={vaultKey} v={v} policy={policy} busy={busy} client={client} run={run} />

        <section className="card col-12">
          <div className="card-head">
            <span className="eyebrow">Activity</span>
            <span className="small muted">Read from the chain · one transaction per row</span>
          </div>
          <Activity rows={activity} />
        </section>
      </div>

      {confirm && (
        <SignDialog
          p={confirm.p}
          action={confirm.action}
          known={allowed.has(confirm.p.account.recipient.toBase58())}
          walletLabel={walletLabel}
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={async () => {
            const approve = confirm.action === "approve";
            const key = confirm.p.publicKey;
            let sig: string | undefined;
            const ok = await run(
              approve ? "Approved with your wallet signature; the payment went to the recipient." : "Rejected with your wallet signature; the money went back to the vault.",
              async () => {
                sig = approve ? await client.approve(key) : await client.reject(key);
                return sig;
              },
            );
            if (ok) onResolved(key.toBase58(), approve, sig);
            setConfirm(null);
          }}
        />
      )}
    </>
  );
}

const KIND: Record<ActivityRow["kind"], { label: string; dot: string; who: string }> = {
  created: { label: "Vault created", dot: "ink", who: "You" },
  deposit: { label: "Deposit", dot: "ink", who: "You" },
  withdraw: { label: "Withdrawal", dot: "ink", who: "You" },
  payment: { label: "Agent paid", dot: "ok", who: "Agent" },
  requested: { label: "Approval requested", dot: "warn", who: "Agent" },
  approved: { label: "Approved", dot: "ok", who: "You · signed" },
  rejected: { label: "Rejected", dot: "bad", who: "You · signed" },
  paused: { label: "Emergency stop", dot: "bad", who: "You" },
  resumed: { label: "Resumed", dot: "ok", who: "You" },
  limits: { label: "Limits changed", dot: "ink", who: "You" },
  allowed: { label: "Added to allowlist", dot: "ink", who: "You" },
  disallowed: { label: "Removed from allowlist", dot: "ink", who: "You" },
  policy: { label: "Extra rules changed", dot: "ink", who: "You" },
};

function Activity({ rows }: { rows: ActivityRow[] }) {
  if (rows.length === 0) return <div className="empty-line">No activity yet.</div>;
  return (
    <div style={{ overflowX: "auto" }}>
      <table className="table">
        <thead>
          <tr>
            <th style={{ width: 110 }}>Time</th>
            <th>Event</th>
            <th>By</th>
            <th>Details</th>
            <th className="num">Amount</th>
            <th className="num" style={{ width: 70 }}>
              Tx
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key}>
              <td className="mono small muted">{r.time ? time(r.time, true) : "—"}</td>
              <td>
                <span className="event">
                  <span className={`dot ${KIND[r.kind].dot}`} />
                  {KIND[r.kind].label}
                </span>
              </td>
              <td className="small muted">{KIND[r.kind].who}</td>
              <td className="small">
                {r.memo && <span className="memo" style={{ fontSize: 15 }}>“{r.memo}” </span>}
                {r.counterparty && <span className="mono muted">{short(r.counterparty.toBase58(), 5)} </span>}
                {r.detail && <span className="muted">{r.detail}</span>}
              </td>
              <td className="num">{r.amount ? toUi(r.amount) : ""}</td>
              <td className="num">
                <a href={explorerTx(r.signature)} target="_blank" rel="noreferrer">
                  {r.signature.slice(0, 5)}↗
                </a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CreateVault({
  busy,
  suggestedMint,
  onCreate,
}: {
  busy: boolean;
  suggestedMint: string;
  onCreate: (p: { agent: PublicKey; mint: PublicKey; dailyLimit: BN; perTxLimit: BN }) => void;
}) {
  const [agent, setAgent] = useState("");
  const [mint, setMint] = useState(suggestedMint);
  const [daily, setDaily] = useState("2");
  const [perTx, setPerTx] = useState("0,5");
  const [error, setError] = useState<string | null>(null);

  const submit = () => {
    try {
      setError(null);
      onCreate({ agent: new PublicKey(agent.trim()), mint: new PublicKey(mint.trim()), dailyLimit: toRaw(daily), perTxLimit: toRaw(perTx) });
    } catch (e: any) {
      setError(/public key|base58/i.test(e?.message) ? "One of the addresses is not a valid Solana address." : e?.message);
    }
  };

  return (
    <section className="card" style={{ marginBottom: 20 }}>
      <div className="card-head">
        <div>
          <div className="eyebrow">New vault</div>
          <div className="display-sm" style={{ marginTop: 6 }}>
            Give an agent a budget
          </div>
        </div>
      </div>
      <div className="row-end">
        <div className="field" style={{ flex: 2, minWidth: 260 }}>
          <label htmlFor="nv-agent">Agent public key</label>
          <input id="nv-agent" className="input mono" value={agent} onChange={(e) => setAgent(e.target.value)} placeholder="The key your agent signs with" />
        </div>
        <div className="field" style={{ flex: 2, minWidth: 260 }}>
          <label htmlFor="nv-mint">Token mint</label>
          <input id="nv-mint" className="input mono" value={mint} onChange={(e) => setMint(e.target.value)} placeholder="SPL token mint address" />
        </div>
      </div>
      <div className="row-end" style={{ marginTop: 12 }}>
        <div className="field">
          <label htmlFor="nv-daily">Daily budget</label>
          <input id="nv-daily" className="input mono" inputMode="decimal" value={daily} onChange={(e) => setDaily(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="nv-pertx">Per payment</label>
          <input id="nv-pertx" className="input mono" inputMode="decimal" value={perTx} onChange={(e) => setPerTx(e.target.value)} />
        </div>
        <button className="btn btn-primary" disabled={busy || !agent.trim() || !mint.trim()} onClick={submit}>
          Create vault
        </button>
      </div>
      {error && (
        <div className="small" style={{ color: "var(--danger)", marginTop: 10 }}>
          {error}
        </div>
      )}
      <p className="small muted" style={{ marginBottom: 0 }}>
        {DEFAULT_MINT ? `The default mint is USDC on ${NET}.` : "If you set up the demo, its demo USDC is filled in for you."} The vault’s token account is
        created for you.
      </p>
    </section>
  );
}
