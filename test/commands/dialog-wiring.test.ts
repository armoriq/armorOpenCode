import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("acquireHost confirms policy changes through the native dialog", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "armor-dialog-wiring-"));
  const proc = Bun.spawn([process.execPath, path.join(import.meta.dir, "dialog-wiring-child.ts")], {
    env: { ...process.env, HOME: dir, ARMORIQ_HOME: path.join(dir, ".armoriq"), ARMORIQ_BACKEND_URL: "", ARMORIQ_API_KEY: "" }, stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(code, err).toBe(0);
  const result = JSON.parse(out.trim().split("\n").at(-1)!);
  expect(result.dialogs).toBe(1);
  expect(result.reply).toContain("Applied");
});
