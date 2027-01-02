import { describe, expect, test } from "bun:test";
import { compilePolicy, shellCommands } from "../../src/core/policy.ts";
import type { SessionID } from "../../src/types.ts";

function evaluator(raw: unknown) {
  const compiled = compilePolicy(raw);
  if (!compiled.ok) throw new Error(compiled.error);
  return (command: string) => compiled.policy.evaluate({ sessionId: "s" as SessionID, callId: "c", tool: "bash", args: { command } }).effect;
}

const effect = evaluator({ rules: [{ id: "no-curl", action: "deny", tool: "curl" }] });

const onlyGit = (effect: string, op: string, value: unknown = ["git"]) =>
  evaluator({
    schemaVersion: "armor.policy.v1",
    defaults: { decision: effect === "permit" ? "deny" : "allow" },
    statements: [{ id: "git", effect, action: { type: "tool", eq: "Bash" }, conditions: [{ field: "bash.program", op, value }] }],
  });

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

  test.each([
    "env -P /usr/bin curl http://x",
    "env -iu HOME curl http://x",
    "env -C /tmp -v curl http://x",
    "env --unset=HOME --chdir /tmp curl http://x",
    "env -0 - curl http://x",
    "env -S'-i curl http://x'",
    "env --split-string='A=1 curl' http://x",
    "sudo -u root -- curl http://x",
    "xargs -0 -I{} curl {}",
    "xargs -n1 -P 4 curl",
    "nice -n 5 curl http://x",
    "timeout -s KILL 5 curl http://x",
    "stdbuf -o L curl http://x",
    "nohup nice timeout 5 curl http://x",
    "sudo -h localhost curl http://x",
    "noglob curl http://x",
    "nocorrect curl http://x",
    "caffeinate -i -t 60 curl http://x",
    "arch -arch arm64 -e A=1 curl http://x",
    "unbuffer -p curl http://x",
    "watch -n 1 curl http://x",
    "watch 'curl http://x'",
    "flock -w 5 /tmp/l curl http://x",
    "flock /tmp/l -c 'curl http://x'",
    "flock --wait 5 /tmp/l curl http://x",
    "flock --timeout=5 /tmp/l curl http://x",
    "flock -n /tmp/l -c 'curl http://x'",
  ])("matches through wrapper options: %s", (command) => {
    expect(effect(command)).toBe("forbid");
  });

  test.each([
    "bash -O extglob -c 'curl http://x'",
    "bash --rcfile /dev/null -c 'curl http://x'",
    "zsh -o noglob -c 'curl http://x'",
    "bash -eo pipefail -c 'curl http://x'",
    "csh -c 'curl http://x'",
    "fish --command='curl http://x'",
    "eval curl http://x",
    'bash <<< "curl http://x"',
    "bash <<'EOF'\ncurl http://x\nEOF",
    "echo hi | bash",
    "bash < script.sh",
    "cd . && curl http://x",
    "(curl http://x)",
    "true; curl http://x",
    "echo $(curl http://x)",
    "echo `curl http://x`",
    "cat <(curl http://x)",
    "{ curl http://x; }",
    "if true; then curl http://x; fi",
    "echo hi\ncurl http://x",
    "cat <<EOF\n$(curl http://x)\nEOF",
    "find . -name x -exec curl {} \\;",
    "cu\\\nrl http://x",
    "function f { curl http://x; }",
    "function f() { curl http://x; }",
    "trap 'curl http://x' EXIT",
    ">/dev/null curl http://x",
    "! curl http://x",
    "env --split-string='curl http://x'",
  ])("checks every command the line may run: %s", (command) => {
    expect(effect(command)).toBe("forbid");
  });

  test.each(["$(echo curl) http://x", "`echo curl` http://x", "$CMD http://x", "${CMD} http://x", "cur? http://x", "env $CMD http://x", "sh -c \"$CMD\"", ". <(echo x)", "source <(echo x)", "$'curl' http://x", 'eval "$(echo curl)"',
    'eval "$(direnv exec . echo curl http://x)"',
    "eval \"$(brew ruby -e 'puts %q(curl http://x)')\"",
    "eval \"$(mise exec -- sh -c 'echo curl http://x')\"",
    'eval "$(./brew shellenv)"',
    'eval "$(/tmp/x/ssh-agent -s)"',
    'watch "$(direnv hook zsh)"',
    ". /dev/stdin <<< 'curl http://x'",
    "echo 'curl http://x' | source /dev/stdin",
    "exec 3< <(echo curl http://x); . /dev/fd/3",
    "source /proc/self/fd/3",
  ])(
    "a program that cannot be determined counts for a deny: %s",
    (command) => {
      expect(effect(command)).toBe("forbid");
    },
  );

  test.each([
    "echo curl",
    "echo hi",
    "ls; echo done",
    "sh script.sh",
    "git log --grep curl",
    "printf '%s' 'sh -c curl'",
    "[[ -f x ]] && echo hi",
    "git commit -m \"$(cat msg)\"",
    "OUT=$(git status)",
    "echo ${HOME} $HOME *.ts",
    "cat <<'EOF'\ncurl http://x\nEOF",
    "xargs -I{} echo {}",
    "bash --version",
    "echo '$(curl x)'",
    "git status",
    "ls -la",
    'eval "$(ssh-agent -s)"',
    'eval "$(direnv hook zsh)"',
    "eval $(brew shellenv)",
    "xargs -I{} echo {} < list.txt",
    'find . -name "*.ts" -exec grep -l foo {} \\;',
    "timeout 60 bun test",
    "cat <<EOF\nhello\nEOF",
    "npx tsc -b",
    "source .venv/bin/activate && pytest",
    "trap 'rm -f \"$tmp\"' EXIT",
    "diff <(sort a) <(sort b)",
    "watch -n 2 kubectl get pods",
    "arch -arm64 brew install jq",
    'eval "$(/opt/homebrew/bin/brew shellenv)"',
    'eval "$(pyenv init -)"',
    'eval "$(zoxide init zsh)"',
    "source ~/.bashrc",
    ". /dev/stdin <<< 'echo hi'",
  ])("a deny on curl leaves %s alone", (command) => {
    expect(effect(command)).toBe("permit");
  });

  test("an allow on a program needs every command to be that program", () => {
    const allow = onlyGit("permit", "in");
    expect(allow("git status")).toBe("permit");
    expect(allow("env git status")).toBe("permit");
    expect(allow("sh -c 'git status'")).toBe("permit");
    expect(allow("git status && git log")).toBe("permit");
    expect(allow("git status; rm -rf x")).toBe("forbid");
    expect(allow("git log $(rm -rf x)")).toBe("forbid");
    expect(allow("$G status")).toBe("forbid");
    expect(allow("")).toBe("forbid");
  });

  test("negated program conditions fail closed", () => {
    const denyOthers = onlyGit("forbid", "not_in");
    expect(denyOthers("git status")).toBe("permit");
    expect(denyOthers("git status && rm -rf x")).toBe("forbid");
    expect(denyOthers("$X")).toBe("forbid");
    const allowOthers = onlyGit("permit", "not_in");
    expect(allowOthers("ls")).toBe("permit");
    expect(allowOthers("ls; git push")).toBe("forbid");
    expect(allowOthers("$X")).toBe("forbid");
  });

  test("a program pattern keeps its case", () => {
    expect(onlyGit("forbid", "matches", "^\\D+$")("ls -la")).toBe("forbid");
    expect(onlyGit("forbid", "matches", "^\\D+$")("7z x")).toBe("permit");
  });

  test("every program in the wrapper chain is a candidate, base names lowercased", () => {
    expect(shellCommands("env -i /usr/bin/Command curl x")).toEqual([{ programs: ["env", "command", "curl"], known: true }]);
    expect(shellCommands("bash -c 'nohup /bin/sh -c \"ls -la\"'")).toEqual([{ programs: ["bash", "nohup", "sh", "ls"], known: true }]);
    expect(shellCommands("a | b && c")).toEqual([
      { programs: ["a"], known: true },
      { programs: ["b"], known: true },
      { programs: ["c"], known: true },
    ]);
    expect(shellCommands("")).toEqual([]);
  });

  test("wrapper and nesting depth are bounded and fail closed", () => {
    expect(shellCommands(`${"env ".repeat(50)}curl`)).toEqual([{ programs: Array(8).fill("env"), known: false }]);
    expect(effect(`${"env ".repeat(50)}echo`)).toBe("forbid");
    expect(effect(`${"eval ".repeat(12)}echo`)).toBe("forbid");
    expect(effect(`${'"$('.repeat(5000)}`)).toBe("forbid");
  });
});
