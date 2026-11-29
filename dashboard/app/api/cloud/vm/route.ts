/**
 * Demo cloud: starts a small server for one hour (0.10 USDC) once the payment
 * is verified on-chain. The server is simulated; the payment check is real.
 */
import { NextRequest, NextResponse } from "next/server";
import { CLOUD_PROVIDER, PROVIDER_NAME, networkOf, paymentRequired, units, verifyPayment } from "../../paywall";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const PRICE = 0.1;

export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const network = networkOf(url);
  const challenge = {
    service: `${PROVIDER_NAME} · server`,
    price: PRICE,
    currency: "USDC",
    payTo: CLOUD_PROVIDER,
    network,
    resource: "Small server (2 vCPU · 4 GB RAM) · 1 hour",
  };

  const payment = req.headers.get("x-payment");
  if (!payment) return paymentRequired(challenge);
  const v = await verifyPayment(network, payment, CLOUD_PROVIDER, units(PRICE));
  if (!v.ok) return paymentRequired(challenge, v.error);

  const start = new Date();
  return NextResponse.json({
    provider: PROVIDER_NAME,
    instanceId: `vm-${payment.slice(0, 8).toLowerCase()}`,
    type: "2 vCPU · 4 GB RAM",
    region: "eu-central (demo)",
    ip: `10.24.${(payment.charCodeAt(0) % 200) + 10}.${(payment.charCodeAt(1) % 200) + 10}`,
    status: "running",
    startedAt: start.toISOString(),
    endsAt: new Date(start.getTime() + 3600_000).toISOString(),
    paidWith: payment,
    paid: Number(v.received) / 1_000_000,
    network,
  });
}
