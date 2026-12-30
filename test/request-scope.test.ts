import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { startStandIn, type StandIn } from "@armoriq/sdk/plugin/testing";
import { reanchorDelta } from "../bench/lib/stub-backend.ts";
import { waitFor } from "./pumps/stub-backend.ts";
import { agentWith, entry } from "./support/v2-docs.ts";

const GUARD = path.join(import.meta.dir, "request-scope", "no-network.ts");
const DRIVER = path.join(import.meta.dir, "request-scope", "driver.ts");
const EVERY_CALL = [
  "policyBundle",
  "profilesActive",
  "mint",
  "check",
  "reanchor",
  "revoke",
  "audit",
  "telemetryLease",
  "traces",
  "usageStream",
  "usageBatch",
] as const;

const LOOPBACK = ["127.0.0.1", "localhost", "::1", "[::1]"];

let standIn: StandIn | undefined;
let proxy: net.Server | undefined;

afterEach(async () => {
  await standIn?.close();
  standIn = undefined;
  proxy?.close();
  proxy = undefined;
});

async function refusingProxy(seen: string[]): Promise<string> {
  const server = (proxy = net.createServer((socket) => {
    socket.once("data", (chunk) => {
      seen.push(chunk.toString().split("\r\n")[0]!);
      socket.end("HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n");
    });
  }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
}

function answerEveryCall(s: StandIn): void {
  const ok = (body: unknown) => () => ({ status: 200, body });
  s.answer("policyBundle", ok({ orgId: "org-1", agents: [agentWith([entry("No writes", "agent", "active", { write: "hold" })])] }));
  s.answer("profilesActive", ok({ version: 1, policy: null, enforcementMode: "enforce", monitorNotices: false }));
  s.answer("mint", (req) => ({
    status: 200,
    body: {
      success: true,
      jwt_token: "jwt-1",
      plan_id: "plan-1",
      plan_hash: (req.body as { plan_hash?: unknown }).plan_hash,
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      policy_validation: { validated: true, allowed_tools: [], denied_tools: [] },
    },
  }));
  s.answer("check", ok({ allowed: false, enforcementAction: "hold", reason: "hold:write#0", approval: { delegationId: "req-1" } }));
  s.answer("reanchor", (req) => ok({ trustId: "trust-1", delta: reanchorDelta(req.body) })());
  s.answer("revoke", ok({ trustId: "trust-2", delta: "d" }));
  s.answer("audit", (req) => ok({ written: (req.body as { rows: unknown[] }).rows.length, failures: [] })());
  s.answer("telemetryLease", ok({ captureMode: "metadata", revision: 1, expiresAt: new Date(Date.now() + 3_600_000).toISOString() }));
  s.answer("traces", () => ({ status: 200 }));
  s.answer("usageStream", ok({ generation: crypto.randomUUID() }));
  s.answer("usageBatch", (req) => {
    const batch = req.body as { snapshots: { sessionId: string; usageDate: string; usageHour: string }[]; calls?: { records: unknown[] }[] };
    const results = batch.snapshots.map(({ sessionId, usageDate, usageHour }) => ({ sessionId, usageDate, usageHour, status: "applied" }));
    const stored = (batch.calls ?? []).reduce((n, c) => n + c.records.length, 0);
    return ok({ results, calls: { stored, duplicates: 0 } })();
  });
}

test("a whole OpenCode session sends ArmorIQ calls only to the configured origin, all through the SDK", async () => {
  const s = (standIn = await startStandIn());
  answerEveryCall(s);
  const home = mkdtempSync(path.join(tmpdir(), "aoc-scope-"));
  const repo = path.join(home, "repo");
  mkdirSync(repo);
  const connectLog = path.join(home, "connects.jsonl");
  const proxied: string[] = [];
  const proxyUrl = await refusingProxy(proxied);
  const port = Number(new URL(s.url).port);
  const direct = ["127.0.0.1", "localhost", "[::1]"].map((host) => `${host}:${port}`).join(",");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    ARMORIQ_HOME: path.join(home, ".armoriq"),
    ARMORIQ_API_KEY: "ak_live_request_scope",
    ARMORIQ_BACKEND_URL: s.url,
    ARMORIQ_PROXY_URL: s.url,
    ARMORIQ_CSRG_URL: s.url,
    ARMOROPENCODE_NO_AUTO_UPDATE: "1",
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    NO_PROXY: direct,
    no_proxy: direct,
    AOC_CONNECT_LOG: connectLog,
    AOC_REPO: repo,
  };
  const child = Bun.spawn([process.execPath, "--preload", GUARD, DRIVER], { cwd: path.join(import.meta.dir, ".."), env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();
  const routes = () => new Set(s.requests.map((r) => r.route));
  await waitFor(() => EVERY_CALL.every((route) => routes().has(route)), 30_000, "every call").catch(() => {});
  child.stdin.end();
  const exitCode = await child.exited;
  const outcome = { exitCode, stdout: await stdout, stderr: await stderr };

  expect(outcome).toMatchObject({ exitCode: 0 });
  const lines = outcome.stdout.trim().split("\n");
  const replies = JSON.parse(lines.at(-2)!) as Record<string, string>;
  expect((JSON.parse(lines.at(-1)!) as { timersFired: number }).timersFired).toBeGreaterThan(0);
  expect(replies.register).toStartWith("Intent registered: 2 steps.");
  expect(replies.bash).toBe("ran");
  expect(replies.write).toContain("Approval request req-1");
  expect(replies.revise).toStartWith("Intent revised (revision 2)");
  expect(replies.revoke).toStartWith("Intent token revoked.");

  const offRoute = s.requests.filter((r) => !r.route || !r.headers["x-armoriq-transport"]);
  expect(offRoute.map((r) => `${r.method} ${r.path}`)).toEqual([]);
  const connects = readFileSync(connectLog, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { via: string; host: string; port: unknown; path?: string; command?: string });
  expect(connects.length).toBeGreaterThan(0);
  const dialsStandIn = (c: (typeof connects)[number]) => !c.path && !c.command && LOOPBACK.includes(c.host) && (c.via.startsWith("dns.") || c.via === "Bun.dns.lookup" || Number(c.port) === port);
  expect(connects.filter((c) => !dialsStandIn(c))).toEqual([]);
  expect(proxied).toEqual([]);
  expect(EVERY_CALL.filter((route) => !routes().has(route))).toEqual([]);
}, 60_000);
