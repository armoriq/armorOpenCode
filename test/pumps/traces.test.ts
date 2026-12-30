import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { startStandIn, type StandIn } from "@armoriq/sdk-next/plugin/testing";
import { createTracePump, type TracePump } from "../../src/pumps/traces.ts";
import type { Log, Login, SessionID, ToolCall, TurnEvent } from "../../src/types.ts";
import pkg from "../../package.json" with { type: "json" };
import { memoryLog } from "../io/helpers/stub.ts";
import { startStubBackend, waitFor, type StubBackend } from "./stub-backend.ts";

const log: Log = process.env.DEBUG_TRACES ? { info: console.log, warn: console.log, error: console.log } : { info() {}, warn() {}, error() {} };
const sid = "ses_trace" as SessionID;

let stub: StubBackend;
let standIn: StandIn | undefined;
const pumps: TracePump[] = [];

function pump(login: Login = stub.login(), logTo: Log = log) {
  const p = createTracePump({ login: () => login, log: logTo }, { intervalMs: 60_000 });
  pumps.push(p);
  p.start();
  return p;
}

const call = (callId: string, tool: string, args: Record<string, unknown>): ToolCall => ({ sessionId: sid, callId, tool, args });

function turn(p: TracePump, t0: number) {
  const read = call("call_1", "read", { filePath: "/work/a.ts" });
  const write = call("call_2", "write", { filePath: "/work/b.ts", content: "x" });
  const events: TurnEvent[] = [
    { kind: "prompt", sessionId: sid, text: "fix the bug", at: t0 },
    { kind: "decision", call: read, decision: { kind: "allow", stepIndex: 0, paramMismatch: false }, at: t0 + 10 },
    { kind: "result", call: read, status: "success", output: "file body", at: t0 + 20 },
    {
      kind: "decision",
      call: write,
      decision: { kind: "deny", code: "intent_drift", reason: "write not in plan", ruleId: null },
      at: t0 + 30,
    },
    { kind: "turn_end", sessionId: sid, at: t0 + 40 },
  ];
  for (const e of events) p.record(e);
  p.kick();
}

beforeEach(() => {
  delete process.env.ARMORIQ_PROXY_URL;
  delete process.env.ARMORIQ_CSRG_URL;
  stub = startStubBackend();
});

afterEach(async () => {
  await Promise.all(pumps.splice(0).map((p) => p.stop()));
  stub.stop();
  await standIn?.close();
  standIn = undefined;
  delete process.env.ARMORIQ_PROXY_URL;
  delete process.env.ARMORIQ_CSRG_URL;
});

describe("trace pump against a stub lease and OTLP receiver", () => {
  test("a turn with one allowed and one drift-blocked call exports a root span with decision and tool children", async () => {
    turn(pump(), Date.now());
    await waitFor(() => stub.spans.length >= 4, 10_000, "exported spans");
    await Bun.sleep(100);

    if (process.env.DEBUG_TRACES) console.log(JSON.stringify(stub.spans, null, 2));
    const root = stub.spans.find((s) => !s.parentSpanId)!;
    expect(root).toBeDefined();
    const children = stub.spans.filter((s) => s.parentSpanId === root.spanId);
    expect(stub.spans.every((s) => s.traceId === root.traceId)).toBe(true);

    expect(root.name).toBe("armoriq.agent.run");
    expect(root.attributes["armoriq.session_id"]).toBe(sid);
    // The SDK writes the "block" decision as "deny" on the wire, as it does for armorClaude.
    expect(children.map((s) => [s.name, s.attributes["armoriq.tool.name"], s.attributes["armoriq.policy.decision"] ?? null, s.attributes["armoriq.policy.reason_code"] ?? null])).toEqual([
      ["armoriq.policy.evaluate", "read", "allow", null],
      ["armoriq.tool", "read", null, null],
      ["armoriq.policy.evaluate", "write", "deny", "intent_drift"],
    ]);
    expect(children[1]!.attributes["armoriq.tool.outcome"]).toBe("success");
    expect(children[2]!.attributes["armoriq.intent_plan_item_status"]).toBe("blocked");
  });

  test("each model step becomes one gen_ai.chat span in its turn, with its model and tokens", async () => {
    const p = pump();
    const t0 = Date.now();
    const entry = { model: "anthropic/claude-sonnet-5", inputTokens: 120, outputTokens: 30, cacheReadTokens: 400, cacheWriteTokens: 10 };
    const step = { sessionId: sid, messageId: "msg_1", partId: "prt_1", at: t0 + 15, repo: "/work", entry, reasoningTokens: 5 };
    const events: TurnEvent[] = [
      { kind: "prompt", sessionId: sid, text: "fix the bug", at: t0 },
      { kind: "model", step, at: t0 + 15 },
      { kind: "turn_end", sessionId: sid, at: t0 + 40 },
    ];
    for (const e of events) p.record(e);
    p.kick();
    await waitFor(() => stub.spans.some((s) => s.name === "gen_ai.chat"), 10_000, "a model span");

    const root = stub.spans.find((s) => !s.parentSpanId)!;
    const models = stub.spans.filter((s) => s.name === "gen_ai.chat");
    expect(models).toHaveLength(1);
    expect(models[0]!.parentSpanId).toBe(root.spanId);
    expect(models[0]!.spanId).toBe(createHash("sha256").update("msg_1:prt_1").digest("hex").slice(0, 16));
    expect(models[0]!.attributes).toMatchObject({
      "gen_ai.request.model": "anthropic/claude-sonnet-5",
      "gen_ai.usage.input_tokens": 120,
      "gen_ai.usage.output_tokens": 30,
      "gen_ai.usage.cache_read_tokens": 400,
      "gen_ai.usage.cache_write_tokens": 10,
    });
  });

  test("no span leaves the process when the lease turns capture off", async () => {
    stub.setLease({ captureMode: "off", revision: 2 });
    turn(pump(), Date.now());
    await waitFor(() => stub.calls.lease > 0, 10_000, "lease request");
    await Bun.sleep(1_000);
    expect(stub.calls.traces).toBe(0);
    expect(stub.spans).toEqual([]);
  });
});

describe("where traces go", () => {
  test("the lease and the spans go to the proxy the login pairs with, never to the login origin", async () => {
    standIn = await startStandIn();
    standIn.answer("telemetryLease", () => ({
      status: 200,
      body: { captureMode: "metadata", revision: 1, expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
    }));
    process.env.ARMORIQ_PROXY_URL = standIn.url;
    process.env.ARMORIQ_CSRG_URL = standIn.url;
    turn(pump(), Date.now());
    const sent = (route: string) => standIn!.requests.filter((r) => r.route === route);
    await waitFor(() => sent("traces").length > 0, 10_000, "spans at the proxy");

    const lease = sent("telemetryLease")[0]!;
    expect(lease.method).toBe("GET");
    expect(lease.headers["x-api-key"]).toBe(stub.login().apiKey);
    expect(lease.headers["x-armoriq-client"]).toBe(`armoropencode/${pkg.version}`);
    expect(sent("traces")[0]!.path).toBe("/v1/traces");
    expect(standIn.requests.every((r) => r.route === "telemetryLease" || r.route === "traces")).toBe(true);
    expect(stub.calls).toMatchObject({ lease: 0, traces: 0, other: [] });
  });

  test("a login with no proxy sends nothing and says so once", async () => {
    const { log: memory, lines } = memoryLog();
    const p = pump(stub.login({ backend: "https://login.unpaired.invalid" }), memory);
    turn(p, Date.now());
    turn(p, Date.now() + 100);
    await waitFor(() => lines.some((l) => l.message.includes("no proxy")), 5_000, "the warning");
    await Bun.sleep(100);
    expect(lines.filter((l) => l.message.includes("no proxy"))).toHaveLength(1);
    expect(stub.calls).toMatchObject({ lease: 0, traces: 0, other: [] });
  });

  test("an unpaired login warns once even after the user switches away and back", async () => {
    const { log: memory, lines } = memoryLog();
    const unpaired = stub.login({ backend: "https://login.unpaired.invalid" });
    let current = unpaired;
    const p = createTracePump({ login: () => current, log: memory }, { intervalMs: 60_000 });
    pumps.push(p);
    p.start();
    const warnings = () => lines.filter((l) => l.message.includes("no proxy"));
    turn(p, Date.now());
    await waitFor(() => warnings().length > 0, 5_000, "the first warning");
    await Bun.sleep(50);
    current = stub.login();
    turn(p, Date.now() + 100);
    await waitFor(() => stub.calls.traces > 0, 10_000, "spans from the paired login");
    await Bun.sleep(50);
    current = unpaired;
    turn(p, Date.now() + 200);
    await Bun.sleep(200);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]!.level).toBe("warn");
  });
});

describe("hot path cost", () => {
  test("record() p95 stays under 20 us", () => {
    const login = stub.login();
    const p = createTracePump({ login: () => login, log }, { intervalMs: 60_000 });
    pumps.push(p);
    const c = call("call_x", "bash", { command: "ls" });
    const samples: number[] = [];
    for (let i = 0; i < 4_000; i++) {
      const e: TurnEvent = { kind: "decision", call: c, decision: { kind: "allow", stepIndex: null, paramMismatch: false }, at: i };
      const t = Bun.nanoseconds();
      p.record(e);
      samples.push(Bun.nanoseconds() - t);
    }
    samples.sort((x, y) => x - y);
    const p95us = samples[Math.floor(samples.length * 0.95)]! / 1000;
    console.log(`record(): p50 ${(samples[samples.length >> 1]! / 1000).toFixed(2)} us, p95 ${p95us.toFixed(2)} us`);
    expect(p95us).toBeLessThan(20);
  });
});
