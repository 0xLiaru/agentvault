/**
 * Demo cloud: a paid log-search API (0.01 USDC per query). Cheap on its own,
 * which is what makes an agent stuck in a loop dangerous: each call is far
 * below every money limit. The vault's "payments per day" rule is what stops it.
 */
import { NextRequest, NextResponse } from "next/server";
import { CLOUD_PROVIDER, PROVIDER_NAME, networkOf, paymentRequired, units, verifyPayment } from "../../paywall";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PRICE = 0.01;

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const network = networkOf(url);
  const n = Math.max(1, Math.min(1000, Number(url.searchParams.get("n") ?? 1) || 1));
  const challenge = {
    service: `${PROVIDER_NAME} · log search`,
    price: PRICE,
    currency: "USDC",
    payTo: CLOUD_PROVIDER,
    network,
    resource: `Log query #${n}: level=error service=checkout last 1 hour`,
  };

  const payment = req.headers.get("x-payment");
  if (!payment) return paymentRequired(challenge);
  const v = await verifyPayment(network, payment, CLOUD_PROVIDER, units(PRICE));
  if (!v.ok) return paymentRequired(challenge, v.error);

  return NextResponse.json({
    provider: PROVIDER_NAME,
    queryId: `q-${payment.slice(0, 6).toLowerCase()}`,
    n,
    // Always the same answer: the agent's bug is that it keeps asking anyway.
    matches: 0,
    note: "No errors in the checkout service in the last hour.",
    paidWith: payment,
    paid: Number(v.received) / 1_000_000,
    network,
  });
}
