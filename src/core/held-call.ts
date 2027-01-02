import { createHash } from "node:crypto";

const ESCAPES: Record<string, string> = { '"': '\\"', "\\": "\\\\", "\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r" };

function asciiString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    out += ESCAPES[s[i]!] ?? (code < 0x20 || code > 0x7e ? `\\u${code.toString(16).padStart(4, "0")}` : s[i]);
  }
  return `${out}"`;
}

export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite number is not valid in canonical JSON");
    return JSON.stringify(value);
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "string") return asciiString(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${asciiString(k)}:${canonicalJson(obj[k])}`)
      .join(",")}}`;
  }
  throw new Error(`unsupported type in canonical JSON: ${typeof value}`);
}

export function heldCallKey(call: { mcp: string; tool: string; arguments: Record<string, unknown> }): string {
  return createHash("sha256").update(canonicalJson([call.mcp, call.tool, call.arguments])).digest("hex").slice(0, 32);
}
