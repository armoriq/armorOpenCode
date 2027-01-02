import { parsePlan } from "../core/intent.ts";
import type { Runtime } from "../runtime.ts";
import { LOGIN_CHANGED, NOT_HELD } from "../state/keeper.ts";
import type { ActiveToken, Login, Plan, Session, SessionID } from "../types.ts";

export const OWN_TOOL_NAMES: readonly string[] = ["register_intent_plan", "policy_read", "trust_reanchor", "trust_revoke"];

export const MAX_REVISIONS_PER_MESSAGE = 2;

export const SUBAGENT_CANNOT_REGISTER =
  "This is a subagent session. It inherits the plan registered by its parent session and cannot register its own. Continue within the parent plan.";
export const SUBAGENT_CANNOT_REVOKE = "This is a subagent session; its plan belongs to the parent session and cannot be revoked here.";

export const INTENT_DIRECTIVE = [
  "ArmorIQ intent enforcement is active for this session.",
  "Before any tool that changes state (bash, write, edit, apply_patch, task, or an MCP tool), call register_intent_plan once with the plan in this JSON shape:",
  "",
  "{",
  '  "goal": "<one-line summary of the task>",',
  '  "steps": [',
  '    { "action": "<tool name, e.g. bash, write, edit, task>", "description": "<why this step is needed>", "arguments": { "<parameter>": <value> } }',
  "  ]",
  "}",
  "",
  'Give every parameter the call will pass under "arguments". A plain value must match the call exactly when the call is held for approval. For text you will write when you make the call, give {"free": null}; for a value an earlier step returns, give {"deferred": "step 1"}. File paths (filePath) must be their exact value. Use {} only for a tool that takes no parameters. The plugin plans bash and task descriptions, and the bash timeout and background options, for you.',
  "",
  "Use the exact OpenCode tool names. MCP tools are named <server>_<tool>. read, grep, glob, list, webfetch, websearch, todoread and todowrite do not need to be in the plan.",
  "Side-effecting tool calls without a registered plan are blocked, and so is any tool that is not in the plan.",
  `If the task really changes, call register_intent_plan again with the full revised plan and a "reason". At most ${MAX_REVISIONS_PER_MESSAGE} revisions are accepted per user message.`,
  "Subagents inherit the plan of the session that started them and cannot register their own.",
].join("\n");

type ToolState = { registering: Set<SessionID>; ownPending: Set<string> };
const states = new WeakMap<Runtime, ToolState>();

function stateFor(rt: Runtime): ToolState {
  let s = states.get(rt);
  if (!s) {
    s = { registering: new Set(), ownPending: new Set() };
    states.set(rt, s);
  }
  return s;
}

export type PlanContext = { sessionID: string; messageID: string };

export async function registerPlan(rt: Runtime, ctx: PlanContext, raw: unknown, reason: string): Promise<string> {
  const id = ctx.sessionID as SessionID;
  const session = sessionFor(rt, id);
  const st = stateFor(rt);
  const previous = session.plan;
  // A plan recorded while logged out was never minted, so replacing it is a first registration.
  const revising = previous !== null && previous.id !== "" ? previous : null;
  const refusal = registrationRefusal(rt, session, revising, reason);
  if (refusal) return refusal;

  const parsed = parsePlan(raw, previous ? previous.revision + 1 : 1, ctx.messageID);
  if (!parsed.ok) return `Plan rejected: ${parsed.error}`;
  const forbidden = forbiddenStep(rt, id, parsed.plan);
  if (forbidden) return forbidden;
  const draft = rt.keeper.pin(parsed.plan);
  const stated = rt.keeper.plan(draft);
  if (!stated.ok) return `Plan rejected: ${stated.problems.join(" ")}`;

  const login = rt.login();
  if (!login) {
    rt.sessions.setPlan(id, { ...parsed.plan, id: "" }, null);
    return `Intent recorded locally: ${parsed.plan.steps.length} steps. ArmorIQ is not logged in, so calls are monitored, not enforced.`;
  }
  st.registering.add(id);
  try {
    return await mintPlan(rt, login, session, draft, revising);
  } finally {
    st.registering.delete(id);
  }
}

function registrationRefusal(rt: Runtime, session: Session, revising: Plan | null, reason: string): string | null {
  if (session.parentId !== null) {
    return SUBAGENT_CANNOT_REGISTER;
  }
  if (stateFor(rt).registering.has(session.id)) return "A plan registration is already in progress for this session. Wait for it to finish.";
  if (!revising) return null;
  if (!reason.trim()) return 'Plan revision rejected: a plan is already registered. Pass a "reason" explaining why the plan changed.';
  if (session.revisionsThisMessage >= MAX_REVISIONS_PER_MESSAGE) {
    return `Plan revision rejected: at most ${MAX_REVISIONS_PER_MESSAGE} revisions are allowed per user message. Continue with the current plan or ask the user how to proceed.`;
  }
  return null;
}

function forbiddenStep(rt: Runtime, id: SessionID, draft: Omit<Plan, "id">): string | null {
  const policy = rt.policy.current();
  for (const [i, step] of draft.steps.entries()) {
    const verdict = policy.evaluate({ sessionId: id, callId: `plan:${i}`, tool: step.tool, args: step.params ?? {} });
    if (verdict.effect === "forbid") {
      return `Plan rejected: step ${i + 1} uses ${step.tool}, which the current policy forbids${verdict.ruleId ? ` (rule ${verdict.ruleId})` : ""}: ${verdict.reason}`;
    }
  }
  return null;
}

async function mintPlan(rt: Runtime, login: Login, session: Session, draft: Omit<Plan, "id">, revising: Plan | null): Promise<string> {
  const pending: Plan = { ...draft, id: revising?.id ?? "" };
  const previous = { token: session.token, cursor: session.stepCursor };
  rt.sessions.setPlan(session.id, pending, { status: "pending" });
  const registered = await rt.keeper.register(login, session.id, pending, rt.triggerFor(session.id));
  if (revising && (registered.kind === "too_large" || registered.kind === "refused" || registered.kind === "plan_refused") && registered.kept) {
    rt.sessions.setPlan(session.id, revising, previous.token);
    if (previous.cursor > 0) rt.sessions.advance(session.id, previous.cursor - 1);
    if (registered.kind === "plan_refused") {
      const at = registered.path ? ` at ${registered.path}` : "";
      return `Plan revision not accepted: ArmorIQ refused the revised plan${at}: ${registered.message}. The previous plan is still in effect. Continue within it, or correct that part of the revision and call register_intent_plan again.`;
    }
    const why = registered.kind === "refused" ? `(${registered.reason})` : "as too large";
    return `Plan revision not accepted: ArmorIQ refused the revised plan ${why}. The previous plan is still in effect. Continue within it, or correct the revision and call register_intent_plan again.`;
  }
  if (registered.kind === "too_large") {
    rt.sessions.clearPlan(session.id);
    return "Plan not registered: ArmorIQ refused the plan as too large. Register a shorter plan with fewer steps.";
  }
  if (registered.kind === "plan_refused") {
    await rt.keeper.revoke(login, session.id, "ArmorIQ refused the plan");
    rt.sessions.clearPlan(session.id);
    if (!registered.path || registered.path === "/version") {
      return `Plan not registered: ArmorIQ does not accept plans in the format this version of ArmorOpenCode sends (${registered.message}). Do not register the plan again: no change to it can be accepted. Tell the user that ArmorOpenCode needs an update. Side-effecting calls stay blocked until then.`;
    }
    return `Plan not registered: ArmorIQ refused the plan at ${registered.path}: ${registered.message}. Correct that part of the plan and call register_intent_plan again.`;
  }
  if (registered.kind === "refused") {
    await rt.keeper.revoke(login, session.id, "ArmorIQ refused the plan");
    rt.sessions.clearPlan(session.id);
    return `Plan not registered: ArmorIQ refused this plan (${registered.reason}), so no intent token was issued and side-effecting calls stay blocked. Correct the plan and call register_intent_plan again.`;
  }
  if (registered.kind === "pending" && registered.reason === LOGIN_CHANGED) {
    rt.sessions.clearPlan(session.id);
    return "Plan not registered: the ArmorIQ login changed while its intent token was being issued, so this session now has no plan and side-effecting calls stay blocked. Call register_intent_plan again with the same plan.";
  }
  if (registered.kind === "pending") {
    const why = registered.reason ? ` (${registered.reason})` : "";
    return `Plan recorded, but ArmorIQ has not issued its intent token yet${why}. The plugin keeps trying in the background; side-effecting calls stay blocked until the token arrives, so retry them shortly.`;
  }
  if (revising) rt.sessions.noteRevision(session.id);
  return describeRegistered(rt.sessions.get(session.id).plan ?? pending, registered.token, revising !== null);
}

export async function reanchorPlan(rt: Runtime, ctx: PlanContext, updatedPlan: unknown, reason: string): Promise<string> {
  const session = sessionFor(rt, ctx.sessionID);
  if (session.parentId === null && !session.plan) return "No registered plan to re-anchor. Call register_intent_plan first.";
  return registerPlan(rt, ctx, { plan: updatedPlan }, reason);
}

export async function revokeCurrent(rt: Runtime, id: SessionID, reason: string): Promise<string> {
  const session = sessionFor(rt, id);
  if (session.parentId !== null) return SUBAGENT_CANNOT_REVOKE;
  if (!session.plan) return "No registered plan to revoke.";
  if (!reason.trim()) return 'Revoke rejected: pass a "reason".';
  const login = rt.login();
  if (!login) {
    rt.sessions.clearPlan(id);
    return "The plan is cleared. ArmorIQ is not signed in, so there was no intent token to revoke.";
  }
  const r = await rt.keeper.revoke(login, id, reason);
  if (!r.ok && r.reason !== NOT_HELD) return `Revoke failed: ${r.reason}. The plan is still registered; register a new plan to replace it.`;
  rt.sessions.clearPlan(id);
  if (r.ok && r.revoked) return "Intent token revoked. Side-effecting calls are blocked until a new plan is registered.";
  return "There was no intent token to revoke: ArmorIQ had not issued one for this plan. The plan is cleared, and side-effecting calls are blocked until a new plan is registered.";
}

export function policyRead(rt: Runtime, id: SessionID, toolName?: string): string {
  const policy = rt.policy.current();
  const lines = [`Policy hash: ${policy.hash}`, `Intent plan required: ${policy.intentRequired ? "yes" : "no"}`, `Mode: ${rt.mode()}`];
  if (toolName) {
    const v = policy.evaluate({ sessionId: id, callId: "policy_read", tool: toolName, args: {} });
    lines.push(`${toolName}: ${v.effect}${v.ruleId ? ` (rule ${v.ruleId})` : ""}${v.reason ? `: ${v.reason}` : ""}`);
  }
  const t = rt.sessions.has(id) ? rt.sessions.root(id).token : null;
  if (t?.status === "active" && t.deniedTools.size) lines.push(`Denied by backend: ${[...t.deniedTools].join(", ")}`);
  return lines.join("\n");
}

function describeRegistered(plan: Plan, token: ActiveToken, isRevision: boolean): string {
  const denied = token.deniedTools.size ? ` Denied by policy: ${[...token.deniedTools].join(", ")}.` : "";
  return `Intent ${isRevision ? `revised (revision ${plan.revision})` : "registered"}: ${plan.steps.length} steps. Token valid until ${new Date(token.expiresAt).toISOString()}.${denied}`;
}

function sessionFor(rt: Runtime, id: string): Session {
  const sid = id as SessionID;
  return rt.sessions.has(sid) ? rt.sessions.get(sid) : rt.sessions.open(sid, null, rt.mode());
}

// MCP tools are merged into OpenCode's tool map after plugin tools, so an MCP tool named like
// one of ours silently replaces it. A call whose after hook runs without our execute having run is
// that case. Matching by call id means a call stopped between the hooks (another plugin's before
// hook threw) is never mistaken for one.
export function noteOwnExecute(rt: Runtime, callID: string): void {
  stateFor(rt).ownPending.delete(callID);
}

export function noteToolBefore(rt: Runtime, toolName: string, callID: string): void {
  if (OWN_TOOL_NAMES.includes(toolName)) stateFor(rt).ownPending.add(callID);
}

export function noteToolAfter(rt: Runtime, toolName: string, callID: string): void {
  if (!stateFor(rt).ownPending.delete(callID) || rt.shadowedTools.has(toolName)) return;
  rt.shadowedTools.add(toolName);
  rt.log.warn("an MCP tool shadows an ArmorIQ tool; further calls to it are blocked", { tool: toolName });
}
