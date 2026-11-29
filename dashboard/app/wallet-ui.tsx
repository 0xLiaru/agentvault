"use client";
import { WalletReadyState } from "@solana/wallet-adapter-base";
import { useWallet } from "@solana/wallet-adapter-react";
import { useEffect, useRef, useState } from "react";
import { CLUSTER, CLUSTER_LABEL, IS_LOCAL, LOCALE, NETWORKS, explorerAddress, setNetwork } from "./config";
import { useOwnerWallet } from "./providers";

export const short = (s: string, n = 4) => `${s.slice(0, n)}…${s.slice(-n)}`;
export const fmtSol = (n: number | null) => (n === null ? "…" : n.toLocaleString(LOCALE, { maximumFractionDigits: n < 1 ? 4 : 3 }));

function Monogram({ letter, tone }: { letter: string; tone: string }) {
  return (
    <span className="monogram" style={{ background: tone }}>
      {letter}
    </span>
  );
}

function WalletIcon({ src, name }: { src?: string; name: string }) {
  if (src) return <img className="wallet-icon" src={src} alt="" width={28} height={28} />;
  return <Monogram letter={name[0]} tone="var(--ink)" />;
}

/** Header network switch: Testnet / Devnet / Localnet. */
export function NetworkSwitch() {
  return (
    <label className="net">
      <span className="sr-only">Network</span>
      <select value={CLUSTER} onChange={(e) => setNetwork(e.target.value as any)} aria-label="Network">
        {NETWORKS.map((n) => (
          <option key={n} value={n}>
            {CLUSTER_LABEL[n]}
          </option>
        ))}
      </select>
    </label>
  );
}

/** How to put a wallet on the same network as the app. */
export function NetworkHint() {
  if (IS_LOCAL) return null;
  const net = CLUSTER_LABEL[CLUSTER];
  return (
    <div className="hint small">
      <strong>Put your wallet on {net}.</strong> Phantom: Settings → Developer Settings → Testnet Mode → Solana {net}. Solflare: Settings → Network →{" "}
      {net}.
    </div>
  );
}

/** Header button: "Connect wallet" or the connected account with a small menu. */
export function AccountButton() {
  const { wallet, label, icon, sol, openModal, disconnect } = useOwnerWallet();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const close = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  if (!wallet) {
    return (
      <button className="btn btn-primary" onClick={openModal}>
        Connect wallet
      </button>
    );
  }

  const addr = wallet.publicKey.toBase58();
  return (
    <div className="account" ref={ref}>
      <button className="account-btn" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <WalletIcon src={icon} name={label || "C"} />
        <span className="account-text">
          <span className="account-addr mono">{short(addr)}</span>
          <span className="account-label">
            {fmtSol(sol)} SOL · {label}
          </span>
        </span>
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M1 3l4 4 4-4" stroke="currentColor" fill="none" strokeWidth="1.4" />
        </svg>
      </button>
      {open && (
        <div className="menu">
          <div className="menu-head">
            <div className="eyebrow">Owner wallet · {CLUSTER_LABEL[CLUSTER]}</div>
            <div className="mono small break">{addr}</div>
            <div className="figure-sm" style={{ marginTop: 4 }}>
              {fmtSol(sol)} <span className="muted small">SOL</span>
            </div>
          </div>
          <button
            className="menu-item"
            onClick={async () => {
              await navigator.clipboard.writeText(addr);
              setCopied(true);
              setTimeout(() => setCopied(false), 1200);
            }}
          >
            {copied ? "Copied" : "Copy address"}
          </button>
          <a className="menu-item" href={explorerAddress(addr)} target="_blank" rel="noreferrer">
            Open in Explorer ↗
          </a>
          <button
            className="menu-item danger"
            onClick={async () => {
              setOpen(false);
              await disconnect();
            }}
          >
            Disconnect
          </button>
        </div>
      )}
    </div>
  );
}

const INSTALL: Record<string, string> = {
  Phantom: "https://phantom.com/download",
  Solflare: "https://solflare.com/download",
};

/** Our own wallet picker (Privy and browser wallets in one list). */
export function ConnectModal() {
  const { modalOpen, closeModal, privyEnabled, privy, connectWallet, connecting, walletError } = useOwnerWallet();
  const { wallets } = useWallet();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && closeModal();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [closeModal]);

  if (!modalOpen) return null;

  const browser = wallets
    .filter((w) => w.adapter.name !== "Local Dev Wallet")
    .filter((w) => w.readyState !== WalletReadyState.Unsupported)
    .sort((a, b) => Number(b.readyState === WalletReadyState.Installed) - Number(a.readyState === WalletReadyState.Installed));
  const local = wallets.find((w) => w.adapter.name === "Local Dev Wallet");

  return (
    <div className="modal-backdrop" onMouseDown={closeModal}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="connect-title" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div>
            <div className="eyebrow">Owner sign-in · {CLUSTER_LABEL[CLUSTER]}</div>
            <h2 id="connect-title" className="display-sm">
              Connect wallet
            </h2>
          </div>
          <button className="icon-btn" onClick={closeModal} aria-label="Close">
            <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
              <path d="M2 2l10 10M12 2L2 12" stroke="currentColor" strokeWidth="1.5" />
            </svg>
          </button>
        </div>
        <p className="muted small">The owner wallet sets the agent’s limits and signs every approval. The agent never sees this key.</p>

        {walletError && <div className="alert small">{walletError}</div>}

        {privyEnabled && (
          <div className="wallet-group">
            <div className="eyebrow">With Privy</div>
            <button
              className="wallet-row"
              disabled={!privy?.ready}
              onClick={() => {
                closeModal(); // Privy opens its own window; ours must not cover it
                privy?.login("email");
              }}
            >
              <Monogram letter="@" tone="var(--accent)" />
              <span className="wallet-row-text">
                <strong>Continue with e-mail</strong>
                <span className="muted small">Creates a Solana wallet for you, no extension needed</span>
              </span>
            </button>
            <button
              className="wallet-row"
              disabled={!privy?.ready}
              onClick={() => {
                closeModal();
                privy?.login("wallet");
              }}
            >
              <Monogram letter="P" tone="#4B3FA8" />
              <span className="wallet-row-text">
                <strong>Phantom, Solflare, Backpack through Privy</strong>
                <span className="muted small">Sign in with your own wallet and stay signed in with Privy</span>
              </span>
            </button>
          </div>
        )}

        {/* With Privy every wallet goes through Privy's own window; the raw extension list is only a fallback. */}
        {!privyEnabled && (
        <div className="wallet-group">
          <div className="eyebrow">Browser extensions</div>
          {browser.map((w) => {
            const name = w.adapter.name;
            const installed = w.readyState === WalletReadyState.Installed || w.readyState === WalletReadyState.Loadable;
            if (!installed) {
              return (
                <a key={name} className="wallet-row" href={INSTALL[name] ?? w.adapter.url} target="_blank" rel="noreferrer">
                  <WalletIcon src={w.adapter.icon} name={name} />
                  <span className="wallet-row-text">
                    <strong>{name}</strong>
                    <span className="muted small">Not found · install the extension, then reload ↗</span>
                  </span>
                </a>
              );
            }
            return (
              <button key={name} className="wallet-row" onClick={() => connectWallet(name)}>
                <WalletIcon src={w.adapter.icon} name={name} />
                <span className="wallet-row-text">
                  <strong>{name}</strong>
                  <span className="muted small">{connecting === name ? "Approve the connection in your wallet…" : "Detected"}</span>
                </span>
                {connecting === name && <span className="spinner" aria-hidden />}
              </button>
            );
          })}
        </div>
        )}

        {IS_LOCAL && local && (
          <div className="wallet-group">
            <div className="eyebrow">Local network</div>
            <button className="wallet-row" onClick={() => connectWallet(local.adapter.name)}>
              <WalletIcon src={local.adapter.icon} name={local.adapter.name} />
              <span className="wallet-row-text">
                <strong>Local Dev Wallet</strong>
                <span className="muted small">A throwaway key kept in this browser, for localnet demos only</span>
              </span>
            </button>
          </div>
        )}

        <NetworkHint />
      </div>
    </div>
  );
}
