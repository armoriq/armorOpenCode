import type { Posture as SdkPosture } from "@armoriq/sdk/plugin";
import { plugin, readyEdge, sdkErrors } from "../io/edge.ts";
import type { Log, Login } from "../types.ts";
import { statSync } from "node:fs";
import { join } from "node:path";

export type Posture = SdkPosture | { kind: "signed_out" };

export interface LoginPosture {
  of(login: Login | null): Posture;
  note(login: Login | null, outcome: unknown): void;
}

const NOT_REFUSALS: ReadonlySet<number> = new Set([401, 402, 403, 408, 429]);

export function judged(outcome: unknown): unknown {
  if (!(outcome instanceof Error) || "response" in outcome) return outcome;
  const { statusCode, error } = outcome as { statusCode?: unknown; error?: unknown };
  if (statusCode === 401) return new (sdkErrors().KeyRejectedError)();
  if (statusCode === 402) return new (sdkErrors().QuotaExceededError)();
  if (statusCode === 403 && error === "client_outdated") return new (sdkErrors().ClientOutdatedError)();
  if (statusCode === 403 && error === "relogin_required") return { status: 403, data: { error } };
  return outcome;
}

export function refusalStatus(outcome: unknown): number | null {
  if (!outcome || typeof outcome !== "object" || (outcome as Error).name === "EdgeUnavailableError") return null;
  const o = outcome as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } };
  const status = [o.status, o.statusCode, o.response?.status].find((s): s is number => typeof s === "number");
  return status !== undefined && status >= 400 && status < 500 && !NOT_REFUSALS.has(status) ? status : null;
}

export function createPosture(deps: { dataDir: string; log: Log; onRelogin?: (login: Login) => void; onRecovered?: () => void }): LoginPosture {
  const read = new Map<string, { stamp: string; posture: SdkPosture }>();

  function of(login: Login | null): Posture {
    const edge = readyEdge(login);
    if (!edge) return { kind: "signed_out" };
    const file = statSync(join(deps.dataDir, "posture", `${edge.loginTag}.json`), { throwIfNoEntry: false });
    if (!file) return { kind: "ok" };
    const stamp = `${file.ino}:${file.mtimeMs}:${file.size}`;
    const seen = read.get(edge.loginTag);
    if (seen?.stamp === stamp) return seen.posture;
    try {
      const posture = plugin().readPosture(deps.dataDir, edge.loginTag);
      read.set(edge.loginTag, { stamp, posture });
      return posture;
    } catch {
      return { kind: "ok" };
    }
  }

  function note(login: Login | null, outcome: unknown): void {
    const edge = readyEdge(login);
    if (!edge || !login) return;
    if (outcome instanceof Error && outcome.name !== "EdgeUnavailableError") {
      deps.log.warn("ArmorIQ call failed", { error: `${outcome.name}: ${String(outcome.message).split(login.apiKey).join("[redacted]")}` });
    }
    if (refusalStatus(outcome) !== null) return;
    const before = of(login);
    let after: SdkPosture;
    try {
      after = plugin().notePosture(deps.dataDir, edge.loginTag, judged(outcome));
    } catch (error) {
      deps.log.error("posture write failed", { error: String(error) });
      return;
    }
    if (after.kind === before.kind) return;
    if (after.kind === "unreachable") deps.log.warn("ArmorIQ backend unreachable");
    else if (after.kind === "key_rejected") deps.log.warn("ArmorIQ rejected the API key; only read calls run until you sign in again");
    else if (after.kind === "relogin_required") deps.onRelogin?.(login);
    else if (after.kind === "ok" && before.kind === "unreachable") {
      deps.log.info("ArmorIQ backend reachable again");
      deps.onRecovered?.();
    }
  }

  return { of, note };
}
