import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { startStandIn, type StandIn } from "@armoriq/sdk/plugin/testing";
import { reanchorDelta } from "../../bench/lib/stub-backend.ts";
import type { ToolContext } from "@opencode-ai/plugin";
import { hostFor } from "../../src/host.ts";
import { intentTools } from "../../src/hosts/v1/tools.ts";
import { GuardDenied, Runtime } from "../../src/runtime.ts";
import { OWN_TOOL_NAMES, registerPlan } from "../../src/tools/intent.ts";
import type { SessionID } from "../../src/types.ts";
import { login } from "../io/helpers/stub.ts";
import { fakeRuntime, planArgs, type FakeRuntime } from "../support/intent-harness.ts";
import { agentWith } from "../support/v2-docs.ts";

const S = "ses_trust" as SessionID;
let standIn: StandIn | undefined;
let rt: FakeRuntime | undefined;
let minted = 0;

beforeAll(() => {
  delete process.env.ARMORIQ_PROXY_URL;
  delete process.env.ARMORIQ_CSRG_URL;
});

afterEach(async () => {
  await rt?.keeper.stop();
  rt = undefined;
  await standIn?.close();
  standIn = undefined;
  delete process.env.ARMORIQ_PROXY_URL;
  delete process.env.ARMORIQ_CSRG_URL;
});

async function setup() {
  minted = 0;
  standIn = await startStandIn();
  process.env.ARMORIQ_PROXY_URL = standIn.url;
  process.env.ARMORIQ_CSRG_URL = standIn.url;
  standIn.answer("mint", (req) => {
    minted += 1;
    return {
      status: 200,
      body: {
        success: true,
        jwt_token: `jwt-${minted}`,
        plan_id: `plan-${minted}`,
        plan_hash: (req.body as { plan_hash?: unknown }).plan_hash,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        policy_validation: { validated: true, allowed_tools: [], denied_tools: [] },
      },
    };
  });
  standIn.answer("reanchor", (req) => ({ status: 200, body: { trustId: "trust-1", delta: reanchorDelta(req.body) } }));
  const r: any = await fakeRuntime(login(standIn.url, "ak_live_A"));
  Object.setPrototypeOf(r, Runtime.prototype);
  Object.assign(r, {
    pending: new Map(),
    messageModel: new Map(),
    traces: { record() {} },
    builtin: { armoriqDir: "/nonexistent", ownTools: new Set(OWN_TOOL_NAMES), shadowedTools: r.shadowedTools },
  });
  r.setBundle(agentWith([]));
  rt = r as FakeRuntime;
  rt.sessions.open(S, null, "enforce");
  return { rt, standIn };
}

const ctx = (messageID = "m1") => ({ sessionID: S, messageID }) as unknown as ToolContext;
const routed = (name: string) => standIn!.requests.filter((q) => q.route === name);

async function attempt(r: FakeRuntime, tool: string): Promise<GuardDenied | null> {
  try {
    await hostFor(r, r.log).toolBefore({ sessionId: S, callId: crypto.randomUUID(), tool, args: {} });
    return null;
  } catch (error) {
    if (!(error instanceof GuardDenied)) throw error;
    return error;
  }
}

describe("a login change before the keeper's next tick", () => {
  test("the old login's token no longer allows calls under the new login", async () => {
    const { rt } = await setup();
    expect(await registerPlan(rt, { sessionID: S, messageID: "m1" }, planArgs("bash"), "")).toStartWith("Intent registered");
    expect(await attempt(rt, "bash")).toBeNull();
    rt.setLogin(login(standIn!.url, "ak_live_B"));
    expect((await attempt(rt, "bash"))?.decision).toMatchObject({ kind: "deny", code: "intent_plan_missing" });
  });
});

describe("trust_reanchor", () => {
  test("re-anchors the live token onto the revised plan", async () => {
    const { rt } = await setup();
    expect(await registerPlan(rt, { sessionID: S, messageID: "m1" }, planArgs("bash"), "")).toStartWith("Intent registered");
    const oldHash = rt.sessions.get(S).plan!.hash;
    const tools = intentTools(hostFor(rt, rt.log));
    const reply = await tools.trust_reanchor!.execute({ updatedPlan: planArgs("bash", "write"), reason: "need to write the report" }, ctx());
    expect(reply).toStartWith("Intent revised (revision 2): 2 steps.");
    const sent = routed("reanchor");
    expect(sent).toHaveLength(1);
    const body = sent[0]!.body as { token?: unknown; newPlan?: { steps?: { tool: string }[] }; reason?: unknown };
    expect(body.token).toBe("jwt-1");
    expect(body.newPlan?.steps?.map((s) => s.tool)).toEqual(["bash", "write"]);
    expect(body.reason).toBe("the plan was revised");
    expect(routed("mint")).toHaveLength(1);
    expect(rt.sessions.get(S).plan!.hash).not.toBe(oldHash);
    expect(rt.auditRows.filter((r) => (r as { action?: string }).action === "plan_revision")).toEqual([]);
  });

  test("with no registered plan it refuses and sends nothing", async () => {
    const { rt, standIn } = await setup();
    const tools = intentTools(hostFor(rt, rt.log));
    const reply = await tools.trust_reanchor!.execute({ updatedPlan: planArgs("bash"), reason: "changed" }, ctx());
    expect(reply).toBe("No registered plan to re-anchor. Call register_intent_plan first.");
    expect(standIn.requests).toHaveLength(0);
  });
});
