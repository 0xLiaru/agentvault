"use client";
/**
 * One wallet API for the whole app, whatever is underneath:
 *   - Privy (email login with an embedded Solana wallet, or Phantom & co.)  when NEXT_PUBLIC_PRIVY_APP_ID is set
 *   - Browser extensions: Wallet Standard (Phantom, Solflare, Backpack…) plus the
 *     classic Phantom/Solflare adapters as a fallback if an extension does not register
 *   - Local Dev Wallet                                                            localnet only
 *
 * Everything downstream only sees an Anchor-compatible wallet: { publicKey, signTransaction, signAllTransactions }.
 */
import { PrivyClientConfig, PrivyProvider, usePrivy } from "@privy-io/react-auth";
import { createSolanaRpc, createSolanaRpcSubscriptions } from "@solana/kit";
import { toSolanaWalletConnectors, useSignTransaction, useWallets } from "@privy-io/react-auth/solana";
import { WalletAdapterNetwork, WalletError, WalletName } from "@solana/wallet-adapter-base";
import { PhantomWalletAdapter } from "@solana/wallet-adapter-phantom";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import { ConnectionProvider, WalletProvider, useAnchorWallet, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { SolflareWalletAdapter } from "@solana/wallet-adapter-solflare";
import { LAMPORTS_PER_SOL, PublicKey, Transaction, VersionedTransaction } from "@solana/web3.js";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { CLUSTER, CLUSTER_LABEL, IS_LOCAL, PRIVY_APP_ID, RPC_URL, WALLET_CHAIN } from "./config";

const authKey = (address: string) => `agentvault-auth:${CLUSTER}:${address}`;
import { LocalDevWalletAdapter } from "./local-wallet";

type PrivySource = {
  ready: boolean;
  wallet: AnchorWallet | null;
  label: string;
  icon?: string;
  /** Opens Privy's login window (all methods, or just one). */
  login: (method?: "email" | "wallet") => void;
  logout: () => Promise<void>;
};

type OwnerWalletCtx = {
  wallet: AnchorWallet | null;
  /** What to show next to the address: "Phantom", "Email · Privy", … */
  label: string;
  icon?: string;
  /** SOL balance of the connected wallet on the selected network (null while loading). */
  sol: number | null;
  refreshSol: () => void;
  privyEnabled: boolean;
  privy: PrivySource | null;
  modalOpen: boolean;
  openModal: () => void;
  closeModal: () => void;
  /** Connects a browser wallet by name; also retries if it is already selected but not connected. */
  connectWallet: (name: string) => void;
  connecting: string | null;
  walletError: string | null;
  disconnect: () => Promise<void>;
  /** The wallet proved ownership by signing a login message in this browser session. */
  signedIn: boolean;
  signingIn: boolean;
  signInError: string | null;
  signIn: () => Promise<void>;
};

const Ctx = createContext<OwnerWalletCtx | null>(null);

export function useOwnerWallet() {
  const v = useContext(Ctx);
  if (!v) throw new Error("useOwnerWallet must be used inside <Providers>");
  return v;
}

function describe(err: WalletError | Error, wallet?: string): string {
  const w = wallet ?? "Wallet";
  const msg = (err as any)?.error?.message ?? err.message ?? String(err);
  if (/reject|denied|cancel/i.test(msg)) return `The ${w} request was cancelled.`;
  if (/not (been )?authorized|locked/i.test(msg)) return `Unlock ${w} and try again.`;
  if (err.name === "WalletNotReadyError") return `${w} was not found in this browser. Install or enable the extension, then reload the page.`;
  return msg ? `${w}: ${msg}` : `${w} could not connect.`;
}

export function Providers({ children }: { children: React.ReactNode }) {
  // Client-only: the network comes from localStorage / the URL.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const [privy, setPrivy] = useState<PrivySource | null>(null);
  const [walletError, setWalletError] = useState<string | null>(null);

  const wallets = useMemo(() => {
    const network = CLUSTER === "testnet" ? WalletAdapterNetwork.Testnet : CLUSTER === "mainnet" ? WalletAdapterNetwork.Mainnet : WalletAdapterNetwork.Devnet;
    const list = [new PhantomWalletAdapter(), new SolflareWalletAdapter({ network })];
    return IS_LOCAL ? [...list, new LocalDevWalletAdapter()] : list;
  }, []);

  // Built once: a new config object on every render would make Privy re-initialise.
  const privyConfig = useMemo<PrivyClientConfig>(
    () => ({
      appearance: {
        theme: "#F4EEE3",
        accentColor: "#1F4A38",
        walletChainType: "solana-only",
        walletList: ["phantom", "solflare", "backpack"],
        showWalletLoginFirst: false,
      },
      loginMethods: ["email", "wallet"],
      embeddedWallets: { solana: { createOnLogin: "users-without-wallets" } },
      externalWallets: { solana: { connectors: toSolanaWalletConnectors(), chain: WALLET_CHAIN } },
      // RPC for Privy's own wallet UIs (balances, confirmations) on the selected network.
      ...(IS_LOCAL
        ? {}
        : {
            solana: {
              rpcs: {
                [WALLET_CHAIN]: {
                  rpc: createSolanaRpc(RPC_URL),
                  rpcSubscriptions: createSolanaRpcSubscriptions(RPC_URL.replace(/^http/, "ws")),
                  blockExplorerUrl: "https://explorer.solana.com",
                },
              },
            },
          }),
    }),
    [],
  );

  if (!mounted) return null;

  const inner = (
    <ConnectionProvider endpoint={RPC_URL} config={{ commitment: "confirmed" }}>
      <WalletProvider
        wallets={wallets}
        autoConnect
        onError={(err, adapter) => {
          console.error(err);
          setWalletError(describe(err, adapter?.name));
        }}
      >
        <Combined privy={privy} walletError={walletError} setWalletError={setWalletError}>
          {children}
        </Combined>
      </WalletProvider>
    </ConnectionProvider>
  );

  if (!PRIVY_APP_ID) return inner;

  return (
    <PrivyProvider appId={PRIVY_APP_ID} config={privyConfig}>
      <PrivyBridge onChange={setPrivy} />
      {inner}
    </PrivyProvider>
  );
}

/** Lives inside PrivyProvider and reports Privy's state up as a plain object. */
function PrivyBridge({ onChange }: { onChange: (s: PrivySource) => void }) {
  const { ready, authenticated, login, logout, user } = usePrivy();
  const { wallets } = useWallets();
  const { signTransaction } = useSignTransaction();
  const signRef = useRef(signTransaction);
  signRef.current = signTransaction;

  const active = authenticated ? wallets[0] : undefined;
  const address = active?.address;
  const isEmbedded =
    !!user?.email &&
    !!address &&
    user.linkedAccounts.some((a: any) => a.type === "wallet" && a.walletClientType === "privy" && a.address === address);

  useEffect(() => {
    let wallet: AnchorWallet | null = null;
    if (active && address) {
      const toBytes = (tx: Transaction | VersionedTransaction) =>
        new Uint8Array(tx instanceof VersionedTransaction ? tx.serialize() : tx.serialize({ requireAllSignatures: false, verifySignatures: false }));
      const fromBytes = <T extends Transaction | VersionedTransaction>(bytes: Uint8Array, like: T): T =>
        (like instanceof VersionedTransaction ? VersionedTransaction.deserialize(bytes) : Transaction.from(bytes)) as T;
      // One Privy call for all transactions, so the wallet asks for a single approval.
      const signMany = async <T extends Transaction | VersionedTransaction>(txs: T[]): Promise<T[]> => {
        const inputs = txs.map((tx) => ({ transaction: toBytes(tx), wallet: active, chain: WALLET_CHAIN }));
        const res: any = inputs.length === 1 ? await signRef.current(inputs[0]) : await signRef.current(...inputs);
        const outs: { signedTransaction: Uint8Array }[] = Array.isArray(res) ? res : [res];
        return outs.map((o, i) => fromBytes(o.signedTransaction, txs[i]));
      };
      wallet = {
        publicKey: new PublicKey(address),
        signTransaction: async (tx) => (await signMany([tx]))[0],
        signAllTransactions: signMany,
      };
    }
    const sw = (active as any)?.standardWallet;
    onChange({
      ready,
      wallet,
      label: isEmbedded ? `${user?.email?.address ?? "E-mail"} · Privy` : `${sw?.name ?? "Wallet"} · Privy`,
      icon: isEmbedded ? undefined : sw?.icon,
      login: (method) => (method ? login({ loginMethods: [method] }) : login()),
      logout,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, authenticated, address, isEmbedded]);

  return null;
}

function Combined({
  privy,
  walletError,
  setWalletError,
  children,
}: {
  privy: PrivySource | null;
  walletError: string | null;
  setWalletError: (e: string | null) => void;
  children: React.ReactNode;
}) {
  const wa = useWallet();
  const { connection } = useConnection();
  const adapterAnchor = useAnchorWallet();
  const [modalOpen, setModalOpen] = useState(false);
  const [connecting, setConnecting] = useState<string | null>(null);
  const [sol, setSol] = useState<number | null>(null);

  const usePrivyWallet = !!privy?.wallet;
  const wallet = usePrivyWallet ? privy!.wallet : adapterAnchor ?? null;
  const address = wallet?.publicKey.toBase58() ?? null;

  // Close the picker as soon as something connects.
  useEffect(() => {
    if (wallet) {
      setModalOpen(false);
      setConnecting(null);
      setWalletError(null);
    }
  }, [wallet, setWalletError]);

  useEffect(() => {
    if (!wa.connecting && !wa.connected) setConnecting(null);
  }, [wa.connecting, wa.connected]);

  const refreshSol = useCallback(() => {
    if (!address) return setSol(null);
    connection
      .getBalance(new PublicKey(address))
      .then((l) => setSol(l / LAMPORTS_PER_SOL))
      .catch(() => {});
  }, [address, connection]);

  useEffect(() => {
    setSol(null);
    refreshSol();
    const id = setInterval(refreshSol, 10_000);
    return () => clearInterval(id);
  }, [refreshSol]);

  const connectWallet = useCallback(
    (name: string) => {
      setWalletError(null);
      setConnecting(name);
      if (wa.wallet?.adapter.name === name) {
        // Already selected (e.g. a previous attempt was closed): select() would be a no-op, so connect directly.
        if (!wa.connected) wa.connect().catch(() => {});
      } else {
        wa.select(name as WalletName); // autoConnect then opens the wallet
      }
    },
    [wa, setWalletError],
  );

  // ── Login signature ("Sign in with Solana"): proves the connected wallet is yours. ──
  const [authed, setAuthed] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [signInError, setSignInError] = useState<string | null>(null);
  const canSign = !usePrivyWallet && !!wa.signMessage && wa.wallet?.adapter.name !== "Local Dev Wallet";
  const asked = useRef<string | null>(null);

  useEffect(() => {
    setSignInError(null);
    if (!address) return setAuthed(null);
    setAuthed(sessionStorage.getItem(authKey(address)) ? address : null);
  }, [address]);

  const signIn = useCallback(async () => {
    if (!address || !wa.signMessage) return;
    setSigningIn(true);
    setSignInError(null);
    try {
      const message = [
        "Sign in to AgentVault",
        "",
        "This signature proves you own this wallet.",
        "It is not a transaction and costs nothing.",
        "",
        `Wallet: ${address}`,
        `Network: Solana ${CLUSTER_LABEL[CLUSTER]}`,
        `Time: ${new Date().toISOString()}`,
        `Nonce: ${Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("")}`,
      ].join("\n");
      const sig = await wa.signMessage(new TextEncoder().encode(message));
      sessionStorage.setItem(authKey(address), Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join(""));
      setAuthed(address);
    } catch (e: any) {
      const msg: string = e?.message ?? String(e);
      setSignInError(/reject|cancel|denied/i.test(msg) ? "You cancelled the signature request." : msg || "The signature failed.");
    } finally {
      setSigningIn(false);
    }
  }, [address, wa]);

  // Ask for the login signature right after a wallet connects.
  useEffect(() => {
    if (address && canSign && asked.current !== address && !sessionStorage.getItem(authKey(address))) {
      asked.current = address;
      signIn();
    }
  }, [address, canSign, signIn]);

  const disconnect = useCallback(async () => {
    if (address) sessionStorage.removeItem(authKey(address));
    asked.current = null;
    setAuthed(null);
    if (usePrivyWallet) await privy!.logout();
    else await wa.disconnect();
  }, [usePrivyWallet, privy, wa, address]);

  const value: OwnerWalletCtx = {
    wallet,
    label: usePrivyWallet ? privy!.label : wa.wallet?.adapter.name ?? "",
    icon: usePrivyWallet ? privy!.icon : wa.wallet?.adapter.icon,
    sol,
    refreshSol,
    privyEnabled: !!PRIVY_APP_ID,
    privy,
    modalOpen,
    openModal: () => {
      setWalletError(null);
      // With Privy, "Connect wallet" goes straight to Privy's window (email, Phantom, Solflare).
      // Localnet keeps our own picker for the offline Local Dev Wallet.
      if (privy?.ready && !IS_LOCAL) privy.login();
      else setModalOpen(true);
    },
    closeModal: () => setModalOpen(false),
    connectWallet,
    connecting,
    walletError,
    disconnect,
    signedIn: !!wallet && (!canSign || authed === address),
    signingIn,
    signInError,
    signIn,
  };

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}
