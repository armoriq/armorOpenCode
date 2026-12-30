import { describe, expect, test } from "bun:test";
import { compilePolicy, shellPrograms } from "../../src/core/policy.ts";
import type { SessionID } from "../../src/types.ts";

const compiled = compilePolicy({ rules: [{ id: "no-curl", action: "deny", tool: "curl" }] });
if (!compiled.ok) throw new Error(compiled.error);
const effect = (command: string) => compiled.policy.evaluate({ sessionId: "s" as SessionID, callId: "c", tool: "bash", args: { command } }).effect;

describe("program-name rules", () => {
  test.each([
    "curl http://x",
    "/usr/bin/curl http://x",
    "./curl http://x",
    "CURL http://x",
    '"curl" http://x',
    "\\curl http://x",
    "A=1 curl http://x",
    "env curl http://x",
    "env -i FOO=1 /usr/bin/curl http://x",
    "env -u HOME -- curl http://x",
    "env -S 'curl http://x'",
    "command curl http://x",
    "command -p curl http://x",
    "exec curl http://x",
    "nohup curl http://x",
    'sh -c "curl http://x"',
    "bash -lc 'curl http://x'",
    "/bin/zsh -e -c 'env /usr/bin/curl http://x'",
    'sh -c "sh -c \\"curl http://x\\""',
  ])("a deny on curl matches %s", (command) => {
    expect(effect(command)).toBe("forbid");
  });

  test.each(["echo curl", "ls; echo done", "sh script.sh", "git log --grep curl", "printf '%s' 'sh -c curl'"])("a deny on curl leaves %s alone", (command) => {
    expect(effect(command)).toBe("permit");
  });

  test("every program in the wrapper chain is a candidate, base names lowercased", () => {
    expect(shellPrograms("env -i /usr/bin/Command curl x")).toEqual(["env", "command", "curl"]);
    expect(shellPrograms("bash -c 'nohup /bin/sh -c \"ls -la\"'")).toEqual(["bash", "nohup", "sh", "ls"]);
    expect(shellPrograms("")).toEqual([]);
  });

  test("wrapper depth is bounded", () => {
    expect(shellPrograms(`${"env ".repeat(50)}curl`)).toHaveLength(8);
  });
});
