import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dialogText, nativeConfirmDialog, type Run, type RunResult } from "../../src/commands/dialog.ts";

type Call = { cmd: string; args: readonly string[]; env: Record<string, string> };
const runner = (...results: Partial<RunResult>[]) => {
  const calls: Call[] = [];
  const run: Run = async (cmd, args, env) => {
    calls.push({ cmd, args, env });
    return { code: 0, stdout: "", stderr: "", missing: false, ...results[calls.length - 1] };
  };
  return { calls, run };
};
const agentEnv = { HOME: "/h", LD_PRELOAD: "/tmp/x.so", DYLD_INSERT_LIBRARIES: "/tmp/y.dylib", BUN_OPTIONS: "--preload x", PATH: "/tmp/agent:/usr/bin" };

describe("native confirm dialog", () => {
  test("macOS runs osascript by absolute path with a fixed environment and reads the answer from a variable", async () => {
    const { calls, run } = runner({ stdout: "apply\n" });
    expect(await nativeConfirmDialog(agentEnv, "darwin", run)("Apply?")).toBe("apply");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.cmd).toBe("/usr/bin/osascript");
    expect(calls[0]!.env).toEqual({ PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" });
    const script = calls[0]!.args.filter((_, i, a) => a[i - 1] === "-e").join("\n");
    expect(script).toContain("set answer to display dialog (item 1 of argv)");
    expect(script).toContain('if button returned of answer is "Apply" then return "apply"');
    expect(script).toContain('buttons {"Cancel", "Apply"} default button "Cancel" cancel button "Cancel"');
    expect(script).not.toContain("result");
    expect(calls[0]!.args.at(-1)).toBe("Apply?");
  });

  test("Cancel, a timeout, other output and a missing binary never apply", async () => {
    expect(await nativeConfirmDialog({}, "darwin", runner({ code: 1, stderr: "execution error: User canceled. (-128)" }).run)("x")).toBe("cancel");
    expect(await nativeConfirmDialog({}, "darwin", runner({ stdout: "cancel" }).run)("x")).toBe("cancel");
    expect(await nativeConfirmDialog({}, "darwin", runner({ stdout: "apply please" }).run)("x")).toBe("cancel");
    expect(await nativeConfirmDialog({}, "darwin", runner({ code: null, stderr: "killed" }).run)("x")).toBe("unavailable");
    expect(await nativeConfirmDialog({}, "darwin", runner({ code: null, missing: true }).run)("x")).toBe("unavailable");
  });

  test("NODE_OPTIONS stays out of the dialog's environment and over SSH no dialog is shown", async () => {
    const node = runner({ stdout: "apply" });
    expect(await nativeConfirmDialog({ NODE_OPTIONS: "--require x" }, "darwin", node.run)("x")).toBe("apply");
    expect(node.calls[0]!.env.NODE_OPTIONS).toBeUndefined();
    const ssh = runner();
    expect(await nativeConfirmDialog({ SSH_CONNECTION: "1 2 3 4" }, "darwin", ssh.run)("x")).toBe("unavailable");
    expect(ssh.calls).toEqual([]);
  });

  test("Linux passes only the display variables, tries zenity then kdialog, and needs a display", async () => {
    const both = runner({ code: null, missing: true }, { code: 0 });
    expect(await nativeConfirmDialog({ ...agentEnv, DISPLAY: ":0", XDG_RUNTIME_DIR: "/run/user/1" }, "linux", both.run)("x")).toBe("apply");
    expect(both.calls.map((c) => c.cmd)).toEqual(["/usr/bin/zenity", "/usr/bin/kdialog"]);
    const { HOME: home, ...rest } = both.calls[0]!.env;
    expect(rest).toEqual({ PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", DISPLAY: ":0", XDG_RUNTIME_DIR: "/run/user/1", XAUTHORITY: "/h/.Xauthority" });
    expect(home).toStartWith(tmpdir());
    expect(home).not.toBe("/h");
    expect(both.calls[1]!.env.HOME).toBe(home);
    expect(existsSync(home!)).toBe(false);
    expect(both.calls[0]!.args).toEqual(expect.arrayContaining(["--no-markup", "--default-cancel"]));
    const x11 = runner({ code: 0 });
    await nativeConfirmDialog({ DISPLAY: ":0", XAUTHORITY: "/run/user/1/xauth", HOME: "/h" }, "linux", x11.run)("x");
    expect(x11.calls[0]!.env.XAUTHORITY).toBe("/run/user/1/xauth");
    expect(await nativeConfirmDialog({ DISPLAY: ":0" }, "linux", runner({ code: 1, stderr: "Gtk-WARNING: cannot open display: :0" }).run)("x")).toBe("unavailable");
    expect(await nativeConfirmDialog({ DISPLAY: ":0" }, "linux", runner({ code: null, missing: true }, { code: null, missing: true }).run)("x")).toBe("no-program");
    expect(await nativeConfirmDialog({ DISPLAY: ":0" }, "linux", runner({ code: 1 }).run)("x")).toBe("cancel");
    expect(await nativeConfirmDialog({}, "linux", runner().run)("x")).toBe("unavailable");
    expect(await nativeConfirmDialog({ DISPLAY: ":0 $(x)" }, "linux", runner().run)("x")).toBe("unavailable");
    expect(await nativeConfirmDialog({}, "win32", runner().run)("x")).toBe("unavailable");
  });

  test("control, line-separator and direction characters in the text are escaped; newlines stay", async () => {
    expect(dialogText("a\nb\rc\u2028d\u202ee\u0007f\u200bg")).toBe("a\nb\\u000dc\\u2028d\\u202ee\\u0007f\\u200bg");
    const { calls, run } = runner({ stdout: "cancel" });
    await nativeConfirmDialog({}, "darwin", run)("+ policy1: deny x\r+ fake line");
    expect(calls[0]!.args.at(-1)).toBe("+ policy1: deny x\\u000d+ fake line");
  });
});
