import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export type DialogAnswer = "apply" | "cancel" | "unavailable" | "no-program";
export type ConfirmDialog = (text: string) => Promise<DialogAnswer>;
export type RunResult = { code: number | null; stdout: string; stderr: string; missing: boolean };
export type Run = (cmd: string, args: readonly string[], env: Record<string, string>, timeoutMs: number) => Promise<RunResult>;

const TITLE = "ArmorIQ policy change";
const TIMEOUT_S = 120;
const APPLESCRIPT = [
  "on run argv",
  `set answer to display dialog (item 1 of argv) with title "${TITLE}" buttons {"Cancel", "Apply"} default button "Cancel" cancel button "Cancel" with icon caution giving up after ${TIMEOUT_S}`,
  'if gave up of answer then return "cancel"',
  'if button returned of answer is "Apply" then return "apply"',
  'return "cancel"',
  "end run",
];
const DISPLAY_VARS = ["DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "XAUTHORITY"];
const SAFE_VALUE = /^[A-Za-z0-9_.:/-]+$/;
const NO_DISPLAY = /cannot open display|could not connect to display|cannot connect to x server|failed to open display/i;
const UNSAFE_CHARS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;

export const dialogText = (text: string): string =>
  text.replace(UNSAFE_CHARS, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

export function dialogEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Record<string, string> {
  const out: Record<string, string> = { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" };
  if (platform !== "linux") return out;
  for (const name of DISPLAY_VARS) {
    const value = env[name];
    if (value && SAFE_VALUE.test(value)) out[name] = value;
  }
  if (!out.XAUTHORITY && env.HOME && SAFE_VALUE.test(env.HOME)) out.XAUTHORITY = path.join(env.HOME, ".Xauthority");
  return out;
}

const execRun: Run = (cmd, args, env, timeoutMs) =>
  new Promise((resolve) => {
    execFile(cmd, args, { env, timeout: timeoutMs, encoding: "utf8", windowsHide: true }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : null) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr), missing: (error as NodeJS.ErrnoException | null)?.code === "ENOENT" });
    });
  });

export function nativeConfirmDialog(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, run: Run = execRun): ConfirmDialog {
  const childEnv = dialogEnv(env, platform);
  const timeoutMs = (TIMEOUT_S + 10) * 1000;
  return async (raw) => {
    if (env.SSH_CONNECTION || env.SSH_TTY) return "unavailable";
    const text = dialogText(raw);
    if (platform === "darwin") {
      const r = await run("/usr/bin/osascript", [...APPLESCRIPT.flatMap((line) => ["-e", line]), text], childEnv, timeoutMs);
      if (r.missing) return "unavailable";
      if (r.code === 0) return r.stdout.trim() === "apply" ? "apply" : "cancel";
      return /-128\b/.test(r.stderr) ? "cancel" : "unavailable";
    }
    if (platform !== "linux" || !(childEnv.DISPLAY || childEnv.WAYLAND_DISPLAY)) return "unavailable";
    const tools: [string, string[]][] = [
      ["/usr/bin/zenity", ["--question", "--no-markup", `--title=${TITLE}`, "--ok-label=Apply", "--cancel-label=Cancel", "--default-cancel", `--timeout=${TIMEOUT_S}`, "--width=640", `--text=${text}`]],
      ["/usr/bin/kdialog", ["--title", TITLE, "--warningyesno", text, "--yes-label", "Apply", "--no-label", "Cancel"]],
    ];
    const home = mkdtempSync(path.join(tmpdir(), "armor-dialog-"));
    try {
      for (const [cmd, args] of tools) {
        const r = await run(cmd, args, { ...childEnv, HOME: home }, timeoutMs);
        if (r.missing) continue;
        if (r.code === 0) return "apply";
        return (r.code === 1 || r.code === 5) && !NO_DISPLAY.test(r.stderr) ? "cancel" : "unavailable";
      }
      return "no-program";
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };
}

export const noDialog: ConfirmDialog = async () => "unavailable";
