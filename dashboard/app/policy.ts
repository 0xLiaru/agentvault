/**
 * A vault's optional extra rules (payments per day, active hours, per-provider
 * daily caps), as the program applies them. The program is the judge; these
 * helpers only mirror its logic to explain a decision in the UI.
 */
import { BN } from "@anchor-lang/core";
import type { PublicKey } from "@solana/web3.js";
import type { PolicyAccount } from "../lib/sdk";
import { fmtNum } from "./config";

export type Check = { label: string; pass: boolean };

const ui = (b: BN) => Number(b.toString()) / 1e6;
const f2 = (n: number) => fmtNum(n, 2, 2);

/** Hours between UTC and this browser's clock. The program counts in UTC. */
export const utcOffset = () => Math.round(-new Date().getTimezoneOffset() / 60);
export const toLocalHour = (utc: number) => (((utc + utcOffset()) % 24) + 24) % 24;
export const toUtcHour = (local: number) => (((local - utcOffset()) % 24) + 24) % 24;
const hh = (h: number) => `${String(h).padStart(2, "0")}:00`;

/** "09:00–18:00" in local time, or "any time". */
export function hoursLabel(fromUtc: number, toUtc: number) {
  return fromUtc === toUtc ? "any time" : `${hh(toLocalHour(fromUtc))}–${hh(toLocalHour(toUtc))}`;
}

export function inActiveHours(fromUtc: number, toUtc: number, now = new Date()) {
  const h = now.getUTCHours();
  if (fromUtc === toUtc) return true;
  return fromUtc < toUtc ? h >= fromUtc && h < toUtc : h >= fromUtc || h < toUtc;
}

const sameDay = (p: PolicyAccount) => p.currentDay.toNumber() === Math.floor(Date.now() / 86_400_000);

/** Payments made today under the policy (the counter resets at 00:00 UTC). */
export const paymentsToday = (p: PolicyAccount) => (sameDay(p) ? p.paymentsToday : 0);

/** A recipient's cap and what it has received today, or null when it has no cap. */
export function capFor(p: PolicyAccount, recipient: PublicKey) {
  const c = p.recipientCaps.find((x) => x.recipient.equals(recipient));
  return c ? { cap: c.dailyCap, spent: sameDay(p) ? c.spentToday : new BN(0) } : null;
}

/** The checks the program will run for this payment, beyond the vault's own limits. */
export function policyChecks(p: PolicyAccount | null, recipient: PublicKey, amount: number): Check[] {
  if (!p) return [];
  const checks: Check[] = [];
  if (p.activeFromHour !== p.activeToHour) {
    checks.push({
      label: `Within working hours (${hoursLabel(p.activeFromHour, p.activeToHour)})`,
      pass: inActiveHours(p.activeFromHour, p.activeToHour),
    });
  }
  if (p.maxPaymentsPerDay > 0) {
    const n = paymentsToday(p);
    checks.push({ label: `Payments today (${n}/${p.maxPaymentsPerDay})`, pass: n < p.maxPaymentsPerDay });
  }
  const c = capFor(p, recipient);
  if (c) {
    const left = Math.max(0, ui(c.cap) - ui(c.spent));
    checks.push({ label: `Within the provider cap (${f2(left)} left)`, pass: amount <= left + 1e-9 });
  }
  return checks;
}

/** One line for the policy strip, e.g. "10 payments a day · 09:00–18:00 · 1 provider cap". */
export function policySummary(p: PolicyAccount | null) {
  if (!p) return { count: 0, text: "None set" };
  const parts: string[] = [];
  if (p.maxPaymentsPerDay > 0) parts.push(`${p.maxPaymentsPerDay} payments a day`);
  if (p.activeFromHour !== p.activeToHour) parts.push(hoursLabel(p.activeFromHour, p.activeToHour));
  if (p.recipientCaps.length) parts.push(`${p.recipientCaps.length} provider cap${p.recipientCaps.length > 1 ? "s" : ""}`);
  return { count: parts.length, text: parts.length ? parts.join(" · ") : "None set" };
}
