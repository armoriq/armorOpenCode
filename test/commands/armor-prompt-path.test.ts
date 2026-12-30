import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

test("an /armor policy prompt never stages, confirms or cancels; only the command path does", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "armor-prompt-path-"));
  const proc = Bun.spawn([process.execPath, path.join(import.meta.dir, "armor-prompt-path-child.ts")], {
    env: { ...process.env, HOME: dir, ARMORIQ_HOME: path.join(dir, ".armoriq"), ARMORIQ_BACKEND_URL: "", ARMORIQ_API_KEY: "" }, stdout: "pipe", stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(code, err).toBe(0);
  const result = JSON.parse(out.trim().split("\n").at(-1)!);
  expect(result.policyFile.startsWith(dir)).toBe(true);
  expect(result.firstConfirm).toContain("Applied");
  expect(result.unchangedAfterPrompts).toBe(true);
  expect(result.secondConfirm).toContain("Applied");
  expect(result.removed).toBe(true);
  expect(result.lateUnchanged).toBe(true);
  expect(result.lateStillPending).toContain("Discarded");
});
