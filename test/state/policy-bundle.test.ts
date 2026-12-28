import { afterEach, describe, expect, test } from "bun:test";
import { startStandIn, type StandIn } from "@armoriq/sdk-next/plugin/testing";
import { createPolicyBundle, type PolicyBundle } from "../../src/state/policy-bundle.ts";
import type { Login } from "../../src/types.ts";
import { login as loginFor, memoryLog, scratch, until } from "../io/helpers/stub.ts";

let standIn: StandIn | undefined;
let made: PolicyBundle[] = [];
afterEach(async () => {
  for (const b of made) b.stop();
  made = [];
  await standIn?.close();
  standIn = undefined;
});

const agent = (name: string) => ({
  agentId: "armoropencode",
  name: "armoropencode",
  registeredName: null,
  registered: true,
  inactive: false,
  policy: null,
  policies: [{ policyId: `id-${name}`, name, policyHash: null, document: {}, targetType: "agent", status: "active" }],
  tools: [],
  members: [],
});

async function setup(opts: { clock?: { t: number }; intervalMs?: number; current?: () => Login | null } = {}) {
  standIn = await startStandIn();
  const me = loginFor(standIn.url);
  const outcomes: unknown[] = [];
  const b = createPolicyBundle({
    log: memoryLog().log,
    login: opts.current ?? (() => me),
    dataDir: scratch(),
    report: (o) => outcomes.push(o),
    intervalMs: opts.intervalMs ?? 3_600_000,
    ...(opts.clock ? { clock: () => opts.clock!.t } : {}),
  });
  made.push(b);
  return { b, me, outcomes, standIn };
}

const bundleRequests = () => standIn!.requests.filter((r) => r.route === "policyBundle");

describe("policy bundle through the SDK bundle store", () => {
  test("the first call fetches the armoropencode agent's bundle through the SDK and decides on it", async () => {
    const { b, me } = await setup();
    standIn!.answer("policyBundle", () => ({ status: 200, body: { orgId: "o", agents: [agent("v1")] }, headers: { etag: '"v1"' } }));
    const view = await b.current(me);
    expect(view).toMatchObject({ status: "cached", writesBlocked: false, agent: { policies: [{ name: "v1" }] } });
    const req = bundleRequests()[0]!;
    expect(req.path).toBe("/v1/policy/bundle");
    expect(req.query).toMatchObject({ agent: "armoropencode" });
    expect(req.headers["x-api-key"]).toBe(me.apiKey);
  });

  test("a recent bundle is read from disk on the tool path, and the background revalidates it with its ETag", async () => {
    const { b, me } = await setup({ intervalMs: 50 });
    let etags: (string | undefined)[] = [];
    standIn!.answer("policyBundle", (req) => {
      etags.push(req.headers["if-none-match"]);
      return etags.length === 1 ? { status: 200, body: { orgId: "o", agents: [agent("v1")] }, headers: { etag: '"v1"' } } : { status: 304 };
    });
    await b.current(me);
    await b.current(me);
    expect(etags).toEqual([undefined]);
    await until(() => etags.length >= 2);
    expect(etags[1]).toBe('"v1"');
    expect(b.view(me)).toMatchObject({ status: "cached", agent: { policies: [{ name: "v1" }] } });
  });

  test("a 200 answer with no agents list reads as a missing bundle instead of throwing", async () => {
    const { b, me } = await setup();
    standIn!.answer("policyBundle", () => ({ status: 200, body: { orgId: "o" } }));
    expect(await b.current(me)).toEqual({ status: "missing", writesBlocked: false });
    expect(b.view(me)).toEqual({ status: "missing", writesBlocked: false });
    expect(b.peek(me)).toEqual({ status: "missing", writesBlocked: false });
    expect(await b.current(me)).toEqual({ status: "missing", writesBlocked: false });
  });

  test("a bundle that cannot be fetched is missing, and the tool path does not retry it within 30 s", async () => {
    const { b, me, outcomes } = await setup();
    standIn!.answer("policyBundle", () => ({ status: 503 }));
    expect(await b.current(me)).toEqual({ status: "missing", writesBlocked: true });
    expect(await b.current(me)).toEqual({ status: "missing", writesBlocked: true });
    expect(bundleRequests().length).toBe(1);
    expect((outcomes[0] as Error).name).toBe("EdgeUnavailableError");
  });

  test("writes are blocked once the bundle is over 60 s old and the last contact failed", async () => {
    const clock = { t: Date.now() };
    const { b, me } = await setup({ clock, intervalMs: 3_600_000 });
    standIn!.answer("policyBundle", () => ({ status: 200, body: { orgId: "o", agents: [agent("v1")] }, headers: { etag: '"v1"' } }));
    await b.current(me);
    clock.t += 61_000;
    expect(b.view(me)).toMatchObject({ status: "cached", writesBlocked: false });
    standIn!.answer("policyBundle", () => ({ status: 503 }));
    clock.t += 300_000;
    await b.current(me);
    expect(b.view(me)).toMatchObject({ status: "cached", writesBlocked: true, agent: { policies: [{ name: "v1" }] } });
  });

  test("a 404 from the policy route means no workspace bundle, so nothing is blocked until one is published", async () => {
    const { b, me, outcomes } = await setup({ intervalMs: 50 });
    standIn!.answer("policyBundle", () => ({ status: 404 }));
    expect(await b.current(me)).toMatchObject({ status: "cached", agent: undefined, writesBlocked: false });
    expect(outcomes).toEqual([{ status: 200 }]);
    standIn!.answer("policyBundle", () => ({ status: 200, body: { orgId: "o", agents: [agent("v1")] }, headers: { etag: '"v1"' } }));
    await until(() => b.view(me).status === "cached" && (b.view(me) as { agent?: unknown }).agent !== undefined);
    expect(b.view(me)).toMatchObject({ status: "cached", writesBlocked: false, agent: { policies: [{ name: "v1" }] } });
  });

  test("a 404 seen by one process means no bundle for the next process on the same data directory", async () => {
    standIn = await startStandIn();
    const me = loginFor(standIn.url);
    const dataDir = scratch();
    standIn.answer("policyBundle", () => ({ status: 404 }));
    const first = createPolicyBundle({ log: memoryLog().log, login: () => me, dataDir, intervalMs: 3_600_000 });
    made.push(first);
    expect(await first.current(me)).toMatchObject({ status: "cached", agent: undefined, writesBlocked: false });
    first.stop();
    const second = createPolicyBundle({ log: memoryLog().log, login: () => me, dataDir, intervalMs: 3_600_000 });
    made.push(second);
    expect(second.view(me)).toMatchObject({ status: "cached", agent: undefined, writesBlocked: false });
    expect(await second.current(me)).toMatchObject({ status: "cached", agent: undefined, writesBlocked: false });
  });

  test("a 200 in any process clears the remembered 404 for every process on the data directory", async () => {
    standIn = await startStandIn();
    const me = loginFor(standIn.url);
    const dataDir = scratch();
    standIn.answer("policyBundle", () => ({ status: 404 }));
    const first = createPolicyBundle({ log: memoryLog().log, login: () => me, dataDir, intervalMs: 3_600_000 });
    made.push(first);
    await first.current(me);
    standIn.answer("policyBundle", () => ({ status: 200, body: { orgId: "o", agents: [agent("v1")] }, headers: { etag: '"v1"' } }));
    const second = createPolicyBundle({ log: memoryLog().log, login: () => me, dataDir, intervalMs: 20 });
    made.push(second);
    await until(() => (second.view(me) as { agent?: unknown }).agent !== undefined);
    expect(second.view(me)).toMatchObject({ status: "cached", writesBlocked: false, agent: { policies: [{ name: "v1" }] } });
    const third = createPolicyBundle({ log: memoryLog().log, login: () => me, dataDir, intervalMs: 3_600_000 });
    made.push(third);
    expect(third.view(me)).toMatchObject({ status: "cached", writesBlocked: false, agent: { policies: [{ name: "v1" }] } });
    expect(first.view(me)).toMatchObject({ status: "cached", writesBlocked: false, agent: { policies: [{ name: "v1" }] } });
  });

  async function after404(clock: { t: number }) {
    standIn = await startStandIn();
    const me = loginFor(standIn.url);
    const dataDir = scratch();
    standIn.answer("policyBundle", () => ({ status: 404 }));
    const first = createPolicyBundle({ log: memoryLog().log, login: () => me, dataDir, intervalMs: 3_600_000, clock: () => clock.t });
    made.push(first);
    await first.current(me);
    const outcomes: unknown[] = [];
    const next = (intervalMs = 3_600_000) => {
      const b = createPolicyBundle({ log: memoryLog().log, login: () => me, dataDir, intervalMs, clock: () => clock.t, report: (o) => outcomes.push(o) });
      made.push(b);
      return b;
    };
    return { me, next, outcomes, standIn };
  }

  test("an outage after a remembered 404 blocks writes in a new process once the 404 is over 60 s old", async () => {
    const clock = { t: Date.now() };
    const { me, next, standIn } = await after404(clock);
    standIn.answer("policyBundle", () => ({ status: 503 }));
    clock.t += 301_000;
    const second = next();
    expect(await second.current(me)).toMatchObject({ status: "cached", agent: undefined, writesBlocked: true });
    expect(bundleRequests().length).toBe(2);
  });

  test("a bare 403 on revalidation after a remembered 404 blocks writes only once the 404 is over 60 s old", async () => {
    const clock = { t: Date.now() };
    const { me, next, outcomes, standIn } = await after404(clock);
    standIn.answer("policyBundle", () => ({ status: 403 }));
    clock.t += 30_000;
    const second = next(20);
    await until(() => outcomes.length > 0);
    expect((outcomes[0] as Error).name).toBe("EdgeUnavailableError");
    expect(second.view(me)).toMatchObject({ status: "cached", agent: undefined, writesBlocked: false });
    clock.t += 31_000;
    expect(second.view(me)).toMatchObject({ status: "cached", agent: undefined, writesBlocked: true });
  });

  test("a 404 again after a remembered 404 keeps writes open in a new process", async () => {
    const clock = { t: Date.now() };
    const { me, next } = await after404(clock);
    clock.t += 301_000;
    const second = next();
    expect(await second.current(me)).toEqual({ status: "cached", agent: undefined, ageMs: 0, writesBlocked: false });
    expect(bundleRequests().length).toBe(2);
    clock.t += 61_000;
    expect(second.view(me)).toMatchObject({ status: "cached", agent: undefined, writesBlocked: false });
  });

  test("a policy published after a remembered 404 is fetched by the tool path once the 404 is over 5 minutes old", async () => {
    const clock = { t: Date.now() };
    const { me, next, standIn } = await after404(clock);
    standIn.answer("policyBundle", () => ({ status: 200, body: { orgId: "o", agents: [agent("v1")] }, headers: { etag: '"v1"' } }));
    clock.t += 299_000;
    const second = next();
    expect(await second.current(me)).toMatchObject({ status: "cached", agent: undefined, writesBlocked: false });
    expect(bundleRequests().length).toBe(1);
    clock.t += 2_000;
    expect(await second.current(me)).toMatchObject({ status: "cached", writesBlocked: false, agent: { policies: [{ name: "v1" }] } });
    expect(bundleRequests().length).toBe(2);
  });

  test("a 404 remembered for one login leaves another login's outage blocking writes", async () => {
    standIn = await startStandIn();
    const a = loginFor(standIn.url, "ak_live_aaaa");
    const c = loginFor(standIn.url, "ak_live_cccc");
    const dataDir = scratch();
    standIn.answer("policyBundle", (req) => (req.headers["x-api-key"] === "ak_live_aaaa" ? { status: 404 } : { status: 503 }));
    const first = createPolicyBundle({ log: memoryLog().log, login: () => a, dataDir, intervalMs: 3_600_000 });
    made.push(first);
    expect(await first.current(a)).toMatchObject({ writesBlocked: false });
    expect(await first.current(c)).toEqual({ status: "missing", writesBlocked: true });
    const second = createPolicyBundle({ log: memoryLog().log, login: () => a, dataDir, intervalMs: 3_600_000 });
    made.push(second);
    expect(second.view(a)).toMatchObject({ status: "cached", agent: undefined, writesBlocked: false });
    expect(second.view(c)).toEqual({ status: "missing", writesBlocked: true });
  });

  test("an outage in a new process with no remembered 404 still blocks writes", async () => {
    standIn = await startStandIn();
    const me = loginFor(standIn.url);
    const dataDir = scratch();
    standIn.answer("policyBundle", () => ({ status: 503 }));
    const first = createPolicyBundle({ log: memoryLog().log, login: () => me, dataDir, intervalMs: 3_600_000 });
    made.push(first);
    expect(await first.current(me)).toEqual({ status: "missing", writesBlocked: true });
    const second = createPolicyBundle({ log: memoryLog().log, login: () => me, dataDir, intervalMs: 3_600_000 });
    made.push(second);
    expect(await second.current(me)).toEqual({ status: "missing", writesBlocked: true });
  });

  test("a bare 403 with no bundle on disk is an outage, not an empty workspace", async () => {
    const { b, me, outcomes } = await setup();
    standIn!.answer("policyBundle", () => ({ status: 403 }));
    expect(await b.current(me)).toEqual({ status: "missing", writesBlocked: true });
    expect(outcomes.map((o) => (o as Error).name)).toEqual(["EdgeUnavailableError"]);
  });

  for (const [label, answer, name] of [
    ["bare 403", { status: 403 }, "EdgeUnavailableError"],
    ["403 with a reason", { status: 403, body: { reason: "no v2" } }, "Error"],
    ["relogin_required 403", { status: 403, body: { statusCode: 403, error: "relogin_required", reason: "no_product" } }, "Error"],
    ["key_rejected 401", { status: 401, body: { code: "key_rejected" } }, "KeyRejectedError"],
  ] as const) {
    test(`a ${label} on revalidation keeps the cached bundle and reports the answer as it came`, async () => {
      const { b, me, outcomes } = await setup({ intervalMs: 50 });
      standIn!.answer("policyBundle", () => ({ status: 200, body: { orgId: "o", agents: [agent("v1")] }, headers: { etag: '"v1"' } }));
      await b.current(me);
      expect(outcomes).toEqual([{ status: 200 }]);
      standIn!.answer("policyBundle", () => answer);
      await until(() => outcomes.length >= 3);
      expect(outcomes.slice(1).every((o) => o instanceof Error && o.name === name)).toBe(true);
      const view = b.view(me);
      expect(view).toMatchObject({ status: "cached", agent: { policies: [{ name: "v1", status: "active" }] } });
      expect((view as { ageMs: number }).ageMs).toBeGreaterThan(0);
    });
  }

  test("a relogin_required 403 reaches the reporter with its body, not as a success", async () => {
    const { b, me, outcomes } = await setup();
    standIn!.answer("policyBundle", () => ({ status: 403, body: { statusCode: 403, error: "relogin_required", reason: "no_product" } }));
    expect(await b.current(me)).toEqual({ status: "missing", writesBlocked: true });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ response: { status: 403, data: { error: "relogin_required" } } });
  });

  test("a tool call waits at most the hook budget on a background bundle request that hangs", async () => {
    const { b, me } = await setup({ intervalMs: 20 });
    standIn!.answer("policyBundle", () => ({ status: 200, hang: true }));
    await until(() => bundleRequests().length > 0);
    const started = Date.now();
    expect(await b.current(me)).toEqual({ status: "missing", writesBlocked: false });
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(bundleRequests().length).toBe(1);
  }, 10_000);

  test("each login reads its own bundle", async () => {
    standIn = await startStandIn();
    const a = loginFor(standIn.url, "ak_live_aaaa");
    const c = loginFor(standIn.url, "ak_live_cccc");
    standIn.answer("policyBundle", (req) => ({ status: 200, body: { orgId: "o", agents: [agent(req.headers["x-api-key"] === "ak_live_aaaa" ? "A" : "C")] } }));
    const b = createPolicyBundle({ log: memoryLog().log, login: () => a, dataDir: scratch(), intervalMs: 3_600_000 });
    made.push(b);
    expect(await b.current(a)).toMatchObject({ agent: { policies: [{ name: "A" }] } });
    expect(await b.current(c)).toMatchObject({ agent: { policies: [{ name: "C" }] } });
    expect(b.view(a)).toMatchObject({ agent: { policies: [{ name: "A" }] } });
  });
});
