import type { AuditRow, AuditStatus, Decision, Session, ToolCall } from "../types.ts";
import type { Capability } from "./capability.ts";
import { MAX_PARAM_CHARS, redactText, sanitizeParams } from "./sanitize.ts";

export type AuditInput = {
  call: ToolCall;
  session: Session;
  root: Session;
  status: AuditStatus;
  decision: Decision | null;
  output: string | null;
  error: string | null;
  durationMs: number | null;
  at: number;
  userId?: string;
  userEmail?: string;
  capability?: Capability;
  // The call ran because the signed-in workspace is in Monitor (Quiet or Show in chat).
  orgMonitor?: boolean;
};

export const AGENT_ID = "opencode";
export const CLIENT_ID = "armoropencode";
export const CHILD_SESSION_KEY = "_opencode_session";
export const POLICY_KEY = "armoriq_policy";

const PLANLESS_CODES = new Set(["intent_drift", "intent_plan_missing"]);

// Redact before cutting so a secret straddling the limit is not left half-visible.
const clip = (text: string) => redactText(text.slice(0, MAX_PARAM_CHARS * 2)).slice(0, MAX_PARAM_CHARS);

function denialText(decision: Decision): string | undefined {
  if (decision.kind === "deny") return clip(`${decision.code}: ${decision.reason}`);
  if (decision.kind === "hold") {
    return clip(`approval_required: ${decision.reason}${decision.requestId ? ` (approval request ${decision.requestId})` : ""}`);
  }
  return undefined;
}

export function toAuditRow(input: AuditInput): AuditRow {
  const { call, session, root, status } = input;
  const step = matchedStep(input);
  const params = sanitizeParams(call.args);
  // A subagent's rows carry the root session id; the child id rides along so the run stays traceable.
  const args: Record<string, unknown> = session.id === root.id ? params : { ...params, [CHILD_SESSION_KEY]: session.id };
  if (input.decision?.policy) args[POLICY_KEY] = input.decision.policy;
  const row: AuditRow = {
    session_id: root.id,
    agent_id: AGENT_ID,
    client_id: CLIENT_ID,
    step_index: step?.index ?? -1,
    action: step?.action ?? call.tool,
    tool: call.tool,
    input: args,
    status,
    executed_at: new Date(input.at - (input.durationMs ?? 0)).toISOString(),
  };
  return Object.assign(row, optionalFields(input));
}

function matchedStep({ status, decision, root }: AuditInput): { index: number; action: string } | null {
  if (status === "blocked" || status === "held" || decision?.kind !== "allow" || decision.stepIndex === null) return null;
  const step = root.plan?.steps[decision.stepIndex];
  return step ? { index: decision.stepIndex, action: step.action } : null;
}

function optionalFields(input: AuditInput): Partial<AuditRow> {
  const out: Partial<AuditRow> = {};
  const plan = input.root.plan;
  if (plan && !isPlanless(input.decision)) out.plan_id = plan.id;
  if (input.userId) out.user_id = input.userId;
  if (input.userEmail) out.user_email = input.userEmail;
  if (input.status === "success") out.output = { title: input.call.tool, output: clip(input.output ?? "") };
  else if (isV2Stop(input.decision)) out.output = v2StopOutput(input.decision);
  const error = errorText(input);
  if (error) out.error_message = error;
  if (input.durationMs !== null) out.duration_ms = input.durationMs;
  if (input.capability) out.capability = input.capability;
  // A call that ran under workspace Monitor with a stop decision: Enforce would have stopped it. Outside
  // Monitor a stop decision on a call that ran means it was approved, so there is no would_be.
  const d = input.decision;
  if (input.orgMonitor === true && d && d.kind !== "allow" && input.status !== "blocked" && input.status !== "held") {
    out.would_be = d.kind === "hold" ? "hold" : "block";
    out.would_be_code = d.kind === "hold" ? "approval_required" : d.code;
    out.would_be_reason = clip(d.reason);
  }
  return out;
}

const isV2Stop = (decision: Decision | null): decision is Exclude<Decision, { kind: "allow" }> =>
  (decision?.kind === "deny" && decision.code === "policy_v2_block") || (decision?.kind === "hold" && decision.policy?.source === "v2");

// The backend reads matchedPolicy to attribute the block or hold, and shadow replay reads reason.
function v2StopOutput(decision: Exclude<Decision, { kind: "allow" }>): Record<string, unknown> {
  const policy = decision.policy;
  const out: Record<string, unknown> = { reason: clip(decision.reason) };
  if (policy?.policy_id && policy.policy_name) {
    out.matchedPolicy = { policyId: policy.policy_id, name: policy.policy_name, policyVersion: policy.policy_hash ?? null };
  }
  return out;
}

// Drift and plan-missing rows omit plan_id so the backend does not fail the plan (design Q2).
const isPlanless = (decision: Decision | null) => decision?.kind === "deny" && PLANLESS_CODES.has(decision.code);

function errorText({ status, error, decision }: AuditInput): string | undefined {
  if (status === "success") return undefined;
  if (error !== null) return clip(error);
  return decision ? denialText(decision) : undefined;
}

export const MAX_ROW_BYTES = 3800;

const rowBytes = (row: AuditRow) => Buffer.byteLength(JSON.stringify(row));

function clipStrings(value: unknown, max: number): unknown {
  if (typeof value === "string") return value.length > max ? `${value.slice(0, max)}...` : value;
  if (Array.isArray(value)) return value.map((v) => clipStrings(v, max));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clipStrings(v, max)]));
  return value;
}

export function fitAuditRow(row: AuditRow, maxBytes = MAX_ROW_BYTES): AuditRow {
  if (rowBytes(row) <= maxBytes) return row;
  for (const max of [500, 200, 80, 20]) {
    const clipped: AuditRow = {
      ...row,
      input: clipStrings(row.input, max) as Record<string, unknown>,
      ...(row.output ? { output: clipStrings(row.output, max) as Record<string, unknown> } : {}),
      ...(row.error_message ? { error_message: row.error_message.slice(0, max) } : {}),
      ...(row.would_be_reason ? { would_be_reason: row.would_be_reason.slice(0, max) } : {}),
    };
    if (rowBytes(clipped) <= maxBytes) return clipped;
  }
  const { output: _output, ...rest } = row;
  const policy = row.input[POLICY_KEY];
  return {
    ...rest,
    input: { truncated: true, ...(policy && rowBytes({ ...rest, input: { [POLICY_KEY]: policy } }) <= maxBytes ? { [POLICY_KEY]: policy } : {}) },
    ...(row.error_message ? { error_message: row.error_message.slice(0, 200) } : {}),
    ...(row.would_be_reason ? { would_be_reason: row.would_be_reason.slice(0, 200) } : {}),
  };
}
