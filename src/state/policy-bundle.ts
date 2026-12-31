import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BundleAgent } from "../core/v2-decision.ts";
import { plugin, readyEdge } from "../io/edge.ts";
import type { Log, Login } from "../types.ts";

export const BUNDLE_AGENT = "armoropencode";
export const REVALIDATE_MS = 30_000;
const HOOK_WAIT_MS = 2_500;

export type BundleView =
  | { status: "missing"; writesBlocked: boolean }
  | { status: "cached"; agent: BundleAgent | undefined; ageMs: number; writesBlocked: boolean };

export interface PolicyBundle {
  current(login: Login): Promise<BundleView>;
  view(login: Login): BundleView;
  peek(login: Login): BundleView;
  stop(): void;
}

type Store = ReturnType<ReturnType<typeof plugin>["bundleStore"]>;
type Read = ReturnType<Store["read"]>;

export function createPolicyBundle(deps: {
  log: Log;
  login: () => Login | null;
  dataDir: string;
  enabled?: boolean;
  report?: (outcome: unknown) => void;
  intervalMs?: number;
  clock?: () => number;
}): PolicyBundle {
  const stores = new Map<string, Store>();
  const inflight = new Map<string, { done: Promise<void>; budget: "hook" | "background" }>();
  let failing = false;
  const unpublished = new Map<string, number>();
  let unreadable = false;
  const now = deps.clock ?? Date.now;

  const noBundleFile = (key: string) => join(deps.dataDir, "bundles-unpublished", key, `${encodeURIComponent(BUNDLE_AGENT)}.json`);

  function noBundleAt(key: string): number | null {
    const remembered = unpublished.get(key);
    if (remembered !== undefined) return remembered;
    try {
      const at = (JSON.parse(readFileSync(noBundleFile(key), "utf8")) as { at?: unknown }).at;
      return typeof at === "number" ? at : null;
    } catch {
      return null;
    }
  }

  function rememberNoBundle(key: string): void {
    const file = noBundleFile(key);
    const at = now();
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.${at}.tmp`;
      writeFileSync(tmp, JSON.stringify({ status: 404, at }), { mode: 0o600 });
      renameSync(tmp, file);
      unpublished.delete(key);
    } catch (error) {
      unpublished.set(key, at);
      deps.log.warn("could not record on disk that the workspace has no policy v2 bundle", { error: String(error) });
    }
  }

  function forgetNoBundle(key: string): void {
    unpublished.delete(key);
    try {
      rmSync(noBundleFile(key), { force: true });
    } catch (error) {
      deps.log.warn("could not clear the recorded missing policy v2 bundle", { error: String(error) });
    }
  }

  function storeFor(login: Login): Store | null {
    const edge = readyEdge(login);
    if (!edge) return null;
    let store = stores.get(edge.loginTag);
    if (!store) {
      store = plugin().bundleStore(edge, deps.dataDir, deps.clock);
      stores.set(edge.loginTag, store);
    }
    return store;
  }

  function revalidate(login: Login, store: Store, budget: "hook" | "background"): Promise<void> {
    const key = readyEdge(login)!.loginTag;
    const running = inflight.get(key);
    if (running) return budget === "hook" && running.budget === "background" ? atMost(running.done, HOOK_WAIT_MS) : running.done;
    const done = store
      .revalidate(BUNDLE_AGENT, budget)
      .then(
        () => {
          forgetNoBundle(key);
          deps.report?.({ status: 200 });
          if (failing) deps.log.info("policy v2 bundle reachable again");
          failing = false;
        },
        (error) => {
          if (noBundle(error)) {
            if (noBundleAt(key) === null) deps.log.info("policy v2 bundle loaded", { agent: BUNDLE_AGENT, policies: "none", status: 404 });
            rememberNoBundle(key);
            deps.report?.({ status: 200 });
            failing = false;
            return;
          }
          deps.report?.(error);
          if (!failing) deps.log.warn("policy v2 bundle fetch failed; keeping the last bundle", { error: String(error) });
          failing = true;
        },
      )
      .finally(() => inflight.delete(key));
    inflight.set(key, { done, budget });
    return done;
  }

  function readOf(login: Login, store: Store): Read | null {
    let read: Read;
    try {
      read = store.read(BUNDLE_AGENT);
      unreadable = false;
    } catch (error) {
      if (!unreadable) deps.log.warn("the policy v2 bundle on disk cannot be read; non-read calls are blocked until a readable one arrives", { error: String(error) });
      unreadable = true;
      return null;
    }
    const at = noBundleAt(readyEdge(login)!.loginTag);
    if (at === null || (read.status === "cached" && read.ageMs < now() - at)) return read;
    const failedAt = read.lastFailureAt;
    return { status: "cached", ageMs: now() - at, lastContactFailed: failedAt !== null && failedAt > at, lastFailureAt: failedAt, bundle: { orgId: "", agents: [] }, agent: undefined };
  }

  function viewOf(login: Login): BundleView {
    const store = storeFor(login);
    const read = store && readOf(login, store);
    if (!store || !read) return { status: "missing", writesBlocked: false };
    if (read.status === "missing") return { status: "missing", writesBlocked: store.writesBlocked(read) };
    return { status: "cached", agent: read.agent, ageMs: read.ageMs, writesBlocked: store.writesBlocked(read) };
  }

  const timer = setInterval(() => {
    const login = deps.login();
    const store = login && deps.enabled !== false ? storeFor(login) : null;
    if (login && store) void revalidate(login, store, "background");
  }, deps.intervalMs ?? REVALIDATE_MS);
  timer.unref?.();

  return {
    async current(login) {
      const store = storeFor(login);
      const read = store && readOf(login, store);
      if (store && read && store.shouldFetchInHook(read)) await revalidate(login, store, "hook");
      return viewOf(login);
    },
    view: viewOf,
    peek(login) {
      const store = storeFor(login);
      const read = store && readOf(login, store);
      if (store && read && store.shouldFetchInHook(read)) setTimeout(() => void revalidate(login, store, "hook"), 0);
      return viewOf(login);
    },
    stop: () => clearInterval(timer),
  };
}

function noBundle(error: unknown): boolean {
  return (error as { response?: { status?: unknown } } | null)?.response?.status === 404;
}

function atMost(done: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([done, new Promise<void>((resolve) => (timer = setTimeout(resolve, ms)))]).finally(() => clearTimeout(timer));
}
