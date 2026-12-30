import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startStandIn, type StandIn } from "@armoriq/sdk-next/plugin/testing";
import { rowIdFor } from "../../src/io/audit-migrate.ts";
import { readyEdge } from "../../src/io/edge.ts";
import { createAuditPump, type AuditPump } from "../../src/pumps/audit.ts";
import type { AuditRow, Login } from "../../src/types.ts";
import pkg from "../../package.json" with { type: "json" };
import { login, memoryLog, row, scratch, until } from "../io/helpers/stub.ts";

const FAST = { intervalMs: 60_000, minBackoffMs: 20, maxBackoffMs: 40 };
let standIn: StandIn | undefined;
let pumps: AuditPump[] = [];

beforeAll(() => {
  delete process.env.ARMORIQ_PROXY_URL;
  delete process.env.ARMORIQ_CSRG_URL;
});

afterEach(async () => {
  for (const p of pumps) await p.stop();
  pumps = [];
  await standIn?.close();
  standIn = undefined;
  delete process.env.ARMORIQ_PROXY_URL;
  delete process.env.ARMORIQ_CSRG_URL;
});

async function setup(opts: { current?: () => Login | null; dataDir?: string; timing?: object; saved?: () => Login[] } = {}) {
  standIn ??= await startStandIn();
  process.env.ARMORIQ_PROXY_URL = standIn.url;
  process.env.ARMORIQ_CSRG_URL = standIn.url;
  const me = login(standIn.url);
  const { log, lines } = memoryLog();
  const dataDir = opts.dataDir ?? scratch();
  const outcomes: [Login, unknown][] = [];
  const pump = createAuditPump({
    dataDir,
    login: opts.current ?? (() => me),
    savedLogins: opts.saved,
    log,
    report: (from, outcome) => outcomes.push([from, outcome]),
    timing: opts.timing ?? FAST,
  });
  pumps.push(pump);
  return { pump, me, lines, dataDir, outcomes, standIn };
}

const onDisk = (dataDir: string, tool: string) =>
  existsSync(join(dataDir, "audit")) &&
  readdirSync(join(dataDir, "audit"), { recursive: true, withFileTypes: true }).some(
    (f) => f.isFile() && readFileSync(join(f.parentPath, f.name), "utf8").includes(`"tool":"${tool}"`),
  );

const auditRequests = () => standIn!.requests.filter((r) => r.route === "audit");
const sentRows = () => auditRequests().flatMap((r) => (r.body as { rows: AuditRow[] }).rows);

describe("audit pump on the SDK audit queue", () => {
  test("rows go to the proxy's /v1/audit through the SDK, with the key, the client and a row id each", async () => {
    const { pump } = await setup();
    pump.enqueue(row("bash"));
    pump.enqueue(row("read"));
    pump.kick();
    await until(() => sentRows().length === 2);
    const req = auditRequests()[0]!;
    expect(req.method).toBe("POST");
    expect(req.path).toBe("/v1/audit");
    expect(req.headers["x-api-key"]).toBe("ak_live_test");
    expect(req.headers["x-armoriq-client"]).toBe(`armoropencode/${pkg.version}`);
    expect(req.headers["x-armoriq-monitor-aware"]).toBe("1");
    expect(sentRows().map((r) => r.tool)).toEqual(["bash", "read"]);
    for (const r of sentRows()) expect(r.client_row_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(sentRows().some((r) => "_enqueuedAt" in r)).toBe(false);
  });

  test("a round in which ArmorIQ defers every row ends the drain instead of looping", async () => {
    const { pump } = await setup();
    standIn!.answer("audit", (req) => ({ status: 200, body: { written: 0, failures: (req.body as { rows: unknown[] }).rows.map((_, index) => ({ index, error: "row timeout" })) } }));
    pump.enqueue(row("slow"));
    pump.kick();
    await until(() => auditRequests().length >= 1);
    await Bun.sleep(300);
    expect(auditRequests().length).toBe(1);
    pump.kick();
    await until(() => auditRequests().length === 2);
    expect(sentRows().map((r) => r.tool)).toEqual(["slow", "slow"]);
  });

  test("a row ArmorIQ calls invalid goes to quarantine and is not sent again", async () => {
    const { pump, me, dataDir } = await setup();
    standIn!.answer("audit", (req) => {
      const rows = (req.body as { rows: AuditRow[] }).rows;
      const bad = rows.findIndex((r) => r.tool === "bad");
      return { status: 200, body: { written: rows.length - (bad >= 0 ? 1 : 0), failures: bad >= 0 ? [{ index: bad, error: "invalid row: input must be an object" }] : [] } };
    });
    pump.enqueue(row("good"));
    pump.enqueue(row("bad"));
    pump.kick();
    await until(() => auditRequests().length === 1);
    await Bun.sleep(100);
    pump.kick();
    await Bun.sleep(150);
    expect(sentRows().map((r) => r.tool)).toEqual(["good", "bad"]);
    const quarantine = join(dataDir, "audit", readyEdge(me)!.loginTag, "quarantine.jsonl");
    expect(readFileSync(quarantine, "utf8")).toContain("invalid row: input must be an object");
  });

  test("a 429 holds the login's queue back for the backoff, even when kicked", async () => {
    const { pump } = await setup({ timing: { intervalMs: 60_000, minBackoffMs: 400, maxBackoffMs: 800 } });
    standIn!.answer("audit", () => ({ status: 429, headers: { "retry-after": "1" } }));
    pump.enqueue(row("bash"));
    pump.kick();
    await until(() => auditRequests().length === 1);
    pump.kick();
    await Bun.sleep(150);
    expect(auditRequests().length).toBe(1);
  });

  test("rows written under one login ship with that login's key after the login changes", async () => {
    standIn = await startStandIn();
    const a = login(standIn.url, "ak_live_aaaa");
    const b = login(standIn.url, "ak_live_bbbb");
    let current: Login = a;
    standIn.answer("audit", () => ({ status: 503 }));
    const { pump } = await setup({ current: () => current });
    pump.enqueue(row("from-a"));
    pump.kick();
    await until(() => auditRequests().length >= 1);
    standIn.answer("audit", () => ({ status: 200, body: { failures: [] } }));
    current = b;
    pump.enqueue(row("from-b"));
    await Bun.sleep(60);
    pump.retryNow();
    const keysFor = (tool: string) => auditRequests().filter((r) => (r.body as { rows: AuditRow[] }).rows.some((x) => x.tool === tool)).map((r) => r.headers["x-api-key"]);
    await until(() => keysFor("from-b").length > 0 && keysFor("from-a").length > 1);
    expect(new Set(keysFor("from-a"))).toEqual(new Set(["ak_live_aaaa"]));
    expect(new Set(keysFor("from-b"))).toEqual(new Set(["ak_live_bbbb"]));
  });

  test("a rejected key's lane is reported for its own login and dropped, while the new login's rows ship", async () => {
    standIn = await startStandIn();
    const a = login(standIn.url, "ak_live_aaaa");
    const b = login(standIn.url, "ak_live_bbbb");
    let current: Login = a;
    standIn.answer("audit", () => ({ status: 503 }));
    const { pump, outcomes } = await setup({ current: () => current });
    pump.enqueue(row("from-a"));
    pump.kick();
    await until(() => auditRequests().length >= 1);
    standIn.answer("audit", (req) =>
      req.headers["x-api-key"] === "ak_live_aaaa" ? { status: 401, body: { code: "key_rejected" } } : { status: 200, body: { failures: [] } },
    );
    current = b;
    pump.enqueue(row("from-b"));
    pump.retryNow();
    await until(() => sentRows().some((r) => r.tool === "from-b") && auditRequests().filter((r) => r.headers["x-api-key"] === "ak_live_aaaa").length >= 2);
    const triedA = auditRequests().filter((r) => r.headers["x-api-key"] === "ak_live_aaaa").length;
    pump.retryNow();
    await Bun.sleep(150);
    expect(auditRequests().filter((r) => r.headers["x-api-key"] === "ak_live_aaaa").length).toBe(triedA);
    const rejected = outcomes.filter(([, o]) => (o as Error).name === "KeyRejectedError");
    expect(rejected.length).toBe(1);
    expect(rejected[0]![0].apiKey).toBe("ak_live_aaaa");
    expect(outcomes.filter(([from]) => from.apiKey === "ak_live_bbbb").every(([, o]) => !(o instanceof Error))).toBe(true);
  });

  test("after a restart, rows of an earlier login whose key is still saved ship with that key", async () => {
    standIn = await startStandIn();
    const a = login(standIn.url, "ak_live_aaaa");
    const b = login(standIn.url, "ak_live_bbbb");
    const dataDir = scratch();
    standIn.answer("audit", () => ({ status: 429, headers: { "retry-after": "60" } }));
    const first = await setup({ dataDir, current: () => a, timing: { intervalMs: 60_000, minBackoffMs: 60_000, maxBackoffMs: 60_000 } });
    first.pump.enqueue(row("from-a"));
    first.pump.kick();
    await until(() => auditRequests().length === 1);
    await first.pump.stop();
    standIn.answer("audit", () => ({ status: 200, body: { failures: [] } }));
    const before = auditRequests().length;
    const second = await setup({ dataDir, current: () => b, saved: () => [a, b] });
    second.pump.start();
    await until(() => auditRequests().slice(before).some((r) => r.headers["x-api-key"] === "ak_live_aaaa"));
    expect(auditRequests().at(-1)!.body).toMatchObject({ rows: [{ tool: "from-a" }] });
  });

  test("after a restart, rows of an earlier login whose key ArmorIQ rejects are tried once and the lane is dropped", async () => {
    standIn = await startStandIn();
    const a = login(standIn.url, "ak_live_aaaa");
    const b = login(standIn.url, "ak_live_bbbb");
    const dataDir = scratch();
    standIn.answer("audit", () => ({ status: 429, headers: { "retry-after": "60" } }));
    const first = await setup({ dataDir, current: () => a, timing: { intervalMs: 60_000, minBackoffMs: 60_000, maxBackoffMs: 60_000 } });
    first.pump.enqueue(row("from-a"));
    first.pump.kick();
    await until(() => auditRequests().length === 1);
    await first.pump.stop();
    standIn.answer("audit", (req) =>
      req.headers["x-api-key"] === "ak_live_aaaa" ? { status: 401, body: { code: "key_rejected" } } : { status: 200, body: { failures: [] } },
    );
    const before = auditRequests().length;
    const second = await setup({ dataDir, current: () => b, saved: () => [a, b] });
    second.pump.start();
    second.pump.enqueue(row("from-b"));
    second.pump.kick();
    await until(() => sentRows().some((r) => r.tool === "from-b") && auditRequests().length - before >= 2);
    second.pump.retryNow();
    await Bun.sleep(150);
    expect(auditRequests().slice(before).filter((r) => r.headers["x-api-key"] === "ak_live_aaaa").length).toBe(1);
    expect(second.outcomes.filter(([, o]) => o instanceof Error).map(([from]) => from.apiKey)).toEqual(["ak_live_aaaa"]);
  });

  test("signed out, nothing is queued or sent", async () => {
    const { pump, dataDir } = await setup({ current: () => null });
    pump.enqueue(row("bash"));
    pump.kick();
    await Bun.sleep(100);
    expect(auditRequests().length).toBe(0);
    expect(existsSync(join(dataDir, "audit"))).toBe(false);
  });

  test("a row too large for one queue line is cut down and still sent", async () => {
    const { pump } = await setup();
    pump.enqueue(row("write", { input: { content: "x".repeat(20_000), filePath: "/tmp/a" }, output: { title: "write", output: "y".repeat(5_000) } }));
    pump.kick();
    await until(() => sentRows().length === 1);
    const sent = sentRows()[0]!;
    expect(Buffer.byteLength(JSON.stringify(sent))).toBeLessThan(4000);
    expect(sent.tool).toBe("write");
    expect(String(sent.input.filePath)).toBe("/tmp/a");
  });

  test("stop sends the rows queued since the last drain before it returns", async () => {
    const { pump } = await setup();
    pump.start();
    await Bun.sleep(50);
    pump.enqueue(row("blocked-at-exit"));
    const started = Date.now();
    await pump.stop();
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(sentRows().map((r) => r.tool)).toEqual(["blocked-at-exit"]);
  });

  test("enqueue leaves the disk write to the next turn of the event loop, off the hook's path", async () => {
    const { pump, dataDir } = await setup();
    pump.enqueue(row("deferred"));
    expect(onDisk(dataDir, "deferred")).toBe(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(onDisk(dataDir, "deferred")).toBe(true);
  });

  test("a blocked row is on disk before enqueue returns", async () => {
    const { pump, dataDir } = await setup();
    pump.enqueue(row("refused", { status: "blocked" }));
    expect(onDisk(dataDir, "refused")).toBe(true);
  });

  test("a blocked row survives a SIGTERM no handler catches, and the next process sends it", async () => {
    const dataDir = scratch();
    const { pump } = await setup({ dataDir });
    const child = Bun.spawnSync(["bun", join(import.meta.dir, "audit-child.ts"), dataDir, standIn!.url, "blocked-at-term", "blocked", "sigterm"], { stderr: "pipe" });
    expect(child.signalCode).toBe("SIGTERM");
    expect(onDisk(dataDir, "blocked-at-term")).toBe(true);
    pump.kick();
    await until(() => sentRows().some((r) => r.tool === "blocked-at-term"));
  });

  test("a row enqueued just before the process exits is on disk and sent by the next process", async () => {
    const dataDir = scratch();
    const { pump } = await setup({ dataDir });
    const child = Bun.spawnSync(["bun", join(import.meta.dir, "audit-child.ts"), dataDir, standIn!.url, "written-at-exit"], { stderr: "pipe" });
    expect(child.exitCode).toBe(0);
    expect(onDisk(dataDir, "written-at-exit")).toBe(true);
    pump.kick();
    await until(() => sentRows().some((r) => r.tool === "written-at-exit"));
  });

  test("rows a held-back pump still has at stop are sent by the next pump on the same data dir", async () => {
    const dataDir = scratch();
    const first = await setup({ dataDir, timing: { intervalMs: 60_000, minBackoffMs: 60_000, maxBackoffMs: 60_000 } });
    standIn!.answer("audit", () => ({ status: 429, headers: { "retry-after": "60" } }));
    first.pump.enqueue(row("left-behind"));
    first.pump.kick();
    await until(() => auditRequests().length === 1);
    const started = Date.now();
    await first.pump.stop();
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(auditRequests().length).toBe(1);
    standIn!.answer("audit", () => ({ status: 200, body: { failures: [] } }));
    const second = await setup({ dataDir });
    second.pump.kick();
    await until(() => sentRows().filter((r) => r.tool === "left-behind").length === 2);
  });
});

describe("moving the SDK 0.8 outbox into the audit queue", () => {
  function seedOutbox(dataDir: string, lines: unknown[]) {
    const dir = join(dataDir, "outbox", "audit");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "999999-abcdef012345.jsonl");
    writeFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
    return file;
  }

  test("unsent rows of the signed-in user, and rows naming no user, ship once under that login; other users' rows stay until that user signs in", async () => {
    const dataDir = scratch();
    const file = seedOutbox(dataDir, [
      { t: "a", id: "999999-abcdef012345.0", n: 0, v: row("mine", { user_id: "user-1" }) },
      { t: "a", id: "999999-abcdef012345.1", n: 0, v: row("acked", { user_id: "user-1" }) },
      { t: "k", ids: ["999999-abcdef012345.1"] },
      { t: "a", id: "999999-abcdef012345.2", n: 3, v: row("nobody") },
      { t: "a", id: "999999-abcdef012345.3", n: 0, v: row("theirs", { user_id: "someone-else" }) },
    ]);
    const { pump, lines } = await setup({ dataDir });
    pump.kick();
    await until(() => sentRows().length === 2);
    expect(sentRows().map((r) => [r.tool, r.client_row_id])).toEqual([
      ["mine", rowIdFor("999999-abcdef012345.0")],
      ["nobody", rowIdFor("999999-abcdef012345.2")],
    ]);
    expect(lines.find((l) => l.message.startsWith("left audit rows"))?.extra).toEqual({ left: 1 });
    await pump.stop();
    const again = await setup({ dataDir });
    again.pump.kick();
    await Bun.sleep(150);
    expect(sentRows().length).toBe(2);
    await again.pump.stop();
    const other = { ...login(standIn!.url, "ak_live_other"), userId: "someone-else" };
    const theirs = await setup({ dataDir, current: () => other });
    theirs.pump.kick();
    await until(() => sentRows().length === 3);
    expect(auditRequests().at(-1)!.headers["x-api-key"]).toBe("ak_live_other");
    expect(sentRows().at(-1)!.client_row_id).toBe(rowIdFor("999999-abcdef012345.3"));
    expect(existsSync(file)).toBe(false);
  });

  test("an outbox file of a process still running is left alone", async () => {
    const dataDir = scratch();
    const dir = join(dataDir, "outbox", "audit");
    mkdirSync(dir, { recursive: true });
    const live = join(dir, `${process.ppid}-abcdef012345.jsonl`);
    writeFileSync(live, `${JSON.stringify({ t: "a", id: "x.0", n: 0, v: row("live") })}\n`);
    const { pump } = await setup({ dataDir });
    pump.kick();
    await Bun.sleep(150);
    expect(sentRows().length).toBe(0);
    expect(existsSync(live)).toBe(true);
  });

  test("row ids are stable UUIDs, so a row moved twice is still one row to ArmorIQ", () => {
    expect(rowIdFor("1-a.0")).toBe(rowIdFor("1-a.0"));
    expect(rowIdFor("1-a.0")).not.toBe(rowIdFor("1-a.1"));
    expect(rowIdFor("1-a.0")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
