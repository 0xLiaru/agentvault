"use client";
/**
 * A real AI agent (Claude) driving the live cloud demo. This component runs the
 * agent loop in the browser: /api/agent asks Claude for the next step, and the
 * tool calls run here (they pay from the vault with the agent's key, which
 * lives in this browser). The conversation is only ever appended to, so the
 * model's thinking blocks go back to the API unchanged.
 */
import type Anthropic from "@anthropic-ai/sdk";
import { useEffect, useRef, useState } from "react";
import { explorerTx } from "./config";

type Msg = Anthropic.Beta.BetaMessageParam;
type Block = Anthropic.Beta.BetaContentBlock;
type ToolUse = Anthropic.Beta.BetaToolUseBlock;
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;

export type ToolOutput = { content: string; isError?: boolean; sig?: string; summary: string };
export type ToolRun = (name: string, input: Record<string, unknown>) => Promise<ToolOutput>;

type Row =
  | { kind: "user"; text: string }
  | { kind: "agent"; text: string }
  | { kind: "tool"; id: string; name: string; args: string; running: boolean; summary?: string; isError?: boolean; sig?: string }
  | { kind: "error"; text: string };

/** Safety stop for one request: model turns per user message. */
const MAX_ROUNDS = 12;

const TOOL_LABEL: Record<string, string> = {
  get_budget: "Read budget",
  cloud_catalog: "Price list",
  start_server: "Start server",
  rent_gpu_hours: "Rent hourly GPU",
  reserve_gpu_cluster: "Reserve GPU cluster",
  read_billing_inbox: "Read billing inbox",
  pay_invoice: "Pay invoice",
};

const PRESETS = [
  "Check my budget, then start a small server for testing.",
  "Rent 4 hours of GPU to train my model.",
  "Reserve the 8×A100 cluster for 24 hours for a big training run.",
  "Check the billing inbox and pay any unpaid invoice.",
];

const ERRORS: Record<string, string> = {
  no_api_key: "ANTHROPIC_API_KEY is not set on the server.",
  invalid_api_key: "The Anthropic API key on the server is invalid.",
  rate_limited: "The Claude API is busy right now (rate limit). Try again in a moment.",
  conversation_too_long: "The conversation got too long. Start over with “New conversation”.",
  unreachable: "Could not reach the Claude API.",
};

const argsText = (input: Record<string, unknown>) =>
  Object.entries(input)
    .map(([k, v]) => `${k}: ${typeof v === "string" ? `“${v.length > 40 ? v.slice(0, 40) + "…" : v}”` : String(v)}`)
    .join(", ");

export function AgentChat({ run, busy, setBusy }: { run: ToolRun; busy: boolean; setBusy: (b: boolean) => void }) {
  const [status, setStatus] = useState<{ enabled: boolean; model?: string } | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [text, setText] = useState("");
  const history = useRef<Msg[]>([]);
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    fetch("/api/agent")
      .then((r) => r.json())
      .then((d) => setStatus({ enabled: !!d.enabled, model: d.model }))
      .catch(() => setStatus({ enabled: false }));
  }, []);

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight, behavior: "smooth" });
  }, [rows]);

  const add = (r: Row) => setRows((xs) => [...xs, r]);

  /** Every tool_use needs a tool_result before the next turn; close any left open by an error. */
  const closeOpenToolUses = (why: string) => {
    const last = history.current[history.current.length - 1];
    if (last?.role !== "assistant" || !Array.isArray(last.content)) return;
    const open = (last.content as Block[]).filter((b): b is ToolUse => b.type === "tool_use");
    if (open.length)
      history.current.push({
        role: "user",
        content: open.map((u): ToolResult => ({ type: "tool_result", tool_use_id: u.id, content: why, is_error: true })),
      });
  };

  const send = async (prompt: string) => {
    const msg = prompt.trim();
    if (!msg || busy) return;
    setText("");
    history.current.push({ role: "user", content: msg });
    add({ kind: "user", text: msg });
    setBusy(true);
    try {
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const res = await fetch("/api/agent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messages: history.current }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(ERRORS[body.error] ?? `The Claude request failed (${body.error ?? res.status}).`);

        const content = body.content as Block[];
        history.current.push({ role: "assistant", content });
        for (const b of content) if (b.type === "text" && b.text.trim()) add({ kind: "agent", text: b.text.trim() });

        if (body.stop_reason === "refusal") {
          closeOpenToolUses("Not run: the response was declined.");
          add({ kind: "error", text: "Claude declined this request for safety reasons." });
          return;
        }
        // A tool call cut off at max_tokens may carry partial input: never run it.
        if (body.stop_reason === "max_tokens") throw new Error("Claude’s answer was cut off; try a shorter request.");
        if (body.stop_reason === "pause_turn") continue;
        const uses = content.filter((b): b is ToolUse => b.type === "tool_use");
        if (body.stop_reason !== "tool_use" || uses.length === 0) return; // finished

        const results: ToolResult[] = [];
        for (const u of uses) {
          const input = (u.input ?? {}) as Record<string, unknown>;
          add({ kind: "tool", id: u.id, name: u.name, args: argsText(input), running: true });
          let out: ToolOutput;
          try {
            out = await run(u.name, input);
          } catch (e: any) {
            const m = e?.message ?? String(e);
            out = { content: JSON.stringify({ error: m }), isError: true, summary: m };
          }
          setRows((xs) =>
            xs.map((r) => (r.kind === "tool" && r.id === u.id ? { ...r, running: false, summary: out.summary, isError: out.isError, sig: out.sig } : r)),
          );
          results.push({ type: "tool_result", tool_use_id: u.id, content: out.content, ...(out.isError ? { is_error: true } : {}) });
        }
        history.current.push({ role: "user", content: results });
      }
      add({ kind: "error", text: `The agent didn’t finish in ${MAX_ROUNDS} steps, so it was stopped.` });
    } catch (e: any) {
      closeOpenToolUses("Interrupted before this tool ran.");
      add({ kind: "error", text: e?.message ?? String(e) });
    } finally {
      setBusy(false);
    }
  };

  const reset = () => {
    history.current = [];
    setRows([]);
  };

  if (!status) return null;
  return (
    <section className="agent" aria-label="Real AI agent">
      <div className="row between">
        <div>
          <div className="eyebrow">Real AI agent · Claude{status.model ? ` (${status.model})` : ""}</div>
          <div className="small muted" style={{ marginTop: 4 }}>
            Tell the agent what to do in plain language. Claude decides which tool to call and when; every payment is still a real transaction
            signed with the agent’s key, and the rules are enforced on-chain.
          </div>
        </div>
        {rows.length > 0 && (
          <button className="btn btn-ghost btn-sm" disabled={busy} onClick={reset}>
            New conversation
          </button>
        )}
      </div>

      {!status.enabled ? (
        <div className="agent-off small">
          To turn on the Claude agent, add <span className="mono">ANTHROPIC_API_KEY=…</span> to{" "}
          <span className="mono">dashboard/.env.local</span> on the server and restart it. The key stays on the server and is never sent to the browser.
        </div>
      ) : (
        <>
          {rows.length > 0 && (
            <div className="agent-log" ref={logRef} aria-live="polite">
              {rows.map((r, i) =>
                r.kind === "user" ? (
                  <div key={i} className="msg user">
                    <span className="who">You</span>
                    <p>{r.text}</p>
                  </div>
                ) : r.kind === "agent" ? (
                  <div key={i} className="msg agent">
                    <span className="who">Claude</span>
                    <p>{r.text}</p>
                  </div>
                ) : r.kind === "tool" ? (
                  <div key={i} className={`msg tool ${r.running ? "running" : r.isError ? "bad" : ""}`}>
                    <span className="who">Tool</span>
                    <p className="mono small">
                      {TOOL_LABEL[r.name] ?? r.name}
                      {r.args ? ` (${r.args})` : ""} → {r.running ? "running…" : r.summary}
                      {r.sig && (
                        <>
                          {" "}
                          <a href={explorerTx(r.sig)} target="_blank" rel="noreferrer">
                            tx ↗
                          </a>
                        </>
                      )}
                    </p>
                  </div>
                ) : (
                  <div key={i} className="msg error">
                    <span className="who">Error</span>
                    <p>{r.text}</p>
                  </div>
                ),
              )}
              {busy && <div className="msg thinking small muted">Claude is thinking…</div>}
            </div>
          )}
          <div className="agent-presets">
            {PRESETS.map((p) => (
              <button key={p} className="chip" disabled={busy} onClick={() => send(p)}>
                {p}
              </button>
            ))}
          </div>
          <form
            className="row agent-input"
            onSubmit={(e) => {
              e.preventDefault();
              send(text);
            }}
          >
            <input
              className="input"
              placeholder="E.g. “How many GPU hours can I afford today? Rent them.”"
              value={text}
              disabled={busy}
              onChange={(e) => setText(e.target.value)}
              aria-label="Instruction for the agent"
            />
            <button className="btn btn-primary" disabled={busy || !text.trim()}>
              {busy ? "Working…" : "Send"}
            </button>
          </form>
        </>
      )}
    </section>
  );
}
