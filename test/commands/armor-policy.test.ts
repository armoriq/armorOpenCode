import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parsePolicyVerb, PROPOSAL_TTL_MS, runPolicyVerb } from "../../src/commands/armor-policy.ts";
import { compilePolicy } from "../../src/core/policy.ts";
import type { SessionID } from "../../src/types.ts";

const fresh = () => path.join(mkdtempSync(path.join(tmpdir(), "armor-policy-")), "armoropencode", "policy.json");
const run = (file: string, text: string, now?: number) => runPolicyVerb(parsePolicyVerb(text.split(" "))!, file, now);
const stagedId = (reply: string) => /Staged (pol_[0-9a-f]{8})/.exec(reply)![1]!;
const evaluate = (file: string, tool: string) => {
  const compiled = compilePolicy(JSON.parse(readFileSync(file, "utf8")));
  if (!compiled.ok) throw new Error(compiled.error);
  return compiled.policy.evaluate({ sessionId: "s" as SessionID, callId: "c", tool, args: { command: "ls" } }).effect;
};

describe("parsePolicyVerb", () => {
  test("words that are not a verb are left to the tool summary", () => {
    expect(parsePolicyVerb([])).toBeNull();
    expect(parsePolicyVerb(["bash"])).toBeNull();
  });

  test("add reads several effects and comma separated tools", () => {
    expect(parsePolicyVerb(["add", "deny", "bash,", "webfetch", "hold", "edit"])).toEqual({
      cmd: "add",
      rules: [
        { effect: "forbid", tool: "bash" },
        { effect: "forbid", tool: "webfetch" },
        { effect: "require_approval", tool: "edit" },
      ],
    });
  });

  test("add without an effect, a tool, or with a bad tool name is refused", () => {
    expect(parsePolicyVerb(["add", "bash"])).toMatchObject({ cmd: "invalid" });
    expect(parsePolicyVerb(["add", "deny"])).toMatchObject({ cmd: "invalid" });
    expect(parsePolicyVerb(["add", "deny", "a/b"])).toMatchObject({ cmd: "invalid" });
  });

  test("confirm needs the proposal id; default maps hold and deny", () => {
    expect(parsePolicyVerb(["confirm"])).toMatchObject({ cmd: "invalid" });
    expect(parsePolicyVerb(["confirm", "pol_1"])).toEqual({ cmd: "confirm", id: "pol_1" });
    expect(parsePolicyVerb(["default", "HOLD"])).toEqual({ cmd: "default", decision: "hold" });
    expect(parsePolicyVerb(["default", "maybe"])).toEqual({ cmd: "default", decision: null });
  });
});

describe("staging and confirm", () => {
  test("add only stages; confirm with the id writes a policy that forbids the tool", () => {
    const file = fresh();
    expect(run(file, "list")).toContain("built-in default");
    const reply = run(file, "add deny bash");
    expect(reply).toContain("+ policy1: deny bash");
    expect(() => readFileSync(file)).toThrow();
    expect(run(file, `confirm ${stagedId(reply)}`)).toContain("Applied");
    expect(evaluate(file, "bash")).toBe("forbid");
    expect(evaluate(file, "read")).toBe("permit");
    expect(run(file, "list")).toContain("policy1: deny bash");
  });

  test("a wrong id, an expired proposal and a changed file do not apply", () => {
    const file = fresh();
    const id = stagedId(run(file, "add deny bash"));
    expect(run(file, "confirm pol_nope")).toContain(`staged change is ${id}`);
    expect(run(file, `confirm ${id}`, Date.now() + PROPOSAL_TTL_MS + 1)).toContain("expired");
    expect(run(file, `confirm ${id}`)).toContain("No staged policy change");

    const second = stagedId(run(file, "add deny webfetch"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ schemaVersion: "armor.policy.v1", defaults: { decision: "allow" }, statements: [] }));
    expect(run(file, `confirm ${second}`)).toContain("changed after");
    expect(evaluate(file, "webfetch")).toBe("permit");
  });

  test("cancel discards the staged change", () => {
    const file = fresh();
    const id = stagedId(run(file, "add hold edit"));
    expect(run(file, "cancel")).toBe(`Discarded ${id}.`);
    expect(run(file, `confirm ${id}`)).toContain("No staged policy change");
  });

  test("remove, default and template rewrite the statements and keep intentRequired", () => {
    const file = fresh();
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ intentRequired: false, rules: [{ id: "policy4", action: "deny", tool: "webfetch" }] }));
    run(file, `confirm ${stagedId(run(file, "default deny"))}`);
    expect(evaluate(file, "read")).toBe("forbid");
    run(file, `confirm ${stagedId(run(file, "add allow read"))}`);
    expect(evaluate(file, "read")).toBe("permit");
    expect(run(file, "list")).toContain("policy5: allow read");
    run(file, `confirm ${stagedId(run(file, "remove policy4"))}`);
    expect(run(file, "list")).not.toContain("policy4");
    expect(JSON.parse(readFileSync(file, "utf8")).intentRequired).toBe(false);
    expect(run(file, "remove policy99")).toContain("No rule policy99");

    run(file, `confirm ${stagedId(run(file, "template strict-read-only"))}`);
    expect(evaluate(file, "read")).toBe("permit");
    expect(evaluate(file, "bash")).toBe("require_approval");
    expect(evaluate(file, "edit")).toBe("forbid");
    expect(run(file, "template nope")).toContain("Unknown template");
    run(file, `confirm ${stagedId(run(file, "reset"))}`);
    expect(evaluate(file, "edit")).toBe("permit");
    expect(run(file, "reset")).toContain("No change");
  });

  test("a policy file that does not compile can only be replaced by reset or a template", () => {
    const file = fresh();
    run(file, `confirm ${stagedId(run(file, "add deny bash"))}`);
    writeFileSync(file, "{ not json");
    expect(run(file, "list")).toContain("does not compile");
    expect(run(file, "add deny webfetch")).toContain("does not compile");
    run(file, `confirm ${stagedId(run(file, "template balanced"))}`);
    expect(evaluate(file, "write")).toBe("require_approval");
    expect(JSON.parse(readFileSync(file, "utf8")).schemaVersion).toBe("armor.policy.v1");
  });
});
