// Shared contract for every module. See docs/architecture.md, section 4.

import type { Capability } from "./core/capability.ts";

export type SessionID = string & { readonly __brand: "SessionID" };
export type Mode = "enforce" | "monitor";

export type ToolCall = {
  sessionId: SessionID;
  callId: string;
  tool: string;
  args: Readonly<Record<string, unknown>>;
  workspace?: string;
};

export type DenyCode =
  | "policy_forbid"
  | "policy_v2_block"
  | "builtin_protected"
  | "intent_plan_missing"
  | "intent_drift"
  | "intent_token_expired"
  | "backend_denied_tool"
  | "account_revoked"
  | "billing_blocked"
  | "own_tool_shadowed"
  | "backend_unreachable"
  | "policy_bundle_unavailable"
  | "login_required"
  | "client_outdated"
  | "misconfigured"
  | "internal_error";

// Which policy layer decided a call. Rides in the audit row's input.armoriq_policy, the shape every
// ArmorIQ plugin uses, because the backend's audit DTO rejects unknown top-level fields.
export type DecidingPolicy = {
  source: "v2" | "local" | "default" | "builtin";
  policy_id?: string;
  policy_name?: string;
  policy_hash?: string;
  rule_id?: string;
  shadow?: { policy_id: string; policy_name: string; verdict: "allow" | "hold" | "block" }[];
};

export type Decision =
  | { kind: "allow"; stepIndex: number | null; paramMismatch: boolean; policy?: DecidingPolicy }
  | { kind: "deny"; code: DenyCode; reason: string; ruleId: string | null; policy?: DecidingPolicy }
  | {
      kind: "hold";
      ruleId: string | null;
      reason: string;
      policy?: DecidingPolicy;
      // A v2 hold that passed the plan checks: the backend can file it for approval and, once a member
      // approves, allow the retry. Carries the plan step the call runs as if it is allowed.
      approvable?: { stepIndex: number | null; paramMismatch: boolean };
      // The approval request filed for this call.
      requestId?: string;
    };

export type PlanStep = {
  action: string;
  tool: string;
  params?: Readonly<Record<string, unknown>>;
};

export type Plan = {
  id: string;
  hash: string;
  goal: string;
  steps: readonly PlanStep[];
  revision: number;
  registeredInMessage: string;
};

// The signed token object the mint returned for the plan; the trust routes accept only this one.
export type IntentToken = Readonly<Record<string, unknown>>;

export type Token =
  | {
      status: "active";
      jwt: string;
      intent: IntentToken;
      expiresAt: number;
      deniedTools: ReadonlySet<string>;
      heldTools: ReadonlySet<string>;
    }
  | { status: "refused"; code: "account_revoked" | "billing_blocked" }
  | { status: "pending" };

export type ActiveToken = Extract<Token, { status: "active" }>;

export type Session = {
  id: SessionID;
  parentId: SessionID | null;
  mode: Mode;
  plan: Plan | null;
  token: Token | null;
  stepCursor: number;
  revisionsThisMessage: number;
  currentMessageId: string | null;
};

export type PolicyEffect = "permit" | "forbid" | "require_approval";

export type CompiledPolicy = {
  hash: string;
  intentRequired: boolean;
  evaluate(call: ToolCall): { effect: PolicyEffect; ruleId: string | null; reason: string };
};

export type AuditStatus = "success" | "failed" | "error" | "blocked" | "held";

export type AuditRow = {
  client_row_id?: string;
  plan_id?: string;
  session_id: string;
  agent_id?: string;
  user_id?: string;
  user_email?: string;
  client_id?: string;
  step_index: number;
  action: string;
  tool: string;
  input: Record<string, unknown>;
  output?: Record<string, unknown>;
  status: AuditStatus;
  error_message?: string;
  duration_ms?: number;
  executed_at: string;
  capability?: Capability;
  // Set in workspace Monitor on a call that ran although Enforce would have stopped it.
  would_be?: "block" | "hold";
  would_be_code?: string;
  would_be_reason?: string;
};

export type Login = {
  backend: string;
  apiKey: string;
  userId: string;
  orgId: string;
  email: string;
  deviceId: string;
  deviceName: string;
};

export type TokenUsageEntry = {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

// One model step's token counts as the host reported them, before normalization.
export type StepTokens = {
  sessionId: SessionID;
  messageId: string;
  partId: string;
  repo: string;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
};

export type StepUsage = {
  sessionId: SessionID;
  messageId: string;
  partId: string;
  at: number;
  repo: string;
  entry: TokenUsageEntry;
  reasoningTokens: number;
};

export type TurnEvent =
  | { kind: "prompt"; sessionId: SessionID; text: string; at: number }
  | { kind: "decision"; call: ToolCall; decision: Decision; at: number }
  | { kind: "result"; call: ToolCall; status: AuditStatus; output: string; at: number }
  | { kind: "model"; step: StepUsage; at: number }
  | { kind: "turn_end"; sessionId: SessionID; at: number };

export interface Log {
  info(message: string, extra?: Record<string, unknown>): void;
  warn(message: string, extra?: Record<string, unknown>): void;
  error(message: string, extra?: Record<string, unknown>): void;
}

export interface Pump {
  start(): void;
  kick(): void;
  stop(): Promise<void>;
}
