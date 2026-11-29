/**
 * Demo cloud: rents one GPU by the hour (0.40 USDC per hour) and starts each
 * hour only after its payment is verified on-chain. When the agent's daily
 * budget runs out, the next hour is never paid, so it never starts.
 */
import { NextRequest, NextResponse } from "next/server";
import { CLOUD_PROVIDER, PROVIDER_NAME, networkOf, paymentRequired, units, verifyPayment } from "../../paywall";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PRICE = 0.4;

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const network = networkOf(url);
  const hour = Math.max(1, Math.min(24, Number(url.searchParams.get("hour") ?? 1) || 1));
  const challenge = {
    service: `${PROVIDER_NAME} · hourly GPU`,
    price: PRICE,
    currency: "USDC",
    payTo: CLOUD_PROVIDER,
    network,
    resource: `NVIDIA A100 · model training · hour ${hour}`,
  };

  const payment = req.headers.get("x-payment");
  if (!payment) return paymentRequired(challenge);
  const v = await verifyPayment(network, payment, CLOUD_PROVIDER, units(PRICE));
  if (!v.ok) return paymentRequired(challenge, v.error);

  const start = new Date();
  return NextResponse.json({
    provider: PROVIDER_NAME,
    gpu: "NVIDIA A100 80GB",
    job: "model-training",
    hour,
    status: "running",
    startedAt: start.toISOString(),
    endsAt: new Date(start.getTime() + 3600_000).toISOString(),
    paidWith: payment,
    paid: Number(v.received) / 1_000_000,
    network,
  });
}
