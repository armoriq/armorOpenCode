import { createAuditPump } from "../../src/pumps/audit.ts";
import type { AuditRow } from "../../src/types.ts";
import { login, memoryLog, row } from "../io/helpers/stub.ts";

const [dataDir, url, tool, status, end] = process.argv.slice(2);
process.env.ARMORIQ_PROXY_URL = url;
process.env.ARMORIQ_CSRG_URL = url;
const me = login(url!);
const pump = createAuditPump({ dataDir: dataDir!, login: () => me, log: memoryLog().log, timing: { intervalMs: 60_000 } });
pump.start();
pump.enqueue(row(tool!, { status: (status ?? "success") as AuditRow["status"] }));
if (end === "sigterm") process.kill(process.pid, "SIGTERM");
else process.exit(0);
