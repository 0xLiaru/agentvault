/**
 * Demo cloud: reserves an 8× A100 cluster for 24 hours (5.00 USDC). That is
 * above the agent's per-payment limit, so the payment waits in escrow until the
 * owner signs; the owner's approval transaction is accepted as the payment.
 */
import { NextRequest, NextResponse } from "next/server";
import { CLOUD_PROVIDER, PROVIDER_NAME, networkOf, paymentRequired, units, verifyPayment } from "../../paywall";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PRICE = 5;

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const network = networkOf(url);
  const challenge = {
    service: `${PROVIDER_NAME} · GPU cluster`,
    price: PRICE,
    currency: "USDC",
    payTo: CLOUD_PROVIDER,
    network,
    resource: "8× NVIDIA A100 80GB cluster · 24-hour reservation",
  };

  const payment = req.headers.get("x-payment");
  if (!payment) return paymentRequired(challenge);
  const v = await verifyPayment(network, payment, CLOUD_PROVIDER, units(PRICE));
  if (!v.ok) return paymentRequired(challenge, v.error);

  const start = new Date();
  return NextResponse.json({
    provider: PROVIDER_NAME,
    clusterId: `gpu-cluster-${payment.slice(0, 6).toLowerCase()}`,
    gpus: "8× NVIDIA A100 80GB",
    region: "eu-central (demo)",
    status: "rezerve edildi",
    startsAt: start.toISOString(),
    endsAt: new Date(start.getTime() + 24 * 3600_000).toISOString(),
    paidWith: payment,
    paid: Number(v.received) / 1_000_000,
    network,
  });
}
