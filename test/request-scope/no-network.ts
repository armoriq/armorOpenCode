import { appendFileSync } from "node:fs";
import { createRequire } from "node:module";

type Target = { via: string; host: string; port: number | string | null; path?: string; command?: string };
type Fn = (...args: unknown[]) => unknown;
type Mod = Record<string, unknown>;

const require = createRequire(import.meta.url);
const ALLOWED = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const log = process.env.AOC_CONNECT_LOG;
const blocked: string[] = [];

function record(target: Target): void {
  if (log) appendFileSync(log, `${JSON.stringify({ pid: process.pid, ...target })}\n`);
}

function refuse(target: Target): Error {
  blocked.push(`${target.via} ${target.command ?? `${target.host}:${target.port}`}`);
  return Object.assign(new Error(`no-network: ${target.via} to ${target.command ?? `${target.host}:${target.port}`} is blocked`), { code: "ERR_TEST_NETWORK_BLOCKED" });
}

function guard(target: Target): Error | null {
  record(target);
  if (target.path || ALLOWED.has(String(target.host).toLowerCase())) return null;
  return refuse(target);
}

function deny(target: Target): Error {
  record(target);
  return refuse(target);
}

function socketTarget(via: string, args: unknown[]): Target {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first !== null && typeof first === "object" && !(first instanceof URL)) {
    const o = first as { path?: string; host?: string; hostname?: string; port?: number | string };
    return { via, host: o.hostname ?? o.host ?? "localhost", port: o.port ?? null, ...(o.path && !o.host && !o.hostname ? { path: o.path } : {}) };
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) return { via, host: "", port: null, path: first };
  return { via, host: typeof args[1] === "string" ? args[1] : "localhost", port: (first as number | string | undefined) ?? null };
}

function urlTarget(via: string, input: unknown): Target {
  const raw = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
  try {
    const url = new URL(raw);
    const secure = ["https:", "wss:"].includes(url.protocol);
    return { via, host: url.hostname, port: url.port || (secure ? 443 : 80) };
  } catch {
    return { via, host: raw, port: null };
  }
}

function httpTarget(via: string, args: unknown[]): Target {
  const first = args[0];
  if (typeof first === "string" || first instanceof URL) return urlTarget(via, first);
  return socketTarget(via, args);
}

function wrap(mod: Mod, key: string, target: (args: unknown[]) => Target, mode: "throw" | "reject" = "throw"): void {
  const original = mod[key];
  if (typeof original !== "function") return;
  mod[key] = function guarded(this: unknown, ...args: unknown[]) {
    const error = guard(target(args));
    if (error) {
      if (mode === "reject") return Promise.reject(error);
      throw error;
    }
    return (original as Fn).apply(this, args);
  };
}

function forbid(mod: Mod, key: string, target: (args: unknown[]) => Target, mode: "throw" | "reject" = "throw"): void {
  if (typeof mod[key] !== "function") return;
  mod[key] = function forbidden(...args: unknown[]) {
    const error = deny(target(args));
    if (mode === "reject") return Promise.reject(error);
    throw error;
  };
}

const net = require("node:net") as Mod & { Socket: { prototype: Mod } };
wrap(net.Socket.prototype, "connect", (a) => socketTarget("net", a));
for (const key of ["connect", "createConnection"]) wrap(net, key, (a) => socketTarget("net", a));
wrap(require("node:tls") as Mod, "connect", (a) => socketTarget("tls", a));
for (const name of ["http", "https"]) {
  const mod = require(`node:${name}`) as Mod;
  for (const key of ["request", "get"]) wrap(mod, key, (a) => httpTarget(name, a));
}
wrap(require("node:http2") as Mod, "connect", (a) => httpTarget("http2", a));
forbid(require("node:dgram") as Mod, "createSocket", () => ({ via: "dgram", host: "udp", port: null }));

const dns = require("node:dns") as Mod & { promises: Mod };
for (const [mod, mode] of [[dns, "throw"], [dns.promises, "reject"]] as const) {
  for (const key of Object.keys(mod).filter((k) => /^(lookup|resolve|reverse)/.test(k))) {
    wrap(mod, key, (a) => ({ via: `dns.${key}`, host: String(a[0]), port: null }), mode);
  }
}
for (const [name, Resolver, mode] of [["dns.Resolver", dns.Resolver, "throw"], ["dns.promises.Resolver", (dns.promises as { Resolver?: unknown }).Resolver, "reject"]] as const) {
  const proto = (Resolver as { prototype?: Mod } | undefined)?.prototype;
  if (!proto) continue;
  for (const key of Object.getOwnPropertyNames(proto).filter((k) => /^(resolve|reverse)/.test(k))) {
    wrap(proto, key, (a) => ({ via: `${name}.${key}`, host: String(a[0]), port: null }), mode);
  }
}
wrap(Bun.dns as unknown as Mod, "lookup", (a) => ({ via: "Bun.dns.lookup", host: String(a[0]), port: null }), "reject");

const childProcess = require("node:child_process") as Mod;
for (const key of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  forbid(childProcess, key, (a) => ({ via: `child_process.${key}`, host: "", port: null, command: [a[0], ...(Array.isArray(a[1]) ? a[1] : [])].join(" ") }));
}
const commandOf = (a: unknown[]) => {
  const first = a[0] as string[] | { cmd?: string[] };
  return (Array.isArray(first) ? first : (first?.cmd ?? [])).join(" ");
};
const bun = Bun as unknown as Mod;
forbid(bun, "spawn", (a) => ({ via: "Bun.spawn", host: "", port: null, command: commandOf(a) }));
forbid(bun, "spawnSync", (a) => ({ via: "Bun.spawnSync", host: "", port: null, command: commandOf(a) }));
forbid(bun, "$", (a) => ({ via: "Bun.$", host: "", port: null, command: String((a[0] as string[] | undefined)?.join?.("") ?? a[0]) }));
forbid(require("node:worker_threads") as Mod, "Worker", (a) => ({ via: "worker_threads.Worker", host: "", port: null, command: String(a[0]) }));
forbid(globalThis as unknown as Mod, "Worker", (a) => ({ via: "Worker", host: "", port: null, command: String(a[0]) }));
forbid(bun, "udpSocket", () => ({ via: "Bun.udpSocket", host: "udp", port: null }), "reject");
for (const key of ["SQL", "sql", "postgres", "RedisClient", "redis", "S3Client", "s3"]) {
  const original = bun[key];
  if (original === undefined || original === null) continue;
  const use = (what: string) => deny({ via: `Bun.${key}`, host: "", port: null, command: what });
  bun[key] = new Proxy(original as object, {
    get(target, prop) {
      if (typeof prop === "string") throw use(`${key}.${prop}`);
      return Reflect.get(target, prop);
    },
    apply() {
      throw use(`${key}()`);
    },
    construct() {
      throw use(`new ${key}()`);
    },
  });
}
wrap(bun, "connect", (a) => {
  const o = a[0] as { hostname?: string; port?: number; unix?: string };
  return { via: "Bun.connect", host: o.hostname ?? "", port: o.port ?? null, ...(o.unix ? { path: o.unix } : {}) };
}, "reject");

const fetch = globalThis.fetch;
globalThis.fetch = Object.assign(function guardedFetch(input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) {
  const error = guard(urlTarget("fetch", input));
  if (error) return Promise.reject(error);
  return fetch(input, init);
}, fetch);

const globals = globalThis as unknown as Mod;
for (const name of ["WebSocket", "EventSource", "XMLHttpRequest"]) {
  const found = globals[name] as (new (...args: unknown[]) => object) | undefined;
  if (!found) continue;
  const Real = found;
  globals[name] = name === "XMLHttpRequest"
    ? class GuardedXMLHttpRequest extends Real {
      open(...args: unknown[]): unknown {
        const error = guard(urlTarget(name, args[1]));
        if (error) throw error;
        return (Real.prototype as { open: Fn }).open.apply(this, args);
      }
    }
    : class Guarded {
      constructor(...args: unknown[]) {
        const error = guard(urlTarget(name, args[0]));
        if (error) throw error;
        return new Real(...args);
      }
    };
}

const realDateNow = Date.now;
const realPerformanceNow = performance.now.bind(performance);
let clockOffset = 0;
Date.now = () => realDateNow() + clockOffset;
performance.now = () => realPerformanceNow() + clockOffset;

type Timer = { fire: () => void; repeat: boolean; delay: number; site: string };
const timers = new Map<unknown, Timer>();
const firedSites = new Set<string>();
const callSite = () => new Error().stack?.split("\n").slice(1).find((line) => !line.includes(import.meta.path)) ?? "";
const realSetTimeout = globalThis.setTimeout;
const realSetInterval = globalThis.setInterval;
const realClearTimeout = globalThis.clearTimeout;
const realClearInterval = globalThis.clearInterval;
function track(real: Fn, repeat: boolean) {
  return Object.assign(function tracked(callback: unknown, ...rest: unknown[]) {
    if (typeof callback !== "function") return real(callback, ...rest);
    const args = rest.slice(1);
    const handle = real(function fired(this: unknown) {
      if (!repeat) timers.delete(handle);
      return (callback as Fn).apply(this, args);
    }, ...rest);
    timers.set(handle, { fire: () => (callback as Fn)(...args), repeat, delay: Math.max(0, Number(rest[0]) || 0), site: callSite() });
    return handle;
  }, real);
}
function untrack(real: Fn) {
  return function untracked(handle: unknown) {
    timers.delete(handle);
    return real(handle);
  };
}
globalThis.setTimeout = track(realSetTimeout as unknown as Fn, false) as unknown as typeof setTimeout;
globalThis.setInterval = track(realSetInterval as unknown as Fn, true) as unknown as typeof setInterval;
globalThis.clearTimeout = untrack(realClearTimeout as unknown as Fn) as typeof clearTimeout;
globalThis.clearInterval = untrack(realClearInterval as unknown as Fn) as typeof clearInterval;

AbortSignal.timeout = function timeout(ms: number): AbortSignal {
  const controller = new AbortController();
  const handle = globalThis.setTimeout(() => controller.abort(new DOMException("The operation timed out.", "TimeoutError")), ms);
  handle.unref?.();
  return controller.signal;
};

type Wait = { ref?: boolean; signal?: AbortSignal };
function sleep(ms: unknown, value?: unknown, options: Wait = {}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) return reject(options.signal.reason);
    const handle = globalThis.setTimeout(() => resolve(value), Number(ms) || 0);
    if (options.ref === false) handle.unref?.();
    options.signal?.addEventListener("abort", () => {
      globalThis.clearTimeout(handle);
      reject(options.signal!.reason);
    }, { once: true });
  });
}
const timersPromises = require("node:timers/promises") as Mod;
timersPromises.setTimeout = sleep;
timersPromises.setInterval = async function* every(ms: unknown, value?: unknown, options: Wait = {}) {
  for (;;) yield await sleep(ms, value, options);
};
(Bun as unknown as Mod).sleep = (ms: unknown) => sleep(ms instanceof Date ? ms.getTime() - Date.now() : ms);

let fired = 0;
globals[Symbol.for("aoc.fireTimers") as unknown as string] = async (cap: number, settleMs: number) => {
  for (let rounds = 0; ; rounds++) {
    const due = Array.from(timers).filter(([, timer]) => !firedSites.has(timer.site));
    if (due.length === 0) return { fired, rounds };
    if (rounds === cap) throw new Error(`no-network: timers kept scheduling new timers after ${cap} rounds`);
    for (const [handle, timer] of due) {
      if (!timers.has(handle)) continue;
      firedSites.add(timer.site);
      if (!timer.repeat) {
        timers.delete(handle);
        realClearTimeout(handle as Parameters<typeof clearTimeout>[0]);
      }
      clockOffset += timer.delay;
      fired++;
      try {
        timer.fire();
      } catch {
        continue;
      }
    }
    await new Promise((resolve) => realSetTimeout(resolve, settleMs));
  }
};

process.on("exit", () => {
  if (blocked.length === 0) return;
  process.stderr.write(`no-network: blocked ${[...new Set(blocked)].join(", ")}\n`);
  process.exitCode = 1;
});
