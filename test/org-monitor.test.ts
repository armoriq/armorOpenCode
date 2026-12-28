import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startStandIn } from "@armoriq/sdk-next/plugin/testing";
import { hostFor, type ArmorHost } from "../src/host.ts";
import { GuardDenied, Runtime } from "../src/runtime.ts";
import { createOrgMode, type OrgMode } from "../src/state/org-mode.ts";
import { createSessionStore } from "../src/state/sessions.ts";
import { INTENT_DIRECTIVE, OWN_TOOL_NAMES } from "../src/tools/intent.ts";
import type { CompiledPolicy, Login, SessionID } from "../src/types.ts";
import { fakeRuntime, startStubBackend, type FakeRuntime } from "./support/intent-harness.ts";
import { agentWith, entry } from "./support/v2-docs.ts";

const permit: CompiledPolicy = { hash: "h", intentRequired: true, evaluate: () => ({ effect: "permit", ruleId: null, reason: "" }) };
const stub = startStubBackend();
afterAll(() => stub.stop());

const sid = "ses_monitor" as SessionID;
let rt: FakeRuntime;
let host: ArmorHost;
let org: OrgMode;
const notices: string[] = [];

beforeEach(async () => {
  stub.requests.length = 0;
  notices.length = 0;
  org = { mode: "shadow", notices: false };
  const r: any = await fakeRuntime(stub.login(), permit);
  Object.setPrototypeOf(r, Runtime.prototype);
  Object.assign(r, {
    pending: new Map(),
    messageModel: new Map(),
    noticeListeners: new Set(),
    traces: { record() {} },
    org: { current: () => org, known: () => true, refresh: async () => {} },
    posture: { of: () => ({ kind: "unreachable", since: 0 }), note() {} },
    builtin: { armoriqDir: "/home/u/.armoriq", ownTools: new Set(OWN_TOOL_NAMES), shadowedTools: r.shadowedTools },
  });
  delete r.mode;
  delete r.onNotice;
  delete r.orgSettled;
  r.sessions = createSessionStore(mkdtempSync(path.join(tmpdir(), "aoc-monitor-")), () => r.mode());
  rt = r;
  rt.setBundle(agentWith([entry("Floor", "org", "active", { bash: "block" }), entry("No writes", "agent", "active", { write: "hold" })]));
  host = hostFor(rt, rt.log);
  host.onNotice((_, text) => void notices.push(text));
});

async function run(tool: string, callId: string, args: Record<string, unknown> = {}) {
  await host.toolBefore({ sessionId: sid, callId, tool, args });
  host.toolAfter({ callId, tool }, "done");
}

const rows = () => rt.auditRows as Record<string, any>[];

describe("workspace Monitor on OpenCode", () => {
  test("Quiet runs a blocked and a held call, records what Enforce would do, and shows nothing", async () => {
    rt.sessions.open(sid, null, rt.mode());
    await run("bash", "c1", { command: "ls" });
    await run("write", "c2", { filePath: "/w/a.txt", content: "x" });

    expect(rows().map((r) => [r.tool, r.status, r.would_be, r.would_be_code])).toEqual([
      ["bash", "success", "block", "policy_v2_block"],
      ["write", "success", "hold", "approval_required"],
    ]);
    expect(rows()[0]!.would_be_reason).toContain('"Floor" blocks bash');
    expect(stub.paths()).toEqual([]);
    expect(notices).toEqual([]);
  });

  test("Show in chat tells the user once per stopped call and still runs it", async () => {
    org = { mode: "shadow", notices: true };
    rt.sessions.open(sid, null, rt.mode());
    await run("bash", "c1", { command: "ls" });
    await run("read", "c2", { filePath: "/w/a.txt" });

    expect(notices).toEqual(['ArmorIQ would block this call in Enforce (ArmorIQ policy "Floor" blocks bash (bash#0)). Monitor let it run.']);
    expect(rows().map((r) => [r.tool, r.status, r.would_be])).toEqual([
      ["bash", "success", "block"],
      ["read", "success", undefined],
    ]);
  });

  test("a notice goes only to the plugin instance whose session made the call", async () => {
    org = { mode: "shadow", notices: true };
    const other = hostFor(rt, rt.log);
    const otherNotices: string[] = [];
    other.onNotice((_, text) => void otherNotices.push(text));
    rt.sessions.open(sid, null, rt.mode());
    await run("bash", "c1", { command: "ls" });

    expect(notices).toHaveLength(1);
    expect(otherNotices).toEqual([]);
  });

  test("Block stops the call and writes no would_be", async () => {
    org = { mode: "enforce", notices: false };
    rt.sessions.open(sid, null, rt.mode());
    await expect(host.toolBefore({ sessionId: sid, callId: "c1", tool: "bash", args: { command: "ls" } })).rejects.toBeInstanceOf(GuardDenied);
    expect(rows()).toEqual([expect.objectContaining({ tool: "bash", status: "blocked" })]);
    expect(rows()[0]!.would_be).toBeUndefined();
  });

  test("the mode follows the workspace when signed in, and is monitor when signed out", () => {
    org = { mode: "enforce", notices: false };
    expect(rt.mode()).toBe("enforce");
    org = { mode: "shadow", notices: true };
    expect(rt.mode()).toBe("monitor");
    process.env.ARMORIQ_ORG_MODE = "enforce";
    try {
      expect(rt.mode()).toBe("enforce");
    } finally {
      delete process.env.ARMORIQ_ORG_MODE;
    }
    rt.setLogin(null);
    expect(rt.mode()).toBe("monitor");
  });

  test("after a switch from Quiet to Block, the first turn's directive waits for the workspace answer", async () => {
    Object.assign(rt.org, { refresh: () => Bun.sleep(20).then(() => void (org = { mode: "enforce", notices: false })) });
    host.event({ kind: "session_created", sessionId: sid, parentId: null });
    expect(rt.mode()).toBe("monitor");
    expect(await host.systemDirective(sid)).toBe(INTENT_DIRECTIVE);
  });
});

describe("the workspace mode source", () => {
  test("starts in Block until the workspace answers, asks through the SDK as a Monitor-aware client, keeps the answer on disk", async () => {
    const standIn = await startStandIn();
    let reply: unknown = { version: 3, policy: null, enforcementMode: "shadow", monitorNotices: true };
    standIn.answer("profilesActive", () => ({ status: 200, body: reply }));
    try {
      const file = path.join(mkdtempSync(path.join(tmpdir(), "aoc-org-")), "org-mode.json");
      const log = { info() {}, warn() {}, error() {} };
      const login = { ...stub.login(), backend: standIn.url };
      const outcomes: unknown[] = [];
      const source = createOrgMode(file, log, undefined, (who, outcome) => void outcomes.push([who.apiKey, (outcome as { status?: number }).status]));
      expect(source.current(login)).toEqual({ mode: "enforce", notices: false });
      expect(source.known(login)).toBe(false);

      await source.refresh(login);
      expect(source.current(login)).toEqual({ mode: "shadow", notices: true });
      const req = standIn.requests[0]!;
      expect(req).toMatchObject({ route: "profilesActive", method: "GET", path: "/v1/policy/profiles/active" });
      expect(req.headers["x-api-key"]).toBe(login.apiKey);
      expect(req.headers["x-armoriq-monitor-aware"]).toBe("1");
      expect(String(req.headers["x-armoriq-client"])).toStartWith("armoropencode");
      expect(outcomes).toEqual([[login.apiKey, 200]]);

      reply = { enforcementMode: "enforce" };
      await source.refresh(login);
      expect(createOrgMode(file, log).current(login)).toEqual({ mode: "enforce", notices: false });
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ mode: "enforce", notices: false });

      reply = { message: "nope" };
      await source.refresh(login);
      expect(source.current(login).mode).toBe("enforce");
      expect(standIn.requests.map((r) => r.route)).toEqual(["profilesActive", "profilesActive", "profilesActive"]);
    } finally {
      await standIn.close();
    }
  });
});

describe("the workspace mode source, edge cases", () => {
  const log = { info() {}, warn() {}, error() {} };
  const tmpFile = () => path.join(mkdtempSync(path.join(tmpdir(), "aoc-org-")), "org-mode.json");
  const loginFor = (orgId: string): Login => ({ ...stub.login(), orgId });

  test("refresh resolves once the answer is in", async () => {
    const source = createOrgMode(tmpFile(), log, async () => {
      await Bun.sleep(30);
      return { mode: "enforce", notices: false };
    });
    await source.refresh(loginFor("org-1"));
    expect(source.current(loginFor("org-1")).mode).toBe("enforce");
  });

  test("a cache saved for another workspace does not count", async () => {
    const file = tmpFile();
    await createOrgMode(file, log, async () => ({ mode: "enforce", notices: false })).refresh(loginFor("org-1"));
    const reread = createOrgMode(file, log, async () => null);
    expect(reread.current(loginFor("org-1")).mode).toBe("enforce");
    expect(reread.current(loginFor("org-2"))).toEqual({ mode: "enforce", notices: false });
    expect(reread.known(loginFor("org-2"))).toBe(false);
  });

  test("one member cannot reuse another member's mode in the same workspace", async () => {
    const file = tmpFile();
    const alice = { ...loginFor("org-1"), userId: "alice" };
    const bob = { ...alice, userId: "bob", apiKey: "bob-key" };
    const source = createOrgMode(file, log, async () => ({ mode: "shadow", notices: false }));

    await source.refresh(alice);
    expect(source.current(alice).mode).toBe("shadow");
    expect(source.current(bob).mode).toBe("enforce");
    expect(createOrgMode(file, log).current(bob).mode).toBe("enforce");
  });

  test("a profile without a member has no persisted mode", async () => {
    const file = tmpFile();
    const login = { ...loginFor("org-1"), userId: "" };
    const source = createOrgMode(file, log, async () => ({ mode: "shadow", notices: false }));

    await source.refresh(login);
    expect(source.current(login).mode).toBe("shadow");
    expect(createOrgMode(file, log).current(login).mode).toBe("enforce");
  });

  test("the same answer for a new workspace is saved under that workspace", async () => {
    const file = tmpFile();
    await createOrgMode(file, log, async () => ({ mode: "enforce", notices: false })).refresh(loginFor("org-1"));
    await createOrgMode(file, log, async () => ({ mode: "enforce", notices: false })).refresh(loginFor("org-2"));
    expect(createOrgMode(file, log).current(loginFor("org-2")).mode).toBe("enforce");
  });

  test("a refresh for another workspace does not reuse the one in flight", async () => {
    const source = createOrgMode(tmpFile(), log, async (login) => {
      await Bun.sleep(20);
      return login.orgId === "org-b" ? { mode: "enforce", notices: false } : { mode: "shadow", notices: false };
    });
    const first = source.refresh(loginFor("org-a"));
    await source.refresh(loginFor("org-b"));
    await first;
    expect(source.current(loginFor("org-b")).mode).toBe("enforce");
  });

  test("a slow answer for the previous workspace does not replace the current one's", async () => {
    const source = createOrgMode(tmpFile(), log, async (login) => {
      if (login.orgId === "org-a") {
        await Bun.sleep(40);
        return { mode: "shadow", notices: false };
      }
      return { mode: "enforce", notices: false };
    });
    const first = source.refresh(loginFor("org-a"));
    await source.refresh(loginFor("org-b"));
    await first;
    expect(source.current(loginFor("org-b")).mode).toBe("enforce");
  });

  test("a live reply must use enforcementMode and an unbound cache cannot confirm Monitor", async () => {
    const standIn = await startStandIn();
    standIn.answer("profilesActive", () => ({ status: 200, body: { mode: "enforce", notices: true } }));
    try {
      const file = tmpFile();
      const login = { ...loginFor("org-1"), backend: standIn.url };
      const source = createOrgMode(file, log);
      await source.refresh(login);
      expect(source.current(login)).toEqual({ mode: "enforce", notices: false });

      writeFileSync(file, JSON.stringify({ mode: "shadow", notices: true }));
      const unbound = createOrgMode(file, log);
      expect(unbound.known(login)).toBe(false);
      expect(unbound.current(login)).toEqual({ mode: "enforce", notices: false });
    } finally {
      await standIn.close();
    }
  });

  test("a failed save leaves no temp file behind and is logged", async () => {
    const file = tmpFile();
    mkdirSync(path.join(file, "blocker"), { recursive: true });
    const warnings: string[] = [];
    const source = createOrgMode(file, { ...log, warn: (msg: string) => void warnings.push(msg) }, async () => ({ mode: "enforce", notices: false }));
    await source.refresh(loginFor("org-1"));
    expect(readdirSync(path.dirname(file)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(warnings).toContain("org mode not saved");
  });
});

describe("the first calls of a session", () => {
  const blockAfterFetch = () => {
    (rt as any).org = {
      current: () => org,
      refresh: async () => {
        await Bun.sleep(30);
        org = { mode: "enforce", notices: false };
      },
    };
  };

  test("wait for the workspace answer, so a workspace in Block blocks the first one", async () => {
    blockAfterFetch();
    await expect(host.toolBefore({ sessionId: "ses_fresh" as SessionID, callId: "c1", tool: "bash", args: { command: "ls" } })).rejects.toBeInstanceOf(GuardDenied);
  });

  test("made at once, all wait", async () => {
    blockAfterFetch();
    const call = (callId: string) => host.toolBefore({ sessionId: "ses_pair" as SessionID, callId, tool: "bash", args: { command: "ls" } });
    const results = await Promise.allSettled([call("c1"), call("c2")]);
    expect(results.map((r) => r.status === "rejected" && r.reason instanceof GuardDenied)).toEqual([true, true]);
  });
});

describe("an unknown workspace mode", () => {
  const log = { info() {}, warn() {}, error() {} };
  const tmpFile = () => path.join(mkdtempSync(path.join(tmpdir(), "aoc-org-")), "org-mode.json");
  const login = (): Login => ({ ...stub.login(), orgId: "org-u" });

  test("no saved answer, a missing file or a corrupt one resolves to Block", () => {
    const corrupt = tmpFile();
    writeFileSync(corrupt, "{not json");
    const wrong = tmpFile();
    writeFileSync(wrong, JSON.stringify({ mode: "quiet" }));
    for (const file of [tmpFile(), corrupt, wrong]) {
      const source = createOrgMode(file, log, async () => null);
      expect(source.current(login())).toEqual({ mode: "enforce", notices: false });
      expect(source.known(login())).toBe(false);
    }
  });

  test("a failed fetch with nothing confirmed stays Block; with a confirmed Monitor it keeps Monitor", async () => {
    const file = tmpFile();
    const failing = createOrgMode(file, log, async () => {
      throw new Error("503");
    });
    await failing.refresh(login());
    expect(failing.current(login()).mode).toBe("enforce");

    await createOrgMode(file, log, async () => ({ mode: "shadow", notices: true })).refresh(login());
    const after = createOrgMode(file, log, async () => {
      throw new Error("503");
    });
    await after.refresh(login());
    expect(after.current(login())).toEqual({ mode: "shadow", notices: true });
    expect(after.known(login())).toBe(true);
  });
});

describe("an unknown workspace mode through Runtime.before", () => {
  test("with no confirmed answer and the mode endpoint failing, the workspace floor blocks bash", async () => {
    const source = createOrgMode(path.join(mkdtempSync(path.join(tmpdir(), "aoc-org-")), "org-mode.json"), { info() {}, warn() {}, error() {} }, async () => null);
    (rt as any).org = source;
    expect(rt.mode()).toBe("enforce");
    const { handleArmorCommand } = await import("../src/commands/armor.ts");
    expect(handleArmorCommand("/armor status", sid, rt)).toContain("Workspace mode: not confirmed yet, so Block applies");
    rt.sessions.open(sid, null, rt.mode());
    let message = "";
    try {
      await run("bash", "c1", { command: "ls" });
    } catch (error) {
      message = String((error as Error).message);
    }
    expect(message).toContain("[policy_v2_block]");
    expect(rows().map((r) => [r.tool, r.status])).toEqual([["bash", "blocked"]]);
  });
});

test("a rejected key on the workspace mode request reaches the login's posture and leaves Block", async () => {
  const standIn = await startStandIn();
  standIn.answer("profilesActive", () => ({ status: 401, body: { code: "key_rejected" } }));
  try {
    const outcomes: unknown[] = [];
    const login = { ...stub.login(), backend: standIn.url };
    const source = createOrgMode(path.join(mkdtempSync(path.join(tmpdir(), "aoc-org-")), "org-mode.json"), { info() {}, warn() {}, error() {} }, undefined, (who, outcome) => void outcomes.push([who, outcome]));
    await source.refresh(login);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toEqual([login, expect.objectContaining({ name: "KeyRejectedError" })]);
    expect(source.current(login).mode).toBe("enforce");
    expect(source.known(login)).toBe(false);
  } finally {
    await standIn.close();
  }
});

test("an unreachable edge is reported as an error and leaves Block", async () => {
  const standIn = await startStandIn();
  const login = { ...stub.login(), backend: standIn.url };
  await standIn.close();
  const outcomes: unknown[] = [];
  const source = createOrgMode(path.join(mkdtempSync(path.join(tmpdir(), "aoc-org-")), "org-mode.json"), { info() {}, warn() {}, error() {} }, undefined, (_who, outcome) => void outcomes.push(outcome));
  await source.refresh(login);
  expect(outcomes).toEqual([expect.any(Error)]);
  expect(source.current(login).mode).toBe("enforce");
});
