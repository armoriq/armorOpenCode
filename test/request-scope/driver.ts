import { ArmorOpenCode } from "../../src/hosts/v1/plugin.ts";

const sessionID = "ses_scope";
const repo = process.env.AOC_REPO ?? process.cwd();
const client = {
  app: { log: async () => {} },
  tui: { showToast: async () => {} },
  session: { prompt: async () => {} },
};
const hooks = await ArmorOpenCode({ client, worktree: repo, directory: repo } as never, {});
const tools = hooks.tool!;
const event = (e: unknown) => hooks.event!({ event: e } as never);
const ctx = (callID: string, messageID: string) => ({ sessionID, messageID, callID }) as never;
const planned: Record<string, Record<string, unknown>> = { bash: { command: "ls" }, write: { filePath: `${repo}/note.txt`, content: { free: null } } };
const steps = (...names: string[]) => names.map((tool) => ({ action: `use ${tool}`, tool, arguments: planned[tool] ?? {} }));
const out: Record<string, unknown> = {};

async function call(tool: string, callID: string, args: Record<string, unknown>, output: string): Promise<string> {
  try {
    await hooks["tool.execute.before"]!({ sessionID, callID, tool }, { args });
  } catch (error) {
    return String(error);
  }
  await hooks["tool.execute.after"]!({ sessionID, callID, tool } as never, { title: tool, output, metadata: {} } as never);
  return "ran";
}

await event({ type: "session.created", properties: { info: { id: sessionID } } });
await hooks["chat.message"]!({ sessionID, messageID: "m1" } as never, { message: { id: "m1" }, parts: [{ type: "text", text: "list the files, then write a note" }] } as never);
out.register = await tools.register_intent_plan!.execute({ goal: "list and write", steps: steps("bash", "write") } as never, ctx("p1", "m1"));
out.bash = await call("bash", "c1", { command: "ls", description: "list files" }, "a.txt");
out.write = await call("write", "c2", { filePath: `${repo}/note.txt`, content: "hi" }, "Wrote file successfully.");
out.revise = await tools.register_intent_plan!.execute({ goal: "list, read and write", steps: steps("bash", "read", "write"), reason: "need to read first" } as never, ctx("p2", "m1"));
out.revoke = await tools.trust_revoke!.execute({ reason: "done with this plan" } as never, ctx("p3", "m1"));
await event({ type: "message.updated", properties: { info: { id: "a1", role: "assistant", providerID: "anthropic", modelID: "claude-sonnet-4" } } });
await event({
  type: "message.part.updated",
  properties: { part: { type: "step-finish", id: "part1", sessionID, messageID: "a1", tokens: { input: 120, output: 40, reasoning: 0, cache: { read: 0, write: 0 } } } },
});
await event({ type: "session.status", properties: { sessionID, status: { type: "idle" } } });
await event({ type: "session.deleted", properties: { info: { id: sessionID } } });
process.stdout.write(`${JSON.stringify(out)}\n`);
await Bun.stdin.text();
const fireTimers = (globalThis as unknown as Record<symbol, (cap: number, settleMs: number) => Promise<{ fired: number; rounds: number }>>)[Symbol.for("aoc.fireTimers")]!;
const { fired: timersFired, rounds } = await fireTimers(50, 500);
await hooks.dispose!();
process.stdout.write(`${JSON.stringify({ timersFired, rounds })}\n`);
