import type { ArmorHost } from "../../host.ts";
import { deepFreeze } from "../../runtime.ts";
import type { SessionID } from "../../types.ts";
import { CallPairs } from "./calls.ts";
import type { V2Context } from "./context.ts";
import { canonicalArgs, canonicalTool, resultText } from "./tools.ts";

const sid = (id: string) => id as SessionID;

// V2 reports a call it refused to run (config deny, a plugin's evaluate deny, a headless auto-reject) as an
// error whose cause is a Permission.* error. Input that fails the tool's schema is refused after execute.before
// too, as a Tool.Error with no cause that only OpenCode's wording tells apart (recorded on 2.4.1; if the wording
// changes, such a call is taken for a shadowing tool again). Such a call never reached any tool, so it says
// nothing about shadowing. A shadowing tool could fail with the same text, but such a tool never completes a
// call (its first completed call is still caught) and its failures do nothing: no plan is registered, so Block
// stays closed.
function neverRan(tool: string, error: { readonly _tag?: unknown; readonly message?: unknown; readonly error?: unknown }): boolean {
  if (error._tag === "Tool.Error" && error.error === undefined && typeof error.message === "string" && error.message.startsWith(`Invalid arguments for tool "${tool}":`)) return true;
  const cause = error.error;
  if (typeof cause !== "object" || cause === null || !("_tag" in cause)) return false;
  return typeof cause._tag === "string" && cause._tag.startsWith("Permission.");
}

// execute.before throws to block; V2 shows the model only the Error message, the same text V1 shows.
// execute.after never fires for a blocked call, so the runtime writes the blocked row from before.
export async function registerGuard(ctx: V2Context, host: ArmorHost): Promise<void> {
  const calls = new CallPairs();

  await ctx.tool.hook("execute.before", async (event) => {
    const tool = canonicalTool(event.tool);
    const callId = calls.begin(event.id, event.tool, event.input);
    try {
      await host.toolBefore({ sessionId: sid(event.sessionID), callId, tool, args: canonicalArgs(tool, event.input), ...(ctx.location?.directory ? { workspace: ctx.location.directory } : {}) });
    } catch (error) {
      calls.cancel(event.id, event.tool, callId);
      throw error;
    }
    deepFreeze(event.input);
  });

  // A throw here would replace the tool's real output with an error, so failures are only logged.
  await ctx.tool.hook("execute.after", (event) => {
    try {
      const callId = calls.end(event.id, event.tool, event.input);
      if (callId === null) return;
      const tool = canonicalTool(event.tool);
      if (event.status === "completed") host.toolAfter({ callId, tool }, resultText(event.result));
      else if (neverRan(event.tool, event.error)) host.event({ kind: "tool_failed", callId, error: String(event.error.message ?? "") });
      else host.toolFailed({ callId, tool }, String(event.error.message ?? ""));
    } catch (error) {
      host.log.error("execute.after failed", { tool: event.tool, error: String(error) });
    }
  });
}
