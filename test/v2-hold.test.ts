import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { startStandIn, type StandIn } from "@armoriq/sdk/plugin/testing";
import { hostFor, type ArmorHost } from "../src/host.ts";
import { readyEdge } from "../src/io/edge.ts";
import { GuardDenied, Runtime } from "../src/runtime.ts";
import { OWN_TOOL_NAMES } from "../src/tools/intent.ts";
import type { CompiledPolicy, Login, Plan, SessionID } from "../src/types.ts";
import { login } from "./io/helpers/stub.ts";
import { fakeRuntime, type FakeRuntime } from "./support/intent-harness.ts";
import { agentWith, entry } from "./support/v2-docs.ts";

const permit: CompiledPolicy = { hash: "h", intentRequired: true, evaluate: () => ({ effect: "permit", ruleId: null, reason: "" }) };

const sid = "ses_hold" as SessionID;
const args = { filePath: "/w/hello.txt", content: "hi" };

let standIn: StandIn;
let me: Login;
let rt: FakeRuntime;
let host: ArmorHost;

const routed = (name: string) => standIn.requests.filter((r) => r.route === name);
const rows = () => rt.auditRows as Record<string, any>[];
const held = { allowed: false, enforcementAction: "hold", reason: "hold:write#0", approval: { delegationId: "req-42" } };

async function setState(state: Record<string, unknown>): Promise<void> {
  const store = rt.keeper.storeFor(readyEdge(me)!);
  const record = (await store.read(sid))!;
  expect(await store.update(sid, record.generation, (r) => ({ ...r, state: state as any }))).toBe(true);
}

async function registerPlan(plan: Plan): Promise<void> {
  rt.sessions.setPlan(sid, plan, { status: "pending" });
  const r = await rt.keeper.register(me, sid, plan);
  expect(r.kind).toBe("active");
}

beforeEach(async () => {
  standIn = await startStandIn();
  process.env.ARMORIQ_PROXY_URL = standIn.url;
  process.env.ARMORIQ_CSRG_URL = standIn.url;
  standIn.answer("mint", (req) => ({
    status: 200,
    body: {
      success: true,
      jwt_token: "jwt-1",
      plan_id: "plan-7",
      plan_hash: (req.body as { plan_hash?: unknown }).plan_hash,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      policy_validation: { validated: true, allowed_tools: [], denied_tools: [] },
    },
  }));
  me = login(standIn.url, `ak_live_hold_${crypto.randomUUID()}`);
  const r: any = await fakeRuntime(me, permit);
  Object.setPrototypeOf(r, Runtime.prototype);
  Object.assign(r, {
    pending: new Map(),
    messageModel: new Map(),
    traces: { record() {} },
    builtin: { armoriqDir: "/home/u/.armoriq", ownTools: new Set(OWN_TOOL_NAMES), shadowedTools: r.shadowedTools },
  });
  rt = r;
  rt.setBundle(agentWith([entry("Floor", "org", "active", { bash: "block" }), entry("No writes", "agent", "active", { write: "hold" })]));
  host = hostFor(rt, rt.log);
  rt.sessions.open(sid, null, "enforce");
  await registerPlan({ id: "", hash: "ph", goal: "write hello", steps: [{ action: "read", tool: "read" }, { action: "write", tool: "write" }], revision: 1, registeredInMessage: "m1" });
});

afterEach(async () => {
  await rt.keeper.stop();
  await standIn.close();
  delete process.env.ARMORIQ_PROXY_URL;
  delete process.env.ARMORIQ_CSRG_URL;
});

async function attempt(tool: string, callId: string) {
  try {
    await host.toolBefore({ sessionId: sid, callId, tool, args });
    return null;
  } catch (error) {
    if (!(error instanceof GuardDenied)) throw error;
    return error;
  }
}

describe("a v2 hold on OpenCode", () => {
  test("is checked once through the SDK with the kept token and stopped with the approval id", async () => {
    standIn.answer("check", () => ({ status: 200, body: held }));
    const denied = await attempt("write", "c1");
    expect(denied?.message).toBe(
      'ArmorIQ: ArmorIQ policy "No writes" holds write for approval (write#0). Approval request req-42 is waiting for another workspace member. ' +
        "This call was not run; retry it with the same arguments after the request is approved.",
    );
    expect(routed("mint")).toHaveLength(1);
    expect(routed("check")).toHaveLength(1);
    expect(routed("check")[0]!.body).toEqual({ token: "jwt-1", mcp: "opencode", tool: "write", arguments: args, session_id: sid, user_email: "dev@example.com" });
    expect(rows()).toEqual([expect.objectContaining({ status: "blocked", plan_id: "plan-7", tool: "write" })]);
    expect(rows()[0]!.error_message).toContain("approval request req-42");
    expect(rt.notes).toContainEqual({ status: 200 });
  });

  test("the retry sends the approval it was filed under, runs once allowed, and advances the plan", async () => {
    standIn.answer("check", () => ({ status: 200, body: held }));
    await attempt("write", "c1");
    standIn.answer("check", () => ({ status: 200, body: { allowed: true, enforcementAction: "allow", reason: "approved_delegation" } }));
    expect(await attempt("write", "c2")).toBeNull();
    expect((routed("check")[1]!.body as { delegation_id?: unknown }).delegation_id).toBe("req-42");
    expect(rt.sessions.get(sid).stepCursor).toBe(2);
    host.toolAfter({ callId: "c2", tool: "write" }, "Wrote file successfully.");
    expect(rows().at(-1)).toEqual(expect.objectContaining({ status: "success", plan_id: "plan-7", step_index: 1 }));
  });

  test("a backend block, such as a rejected request, blocks the call", async () => {
    standIn.answer("check", () => ({ status: 200, body: { allowed: false, enforcementAction: "block", reason: "delegation_rejected" } }));
    const denied = await attempt("write", "c3");
    expect(denied?.decision).toMatchObject({ kind: "deny", code: "policy_v2_block" });
    expect(denied?.message).toContain("delegation_rejected");
    expect(rows()).toEqual([expect.objectContaining({ status: "blocked" })]);
  });

  test("a hold with no approval id stays held and says nothing was filed", async () => {
    standIn.answer("check", () => ({ status: 200, body: { allowed: false, enforcementAction: "hold", reason: "no_approver" } }));
    const denied = await attempt("write", "c4");
    expect(denied?.decision.kind === "hold" && denied.decision.requestId).toBeUndefined();
    expect(denied?.message).toContain("ArmorIQ did not file an approval request (no_approver)");
  });

  test("fails closed as a hold when the check errors, and notes the outcome", async () => {
    standIn.answer("check", () => ({ status: 500, body: { message: "boom" } }));
    const denied = await attempt("write", "c5");
    expect(denied?.decision.kind).toBe("hold");
    expect(denied?.message).toContain("the ArmorIQ check failed");
    expect(rows()).toEqual([expect.objectContaining({ status: "blocked" })]);
    expect(rt.notes.some((n) => n instanceof Error)).toBe(true);
  });

  test("a rate-limited check holds with the wait ArmorIQ asked for", async () => {
    standIn.answer("check", () => ({ status: 429, headers: { "retry-after": "7" } }));
    const denied = await attempt("write", "c6");
    expect(denied?.decision.kind).toBe("hold");
    expect(denied?.message).toContain("ArmorIQ asked to wait 7 s");
  });

  test("a token still being issued holds for a retry without a check, a mint or a posture note", async () => {
    await setState({ kind: "pending", plan: {}, planHash: "ph", attempts: 1, nextAttemptAt: Date.now() + 60_000 });
    const notes = rt.notes.length;
    const denied = await attempt("write", "c7");
    expect(denied?.decision.kind).toBe("hold");
    expect(denied?.message).toContain("intent token is not ready yet");
    expect(routed("check")).toHaveLength(0);
    expect(routed("mint")).toHaveLength(1);
    expect(rt.notes).toHaveLength(notes);
  });

  test("an expired token holds for a retry without a check", async () => {
    const store = rt.keeper.storeFor(readyEdge(me)!);
    const record = (await store.read(sid))!;
    expect(record.state.kind).toBe("active");
    const active = record.state as Extract<typeof record.state, { kind: "active" }>;
    await setState({ ...active, token: { ...active.token, expiresAt: Math.floor(Date.now() / 1000) - 60 } });
    const notes = rt.notes.length;
    const denied = await attempt("write", "c7e");
    expect(denied?.decision.kind).toBe("hold");
    expect(denied?.message).toContain("intent token is not ready yet");
    expect(routed("check")).toHaveLength(0);
    expect(rt.notes).toHaveLength(notes);
  });

  test("a plan too large to sign blocks and asks for a new plan", async () => {
    await setState({ kind: "too_large", plan: {}, planHash: "ph" });
    const denied = await attempt("write", "c7t");
    expect(denied?.decision).toMatchObject({ kind: "deny", code: "intent_plan_missing" });
    expect(denied?.message).toContain("ArmorIQ cannot sign this session's plan because it is too large. Call register_intent_plan, then retry");
    expect(routed("check")).toHaveLength(0);
  });

  test("a store with no plan for the session blocks and asks for a new plan", async () => {
    await setState({ kind: "no_plan" });
    const denied = await attempt("write", "c7n");
    expect(denied?.decision).toMatchObject({ kind: "deny", code: "intent_plan_missing" });
    expect(denied?.message).toContain("this session has no intent plan to file the approval under. Call register_intent_plan, then retry");
    expect(routed("check")).toHaveLength(0);
  });

  test("a revoked token blocks and asks for a new plan", async () => {
    standIn.answer("revoke", () => ({ status: 200, body: { trustId: "t", delta: "d" } }));
    expect(await rt.keeper.revoke(me, sid, "done")).toEqual({ ok: true, revoked: true });
    const notes = rt.notes.length;
    const denied = await attempt("write", "c8");
    expect(denied?.decision).toMatchObject({ kind: "deny", code: "intent_plan_missing" });
    expect(denied?.message).toContain("this session's intent token was revoked. Call register_intent_plan, then retry");
    expect(routed("check")).toHaveLength(0);
    expect(rt.notes).toHaveLength(notes);
  });

  test("after trust_revoke and a new plan, the retry checks under the new token and files a fresh approval", async () => {
    standIn.answer("check", () => ({ status: 200, body: held }));
    await attempt("write", "c8a");
    standIn.answer("revoke", () => ({ status: 200, body: { trustId: "t", delta: "d" } }));
    expect(await rt.keeper.revoke(me, sid, "done")).toEqual({ ok: true, revoked: true });
    standIn.answer("mint", (req) => ({
      status: 200,
      body: {
        success: true,
        jwt_token: "jwt-2",
        plan_id: "plan-8",
        plan_hash: (req.body as { plan_hash?: unknown }).plan_hash,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        policy_validation: { validated: true, allowed_tools: [], denied_tools: [] },
      },
    }));
    await registerPlan({ id: "", hash: "ph2", goal: "write hello again", steps: [{ action: "write", tool: "write" }], revision: 2, registeredInMessage: "m2" });
    standIn.answer("check", (req) =>
      (req.body as { token?: unknown }).token === "jwt-1"
        ? { status: 401, body: { error: "token_revoked" } }
        : { status: 200, body: { ...held, approval: { delegationId: "req-43" } } },
    );
    const denied = await attempt("write", "c8b");
    const retry = routed("check").at(-1)!.body as { token?: unknown; delegation_id?: unknown };
    expect(retry.token).toBe("jwt-2");
    expect(retry.delegation_id).toBeUndefined();
    expect(denied?.message).toContain("Approval request req-43");
  });

  test("without a token there is nothing to file under, so the model is told to register a plan", async () => {
    rt.sessions.setPlan(sid, rt.sessions.get(sid).plan!, null);
    const denied = await attempt("write", "c9");
    expect(denied?.decision).toMatchObject({ kind: "deny", code: "intent_plan_missing" });
    expect(routed("check")).toHaveLength(0);
  });

  test("a v2 block never reaches the backend", async () => {
    const denied = await attempt("bash", "c10");
    expect(denied?.decision).toMatchObject({ kind: "deny", code: "policy_v2_block", policy: { policy_name: "Floor" } });
    expect(routed("check")).toHaveLength(0);
  });
});

describe("an MCP review hold", () => {
  const tool = "team_notes_read_note";

  beforeEach(async () => {
    rt.setBundle(agentWith([], {
      tools: [{ name: "read_note", server: "team_notes", schemaHash: null, capabilities: [], reviewRequired: true }],
    }));
    await registerPlan({ id: "", hash: "ph-review", goal: "read a note", steps: [{ action: "read", tool }], revision: 1, registeredInMessage: "m1" });
  });

  test("stays held when ArmorIQ holds the registered server and tool", async () => {
    standIn.answer("check", () => ({ status: 200, body: { allowed: false, enforcementAction: "hold", reason: "review", approval: { delegationId: "req-9" } } }));
    expect((await attempt(tool, "review-1"))?.message).toContain("Approval request req-9");
    expect(routed("check")).toHaveLength(1);
    expect(routed("check")[0]!.body).toMatchObject({ tool: "read_note", mcp: "team_notes" });
    expect(routed("check")[0]!.body).not.toHaveProperty("agent_id");
    standIn.answer("check", () => ({ status: 200, body: { allowed: true, enforcementAction: "allow", reason: "approved_delegation" } }));
    expect(await attempt(tool, "review-2")).toBeNull();
  });

  test("runs when ArmorIQ answers a plain allow, since the server holds review-required tools itself", async () => {
    standIn.answer("check", () => ({ status: 200, body: { allowed: true, enforcementAction: "allow", reason: "allowed" } }));
    expect(await attempt(tool, "review-3")).toBeNull();
    expect(routed("check")).toHaveLength(1);
    expect(routed("check")[0]!.body).toMatchObject({ tool: "read_note", mcp: "team_notes" });
    expect(routed("check")[0]!.body).not.toHaveProperty("agent_id");
    expect((routed("check")[0]!.body as { delegation_id?: unknown }).delegation_id).toBeUndefined();
  });
});
