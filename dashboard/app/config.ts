/**
 * Network selection happens in the browser (header switch, ?network=…, or
 * NEXT_PUBLIC_NETWORK as the default), so one build serves every network.
 * The app renders client-side only (see Providers), so reading localStorage
 * here never causes a hydration mismatch.
 */
export type Cluster = "localnet" | "devnet" | "testnet" | "mainnet";

export const NETWORKS: Exclude<Cluster, "mainnet">[] = ["testnet", "devnet", "localnet"];
const STORAGE_KEY = "agentvault-network";

// Testnet: publicnode for everything the app does all the time (reads, sends,
// statuses); the official RPC rate-limits by IP. publicnode blocks
// getProgramAccounts, so vault discovery uses DISCOVERY_RPCS.
const RPCS: Record<Cluster, string> = {
  localnet: "http://127.0.0.1:8899",
  devnet: process.env.NEXT_PUBLIC_DEVNET_RPC || "https://api.devnet.solana.com",
  testnet: process.env.NEXT_PUBLIC_TESTNET_RPC || "https://solana-testnet-rpc.publicnode.com",
  mainnet: "https://api.mainnet-beta.solana.com",
};
const DISCOVERY_RPCS: Record<Cluster, string> = {
  localnet: "http://127.0.0.1:8899",
  devnet: "https://api.devnet.solana.com",
  testnet: "https://api.testnet.solana.com",
  mainnet: "https://api.mainnet-beta.solana.com",
};

function pickCluster(): Cluster {
  const fallback = (NETWORKS as string[]).includes(process.env.NEXT_PUBLIC_NETWORK ?? "")
    ? (process.env.NEXT_PUBLIC_NETWORK as Cluster)
    : "testnet";
  if (typeof window === "undefined") return fallback;
  const fromUrl = new URLSearchParams(window.location.search).get("network");
  if (fromUrl && (NETWORKS as string[]).includes(fromUrl)) {
    localStorage.setItem(STORAGE_KEY, fromUrl);
    return fromUrl as Cluster;
  }
  const saved = localStorage.getItem(STORAGE_KEY);
  return saved && (NETWORKS as string[]).includes(saved) ? (saved as Cluster) : fallback;
}

export const CLUSTER: Cluster = pickCluster();
export const RPC_URL = RPCS[CLUSTER];
export const DISCOVERY_RPC_URL = DISCOVERY_RPCS[CLUSTER];

/** Vaults this browser created or opened, per network and owner (no getProgramAccounts needed). */
const vaultsKey = (owner: string) => `agentvault-vaults:${CLUSTER}:${owner}`;
export function knownVaults(owner: string): string[] {
  try {
    return JSON.parse(localStorage.getItem(vaultsKey(owner)) ?? "[]");
  } catch {
    return [];
  }
}
export function rememberVaults(owner: string, vaults: string[]) {
  const all = Array.from(new Set([...knownVaults(owner), ...vaults]));
  localStorage.setItem(vaultsKey(owner), JSON.stringify(all));
}
export const PRIVY_APP_ID = process.env.NEXT_PUBLIC_PRIVY_APP_ID ?? "";

export const IS_LOCAL = CLUSTER === "localnet";
/** Test clusters get the agent simulator; mainnet never does. */
export const IS_TEST_CLUSTER = CLUSTER !== "mainnet";

export const CLUSTER_LABEL: Record<Cluster, string> = {
  localnet: "Localnet",
  devnet: "Devnet",
  testnet: "Testnet",
  mainnet: "Mainnet",
};

/** Chain id that wallets (Phantom, Privy) use for this cluster. */
export const WALLET_CHAIN = (CLUSTER === "mainnet" ? "solana:mainnet" : CLUSTER === "testnet" ? "solana:testnet" : "solana:devnet") as
  | "solana:mainnet"
  | "solana:devnet"
  | "solana:testnet";

/** Circle USDC where it exists; elsewhere the simulator mints a demo USDC. */
export const DEFAULT_MINT =
  CLUSTER === "mainnet"
    ? "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
    : CLUSTER === "devnet"
      ? "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"
      : "";

/** One-time program deployment is paid by this CLI wallet (see scripts/deploy-when-funded.mjs). */
/** Display names for well-known addresses: the demo cloud provider's billing wallet. */
export const KNOWN_NAMES: Record<string, string> = {
  CAx4LWD4yQSGcM1u2WdVP2pRfhMj8CUbCWQL4BPeExtn: "Demo Cloud",
};

export const DEPLOYER = "7YBS8VgCArGz7qzqsQfjYNNxiev2YneEc17KboCMTcLq";
/** What the deployer needs to upgrade the program in place (a buffer it gets back, plus a larger program account). */
export const UPGRADE_COST_SOL = 1.2;
/**
 * The build with extra rules (policies) is larger than 343 KB; the first testnet build was 305 KB.
 * A program account shorter than this still runs the old build.
 */
export const POLICY_PROGRAM_MIN_DATA = 343_000;
export const DEPLOY_COST_SOL = 1.7;

/** Token amount of an SPL token account via getAccountInfo (some RPCs block getTokenAccountBalance). */
export async function tokenAmount(conn: import("@solana/web3.js").Connection, account: import("@solana/web3.js").PublicKey): Promise<bigint> {
  const info = await conn.getAccountInfo(account);
  if (!info || info.data.length < 72) return 0n;
  return Buffer.from(info.data).readBigUInt64LE(64);
}

/** Number and time format (0.50 · 1,250.00); amount inputs accept both 0.5 and 0,5. */
export const LOCALE = "en-US";
export const fmtNum = (n: number, min = 2, max = 4) => n.toLocaleString(LOCALE, { minimumFractionDigits: min, maximumFractionDigits: max });

export function setNetwork(c: Cluster) {
  localStorage.setItem(STORAGE_KEY, c);
  window.location.href = window.location.pathname;
}

function explorerQuery() {
  if (CLUSTER === "localnet") return `?cluster=custom&customUrl=${encodeURIComponent(RPC_URL)}`;
  if (CLUSTER === "mainnet") return "";
  return `?cluster=${CLUSTER}`;
}
export const explorerTx = (sig: string) => `https://explorer.solana.com/tx/${sig}${explorerQuery()}`;
export const explorerAddress = (addr: string) => `https://explorer.solana.com/address/${addr}${explorerQuery()}`;
