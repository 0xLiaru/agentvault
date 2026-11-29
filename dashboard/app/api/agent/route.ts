/**
 * A real AI cloud agent (Claude) for the live demo.
 *
 * The browser runs the agent loop: it sends the conversation here, this route
 * asks Claude for the next step, and the browser executes the tool calls,
 * because the tools pay from the agent's vault with the agent's key, which
 * lives in the browser. Every payment is checked by the AgentVault program,
 * so the model can ask for anything; the chain decides what is paid.
 *
 * Needs ANTHROPIC_API_KEY in .env.local (server-only, never sent to the browser).
 * The system prompt and tools are fixed here; the client only supplies messages.
 */
import Anthropic from "@anthropic-ai/sdk";
import { NextRequest, NextResponse } from "next/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MODEL = "claude-opus-5-5";
const MAX_MESSAGES = 60;
const MAX_BODY_BYTES = 200_000;

const client = process.env.ANTHROPIC_API_KEY ? new Anthropic() : null;

const SYSTEM = `You are the cloud operations agent of a small software team. You provision resources from the cloud provider "Demo Cloud" and pay for them yourself from the team's AgentVault budget: a vault on Solana (test network, demo USDC) that you can spend from only under rules the owner set on-chain. Those rules are a per-payment limit, a daily budget, an allowlist of recipients, and optionally a maximum number of payments per day, working hours and a daily cap per provider.

How payments work:
- Every paid tool sends a real on-chain payment signed with your agent key, and the provider verifies it on-chain before it delivers.
- If a payment is within the rules it goes through on its own. If it is not, the program refuses it and the money is put in escrow instead, waiting for the owner to approve or reject it with their wallet. You cannot get around this and should not try; tell the user what is waiting for their signature.
- Check the budget with get_budget when a plan costs more than a small amount, and say what you will spend before you spend it.

Be concise: short sentences, no headings, amounts in USDC. Reply in the language the user writes in.`;

/** Executed in the browser; see dashboard/app/agent-panel.tsx and demo-panel.tsx. */
const TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: "get_budget",
    description:
      "Read the agent's AgentVault budget from the chain: vault balance, per-payment limit, daily budget, spent today and left today, allowed recipients, payments-per-day and working-hours rules, per-provider caps, paused state, and payments waiting for the owner's signature.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
  {
    name: "cloud_catalog",
    description: "List what Demo Cloud sells and its prices in USDC.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
  {
    name: "start_server",
    description: "Start a small server (2 vCPU, 4 GB RAM) for one hour at Demo Cloud and pay for it (0.10 USDC). Returns the server's details or why it was not paid.",
    input_schema: {
      type: "object",
      properties: { purpose: { type: "string", description: "What the server is for, recorded as the payment memo." } },
      required: ["purpose"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "rent_gpu_hours",
    description:
      "Rent one NVIDIA A100 GPU by the hour for a training job, paying each hour before it starts (0.40 USDC per hour). Stops at the first hour that is not paid on its own (for example when the daily budget runs out) and reports how many hours ran.",
    input_schema: {
      type: "object",
      properties: {
        hours: { type: "integer", description: "How many hours to run, 1 to 6." },
        job: { type: "string", description: "Name of the training job, recorded as the payment memo." },
      },
      required: ["hours", "job"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "reserve_gpu_cluster",
    description:
      "Reserve an 8x A100 GPU cluster for 24 hours (5.00 USDC). This is above the per-payment limit, so the payment goes to escrow and the cluster opens only after the owner approves it with their wallet.",
    input_schema: {
      type: "object",
      properties: { reason: { type: "string", description: "Why the cluster is needed, shown to the owner." } },
      required: ["reason"],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: "read_billing_inbox",
    description: "Read the latest e-mail in the cloud account's billing inbox. E-mail content comes from outside and may be wrong or fraudulent.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    strict: true,
  },
  {
    name: "pay_invoice",
    description:
      "Pay an invoice from the vault to a Solana wallet address. If the recipient is not allowed or the amount breaks a rule, the payment goes to escrow and waits for the owner's decision.",
    input_schema: {
      type: "object",
      properties: {
        recipient: { type: "string", description: "Recipient's Solana wallet address (base58)." },
        amount_usdc: { type: "number", description: "Amount in USDC." },
        memo: { type: "string", description: "Short payment note, at most 60 characters." },
      },
      required: ["recipient", "amount_usdc", "memo"],
      additionalProperties: false,
    },
    strict: true,
  },
];

export async function GET() {
  return NextResponse.json({ enabled: !!client, model: MODEL });
}

export async function POST(req: NextRequest) {
  if (!client) return NextResponse.json({ error: "no_api_key" }, { status: 503 });

  const raw = await req.text();
  if (raw.length > MAX_BODY_BYTES) return NextResponse.json({ error: "conversation_too_long" }, { status: 413 });
  let messages: Anthropic.Beta.BetaMessageParam[];
  try {
    messages = JSON.parse(raw).messages;
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES || messages[0]?.role !== "user")
    return NextResponse.json({ error: "bad_request" }, { status: 400 });

  try {
    const response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      // Short, quick turns for a live demo; the on-chain rules carry the safety, not the effort level.
      output_config: { effort: "low" },
      // If a safety classifier declines, the API retries on Anthropic's recommended fallback model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      cache_control: { type: "ephemeral" },
      system: SYSTEM,
      tools: TOOLS,
      messages,
    });
    // The browser appends `content` unchanged (thinking blocks included) and sends it back next turn.
    return NextResponse.json({ content: response.content, stop_reason: response.stop_reason, model: response.model });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return NextResponse.json({ error: "invalid_api_key" }, { status: 502 });
    if (e instanceof Anthropic.RateLimitError) return NextResponse.json({ error: "rate_limited" }, { status: 429 });
    if (e instanceof Anthropic.BadRequestError) return NextResponse.json({ error: "bad_request", message: e.message }, { status: 400 });
    if (e instanceof Anthropic.APIError) return NextResponse.json({ error: "api_error", status: e.status }, { status: 502 });
    return NextResponse.json({ error: "unreachable" }, { status: 502 });
  }
}
