import { createRequire } from "node:module";
import type * as SdkModule from "@armoriq/sdk";
import * as PluginModule from "@armoriq/sdk/plugin";
import type { Login } from "../types.ts";
import { CLIENT } from "./credentials.ts";

export type Plugin = typeof PluginModule;
export type PluginEdge = PluginModule.PluginEdge;
export type ReadyEdge = Extract<PluginEdge, { kind: "ready" }>;

export function plugin(): Plugin {
  return PluginModule;
}

const require = createRequire(import.meta.url);

export type SdkErrors = Pick<typeof SdkModule, "KeyRejectedError" | "QuotaExceededError" | "ClientOutdatedError">;
let errors: SdkErrors | undefined;

export function sdkErrors(): SdkErrors {
  errors ??= require("@armoriq/sdk") as SdkErrors;
  return errors;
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
