/**
 * Optional Telegram alert when a payment waits for the owner's signature.
 * Enabled by TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env.local (server-only);
 * without them this route does nothing and the app relies on desktop notifications.
 */
import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN ?? "";
const CHAT = process.env.TELEGRAM_CHAT_ID ?? "";
const APP_URL = process.env.APP_PUBLIC_URL ?? "http://localhost:3000";

export async function GET() {
  return NextResponse.json({ telegram: !!(TOKEN && CHAT) });
}

export async function POST(req: NextRequest) {
  if (!TOKEN || !CHAT) return new NextResponse(null, { status: 204 });
  const { title, body } = (await req.json().catch(() => ({}))) as { title?: string; body?: string };
  const text = `${String(title ?? "AgentVault").slice(0, 120)}\n${String(body ?? "").slice(0, 500)}\n\nApprove or reject: ${APP_URL}`;
  const res = await fetch(`https://api.telegram.org/bot${TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: CHAT, text, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  return NextResponse.json({ sent: !!res?.ok });
}
