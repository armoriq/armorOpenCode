import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { scratch } from "./io/helpers/stub.ts";

test("audit rows of a revoked key do not sign out the login that replaced it, and that key is not tried again", async () => {
  const home = scratch("aoc-relogin-");
  mkdirSync(path.join(home, ".armoriq"), { recursive: true });
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "support", "relogin-child.ts")], {
    env: { PATH: process.env.PATH ?? "", HOME: home, ARMORIQ_HOME: path.join(home, ".armoriq"), ARMOROPENCODE_NO_AUTO_UPDATE: "1" },
    stdout: "pipe",
    stderr: "inherit",
  });
  const out = await new Response(child.stdout).text();
  expect(await child.exited).toBe(0);
  expect(JSON.parse(out)).toEqual({ login: "ak_live_fresh", refused: null, rejectedRetries: 0 });
}, 15_000);
