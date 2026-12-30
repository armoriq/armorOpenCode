import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fitAuditRow } from "../core/audit.ts";
import { migrateOutbox } from "../io/audit-migrate.ts";
import { plugin, readyEdge, type ReadyEdge } from "../io/edge.ts";
import type { AuditRow, Log, Login, Pump } from "../types.ts";

export type AuditPump = Pump & {
  enqueue(row: AuditRow): void;
  retryNow(): void;
};

export type PumpTiming = { intervalMs: number; minBackoffMs: number; maxBackoffMs: number; stopBudgetMs: number; maxRounds: number };
export const DEFAULT_TIMING: PumpTiming = { intervalMs: 5_000, minBackoffMs: 5_000, maxBackoffMs: 600_000, stopBudgetMs: 2_000, maxRounds: 10 };
export const BATCH_ROWS = 100;

type Queue = ReturnType<ReturnType<typeof plugin>["auditQueue"]>;
type Lane = { login: Login; edge: ReadyEdge; queue: Queue; blockedUntil: number; failures: number; migrated: Promise<void> | null };

export function createAuditPump(deps: {
  dataDir: string;
  login: () => Login | null;
  savedLogins?: () => Login[];
  log: Log;
  report?: (login: Login, outcome: unknown) => void;
  timing?: Partial<PumpTiming>;
}): AuditPump {
  const { login, log } = deps;
  const timing = { ...DEFAULT_TIMING, ...deps.timing };
  const lanes = new Map<string, Lane>();
  const rejected = new Set<string>();
  let interval: ReturnType<typeof setInterval> | undefined;
  let running: Promise<void> | null = null;
  let again = false;
  let stopped = false;
  let pending: { lane: Lane; row: AuditRow }[] = [];
  let flushing: ReturnType<typeof setImmediate> | undefined;

  function flush(): void {
    clearImmediate(flushing);
    flushing = undefined;
    const rows = pending;
    pending = [];
    for (const { lane, row } of rows) {
      try {
        lane.queue.append(fitAuditRow(row));
      } catch (error) {
        log.error("an audit row could not be written", { error: String(error), tool: row.tool });
      }
    }
  }

  function open(owner: Login, edge: ReadyEdge): Lane {
    let lane = lanes.get(edge.loginTag);
    if (!lane) {
      lane = { login: owner, edge, queue: plugin().auditQueue(edge, deps.dataDir, { batchRows: BATCH_ROWS }), blockedUntil: 0, failures: 0, migrated: null };
      lanes.set(edge.loginTag, lane);
    }
    return lane;
  }

  function laneFor(current: Login): Lane | null {
    const edge = readyEdge(current);
    if (!edge || rejected.has(edge.loginTag)) return null;
    const lane = open(current, edge);
    lane.migrated ??= migrateOutbox(deps.dataDir, current, (row) => lane!.queue.append(row), log).then(
      () => undefined,
      (error) => log.warn("the SDK 0.8 audit outbox could not be moved; it is tried again on the next start", { error: String(error) }),
    );
    return lane;
  }

  function backoff(lane: Lane, retryAfterMs?: number): void {
    lane.failures += 1;
    const ceiling = Math.min(timing.maxBackoffMs, timing.minBackoffMs * 2 ** (lane.failures - 1));
    const jittered = ceiling / 2 + Math.random() * (ceiling / 2);
    lane.blockedUntil = Date.now() + Math.max(jittered, Math.min(retryAfterMs ?? 0, timing.maxBackoffMs));
  }

  async function drainLane(lane: Lane, last = false): Promise<void> {
    if (Date.now() < lane.blockedUntil) return;
    await lane.migrated;
    flush();
    for (let round = 0; round < timing.maxRounds && (last || !stopped); round++) {
      let result: Awaited<ReturnType<Queue["drainOnce"]>>;
      try {
        result = await lane.queue.drainOnce();
      } catch (error) {
        deps.report?.(lane.login, error);
        if (error instanceof Error && error.name === "KeyRejectedError") {
          rejected.add(lane.edge.loginTag);
          lanes.delete(lane.edge.loginTag);
          log.warn("ArmorIQ rejected the key these audit rows were written under; they stay on disk unsent", { loginTag: lane.edge.loginTag });
          return;
        }
        backoff(lane);
        log.warn("audit send failed, backing off", { error: String(error), untilMs: lane.blockedUntil - Date.now() });
        return;
      }
      if (result.status === "held") {
        backoff(lane, result.retryAfterMs);
        log.warn("audit send held by ArmorIQ, backing off", { untilMs: lane.blockedUntil - Date.now() });
        return;
      }
      if (result.status !== "sent") return;
      lane.failures = 0;
      deps.report?.(lane.login, { status: 200 });
      if (result.written === 0) return;
    }
  }

  async function cycle(): Promise<void> {
    do {
      again = false;
      const current = login();
      if (current) laneFor(current);
      for (const lane of lanes.values()) {
        if (stopped) return;
        await drainLane(lane);
      }
    } while (again && !stopped);
  }

  function kick(): void {
    if (stopped) return;
    if (running) {
      again = true;
      return;
    }
    running = cycle()
      .catch((error) => log.error("audit pump failed", { error: String(error) }))
      .finally(() => {
        running = null;
      });
  }

  return {
    enqueue(row) {
      const current = login();
      const lane = current ? laneFor(current) : null;
      if (!lane) return;
      pending.push({ lane, row });
      if (row.status === "success" && !row.would_be_reason) flushing ??= setImmediate(flush);
      else flush();
    },
    start() {
      if (interval || stopped) return;
      for (const saved of deps.savedLogins?.() ?? []) {
        const edge = readyEdge(saved);
        if (edge && existsSync(join(deps.dataDir, "audit", edge.loginTag))) open(saved, edge);
      }
      process.on("exit", flush);
      interval = setInterval(kick, timing.intervalMs);
      interval.unref?.();
      kick();
    },
    kick,
    retryNow() {
      for (const lane of lanes.values()) {
        lane.failures = 0;
        lane.blockedUntil = 0;
      }
      kick();
    },
    async stop() {
      stopped = true;
      clearInterval(interval);
      process.off("exit", flush);
      flush();
      const drained = (async () => {
        await running;
        for (const lane of lanes.values()) await drainLane(lane, true);
      })().catch((error) => log.error("audit pump failed", { error: String(error) }));
      await Promise.race([drained, sleep(timing.stopBudgetMs, undefined, { ref: false })]);
    },
  };
}
