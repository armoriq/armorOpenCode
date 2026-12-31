import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "../..");
const SDK_PLUGIN = "@armoriq/sdk-next/plugin";

test("loading the plugin entry loads the SDK plugin module, so no hook pays for it", async () => {
  const home = mkdtempSync(path.join(tmpdir(), "aoc-edge-"));
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const id = Bun.resolveSync(${JSON.stringify(SDK_PLUGIN)}, ${JSON.stringify(root)});
const before = id in require.cache;
await import(${JSON.stringify(path.join(root, "src", "plugin.ts"))});
console.log(JSON.stringify({ before, after: id in require.cache }));`,
      ],
      { cwd: home, env: { PATH: process.env.PATH ?? "", HOME: home, ARMORIQ_HOME: path.join(home, ".armoriq") }, stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(out.trim())).toEqual({ before: false, after: true });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);
