import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BundleAgent } from "../../src/core/v2-decision.ts";
import type { Runtime } from "../../src/runtime.ts";
import type { StepIdentity } from "../../src/state/keeper.ts";
import type { CompiledPolicy, Decision, Login, Plan, Session, ToolCall } from "../../src/types.ts";
import { reanchorDelta } from "../../bench/lib/stub-backend.ts";
import { decide as realDecide } from "../../src/core/decide.ts";

const OWN = new Set(["register_intent_plan", "policy_read", "trust_reanchor", "trust_revoke"]);

// The deciding policy layer is covered in policy-v2.test.ts; intent tests compare the decision alone.
export function decide(session: Session, root: Session, call: Omit<ToolCall, "sessionId" | "callId">, policy = allowAllPolicy()): Decision {
  const { policy: _decidedBy, ...decision } = realDecide({
    policy,
    session,
    root,
    call: { sessionId: session.id, callId: crypto.randomUUID(), ...call },
    now: Date.now(),
    builtin: { armoriqDir: "/nonexistent", ownTools: OWN, shadowedTools: new Set<string>() },
  });
  return decision;
}

export function allowAllPolicy(forbid: readonly string[] = []): CompiledPolicy {
  return {
    hash: "policy-hash-test",
    intentRequired: true,
    evaluate: (call) =>
      forbid.includes(call.tool)
        ? { effect: "forbid", ruleId: `deny-${call.tool}`, reason: `${call.tool} is forbidden` }
        : { effect: "permit", ruleId: null, reason: "" },
  };
}

export type StubRequest = { path: string; body: any; at: number };
export type StubReply = { status?: number; delayMs?: number; body?: unknown };

// Logging stand-in for the ArmorIQ backend on 127.0.0.1. Replies are queued per path; the default is success.
export function startStubBackend() {
  const requests: StubRequest[] = [];
  const queued = new Map<string, StubReply[]>();
  let planSeq = 0;
  const routes: Record<string, (body: unknown) => Response> = {
    "/v1/tokens": () => {
      planSeq += 1;
      return Response.json({
        success: true,
        jwt_token: `jwt-${planSeq}`,
        plan_id: `plan-${planSeq}`,
        plan_hash: `hash-${planSeq}`,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        policy_validation: { validated: true, allowed_tools: [], denied_tools: [] },
      });
    },
    "/v1/trust/reanchor": (body) => Response.json({ trustId: "trust-reanchor", delta: reanchorDelta(body) }),
    "/v1/trust/revoke": () => Response.json({ trustId: "trust-revoke", delta: "d" }),
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const body = await req.json().catch(() => null);
      requests.push({ path: url.pathname, body, at: Date.now() });
      const queuedReply = await replyWith(queued.get(url.pathname)?.shift() ?? {});
      return queuedReply ?? routes[url.pathname]?.(body) ?? Response.json({ message: "not found" }, { status: 404 });
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  return {
    url,
    requests,
    queue(pathname: string, ...replies: StubReply[]) {
      queued.set(pathname, [...(queued.get(pathname) ?? []), ...replies]);
    },
    paths: () => requests.map((r) => r.path),
    stop: () => server.stop(true),
    login: (): Login => ({
      backend: url,
      apiKey: "ak_test_intent",
      userId: "user-1",
      orgId: "org-1",
      email: "dev@example.com",
      deviceId: "device-1",
      deviceName: "test",
    }),
  };
}

// A queued reply with only a delay falls through to the default route.
async function replyWith(reply: StubReply): Promise<Response | null> {
  if (reply.delayMs) await Bun.sleep(reply.delayMs);
  if (reply.status && reply.status >= 400) return Response.json(reply.body ?? { message: `stub ${reply.status}` }, { status: reply.status });
  return reply.body ? Response.json(reply.body, { status: reply.status ?? 200 }) : null;
}

export type FakeRuntime = Runtime & { auditRows: unknown[]; notes: unknown[]; warnings: string[]; signedOut: string[]; setLogin(l: Login | null): void; setPolicy(p: CompiledPolicy): void; setBundle(agent: BundleAgent | undefined | null): void };

// Only the Runtime members the intent tools and /armor touch.
export async function fakeRuntime(
  login: Login | null,
  policy = allowAllPolicy(),
  dirs = { sessions: mkdtempSync(path.join(tmpdir(), "aoc-sessions-")), keeper: mkdtempSync(path.join(tmpdir(), "aoc-keeper-")) },
): Promise<FakeRuntime> {
  const { createSessionStore } = await import("../../src/state/sessions.ts");
  const { createKeeper } = await import("../../src/state/keeper.ts");
  let current = login;
  let pol = policy;
  let bundleAgent: BundleAgent | undefined | null = undefined;
  const bundleView = () => (bundleAgent === null ? { status: "missing", writesBlocked: false } : { status: "cached", agent: bundleAgent, ageMs: 0, writesBlocked: false });
  const mode = (): "enforce" | "monitor" => (current ? "enforce" : "monitor");
  const auditRows: unknown[] = [];
  const warnings: string[] = [];
  const signedOut: string[] = [];
  const log = { info() {}, warn: (m: string) => void warnings.push(m), error: (m: string) => void warnings.push(m) };
  const sessions = createSessionStore(dirs.sessions, mode);
  const notes: unknown[] = [];
  const posture = { of: () => ({ kind: "ok" }), note: (_login: unknown, outcome: unknown) => void notes.push(outcome) };
  const self: { planStep?: StepIdentity } = {};
  const rt = {
    sessions,
    keeper: createKeeper({
      dataDir: dirs.keeper,
      sessions,
      login: () => current,
      posture: posture as never,
      log,
      tickMs: 3_600_000,
      registerWaitMs: 2_000,
      identify: (tool) => self.planStep?.(tool) ?? { mcp: "opencode", tool },
    }),
    policy: { current: () => pol, stop() {} },
    bundle: {
      current: async () => bundleView(),
      view: () => bundleView(),
      peek: () => bundleView(),
      stop() {},
    },
    audit: { enqueue: (row: unknown) => void auditRows.push(row) },
    credentials: { current: () => current, markRelogin() {}, stop() {} },
    posture,
    shadowedTools: new Set<string>(),
    // These tests cover Block; workspace Monitor has its own (org-monitor.test.ts).
    org: { current: () => ({ mode: "enforce", notices: false }), known: () => true, refresh: async () => {} },
    noticeListeners: new Set(),
    orgReady: new Map(),
    orgSettled: async () => {},
    onNotice: () => () => {},
    log,
    login: () => current,
    refused: () => null,
    triggers: new Map(),
    triggerFor: () => undefined,
    mode,
    auditRows,
    notes,
    warnings,
    signedOut,
    setLogin: (l: Login | null) => {
      current = l;
    },
    setPolicy: (p: CompiledPolicy) => {
      pol = p;
    },
    // null: no bundle fetched yet; undefined: the bundle has no entry for this agent.
    setBundle: (agent: BundleAgent | undefined | null) => {
      bundleAgent = agent;
    },
  };
  self.planStep = (tool) => {
    const own = (rt as { planStep?: StepIdentity }).planStep;
    return own ? own.call(rt, tool) : { mcp: "opencode", tool };
  };
  return rt as unknown as FakeRuntime;
}

export const planArgs = (...tools: string[]) => ({
  goal: `use ${tools.join(", ")}`,
  steps: tools.map((t) => ({ action: t, description: `run ${t}`, arguments: {} })),
});

export type { Plan };
