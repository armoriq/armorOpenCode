import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startStandIn, type StandIn } from "@armoriq/sdk/plugin/testing";
import { reanchorDelta } from "../../bench/lib/stub-backend.ts";
import { readyEdge } from "../../src/io/edge.ts";
import { createKeeper, type Keeper, type StepIdentity } from "../../src/state/keeper.ts";
import { createPosture } from "../../src/state/posture.ts";
import { createSessionStore } from "../../src/state/sessions.ts";
import type { Login, Plan, SessionID } from "../../src/types.ts";
import { login, memoryLog, scratch, until } from "../io/helpers/stub.ts";

let standIn: StandIn | undefined;
let keepers: Keeper[] = [];
let minted = 0;
const S1 = "s1" as SessionID;

beforeAll(() => {
  delete process.env.ARMORIQ_PROXY_URL;
  delete process.env.ARMORIQ_CSRG_URL;
});

afterEach(async () => {
  for (const k of keepers) await k.stop();
  keepers = [];
  await standIn?.close();
  standIn = undefined;
  delete process.env.ARMORIQ_PROXY_URL;
  delete process.env.ARMORIQ_CSRG_URL;
});

const mintBody = (planHash: unknown) => {
  minted += 1;
  return {
    success: true,
    jwt_token: `jwt-${minted}`,
    plan_id: `plan-${minted}`,
    plan_hash: planHash,
    expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    policy_validation: { validated: true, allowed_tools: ["bash"], denied_tools: ["rm"] },
  };
};

const plan = (hash: string, tool = "bash"): Plan => ({
  id: "",
  hash,
  goal: "list files",
  steps: [{ tool, action: `run ${tool}`, params: {} }],
  revision: 0,
  registeredInMessage: "m1",
});

async function setup(identify?: StepIdentity) {
  minted = 0;
  standIn = await startStandIn();
  process.env.ARMORIQ_PROXY_URL = standIn.url;
  process.env.ARMORIQ_CSRG_URL = standIn.url;
  standIn.answer("mint", (req) => ({ status: 200, body: mintBody((req.body as { plan_hash?: unknown }).plan_hash) }));
  const me = login(standIn.url);
  const { log, lines } = memoryLog();
  const dataDir = scratch("aoc-keeper-");
  const sessions = createSessionStore(scratch("aoc-sessions-"), () => "enforce");
  const posture = createPosture({ dataDir, log });
  const keeper = createKeeper({ dataDir, sessions, login: () => me, posture, log, tickMs: 3_600_000, registerWaitMs: 2_000, identify });
  keepers.push(keeper);
  keeper.start();
  return { keeper, sessions, posture, me, lines, dataDir, standIn };
}

const routed = (name: string) => standIn!.requests.filter((r) => r.route === name);

describe("token keeper", () => {
  test("register mints through the SDK and mirrors the token and plan id into the session", async () => {
    const { keeper, sessions, me, dataDir } = await setup();
    sessions.open(S1, null, "enforce");
    const p = plan("h1");
    sessions.setPlan(S1, p, { status: "pending" });
    const r = await keeper.register(me, S1, p);
    expect(r.kind).toBe("active");
    if (r.kind !== "active") return;
    expect(r.token.jwt).toBe("jwt-1");
    expect([...r.token.deniedTools]).toEqual(["rm"]);
    const mint = routed("mint")[0]!;
    expect(mint.headers["x-api-key"]).toBe("ak_live_test");
    expect(sessions.get(S1).plan?.id).toBe("plan-1");
    expect(sessions.get(S1).token).toMatchObject({ status: "active", jwt: "jwt-1" });
    const tag = readyEdge(me)!.loginTag;
    expect(readdirSync(join(dataDir, "keeper", tag, "sessions"))).toEqual(["s1.json"]);
  });

  test("a second plan while the token is live re-anchors it instead of minting again", async () => {
    const { keeper, sessions, me } = await setup();
    standIn!.answer("reanchor", (req) => ({ status: 200, body: { trustId: "trust-1", delta: reanchorDelta(req.body) } }));
    sessions.open(S1, null, "enforce");
    const first = plan("h1");
    sessions.setPlan(S1, first, { status: "pending" });
    expect((await keeper.register(me, S1, first)).kind).toBe("active");
    const second = plan("h2", "write");
    sessions.setPlan(S1, second, { status: "pending" });
    const r = await keeper.register(me, S1, second);
    expect(r.kind).toBe("active");
    expect(routed("mint")).toHaveLength(1);
    expect(routed("reanchor")).toHaveLength(1);
    expect((routed("reanchor")[0]!.body as { token?: unknown }).token).toBe("jwt-1");
  });

  test("a 402 from the mint leaves the plan pending and the posture over quota", async () => {
    const { keeper, sessions, posture, me } = await setup();
    standIn!.answer("mint", () => ({ status: 402, body: { message: "quota exceeded" } }));
    sessions.open(S1, null, "enforce");
    const p = plan("h1");
    sessions.setPlan(S1, p, { status: "pending" });
    const r = await keeper.register(me, S1, p);
    expect(r.kind).toBe("pending");
    expect(sessions.get(S1).token).toEqual({ status: "pending" });
    await until(() => posture.of(me).kind === "quota_exhausted");
  });

  test("a plan_format refusal from the mint is final: register names the path and message, the mint is not retried, and the login stays reachable", async () => {
    const { keeper, sessions, posture, me } = await setup();
    standIn!.answer("mint", () => ({ status: 400, body: { error: "plan_format", path: "/version", message: "This server takes plan version 2." } }));
    sessions.open(S1, null, "enforce");
    const p = plan("h1");
    sessions.setPlan(S1, p, { status: "pending" });
    expect(await keeper.register(me, S1, p)).toEqual({ kind: "plan_refused", path: "/version", message: "This server takes plan version 2.", kept: false });
    keeper.kick();
    await new Promise((r) => setTimeout(r, 200));
    expect(routed("mint")).toHaveLength(1);
    expect(posture.of(me).kind).toBe("ok");
  });

  test("a plan whose step states no arguments is refused before any request, with what to add", async () => {
    const { keeper, sessions, me } = await setup();
    sessions.open(S1, null, "enforce");
    const p: Plan = { ...plan("h1"), steps: [{ tool: "write", action: "write the file" }] };
    sessions.setPlan(S1, p, { status: "pending" });
    const r = await keeper.register(me, S1, p);
    expect(r.kind).toBe("refused");
    expect(r.kind === "refused" && r.reason).toContain("Step 1 (write) states no arguments");
    expect(routed("mint")).toHaveLength(0);
  });

  test("the mint carries the trigger of the user's message", async () => {
    const { keeper, sessions, me } = await setup();
    sessions.open(S1, null, "enforce");
    const p = plan("h1");
    sessions.setPlan(S1, p, { status: "pending" });
    const trigger = { turn: 3, request_sha256: "a".repeat(64) };
    expect((await keeper.register(me, S1, p, trigger)).kind).toBe("active");
    expect((routed("mint")[0]!.body as { trigger?: unknown }).trigger).toEqual(trigger);
  });

  test("a 401 key_rejected from the mint marks the login as rejected, not the backend as unreachable", async () => {
    const { keeper, sessions, posture, me } = await setup();
    standIn!.answer("mint", () => ({ status: 401, body: { statusCode: 401, error: "Unauthorized", code: "key_rejected", message: "Invalid or expired API key" } }));
    sessions.open(S1, null, "enforce");
    const p = plan("h1");
    sessions.setPlan(S1, p, { status: "pending" });
    expect((await keeper.register(me, S1, p)).kind).toBe("pending");
    await until(() => posture.of(me).kind === "key_rejected");
  });

  test("the mint sends a version 2 plan: each step names its server and tool, stated values are lit, and bash's description, timeout and background are free", async () => {
    const mcp: StepIdentity = (tool) => (tool === "team_notes_read_note" ? { mcp: "team_notes", tool: "read_note" } : { mcp: "opencode", tool });
    const { keeper, sessions, me } = await setup(mcp);
    sessions.open(S1, null, "enforce");
    const p: Plan = {
      ...plan("h1"),
      goal: "g".repeat(2_100),
      steps: [
        { tool: "bash", action: "run bash", params: { command: "ls", timeout: 5 } },
        { tool: "team_notes_read_note", action: "read the note", params: {} },
      ],
    };
    sessions.setPlan(S1, p, { status: "pending" });
    expect((await keeper.register(me, S1, p)).kind).toBe("active");
    expect((routed("mint")[0]!.body as { plan: unknown }).plan).toEqual({
      version: "2",
      goal: "g".repeat(2_000),
      steps: [
        { mcp: "opencode", tool: "bash", arguments: { command: { lit: "ls" }, timeout: { free: 5 }, description: { free: null }, background: { free: null } } },
        { mcp: "team_notes", tool: "read_note", arguments: {} },
      ],
    });
  });

  test("registering a plan that sends the same version 2 plan keeps the live token without a re-anchor", async () => {
    const { keeper, sessions, me } = await setup();
    sessions.open(S1, null, "enforce");
    const first = plan("h1");
    sessions.setPlan(S1, first, { status: "pending" });
    expect((await keeper.register(me, S1, first)).kind).toBe("active");
    const relabelled: Plan = { ...first, hash: "h1b", steps: [{ tool: "bash", action: "list the files", params: {} }] };
    sessions.setPlan(S1, relabelled, { status: "pending" });
    expect((await keeper.register(me, S1, relabelled)).kind).toBe("active");
    expect(routed("mint")).toHaveLength(1);
    expect(routed("reanchor")).toHaveLength(0);
  });

  test("a planned tool that the workspace later maps to another server keeps the session's live token", async () => {
    let server = "team_notes";
    const { keeper, sessions, me } = await setup((tool) => ({ mcp: server, tool }));
    sessions.open(S1, null, "enforce");
    const p = plan("h1", "read_note");
    sessions.setPlan(S1, p, { status: "pending" });
    expect((await keeper.register(me, S1, p)).kind).toBe("active");
    server = "wiki";
    keeper.kick();
    await keeper.stop();
    expect(sessions.get(S1).token).toMatchObject({ status: "active", jwt: "jwt-1" });
  });

  test("each session hears its own mint failure: one session's refusal is not reported to another", async () => {
    const { keeper, sessions, me, dataDir } = await setup();
    standIn!.answer("mint", (req) =>
      (req.body as { context_id?: unknown }).context_id === "refused"
        ? { status: 400, body: { error: "plan_rejected" } }
        : { status: 408, body: { error: "slow_down" } },
    );
    const root = join(dataDir, "keeper", readyEdge(me)!.loginTag);
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "keeper.lease"), JSON.stringify({ pid: process.ppid, until: Date.now() + 60_000 }));
    const REFUSED = "refused" as SessionID;
    const FINE = "fine" as SessionID;
    const p = plan("h1");
    for (const id of [REFUSED, FINE]) {
      sessions.open(id, null, "enforce");
      sessions.setPlan(id, p, { status: "pending" });
    }
    const results = Promise.all([keeper.register(me, REFUSED, p), keeper.register(me, FINE, p)]);
    await until(() => existsSync(join(root, "sessions", "refused.json")) && existsSync(join(root, "sessions", "fine.json")));
    rmSync(join(root, "keeper.lease"));
    keeper.kick();
    const [refused, fine] = await results;
    expect(refused.kind).toBe("refused");
    if (refused.kind === "refused") expect(refused.reason).toContain("HTTP 400, plan_rejected");
    expect(fine.kind).toBe("pending");
  });

  test("a slow mint for one session does not hold up another session's register", async () => {
    const { keeper, sessions, me } = await setup();
    standIn!.answer("mint", (req) =>
      (req.body as { context_id?: unknown }).context_id === "slow"
        ? { status: 200, hang: true }
        : { status: 200, body: mintBody((req.body as { plan_hash?: unknown }).plan_hash) },
    );
    const SLOW = "slow" as SessionID;
    const FAST = "fast" as SessionID;
    for (const id of [SLOW, FAST]) sessions.open(id, null, "enforce");
    const p = plan("h1");
    sessions.setPlan(SLOW, p, { status: "pending" });
    void keeper.register(me, SLOW, p);
    await until(() => routed("mint").length === 1);
    sessions.setPlan(FAST, p, { status: "pending" });
    const r = await keeper.register(me, FAST, p);
    expect(r.kind).toBe("active");
  });

  test("revoking a plan whose token was never issued sends nothing and says so", async () => {
    const { keeper, sessions, me } = await setup();
    standIn!.answer("mint", () => ({ status: 400, body: { error: "plan_format" } }));
    sessions.open(S1, null, "enforce");
    const p = plan("h1");
    sessions.setPlan(S1, p, { status: "pending" });
    await keeper.register(me, S1, p);
    expect(await keeper.revoke(me, S1, "done")).toEqual({ ok: true, revoked: false });
    expect(routed("revoke")).toHaveLength(0);
  });

  test("revoke sends the held token to the trust route and refuses a second revoke", async () => {
    const { keeper, sessions, me } = await setup();
    standIn!.answer("revoke", () => ({ status: 200, body: { trustId: "trust-2", delta: "d" } }));
    sessions.open(S1, null, "enforce");
    const p = plan("h1");
    sessions.setPlan(S1, p, { status: "pending" });
    await keeper.register(me, S1, p);
    expect(await keeper.revoke(me, S1, "done")).toEqual({ ok: true, revoked: true });
    expect((routed("revoke")[0]!.body as { token?: unknown }).token).toBe("jwt-1");
    expect(await keeper.revoke(me, S1, "again")).toEqual({ ok: false, reason: "this session holds no intent token" });
  });

  test("a failed revoke keeps the token so the session can retry", async () => {
    const { keeper, sessions, me } = await setup();
    standIn!.answer("revoke", () => ({ status: 500, body: { message: "boom" } }));
    sessions.open(S1, null, "enforce");
    const p = plan("h1");
    sessions.setPlan(S1, p, { status: "pending" });
    await keeper.register(me, S1, p);
    const r = await keeper.revoke(me, S1, "done");
    expect(r.ok).toBe(false);
    standIn!.answer("revoke", () => ({ status: 200, body: { trustId: "trust-3", delta: "d" } }));
    expect(await keeper.revoke(me, S1, "retry")).toEqual({ ok: true, revoked: true });
    expect(routed("revoke").map((q) => (q.body as { token?: unknown }).token)).toEqual(["jwt-1", "jwt-1"]);
  });

  test("an ended session revokes its token and removes its record", async () => {
    const { keeper, sessions, me, dataDir } = await setup();
    standIn!.answer("revoke", () => ({ status: 200, body: { trustId: "trust-4", delta: "d" } }));
    sessions.open(S1, null, "enforce");
    const p = plan("h1");
    sessions.setPlan(S1, p, { status: "pending" });
    await keeper.register(me, S1, p);
    keeper.ended(S1);
    const file = join(dataDir, "keeper", readyEdge(me)!.loginTag, "sessions", "s1.json");
    await until(() => routed("revoke").length === 1 && !existsSync(file));
    expect((routed("revoke")[0]!.body as { reason?: unknown }).reason).toBe("opencode session deleted");
  });
});

describe("token keeper across a login change", () => {
  const keyOf = (q: { headers: Record<string, unknown> }) => q.headers["x-api-key"];
  const recordState = (dataDir: string, who: Login) => {
    const file = join(dataDir, "keeper", readyEdge(who)!.loginTag, "sessions", "s1.json");
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { record: { state: { kind: string } } }).record.state.kind : "absent";
  };

  async function twoLogins(sessionsDir = scratch("aoc-sessions-"), dataDir = scratch("aoc-keeper-")) {
    standIn ??= await startStandIn();
    process.env.ARMORIQ_PROXY_URL = standIn.url;
    process.env.ARMORIQ_CSRG_URL = standIn.url;
    standIn.answer("mint", (req) => ({ status: 200, body: mintBody((req.body as { plan_hash?: unknown }).plan_hash) }));
    standIn.answer("revoke", () => ({ status: 200, body: { trustId: "trust-r", delta: "d" } }));
    const a = login(standIn.url, "ak_live_A");
    const b = login(standIn.url, "ak_live_B");
    let current: Login = a;
    const { log, lines } = memoryLog();
    const sessions = createSessionStore(sessionsDir, () => "enforce");
    const posture = createPosture({ dataDir, log });
    const make = (saved: Login[] = []) => {
      const keeper = createKeeper({ dataDir, sessions, login: () => current, posture, log, savedLogins: () => saved, tickMs: 3_600_000, registerWaitMs: 2_000 });
      keepers.push(keeper);
      keeper.start();
      return keeper;
    };
    return { a, b, sessions, dataDir, sessionsDir, lines, make, switchTo: (l: Login) => void (current = l) };
  }

  function gatedMint() {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let held = 0;
    const csrg = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/v1/tokens") {
          held += 1;
          await gate;
        }
        const res = await fetch(standIn!.url + url.pathname + url.search, { method: req.method, headers: req.headers, body: await req.arrayBuffer() });
        return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers });
      },
    });
    process.env.ARMORIQ_CSRG_URL = `http://127.0.0.1:${csrg.port}`;
    return { open, held: () => held, csrg };
  }

  test("a kick after switching logins revokes the old token with the old key, and the next plan mints with the new key", async () => {
    minted = 0;
    const { a, b, sessions, dataDir, make, switchTo } = await twoLogins();
    const keeper = make();
    sessions.open(S1, null, "enforce");
    const p = plan("h1");
    sessions.setPlan(S1, p, { status: "pending" });
    expect((await keeper.register(a, S1, p)).kind).toBe("active");
    expect(sessions.get(S1).token).toMatchObject({ status: "active", jwt: "jwt-1", loginTag: readyEdge(a)!.loginTag });
    switchTo(b);
    keeper.kick();
    await until(() => routed("revoke").length === 1 && recordState(dataDir, a) === "revoked");
    expect(routed("revoke").map((q) => [keyOf(q), (q.body as { token?: unknown }).token])).toEqual([["ak_live_A", "jwt-1"]]);
    expect(sessions.get(S1).token).toBeNull();
    sessions.setPlan(S1, p, { status: "pending" });
    expect((await keeper.register(b, S1, p)).kind).toBe("active");
    expect(routed("mint").map(keyOf)).toEqual(["ak_live_A", "ak_live_B"]);
    expect(routed("revoke")).toHaveLength(1);
  });

  test("a mint for the old login that lands after a switch is revoked with the old key and never mirrored", async () => {
    minted = 0;
    const { a, b, sessions, dataDir, make, switchTo } = await twoLogins();
    const { open, held, csrg } = gatedMint();
    try {
      const keeper = make();
      sessions.open(S1, null, "enforce");
      const p = plan("h1");
      sessions.setPlan(S1, p, { status: "pending" });
      const registered = keeper.register(a, S1, p);
      await until(() => held() === 1);
      switchTo(b);
      keeper.kick();
      await until(() => sessions.get(S1).token === null);
      open();
      await until(() => routed("revoke").length === 1 && recordState(dataDir, a) === "revoked");
      expect(routed("revoke").map((q) => [keyOf(q), (q.body as { token?: unknown }).token])).toEqual([["ak_live_A", "jwt-1"]]);
      expect(await registered).toEqual({ kind: "pending", reason: "the ArmorIQ login changed" });
      expect(sessions.get(S1).token).toBeNull();
      sessions.setPlan(S1, p, { status: "pending" });
      expect((await keeper.register(b, S1, p)).kind).toBe("active");
      expect(sessions.get(S1).token).toMatchObject({ status: "active", jwt: "jwt-2", loginTag: readyEdge(b)!.loginTag });
      expect(routed("revoke")).toHaveLength(1);
    } finally {
      csrg.stop(true);
    }
  }, 20_000);

  test("a switch away and back before the mint lands keeps the token, and register reports it active", async () => {
    minted = 0;
    const { a, b, sessions, make, switchTo } = await twoLogins();
    const { open, held, csrg } = gatedMint();
    try {
      const keeper = make();
      sessions.open(S1, null, "enforce");
      const p = plan("h1");
      sessions.setPlan(S1, p, { status: "pending" });
      const registered = keeper.register(a, S1, p);
      await until(() => held() === 1);
      switchTo(b);
      keeper.kick();
      await Bun.sleep(150);
      switchTo(a);
      open();
      expect((await registered).kind).toBe("active");
      expect(sessions.get(S1).token).toMatchObject({ status: "active", jwt: "jwt-1", loginTag: readyEdge(a)!.loginTag });
      expect(routed("revoke")).toHaveLength(0);
    } finally {
      csrg.stop(true);
    }
  }, 20_000);

  test("a switch away and back inside one poll, after the old token was revoked, is still reported as a login change", async () => {
    minted = 0;
    const { a, b, sessions, dataDir, make, switchTo } = await twoLogins();
    const { open, held, csrg } = gatedMint();
    try {
      const keeper = make();
      sessions.open(S1, null, "enforce");
      const p = plan("h1");
      sessions.setPlan(S1, p, { status: "pending" });
      const registered = keeper.register(a, S1, p);
      await until(() => held() === 1);
      switchTo(b);
      open();
      await until(() => recordState(dataDir, a) === "revoked");
      switchTo(a);
      expect(await registered).toEqual({ kind: "pending", reason: "the ArmorIQ login changed" });
      expect(sessions.get(S1).token).toBeNull();
    } finally {
      csrg.stop(true);
    }
  }, 20_000);

  test("a register that gives up on a login change leaves the old login revoked, so switching back never brings its token in", async () => {
    minted = 0;
    const { a, b, sessions, dataDir, make, switchTo } = await twoLogins();
    const { open, held, csrg } = gatedMint();
    try {
      const keeper = make();
      sessions.open(S1, null, "enforce");
      const p = plan("h1");
      sessions.setPlan(S1, p, { status: "pending" });
      const registered = keeper.register(a, S1, p);
      await until(() => held() === 1);
      switchTo(b);
      keeper.kick();
      expect(await registered).toEqual({ kind: "pending", reason: "the ArmorIQ login changed" });
      expect(recordState(dataDir, a)).toBe("revoked");
      switchTo(a);
      open();
      await until(() => routed("mint").length === 1);
      keeper.kick();
      await keeper.stop();
      expect(recordState(dataDir, a)).toBe("revoked");
      expect(sessions.get(S1).token).toBeNull();
      expect(sessions.get(S1).plan?.id).toBe("");
      expect(routed("mint")).toHaveLength(1);
    } finally {
      csrg.stop(true);
    }
  }, 20_000);

  test("a mint for a plan the session has since replaced is revoked when it lands after a switch", async () => {
    minted = 0;
    const { a, b, sessions, dataDir, make, switchTo } = await twoLogins();
    const { open, held, csrg } = gatedMint();
    try {
      const keeper = make();
      sessions.open(S1, null, "enforce");
      const p = plan("h1");
      sessions.setPlan(S1, p, { status: "pending" });
      expect(await keeper.register(a, S1, p)).toEqual({ kind: "pending", reason: null });
      expect(held()).toBe(1);
      sessions.setPlan(S1, plan("h2"), { status: "pending" });
      switchTo(b);
      open();
      await until(() => routed("revoke").length === 1 && recordState(dataDir, a) === "revoked");
      expect(routed("revoke").map((q) => [keyOf(q), (q.body as { token?: unknown }).token])).toEqual([["ak_live_A", "jwt-1"]]);
      expect(sessions.get(S1).token).toEqual({ status: "pending" });
    } finally {
      csrg.stop(true);
    }
  }, 20_000);

  test("a mint that lands while no login is current is kept, not revoked as a login change", async () => {
    minted = 0;
    const { a, sessions, make, switchTo } = await twoLogins();
    const { open, held, csrg } = gatedMint();
    try {
      const keeper = make();
      sessions.open(S1, null, "enforce");
      const p = plan("h1");
      sessions.setPlan(S1, p, { status: "pending" });
      const registered = keeper.register(a, S1, p);
      await until(() => held() === 1);
      switchTo(null as unknown as Login);
      open();
      const answer = await registered;
      expect(answer.kind).toBe("active");
      expect(sessions.get(S1).token).toMatchObject({ status: "active", jwt: "jwt-1", loginTag: readyEdge(a)!.loginTag });
      expect(routed("revoke")).toHaveLength(0);
    } finally {
      csrg.stop(true);
    }
  }, 20_000);

  test("a session that ends after switching logins revokes its token with the key that minted it", async () => {
    minted = 0;
    const { a, b, sessions, make, switchTo } = await twoLogins();
    const keeper = make();
    sessions.open(S1, null, "enforce");
    const p = plan("h1");
    sessions.setPlan(S1, p, { status: "pending" });
    expect((await keeper.register(a, S1, p)).kind).toBe("active");
    switchTo(b);
    keeper.ended(S1);
    await until(() => routed("revoke").length === 1);
    expect(routed("revoke").map((q) => [keyOf(q), (q.body as { token?: unknown }).token])).toEqual([["ak_live_A", "jwt-1"]]);
  });

  test("after a restart under another login, a restored token is revoked with its saved key", async () => {
    minted = 0;
    const first = await twoLogins();
    const k1 = first.make();
    first.sessions.open(S1, null, "enforce");
    const p = plan("h1");
    first.sessions.setPlan(S1, p, { status: "pending" });
    expect((await k1.register(first.a, S1, p)).kind).toBe("active");
    await first.sessions.flush();
    await k1.stop();

    const second = await twoLogins(first.sessionsDir, first.dataDir);
    second.switchTo(second.b);
    second.sessions.open(S1, null, "enforce");
    expect(second.sessions.get(S1).token).toMatchObject({ status: "active", jwt: "jwt-1", loginTag: readyEdge(first.a)!.loginTag });
    second.make([second.b, second.a]);
    await until(() => routed("revoke").length === 1 && recordState(first.dataDir, first.a) === "revoked");
    expect(routed("revoke").map((q) => [keyOf(q), (q.body as { token?: unknown }).token])).toEqual([["ak_live_A", "jwt-1"]]);
    expect(second.sessions.get(S1).token).toBeNull();
  });

  test("starting under one saved login leaves the live tokens of another saved login alone", async () => {
    minted = 0;
    const first = await twoLogins();
    const k1 = first.make([first.a, first.b]);
    first.sessions.open(S1, null, "enforce");
    const p = plan("h1");
    first.sessions.setPlan(S1, p, { status: "pending" });
    expect((await k1.register(first.a, S1, p)).kind).toBe("active");

    const second = await twoLogins(scratch("aoc-sessions-"), first.dataDir);
    second.switchTo(second.b);
    second.make([second.a, second.b]);
    await Bun.sleep(300);
    expect(routed("revoke")).toHaveLength(0);
    expect(recordState(first.dataDir, first.a)).toBe("active");
    expect(first.sessions.get(S1).token).toMatchObject({ status: "active", jwt: "jwt-1", loginTag: readyEdge(first.a)!.loginTag });
  });

  test("after a restart under another login, a restored token whose key is gone is logged as not revoked", async () => {
    minted = 0;
    const first = await twoLogins();
    const k1 = first.make();
    first.sessions.open(S1, null, "enforce");
    const p = plan("h1");
    first.sessions.setPlan(S1, p, { status: "pending" });
    expect((await k1.register(first.a, S1, p)).kind).toBe("active");
    await first.sessions.flush();
    await k1.stop();

    const second = await twoLogins(first.sessionsDir, first.dataDir);
    second.switchTo(second.b);
    second.sessions.open(S1, null, "enforce");
    second.make([second.b]);
    await until(() => second.lines.some((l) => l.message.includes("could not be revoked")));
    expect(routed("revoke")).toHaveLength(0);
    expect(second.sessions.get(S1).token).toBeNull();
  });
});
