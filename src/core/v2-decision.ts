import { evaluate, VERDICT_RANK, type CallInput, type Evaluation, type PolicyDocument, type Verdict } from "@armoriq/policy-ir";
import type { BundleAgent } from "@armoriq/sdk/plugin";
import { policyFileFacts } from "./policy-files.ts";
import { mcpToolName, sanitizeMcpPart } from "./tools.ts";

export type { BundleAgent, Verdict };

type BundleTool = BundleAgent["tools"][number];
type BundleEntry = BundleAgent["policies"][number];

export type V2Call = { tool: string; arguments: Record<string, unknown>; userEmail?: string; workspace?: string };
export type PolicyRef = { policyId: string; name: string; policyHash: string | null };
export type ShadowVerdict = { policy_id: string; policy_name: string; verdict: Verdict };

export const MCP_REVIEW_RULE = "mcp_server.review_required";

export type V2Outcome = {
  enforced: { verdict: Verdict; rule: string; policy: PolicyRef | null; reviewTool?: { name: string; server: string } } | null;
  shadow: ShadowVerdict[];
};

type Identity = { tool: string; mcpServer?: string; owned: BundleTool[] };
type Documents = { floor?: PolicyDocument; agent?: PolicyDocument };

export function bundlePolicies(agent: BundleAgent | undefined): BundleEntry[] {
  if (!agent) return [];
  if (Array.isArray(agent.policies)) return agent.policies;
  return agent.policy ? [{ ...agent.policy, targetType: "agent", status: "active" }] : [];
}

const nativeName = (tool: BundleTool) => `${sanitizeMcpPart(tool.server!)}_${sanitizeMcpPart(tool.name)}`.toLowerCase();

function identityOf(agent: BundleAgent, call: V2Call): Identity {
  const lower = call.tool.toLowerCase();
  const owned = (agent.tools ?? []).filter(
    (tool) =>
      Boolean(tool.server) &&
      (tool.qualifiedName === call.tool || nativeName(tool) === lower || (tool.qualifiedName !== undefined && mcpToolName(tool.qualifiedName) === lower)),
  );
  const servers = new Set(owned.map((tool) => tool.server!));
  if (servers.size === 1) return { tool: owned[0]!.name, mcpServer: owned[0]!.server, owned };
  return { tool: call.tool, owned };
}

export function planStepOf(agent: BundleAgent | undefined, tool: string): { mcp: string; tool: string } | null {
  if (!agent) return null;
  const { owned } = identityOf(agent, { tool, arguments: {} });
  return owned.length === 1 && owned[0]!.server ? { mcp: owned[0]!.server, tool: owned[0]!.name } : null;
}

function candidateTools(tools: BundleTool[], identity: Identity, call: V2Call): BundleTool[] {
  if (identity.owned.length) return identity.owned;
  return tools.filter((tool) => !tool.server && (tool.name === call.tool || tool.qualifiedName === call.tool));
}

function bound(floor: BundleEntry | undefined, own: BundleEntry | undefined): Documents {
  return { ...(floor && { floor: floor.document as PolicyDocument }), ...(own && { agent: own.document as PolicyDocument }) };
}

function callInputs(agent: BundleAgent, call: V2Call, identity: Identity, known: BundleTool[], now: number): CallInput[] {
  const base: CallInput = { tool: call.tool, arguments: call.arguments, schemaHash: null, capabilities: [], timestamp: new Date(now).toISOString() };
  if (call.userEmail) {
    const email = call.userEmail.trim().toLowerCase();
    const member = (agent.members ?? []).find((m) => m.email.trim().toLowerCase() === email);
    base.member = { email: call.userEmail, ...(member ? { membershipId: member.membershipId } : {}) };
  }
  if (identity.mcpServer) base.qualifiedName = `mcp__${identity.mcpServer}__${identity.tool}`;
  const inputs = known.length
    ? known.map((tool) => ({ ...base, schemaHash: tool.schemaHash, capabilities: tool.capabilities, ...(tool.qualifiedName ? { qualifiedName: tool.qualifiedName } : {}) }))
    : [base];
  if (identity.mcpServer) return inputs;
  const files = policyFileFacts(call.tool, call.arguments, call.workspace);
  return inputs.flatMap((input) => [
    input,
    ...files.map((derived) => ({ ...input, derived, capabilities: [...new Set([...(input.capabilities ?? []), "files"])] })),
  ]);
}

function evaluateCall(agent: BundleAgent, call: V2Call, identity: Identity, documents: Documents, now: number): Evaluation {
  const known = candidateTools(agent.tools ?? [], identity, call);
  return callInputs(agent, call, identity, known, now)
    .map((input) => evaluate(input, documents))
    .reduce((best, next) => (VERDICT_RANK[next.verdict] > VERDICT_RANK[best.verdict] ? next : best));
}

const refOf = (entry: BundleEntry): PolicyRef => ({ policyId: entry.policyId, name: entry.name, policyHash: entry.policyHash });

export function decideFromBundle(agent: BundleAgent, call: V2Call, now = Date.now()): V2Outcome {
  const identity = identityOf(agent, call);
  const policies = bundlePolicies(agent);
  const floor = policies.find((p) => p.targetType === "org" && p.status === "active");
  const own = policies.find((p) => p.targetType !== "org" && p.status === "active");
  const reviewRequired = identity.owned.some((tool) => tool.reviewRequired === true);
  const candidate = identity.owned.length === 1 ? identity.owned[0] : undefined;
  const reviewHold = {
    verdict: "hold" as const,
    rule: MCP_REVIEW_RULE,
    policy: null,
    ...(candidate?.server ? { reviewTool: { name: candidate.name, server: candidate.server } } : {}),
  };
  const shadow = policies
    .filter((p) => p.status === "shadow")
    .flatMap((p) => {
      try {
        const layer = p.targetType === "org" ? "floor" : "agent";
        const { verdict } = evaluateCall(agent, call, identity, { ...bound(floor, own), [layer]: p.document as PolicyDocument }, now);
        return [{ policy_id: p.policyId, policy_name: p.name, verdict: reviewRequired && verdict === "allow" ? ("hold" as const) : verdict }];
      } catch {
        return [];
      }
    });
  const active = [floor, own].filter((p): p is BundleEntry => p !== undefined);
  if (!active.length) {
    if (agent.inactive) return { enforced: { verdict: "block", rule: "agent_inactive", policy: null }, shadow };
    return { enforced: reviewRequired ? reviewHold : null, shadow };
  }
  let evaluation: Evaluation;
  try {
    evaluation = evaluateCall(agent, call, identity, bound(floor, own), now);
  } catch (error) {
    return { enforced: { verdict: "block", rule: `bundle_invalid: ${String(error).slice(0, 120)}`, policy: null }, shadow };
  }
  const { verdict, provenance } = evaluation;
  const decider =
    active.find((p) => provenance.policyId && (p.document as { policyId?: string } | null)?.policyId === provenance.policyId) ??
    (provenance.layer === "floor" ? floor : (own ?? floor))!;
  const rule = provenance.statementId ? `${provenance.ruleKey}#${provenance.variant}` : "tools.default";
  if (reviewRequired && verdict !== "block") return { enforced: { ...reviewHold, policy: verdict === "hold" ? refOf(decider) : null }, shadow };
  return { enforced: { verdict, rule, policy: refOf(decider) }, shadow };
}
