import { createRequire } from "node:module";
import type * as PluginModule from "@armoriq/sdk-next/plugin";
import type { Login } from "../types.ts";
import type { CallResult } from "./backend-audit.ts";
import { CLIENT } from "./credentials.ts";

export type Plugin = typeof PluginModule;
export type PluginEdge = PluginModule.PluginEdge;
export type ReadyEdge = Extract<PluginEdge, { kind: "ready" }>;

const require = createRequire(import.meta.url);
let loaded: Plugin | undefined;

export function plugin(): Plugin {
  loaded ??= require("@armoriq/sdk-next/plugin") as Plugin;
  return loaded;
}

const edges = new Map<string, PluginEdge>();
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const SDK_LOCAL_ORIGIN = "http://127.0.0.1:3000";

function loopbackEndpoints(origin: string): { proxyEndpoint?: string; csrgEndpoint?: string } {
  if (origin === SDK_LOCAL_ORIGIN || process.env.ARMORIQ_PROXY_URL || process.env.ARMORIQ_CSRG_URL) return {};
  try {
    return LOOPBACK.has(new URL(origin).hostname) ? { proxyEndpoint: origin, csrgEndpoint: origin } : {};
  } catch {
    return {};
  }
}

export function edgeFor(login: Login | null): PluginEdge {
  if (!login?.apiKey) return { kind: "signed_out" };
  const key = JSON.stringify([login.backend, login.apiKey]);
  let edge = edges.get(key);
  if (!edge) {
    edge = plugin().createPluginEdge({
      loginOrigin: login.backend,
      apiKey: login.apiKey,
      client: CLIENT,
      monitorAware: true,
      inProcessHook: false,
      ...loopbackEndpoints(login.backend),
    });
    edges.set(key, edge);
  }
  return edge;
}

export function readyEdge(login: Login | null): ReadyEdge | null {
  const edge = edgeFor(login);
  return edge.kind === "ready" ? edge : null;
}

export function legacyResult(outcome: unknown): CallResult<unknown> {
  if (!(outcome instanceof Error)) {
    const status = (outcome as { status?: unknown } | null)?.status;
    return typeof status === "number" && status >= 200 && status < 300
      ? { ok: true, value: undefined }
      : { ok: false, retryable: true, ...(typeof status === "number" ? { status } : {}), reason: `HTTP ${String(status)}` };
  }
  const reason = `${outcome.name}: ${outcome.message}`;
  if (outcome.name === "KeyRejectedError") return { ok: false, retryable: false, unauthorized: true, status: 401, reason };
  if (outcome.name === "EdgeUnavailableError") return { ok: false, retryable: true, unreachable: true, reason };
  return { ok: false, retryable: false, reason };
}
