import { expect, test } from "bun:test";
import { createPosture } from "../../src/state/posture.ts";
import { login, memoryLog, scratch } from "../io/helpers/stub.ts";

test("each read sees the posture another process wrote last, though an unchanged file is not read again", () => {
  const dataDir = scratch();
  const me = login("http://127.0.0.1:9");
  const here = createPosture({ dataDir, log: memoryLog().log });
  const there = createPosture({ dataDir, log: memoryLog().log });
  expect(here.of(me).kind).toBe("ok");
  there.note(me, Object.assign(new Error("connect ECONNREFUSED"), { name: "EdgeUnavailableError" }));
  expect(here.of(me).kind).toBe("unreachable");
  expect(here.of(me).kind).toBe("unreachable");
  there.note(me, { status: 200 });
  expect(here.of(me).kind).toBe("ok");
  there.note(me, Object.assign(new Error("connect ECONNREFUSED"), { name: "EdgeUnavailableError" }));
  expect(here.of(me).kind).toBe("unreachable");
});
