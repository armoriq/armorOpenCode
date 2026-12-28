import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SessionRecord, SessionStore } from "@armoriq/sdk-next/plugin";
import { isAlive, withLock } from "../io/shared-lock.ts";

export type KeeperStore = SessionStore & {
  touch(sessionId: string, at: number): Promise<void>;
  remove(sessionId: string): Promise<void>;
};

type Lease = { pid: number; until: number };

const fileName = (sessionId: string) => `${sessionId.replace(/[^A-Za-z0-9_-]/g, "_")}.json`;

const blank = (now: number): SessionRecord => ({ state: { kind: "no_plan" }, generation: 0, lastActivityAt: now });

export function createKeeperStore(dataDir: string, loginTag: string, clock: () => number = Date.now): KeeperStore {
  const root = path.join(dataDir, "keeper", loginTag);
  const dir = path.join(root, "sessions");
  const fileOf = (sessionId: string) => path.join(dir, fileName(sessionId));

  async function load(sessionId: string): Promise<SessionRecord | null> {
    const raw = await readFile(fileOf(sessionId), "utf8").catch(() => null);
    if (raw === null) return null;
    try {
      const doc = JSON.parse(raw) as { sessionId?: unknown; record?: SessionRecord };
      return doc.sessionId === sessionId && doc.record && typeof doc.record.generation === "number" ? doc.record : null;
    } catch {
      return null;
    }
  }

  async function writeAtomic(file: string, body: unknown): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(body), { mode: 0o600 });
      await rename(tmp, file);
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
  }

  async function locked<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(root, { recursive: true, mode: 0o700 });
    return withLock(path.join(root, ".store.lock"), fn);
  }

  return {
    read: load,

    update(sessionId, expectedGeneration, next) {
      return locked(async () => {
        const current = (await load(sessionId)) ?? blank(clock());
        if (current.generation !== expectedGeneration) return false;
        const updated = next(current);
        await writeAtomic(fileOf(sessionId), { sessionId, record: { ...updated, generation: current.generation + 1 } });
        return true;
      });
    },

    async activeSessions(since) {
      const names = await readdir(dir).catch(() => [] as string[]);
      const out: string[] = [];
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const raw = await readFile(path.join(dir, name), "utf8").catch(() => null);
        if (raw === null) continue;
        try {
          const doc = JSON.parse(raw) as { sessionId?: unknown; record?: SessionRecord };
          if (typeof doc.sessionId === "string" && (doc.record?.lastActivityAt ?? 0) >= since) out.push(doc.sessionId);
        } catch {}
      }
      return out;
    },

    keeperLease(pid, ttlMs) {
      return locked(async () => {
        const file = path.join(root, "keeper.lease");
        const now = clock();
        const raw = await readFile(file, "utf8").catch(() => null);
        let lease: Lease | null = null;
        try {
          lease = raw === null ? null : (JSON.parse(raw) as Lease);
        } catch {}
        if (lease && lease.pid !== pid && lease.until > now && isAlive(lease.pid)) return false;
        await writeAtomic(file, { pid, until: now + ttlMs });
        return true;
      });
    },

    touch(sessionId, at) {
      return locked(async () => {
        const current = await load(sessionId);
        if (!current || current.lastActivityAt >= at) return;
        await writeAtomic(fileOf(sessionId), { sessionId, record: { ...current, lastActivityAt: at } });
      });
    },

    remove(sessionId) {
      return locked(() => unlink(fileOf(sessionId)).catch(() => {}));
    },
  };
}
