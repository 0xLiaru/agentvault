/**
 * Reads a vault's history straight from the chain: every transaction that
 * touched the vault account, decoded into AgentVault program events.
 */
import { BN, EventParser } from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";
import type { AgentVaultClient } from "../lib/sdk";
import { hoursLabel } from "./policy";

export type ActivityKind =
  | "created"
  | "deposit"
  | "withdraw"
  | "payment"
  | "requested"
  | "approved"
  | "rejected"
  | "paused"
  | "resumed"
  | "limits"
  | "allowed"
  | "disallowed"
  | "policy";

export type ActivityRow = {
  key: string;
  signature: string;
  time: number | null;
  kind: ActivityKind;
  amount?: BN;
  counterparty?: PublicKey;
  memo?: string;
  detail?: string;
};

const norm = (s: string) => s.replace(/_/g, "").toLowerCase();

export async function loadActivity(client: AgentVaultClient, vault: PublicKey, limit = 30): Promise<ActivityRow[]> {
  const conn = client.program.provider.connection;
  const sigs = await conn.getSignaturesForAddress(vault, { limit }, "confirmed");
  const ok = sigs.filter((s) => !s.err);
  if (ok.length === 0) return [];

  const txs = await conn.getTransactions(
    ok.map((s) => s.signature),
    { maxSupportedTransactionVersion: 0, commitment: "confirmed" },
  );
  const parser = new EventParser(client.program.programId, client.program.coder);
  const rows: ActivityRow[] = [];

  txs.forEach((tx, i) => {
    const logs = tx?.meta?.logMessages;
    if (!logs) return;
    const signature = ok[i].signature;
    const time = tx.blockTime ?? ok[i].blockTime ?? null;
    let n = 0;
    for (const ev of parser.parseLogs(logs)) {
      const d = ev.data as any;
      if (d.vault && !new PublicKey(d.vault).equals(vault)) continue;
      const base = { key: `${signature}:${n++}`, signature, time };
      switch (norm(ev.name)) {
        case "vaultcreated":
          rows.push({ ...base, kind: "created" });
          break;
        case "deposited":
          rows.push({ ...base, kind: "deposit", amount: d.amount, counterparty: d.from });
          break;
        case "withdrawn":
          rows.push({ ...base, kind: "withdraw", amount: d.amount });
          break;
        case "paymentmade":
          rows.push({ ...base, kind: "payment", amount: d.amount, counterparty: d.recipient, memo: d.memo });
          break;
        case "approvalrequested":
          rows.push({ ...base, kind: "requested", amount: d.amount, counterparty: d.recipient, memo: d.memo, detail: `#${d.id}` });
          break;
        case "approvalresolved":
          rows.push({ ...base, kind: d.approved ? "approved" : "rejected", detail: `#${d.id}` });
          break;
        case "pausechanged":
          rows.push({ ...base, kind: d.paused ? "paused" : "resumed" });
          break;
        case "limitsupdated":
          rows.push({ ...base, kind: "limits", detail: `per payment ${fmt(d.perTxLimit ?? d.per_tx_limit)} · daily ${fmt(d.dailyLimit ?? d.daily_limit)}` });
          break;
        case "allowlistchanged":
          rows.push({ ...base, kind: d.added ? "allowed" : "disallowed", counterparty: d.recipient });
          break;
        case "policyupdated": {
          const max = d.maxPaymentsPerDay ?? d.max_payments_per_day ?? 0;
          const from = d.activeFromHour ?? d.active_from_hour ?? 0;
          const to = d.activeToHour ?? d.active_to_hour ?? 0;
          const caps = (d.recipientCaps ?? d.recipient_caps ?? []) as { dailyCap?: BN; daily_cap?: BN }[];
          rows.push({
            ...base,
            kind: "policy",
            detail: [
              max ? `at most ${max} payments a day` : "no limit on payments a day",
              from === to ? "any time" : `${hoursLabel(from, to)} (local)`,
              caps.length ? `${caps.length} provider cap${caps.length > 1 ? "s" : ""}` : "no provider caps",
            ].join(" · "),
          });
          break;
        }
      }
    }
  });

  return rows;
}

const fmt = (b: BN) => (Number(b.toString()) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 4 });
