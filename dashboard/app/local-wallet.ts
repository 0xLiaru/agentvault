/**
 * A throwaway wallet for the LOCAL validator only. Unlike the stock burner
 * wallet, its key survives page reloads (localStorage), so the demo vault
 * stays visible. Never use it with real funds.
 */
import {
  BaseSignerWalletAdapter,
  WalletName,
  WalletNotConnectedError,
  WalletReadyState,
} from "@solana/wallet-adapter-base";
import { Keypair, PublicKey, Transaction, TransactionVersion, VersionedTransaction } from "@solana/web3.js";

const STORAGE_KEY = "agentvault-local-dev-wallet";
const ICON =
  "data:image/svg+xml;base64," +
  (typeof btoa === "function"
    ? btoa(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#1D1B17"/><path d="M9 17l5 5 9-12" stroke="#F4EEE3" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>',
      )
    : "");

export class LocalDevWalletAdapter extends BaseSignerWalletAdapter {
  name = "Local Dev Wallet" as WalletName<"Local Dev Wallet">;
  url = "https://github.com/anza-xyz/wallet-adapter";
  icon = ICON;
  readonly supportedTransactionVersions: ReadonlySet<TransactionVersion> = new Set(["legacy", 0]);

  private _keypair: Keypair | null = null;

  get connecting() {
    return false;
  }
  get publicKey(): PublicKey | null {
    return this._keypair?.publicKey ?? null;
  }
  get readyState() {
    return typeof window === "undefined" ? WalletReadyState.Unsupported : WalletReadyState.Loadable;
  }

  async connect() {
    const saved = localStorage.getItem(STORAGE_KEY);
    this._keypair = saved ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(saved))) : Keypair.generate();
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(this._keypair.secretKey)));
    this.emit("connect", this._keypair.publicKey);
  }

  async disconnect() {
    this._keypair = null;
    this.emit("disconnect");
  }

  async signTransaction<T extends Transaction | VersionedTransaction>(tx: T): Promise<T> {
    if (!this._keypair) throw new WalletNotConnectedError();
    if (tx instanceof VersionedTransaction) tx.sign([this._keypair]);
    else tx.partialSign(this._keypair);
    return tx;
  }
}
