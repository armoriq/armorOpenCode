import { homedir } from "node:os";
import path from "node:path";
import { toAuditRow } from "./core/audit.ts";
import type { BuiltinContext } from "./core/builtin-rules.ts";
import { capabilityOf, type Capability } from "./core/capability.ts";
import { decide } from "./core/decide.ts";
import { heldCallKey } from "./core/held-call.ts";
import { decideFromBundle, MCP_REVIEW_RULE, planStepOf, type V2Outcome } from "./core/v2-decision.ts";
import { stepUsage, titleFromSession } from "./core/usage.ts";
import { createCredentials, savedLogins, type Credentials } from "./io/credentials.ts";
import { plugin, readyEdge } from "./io/edge.ts";
import { loginCommand } from "./reach/login.ts";
import { createAuditPump, type AuditPump } from "./pumps/audit.ts";
import { createTracePump, type TracePump } from "./pumps/traces.ts";
import { createUsagePump, type UsagePump } from "./pumps/usage.ts";
import { AGENT_ID, createKeeper, type Keeper } from "./state/keeper.ts";
import { createPolicyBundle, type BundleView, type PolicyBundle } from "./state/policy-bundle.ts";
import { createOrgMode, orgModeForced, type OrgModeSource } from "./state/org-mode.ts";
import { createPolicySource, type PolicySource } from "./state/policy-source.ts";
import { createPosture, type LoginPosture } from "./state/posture.ts";
import { createSessionStore, type SessionStore } from "./state/sessions.ts";
import { OWN_TOOL_NAMES } from "./tools/intent.ts";
import type { HoldAnswer, PlannedCall, Trigger } from "@armoriq/sdk/plugin";
import type { AuditStatus, Decision, Log, Login, Mode, Session, SessionID, StepTokens, ToolCall } from "./types.ts";

export const ARMORIQ_DIR = process.env.ARMORIQ_HOME ?? path.join(homedir(), ".armoriq");
export const DATA_DIR = path.join(ARMORIQ_DIR, "armoropencode");

export class GuardDenied extends Error {
  constructor(readonly decision: Exclude<Decision, { kind: "allow" }>) {
    super(denialMessage(decision));
    this.name = "ArmorIQ";
  }
}

function denialMessage(d: Exclude<Decision, { kind: "allow" }>): string {
  if (d.kind === "hold" && d.requestId) {
    return (
      `ArmorIQ: ${d.reason}. Approval request ${d.requestId} is waiting for another workspace member. ` +
      "This call was not run; retry it with the same arguments after the request is approved."
    );
  }
  if (d.kind === "hold") return `ArmorIQ: approval required (${d.reason}). This call was not run.`;
  return `ArmorIQ blocked this call [${d.code}]: ${d.reason}`;
}

type Pending = { call: ToolCall; decision: Decision; at: number; capability: Capability; orgMonitor: boolean };

// A rule's own block stands. Anything that would run or wait for approval needs the backend, and so does
// the fix for a missing plan or an expired token: re-registering mints a token.
const NEEDS_BACKEND: ReadonlySet<string> = new Set(["intent_plan_missing", "intent_token_expired"]);
const waitsOnBackend = (d: Decision) => d.kind !== "deny" || NEEDS_BACKEND.has(d.code);

// Rollback switch: ARMORIQ_POLICY_V2=0 turns workspace (v2) policies off and leaves the local policy alone.
const V2_ENABLED = process.env.ARMORIQ_POLICY_V2 !== "0";

const MONITOR_NOTE = { deny: "ArmorIQ would block this call in Enforce", hold: "ArmorIQ would ask for approval here in Enforce" };

export function monitorNote(d: Exclude<Decision, { kind: "allow" }>): string {
  const why = d.reason.split("\n")[0]!.slice(0, 200);
  return `${MONITOR_NOTE[d.kind]}${why ? ` (${why})` : ""}. Monitor let it run.`;
}

export type NoticeListener = (sessionId: SessionID, text: string) => void;

export const BUNDLE_HINT = "the ArmorIQ workspace policy could not be loaded, so only read calls run. Run `/armor status` to check it, then retry.";
const loginRequired = (refused: Login) =>
  `ArmorIQ rejected the saved API key, so only read calls run. Run \`${loginCommand(refused.backend)}\` to sign in again, then retry.`;

const outdatedHint = (update?: string) =>
  `this ArmorOpenCode is too old for ArmorIQ, so only read calls run until you update it.${update ? ` ${update}` : ""}`;

const QUOTA_HINT = "the ArmorIQ organization has no active subscription or is over quota, so only read calls run.";

function noToken(answer: Extract<HoldAnswer, { kind: "no_token" }>): string {
  if (answer.reason === "too_large") return "ArmorIQ cannot sign this session's plan because it is too large";
  if (answer.reason === "revoked") return "this session's intent token was revoked";
  if (answer.reason === "plan_refused") {
    return `ArmorIQ refused this session's plan${answer.message ? ` (${answer.message}${answer.path ? ` at ${answer.path}` : ""})` : ""}`;
  }
  return "this session has no intent plan to file the approval under";
}

const UNPLANNED = {
  argument_not_in_plan: "is not in that step",
  argument_missing: "is planned but missing from the call",
  argument_mismatch: "differs from the value the step planned",
} as const;

export const UNREACHABLE_HINT = "the ArmorIQ backend is unreachable, so only read calls run. Run `/armor status` to check it, then retry.";

const heldChecks = new Map<string, Promise<void>>();

function serially<T>(key: string, run: () => Promise<T>): Promise<T> {
  const next = (heldChecks.get(key) ?? Promise.resolve()).then(run);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  heldChecks.set(key, settled);
  void settled.then(() => {
    if (heldChecks.get(key) === settled) heldChecks.delete(key);
  });
  return next;
}

export class Runtime {
  readonly sessions: SessionStore;
  readonly policy: PolicySource;
  readonly bundle: PolicyBundle;
  readonly audit: AuditPump;
  readonly usage: UsagePump;
  readonly traces: TracePump;
  readonly keeper: Keeper;
  readonly credentials: Credentials;
  readonly posture: LoginPosture;
  readonly org: OrgModeSource;
  private readonly noticeListeners = new Set<NoticeListener>();
  readonly shadowedTools = new Set<string>();
  private readonly pending = new Map<string, Pending>();
  private readonly messageModel = new Map<string, string>();
  private readonly triggers = new Map<SessionID, Trigger>();
  // The workspace answer each new session asked for; calls that start before it is in wait for it.
  private readonly orgReady = new Map<SessionID, Promise<void>>();
  private readonly builtin: BuiltinContext;

  constructor(readonly log: Log, backend?: string) {
    this.credentials = createCredentials(log, { backend, onChange: () => this.keeper.kick() });
    this.posture = createPosture({
      dataDir: DATA_DIR,
      log,
      onRelogin: (login) => this.credentials.markRelogin("relogin_required", login),
      onRecovered: () => this.audit.retryNow(),
    });
    const note = (outcome: unknown) => this.posture.note(this.credentials.current(), outcome);
    this.policy = createPolicySource(path.join(DATA_DIR, "policy.json"), log);
    this.org = createOrgMode(path.join(DATA_DIR, "org-mode.json"), log, undefined, (login, outcome) => this.posture.note(login, outcome));
    this.bundle = createPolicyBundle({ log, login: () => this.login(), dataDir: DATA_DIR, enabled: V2_ENABLED, report: note });
    this.sessions = createSessionStore(path.join(DATA_DIR, "sessions"), () => this.mode());
    const login = () => this.login();
    this.audit = createAuditPump({ dataDir: DATA_DIR, login, savedLogins, log, report: (login, outcome) => this.posture.note(login, outcome) });
    this.usage = createUsagePump({ dataDir: DATA_DIR, login, log, report: (login, outcome) => this.posture.note(login, outcome) });
    this.traces = createTracePump({ login, log });
    this.keeper = createKeeper({ dataDir: DATA_DIR, sessions: this.sessions, login, posture: this.posture, log, savedLogins, identify: (tool) => this.planStep(tool) });
    this.builtin = { armoriqDir: ARMORIQ_DIR, ownTools: new Set(OWN_TOOL_NAMES), shadowedTools: this.shadowedTools };
    for (const pump of [this.audit, this.usage, this.traces, this.keeper]) pump.start();
  }

  login(): Login | null {
    const login = this.credentials.current();
    return login && this.posture.of(login).kind === "key_rejected" ? null : login;
  }

  refused(): Login | null {
    const login = this.credentials.current();
    return login && this.posture.of(login).kind === "key_rejected" ? login : null;
  }

  // Signed in, the workspace picks the mode on the Tools Monitor page; signed out is always monitor.
  mode(): Mode {
    if (!this.login()) return "monitor";
    return orgModeForced() || this.org.current(this.login()).mode === "enforce" ? "enforce" : "monitor";
  }

  // Show in chat: the host shows the user what Enforce would have done. Returns the unsubscribe.
  onNotice(listener: NoticeListener): () => void {
    this.noticeListeners.add(listener);
    return () => this.noticeListeners.delete(listener);
  }

  orgSettled(id: SessionID): Promise<void> {
    return this.orgReady.get(id) ?? Promise.resolve();
  }

  async before(call: ToolCall): Promise<void> {
    this.ensureSession(call.sessionId);
    // Every call that starts before the answer is in waits for it, parallel first calls included.
    await this.orgReady.get(call.sessionId);
    const now = Date.now();
    const session = this.ensureSession(call.sessionId);
    this.keeper.touch(this.sessions.root(call.sessionId).id);
    const capability = capabilityOf(call.tool, this.builtin.ownTools);
    const login = this.login();
    // Workspace Monitor: every check runs and nothing is stopped, so no outage check and no approval request.
    const orgMonitor = login !== null && session.mode === "monitor";
    const settled = capability === "read" || this.builtin.ownTools.has(call.tool) || this.policy.current().evaluate(call).effect === "forbid";
    const bundle = login && V2_ENABLED ? (settled ? this.bundle.peek(login) : await this.bundle.current(login)) : null;
    let decision: Decision;
    let v2: V2Outcome | null = null;
    try {
      v2 = login && bundle ? this.v2Outcome(login, bundle, call, now) : null;
      decision = decide({
        v2,
        policy: this.policy.current(),
        session,
        root: this.liveRoot(call.sessionId, login),
        call,
        now,
        builtin: this.builtin,
      });
    } catch (error) {
      this.log.error("decide failed", { error: String(error), tool: call.tool });
      decision = { kind: "deny", code: "internal_error", reason: "guard error", ruleId: null };
    }
    const posture = login ? this.posture.of(login) : null;
    const unreachable = bundle ? bundle.writesBlocked : posture?.kind === "unreachable";
    if (login && !orgMonitor && capability !== "read" && waitsOnBackend(decision)) {
      if (unreachable) decision = { kind: "deny", code: "backend_unreachable", reason: UNREACHABLE_HINT, ruleId: null };
      else if (posture?.kind === "outdated") decision = { kind: "deny", code: "client_outdated", reason: outdatedHint(posture.update), ruleId: null };
      else if (posture?.kind === "quota_exhausted") decision = { kind: "deny", code: "billing_blocked", reason: QUOTA_HINT, ruleId: null };
      else if (posture?.kind === "misconfigured") decision = { kind: "deny", code: "misconfigured", reason: posture.message, ruleId: null };
    }
    if (bundle && !orgMonitor && decision.kind !== "deny" && capability !== "read" && !this.builtin.ownTools.has(call.tool)) {
      if (bundle.writesBlocked) decision = { kind: "deny", code: "backend_unreachable", reason: UNREACHABLE_HINT, ruleId: null };
      else if (bundle.status === "missing") decision = { kind: "deny", code: "policy_bundle_unavailable", reason: BUNDLE_HINT, ruleId: null };
    }
    if (login && !orgMonitor && decision.kind === "hold" && decision.approvable) decision = await this.resolveV2Hold(login, call, decision, v2?.enforced?.reviewTool);
    this.traces.record({ kind: "decision", call, decision, at: now });

    if (orgMonitor && decision.kind !== "allow" && this.org.current(login).notices) this.notice(call.sessionId, monitorNote(decision));
    const refused = login ? null : this.refused();
    if (refused && (decision.kind === "hold" || (decision.kind === "allow" && capability !== "read"))) {
      decision = { kind: "deny", code: "login_required", reason: loginRequired(refused), ruleId: null };
    }
    const outage = decision.kind === "deny" && (decision.code === "backend_unreachable" || refused !== null);
    if (decision.kind === "allow" || (session.mode === "monitor" && !outage)) {
      if (decision.kind === "allow" && decision.stepIndex !== null) this.sessions.advance(call.sessionId, decision.stepIndex);
      this.pending.set(call.callId, { call, decision, at: now, capability, orgMonitor });
      deepFreeze(call.args);
      return;
    }
    this.record(call, "blocked", decision, null, null, 0, now, capability);
    throw new GuardDenied(decision);
  }

  private async resolveV2Hold(login: Login, call: ToolCall, hold: Extract<Decision, { kind: "hold" }>, reviewTool?: { name: string; server: string }): Promise<Decision> {
    const { approvable, ...held } = hold;
    const signed = this.sessions.root(call.sessionId).plan?.steps.find((s) => s.tool === call.tool)?.signedAs;
    const review = hold.ruleId === MCP_REVIEW_RULE;
    const policy = hold.policy ? { policy: hold.policy } : {};
    if (review && !reviewTool) return { ...held, reason: `${hold.reason}; the MCP tool identity is ambiguous` };
    if (review && reviewTool && signed && (signed.mcp !== reviewTool.server || signed.tool !== reviewTool.name)) {
      const as = signed.mcp === AGENT_ID ? "an OpenCode tool" : `tool ${signed.tool} of server ${signed.mcp}`;
      return {
        kind: "deny",
        code: "intent_plan_missing",
        reason: `${hold.reason}, but the plan signed this step as ${as}, and the workspace now names tool ${reviewTool.name} of server ${reviewTool.server}. Call register_intent_plan again so the step is signed under that server, then retry`,
        ruleId: hold.ruleId,
        ...policy,
      };
    }
    const edge = readyEdge(login);
    if (!edge) return { ...held, reason: `${hold.reason}; ArmorIQ is not signed in, so no approval request can be filed` };
    const step = signed ?? (reviewTool ? { mcp: reviewTool.server, tool: reviewTool.name } : this.planStep(call.tool));
    const unplanned = this.unplanned(call, step);
    if (unplanned) {
      return { kind: "deny", code: "intent_drift", reason: `${hold.reason}, but the call's "${unplanned.argument}" argument ${UNPLANNED[unplanned.reason]} (step ${unplanned.step + 1} of the plan, ${unplanned.reason}). Call the tool as planned, or revise the plan with register_intent_plan to state it`, ruleId: hold.ruleId, ...(hold.policy ? { policy: hold.policy } : {}) };
    }
    let answer: HoldAnswer;
    let filed = false;
    try {
      const store = this.keeper.storeFor(edge);
      const sessionId = this.sessions.root(call.sessionId).id;
      const checked = { ...step, arguments: { ...call.args } };
      const key = heldCallKey(checked);
      ({ filed, answer } = await serially(`${sessionId}\0${key}`, async () => ({
        filed: review && (await store.read(sessionId))?.holdMemo?.[key] !== undefined,
        answer: await plugin().checkHeldCall(edge, store, sessionId, { ...checked, ...(login.email ? { userEmail: login.email } : {}) }),
      })));
      if (answer.kind !== "no_token") this.posture.note(login, { status: answer.kind === "retry_later" ? 429 : 200 });
    } catch (error) {
      this.posture.note(login, error);
      const why = (error instanceof Error ? error.message : String(error)).split(login.apiKey).join("[redacted]").slice(0, 200);
      return { ...held, reason: `${hold.reason}; the ArmorIQ check failed (${why}). Retry later` };
    }
    switch (answer.kind) {
      case "allow":
        if (review && !filed) return { ...held, reason: `${hold.reason}; ArmorIQ allowed the call without naming an approval, so it stays held until a workspace admin reviews the server` };
        return { kind: "allow", stepIndex: approvable!.stepIndex, paramMismatch: approvable!.paramMismatch, ...policy };
      case "block":
        return { kind: "deny", code: "policy_v2_block", reason: answer.reason || "blocked by ArmorIQ", ruleId: hold.ruleId, ...policy };
      case "held":
        if (answer.delegationId) return { ...held, requestId: answer.delegationId };
        return { ...held, reason: `${hold.reason}; ArmorIQ did not file an approval request${answer.reason ? ` (${answer.reason})` : ""}. Retry later` };
      case "retry_later":
        return { ...held, reason: `${hold.reason}; ArmorIQ asked to wait ${Math.ceil(answer.retryAfterMs / 1000)} s. Retry the same call then` };
      case "no_token":
        if (answer.reason === "pending" || answer.reason === "expired") {
          return { ...held, reason: `${hold.reason}; this plan's intent token is not ready yet. Retry the same call in a few seconds` };
        }
        return { kind: "deny", code: "intent_plan_missing", reason: `${hold.reason}, but ${noToken(answer)}. Call register_intent_plan, then retry`, ruleId: hold.ruleId, ...policy };
    }
  }

  private unplanned(call: ToolCall, step: { mcp: string; tool: string }): Extract<PlannedCall, { step: number; argument: string }> | null {
    const plan = this.sessions.root(call.sessionId).plan;
    const built = plan ? this.keeper.plan(plan) : null;
    if (!built?.ok) return null;
    const verdict = plugin().checkPlannedCall(built.plan, { ...step, arguments: { ...call.args } });
    return !verdict.admitted && verdict.reason !== "tool_not_in_plan" ? verdict : null;
  }

  private planStep(tool: string): { mcp: string; tool: string } {
    const login = this.login();
    const bundle = login && V2_ENABLED ? this.bundle.view(login) : null;
    return (bundle?.status === "cached" && planStepOf(bundle.agent, tool)) || { mcp: AGENT_ID, tool };
  }

  private v2Outcome(login: Login, bundle: BundleView, call: ToolCall, now: number): V2Outcome | null {
    if (bundle.status !== "cached" || !bundle.agent) return null;
    return decideFromBundle(bundle.agent, { tool: call.tool, arguments: { ...call.args }, userEmail: login.email || undefined, workspace: call.workspace }, now);
  }

  after(callId: string, output: string): void {
    const pending = this.pending.get(callId);
    if (!pending) return;
    this.pending.delete(callId);
    const now = Date.now();
    this.record(pending.call, "success", pending.decision, output, null, now - pending.at, now, pending.capability, pending.orgMonitor);
    this.traces.record({ kind: "result", call: pending.call, status: "success", output, at: now });
  }

  failed(callId: string, status: "failed" | "error", error: string): void {
    const pending = this.pending.get(callId);
    if (!pending) return;
    this.pending.delete(callId);
    const now = Date.now();
    this.record(pending.call, status, pending.decision, null, error, now - pending.at, now, pending.capability, pending.orgMonitor);
    this.traces.record({ kind: "result", call: pending.call, status, output: error, at: now });
  }

  sessionCreated(id: SessionID, parentId: SessionID | null): void {
    if (this.sessions.has(id)) return;
    this.openSession(id, parentId);
  }

  userMessage(id: SessionID, messageId: string, text: string): void {
    this.ensureSession(id);
    const session = this.sessions.get(id);
    if (session.currentMessageId !== messageId) {
      const trigger = plugin().messageTrigger({ userMessage: text, turn: session.turns ?? 0 });
      if (trigger) this.triggers.set(id, trigger);
      else this.triggers.delete(id);
    }
    this.sessions.beginMessage(id, messageId);
    this.traces.record({ kind: "prompt", sessionId: id, text, at: Date.now() });
  }

  assistantModel(messageId: string, model: string): void {
    this.messageModel.set(messageId, model);
  }

  sessionTitle(id: SessionID, title: string): void {
    const titled = titleFromSession({ id, title });
    if (titled) this.usage.observeTitle(titled);
  }

  stepFinished(tokens: StepTokens): void {
    const step = stepUsage(tokens, this.messageModel.get(tokens.messageId) ?? null);
    if (!step) return;
    this.usage.observe(step);
    this.traces.record({ kind: "model", step, at: step.at });
  }

  idle(id: SessionID): void {
    this.traces.record({ kind: "turn_end", sessionId: id, at: Date.now() });
    this.audit.kick();
    this.usage.kick();
    this.traces.kick();
  }

  triggerFor(id: SessionID): Trigger | undefined {
    return this.triggers.get(this.sessions.root(id).id);
  }

  deleted(id: SessionID): void {
    this.keeper.ended(id);
    this.triggers.delete(id);
    this.orgReady.delete(id);
    this.sessions.close(id);
    this.audit.kick();
  }

  async close(): Promise<void> {
    this.policy.stop();
    this.bundle.stop();
    this.credentials.stop();
    await Promise.allSettled([this.audit.stop(), this.usage.stop(), this.traces.stop(), this.keeper.stop(), this.sessions.flush()]);
  }

  private liveRoot(id: SessionID, login: Login | null): Session {
    const root = this.sessions.root(id);
    const tag = root.token?.status === "active" ? root.token.loginTag : undefined;
    return tag === undefined || tag === readyEdge(login)?.loginTag ? root : { ...root, token: null };
  }

  private ensureSession(id: SessionID) {
    return this.sessions.has(id) ? this.sessions.get(id) : this.openSession(id, null);
  }

  // Each new session asks for the workspace mode, as armorClaude does at SessionStart.
  private openSession(id: SessionID, parentId: SessionID | null) {
    const login = this.login();
    if (login) {
      const ready: Promise<void> = this.org.refresh(login).finally(() => {
        if (this.orgReady.get(id) === ready) this.orgReady.delete(id);
      });
      this.orgReady.set(id, ready);
    }
    return this.sessions.open(id, parentId, this.mode());
  }

  private notice(sessionId: SessionID, text: string): void {
    for (const listener of this.noticeListeners) {
      try {
        listener(sessionId, text);
      } catch (error) {
        this.log.warn("notice failed", { error: String(error) });
      }
    }
  }

  private record(
    call: ToolCall,
    status: AuditStatus,
    decision: Decision | null,
    output: string | null,
    error: string | null,
    durationMs: number,
    at: number,
    capability: Capability,
    orgMonitor = false,
  ): void {
    if (!this.login()) return;
    try {
      this.audit.enqueue(
        toAuditRow({
          call,
          session: this.sessions.get(call.sessionId),
          root: this.sessions.root(call.sessionId),
          status,
          decision,
          output,
          error,
          durationMs,
          at,
          userId: this.login()?.userId,
          userEmail: this.login()?.email,
          capability,
          orgMonitor,
        }),
      );
    } catch (e) {
      this.log.error("audit enqueue failed", { error: String(e) });
    }
  }
}

export function deepFreeze(value: unknown): void {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const v of Object.values(value)) deepFreeze(v);
}

let shared: Runtime | null = null;
let refs = 0;

export function acquireRuntime(log: Log, backend?: string): Runtime {
  shared ??= new Runtime(log, backend);
  refs += 1;
  return shared;
}

export async function releaseRuntime(): Promise<void> {
  refs -= 1;
  if (refs > 0 || !shared) return;
  const rt = shared;
  shared = null;
  await rt.close();
}
