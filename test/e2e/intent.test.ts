// Intent scenarios through real `opencode run`: a scripted stub model makes the tool calls, a
// logging stub backend answers ArmorIQ. Assertions cover what the model saw and every request made.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { TEST_API_KEY } from "../../bench/lib/login.ts";
import pkg from "../../package.json" with { type: "json" };
import { startStubBackend, type StubBackend } from "../../bench/lib/stub-backend.ts";
import { startStubModel, type ScriptedCall, type StubModel } from "../../bench/lib/stub-model.ts";
import { probeCore } from "../../bench/lib/core-probe.ts";
import { decodeSpans } from "../pumps/stub-backend.ts";
import { DIST_PLUGIN, HAVE_OPENCODE, resultFor, routes, runScenario, STANDIN_PLUGIN } from "./harness.ts";

const TIMEOUT = 120_000;

const plan = (...tools: string[]): ScriptedCall => ({
  tool: "register_intent_plan",
  args: { goal: "list the project files", steps: tools.map((tool) => ({ action: `use ${tool}`, tool, arguments: {} })) },
});
const bash: ScriptedCall = { tool: "bash", args: { command: "ls", description: "list files" } };
const write: ScriptedCall = { tool: "write", args: { filePath: "drift.txt", content: "should never be written" } };

const probe = await probeCore();
// Only "not implemented" skips; any other probe failure is a real plugin bug and must fail.
if (probe.status === "error") throw new Error(`core probe failed: ${probe.detail}`);
const core = { ready: probe.status === "ready" };
const SKIP_REASON = `plugin not ready (${probe.detail} still throws "not implemented")`;
if (HAVE_OPENCODE && !core.ready) console.warn(`intent.test.ts: dist/plugin.js scenarios skipped: ${SKIP_REASON}`);

let model: StubModel;
let backend: StubBackend;

beforeAll(async () => {
  model = startStubModel();
  backend = startStubBackend();
  if (core.ready && HAVE_OPENCODE) {
    const build = Bun.spawnSync([process.execPath, "run", "build"], { stdout: "pipe", stderr: "pipe" });
    if (build.exitCode !== 0) throw new Error(`build failed: ${build.stderr.toString()}`);
  }
});

afterAll(() => {
  model?.stop();
  backend?.stop();
});

describe.skipIf(!HAVE_OPENCODE)("harness plumbing (stand-in plugin)", () => {
  test(
    "register, in-plan bash runs, off-plan write is blocked and audited",
    async () => {
      backend.reset();
      const { run, results } = await runScenario({ model, backend, plugin: STANDIN_PLUGIN, calls: [plan("bash"), bash, write] });

      expect(run.exitCode).toBe(0);
      expect(resultFor(results, "register_intent_plan")[0]?.content).toContain("Plan registered: plan-1");
      expect(resultFor(results, "bash")[0]?.content).toContain("f1.txt");
      expect(resultFor(results, "write")[0]?.content).toContain("ArmorIQ blocked this call [intent_drift]");

      expect(routes(backend)).toEqual(["POST /iap/sdk/token", "POST /iap/audit/batch"]);
      const [mint, audit] = backend.requests() as [any, any];
      expect(mint.body.plan.steps).toEqual([{ action: "use bash", tool: "bash", arguments: {} }]);
      expect(audit.body.rows.map((r: any) => [r.tool, r.status, r.plan_id ?? null])).toEqual([
        ["bash", "success", "plan-1"],
        ["write", "blocked", null],
      ]);
    },
    TIMEOUT,
  );

  test(
    "a call before any plan is blocked as intent_plan_missing",
    async () => {
      backend.reset();
      const { results } = await runScenario({ model, backend, plugin: STANDIN_PLUGIN, calls: [bash] });
      expect(resultFor(results, "bash")[0]?.content).toContain("[intent_plan_missing]");
      expect(routes(backend)).toEqual(["POST /iap/audit/batch"]);
    },
    TIMEOUT,
  );
});

// Expectations below encode docs/architecture.md sections 2, 5 and 6 and the design doc.
describe.skipIf(!HAVE_OPENCODE || !core.ready)(`ArmorOpenCode intent scenarios${core.ready ? "" : `: skipped, ${SKIP_REASON}`}`, () => {
  const scenario = (calls: ScriptedCall[]) => runScenario({ model, backend, plugin: DIST_PLUGIN, calls });

  test(
    "in-plan call is allowed and audited with the plan id; drift is blocked without one",
    async () => {
      backend.reset();
      const declared = {
        tool: "register_intent_plan",
        args: { goal: "list files", steps: [{ action: "bash", arguments: { command: "ls" } }] },
      };
      const { run, results } = await scenario([declared, bash, write]);

      expect(run.exitCode).toBe(0);
      expect(resultFor(results, "bash")[0]?.content).toContain("f1.txt");
      expect(resultFor(results, "write")[0]?.content).toContain("ArmorIQ blocked this call [intent_drift]");

      const mints = backend.requests().filter((r) => r.path === "/v1/tokens");
      expect(mints).toHaveLength(1);
      expect((mints[0]?.body as any).plan.version).toBe("2");
      expect((mints[0]?.body as any).plan.steps[0]).toEqual({ mcp: "opencode", tool: "bash", arguments: { command: { lit: "ls" }, description: { free: null }, timeout: { free: null }, background: { free: null } } });
      expect((mints[0]?.body as any).context_id).toMatch(/^ses_[A-Za-z0-9]+$/);
      expect(routes(backend)).not.toContain("POST /iap/enforce");
      expect(routes(backend)).not.toContain("POST /iap/verify-step");

      const rows = backend.requests().filter((r) => r.path === "/v1/audit").flatMap((r: any) => r.body.rows);
      const byTool = (tool: string) => rows.filter((r: any) => r.tool === tool);
      expect(byTool("bash").map((r: any) => r.status)).toEqual(["success"]);
      expect(byTool("bash")[0].plan_id).toBe("plan-1");
      expect(byTool("write").map((r: any) => r.status)).toEqual(["blocked"]);
      expect(byTool("write")[0].plan_id).toBeUndefined();
    },
    TIMEOUT,
  );

  test(
    "in a Quiet workspace a planless and a forbidden call both run, and the row says Block would have stopped it",
    async () => {
      backend.reset();
      backend.on("GET /v1/policy/profiles/active", { body: { version: 1, policy: null, enforcementMode: "shadow", monitorNotices: false } });
      const noBash = { schemaVersion: "armor.policy.v1", defaults: { decision: "allow" }, statements: [{ id: "no-bash", effect: "forbid", action: { type: "tool", eq: "bash" } }] };
      const { run, results } = await runScenario({ model, backend, plugin: DIST_PLUGIN, calls: [bash, write], orgMode: "workspace", policy: noBash });

      expect(run.exitCode).toBe(0);
      expect(resultFor(results, "bash")[0]?.content).toContain("f1.txt");
      expect(resultFor(results, "write")[0]?.content).not.toContain("ArmorIQ");
      expect(routes(backend)).toContain("GET /v1/policy/profiles/active");
      expect(routes(backend)).not.toContain("POST /v1/tokens");
      expect(routes(backend)).not.toContain("POST /iap/sdk/enforce");
      const rows = backend.requests().filter((r) => r.path === "/v1/audit").flatMap((r: any) => r.body.rows);
      expect(rows.map((r: any) => [r.tool, r.status, r.would_be ?? null, r.would_be_code ?? null])).toEqual([
        ["bash", "success", "block", "policy_forbid"],
        ["write", "success", null, null],
      ]);
    },
    TIMEOUT,
  );

  test(
    "a planless session is blocked as intent_plan_missing",
    async () => {
      backend.reset();
      const { results } = await scenario([bash]);
      expect(resultFor(results, "bash")[0]?.content).toContain("[intent_plan_missing]");
      expect(routes(backend)).not.toContain("POST /v1/tokens");
    },
    TIMEOUT,
  );

  test(
    "a revision in the same message re-anchors the token, and every audit row carries a status ArmorIQ accepts",
    async () => {
      backend.reset();
      const revised = { ...plan("bash", "write"), args: { ...plan("bash", "write").args, reason: "also need to write the summary" } };
      const { results } = await scenario([plan("bash"), revised, write]);
      expect(resultFor(results, "write")[0]?.content).not.toContain("ArmorIQ blocked");
      const reanchor = backend.requests().filter((r) => r.path === "/v1/trust/reanchor");
      expect(reanchor).toHaveLength(1);
      expect((reanchor[0]?.body as any).token).toBe("jwt-1");
      const rows = backend.requests().filter((r) => r.path === "/v1/audit").flatMap((r: any) => r.body.rows);
      expect(rows.filter((r: any) => r.action === "plan_revision")).toEqual([]);
      expect(rows.map((r: any) => r.status).filter((s: string) => !["success", "failed", "error", "blocked"].includes(s))).toEqual([]);
    },
    TIMEOUT,
  );

  for (const [status, body, code] of [
    [401, { code: "key_rejected", message: "Unauthorized" }, "login_required"],
    [402, { message: "quota exceeded" }, "billing_blocked"],
  ] as const) {
    test(
      `${status} from the token endpoint blocks calls as ${code}`,
      async () => {
        backend.reset();
        backend.on("POST /v1/tokens", { status, body });
        const { results } = await scenario([plan("bash"), bash]);
        expect(resultFor(results, "bash")[0]?.content).toContain(`[${code}]`);
      },
      TIMEOUT,
    );
  }

  test(
    "a 3 s backend still mints before register_intent_plan returns",
    async () => {
      backend.reset();
      backend.on("POST /v1/tokens", { delayMs: 3000 });
      const { results } = await scenario([plan("bash"), bash]);
      expect(resultFor(results, "bash")[0]?.content).toContain("f1.txt");
    },
    TIMEOUT,
  );

  test(
    "turn end ships usage and traces",
    async () => {
      backend.reset();
      await scenario([plan("bash"), bash]);
      const seen = routes(backend);
      for (const route of ["POST /v1/usage/stream", "POST /v1/usage/batch", "GET /v1/telemetry/lease", "POST /v1/traces"])
        expect(seen).toContain(route);
      // The reachability probe (GET /auth/health) is the one call that deliberately carries no key.
      for (const r of backend.requests().filter((r) => r.path !== "/auth/health")) expect(r.authorization ?? "").toContain(TEST_API_KEY);
      for (const r of backend.requests()) expect([`${r.method} ${r.path}`, r.client]).toEqual([`${r.method} ${r.path}`, `armoropencode/${pkg.version}`]);
      const batches = backend.requests().filter((r) => r.path === "/v1/usage/batch").map((r: any) => r.body);
      const records = batches.flatMap((b) => b.calls.flatMap((c: any) => c.records.map((r: any) => ({ ...r, sessionId: c.sessionId, batch: b }))));
      expect(records.length).toBeGreaterThan(0);
      const spans = backend.requests().filter((r) => r.path === "/v1/traces").flatMap((r) => decodeSpans(r.bytes));
      const modelSpans = spans.filter((s) => s.name === "gen_ai.chat");
      expect(modelSpans.map((s) => s.attributes["gen_ai.usage.input_tokens"])).toEqual(records.map((r) => r.inputTokens));
      const titles = batches.flatMap((b) => b.sessions);
      expect(titles).toEqual([
        { sessionId: records[0].sessionId, title: "Stub session", titleSource: "opencode-session-title", titleUpdatedAt: expect.stringMatching(/Z$/) },
      ]);
      for (const r of records) {
        expect(r.sessionId).toMatch(/^ses_[A-Za-z0-9]+$/);
        expect(r.key).toMatch(/^msg_[A-Za-z0-9]+:prt_[A-Za-z0-9]+$/);
        const hour = { usageDate: r.occurredAt.slice(0, 10), usageHour: Number(r.occurredAt.slice(11, 13)) };
        expect(r.batch.snapshots).toContainEqual(expect.objectContaining({ sessionId: r.sessionId, ...hour }));
      }
    },
    TIMEOUT,
  );
});
