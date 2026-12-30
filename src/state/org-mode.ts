import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { plugin, readyEdge } from "../io/edge.ts";
import type { Log, Login } from "../types.ts";

export type OrgMode = { mode: "shadow" | "enforce"; notices: boolean };

export interface OrgModeSource {
  // The last answer for this login's workspace; an answer saved for another workspace does not count.
  current(login: Login | null): OrgMode;
  known(login: Login | null): boolean;
  // Asks the backend. Resolves once the answer, or the failure, is in; never rejects.
  refresh(login: Login): Promise<void>;
}

const UNKNOWN: OrgMode = { mode: "enforce", notices: false };

export type Report = (login: Login, outcome: unknown) => void;

export const orgModeForced = (env: NodeJS.ProcessEnv = process.env) => env.ARMORIQ_ORG_MODE?.trim() === "enforce";

// The backend answers enforcementMode/monitorNotices; the cache file stores mode/notices.
function parse(value: unknown, cacheFile = false): OrgMode | null {
  if (typeof value !== "object" || value === null) return null;
  const { enforcementMode, monitorNotices, mode, notices } = value as Record<string, unknown>;
  const m = cacheFile ? mode : enforcementMode;
  if (m !== "shadow" && m !== "enforce") return null;
  return { mode: m, notices: (cacheFile ? notices : monitorNotices) === true };
}

// A persisted answer is scoped to a backend, workspace, and member.
const cacheScopeOf = (login: Login) =>
  login.orgId && login.userId
    ? createHash("sha256").update(JSON.stringify([login.backend, login.orgId, login.userId])).digest("hex")
    : null;

// Incomplete profiles may reuse an answer only in this process.
const workspaceOf = (login: Login) =>
  cacheScopeOf(login) ?? JSON.stringify([login.backend, login.orgId, login.userId, login.apiKey]);

export async function fetchOrgMode(login: Login, report: Report = () => {}): Promise<OrgMode | null> {
  const edge = readyEdge(login);
  if (!edge) return null;
  const res = await edge.request(plugin().ROUTES.profilesActive, "hook", { passRefusals: true }).catch((error: unknown) => {
    report(login, error);
    throw error;
  });
  report(login, res);
  return res.status >= 200 && res.status < 300 ? parse(res.data) : null;
}

export function createOrgMode(
  file: string,
  log: Log,
  fetcher?: (login: Login) => Promise<OrgMode | null>,
  report: Report = () => {},
): OrgModeSource {
  const ask = fetcher ?? ((login: Login) => fetchOrgMode(login, report));
  let cached: OrgMode | null = null;
  let cachedFor: string | null = null;
  try {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (typeof saved?.for === "string" && saved.for) {
      cachedFor = saved.for;
      cached = parse(saved, true);
    }
  } catch {}
  // One fetch in flight per workspace, so a new login never waits on the old one's answer.
  const inflight = new Map<string, Promise<void>>();
  // The workspace asked about last; a slower answer for an earlier login is dropped.
  let latest: string | null = null;

  const save = (next: OrgMode, workspace: string) => {
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify({ ...next, for: workspace, at: new Date().toISOString() }), { mode: 0o600 });
      renameSync(tmp, file);
    } catch (error) {
      rmSync(tmp, { force: true });
      log.warn("org mode not saved", { error: String(error) });
    }
  };

  const known = (login: Login | null) => cached !== null && !(login && cachedFor !== null && cachedFor !== workspaceOf(login));

  if (cached === null) log.info("workspace mode not confirmed yet; Block applies until the backend answers");

  return {
    current: (login) => (known(login) ? cached! : UNKNOWN),
    known,
    refresh(login) {
      const workspace = workspaceOf(login);
      latest = workspace;
      const running = inflight.get(workspace);
      if (running) return running;
      const request = ask(login)
        .then((next) => {
          if (!next || workspace !== latest || (next.mode === cached?.mode && next.notices === cached.notices && workspace === cachedFor)) return;
          cached = next;
          cachedFor = workspace;
          const scope = cacheScopeOf(login);
          if (scope) save(next, scope);
          log.info("workspace mode changed", { mode: next.mode, notices: next.notices });
        })
        .catch((error: unknown) => log.warn("workspace mode fetch failed", { error: String(error) }))
        .finally(() => inflight.delete(workspace));
      inflight.set(workspace, request);
      return request;
    },
  };
}
