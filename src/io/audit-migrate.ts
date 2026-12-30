import { createHash } from "node:crypto";
import { readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fitAuditRow } from "../core/audit.ts";
import type { AuditRow, Log, Login } from "../types.ts";
import { isAlive, withLock } from "./shared-lock.ts";

const FILE_NAME = /^(\d+)-[0-9a-f]+\.jsonl$/;

type Line = { t: "a"; id: string; v: AuditRow } | { t: "k"; ids: string[] };

export type MigrationResult = { files: number; moved: number; left: number };

export function rowIdFor(entryId: string): string {
  const h = createHash("sha256").update(`armoropencode-outbox:${entryId}`).digest("hex");
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function unsent(text: string): Map<string, AuditRow> {
  const rows = new Map<string, AuditRow>();
  for (const raw of text.split("\n")) {
    if (!raw) continue;
    let line: Line;
    try {
      line = JSON.parse(raw);
    } catch {
      continue;
    }
    if (line.t === "a" && line.v && typeof line.v === "object") {
      rows.delete(line.id);
      rows.set(line.id, line.v);
    } else if (line.t === "k" && Array.isArray(line.ids)) {
      for (const id of line.ids) rows.delete(id);
    }
  }
  return rows;
}

const belongsTo = (row: AuditRow, login: Login) => !row.user_id || row.user_id === login.userId;

export async function migrateOutbox(
  dataDir: string,
  login: Login,
  append: (row: AuditRow) => void,
  log: Log,
): Promise<MigrationResult> {
  const root = join(dataDir, "outbox", "audit");
  const result: MigrationResult = { files: 0, moved: 0, left: 0 };
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return result;
  }
  const orphans = names.filter((name) => {
    const match = FILE_NAME.exec(name);
    return match !== null && (Number(match[1]) === process.pid || !isAlive(Number(match[1])));
  });
  if (orphans.length === 0) return result;
  await withLock(join(root, ".adopt.lock"), async () => {
    for (const name of orphans) {
      const file = join(root, name);
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch {
        continue;
      }
      const others: string[] = [];
      for (const [id, row] of unsent(text)) {
        if (!belongsTo(row, login)) {
          others.push(`${JSON.stringify({ t: "a", id, n: 0, v: row })}\n`);
          continue;
        }
        append({ ...fitAuditRow(row), client_row_id: rowIdFor(id) });
        result.moved += 1;
      }
      result.left += others.length;
      if (others.length === 0) await unlink(file).catch(() => {});
      else if (others.length < text.split("\n").filter(Boolean).length) {
        await writeFile(`${file}.tmp`, others.join(""), { mode: 0o600 });
        await rename(`${file}.tmp`, file);
      }
      result.files += 1;
    }
  });
  if (result.moved > 0) log.info("moved the SDK 0.8 audit outbox into the login's audit queue", { ...result });
  if (result.left > 0) log.warn("left audit rows another ArmorIQ user wrote in the SDK 0.8 outbox, for when that user signs in", { left: result.left });
  return result;
}
