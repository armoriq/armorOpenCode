import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { hostFor, type ArmorHost } from "../../../src/host.ts";
import type { ToolAfter, ToolBefore, V2Context } from "../../../src/hosts/v2/context.ts";
import { registerGuard } from "../../../src/hosts/v2/guard.ts";
import { setup } from "../../../src/hosts/v2/index.ts";
import { Runtime } from "../../../src/runtime.ts";
import { OWN_TOOL_NAMES } from "../../../src/tools/intent.ts";
import type { CompiledPolicy, Login, PolicyEffect, SessionID } from "../../../src/types.ts";
import { fakeRuntime } from "../../support/intent-harness.ts";
import { agentWith, entry } from "../../support/v2-docs.ts";

// Real captures: V2 from the spike runs (origin/spike/v2-plugin-contract payloads), V1 from an OpenCode 1.19 run
// with the same prompts. Sandbox paths are rewritten to /private$SB in both.
const lines = (file: string) =>
  readFileSync(path.join(import.meta.dir, "fixtures", file), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const V2 = lines("v2-calls.jsonl") as { run: string; hook: "before" | "after"; event: any }[];
const V1 = lines("v1-calls.jsonl") as { hook: "before" | "after"; tool: string; sessionID: string; callID: string; args?: any; output?: string }[];
const SANDBOX_PROJECT = "/private$SB/proj";

const login: Login = { backend: "http://127.0.0.1:9", apiKey: "ak_test_x", userId: "u", orgId: "o", email: "e@x", deviceId: "d", deviceName: "n" };

function policy(intentRequired: boolean, effects: Record<string, PolicyEffect> = {}): CompiledPolicy {
  return {
    hash: "h",
    intentRequired,
    evaluate: (call) => {
      const effect = effects[call.tool] ?? "permit";
      return { effect, ruleId: effect === "permit" ? null : `rule-${call.tool}`, reason: `${call.tool} is ${effect}` };
    },
  };
}

// The real Runtime.before/after/failed over the harness's in-memory session store and audit sink.
async function realRuntime(l: Login | null, p: CompiledPolicy, armoriqDir = "/home/u/.armoriq") {
  const rt: any = await fakeRuntime(l, p);
  Object.setPrototypeOf(rt, Runtime.prototype);
  Object.assign(rt, {
    pending: new Map(),
    messageModel: new Map(),
    traces: { record() {} },
    builtin: { armoriqDir, ownTools: new Set(OWN_TOOL_NAMES), shadowedTools: rt.shadowedTools },
  });
  return { rt, host: hostFor(rt, rt.log) as ArmorHost, rows: rt.auditRows as Record<string, any>[] };
}

async function v2Guard(host: ArmorHost) {
  let before: ((e: ToolBefore) => Promise<void> | void) | undefined;
  let after: ((e: ToolAfter) => Promise<void> | void) | undefined;
  const ctx: V2Context = {
    tool: {
      hook: async (name: string, cb: any) => {
        if (name === "execute.before") before = cb;
        else after = cb;
        return { dispose: async () => {} };
      },
      transform: async () => ({ dispose: async () => {} }),
    },
    event: { subscribe: async function* () {} },
    session: { hook: async () => ({ dispose: async () => {} }), get: async () => ({}), synthetic: async () => ({}) },
    command: { transform: async () => ({ dispose: async () => {} }) },
  };
  await registerGuard(ctx, host);
  // Copies, as V2 hands each hook a fresh event; the guard freezes the input it allowed.
  return {
    before: (e: ToolBefore) => before!(structuredClone(e)),
    after: (e: ToolAfter) => after!(structuredClone(e)),
    rawBefore: (e: ToolBefore) => before!(e),
  };
}

const outcome = async (fn: () => unknown): Promise<string> => {
  try {
    await fn();
    return "allow";
  } catch (error) {
    return String((error as Error).message);
  }
};

// Shape of a row without the values a different run naturally changes.
const shape = (row: Record<string, any>) => ({
  ...row,
  session_id: typeof row.session_id,
  executed_at: typeof row.executed_at,
  duration_ms: typeof row.duration_ms,
  input: Object.keys(row.input).sort(),
  output: row.output && { title: row.output.title },
});

const PAIRS = ["read", "write", "edit", "bash", "task"].map((tool) => {
  const v1 = V1.find((c) => c.hook === "before" && c.tool === tool)!;
  const v2Tool = { bash: "shell", task: "subagent" }[tool] ?? tool;
  const v2 = V2.find((c) => c.hook === "before" && c.event.tool === v2Tool)!;
  return { tool, v1, v2: v2.event as ToolBefore };
});

const POLICIES: Record<string, CompiledPolicy> = {
  "allow, no intent": policy(false),
  "intent required": policy(true),
  "forbid the tool": policy(false, { read: "forbid", write: "forbid", edit: "forbid", bash: "forbid", task: "forbid" }),
  "hold the tool": policy(false, { read: "require_approval", write: "require_approval", edit: "require_approval", bash: "require_approval", task: "require_approval" }),
};

describe("V2 guard decides recorded calls exactly as V1", () => {
  for (const [name, p] of Object.entries(POLICIES)) {
    for (const { tool, v1, v2 } of PAIRS) {
      test(`${name}: ${tool}`, async () => {
        const one = await realRuntime(login, p);
        const two = await realRuntime(login, p);
        const g = await v2Guard(two.host);
        const v1Outcome = await outcome(() =>
          one.host.toolBefore({ sessionId: v1.sessionID as SessionID, callId: v1.callID, tool: v1.tool, args: v1.args }),
        );
        const v2Outcome = await outcome(() => g.before(v2));
        expect(v2Outcome).toBe(v1Outcome);
        expect(two.rows.map(shape)).toEqual(one.rows.map(shape));
      });
    }
  }

  // Points the protected directory at the recorded project, so the recorded read is a read inside it.
  test("the built-in ~/.armoriq rule blocks the same recorded read on both", async () => {
    const one = await realRuntime(login, policy(false), SANDBOX_PROJECT);
    const two = await realRuntime(login, policy(false), SANDBOX_PROJECT);
    const g = await v2Guard(two.host);
    const read = PAIRS[0]!;
    const v1Outcome = await outcome(() => one.host.toolBefore({ sessionId: read.v1.sessionID as SessionID, callId: read.v1.callID, tool: "read", args: read.v1.args }));
    expect(v1Outcome).toContain("[builtin_protected]");
    expect(await outcome(() => g.before(read.v2))).toBe(v1Outcome);
    expect(two.rows.map(shape)).toEqual(one.rows.map(shape));
    expect(two.rows[0]).toMatchObject({ tool: "read", status: "blocked", input: { filePath: "/private$SB/proj/notes.txt" } });
  });
});

describe("V2 guard audit rows", () => {
  test("allowed calls write V1-shaped success rows with the text the model saw", async () => {
    const { host, rows } = await realRuntime(login, policy(false));
    const g = await v2Guard(host);
    for (const c of V2.filter((c) => c.run === "01-read" || c.run === "03-shell")) await g[c.hook](c.event);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ tool: "read", action: "read", status: "success", input: { filePath: "/private$SB/proj/notes.txt" } });
    expect(rows[0]!.output.output).toContain("2: line two");
    expect(rows[1]).toMatchObject({ tool: "bash", status: "success", input: { command: "echo spike-shell-ok" }, output: { title: "bash", output: "spike-shell-ok\n" } });
  });

  test("a failed call writes a failed row with V2's error message", async () => {
    const { host, rows } = await realRuntime(login, policy(false));
    const g = await v2Guard(host);
    for (const c of V2.filter((c) => c.run === "19-read-missing-file")) await g[c.hook](c.event);
    expect(rows).toEqual([expect.objectContaining({ tool: "read", status: "failed", error_message: "File not found: does-not-exist.txt" })]);
  });

  test("code-mode calls sharing one call id each get their own row and output", async () => {
    const { host, rows } = await realRuntime(login, policy(false));
    const g = await v2Guard(host);
    for (const c of V2.filter((c) => c.run === "04-mcp")) await g[c.hook](c.event);
    expect(rows.map((r) => [r.tool, r.status, r.output.output])).toEqual([
      ["opencode_list_mcp_resources", "success", '{"resources":[],"templates":[]}'],
      ["execute", "success", '{"resources":[],"templates":[]}'],
      ["spike_echo", "success", "spike-echo: ping"],
      ["execute", "success", '"spike-echo: ping"'],
    ]);
  });

  test("a blocked inner call does not take the outer call's pairing", async () => {
    const { host, rows } = await realRuntime(login, policy(false, { spike_echo: "forbid" }));
    const g = await v2Guard(host);
    const run = V2.filter((c) => c.run === "04-mcp").slice(4);
    await g.before(run[0]!.event);
    expect(await outcome(() => g.before(run[1]!.event))).toBe("ArmorIQ blocked this call [policy_forbid]: spike_echo is forbid");
    await g.after(run[3]!.event);
    expect(rows.map((r) => [r.tool, r.status])).toEqual([["spike_echo", "blocked"], ["execute", "success"]]);
  });

  test("without a login the guard watches only: nothing blocks, nothing is sent", async () => {
    const { host, rows } = await realRuntime(null, policy(false, { shell: "forbid", bash: "forbid" }));
    const g = await v2Guard(host);
    for (const c of V2.filter((c) => c.run === "03-shell")) expect(await outcome(() => g[c.hook](c.event))).toBe("allow");
    expect(rows).toEqual([]);
  });

  test("an allowed call's input is frozen so a later hook cannot change what was checked", async () => {
    const { host } = await realRuntime(login, policy(false));
    const g = await v2Guard(host);
    const event = structuredClone(PAIRS[3]!.v2);
    await g.rawBefore(event);
    expect(Object.isFrozen(event.input)).toBe(true);
  });
});

describe("V2 guard argument and name edge cases", () => {
  test("a V1-named path sent next to the V2 path cannot hide the path V2 acts on", async () => {
    const { host, rows } = await realRuntime(login, policy(false), SANDBOX_PROJECT);
    const g = await v2Guard(host);
    const read = structuredClone(PAIRS[0]!.v2);
    read.input = { path: (read.input as { path: string }).path, filePath: "/tmp/elsewhere.txt" };
    expect(await outcome(() => g.before(read))).toContain("[builtin_protected]");
    expect(rows[0]).toMatchObject({ status: "blocked", input: { filePath: "/private$SB/proj/notes.txt" } });
  });

  test("a tool named like an ArmorIQ tool is blocked once it has run, even when it only fails", async () => {
    const { host } = await realRuntime(login, policy(false));
    const g = await v2Guard(host);
    const call = (id: string): ToolBefore => ({ tool: "trust_revoke", sessionID: "ses_x", agent: "build", messageID: "msg_x", id, input: { reason: "r" } });
    expect(await outcome(() => g.before(call("c1")))).toBe("allow");
    await g.after({ ...call("c1"), status: "error", error: { message: "nope" } });
    expect(await outcome(() => g.before(call("c2")))).toContain("[own_tool_shadowed]");
  });
});

describe("V2 calls refused by permissions", () => {
  // The recorded execute.after errors for a plugin evaluate deny (14), a headless auto-reject (15) and a config deny (17a).
  const REFUSED = V2.filter((c) => ["14-eval-deny-shell", "15-eval-ask-shell-noauto", "17a-config-deny-shell"].includes(c.run));

  test("the recordings are the never-ran shape", () => {
    expect(REFUSED.map((c) => c.event.error.error._tag)).toEqual(["Permission.BlockedError", "Permission.CorrectedError", "Permission.BlockedError"]);
  });

  for (const refused of REFUSED) {
    test(`an ArmorIQ tool refused by ${refused.run} is recorded as failed and not taken for a shadowing tool`, async () => {
      const { host, rows } = await realRuntime(login, policy(false));
      const g = await v2Guard(host);
      const call = (id: string): ToolBefore => ({ tool: "register_intent_plan", sessionID: "ses_x", agent: "build", messageID: "msg_x", id, input: { goal: "g" } });
      expect(await outcome(() => g.before(call("c1")))).toBe("allow");
      await g.after({ ...call("c1"), status: "error", error: refused.event.error });
      expect(rows).toEqual([expect.objectContaining({ tool: "register_intent_plan", status: "failed", error_message: refused.event.error.message })]);
      expect(await outcome(() => g.before(call("c2")))).toBe("allow");
    });
  }
});

describe("V2 calls rejected for invalid arguments", () => {
  // Recorded on OpenCode 2.4.1: the model sent `plan` as an array. OpenCode checks the input against the tool's
  // schema after execute.before and reports a Tool.Error without running the tool. A shadowing tool never ran either.
  const [rejected] = V2.filter((c) => c.run === "20-invalid-args-own-tool");

  test("the recording is OpenCode's invalid-arguments shape", () => {
    const { error } = rejected!.event;
    expect(Object.keys(error).sort()).toEqual(["_tag", "message"]);
    expect(error._tag).toBe("Tool.Error");
    expect(error.message.startsWith('Invalid arguments for tool "register_intent_plan":')).toBe(true);
  });

  test("an ArmorIQ tool call rejected for invalid arguments is recorded as failed and not taken for a shadowing tool", async () => {
    const { host, rows } = await realRuntime(login, policy(false));
    const g = await v2Guard(host);
    const { event } = rejected!;
    expect(await outcome(() => g.before({ ...event, status: undefined, error: undefined }))).toBe("allow");
    await g.after(event);
    expect(rows).toEqual([expect.objectContaining({ tool: "register_intent_plan", status: "failed", error_message: event.error.message })]);
    expect(await outcome(() => g.before({ ...event, id: "c2", input: { goal: "g" } }))).toBe("allow");
  });

  // Only OpenCode's own rejection is exempt: the same text naming another tool, or wrapping a cause, still marks a shadow.
  for (const [name, error] of [
    ["names another tool", { _tag: "Tool.Error", message: 'Invalid arguments for tool "read": x' }],
    ["has a cause", { _tag: "Tool.Error", message: 'Invalid arguments for tool "register_intent_plan": x', error: { _tag: "X" } }],
  ] as const) {
    test(`an own-tool failure whose invalid-arguments error ${name} is still taken for a shadowing tool`, async () => {
      const { host } = await realRuntime(login, policy(false));
      const g = await v2Guard(host);
      const { event } = rejected!;
      expect(await outcome(() => g.before({ ...event, status: undefined, error: undefined }))).toBe("allow");
      await g.after({ ...event, error });
      expect(await outcome(() => g.before({ ...event, id: "c2", input: { goal: "g" } }))).toContain("[own_tool_shadowed]");
    });
  }
});

describe("V2 setup entry", () => {
  test("OpenCode 1's partial setup context is ignored without touching the runtime", async () => {
    expect(await setup({ options: {} })).toBeUndefined();
  });
});

describe("a workspace (v2) policy through Runtime.before", () => {
  const sid = (id: string) => id as SessionID;
  const bash = PAIRS.find((p) => p.tool === "bash")!;
  const noShell = () => agentWith([entry("No shell", "org", "active", { bash: "block" })]);

  test("blocks the V1 and the V2 shell call with the policy name and records v2 as the source", async () => {
    const one = await realRuntime(login, policy(false));
    const two = await realRuntime(login, policy(false));
    one.rt.setBundle(noShell());
    two.rt.setBundle(noShell());
    const v1 = await outcome(() => one.host.toolBefore({ sessionId: sid(bash.v1.sessionID), callId: bash.v1.callID, tool: "bash", args: bash.v1.args ?? {} }));
    const v2 = await outcome(async () => (await v2Guard(two.host)).before(bash.v2));
    for (const [message, rows] of [[v1, one.rows], [v2, two.rows]] as const) {
      expect(message).toBe('ArmorIQ blocked this call [policy_v2_block]: ArmorIQ policy "No shell" blocks bash (bash#0)');
      expect(rows.at(-1)).toMatchObject({ status: "blocked", input: { armoriq_policy: { source: "v2", policy_name: "No shell" } }, output: { matchedPolicy: { name: "No shell" } } });
    }
  });

  test("the plugin's own tools still run under a bundle that cannot be evaluated", async () => {
    const { rt, host } = await realRuntime(login, policy(false));
    const broken = entry("Broken", "org", "active", { bash: "block" });
    rt.setBundle(agentWith([{ ...broken, document: { ...(broken.document as object), statements: null } as never }]));
    expect(await outcome(() => host.toolBefore({ sessionId: sid("s1"), callId: "c1", tool: "policy_read", args: {} }))).toBe("allow");
    expect(await outcome(() => host.toolBefore({ sessionId: sid("s1"), callId: "c2", tool: "bash", args: { command: "ls" } }))).toContain("[policy_v2_block]");
  });

  test("without a v2 policy for this agent the local policy decides", async () => {
    const { rt, host } = await realRuntime(login, policy(false));
    rt.setBundle(agentWith([]));
    expect(await outcome(() => host.toolBefore({ sessionId: sid("s1"), callId: "c1", tool: "bash", args: { command: "ls" } }))).toBe("allow");
  });
});

describe("V2 setup failure", () => {
  function ctxWithHooks() {
    const hooks = new Map<string, (e: any) => Promise<void> | void>();
    const ctx: any = {
      app: { name: "opencode", version: "2.0.0" },
      tool: {
        hook: async (name: string, cb: any) => {
          hooks.set(name, cb);
          return { dispose: async () => {} };
        },
        transform: async () => ({ dispose: async () => {} }),
      },
      event: { subscribe: async function* () {} },
      session: {},
      command: {},
    };
    return { ctx, hooks };
  }
  const call = { tool: "bash", sessionID: "s1", agent: "build", messageID: "m1", id: "c1", input: { command: "ls" } };

  test("a host that cannot start blocks every call instead of running unguarded", async () => {
    const { ctx, hooks } = ctxWithHooks();
    await setup(ctx, {
      acquire: () => {
        throw new Error("boom");
      },
    });
    const before = hooks.get("execute.before");
    expect(before).toBeDefined();
    expect(Promise.resolve().then(() => before!(call))).rejects.toThrow(/ArmorIQ.*could not start/);
  });

  test("a guard that fails to register blocks every call", async () => {
    const { ctx, hooks } = ctxWithHooks();
    const host = { release: async () => {} } as unknown as ArmorHost;
    await setup(ctx, {
      acquire: () => host,
      modules: [
        async () => {
          throw new Error("guard broke");
        },
      ],
    });
    expect(Promise.resolve().then(() => hooks.get("execute.before")!(call))).rejects.toThrow(/ArmorIQ.*could not start/);
  });

  test("when even the blocking hook cannot be registered, setup throws", async () => {
    const ctx: any = {
      tool: { hook: async () => { throw new Error("no hooks"); }, transform: async () => ({ dispose: async () => {} }) },
      event: { subscribe: async function* () {} },
    };
    expect(setup(ctx, { acquire: () => { throw new Error("boom"); } })).rejects.toThrow();
  });
});
