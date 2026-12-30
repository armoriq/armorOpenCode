import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { READ_ONLY_TOOLS } from "../core/intent.ts";
import { canonicalPolicyHash, compilePolicy, DEFAULT_POLICY_SOURCE, normalizePolicyIr, type PolicyIr, type Statement } from "../core/policy.ts";
import type { PolicyEffect } from "../types.ts";
import { noDialog, type ConfirmDialog } from "./dialog.ts";

export const PROPOSAL_TTL_MS = 30 * 60 * 1000;

type DefaultDecision = PolicyIr["defaults"]["decision"];
type RuleSpec = { effect: PolicyEffect; tool: string };

export type PolicyVerb =
  | { cmd: "list" | "view" | "reset" }
  | { cmd: "add"; rules: RuleSpec[] }
  | { cmd: "remove"; id: string }
  | { cmd: "default"; decision: DefaultDecision | null }
  | { cmd: "template"; name: string }
  | { cmd: "confirm" | "cancel"; id: string }
  | { cmd: "invalid"; message: string };

export type PolicyContext = { now?: number; modeNote?: string | null; dialog?: ConfirmDialog };

type Proposal = { id: string; reason: string; summary: string; baseVersion: string; proposalHash: string; document: Record<string, unknown>; expiresAt: number };

const EFFECT_WORDS: Record<string, PolicyEffect> = { allow: "permit", permit: "permit", deny: "forbid", block: "forbid", forbid: "forbid", hold: "require_approval", ask: "require_approval" };
const DEFAULT_WORDS: Record<string, DefaultDecision> = { allow: "allow", deny: "deny", block: "deny", hold: "hold", ask: "hold" };
const EFFECT_LABEL: Record<PolicyEffect, string> = { permit: "allow", forbid: "deny", require_approval: "hold" };
const TOOL_NAME = /^(?:\*|[A-Za-z0-9_.:-]+)$/;
const ADD_USAGE = [
  "Usage: /armor policy add allow|deny|hold <tool>[, <tool>] [deny|... <tool>]",
  "A tool is a full name such as bash, webfetch or github_create_issue, or * for every tool. A * inside a name is not supported.",
].join("\n");

const NETWORK_TOOLS = new Set(["webfetch", "websearch"]);
const tools = (names: Iterable<string>, effect: PolicyEffect) => [...names].map((tool) => ({ effect, tool }));

const TEMPLATES: Record<string, { decision: DefaultDecision; rules: RuleSpec[] }> = {
  "all-allow": { decision: "allow", rules: [] },
  lockdown: { decision: "hold", rules: [] },
  "strict-read-only": { decision: "deny", rules: [...tools([...READ_ONLY_TOOLS].filter((t) => !NETWORK_TOOLS.has(t)), "permit"), ...tools(["bash"], "require_approval")] },
  balanced: { decision: "allow", rules: tools(["bash", "edit", "write"], "require_approval") },
};

const pending = new Map<string, Proposal>();

export const POLICY_USAGE = [
  "  /armor policy list                 local policy rules",
  "  /armor policy view                 local policy file as JSON",
  "  /armor policy add deny bash        stage a rule (allow|deny|hold <tool>[, <tool>])",
  "  /armor policy remove <rule id>     stage removing a rule",
  "  /armor policy reset                stage the allow-all default",
  "  /armor policy default allow|deny|hold   stage the decision for unmatched tools",
  `  /armor policy template <name>      stage a template (${Object.keys(TEMPLATES).join(", ")})`,
  "  /armor policy confirm <id>         apply the staged change after you click Apply in a system dialog",
  "  /armor policy cancel               discard the staged change",
];

export function parsePolicyVerb(words: string[]): PolicyVerb | null {
  const [verb = "", ...rest] = words;
  const arg = rest[0] ?? "";
  switch (verb.toLowerCase()) {
    case "list":
    case "show":
      return { cmd: "list" };
    case "view":
    case "export":
      return { cmd: "view" };
    case "reset":
      return { cmd: "reset" };
    case "add":
      return parseRules(rest);
    case "remove":
    case "delete":
      return arg ? { cmd: "remove", id: arg } : { cmd: "invalid", message: "Usage: /armor policy remove <rule id>" };
    case "default":
      return { cmd: "default", decision: DEFAULT_WORDS[arg.toLowerCase()] ?? null };
    case "template":
      return { cmd: "template", name: arg.toLowerCase() };
    case "confirm":
      return arg ? { cmd: "confirm", id: arg } : { cmd: "invalid", message: "Usage: /armor policy confirm <id>, with the id the staged change printed" };
    case "cancel":
      return { cmd: "cancel", id: arg };
    default:
      return null;
  }
}

function parseRules(words: string[]): PolicyVerb {
  const rules: RuleSpec[] = [];
  let effect: PolicyEffect | null = null;
  for (const token of words.flatMap((w) => w.split(/[,;]/)).filter(Boolean)) {
    const word = EFFECT_WORDS[token.toLowerCase()];
    if (word) effect = word;
    else if (token.toLowerCase() === "and") continue;
    else if (!effect || !TOOL_NAME.test(token)) return { cmd: "invalid", message: ADD_USAGE };
    else rules.push({ effect, tool: token });
  }
  return rules.length ? { cmd: "add", rules } : { cmd: "invalid", message: ADD_USAGE };
}

type Loaded = { ok: true; version: string; ir: PolicyIr; extra: Record<string, unknown> } | { ok: false; version: string; error: string };

function load(file: string): Loaded {
  let text: string | null = null;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false, version: "unreadable", error: String(error) };
  }
  const version = text === null ? "missing" : createHash("sha256").update(text).digest("hex").slice(0, 12);
  if (text === null) return { ok: true, version, ir: normalizePolicyIr(DEFAULT_POLICY_SOURCE), extra: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return { ok: false, version, error: `not valid JSON: ${(error as Error).message}` };
  }
  const compiled = compilePolicy(raw);
  if (!compiled.ok) return { ok: false, version, error: compiled.error };
  const obj = raw as Record<string, unknown>;
  const body = (obj.policy && typeof obj.policy === "object" ? obj.policy : obj) as Record<string, unknown>;
  const intentRequired = body.intentRequired ?? obj.intentRequired;
  return { ok: true, version, ir: normalizePolicyIr(body), extra: intentRequired === undefined ? {} : { intentRequired } };
}

function statement(id: string, rule: RuleSpec): Statement {
  return { id, effect: rule.effect, principal: { type: "agent", id: "claude-code" }, action: { type: "tool", eq: rule.tool }, resource: { type: "workspace", scope: "current" }, conditions: [] };
}

function withRules(ir: PolicyIr, decision: DefaultDecision, rules: RuleSpec[]): PolicyIr {
  let next = Math.max(0, ...ir.statements.map((s) => Number(/^policy(\d+)$/.exec(s.id)?.[1] ?? 0))) + 1;
  const added = rules.map((rule) => statement(`policy${next++}`, rule));
  return normalizePolicyIr({ ...ir, defaults: { ...ir.defaults, decision }, statements: [...ir.statements, ...added] });
}

const isCatchAll = (s: Statement) => s.action.type === "tool" && s.action.eq === "*" && s.conditions.length === 0;

function condition(c: Statement["conditions"][number], effect: Statement["effect"]): string {
  const list = Array.isArray(c.value) ? c.value.join(", ") : String(c.value);
  if (c.field === "bash.program" && (c.op === "in" || c.op === "eq")) {
    if (effect === "permit") return `every command it runs is ${list}, by name or path`;
    return `it runs ${list} by name or path, or a program that cannot be read (best effort: common wrappers and nested shells are followed, not aliases, copies of a program or code that builds a command at runtime)`;
  }
  if (c.field === "bash.hasWriteRedirection" && c.op === "eq") return c.value ? "the command writes a file" : "the command writes no file";
  return `${c.field} ${c.op} ${JSON.stringify(c.value)}`;
}

function describe(s: Statement): string {
  const target = s.action.eq ?? (s.action.in ?? []).join(", ");
  return `${s.id}: ${EFFECT_LABEL[s.effect]} ${s.action.type === "tool" ? "" : `${s.action.type} `}${target}${s.conditions.length ? ` when ${s.conditions.map((c) => condition(c, s.effect)).join(" and ")}` : ""}`;
}

function lines(ir: PolicyIr): string[] {
  return [...ir.statements.map(describe), `default: ${ir.defaults.decision} for unmatched tools`];
}

function diff(from: PolicyIr, to: PolicyIr): string {
  const before = lines(from);
  const after = lines(to);
  const out = [...before.filter((l) => !after.includes(l)).map((l) => `- ${l}`), ...after.filter((l) => !before.includes(l)).map((l) => `+ ${l}`)];
  return out.join("\n");
}

function proposed(verb: PolicyVerb, base: Loaded): PolicyIr | string {
  if (verb.cmd === "reset") return normalizePolicyIr(DEFAULT_POLICY_SOURCE);
  if (verb.cmd === "template") {
    const template = TEMPLATES[verb.name];
    if (!template) return `Unknown template "${verb.name}". Templates: ${Object.keys(TEMPLATES).join(", ")}`;
    return withRules({ ...normalizePolicyIr(DEFAULT_POLICY_SOURCE), statements: [] }, template.decision, template.rules);
  }
  if (!base.ok) return `The local policy file does not compile (${base.error}). Fix it, or stage /armor policy reset or a template.`;
  const ir = base.ir;
  if (verb.cmd === "add") return withRules(ir, ir.defaults.decision, verb.rules);
  if (verb.cmd === "remove") {
    if (!ir.statements.some((s) => s.id === verb.id)) return `No rule ${verb.id}. Run /armor policy list to see rule ids.`;
    return { ...ir, statements: ir.statements.filter((s) => s.id !== verb.id) };
  }
  if (verb.cmd === "default") {
    if (!verb.decision) return "Usage: /armor policy default allow|deny|hold";
    return withRules({ ...ir, statements: ir.statements.filter((s) => !isCatchAll(s)) }, verb.decision, []);
  }
  return "";
}

function unmatchedLine(ir: PolicyIr): string {
  const all = ir.statements.find((s) => isCatchAll(s) && s.effect !== "permit");
  if (all) return `${all.id} matches every tool, so every tool is ${all.effect === "forbid" ? "denied" : "held"}.`;
  return ir.defaults.decision === "allow" || ir.statements.some(isCatchAll) ? "Unmatched tools stay allowed." : "";
}

function stage(file: string, verb: PolicyVerb, reason: string, now: number): string {
  const base = load(file);
  const next = proposed(verb, base);
  if (typeof next === "string") return next;
  const current = base.ok ? base.ir : null;
  if (current && canonicalPolicyHash(current) === canonicalPolicyHash(next)) return "No change: the local policy already says that.";
  const document = { ...next, ...(base.ok ? base.extra : {}) };
  const summary = current ? diff(current, next) : lines(next).map((l) => `+ ${l}`).join("\n");
  const proposal: Proposal = { id: `pol_${randomUUID().slice(0, 8)}`, reason, summary, baseVersion: base.version, proposalHash: canonicalPolicyHash(next), document, expiresAt: now + PROPOSAL_TTL_MS };
  pending.set(file, proposal);
  return [
    `Staged ${proposal.id}: ${reason}`,
    summary,
    unmatchedLine(next),
    `Apply with /armor policy confirm ${proposal.id}, or discard with /armor policy cancel. It expires in 30 minutes.`,
  ].filter(Boolean).join("\n");
}

async function confirm(file: string, id: string, now: number, dialog: ConfirmDialog): Promise<string> {
  const proposal = pending.get(file);
  if (!proposal) return "No staged policy change to confirm.";
  if (proposal.id !== id) return `The staged change is ${proposal.id}, not ${id}.`;
  pending.delete(file);
  if (now > proposal.expiresAt) return `${proposal.id} expired. Stage the change again.`;
  if (load(file).version !== proposal.baseVersion) return `The policy file changed after ${proposal.id} was staged. Stage the change again.`;
  const compiled = compilePolicy(proposal.document);
  if (!compiled.ok || canonicalPolicyHash(normalizePolicyIr(proposal.document)) !== proposal.proposalHash) return `${proposal.id} failed its integrity check. Stage the change again.`;
  const answer = await dialog(`Apply this change to the local ArmorIQ policy (${file})?\n\n${proposal.reason}\n${proposal.summary}\n\nClick Apply only if you asked for this change yourself.`);
  if (answer === "no-program") return `Not applied: a policy change is applied only after you click Apply in a system dialog, and no dialog program was found. Install zenity or kdialog and stage the change again, or edit ${file} yourself.`;
  if (answer === "unavailable") return `Not applied: a policy change is applied only after you click Apply in a system dialog, and none can be shown here (no desktop session, or over SSH). Edit ${file} yourself instead.`;
  if (answer !== "apply") return `Not applied: the dialog was cancelled or closed. Stage the change again to retry.`;
  if (load(file).version !== proposal.baseVersion) return `The policy file changed while the dialog was open. Stage the change again.`;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(proposal.document, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return `Applied ${proposal.id}: ${proposal.reason}. Policy hash ${compiled.policy.hash}. The guard picks it up within a second.`;
}

export async function runPolicyVerb(verb: PolicyVerb, file: string, ctx: PolicyContext = {}): Promise<string> {
  const reply = await answer(verb, file, ctx.now ?? Date.now(), ctx.dialog ?? noDialog);
  return ctx.modeNote && NAMES_MODE.has(verb.cmd) && /^(?:Staged|Applied|Local policy)/.test(reply) ? `${reply}\n${ctx.modeNote}` : reply;
}

const NAMES_MODE = new Set<PolicyVerb["cmd"]>(["add", "default", "template", "confirm", "list"]);

async function answer(verb: PolicyVerb, file: string, now: number, dialog: ConfirmDialog): Promise<string> {
  switch (verb.cmd) {
    case "invalid":
      return verb.message;
    case "list": {
      const base = load(file);
      if (!base.ok) return `The local policy file does not compile (${base.error}), so every tool is denied until it is fixed.`;
      return [`Local policy (${base.version === "missing" ? "built-in default" : file}):`, ...lines(base.ir).map((l) => `  ${l}`)].join("\n");
    }
    case "view": {
      const base = load(file);
      if (!base.ok) return `The local policy file does not compile (${base.error}).`;
      return JSON.stringify({ ...base.ir, ...base.extra }, null, 2);
    }
    case "confirm":
      return confirm(file, verb.id, now, dialog);
    case "cancel": {
      const proposal = pending.get(file);
      if (!proposal) return "No staged policy change to cancel.";
      if (verb.id && verb.id !== proposal.id) return `The staged change is ${proposal.id}, not ${verb.id}.`;
      pending.delete(file);
      return `Discarded ${proposal.id}.`;
    }
    case "add":
      return stage(file, verb, `add ${verb.rules.map((r) => `${EFFECT_LABEL[r.effect]} ${r.tool}`).join(", ")}`, now);
    case "remove":
      return stage(file, verb, `remove ${verb.id}`, now);
    case "reset":
      return stage(file, verb, "reset to allow all", now);
    case "default":
      return stage(file, verb, `default ${verb.decision ?? ""}`, now);
    case "template":
      return stage(file, verb, `template ${verb.name}`, now);
  }
}
