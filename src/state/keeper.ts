import type { IntentToken } from "@armoriq/sdk";
import type { SessionRecord, SessionTokenState, StatedPlan, Trigger } from "@armoriq/sdk/plugin";
import { plugin, readyEdge, type ReadyEdge } from "../io/edge.ts";
import type { ActiveToken, Log, Login, Plan, Pump, SessionID, StepIdentity as Identity } from "../types.ts";
import { HOST_PATH_ARGUMENTS, OPEN_ARGUMENTS } from "../core/intent.ts";
import { createKeeperStore, type KeeperStore } from "./keeper-store.ts";
import { refusalStatus, type LoginPosture } from "./posture.ts";
import type { SessionStore } from "./sessions.ts";

export const AGENT_ID = "opencode";
export const KEEPER_TICK_MS = 5_000;
export const TOKEN_VALIDITY_SECONDS = 3600;
const REGISTER_WAIT_MS = 10_000;
const POLL_MS = 100;
const ACTIVITY_FLUSH_MS = 60_000;
const STOP_WAIT_MS = 2_000;
const UPDATE_TRIES = 3;

export type Registered =
  | { kind: "active"; token: ActiveToken }
  | { kind: "too_large"; kept: boolean }
  | { kind: "refused"; reason: string; kept: boolean }
  | { kind: "plan_refused"; path: string; message: string; kept: boolean }
  | { kind: "pending"; reason: string | null };
export type Revoked = { ok: true; revoked: boolean } | { ok: false; reason: string };
export const NOT_HELD = "this session holds no intent token";
export const LOGIN_CHANGED = "the ArmorIQ login changed";

export interface Keeper extends Pump {
  register(login: Login, sessionId: SessionID, plan: Plan, trigger?: Trigger): Promise<Registered>;
  plan(plan: Omit<Plan, "id">): StatedPlan;
  pin<P extends Omit<Plan, "id">>(plan: P): P;
  revoke(login: Login, sessionId: SessionID, reason: string): Promise<Revoked>;
  ended(sessionId: SessionID): void;
  touch(sessionId: SessionID): void;
  storeFor(edge: ReadyEdge): KeeperStore;
}

type Holding = Extract<SessionTokenState, { kind: "active" | "pending_reanchor" }>;

export type StepIdentity = (tool: string) => Identity;

const asOpenCodeTool: StepIdentity = (tool) => ({ mcp: AGENT_ID, tool });
const MAX_GOAL_CODE_POINTS = 2000;
const BINDINGS = new Set(["lit", "deferred", "free"]);

const isBinding = (value: unknown): boolean =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value) && Object.keys(value as object).length === 1 && BINDINGS.has(Object.keys(value as object)[0]!);

function statedArguments(tool: string, params: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> | undefined {
  const open = OPEN_ARGUMENTS.get(tool);
  if (!params || !open) return params && { ...params };
  const stated: Record<string, unknown> = { ...params };
  for (const name of open) {
    const value = stated[name];
    if (value === undefined || !isBinding(value)) stated[name] = { free: value ?? null };
  }
  return stated;
}

function openPaths(plan: Omit<Plan, "id">): string[] {
  return plan.steps.flatMap((s, i) =>
    Object.entries(s.params ?? {})
      .filter(([name, value]) => HOST_PATH_ARGUMENTS.has(name) && isBinding(value) && !("lit" in (value as object)))
      .map(([name]) => `Step ${i + 1} (${s.tool}): "${name}" is a file path and must be its exact value.`),
  );
}

export function statedPlan(plan: Omit<Plan, "id">, identify: StepIdentity = asOpenCodeTool): StatedPlan {
  const paths = openPaths(plan);
  const built = plugin().planFromStated(
    Array.from(plan.goal).slice(0, MAX_GOAL_CODE_POINTS).join(""),
    plan.steps.map((s) => {
      const args = statedArguments(s.tool, s.params);
      return { ...(s.signedAs ?? identify(s.tool)), ...(args ? { arguments: args } : {}) };
    }),
  );
  if (!paths.length) return built;
  return { ok: false, problems: [...(built.ok ? [] : built.problems), ...paths] };
}

export function tokenOf(token: IntentToken, loginTag: string): ActiveToken {
  return {
    status: "active",
    jwt: token.jwtToken,
    expiresAt: Math.round(token.expiresAt * 1000),
    deniedTools: new Set(token.planCheck?.validated ? token.planCheck.deniedTools : []),
    loginTag,
  };
}

const holding = (state: SessionTokenState | undefined): state is Holding => state?.kind === "active" || state?.kind === "pending_reanchor";

const planHashIn = (state: SessionTokenState | undefined): string | undefined =>
  state && "plan" in state ? plugin().planHashOf(state.plan) : undefined;

export function createKeeper(deps: {
  dataDir: string;
  sessions: SessionStore;
  login: () => Login | null;
  posture: LoginPosture;
  log: Log;
  savedLogins?: () => Login[];
  clock?: () => number;
  tickMs?: number;
  registerWaitMs?: number;
  identify?: StepIdentity;
}): Keeper {
  const { sessions, log } = deps;
  const clock = deps.clock ?? Date.now;
  const stores = new Map<string, KeeperStore>();
  const mintedBy = new Map<SessionID, Login>();
  const stated = (plan: Omit<Plan, "id">) => statedPlan(plan, deps.identify);
  const sdkHashOf = (plan: Omit<Plan, "id">) => {
    const built = stated(plan);
    return built.ok ? plugin().planHashOf(built.plan) : undefined;
  };
  const activity = new Map<SessionID, number>();
  const flushed = new Map<SessionID, number>();
  const inflight = new Set<Promise<unknown>>();
  const ticking = new Map<SessionID, Promise<void>>();
  const again = new Set<SessionID>();
  const switched = new Map<SessionID, string>();
  const failures = new Map<SessionID, { error: string; refusal: string | null }>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let running: Promise<void> | null = null;
  let queued: Promise<void> | null = null;
  let stopped = false;

  const storeOf = (edge: ReadyEdge): KeeperStore => {
    let store = stores.get(edge.loginTag);
    if (!store) {
      store = createKeeperStore(deps.dataDir, edge.loginTag, clock);
      stores.set(edge.loginTag, store);
    }
    return store;
  };

  const track = <T>(p: Promise<T>): Promise<T> => {
    inflight.add(p);
    void p.finally(() => inflight.delete(p)).catch(() => {});
    return p;
  };

  const describe = (error: unknown, login: Login): string => {
    const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    return text.split(login.apiKey).join("[redacted]").slice(0, 300);
  };

  const refusalOf = (error: unknown, login: Login): string | null => {
    const status = refusalStatus(error);
    if (status === null) return null;
    const { error: refusal, code: legacy, path } = error as { error?: unknown; code?: unknown; path?: unknown };
    const code = typeof refusal === "string" ? refusal : legacy;
    const at = typeof path === "string" && path ? ` at ${path}` : "";
    const text = `${error instanceof Error ? error.message : String(error)} (HTTP ${status}${typeof code === "string" ? `, ${code}${at}` : ""})`;
    return text.split(login.apiKey).join("[redacted]").slice(0, 300);
  };

  async function change(store: KeeperStore, sessionId: string, next: (r: SessionRecord) => SessionRecord | null): Promise<boolean> {
    for (let i = 0; i < UPDATE_TRIES; i++) {
      const current = (await store.read(sessionId)) ?? { state: { kind: "no_plan" }, generation: 0, lastActivityAt: clock() };
      if (next(current) === null) return false;
      if (await store.update(sessionId, current.generation, (r) => next(r) ?? r)) return true;
    }
    return false;
  }

  function replaced(edge: ReadyEdge): boolean {
    const now = readyEdge(deps.login());
    return now !== null && now.loginTag !== edge.loginTag;
  }

  function adopt(login: Login, edge: ReadyEdge, sessionId: SessionID, record: SessionRecord | null): boolean {
    if (!sessions.has(sessionId)) return false;
    const plan = sessions.get(sessionId).plan;
    if (!plan) return false;
    const state = record?.state;
    const ours = planHashIn(state) === sdkHashOf(plan);
    if (replaced(edge)) {
      switched.set(sessionId, edge.loginTag);
      if (state?.kind === "active") void track(revokeWith(login, sessionId, LOGIN_CHANGED, state.token.jwtToken));
      return false;
    }
    const previous = mintedBy.get(sessionId);
    if (previous && readyEdge(previous)?.loginTag !== edge.loginTag) {
      mintedBy.delete(sessionId);
      switched.set(sessionId, readyEdge(previous)?.loginTag ?? "");
      void track(revokeWith(previous, sessionId, "the ArmorIQ login changed"));
    } else if (!previous) {
      revokeRestored(edge, sessionId);
    }
    if (ours && state?.kind === "active") {
      mintedBy.set(sessionId, login);
      sessions.mirror(sessionId, state.token.planId, tokenOf(state.token, edge.loginTag));
    } else if (ours && (state?.kind === "pending" || state?.kind === "pending_reanchor")) {
      sessions.mirror(sessionId, plan.id, { status: "pending" });
    } else {
      sessions.mirror(sessionId, "", null);
    }
    return true;
  }

  function revokeRestored(edge: ReadyEdge, sessionId: SessionID): void {
    const token = sessions.get(sessionId).token;
    const tag = token?.status === "active" ? token.loginTag : undefined;
    if (!tag || tag === edge.loginTag) return;
    const owner = deps.savedLogins?.().find((l) => readyEdge(l)?.loginTag === tag);
    if (!owner) {
      log.warn("an intent token of an earlier ArmorIQ login could not be revoked; that login's key is no longer saved", { sessionID: sessionId });
      return;
    }
    void track(
      revokeWith(owner, sessionId, "the ArmorIQ login changed").then((r) => {
        if (!r.ok) log.warn("intent token revoke failed", { sessionID: sessionId, reason: r.reason });
      }),
    );
  }

  async function flushActivity(store: KeeperStore): Promise<void> {
    for (const [id, at] of activity) {
      if (at - (flushed.get(id) ?? 0) < ACTIVITY_FLUSH_MS) continue;
      flushed.set(id, at);
      await store.touch(id, at).catch(() => {});
    }
    activity.clear();
  }

  async function adoptFrom(login: Login, edge: ReadyEdge, store: KeeperStore, sessionId: SessionID): Promise<void> {
    if (!sessions.has(sessionId)) return;
    const s = sessions.get(sessionId);
    if (s.parentId === null && s.plan) adopt(login, edge, sessionId, await store.read(sessionId));
  }

  function tickOne(login: Login, edge: ReadyEdge, store: KeeperStore, sessionId: SessionID): Promise<void> {
    const current = ticking.get(sessionId);
    if (current) {
      again.add(sessionId);
      return current;
    }
    const one: KeeperStore = { ...store, activeSessions: async () => [sessionId] };
    const run = track(
      plugin()
        .tick({ store: one, edge, userId: login.userId, agentId: AGENT_ID, validitySeconds: TOKEN_VALIDITY_SECONDS, clock })
        .catch((error: unknown) => [error])
        .then(async (errors) => {
          if (errors.length) failures.set(sessionId, { error: describe(errors[0], login), refusal: refusalOf(errors[0], login) });
          for (const error of errors) deps.posture.note(login, error);
          await adoptFrom(login, edge, store, sessionId);
        })
        .catch((error) => log.error("keeper tick failed", { sessionID: sessionId, error: String(error) }))
        .finally(() => {
          ticking.delete(sessionId);
          if (!again.delete(sessionId) || stopped) return;
          const next = deps.login();
          const nextEdge = readyEdge(next);
          if (next && nextEdge) void tickOne(next, nextEdge, storeOf(nextEdge), sessionId);
        }),
    );
    ticking.set(sessionId, run);
    return run;
  }

  async function runOnce(): Promise<void> {
    const login = deps.login();
    const edge = readyEdge(login);
    if (!login || !edge) return;
    const store = storeOf(edge);
    await flushActivity(store);
    const due = new Set((await store.activeSessions(clock() - TOKEN_VALIDITY_SECONDS * 1000)) as SessionID[]);
    for (const id of due) void tickOne(login, edge, store, id);
    for (const s of sessions.all()) if (!due.has(s.id)) await adoptFrom(login, edge, store, s.id);
  }

  function kick(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (!running) {
      running = track(
        runOnce()
          .catch((error) => log.error("keeper tick failed", { error: String(error) }))
          .finally(() => {
            running = null;
          }),
      );
      return running;
    }
    queued ??= running.then(() => {
      queued = null;
      return kick();
    });
    return queued;
  }

  async function revokeWith(login: Login, sessionId: SessionID, reason: string, only?: string): Promise<Revoked> {
    const edge = readyEdge(login);
    if (!edge) return { ok: false, reason: "ArmorIQ is not signed in" };
    const store = storeOf(edge);
    let held: Holding | null = null;
    const marked = await change(store, sessionId, (r) => {
      if (only !== undefined && (!holding(r.state) || r.state.token.jwtToken !== only)) return null;
      if (holding(r.state)) held = r.state;
      else if (r.state.kind !== "pending" && r.state.kind !== "too_large" && r.state.kind !== "plan_refused") return null;
      return { ...r, state: { kind: "revoked", at: clock() } };
    });
    if (!marked) return { ok: false, reason: NOT_HELD };
    const token = (held as Holding | null)?.token;
    if (!token) return { ok: true, revoked: false };
    try {
      await plugin().revoke({ transport: edge.backgroundTransport() }, token, reason, { cascade: true });
      deps.posture.note(login, { status: 200 });
      return { ok: true, revoked: true };
    } catch (error) {
      deps.posture.note(login, error);
      const restore = held;
      await change(store, sessionId, (r) => (r.state.kind === "revoked" ? { ...r, state: restore! } : null));
      return { ok: false, reason: describe(error, login) };
    }
  }

  return {
    start() {
      if (timer || stopped) return;
      timer = setInterval(() => void kick(), deps.tickMs ?? KEEPER_TICK_MS);
      timer.unref?.();
      void kick();
    },

    kick: () => void kick(),

    plan: stated,

    pin: (plan) => ({ ...plan, steps: plan.steps.map((s) => (s.signedAs ? s : { ...s, signedAs: (deps.identify ?? asOpenCodeTool)(s.tool) })) }),

    async register(login, sessionId, plan, trigger) {
      const edge = readyEdge(login);
      if (!edge) return { kind: "pending", reason: "ArmorIQ is not signed in" };
      const store = storeOf(edge);
      const built = stated(plan);
      if (!built.ok) return { kind: "refused", reason: built.problems.join(" "), kept: false };
      const sdkPlan = built.plan;
      const mint = trigger ? { mint: { trigger } } : {};
      const planHash = plugin().planHashOf(sdkPlan);
      const now = clock();
      failures.delete(sessionId);
      switched.delete(sessionId);
      const lost = () => switched.get(sessionId) === edge.loginTag;
      let prior: Holding | null = null;
      const wrote = await change(store, sessionId, (r) => {
        const live = holding(r.state) && now < r.state.token.expiresAt * 1000 ? r.state : null;
        prior = null;
        if (live?.kind === "active" && planHashIn(live) === planHash) return { ...r, lastActivityAt: now };
        prior = live;
        return live
          ? { ...r, lastActivityAt: now, state: { ...plugin().toPendingReanchor(live, sdkPlan), ...mint } }
          : { ...r, lastActivityAt: now, holdMemo: undefined, state: { kind: "pending", plan: sdkPlan, ...mint, planHash, attempts: 0, nextAttemptAt: 0 } };
      });
      if (!wrote) return { kind: "pending", reason: "the session record is busy" };
      const keep = async (): Promise<boolean> => {
        const back = prior as Holding | null;
        if (!back || clock() >= back.token.expiresAt * 1000) return false;
        return change(store, sessionId, (r) => (planHashIn(r.state) === planHash ? { ...r, state: { ...back, claim: undefined } } : null));
      };
      void kick();
      const deadline = Date.now() + (deps.registerWaitMs ?? REGISTER_WAIT_MS);
      for (;;) {
        if (replaced(edge)) {
          await Promise.race([ticking.get(sessionId), new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now())))]);
          if (!replaced(edge)) continue;
          await revokeWith(login, sessionId, LOGIN_CHANGED);
          return { kind: "pending", reason: LOGIN_CHANGED };
        }
        const record = await store.read(sessionId);
        const state = record?.state;
        const current = planHashIn(state) === planHash;
        if (current && state?.kind === "active") {
          if (!adopt(login, edge, sessionId, record) || lost()) return { kind: "pending", reason: lost() ? LOGIN_CHANGED : null };
          return { kind: "active", token: tokenOf(state.token, edge.loginTag) };
        }
        if (current && state?.kind === "too_large") return { kind: "too_large", kept: await keep() };
        if (current && state?.kind === "plan_refused") return { kind: "plan_refused", path: state.path, message: state.message, kept: await keep() };
        if (current && (state?.kind === "pending" || state?.kind === "pending_reanchor") && (state.attempts > 0 || record?.billing === "degraded")) {
          await Promise.race([ticking.get(sessionId), new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now())))]);
          const failed = failures.get(sessionId);
          return failed?.refusal ? { kind: "refused", reason: failed.refusal, kept: await keep() } : { kind: "pending", reason: failed?.error ?? null };
        }
        if (!current && lost()) return { kind: "pending", reason: LOGIN_CHANGED };
        if (!current || Date.now() >= deadline) return { kind: "pending", reason: current ? null : "a newer plan replaced this one" };
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
    },

    revoke: (login, sessionId, reason) => revokeWith(login, sessionId, reason),

    storeFor: storeOf,

    ended(sessionId) {
      const owner = mintedBy.get(sessionId) ?? deps.login();
      mintedBy.delete(sessionId);
      activity.delete(sessionId);
      flushed.delete(sessionId);
      failures.delete(sessionId);
      switched.delete(sessionId);
      if (!owner) return;
      void track(
        revokeWith(owner, sessionId, "opencode session deleted").then(async (r) => {
          if (!r.ok && r.reason !== NOT_HELD) log.warn("intent token revoke failed", { sessionID: sessionId, reason: r.reason });
          const edge = readyEdge(owner);
          if (edge) await storeOf(edge).remove(sessionId);
        }),
      );
    },

    touch(sessionId) {
      activity.set(sessionId, clock());
    },

    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      if (inflight.size === 0) return;
      let wait: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(inflight),
        new Promise((r) => {
          wait = setTimeout(r, STOP_WAIT_MS);
        }),
      ]);
      clearTimeout(wait);
    },
  };
}
