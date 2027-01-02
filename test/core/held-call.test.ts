import { expect, test } from "bun:test";
import { createRequire } from "node:module";
import path from "node:path";
import { canonicalJson } from "../../src/core/held-call.ts";

const require = createRequire(import.meta.url);
const sdkDist = path.join(path.dirname(require.resolve("@armoriq/sdk/package.json")), "dist");
const sdk = require(path.join(sdkDist, "canonical_json.js")) as { canonicalJson(value: unknown): string };

test("call keys hash the same canonical JSON the SDK files held calls under", () => {
  const values: unknown[] = [
    null,
    true,
    0,
    -1.5,
    1e21,
    "plain",
    'quote " backslash \\ controls \b\t\n\f\r \u0000 \u001f del \u007f',
    "naïve 日本 😀",
    ["team_notes", "read_note", { z: 1, a: [null, { b: "é", "ключ": false }], "": "" }],
    { filePath: "/w/hello.txt", content: { free: null }, n: [1, 2, 3] },
  ];
  for (const value of values) expect(canonicalJson(value)).toBe(sdk.canonicalJson(value));
  expect(() => canonicalJson(Number.NaN)).toThrow();
});
