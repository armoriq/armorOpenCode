import { saveLoginProfile } from "@armoriq/sdk/dist/credentials.js";
import { startStandIn } from "@armoriq/sdk-next/plugin/testing";
import { row, until } from "../io/helpers/stub.ts";

const standIn = await startStandIn();
const save = (apiKey: string, userId: string) =>
  saveLoginProfile({ backend: standIn.url, product: "armoropencode", apiKey, email: `${userId}@example.com`, userId, orgId: "org-1" });
const keyOf = (r: { headers: Record<string, unknown> }) => r.headers["x-api-key"];
const audits = () => standIn.requests.filter((r) => r.route === "audit");

save("ak_live_revoked", "user-1");
standIn.answer("audit", () => ({ status: 503 }));
const { Runtime } = await import("../../src/runtime.ts");
const rt = new Runtime({ info() {}, warn() {}, error() {} }, standIn.url);
rt.audit.enqueue(row("under-old-key"));
rt.audit.kick();
await until(() => audits().length > 0);

standIn.answer("audit", (r) =>
  keyOf(r) === "ak_live_revoked" ? { status: 401, body: { code: "key_rejected", message: "Unauthorized" } } : { status: 200, body: { failures: [] } },
);
save("ak_live_fresh", "user-1");
await until(() => rt.login()?.apiKey === "ak_live_fresh");
rt.audit.enqueue(row("under-new-key"));
rt.audit.retryNow();
await until(() => audits().some((r) => keyOf(r) === "ak_live_fresh") && audits().filter((r) => keyOf(r) === "ak_live_revoked").length > 1);
const rejectedBefore = audits().filter((r) => keyOf(r) === "ak_live_revoked").length;
rt.audit.retryNow();
await Bun.sleep(300);
const out = {
  login: rt.login()?.apiKey ?? null,
  refused: rt.credentials.refused()?.apiKey ?? null,
  rejectedRetries: audits().filter((r) => keyOf(r) === "ak_live_revoked").length - rejectedBefore,
};
await rt.close();
await standIn.close();
console.log(JSON.stringify(out));
process.exit(0);
