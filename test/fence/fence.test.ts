import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { scratch } from "../io/helpers/stub.ts";

const ROOT = resolve(import.meta.dir, "../..");
const FIXTURES = join(import.meta.dir, "spellings");
const STEP = "No network module loaded outside the SDK";
const PING_ALLOWED = /^(fetch\(|globalThis(\.fetch|\["fetch"\])\(|const \{ fetch: \w+ \} = globalThis;)/;
const NUL_HIDDEN = 'await import("node:http");';
const EXTENSIONS = ["mts", "cts", "tsx", "js", "mjs", "cjs", "jsx"];

const fixture = (name: string) => readFileSync(join(FIXTURES, name), "utf8");
const lines = (text: string) => text.trimEnd().split("\n").map((t, i) => ({ line: i + 1, text: t }));
const lint = fixture("lint.ts");
const commonjs = lint.split("\n").filter((l) => !/^(import|export) /.test(l)).join("\n");

function ciGrep(): string {
  const all = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8").split("\n");
  const at = all.findIndex((l) => l.trim() === `- name: ${STEP}`);
  expect(at).toBeGreaterThan(-1);
  expect(all[at + 1]?.trim()).toBe("run: |");
  const body: string[] = [];
  for (const l of all.slice(at + 2)) {
    if (l.trim() !== "" && !l.startsWith(" ".repeat(10))) break;
    body.push(l.slice(10));
  }
  return body.join("\n");
}

function reported(output: string, file: string, errorsOnly: boolean): Set<number> {
  const found = new Set<number>();
  for (const l of output.split("\n")) {
    if (errorsOnly && !l.includes("[Error/")) continue;
    const m = l.match(/^([^:]+):(\d+):/);
    if (m && m[1] === file) found.add(Number(m[2]));
  }
  return found;
}

const missed = (text: string, found: Set<number>) => lines(text).filter((s) => !found.has(s.line)).map((s) => s.text);

describe("network fence", () => {
  let dir = "";

  beforeAll(() => {
    dir = scratch("aoc-fence-");
    mkdirSync(join(dir, "src/reach"), { recursive: true });
    mkdirSync(join(dir, "src/ext"), { recursive: true });
    writeFileSync(join(dir, ".oxlintrc.json"), readFileSync(join(ROOT, ".oxlintrc.json")));
    writeFileSync(join(dir, "src/spellings.ts"), lint);
    writeFileSync(join(dir, "src/reach/ping.ts"), lint);
    writeFileSync(join(dir, "index.ts"), lint);
    for (const ext of EXTENSIONS) writeFileSync(join(dir, `src/ext/spellings.${ext}`), ext === "cjs" ? commonjs : lint);
    writeFileSync(join(dir, "src/loaders.ts"), fixture("grep.ts"));
    writeFileSync(join(dir, "src/types.ts"), fixture("types.ts"));
  });

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("the package lint script reports every static, global and property spelling in src and index.ts", () => {
    const script = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: { lint: string } }).scripts.lint;
    const run = Bun.spawnSync(["bash", "-c", `${script} --format unix`], {
      cwd: dir,
      env: { ...process.env, PATH: `${join(ROOT, "node_modules/.bin")}:${process.env.PATH}` },
    });
    const out = run.stdout.toString();
    expect(run.exitCode).toBe(1);
    expect(lines(lint).length).toBeGreaterThan(40);
    expect(missed(lint, reported(out, "src/spellings.ts", true))).toEqual([]);
    expect(missed(lint, reported(out, "index.ts", true))).toEqual([]);
    for (const ext of EXTENSIONS) {
      expect({ ext, missed: missed(ext === "cjs" ? commonjs : lint, reported(out, `src/ext/spellings.${ext}`, true)) }).toEqual({ ext, missed: [] });
    }
    const ping = reported(out, "src/reach/ping.ts", true);
    expect(lines(lint).filter((s) => !PING_ALLOWED.test(s.text) && !ping.has(s.line)).map((s) => s.text)).toEqual([]);
    expect(lines(lint).filter((s) => PING_ALLOWED.test(s.text) && ping.has(s.line)).map((s) => s.text)).toEqual([]);
  });

  test("the CI grep reports every loader, global-name and createRequire spelling, and no type-only import", () => {
    const run = Bun.spawnSync(["bash", "-e", "-c", ciGrep()], { cwd: dir });
    const out = run.stdout.toString();
    expect(run.exitCode).toBe(1);
    expect(lines(fixture("grep.ts")).length).toBeGreaterThan(50);
    expect(missed(fixture("grep.ts"), reported(out, "src/loaders.ts", false))).toEqual([]);
    expect([...reported(out, "src/types.ts", false)]).toEqual([]);
  });

  test("a NUL byte does not hide a line from the CI grep", () => {
    const repo = scratch("aoc-fence-nul-");
    try {
      mkdirSync(join(repo, "src"));
      writeFileSync(join(repo, "index.ts"), "export {};\n");
      writeFileSync(join(repo, "src/binary.ts"), `\0\n${NUL_HIDDEN}\n\0${NUL_HIDDEN}\n\0createRequire(import.meta.url);\n`);
      const run = Bun.spawnSync(["bash", "-e", "-c", ciGrep()], { cwd: repo });
      expect([...reported(run.stdout.toString(), "src/binary.ts", false)]).toEqual([2, 3, 4]);
      expect(run.exitCode).toBe(1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the CI grep fails when git tracks a node_modules path under src", () => {
    const repo = scratch("aoc-fence-git-");
    try {
      mkdirSync(join(repo, "src/node_modules/left-pad"), { recursive: true });
      writeFileSync(join(repo, "src/node_modules/left-pad/index.js"), "export {};\n");
      writeFileSync(join(repo, "index.ts"), "export {};\n");
      const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args], { cwd: repo }).exitCode).toBe(0);
      git("init", "-q");
      git("add", "-f", "src/node_modules/left-pad/index.js");
      const run = Bun.spawnSync(["bash", "-e", "-c", ciGrep()], { cwd: repo });
      expect(run.stdout.toString()).toContain("src/node_modules/left-pad/index.js");
      expect(run.exitCode).toBe(1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("the repo's own src passes the CI grep", () => {
    const run = Bun.spawnSync(["bash", "-e", "-c", ciGrep()], { cwd: ROOT });
    expect(run.stdout.toString()).toBe("");
    expect(run.exitCode).toBe(0);
  });
});
