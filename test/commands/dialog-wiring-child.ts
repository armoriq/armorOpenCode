import { mock } from "bun:test";
import * as dialogModule from "../../src/commands/dialog.ts";
import type { SessionID } from "../../src/types.ts";

const texts: string[] = [];
mock.module("../../src/commands/dialog.ts", () => ({ ...dialogModule, nativeConfirmDialog: () => async (text: string) => (texts.push(text), "apply") }));
const { acquireHost } = await import("../../src/host.ts");
const host = acquireHost({ info() {}, warn() {}, error() {} });
const s = "s" as SessionID;
const staged = /Staged (pol_[0-9a-f]{8})/.exec(await host.armorCommand(s, "policy add deny curl"))![1]!;
const reply = await host.armorCommand(s, `policy confirm ${staged}`);
await host.release();
console.log(JSON.stringify({ reply, dialogs: texts.length }));
process.exit(0);
