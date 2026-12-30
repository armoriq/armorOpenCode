import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { startStandIn, type StandIn } from "@armoriq/sdk/plugin/testing";
import { reanchorDelta } from "../bench/lib/stub-backend.ts";
import { hostFor, type ArmorHost } from "../src/host.ts";
import type { ToolBefore, V2Context } from "../src/hosts/v2/context.ts";
import { registerGuard } from "../src/hosts/v2/guard.ts";
import { readyEdge } from "../src/io/edge.ts";
import { GuardDenied, Runtime } from "../src/runtime.ts";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { OWN_TOOL_NAMES, registerPlan as registerIntentPlan } from "../src/tools/intent.ts";
import type { CompiledPolicy, Login, Plan, SessionID } from "../src/types.ts";
import { login } from "./io/helpers/stub.ts";
import { fakeRuntime, type FakeRuntime } from "./support/intent-harness.ts";
import { agentWith, entry } from "./support/v2-docs.ts";

const permit: CompiledPolicy = { hash: "h", intentRequired: true, evaluate: () => ({ effect: "permit", ruleId: null, reason: "" }) };

const sid = "ses_hold" as SessionID;
const args = { filePath: "/w/hello.txt", content: "hi" };
const planned = { filePath: "/w/hello.txt", content: { free: null } };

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

async function runtimeOn(dirs?: { sessions: string; keeper: string }): Promise<FakeRuntime> {
  const r: any = await fakeRuntime(me, permit, dirs);
  Object.setPrototypeOf(r, Runtime.prototype);
  Object.assign(r, {
    pending: new Map(),
    messageModel: new Map(),
    traces: { record() {} },
    builtin: { armoriqDir: "/home/u/.armoriq", ownTools: new Set(OWN_TOOL_NAMES), shadowedTools: r.shadowedTools },
  });
  return r;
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
  standIn.answer("reanchor", (req) => ({ status: 200, body: { trustId: "trust-1", delta: reanchorDelta(req.body) } }));
  me = login(standIn.url, `ak_live_hold_${crypto.randomUUID()}`);
  rt = await runtimeOn();
  rt.setBundle(agentWith([entry("Floor", "org", "active", { bash: "block" }), entry("No writes", "agent", "active", { write: "hold" })]));
  host = hostFor(rt, rt.log);
  rt.sessions.open(sid, null, "enforce");
  await registerPlan({ id: "", hash: "ph", goal: "write hello", steps: [{ action: "read", tool: "read", params: {} }, { action: "write", tool: "write", params: planned }], revision: 1, registeredInMessage: "m1" });
});

afterEach(async () => {
  await rt.keeper.stop();
  await standIn.close();
  delete process.env.ARMORIQ_PROXY_URL;
  delete process.env.ARMORIQ_CSRG_URL;
});

async function attempt(tool: string, callId: string, callArgs: Record<string, unknown> = args) {
  try {
    await host.toolBefore({ sessionId: sid, callId, tool, args: callArgs });
    return null;
  } catch (error) {
    if (!(error instanceof GuardDenied)) throw error;
    return error;
  }
}

async function attemptOnV2(callId: string, input: Record<string, unknown>) {
  let before: ((e: ToolBefore) => Promise<void> | void) | undefined;
  const ctx = {
    tool: {
      hook: async (name: string, cb: (e: ToolBefore) => Promise<void> | void) => {
        if (name === "execute.before") before = cb;
        return { dispose: async () => {} };
      },
    },
  } as unknown as V2Context;
  await registerGuard(ctx, host);
  try {
    await before!({ tool: "write", sessionID: sid, agent: "build", messageID: "m2", id: callId, input });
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

  test("a plan ArmorIQ refused blocks, says what it refused, and asks for a new plan", async () => {
    await setState({ kind: "plan_refused", plan: {}, planHash: "ph", path: "/steps/1/arguments/content", message: "must be a JSON value" });
    const denied = await attempt("write", "c7r");
    expect(denied?.decision).toMatchObject({ kind: "deny", code: "intent_plan_missing" });
    expect(denied?.message).toContain("ArmorIQ refused this session's plan (must be a JSON value at /steps/1/arguments/content). Call register_intent_plan, then retry");
    expect(routed("check")).toHaveLength(0);
  });

  test("a held call whose planned value differs is blocked here, names the argument and step, and asks ArmorIQ nothing", async () => {
    const denied = await attempt("write", "c7d", { ...args, filePath: "/w/other.txt" });
    expect(denied?.decision).toMatchObject({ kind: "deny", code: "intent_drift" });
    expect(denied?.message).toContain('the call\'s "filePath" argument differs from the value the step planned (step 2 of the plan, argument_mismatch)');
    expect(routed("check")).toHaveLength(0);
  });

  test("a held call that passes an argument the plan did not state is blocked here", async () => {
    const denied = await attempt("write", "c7e", { ...args, mode: "append" });
    expect(denied?.decision).toMatchObject({ kind: "deny", code: "intent_drift" });
    expect(denied?.message).toContain('"mode" argument is not in that step (step 2 of the plan, argument_not_in_plan)');
    expect(routed("check")).toHaveLength(0);
  });

  test("on OpenCode 2 a drifted path is named by the argument the write tool takes", async () => {
    const denied = await attemptOnV2("c7v", { path: "/w/other.txt", content: "hi" });
    expect(denied?.decision).toMatchObject({ kind: "deny", code: "intent_drift" });
    expect(denied?.message).toContain('the call\'s "path" (filePath) argument differs from the value the step planned (step 2 of the plan, argument_mismatch)');
    expect(routed("check")).toHaveLength(0);
  });

  test("on OpenCode 2 a missing path is named by the argument the write tool takes", async () => {
    const denied = await attemptOnV2("c7w", { content: "hi" });
    expect(denied?.decision).toMatchObject({ kind: "deny", code: "intent_drift" });
    expect(denied?.message).toContain('the call\'s "path" (filePath) argument is planned but missing from the call (step 2 of the plan, argument_missing)');
  });

  test("on OpenCode 2 an argument that is not renamed keeps its name", async () => {
    const denied = await attemptOnV2("c7x", { path: "/w/hello.txt", content: "hi", mode: "append" });
    expect(denied?.decision).toMatchObject({ kind: "deny", code: "intent_drift" });
    expect(denied?.message).toContain('the call\'s "mode" argument is not in that step (step 2 of the plan, argument_not_in_plan)');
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
    await registerPlan({ id: "", hash: "ph2", goal: "write hello again", steps: [{ action: "write", tool: "write", params: planned }], revision: 2, registeredInMessage: "m2" });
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

describe("the trigger of the user's message", () => {
  test("each new prompt is a turn, and the plan registered after it mints and re-anchors with that prompt's trigger", async () => {
    delete (rt as { triggerFor?: unknown }).triggerFor;
    const sha = (text: string) => new Bun.CryptoHasher("sha256").update(text).digest("hex");
    rt.userMessage(sid, "m2", "write hello to a file");
    rt.userMessage(sid, "m2", "write hello to a file");
    expect(rt.triggerFor(sid)).toEqual({ turn: 0, request_sha256: sha("write hello to a file") });
    rt.userMessage(sid, "m3", "now write it twice");
    expect(rt.triggerFor(sid)).toEqual({ turn: 1, request_sha256: sha("now write it twice") });
    const revised: Plan = { id: "", hash: "ph2", goal: "write twice", steps: [{ action: "write", tool: "write", params: planned }, { action: "write", tool: "write", params: planned }], revision: 2, registeredInMessage: "m3" };
    rt.sessions.setPlan(sid, revised, { status: "pending" });
    expect((await rt.keeper.register(me, sid, revised, rt.triggerFor(sid))).kind).toBe("active");
    expect((routed("reanchor").at(-1)!.body as { trigger?: unknown }).trigger).toEqual({ turn: 1, request_sha256: sha("now write it twice") });
  });
});

describe("an MCP review hold", () => {
  const tool = "team_notes_read_note";

  beforeEach(async () => {
    rt.setBundle(agentWith([], {
      tools: [{ name: "read_note", server: "team_notes", schemaHash: null, capabilities: [], reviewRequired: true }],
    }));
    await registerPlan({ id: "", hash: "ph-review", goal: "read a note", steps: [{ action: "read", tool, params: planned }], revision: 1, registeredInMessage: "m1" });
  });

  test("stays held when ArmorIQ holds the registered server and tool", async () => {
    standIn.answer("check", () => ({ status: 200, body: { allowed: false, enforcementAction: "hold", reason: "review", approval: { delegationId: "req-9" } } }));
    expect((await attempt(tool, "review-1"))?.message).toContain("Approval request req-9");
    expect((routed("reanchor").at(-1)!.body as { newPlan: { steps: unknown[] } }).newPlan.steps).toEqual([{ mcp: "team_notes", tool: "read_note", arguments: { filePath: { lit: "/w/hello.txt" }, content: { free: null } } }]);
    expect(routed("check")).toHaveLength(1);
    expect(routed("check")[0]!.body).toMatchObject({ tool: "read_note", mcp: "team_notes" });
    expect(routed("check")[0]!.body).not.toHaveProperty("agent_id");
    standIn.answer("check", () => ({ status: 200, body: { allowed: true, enforcementAction: "allow", reason: "approved_delegation" } }));
    expect(await attempt(tool, "review-2")).toBeNull();
  });

  test("stays held when ArmorIQ answers a plain allow that names no approval", async () => {
    standIn.answer("check", () => ({ status: 200, body: { allowed: true, enforcementAction: "allow", reason: "tools.default" } }));
    const stopped = await attempt(tool, "review-3");
    expect(stopped?.decision).toMatchObject({ kind: "hold", ruleId: "mcp_server.review_required" });
    expect(stopped?.message).toContain("without naming an approval");
    expect(routed("check")).toHaveLength(1);
    expect(routed("check")[0]!.body).toMatchObject({ tool: "read_note", mcp: "team_notes" });
    expect((routed("check")[0]!.body as { delegation_id?: unknown }).delegation_id).toBeUndefined();
  });

  test("runs once approved when its arguments hold text outside ASCII", async () => {
    const note = { filePath: "/w/hello.txt", content: "naïve 日本 \u0007" };
    standIn.answer("check", () => ({ status: 200, body: { allowed: false, enforcementAction: "hold", reason: "review", approval: { delegationId: "req-u" } } }));
    expect((await attempt(tool, "review-4", note))?.message).toContain("Approval request req-u");
    standIn.answer("check", () => ({ status: 200, body: { allowed: true, enforcementAction: "allow", reason: "approved_delegation" } }));
    expect(await attempt(tool, "review-5", note)).toBeNull();
    expect((routed("check")[1]!.body as { delegation_id?: unknown }).delegation_id).toBe("req-u");
  });

  test("two identical retries of one filed call at once run once, and the other stays held", async () => {
    standIn.answer("check", () => ({ status: 200, body: { allowed: false, enforcementAction: "hold", reason: "review", approval: { delegationId: "req-r" } } }));
    expect((await attempt(tool, "review-9"))?.message).toContain("Approval request req-r");
    standIn.answer("check", () => ({ status: 200, body: { allowed: true, enforcementAction: "allow", reason: "approved_delegation" } }));
    const both = await Promise.all([attempt(tool, "review-10"), attempt(tool, "review-11")]);
    expect(both.filter((r) => r === null)).toHaveLength(1);
    expect(both.find((r) => r !== null)?.decision).toMatchObject({ kind: "hold", ruleId: "mcp_server.review_required" });
    expect(routed("check").filter((r) => (r.body as { delegation_id?: unknown }).delegation_id === "req-r")).toHaveLength(1);
  });

  test("a filed call that ArmorIQ then blocks is not run on retry by a plain allow", async () => {
    standIn.answer("check", () => ({ status: 200, body: { allowed: false, enforcementAction: "hold", reason: "review", approval: { delegationId: "req-d" } } }));
    expect((await attempt(tool, "review-6"))?.message).toContain("Approval request req-d");
    standIn.answer("check", () => ({ status: 200, body: { allowed: false, enforcementAction: "block", reason: "denied by admin" } }));
    expect((await attempt(tool, "review-7"))?.decision).toMatchObject({ kind: "deny", code: "policy_v2_block" });
    standIn.answer("check", () => ({ status: 200, body: { allowed: true, enforcementAction: "allow", reason: "tools.default" } }));
    expect((await attempt(tool, "review-8"))?.decision).toMatchObject({ kind: "hold", ruleId: "mcp_server.review_required" });
    expect((routed("check")[2]!.body as { delegation_id?: unknown }).delegation_id).toBeUndefined();
  });
});

describe("an MCP review hold whose plan step was not signed under the server", () => {
  const tool = "team_notes_read_note";
  const unsignedSid = "ses_unsigned" as SessionID;
  const allowAll = () => ({ status: 200, body: { allowed: true, enforcementAction: "allow", reason: "tools.default" } });
  const reviewed = (server: string, name: string) => ({ name, server, schemaHash: null, capabilities: [], reviewRequired: true as const });

  async function planBefore(bundle: Parameters<FakeRuntime["setBundle"]>[0]) {
    rt.sessions.open(unsignedSid, null, "enforce");
    const reply = await registerIntentPlan(rt, { sessionID: unsignedSid, messageID: "m1" }, { goal: "read a note", steps: [{ action: tool, arguments: planned }] }, "");
    expect(reply).toStartWith("Intent registered");
    expect((routed("mint").at(-1)!.body as { plan: { steps: { mcp: string; tool: string }[] } }).plan.steps).toEqual([expect.objectContaining({ mcp: "opencode", tool })]);
    rt.setBundle(bundle);
    standIn.answer("check", allowAll);
  }

  const call = (callId: string) =>
    host.toolBefore({ sessionId: unsignedSid, callId, tool, args }).then(
      () => null,
      (error: unknown) => {
        if (!(error instanceof GuardDenied)) throw error;
        return error;
      },
    );

  test("registered before the workspace listed the tool, it is refused and asks for the plan again, and ArmorIQ is not asked", async () => {
    rt.setBundle(agentWith([], { tools: [] }));
    await planBefore(agentWith([], { tools: [reviewed("team_notes", "read_note")] }));
    const stopped = await call("unsigned-1");
    expect(stopped?.decision).toMatchObject({ kind: "deny", code: "intent_plan_missing", ruleId: "mcp_server.review_required" });
    expect(stopped?.message).toContain("register_intent_plan again");
    expect(routed("check")).toHaveLength(0);
  });

  test("owned by two servers, it stays held as ambiguous, and ArmorIQ is not asked", async () => {
    const both = agentWith([], { tools: [reviewed("team_notes", "read_note"), reviewed("team", "notes_read_note")] });
    rt.setBundle(both);
    await planBefore(both);
    const stopped = await call("unsigned-2");
    expect(stopped?.decision).toMatchObject({ kind: "hold", ruleId: "mcp_server.review_required" });
    expect(stopped?.message).toContain("the MCP tool identity is ambiguous");
    expect(routed("check")).toHaveLength(0);
  });
});

describe("a policy hold on a planned MCP tool", () => {
  const tool = "team_notes_read_note";

  beforeEach(async () => {
    rt.setBundle(agentWith([entry("Ask first", "agent", "active", { "mcp__team_notes__read_note": "hold" })], {
      tools: [{ name: "read_note", server: "team_notes", schemaHash: null, capabilities: [] }],
    }));
    await registerPlan({ id: "", hash: "ph-mcp", goal: "read a note", steps: [{ action: "read", tool, params: planned }], revision: 1, registeredInMessage: "m1" });
  });

  test("asks ArmorIQ about the same server and tool the plan names", async () => {
    standIn.answer("check", () => ({ status: 200, body: held }));
    expect((await attempt(tool, "mcp-1"))?.message).toContain("Approval request req-42");
    const step = (routed("reanchor").at(-1)!.body as { newPlan: { steps: { mcp: string; tool: string }[] } }).newPlan.steps[0]!;
    expect(routed("check")[0]!.body).toMatchObject({ mcp: step.mcp, tool: step.tool });
    expect(step).toMatchObject({ mcp: "team_notes", tool: "read_note" });
  });
});

describe("a planned MCP tool whose workspace identity changes after the plan is signed", () => {
  const tool = "team_notes_read_note";
  const mcpSid = "ses_pinned" as SessionID;
  const dirs = { sessions: "", keeper: "" };
  const signedAs = { mcp: "team_notes", tool: "read_note" };
  const askFirst = entry("Ask first", "agent", "active", { [tool]: "hold", "mcp__team_notes__read_note": "hold", "mcp__notes_v2__read_note": "hold" });
  const movedTo = (server: string) => agentWith([askFirst], { tools: [{ name: "read_note", server, schemaHash: null, capabilities: [] }] });
  const signedSteps = () => (routed("mint").at(-1)!.body as { plan: { steps: { mcp: string; tool: string }[] } }).plan.steps;

  beforeEach(async () => {
    dirs.sessions = mkdtempSync(path.join(tmpdir(), "aoc-sessions-"));
    dirs.keeper = mkdtempSync(path.join(tmpdir(), "aoc-keeper-"));
    await rt.keeper.stop();
    rt = await runtimeOn(dirs);
    host = hostFor(rt, rt.log);
    rt.setBundle(movedTo("team_notes"));
    rt.sessions.open(mcpSid, null, "enforce");
    const reply = await registerIntentPlan(rt, { sessionID: mcpSid, messageID: "m1" }, { goal: "read a note", steps: [{ action: tool, arguments: planned }] }, "");
    expect(reply).toStartWith("Intent registered");
    expect(signedSteps()).toEqual([expect.objectContaining(signedAs)]);
    standIn.answer("check", () => ({ status: 200, body: held }));
  });

  const call = (callId: string, callArgs: Record<string, unknown> = args) =>
    host.toolBefore({ sessionId: mcpSid, callId, tool, args: callArgs }).then(
      () => null,
      (error: unknown) => {
        if (!(error instanceof GuardDenied)) throw error;
        return error;
      },
    );

  test("a held call is checked against the server and tool ArmorIQ signed, not the bundle's new mapping", async () => {
    rt.setBundle(movedTo("notes_v2"));
    expect((await call("pin-1"))?.message).toContain("Approval request req-42");
    expect(routed("check")).toHaveLength(1);
    expect(routed("check")[0]!.body).toMatchObject({ token: "jwt-1", ...signedAs });
    expect((await call("pin-2", { ...args, filePath: "/w/other.txt" }))?.decision).toMatchObject({ kind: "deny", code: "intent_drift" });
    expect(routed("check")).toHaveLength(1);
  });

  test("after a restart under a changed bundle, the stored token is adopted and the held call names the signed identity", async () => {
    await rt.sessions.flush();
    await rt.keeper.stop();
    rt = await runtimeOn(dirs);
    host = hostFor(rt, rt.log);
    rt.setBundle(movedTo("notes_v2"));
    rt.sessions.open(mcpSid, null, "enforce");
    rt.keeper.kick();
    await Bun.sleep(300);
    expect(rt.sessions.get(mcpSid).token).toMatchObject({ status: "active", jwt: "jwt-1" });
    expect((await call("pin-3"))?.message).toContain("Approval request req-42");
    expect(routed("check").at(-1)!.body).toMatchObject({ token: "jwt-1", ...signedAs });
    expect(routed("mint")).toHaveLength(2);
  });

  const reviewed = (server: string, name: string) => ({ name, server, schemaHash: null, capabilities: [], reviewRequired: true as const });

  for (const [server, name] of [["Team.Notes", "read_note"], ["team", "notes_read_note"]] as const) {
    test(`a review hold now named as tool ${name} of server ${server}, not as the plan signed it, is refused and asks for the plan again, and ArmorIQ is not asked`, async () => {
      standIn.answer("check", () => ({ status: 200, body: { allowed: true, enforcementAction: "allow", reason: "tools.default" } }));
      rt.setBundle(agentWith([], { tools: [reviewed(server, name)] }));
      const stopped = await call(`pin-${server}`);
      expect(stopped?.decision).toMatchObject({ kind: "deny", code: "intent_plan_missing", ruleId: "mcp_server.review_required" });
      expect(stopped?.message).toContain(`tool ${name} of server ${server}`);
      expect(routed("check")).toHaveLength(0);
    });
  }

  test("a second server that takes the same name after the plan was signed keeps the review hold as ambiguous, and ArmorIQ is not asked", async () => {
    standIn.answer("check", () => ({ status: 200, body: { allowed: true, enforcementAction: "allow", reason: "tools.default" } }));
    rt.setBundle(agentWith([], { tools: [reviewed("team_notes", "read_note"), reviewed("team", "notes_read_note")] }));
    const stopped = await call("pin-5");
    expect(stopped?.decision).toMatchObject({ kind: "hold", ruleId: "mcp_server.review_required" });
    expect(stopped?.message).toContain("the MCP tool identity is ambiguous");
    expect(routed("check")).toHaveLength(0);
  });
});
