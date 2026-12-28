import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { seedCredentials } from "../../../bench/lib/login.ts";
import type { Sandbox } from "../../../bench/lib/opencode.ts";
import { startStubBackend, type StubBackend } from "../../../bench/lib/stub-backend.ts";
import { scratch, until } from "../../io/helpers/stub.ts";

let backend: StubBackend;
beforeAll(() => {
  backend = startStubBackend();
});
afterAll(() => backend.stop());

const auditRows = () => backend.requests().filter((r) => r.path === "/v1/audit").flatMap((r) => (r.body as { rows: { tool: string }[] }).rows);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  test(`${signal} to an OpenCode 1 server sends the queued audit rows and frees the drain lease before the process dies`, async () => {
    backend.reset();
    backend.on("POST /v1/audit", { delayMs: 400 });
    const root = scratch("aoc-sig-");
    const home = path.join(root, "home");
    await seedCredentials({ home } as Sandbox, backend.url);
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "shutdown-child.ts"), root], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        ARMORIQ_HOME: path.join(home, ".armoriq"),
        ARMORIQ_BACKEND_URL: backend.url,
        ARMORIQ_ORG_MODE: "enforce",
        ARMOROPENCODE_NO_AUTO_UPDATE: "1",
      },
      stdout: "pipe",
      stderr: "inherit",
    });
    const reader = child.stdout.getReader();
    let out = "";
    while (!out.includes("ready")) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`child exited before it was ready: ${out}`);
      out += new TextDecoder().decode(value);
    }
    await until(() => auditRows().length >= 1, 5_000);

    const sent = performance.now();
    child.kill(signal);
    await child.exited;
    const ms = performance.now() - sent;

    expect(child.signalCode).toBe(signal);
    expect(ms).toBeLessThan(4_000);
    const queues = path.join(home, ".armoriq", "armoropencode", "audit");
    const [tag] = readdirSync(queues);
    const queue = path.join(queues, tag!);
    expect(existsSync(path.join(queue, "drain.lease"))).toBe(false);
    expect(Number(readFileSync(path.join(queue, "shipped.offset"), "utf8"))).toBe(statSync(path.join(queue, "current.jsonl")).size);
    expect(auditRows().map((r) => r.tool)).toEqual(["write", "write"]);
  }, 20_000);
}
