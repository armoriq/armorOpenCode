import { CLIENT } from "./credentials.ts";
import { plugin } from "./edge.ts";

export type CallResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      retryable: boolean;
      retryAfterMs?: number;
      relogin?: boolean;
      // The HTTP status, when the backend answered at all.
      status?: number;
      // A timeout, network error or 5xx: the AC-11 signals that the backend is down.
      unreachable?: boolean;
      // A 401: the key is no longer accepted, which means signed out rather than unreachable.
      unauthorized?: boolean;
      reason: string;
    };

let clientHeaders: Record<string, string> | undefined;

// Monitor-Aware tells the backend this build runs Monitor itself: it gets the real policy and mode, and its
// audit rows keep the would_be verdict they carry.
export function authHeaders(apiKey: string): Record<string, string> {
  return { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}`, "X-API-Key": apiKey, ...(clientHeaders ??= plugin().clientHeaders(CLIENT)), "X-ArmorIQ-Monitor-Aware": "1" };
}
