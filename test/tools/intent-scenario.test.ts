import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { allowAllPolicy, decide, fakeRuntime, planArgs, startStubBackend, type FakeRuntime } from "../support/intent-harness.ts";
import type { SessionID } from "../../src/types.ts";
import { judged } from "../../src/state/posture.ts";
import { until } from "../io/helpers/stub.ts";

const { registerPlan } = await import("../../src/tools/intent.ts");
const { hostFor } = await import("../../src/host.ts");
const { intentTools: v1Tools } = await import("../../src/hosts/v1/tools.ts");
const intentTools = (r: FakeRuntime) => v1Tools(hostFor(r, r.log));

const sid = (s: string) => s as SessionID;
let stub: ReturnType<typeof startStubBackend>;
let rt: FakeRuntime;

const ctx = (sessionID: string, messageID = "m1") => ({ sessionID, messageID });
const open = (id: string, parent: string | null = null) => rt.sessions.open(sid(id), parent ? sid(parent) : null, rt.mode());
const callDecision = (id: string, tool: string) => decide(rt.sessions.get(sid(id)), rt.sessions.root(sid(id)), { tool, args: {} });

beforeAll(async () => {
  stub = startStubBackend();
  rt = await fakeRuntime(stub.login());
});

afterAll(() => stub.stop());

describe("intent scenario against a logging stub backend", () => {
  test("register [bash]: in-plan bash allowed, write is intent_drift", async () => {
    open("A");
    const reply = await registerPlan(rt, ctx("A"), planArgs("bash"), "");
    expect(reply).toStartWith("Intent registered: 1 steps.");
    expect(stub.paths()).toEqual(["/v1/tokens"]);
    const sent = stub.requests[0]!.body;
    expect(sent.agent_id).toBe("opencode");
    expect(sent.user_id).toBe("user-1");
    expect(sent.expires_in).toBe(3600);
    expect(sent.plan.steps.map((s: any) => s.tool)).toEqual(["bash"]);

    expect(callDecision("A", "bash")).toEqual({ kind: "allow", stepIndex: 0, paramMismatch: false });
    expect(callDecision("A", "write")).toMatchObject({ kind: "deny", code: "intent_drift" });
    expect(rt.sessions.get(sid("A")).plan?.id).toBe("plan-1");
  });

  test("a revision without a reason is refused and sends nothing", async () => {
    const before = stub.requests.length;
    const reply = await registerPlan(rt, ctx("A", "m2"), planArgs("bash", "write"), "  ");
    expect(reply).toContain('Pass a "reason"');
    expect(stub.requests.length).toBe(before);
  });

  test("a revision with a reason re-anchors the session's token onto the new plan and sends no audit row", async () => {
    rt.sessions.beginMessage(sid("A"), "m2");
    const before = stub.requests.length;
    const reply = await registerPlan(rt, ctx("A", "m2"), planArgs("bash", "write"), "need to write the report");
    expect(reply).toStartWith("Intent revised (revision 2): 2 steps.");
    const sent = stub.requests.slice(before);
    expect(sent.map((r) => r.path)).toEqual(["/v1/trust/reanchor"]);
    expect(sent[0]!.body).toMatchObject({ planId: "plan-1", token: "jwt-1" });
    expect(sent[0]!.body.newPlan.steps.map((s: any) => s.tool)).toEqual(["bash", "write"]);

    const plan = rt.sessions.get(sid("A")).plan!;
    expect(rt.auditRows).toEqual([]);
    expect(plan.id).toBe("plan-1");
    expect(callDecision("A", "write")).toEqual({ kind: "allow", stepIndex: 1, paramMismatch: false });
  });

  test("third revision in the same user message is refused; a new message resets the limit", async () => {
    const second = await registerPlan(rt, ctx("A", "m2"), planArgs("bash", "write", "edit"), "also edit");
    expect(second).toStartWith("Intent revised (revision 3)");
    const before = stub.requests.length;
    const third = await registerPlan(rt, ctx("A", "m2"), planArgs("bash"), "loop");
    expect(third).toContain("at most 2 revisions");
    expect(stub.requests.length).toBe(before);
    expect(rt.sessions.get(sid("A")).plan!.revision).toBe(3);

    rt.sessions.beginMessage(sid("A"), "m3");
    expect(await registerPlan(rt, ctx("A", "m3"), planArgs("bash", "write", "edit", "task"), "user asked for more")).toStartWith("Intent revised (revision 4)");
  });

  test("a planless second session is intent_plan_missing, not the first session's plan", () => {
    open("B");
    expect(callDecision("B", "bash")).toMatchObject({ kind: "deny", code: "intent_plan_missing" });
  });

  test("slow backend (1.5 s): register waits then succeeds, and nothing is allowed off-plan meanwhile", async () => {
    open("C");
    stub.queue("/v1/tokens", { delayMs: 1500 });
    const before = stub.requests.length;
    const started = Date.now();
    const pending = registerPlan(rt, ctx("C"), planArgs("bash"), "");
    const during: string[] = [];
    for (let i = 0; i < 5; i++) {
      await Bun.sleep(250);
      for (const tool of ["bash", "write"]) {
        const d = callDecision("C", tool);
        during.push(d.kind === "deny" ? d.code : d.kind);
      }
    }
    expect(new Set(during)).toEqual(new Set(["intent_plan_missing"]));
    const reply = await pending;
    expect(Date.now() - started).toBeGreaterThanOrEqual(1400);
    expect(reply).toStartWith("Intent registered");
    expect(stub.requests.slice(before).map((r) => r.path)).toEqual(["/v1/tokens"]);
    expect(callDecision("C", "bash").kind).toBe("allow");
    expect(callDecision("C", "write")).toMatchObject({ kind: "deny", code: "intent_drift" });
  }, 10_000);

  test("a rejected key leaves the plan without a token and tells posture", async () => {
    open("D");
    stub.queue("/v1/tokens", { status: 401, body: { code: "key_rejected", message: "Invalid or expired API key" } });
    const reply = await registerPlan(rt, ctx("D"), planArgs("bash"), "");
    expect(reply).toContain("has not issued its intent token yet (InvalidTokenException: Token issuance failed: Invalid or expired API key");
    expect(reply).not.toContain("ak_test_intent");
    expect(rt.notes.some((n) => (judged(n) as Error).name === "KeyRejectedError")).toBe(true);
    expect(rt.sessions.get(sid("D")).token).toEqual({ status: "pending" });
    expect(callDecision("D", "bash")).toMatchObject({ kind: "deny", code: "intent_plan_missing" });
  });

  test("a plan_format refusal at /version tells the model not to register again and the user to update, not that it is still issuing", async () => {
    open("D2");
    stub.queue("/v1/tokens", { status: 400, body: { error: "plan_format", path: "/version", message: "This server takes plan version 2." } });
    const reply = await registerPlan(rt, ctx("D2"), planArgs("bash"), "");
    expect(reply).toStartWith("Plan not registered: ArmorIQ does not accept plans in the format this version of ArmorOpenCode sends (This server takes plan version 2.)");
    expect(reply).toContain("Do not register the plan again");
    expect(reply).toContain("ArmorOpenCode needs an update");
    expect(reply).not.toContain("call register_intent_plan again");
    expect(reply).not.toContain("keeps trying");
    expect(reply).not.toContain("has not issued");
    expect(rt.sessions.get(sid("D2")).plan).toBeNull();
    const blocked = callDecision("D2", "bash");
    expect(blocked).toMatchObject({ kind: "deny", code: "intent_plan_missing" });
    expect(blocked.kind === "deny" && blocked.reason).not.toContain("still issuing");
  });

  test("a plan_format refusal of one argument names it and asks for that part of the plan to be corrected", async () => {
    open("D3");
    stub.queue("/v1/tokens", { status: 400, body: { error: "plan_format", path: "/steps/0/arguments/command", message: "must be a JSON value" } });
    const reply = await registerPlan(rt, ctx("D3"), planArgs("bash"), "");
    expect(reply).toBe("Plan not registered: ArmorIQ refused the plan at /steps/0/arguments/command: must be a JSON value. Correct that part of the plan and call register_intent_plan again.");
    expect(rt.sessions.get(sid("D3")).plan).toBeNull();
  });

  test("a step that states no arguments is rejected before any request, with what the step must say", async () => {
    open("D4");
    const before = stub.requests.length;
    const reply = await registerPlan(rt, ctx("D4"), { goal: "write it", steps: [{ action: "write" }] }, "");
    expect(reply).toStartWith("Plan rejected: Step 1 (write) states no arguments.");
    expect(reply).toContain('{"free": null}');
    expect(stub.requests.length).toBe(before);
    expect(rt.sessions.get(sid("D4")).plan).toBeNull();
  });

  test("a file path left open is rejected before any request", async () => {
    open("D5");
    const before = stub.requests.length;
    const reply = await registerPlan(rt, ctx("D5"), { goal: "write it", steps: [{ action: "write", arguments: { filePath: { free: null }, content: { free: null } } }] }, "");
    expect(reply).toContain('Step 1 (write): "filePath" is a file path and must be its exact value.');
    expect(reply).toStartWith("Plan rejected:");
    expect(stub.requests.length).toBe(before);
    expect(rt.sessions.get(sid("D5")).plan).toBeNull();
  });

  test("an exhausted quota leaves the plan without a token and tells posture", async () => {
    open("E");
    stub.queue("/v1/tokens", { status: 402, body: { message: "quota exceeded" } });
    const reply = await registerPlan(rt, ctx("E"), planArgs("bash"), "");
    expect(reply).toContain("Token issuance failed: quota exceeded");
    expect(rt.notes.some((n) => (judged(n) as Error).name === "QuotaExceededError")).toBe(true);
    expect(callDecision("E", "bash")).toMatchObject({ kind: "deny", code: "intent_plan_missing" });
  });

  test("subagent session cannot register and is checked against the parent plan", async () => {
    open("A.child", "A");
    const before = stub.requests.length;
    const reply = await registerPlan(rt, ctx("A.child"), planArgs("webfetch", "bash"), "");
    expect(reply).toContain("inherits the plan");
    expect(stub.requests.length).toBe(before);
    expect(rt.sessions.get(sid("A.child")).plan).toBeNull();
    expect(callDecision("A.child", "write").kind).toBe("allow");
    expect(callDecision("A.child", "apply_patch")).toMatchObject({ kind: "deny", code: "intent_drift" });
  });

  test("a revision the backend keeps failing blocks calls until the token arrives", async () => {
    rt.sessions.beginMessage(sid("A"), "m5");
    stub.queue("/v1/trust/reanchor", { status: 503 });
    const before = stub.requests.length;
    const reply = await registerPlan(rt, ctx("A", "m5"), planArgs("bash"), "shrink");
    expect(reply).toContain("has not issued its intent token yet");
    expect(reply).toContain("keeps trying");
    expect(stub.requests.slice(before).map((r) => r.path)).toEqual(["/v1/trust/reanchor"]);
    expect(rt.sessions.get(sid("A")).plan!.steps.map((s) => s.tool)).toEqual(["bash"]);
    expect(callDecision("A", "bash")).toMatchObject({ kind: "deny", code: "intent_plan_missing" });
  }, 15_000);

  test("a backend that never answers leaves the plan waiting for its token, and calls stay blocked", async () => {
    const own = await fakeRuntime(stub.login());
    own.sessions.open(sid("F"), null, own.mode());
    stub.queue("/v1/tokens", { delayMs: 4000 });
    const started = Date.now();
    const reply = await registerPlan(own, ctx("F"), planArgs("bash"), "");
    expect(Date.now() - started).toBeLessThan(3000);
    expect(reply).toContain("has not issued its intent token yet.");
    expect(own.sessions.get(sid("F")).token).toEqual({ status: "pending" });
    expect(decide(own.sessions.get(sid("F")), own.sessions.root(sid("F")), { tool: "bash", args: {} })).toMatchObject({ kind: "deny", code: "intent_plan_missing" });
    await own.keeper.stop();
  }, 10_000);

  test("a plan naming a tool the policy forbids is rejected before any request", async () => {
    open("G");
    rt.setPolicy(allowAllPolicy(["bash"]));
    const before = stub.requests.length;
    const reply = await registerPlan(rt, ctx("G"), planArgs("read", "bash"), "");
    rt.setPolicy(allowAllPolicy());
    expect(reply).toContain("step 2 uses bash, which the current policy forbids (rule deny-bash)");
    expect(stub.requests.length).toBe(before);
    expect(rt.sessions.get(sid("G")).plan).toBeNull();
  });

  test("policy_validation denied_tools from the token are kept on the session", async () => {
    open("J");
    const exp = Date.now() + 3_600_000;
    stub.queue("/v1/tokens", {
      body: {
        success: true,
        jwt_token: "jwt-j",
        plan_id: "plan-j",
        plan_hash: "hash-j",
        expires_at: new Date(exp).toISOString(),
        policy_validation: { validated: true, allowed_tools: ["read"], denied_tools: ["bash"] },
      },
    });
    const reply = await registerPlan(rt, ctx("J"), planArgs("bash", "write"), "");
    expect(reply).toContain("Denied by policy: bash.");
    const t = rt.sessions.get(sid("J")).token;
    expect(t?.status === "active" && [[...t.deniedTools], t.jwt, t.expiresAt]).toEqual([["bash"], "jwt-j", exp]);
    expect(rt.sessions.get(sid("J")).plan!.id).toBe("plan-j");
    expect(callDecision("J", "bash")).toMatchObject({ kind: "deny", code: "backend_denied_tool" });
  });

  test("an unvalidated plan check (org without an agent or policy) denies nothing", async () => {
    open("K");
    const exp = Date.now() / 1000 + 3600;
    stub.queue("/v1/tokens", {
      body: {
        success: true,
        jwt_token: "jwt-k",
        plan_id: "plan-k",
        expires_at: new Date(exp * 1000).toISOString(),
        policy_validation: { validated: false, reason: "agent_unresolved", allowed_tools: [], denied_tools: ["bash"] },
      },
    });
    await registerPlan(rt, ctx("K"), planArgs("bash"), "");
    const t = rt.sessions.get(sid("K")).token;
    expect(t?.status === "active" && [...t.deniedTools]).toEqual([]);
    expect(callDecision("K", "bash")).toMatchObject({ kind: "allow" });
  });

  test("lenient arguments: stringified steps and a wrapped plan both register", async () => {
    open("H");
    open("I");
    const tools = intentTools(rt);
    const toolCtx = (id: string) => ({ ...ctx(id), agent: "build", directory: "/", worktree: "/", abort: new AbortController().signal, metadata() {}, ask: async () => {} });
    const a = await tools.register_intent_plan!.execute({ goal: "g", steps: JSON.stringify(planArgs("bash").steps) } as any, toolCtx("H"));
    const b = await tools.register_intent_plan!.execute({ plan: JSON.stringify(planArgs("edit")) } as any, toolCtx("I"));
    expect(a).toStartWith("Intent registered: 1 steps.");
    expect(b).toStartWith("Intent registered: 1 steps.");
    expect(rt.sessions.get(sid("I")).plan!.steps[0]!.tool).toBe("edit");
  });

  test("trust_revoke sends the token minted for the plan and clears the plan", async () => {
    const tools = intentTools(rt);
    const toolCtx = { ...ctx("H"), agent: "build", directory: "/", worktree: "/", abort: new AbortController().signal, metadata() {}, ask: async () => {} };
    const planId = rt.sessions.get(sid("H")).plan!.id;
    const minted = `jwt-${planId.slice("plan-".length)}`;
    const before = stub.requests.length;
    const reply = await tools.trust_revoke!.execute({ reason: "user said stop" } as any, toolCtx);
    expect(reply).toContain("revoked");
    expect(stub.requests.slice(before)).toEqual([
      expect.objectContaining({ path: "/v1/trust/revoke", body: expect.objectContaining({ planId, reason: "user said stop", token: minted, cascade: true }) }),
    ]);
    expect(callDecision("H", "bash")).toMatchObject({ kind: "deny", code: "intent_plan_missing" });
    const after = stub.requests.length;
    rt.keeper.kick();
    await Bun.sleep(300);
    expect(stub.requests.length).toBe(after);
  });

  test("a revision after the token expired mints a new token instead of re-anchoring the old one", async () => {
    open("N");
    rt.sessions.beginMessage(sid("N"), "n1");
    stub.queue("/v1/tokens", {
      body: { success: true, jwt_token: "jwt-n", plan_id: "plan-n", plan_hash: "h", expires_at: new Date(Date.now() - 1000).toISOString() },
    });
    expect(await registerPlan(rt, ctx("N", "n1"), planArgs("bash"), "")).toStartWith("Intent registered");
    const before = stub.requests.length;
    expect(await registerPlan(rt, ctx("N", "n1"), planArgs("bash", "write"), "need to write")).toStartWith("Intent revised (revision 2)");
    expect(stub.paths().slice(before)).toEqual(["/v1/tokens"]);
  });

  test("trust_revoke while the token is still being issued stops the mint and sends nothing", async () => {
    open("M");
    stub.queue("/v1/tokens", { status: 503 }, { status: 503 }, { status: 503 });
    expect(await registerPlan(rt, ctx("M"), planArgs("bash"), "")).toContain("has not issued its intent token yet");
    rt.sessions.mirror(sid("M"), "plan-pending", { status: "pending" });
    const before = stub.requests.length;
    const reply = await intentTools(rt).trust_revoke!.execute({ reason: "stop" } as any, { ...ctx("M"), callID: "c" } as any);
    expect(reply).toStartWith("There was no intent token to revoke");
    expect(stub.requests.length).toBe(before);
    expect(rt.sessions.get(sid("M")).plan).toBeNull();
  }, 15_000);

  test("trust_revoke before ArmorIQ issued the first token says there was none and sends nothing", async () => {
    open("M2");
    stub.queue("/v1/tokens", { status: 503 }, { status: 503 }, { status: 503 });
    expect(await registerPlan(rt, ctx("M2"), planArgs("bash"), "")).toContain("has not issued its intent token yet");
    expect(rt.sessions.get(sid("M2")).plan!.id).toBe("");
    const before = stub.requests.length;
    const reply = await intentTools(rt).trust_revoke!.execute({ reason: "stop" } as any, { ...ctx("M2"), callID: "c" } as any);
    expect(reply).toStartWith("There was no intent token to revoke");
    expect(reply).not.toContain("Intent token revoked");
    expect(stub.requests.length).toBe(before);
    expect(rt.sessions.get(sid("M2")).plan).toBeNull();
  }, 15_000);

  test("trust_revoke that the backend refuses reports the failure and keeps the plan and its token", async () => {
    open("Q");
    expect(await registerPlan(rt, ctx("Q"), planArgs("bash"), "")).toStartWith("Intent registered");
    const plan = rt.sessions.get(sid("Q")).plan!;
    stub.queue("/v1/trust/revoke", { status: 404, body: { message: "Plan not found" } });
    const reply = await intentTools(rt).trust_revoke!.execute({ reason: "stop" } as any, { ...ctx("Q"), callID: "c" } as any);
    expect(reply).toStartWith("Revoke failed:");
    expect(rt.sessions.get(sid("Q")).plan).toBe(plan);
    expect(callDecision("Q", "bash").kind).toBe("allow");
  });

  test("a revision whose token never arrives does not use up one of the message's revisions", async () => {
    open("R");
    rt.sessions.beginMessage(sid("R"), "r1");
    expect(await registerPlan(rt, ctx("R", "r1"), planArgs("bash"), "")).toStartWith("Intent registered");
    stub.queue("/v1/trust/reanchor", { status: 503 });
    expect(await registerPlan(rt, ctx("R", "r1"), planArgs("bash", "write"), "first try")).toContain("has not issued its intent token yet");
    expect(rt.sessions.get(sid("R")).revisionsThisMessage).toBe(0);
  }, 15_000);

  test("a revision ArmorIQ refuses keeps the previous plan and its token in effect", async () => {
    open("S");
    rt.sessions.beginMessage(sid("S"), "s1");
    expect(await registerPlan(rt, ctx("S", "s1"), planArgs("bash"), "")).toStartWith("Intent registered");
    const kept = rt.sessions.get(sid("S"));
    const [plan, token] = [kept.plan!, kept.token];
    stub.queue("/v1/trust/reanchor", { status: 400, body: { error: "plan_rejected" } });
    stub.queue("/v1/tokens", { status: 400, body: { error: "plan_rejected" } });
    const before = stub.requests.length;
    const pending = registerPlan(rt, ctx("S", "s1"), planArgs("bash", "write"), "need to write");
    await Bun.sleep(300);
    rt.keeper.kick();
    const reply = await pending;
    expect(stub.paths().slice(before)).toEqual(["/v1/trust/reanchor", "/v1/tokens"]);
    expect(reply).toStartWith("Plan revision not accepted: ArmorIQ refused the revised plan (");
    expect(reply).toContain("The previous plan is still in effect.");
    expect(rt.sessions.get(sid("S")).plan).toEqual(plan);
    expect(rt.sessions.get(sid("S")).token).toEqual(token);
    expect(rt.sessions.get(sid("S")).revisionsThisMessage).toBe(0);
    expect(callDecision("S", "bash")).toEqual({ kind: "allow", stepIndex: 0, paramMismatch: false });
    expect(callDecision("S", "write")).toMatchObject({ kind: "deny", code: "intent_drift" });
    const after = stub.requests.length;
    rt.keeper.kick();
    await Bun.sleep(300);
    expect(stub.requests.length).toBe(after);
    expect(rt.sessions.get(sid("S")).token).toEqual(token);
  }, 15_000);

  test("a revision ArmorIQ refuses as plan_format keeps the previous plan, token and step position, and quotes the path and message", async () => {
    open("PR");
    rt.sessions.beginMessage(sid("PR"), "pr1");
    expect(await registerPlan(rt, ctx("PR", "pr1"), planArgs("bash", "write"), "")).toStartWith("Intent registered");
    rt.sessions.advance(sid("PR"), 0);
    const kept = rt.sessions.get(sid("PR"));
    const [plan, token, cursor] = [kept.plan!, kept.token, kept.stepCursor];
    expect(cursor).toBe(1);
    stub.queue("/v1/trust/reanchor", { status: 400, body: { error: "plan_format", path: "/steps/2/arguments/content", message: "must be a JSON value" } });
    const before = stub.requests.length;
    const pending = registerPlan(rt, ctx("PR", "pr1"), planArgs("bash", "write", "edit"), "need to edit");
    await Bun.sleep(300);
    rt.keeper.kick();
    const reply = await pending;
    expect(stub.paths().slice(before)).toEqual(["/v1/trust/reanchor"]);
    expect(reply).toBe(
      "Plan revision not accepted: ArmorIQ refused the revised plan at /steps/2/arguments/content: must be a JSON value. The previous plan is still in effect. Continue within it, or correct that part of the revision and call register_intent_plan again.",
    );
    const after = rt.sessions.get(sid("PR"));
    expect(after.plan).toEqual(plan);
    expect(after.token).toEqual(token);
    expect(after.stepCursor).toBe(cursor);
    expect(after.revisionsThisMessage).toBe(0);
    expect(callDecision("PR", "write")).toEqual({ kind: "allow", stepIndex: 1, paramMismatch: false });
    expect(callDecision("PR", "edit")).toMatchObject({ kind: "deny", code: "intent_drift" });
    const quiet = stub.requests.length;
    rt.keeper.kick();
    await Bun.sleep(300);
    expect(stub.requests.length).toBe(quiet);
    expect(stub.paths().slice(before)).toEqual(["/v1/trust/reanchor"]);
    expect(rt.sessions.get(sid("PR")).token).toEqual(token);
  }, 15_000);

  test("a revision refused at /version keeps the previous plan and does not tell the user to update", async () => {
    open("PV");
    rt.sessions.beginMessage(sid("PV"), "pv1");
    expect(await registerPlan(rt, ctx("PV", "pv1"), planArgs("bash"), "")).toStartWith("Intent registered");
    const token = rt.sessions.get(sid("PV")).token;
    stub.queue("/v1/trust/reanchor", { status: 400, body: { error: "plan_format", path: "/version", message: "This server takes plan version 2." } });
    const pending = registerPlan(rt, ctx("PV", "pv1"), planArgs("bash", "write"), "need to write");
    await Bun.sleep(300);
    rt.keeper.kick();
    const reply = await pending;
    expect(reply).toStartWith("Plan revision not accepted: ArmorIQ refused the revised plan at /version: This server takes plan version 2.");
    expect(reply).toContain("The previous plan is still in effect.");
    expect(reply).not.toContain("needs an update");
    expect(rt.sessions.get(sid("PV")).token).toEqual(token);
    expect(callDecision("PV", "bash")).toEqual({ kind: "allow", stepIndex: 0, paramMismatch: false });
  }, 15_000);

  test("the token request carries the OpenCode session id as the plan's context id", async () => {
    const id = "ses_3b1f2c9a8ffeQ1xZr7KpLm2Vn4";
    open(id);
    const before = stub.requests.length;
    expect(await registerPlan(rt, ctx(id), planArgs("bash"), "")).toStartWith("Intent registered");
    expect(stub.requests.slice(before).map((r) => [r.path, r.body.context_id])).toEqual([["/v1/tokens", id]]);
  });

  test("trust_reanchor in a subagent says the parent's plan applies instead of asking it to register one", async () => {
    open("P");
    open("P-child", "P");
    const reply = await intentTools(rt).trust_reanchor!.execute({ updatedPlan: planArgs("bash"), reason: "x" } as any, { ...ctx("P-child"), callID: "c" } as any);
    expect(reply).toContain("subagent");
    expect(reply).not.toContain("register_intent_plan");
  });
});

describe("register_intent_plan across an ArmorIQ login change", () => {
  let backend: ReturnType<typeof startStubBackend>;
  let r: FakeRuntime;
  const LOGIN_CHANGED_REPLY = "Plan not registered: the ArmorIQ login changed while its intent token was being issued";

  beforeAll(async () => {
    backend = startStubBackend();
    r = await fakeRuntime(backend.login());
  });

  afterAll(() => backend.stop());

  const other = () => ({ ...backend.login(), apiKey: "ak_test_other" });

  test("a login change whose revoke fails leaves the session with no plan, so switching back never restores the old token", async () => {
    const a = backend.login();
    r.sessions.open(sid("L1"), null, r.mode());
    backend.queue("/v1/tokens", { delayMs: 400 });
    backend.queue("/v1/trust/revoke", { status: 500 }, { status: 500 });
    const reply = registerPlan(r, ctx("L1"), planArgs("bash"), "");
    await Bun.sleep(100);
    r.setLogin(other());
    r.keeper.kick();
    expect(await reply).toStartWith(LOGIN_CHANGED_REPLY);
    expect(r.sessions.get(sid("L1")).plan).toBeNull();
    r.setLogin(a);
    r.keeper.kick();
    await Bun.sleep(300);
    expect(r.sessions.get(sid("L1")).plan).toBeNull();
    expect(r.sessions.get(sid("L1")).token).toBeNull();
    expect(await registerPlan(r, ctx("L1"), planArgs("bash"), "")).toStartWith("Intent registered: 1 steps.");
  }, 15_000);

  test("a revision interrupted by a switch away and back is reported as a login change, and registering again works", async () => {
    const a = backend.login();
    r.setLogin(a);
    r.sessions.open(sid("L3"), null, r.mode());
    r.sessions.beginMessage(sid("L3"), "l3");
    expect(await registerPlan(r, ctx("L3", "l3"), planArgs("bash"), "")).toStartWith("Intent registered: 1 steps.");
    backend.queue("/v1/trust/reanchor", { delayMs: 400 });
    const reply = registerPlan(r, ctx("L3", "l3"), planArgs("bash", "write"), "also write");
    await Bun.sleep(100);
    r.setLogin(other());
    r.keeper.kick();
    await Bun.sleep(150);
    r.setLogin(a);
    expect(await reply).toStartWith(LOGIN_CHANGED_REPLY);
    expect(r.sessions.get(sid("L3")).plan).toBeNull();
    expect(await registerPlan(r, ctx("L3", "l3"), planArgs("bash", "write"), "")).toStartWith("Intent registered: 2 steps.");
  }, 15_000);

  test("a retry right after a login-changed reply keeps its new token: the old login's late revoke touches only the token it saw", async () => {
    for (let i = 0; i < 6; i++) {
      const own = startStubBackend();
      try {
        const a = own.login();
        const rr = await fakeRuntime(a);
        rr.sessions.open(sid("L4"), null, rr.mode());
        own.queue("/v1/tokens", { delayMs: 500 });
        const first = registerPlan(rr, ctx("L4"), planArgs("bash"), "");
        await Bun.sleep(100);
        rr.setLogin({ ...a, apiKey: "ak_test_other" });
        rr.keeper.kick();
        await until(() => own.paths().includes("/v1/trust/revoke"));
        rr.setLogin(a);
        expect(await first).toStartWith(LOGIN_CHANGED_REPLY);
        expect(await registerPlan(rr, ctx("L4"), planArgs("bash"), "")).toStartWith("Intent registered: 1 steps.");
        await Bun.sleep(150);
        expect(own.requests.filter((q) => q.path === "/v1/trust/revoke").map((q) => q.body.token)).toEqual(["jwt-1"]);
        expect(rr.sessions.get(sid("L4")).token).toMatchObject({ status: "active", jwt: "jwt-2" });
        await rr.keeper.stop();
      } finally {
        own.stop();
      }
    }
  }, 30_000);

  test("the same plan registered again under the new login is issued while the old login's mint is still in flight", async () => {
    r.setLogin(backend.login());
    r.sessions.open(sid("L2"), null, r.mode());
    backend.queue("/v1/tokens", { delayMs: 2_600 });
    const reply = registerPlan(r, ctx("L2"), planArgs("bash"), "");
    await Bun.sleep(100);
    r.setLogin(other());
    r.keeper.kick();
    expect(await reply).toStartWith(LOGIN_CHANGED_REPLY);
    expect(await registerPlan(r, ctx("L2"), planArgs("bash"), "")).toStartWith("Intent registered: 1 steps.");
    expect(r.sessions.get(sid("L2")).token).toMatchObject({ status: "active" });
  }, 15_000);
});
