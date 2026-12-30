#!/usr/bin/env bash
set -euo pipefail

# ArmorOpenCode installer for OpenCode.
#
# Usage:
#   curl -fsSL <url>/install_armoropencode.sh | bash
#   bash install_armoropencode.sh [--uninstall [--purge]]
#
# Clones github.com/armoriq/armorOpenCode into ~/.armoriq/armoropencode/plugin,
# installs its runtime dependencies, and adds that directory to the plugin
# array of the global OpenCode config (~/.config/opencode/opencode.json or
# .jsonc). Comments and every other key are preserved, and re-running updates
# the checkout and its dependencies. Then signs in with the ArmorIQ CLI unless a login for
# the armoropencode product on the chosen backend already exists.
#
# OpenCode 1 (>= 1.18) and OpenCode 2 both load that one "plugin" entry. When
# OpenCode 2 is installed, the installer starts a private OpenCode 2 server to
# confirm it loads the plugin. Re-run it after `opencode upgrade --major`.
#
# Flags:
#   --uninstall   remove the ArmorOpenCode plugin entry (keeps the login)
#   --purge       with --uninstall, also delete ~/.armoriq/armoropencode
#   --force-login sign in again even when a login exists
#   --skip-login  install without signing in (also ARMOROPENCODE_SKIP_LOGIN=1)
#
# Without a login, or when sign-in is declined or fails, the plugin is still
# installed and runs in monitor mode: tool calls run and are recorded, nothing
# is blocked. Signing in later switches new sessions to enforcement.
#
# Environment:
#   ARMORIQ_BACKEND_URL      backend (default: the installed entry's backendUrl,
#                            else https://api.armoriq.ai; staging is
#                            https://staging-api.armoriq.ai)
#   ARMOROPENCODE_GIT_REF    branch or tag to install (default the newest
#                            v<version> release tag, else main). The plugin
#                            updates itself: a release tag install moves to
#                            newer release tags, a branch install (the dev
#                            channel installs dev) follows that branch.
#   ARMOROPENCODE_NO_AUTO_UPDATE  1 turns the plugin's self-update off
#   ARMOROPENCODE_REPO_URL   git source (default the public GitHub repo)
#   ARMORIQ_USAGE_PING_DISABLED  1, true or yes disables the anonymous daily ping
#   DO_NOT_TRACK                 1 or true disables the anonymous daily ping
#   ARMORIQ_SIGNIN_REMINDER_DISABLED  1, true or yes hides the daily sign in reminder

PACKAGE="@armoriq/armoropencode"
PRODUCT="armoropencode"
SDK_SPEC="@armoriq/sdk-dev@^1.3.0"
MIN_OPENCODE_MINOR=18
DEFAULT_BACKEND="https://api.armoriq.ai"

BACKEND="${ARMORIQ_BACKEND_URL:-}"
REPO_URL="${ARMOROPENCODE_REPO_URL:-https://github.com/armoriq/armorOpenCode.git}"
GIT_REF="${ARMOROPENCODE_GIT_REF:-}"
CONFIG_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/opencode"
CONFIG_NAMES=(opencode.jsonc opencode.json config.json)
CREDENTIALS="${HOME}/.armoriq/credentials.json"
DATA_DIR="${HOME}/.armoriq/armoropencode"
PLUGIN_DIR="${DATA_DIR}/plugin"

if [[ -t 1 ]]; then
  R=$'\033[1;31m' G=$'\033[32m' Y=$'\033[33m' B=$'\033[1m' D=$'\033[0;90m' N=$'\033[0m'
else
  R="" G="" Y="" B="" D="" N=""
fi
ok()      { printf "%s[ok]%s %s\n" "${G}" "${N}" "$*"; }
warn()    { printf "%s[warn]%s %s\n" "${Y}" "${N}" "$*" >&2; }
err()     { printf "%s[error]%s %s\n" "${R}" "${N}" "$*" >&2; }
info()    { printf "%s-%s %s\n" "${D}" "${N}" "$*"; }
section() { printf "\n%s%s%s\n" "${B}" "$*" "${N}"; }

# Brand cyan, matching the ArmorClaude and ArmorCodex installers.
C=$'\033[38;2;0;229;204m'
[[ -z "${B}" ]] && C=""

# Printed unconditionally, as the ArmorClaude and ArmorCodex installers do.
# A width check looked safer but is unworkable: COLUMNS is unset in the
# non-interactive shell `curl | bash` creates and tput fails there, so every
# piped install resolved to 80 and never showed the wordmark.
banner() {
  local art
  art=$(cat <<'ART'
   █████╗ ██████╗ ███╗   ███╗ ██████╗ ██████╗  ██████╗ ██████╗ ███████╗███╗   ██╗ ██████╗ ██████╗ ██████╗ ███████╗
  ██╔══██╗██╔══██╗████╗ ████║██╔═══██╗██╔══██╗██╔═══██╗██╔══██╗██╔════╝████╗  ██║██╔════╝██╔═══██╗██╔══██╗██╔════╝
  ███████║██████╔╝██╔████╔██║██║   ██║██████╔╝██║   ██║██████╔╝█████╗  ██╔██╗ ██║██║     ██║   ██║██║  ██║█████╗
  ██╔══██║██╔══██╗██║╚██╔╝██║██║   ██║██╔══██╗██║   ██║██╔═══╝ ██╔══╝  ██║╚██╗██║██║     ██║   ██║██║  ██║██╔══╝
  ██║  ██║██║  ██║██║ ╚═╝ ██║╚██████╔╝██║  ██║╚██████╔╝██║     ███████╗██║ ╚████║╚██████╗╚██████╔╝██████╔╝███████╗
  ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝     ╚═╝ ╚═════╝ ╚═╝  ╚═╝ ╚═════╝ ╚═╝     ╚══════╝╚═╝  ╚═══╝ ╚═════╝ ╚═════╝ ╚═════╝ ╚══════╝
ART
)
  printf "\n%s%s%s%s\n" "${C}" "${B}" "${art}" "${N}"
  printf "%s  Intent capture, tool policies and audit logging%s\n" "${D}" "${N}"
}
die()     { err "$*"; printf "\n%sArmorOpenCode was NOT installed.%s\n" "${R}" "${N}" >&2; exit 1; }

pwd >/dev/null 2>&1 || cd "${HOME:-/}"

DO_UNINSTALL=0
PURGE=0
FORCE_LOGIN=0
SKIP_LOGIN=0
case "${ARMOROPENCODE_SKIP_LOGIN:-}" in 1|true|yes) SKIP_LOGIN=1 ;; esac
SIGNED_IN=0
for arg in "$@"; do
  case "${arg}" in
    --uninstall) DO_UNINSTALL=1 ;;
    --purge) PURGE=1 ;;
    --force-login) FORCE_LOGIN=1 ;;
    --skip-login) SKIP_LOGIN=1 ;;
    -h|--help) sed -n '4,/^PACKAGE=/p' "${BASH_SOURCE[0]:-$0}" 2>/dev/null | sed '$d' || true; exit 0 ;;
    *) err "unknown argument: ${arg}"; exit 2 ;;
  esac
done

WORK="$(mktemp -d "${TMPDIR:-/tmp}/armoropencode.XXXXXX")"
trap 'rm -rf "${WORK}"' EXIT

# >>> config-editor (keep identical in install_armoropencode.sh and uninstall_armoropencode.sh)
write_config_editor() {
  cat > "${WORK}/config-editor.mjs" <<'JS'
import { accessSync, chmodSync, constants, existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const [mode, file, pkg, spec, optionsJson] = process.argv.slice(2);

function tokenize(src) {
  const tokens = [];
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "/" && src[i + 1] === "/") { while (i < src.length && src[i] !== "\n") i++; continue; }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0) throw new Error("unterminated comment");
      i = end + 2;
      continue;
    }
    if ("{}[]:,".includes(c)) { tokens.push({ t: c, s: i, e: i + 1 }); i++; continue; }
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      if (j >= src.length) throw new Error("unterminated string");
      tokens.push({ t: "str", s: i, e: j + 1, v: JSON.parse(src.slice(i, j + 1)) });
      i = j + 1;
      continue;
    }
    const m = /^(-?\d[\d.eE+-]*|true|false|null)/.exec(src.slice(i));
    if (!m) throw new Error(`unexpected character at offset ${i}`);
    tokens.push({ t: "lit", s: i, e: i + m[0].length });
    i += m[0].length;
  }
  return tokens;
}

function parse(src) {
  const tokens = tokenize(src);
  let k = 0;
  const peek = () => tokens[k];
  const take = (t) => {
    const tok = tokens[k];
    if (!tok || (t && tok.t !== t)) throw new Error(`expected ${t} at offset ${tok ? tok.s : src.length}`);
    k++;
    return tok;
  };
  function value() {
    const tok = peek();
    if (!tok) throw new Error("unexpected end of input");
    if (tok.t === "{") {
      take("{");
      const props = [];
      while (peek() && peek().t !== "}") {
        const key = take("str");
        take(":");
        const v = value();
        props.push({ key: key.v, s: key.s, e: v.e, value: v });
        if (peek() && peek().t === ",") take(",");
        else break;
      }
      const close = take("}");
      return { type: "object", s: tok.s, e: close.e, props };
    }
    if (tok.t === "[") {
      take("[");
      const items = [];
      while (peek() && peek().t !== "]") {
        items.push(value());
        if (peek() && peek().t === ",") take(",");
        else break;
      }
      const close = take("]");
      return { type: "array", s: tok.s, e: close.e, items };
    }
    if (tok.t === "str") { take(); return { type: "string", s: tok.s, e: tok.e, v: tok.v }; }
    if (tok.t === "lit") { take(); return { type: "literal", s: tok.s, e: tok.e }; }
    throw new Error(`unexpected ${tok.t} at offset ${tok.s}`);
  }
  const root = value();
  if (k !== tokens.length) throw new Error(`trailing content at offset ${tokens[k].s}`);
  if (root.type !== "object") throw new Error("top level must be an object");
  return root;
}

function packageOf(entry) {
  if (/^(file:\/\/|\/)/.test(entry) && /[\\/]armoropencode[\\/]plugin[\\/]?$/.test(entry)) return "@armoriq/armoropencode";
  const at = entry.indexOf("@", entry.startsWith("@") ? 1 : 0);
  return at < 0 ? entry : entry.slice(0, at);
}

// OpenCode 2 also reads "plugins", whose entries may be {"package": spec, "options": {...}}.
// The installer only writes the "plugin" tuple: OpenCode 1 skips our server hook when only "plugins" names us.
const KEYS = ["plugin", "plugins"];

function objectProp(node, key) {
  return node.type === "object" ? node.props.find((p) => p.key === key)?.value : undefined;
}

function entrySpec(node) {
  if (node.type === "string") return node.v;
  if (node.type === "array" && node.items[0]?.type === "string") return node.items[0].v;
  const pkgNode = objectProp(node, "package");
  return pkgNode?.type === "string" ? pkgNode.v : null;
}

function pluginArray(root, key = "plugin") {
  const props = root.props.filter((p) => p.key === key);
  if (props.length > 1) throw new Error(`"${key}" is declared more than once`);
  if (props.length === 0) return { prop: null, arr: null };
  if (props[0].value.type !== "array") throw new Error(`"${key}" must be an array`);
  return { prop: props[0], arr: props[0].value };
}

const isBlank = (text) => text.trim() === "";
const splice = (src, s, e, text = "") => src.slice(0, s) + text + src.slice(e);

function indentBefore(src, offset) {
  const lineStart = src.lastIndexOf("\n", offset - 1) + 1;
  return src.slice(lineStart, offset).match(/^[ \t]*/)[0];
}

function appendMember(src, open, close, members, text) {
  if (members.length === 0) {
    if (!isBlank(src.slice(open + 1, close - 1))) return splice(src, close - 1, close - 1, text);
    return splice(src, open + 1, close - 1, src[open] === "{" ? `\n  ${text}\n` : text);
  }
  const last = members[members.length - 1];
  const multiline = src.slice(open, members[0].s).includes("\n");
  const sep = multiline ? `,\n${indentBefore(src, members[0].s)}` : ", ";
  return splice(src, last.e, last.e, sep + text);
}

function removeMember(src, members, index, open, close) {
  const node = members[index];
  if (index > 0) {
    const prev = members[index - 1];
    const gap = src.slice(prev.e, node.s);
    if (/^\s*,\s*$/.test(gap)) return splice(src, prev.e, node.e);
    const comma = prev.e + tokenize(gap)[0].s;
    return splice(splice(src, node.s, node.e), comma, comma + 1);
  }
  if (members.length > 1) {
    const next = members[1];
    const gap = src.slice(node.e, next.s);
    if (/^\s*,\s*$/.test(gap)) return splice(src, node.s, next.s);
    const comma = node.e + tokenize(gap)[0].s;
    const lineStart = src.lastIndexOf("\n", node.s - 1) + 1;
    const lineEnd = src.indexOf("\n", comma);
    if (isBlank(src.slice(lineStart, node.s)) && lineEnd >= 0 && lineEnd < next.s) {
      return splice(src, lineStart, lineEnd + 1);
    }
    const tail = /^[ \t]*/.exec(src.slice(comma + 1))[0].length;
    return splice(splice(src, comma, comma + 1 + tail), node.s, node.e);
  }
  const after = src.slice(node.e, close - 1);
  const trailing = /^\s*,/.exec(after);
  if (isBlank(src.slice(open + 1, node.s)) && isBlank(after.replace(/^\s*,/, ""))) {
    return splice(src, open + 1, close - 1);
  }
  return splice(src, node.s, node.e + (trailing ? trailing[0].length : 0));
}

function ours(arr) {
  return arr ? arr.items.map((node, i) => ({ node, i })).filter(({ node }) => {
    const s = entrySpec(node);
    return s !== null && packageOf(s) === pkg;
  }) : [];
}

function render(desiredSpec, options) {
  return options && Object.keys(options).length > 0
    ? `[${JSON.stringify(desiredSpec)}, ${JSON.stringify(options)}]`
    : JSON.stringify(desiredSpec);
}

function sameEntry(src, node, text) {
  return src.slice(node.s, node.e).replace(/\s+/g, "") === text.replace(/\s+/g, "");
}

function toValue(src, node) {
  if (node.type === "object") return Object.fromEntries(node.props.map((p) => [p.key, toValue(src, p.value)]));
  if (node.type === "array") return node.items.map((item) => toValue(src, item));
  if (node.type === "string") return node.v;
  return JSON.parse(src.slice(node.s, node.e));
}

function entryOptions(src, node) {
  const opts = node.type === "array" ? node.items[1] : objectProp(node, "options");
  return opts?.type === "object" ? toValue(src, opts) : null;
}

function oursIn(src, key) {
  return ours(pluginArray(parse(src), key).arr);
}

function removeFrom(src, key) {
  let removed = 0;
  for (;;) {
    const { arr } = pluginArray(parse(src), key);
    const found = ours(arr);
    if (found.length === 0) break;
    src = removeMember(src, arr.items, found[found.length - 1].i, arr.s, arr.e);
    removed++;
  }
  if (removed > 0) {
    const root = parse(src);
    const { prop, arr } = pluginArray(root, key);
    if (arr && arr.items.length === 0 && isBlank(src.slice(arr.s + 1, arr.e - 1))) {
      src = removeMember(src, root.props, root.props.indexOf(prop), root.s, root.e);
    }
  }
  return { src, removed };
}

function add(src) {
  const original = src;
  const fromV2 = oursIn(src, "plugins");
  const stale = removeFrom(src, "plugins");
  src = stale.src;
  let root = parse(src);
  let { arr } = pluginArray(root);
  let found = ours(arr);
  const existing = found.length > 0 ? entryOptions(src, found[0].node)
    : fromV2.length > 0 ? entryOptions(original, fromV2[0].node) : null;
  const text = render(spec, { ...existing, ...(optionsJson ? JSON.parse(optionsJson) : null) });
  if (found.length === 1 && sameEntry(src, found[0].node, text)) return { src, status: stale.removed > 0 ? "updated" : "present" };
  let status = "added";
  if (found.length > 0) {
    status = "updated";
    for (let n = found.length - 1; n >= 1; n--) {
      src = removeMember(src, arr.items, found[n].i, arr.s, arr.e);
      ({ arr } = pluginArray(parse(src)));
    }
    found = ours(arr);
    src = splice(src, found[0].node.s, found[0].node.e, text);
  } else if (arr) {
    src = appendMember(src, arr.s, arr.e, arr.items, text);
  } else {
    src = appendMember(src, root.s, root.e, root.props, `"plugin": [${text}]`);
  }
  return { src, status };
}

function remove(src) {
  let removed = 0;
  for (const key of KEYS) {
    const result = removeFrom(src, key);
    src = result.src;
    removed += result.removed;
  }
  return { src, status: removed > 0 ? "removed" : "absent" };
}

function save(path, text) {
  const target = existsSync(path) ? realpathSync(path) : path;
  if (existsSync(target)) {
    try { accessSync(target, constants.W_OK); } catch { throw new Error("is read-only, refusing to edit it"); }
  }
  const tmp = join(dirname(target), `.${basename(target)}.armoropencode-${process.pid}`);
  writeFileSync(tmp, text, { flag: "wx" });
  try {
    if (existsSync(target)) chmodSync(tmp, statSync(target).mode & 0o7777);
    parse(readFileSync(tmp, "utf8"));
    renameSync(tmp, target);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

try {
  const exists = existsSync(file);
  const src = exists ? readFileSync(file, "utf8") : null;
  if (mode === "validate") {
    if (src !== null) for (const key of KEYS) pluginArray(parse(src), key);
    process.stdout.write("valid");
  } else if (mode === "others") {
    const arr = src === null ? null : pluginArray(parse(src)).arr;
    process.stdout.write(String(arr ? arr.items.length - ours(arr).length : 0));
  } else if (mode === "count") {
    process.stdout.write(String(src === null ? 0 : KEYS.reduce((n, key) => n + oursIn(src, key).length, 0)));
  } else if (mode === "backend") {
    const found = src === null ? [] : KEYS.flatMap((key) => oursIn(src, key));
    const opts = found.length > 0 ? entryOptions(src, found[0].node) : null;
    process.stdout.write(typeof opts?.backendUrl === "string" ? opts.backendUrl : "");
  } else if (mode === "expect") {
    const found = src === null ? [] : ours(pluginArray(parse(src)).arr);
    const want = JSON.parse(optionsJson || "{}");
    const opts = found.length === 1 ? entryOptions(src, found[0].node) ?? {} : {};
    const match = found.length === 1 && entrySpec(found[0].node) === spec && oursIn(src, "plugins").length === 0
      && Object.entries(want).every(([k, v]) => JSON.stringify(opts[k]) === JSON.stringify(v));
    if (!match) {
      const seen = found.map(({ node }) => src.slice(node.s, node.e)).join(", ") || "none";
      throw new Error(`expected exactly one ${spec} entry with ${JSON.stringify(want)}, found: ${seen}`);
    }
    process.stdout.write("ok");
  } else if (mode === "add") {
    if (src === null) {
      const options = optionsJson ? JSON.parse(optionsJson) : null;
      save(file, `{\n  "$schema": "https://opencode.ai/config.json",\n  "plugin": [${render(spec, options)}]\n}\n`);
      process.stdout.write("created");
    } else {
      const result = add(src);
      if (result.status !== "present") save(file, result.src);
      process.stdout.write(result.status);
    }
  } else if (mode === "remove") {
    if (src === null) { process.stdout.write("absent"); }
    else {
      const result = remove(src);
      if (result.status === "removed") save(file, result.src);
      process.stdout.write(result.status);
    }
  } else {
    throw new Error(`unknown mode ${mode}`);
  }
} catch (error) {
  console.error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
JS
}
# <<< config-editor

JS_RUNTIME=""
find_js_runtime() {
  if command -v node >/dev/null 2>&1; then JS_RUNTIME="node"
  elif command -v bun >/dev/null 2>&1; then JS_RUNTIME="bun"
  elif [[ -x "${HOME}/.bun/bin/bun" ]]; then JS_RUNTIME="${HOME}/.bun/bin/bun"
  else return 1
  fi
}

editor() {
  "${JS_RUNTIME}" "${WORK}/config-editor.mjs" "$@"
}

existing_configs() {
  local name
  for name in "${CONFIG_NAMES[@]}"; do
    [[ -f "${CONFIG_DIR}/${name}" ]] && printf '%s\n' "${CONFIG_DIR}/${name}"
  done
  return 0
}

# OpenCode 2 does not read config.json, so with OpenCode 2 present the entry goes to opencode.json(c).
target_config() {
  local file
  while IFS= read -r file; do
    [[ -n "${V2_BIN}" && "${file##*/}" == "config.json" ]] && continue
    printf '%s' "${file}"
    return 0
  done < <(existing_configs)
  printf '%s' "${CONFIG_DIR}/opencode.json"
}

# OpenCode 1 does not merge "plugin" lists across config files: a new opencode.json holding only our
# entry would hide the plugins listed in config.json, which OpenCode 2 cannot read.
check_config_json() {
  [[ -n "${V2_BIN}" && -f "${CONFIG_DIR}/config.json" ]] || return 0
  [[ -f "$(target_config)" ]] && return 0
  [[ "$(editor others "${CONFIG_DIR}/config.json" "${PACKAGE}")" == "0" ]] && return 0
  die "OpenCode 2 does not read ${CONFIG_DIR}/config.json, and moving the ArmorOpenCode entry out of it would stop OpenCode 1 loading its other plugins. Rename it to opencode.json (OpenCode 1 reads that name too) and re-run."
}

backup_configs() {
  local name
  mkdir -p "${WORK}/config-backup"
  for name in "${CONFIG_NAMES[@]}"; do
    [[ -f "${CONFIG_DIR}/${name}" ]] && cp "${CONFIG_DIR}/${name}" "${WORK}/config-backup/${name}"
  done
  return 0
}

restore_configs() {
  local name
  for name in "${CONFIG_NAMES[@]}"; do
    if [[ -f "${WORK}/config-backup/${name}" ]]; then cp "${WORK}/config-backup/${name}" "${CONFIG_DIR}/${name}"
    else rm -f "${CONFIG_DIR}/${name}"
    fi
  done
}

uninstall() {
  section "Uninstalling ArmorOpenCode"
  find_js_runtime || die "node or bun is required to edit the OpenCode config"
  write_config_editor
  local file status failed=0
  while IFS= read -r file; do
    [[ -n "${file}" ]] || continue
    if status="$(editor remove "${file}" "${PACKAGE}")"; then
      [[ "${status}" == "removed" ]] && ok "removed ${PACKAGE} from ${file}"
    else
      err "could not edit ${file}; it was left unchanged"
      failed=1
    fi
  done < <(existing_configs)
  if [[ "${PURGE}" -eq 1 && -d "${DATA_DIR}" ]]; then
    rm -rf "${DATA_DIR}"
    ok "deleted ${DATA_DIR}"
  elif [[ -d "${DATA_DIR}/plugin" ]]; then
    rm -rf "${DATA_DIR}/plugin"
    ok "deleted the plugin code in ${DATA_DIR}/plugin"
  fi
  [[ "${failed}" -eq 0 ]] || { err "uninstall incomplete"; exit 1; }
  ok "ArmorOpenCode uninstalled. Your ArmorIQ login was kept."
  info "to sign out: npx -y ${SDK_SPEC} logout --profile ${PRODUCT}@<backend host>"
}

# ---------------------------------------------------------------------------

V1_BIN="" V1_VERSION="" V2_BIN="" V2_VERSION="" V2_SKIPPED=0

# OpenCode 2 ships an opencode2 alias, and npm or curl installs of each major can sit side by side.
opencode_candidates() {
  local name
  for name in opencode opencode2; do command -v "${name}" 2>/dev/null || true; done
  for name in opencode opencode2; do
    [[ -x "${HOME}/.opencode/bin/${name}" ]] && printf '%s\n' "${HOME}/.opencode/bin/${name}"
  done
  return 0
}

detect_opencode() {
  local bin raw major minor seen=0 unsupported="" unsupported_bin="" unreadable=""
  while IFS= read -r bin; do
    [[ -n "${bin}" ]] || continue
    seen=1
    raw="$("${bin}" --version 2>/dev/null </dev/null | head -1 | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+' | head -1 || true)"
    if [[ -z "${raw}" ]]; then unreadable="${bin}"; continue; fi
    major="${raw%%.*}"
    minor="${raw#*.}"; minor="${minor%%.*}"
    if [[ "${major}" -eq 1 && "${minor}" -ge "${MIN_OPENCODE_MINOR}" ]]; then
      [[ -n "${V1_BIN}" ]] || { V1_BIN="${bin}"; V1_VERSION="${raw}"; }
    elif [[ "${major}" -eq 2 ]]; then
      [[ -n "${V2_BIN}" ]] || { V2_BIN="${bin}"; V2_VERSION="${raw}"; }
    elif [[ -z "${unsupported}" ]]; then
      unsupported="${raw}"
      unsupported_bin="${bin}"
    fi
  done < <(opencode_candidates)
  [[ "${seen}" -eq 1 ]] || die "opencode was not found on PATH or in ~/.opencode/bin. Install it from https://opencode.ai/docs/#install"
  if [[ -z "${V1_BIN}" && -z "${V2_BIN}" ]]; then
    [[ -n "${unsupported}" ]] || die "could not read the OpenCode version from ${unreadable} --version"
    die "OpenCode >= 1.${MIN_OPENCODE_MINOR} is required (found ${unsupported}). Update with: opencode upgrade"
  fi
  [[ -n "${unsupported}" ]] && warn "OpenCode ${unsupported} at ${unsupported_bin} is not supported and will not be guarded"
  [[ -n "${unreadable}" ]] && warn "could not read the OpenCode version from ${unreadable} --version; it will not be guarded"
  [[ -n "${V1_BIN}" ]] && ok "OpenCode ${V1_VERSION} at ${V1_BIN}"
  [[ -n "${V2_BIN}" ]] && ok "OpenCode ${V2_VERSION} at ${V2_BIN}"
  return 0
}

# OpenCode 2 loads a local plugin directory only through index.{ts,js,mjs} at its root.
check_v2_entry() {
  [[ -n "${V2_BIN}" ]] || return 0
  local name
  for name in index.ts index.js index.mjs; do
    [[ -f "${PLUGIN_DIR}/${name}" ]] && return 0
  done
  local msg="ArmorOpenCode ${GIT_REF} has no OpenCode 2 entry (no index.ts at the root of ${PLUGIN_DIR}), so OpenCode ${V2_VERSION} would skip it"
  [[ -n "${V1_BIN}" ]] || die "${msg}"
  warn "${msg}. Only OpenCode ${V1_VERSION} will be guarded."
  V2_SKIPPED=1
}

write_v2_probe() {
  cat > "${WORK}/v2-probe.mjs" <<'JS'
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";

// Exit 0: OpenCode 2 loaded the plugin. 1: it did not (reason on stdout). 2: the check could not run.
const [bin, pluginDir, cwd, dataDir] = process.argv.slice(2);
const dirs = [pluginDir, realpathSync(pluginDir)].map((d) => d.replace(/\/+$/, ""));
// A load check must not leave a mark: without the opt-out the plugin would run its daily update check here.
const env = { ...process.env, XDG_DATA_HOME: `${dataDir}/data`, XDG_STATE_HOME: `${dataDir}/state`, ARMOROPENCODE_NO_AUTO_UPDATE: "1" };
// With these set, serve does not print the password it expects.
delete env.OPENCODE_SERVER_PASSWORD;
delete env.OPENCODE_SERVER_USERNAME;
const child = spawn(bin, ["serve", "--hostname", "127.0.0.1", "--port", "0"], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
child.stdout.on("data", (d) => { log += d; });
child.stderr.on("data", (d) => { log += d; });

function done(code, message) {
  try { process.kill(-child.pid, "SIGTERM"); } catch {}
  process.stdout.write(message);
  process.exit(code);
}
child.on("error", (error) => done(2, `could not start ${bin} serve: ${error.message}`));
// The server has its own process group, so Ctrl-C does not reach it.
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.once(sig, () => {
    try { process.kill(-child.pid, "SIGTERM"); } catch {}
    process.kill(process.pid, sig);
  });
}
child.on("exit", (code) => done(2, `${bin} serve exited with ${code}: ${log.trim().split("\n").slice(-3).join(" ")}`));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deadline = Date.now() + 60_000;
let url, password;
while (!url || !password) {
  if (Date.now() > deadline) done(2, `${bin} serve did not report its address`);
  url = /listening on (http:\/\/[^\s]+)/.exec(log)?.[1];
  password = /server password (\S+)/.exec(log)?.[1];
  await sleep(200);
}
const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
const isOurs = (p) => typeof p === "string" && dirs.some((d) => p === d || p.startsWith(`${d}/`));
let bootedAt = 0;
while (Date.now() < deadline) {
  let list = [];
  try {
    const res = await fetch(`${url}/api/plugin?directory=${encodeURIComponent(cwd)}`, { headers: { authorization: auth } });
    if (res.ok) list = (await res.json()).data ?? [];
  } catch {}
  const mine = list.find((p) => isOurs(p.source?.path));
  if (mine?.state?.status === "active") done(0, `active (${mine.source.path})`);
  if (mine?.state?.status === "failed") done(1, mine.state.error ?? "failed to load");
  if (list.length > 0 && !bootedAt) bootedAt = Date.now();
  if (bootedAt && Date.now() - bootedAt > 5_000) done(1, "not in the plugins OpenCode 2 loaded");
  await sleep(500);
}
done(2, "timed out waiting for OpenCode 2 to load its plugins");
JS
}

# Starts a private OpenCode 2 server (own port, throwaway data dir, the user's config) and asks it
# whether our entry loaded, so a config OpenCode 2 would skip is caught here rather than in a session.
verify_v2_loads() {
  local result rc=0
  write_v2_probe
  mkdir -p "${WORK}/v2-location" "${WORK}/v2-data"
  result="$("${JS_RUNTIME}" "${WORK}/v2-probe.mjs" "${V2_BIN}" "${PLUGIN_DIR}" "${WORK}/v2-location" "${WORK}/v2-data")" || rc=$?
  [[ "${rc}" -le 128 ]] || exit "${rc}"
  case "${rc}" in
    0) ok "OpenCode ${V2_VERSION} loads ArmorOpenCode: ${result}" ;;
    1)
      if [[ -n "${V1_BIN}" ]]; then
        warn "OpenCode ${V2_VERSION} does not load ArmorOpenCode: ${result}. Only OpenCode ${V1_VERSION} will be guarded."
        V2_SKIPPED=1
      else
        restore_configs
        die "OpenCode ${V2_VERSION} does not load ArmorOpenCode: ${result}. The OpenCode config was restored."
      fi
      ;;
    *) warn "could not confirm that OpenCode ${V2_VERSION} loads ArmorOpenCode (${result}). Start OpenCode 2 and check its log for armoropencode." ;;
  esac
}

# Profile names use the URL host exactly as the SDK computes it: lowercased,
# default port dropped.
normalize_backend() {
  local origin
  origin="$("${JS_RUNTIME}" -e '
    const u = new URL(process.argv[1]);
    const bare = /^https?:$/.test(u.protocol) && !u.username && !u.password && u.pathname === "/" && !u.search && !u.hash;
    if (!bare) process.exit(1);
    console.log(`${u.origin}\n${u.host}`);
  ' "${BACKEND}" 2>/dev/null)" || die "ARMORIQ_BACKEND_URL must be an http(s) origin such as ${DEFAULT_BACKEND}, got ${BACKEND}"
  BACKEND="${origin%%$'\n'*}"
  BACKEND_HOST="${origin#*$'\n'}"
}

backend_host() {
  printf '%s' "${BACKEND_HOST}"
}

# Matches the staging host whichever way it is spelled: the CLI constant said
# `.io` where everything else says `.ai`, and both spellings exist in real
# config files on machines that installed before that was corrected.
is_staging_backend() {
  case "$1" in
    *staging-api.armoriq.ai*|*staging-api.armoriq.io*|*dev.armoriq.io*) return 0 ;;
    *) return 1 ;;
  esac
}

choose_backend() {
  local file found=""
  if [[ -z "${BACKEND}" ]]; then
    while IFS= read -r file; do
      [[ -n "${file}" && -z "${found}" ]] || continue
      found="$(editor backend "${file}" "${PACKAGE}")" || found=""
    done < <(existing_configs)
    BACKEND="${found:-${DEFAULT_BACKEND}}"
    # Reached only when nothing names a backend, which is the stable install:
    # the dev wrapper exports ARMORIQ_BACKEND_URL. Carrying a staging backend
    # over from an earlier dev install leaves the plugin reporting to staging
    # while tools.armoriq.ai reads production, so the sessions upload fine and
    # the dashboard stays empty with nothing said about it.
    if [[ -n "${found}" ]] && is_staging_backend "${found}"; then
      BACKEND="${DEFAULT_BACKEND}"
      warn "switched this install from staging (${found}) to production (${DEFAULT_BACKEND}), which the ArmorIQ console reads"
      info "to stay on staging, run the dev installer instead: curl -fsSL https://armoriq.ai/install_armoropencode_dev.sh | bash"
    elif [[ -n "${found}" ]]; then
      info "keeping the installed backend ${found} (set ARMORIQ_BACKEND_URL to change it)"
    fi
  fi
  normalize_backend
}

latest_release_tag() {
  local tags
  tags="$(git ls-remote --tags --refs "${REPO_URL}" 'v*')" || die "could not list the releases of ${REPO_URL}"
  printf '%s\n' "${tags}" \
    | sed -n 's|.*refs/tags/\(v[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)$|\1|p' \
    | sort -t. -k1.2,1n -k2,2n -k3,3n \
    | tail -1
}

fetch_source() {
  command -v git >/dev/null 2>&1 || die "git is required to download ArmorOpenCode"
  if [[ -z "${GIT_REF}" ]]; then
    GIT_REF="$(latest_release_tag)"
    GIT_REF="${GIT_REF:-main}"
  fi
  mkdir -p "${DATA_DIR}"
  # A build the plugin staged for itself is superseded by whatever this run installs, and the
  # next start checks again at once, since this run may have switched between release and dev.
  rm -rf "${DATA_DIR}/plugin.staged" "${DATA_DIR}/plugin.staged.json" "${DATA_DIR}/update-check.json"
  if [[ -d "${PLUGIN_DIR}/.git" ]]; then
    info "updating ${PLUGIN_DIR} to ${GIT_REF}"
    git -C "${PLUGIN_DIR}" remote set-url origin "${REPO_URL}"
    # The plugin updates itself by what the checkout sits on: a release tag follows newer release
    # tags, a branch follows that branch. A detached checkout of a branch would follow nothing.
    if git ls-remote --exit-code --tags "${REPO_URL}" "refs/tags/${GIT_REF}" >/dev/null 2>&1; then
      git -C "${PLUGIN_DIR}" fetch --quiet --depth 1 --force origin "refs/tags/${GIT_REF}:refs/tags/${GIT_REF}" \
        || die "could not fetch ${GIT_REF} from ${REPO_URL}"
      git -C "${PLUGIN_DIR}" checkout --quiet --force --detach "refs/tags/${GIT_REF}" || die "could not check out ${GIT_REF}"
    else
      git -C "${PLUGIN_DIR}" fetch --quiet --depth 1 origin "${GIT_REF}" \
        || die "could not fetch ${GIT_REF} from ${REPO_URL}"
      if git ls-remote --exit-code --heads "${REPO_URL}" "refs/heads/${GIT_REF}" >/dev/null 2>&1; then
        git -C "${PLUGIN_DIR}" checkout --quiet --force -B "${GIT_REF}" FETCH_HEAD || die "could not check out ${GIT_REF}"
      else
        git -C "${PLUGIN_DIR}" checkout --quiet --force FETCH_HEAD || die "could not check out ${GIT_REF}"
      fi
    fi
  else
    info "downloading ${REPO_URL} (${GIT_REF})"
    rm -rf "${PLUGIN_DIR}"
    git clone --quiet --depth 1 --branch "${GIT_REF}" "${REPO_URL}" "${PLUGIN_DIR}" \
      || die "could not download ${GIT_REF} from ${REPO_URL}"
  fi
  # Always reinstall: an existing node_modules may hold an SDK too old for this checkout.
  info "installing runtime dependencies"
  if [[ "${JS_RUNTIME}" == *bun ]]; then
    (cd "${PLUGIN_DIR}" && "${JS_RUNTIME}" install --production --silent) >/dev/null \
      || die "bun install failed in ${PLUGIN_DIR}"
  else
    command -v npm >/dev/null 2>&1 || die "npm is required next to node to install dependencies"
    (cd "${PLUGIN_DIR}" && npm install --omit=dev --no-audit --no-fund --silent) >/dev/null \
      || die "npm install failed in ${PLUGIN_DIR}"
  fi
  local dep
  for dep in @armoriq/sdk @opencode-ai/plugin; do
    [[ -f "${PLUGIN_DIR}/node_modules/${dep}/package.json" ]] || die "${dep} is missing from ${PLUGIN_DIR}/node_modules"
  done
  PLUGIN_SPEC="file://${PLUGIN_DIR}"
  ok "ArmorOpenCode $(git -C "${PLUGIN_DIR}" rev-parse --short HEAD) from ${GIT_REF}"
}

has_login_profile() {
  [[ -f "${CREDENTIALS}" ]] || return 1
  "${JS_RUNTIME}" -e '
    const fs = require("node:fs");
    const [file, name, backend] = process.argv.slice(1);
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    const p = doc && doc.profiles && doc.profiles[name];
    const ok = p && typeof p.apiKey === "string" && p.apiKey.length > 0
      && new URL(p.backend).origin === new URL(backend).origin;
    process.exit(ok ? 0 : 1);
  ' "${CREDENTIALS}" "${PRODUCT}@$(backend_host)" "${BACKEND}" >/dev/null 2>&1
}

reach_notice() {
  "${JS_RUNTIME}" -e '
    const fs = require("node:fs"), path = require("node:path");
    let origin;
    try { origin = new URL(process.argv[1]).origin; } catch { process.exit(0); }
    if (!["https://api.armoriq.ai", "https://staging-api.armoriq.ai", "https://staging-api.armoriq.io"].includes(origin)) process.exit(0);
    const value = name => (process.env[name] || "").trim().toLowerCase();
    if (["1", "true"].includes(value("DO_NOT_TRACK")) || ["1", "true", "yes"].includes(value("ARMORIQ_USAGE_PING_DISABLED"))) process.exit(0);
    const home = process.env.HOME;
    try {
      const settings = JSON.parse(fs.readFileSync(path.join(home, ".armoriq/settings.json"), "utf8"));
      if (!settings || typeof settings !== "object" || Array.isArray(settings) || (Object.hasOwn(settings, "usagePing") && settings.usagePing !== true)) process.exit(0);
    } catch (error) { if (error.code !== "ENOENT") process.exit(0); }
    try {
      const dir = path.join(home, ".armoriq/reach/v1/armoropencode");
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.closeSync(fs.openSync(path.join(dir, "notice-shown"), "wx", 0o600));
      console.log("ArmorIQ sends an anonymous daily usage ping (a random install id, plugin and version, OS, signed in or not, and daily counts of plans and blocks); turn it off with ARMORIQ_USAGE_PING_DISABLED=1 or DO_NOT_TRACK=1.");
    } catch {}
  ' "${BACKEND}" || true
}

login_command() {
  if [[ -n "${ARMOROPENCODE_LOGIN_CLI:-}" ]]; then
    # shellcheck disable=SC2206
    LOGIN_CMD=(${ARMOROPENCODE_LOGIN_CLI})
  elif command -v npx >/dev/null 2>&1; then
    LOGIN_CMD=(npx -y "${SDK_SPEC}")
  elif [[ "${JS_RUNTIME}" == *bun ]]; then
    LOGIN_CMD=("${JS_RUNTIME}" x "${SDK_SPEC}")
  else
    return 1
  fi
}

sign_in_hint() {
  printf "npx -y %s login --product %s --backend %s" "${SDK_SPEC}" "${PRODUCT}" "${BACKEND}"
}

# Sign-in is not required: the plugin runs in monitor mode without it, so a declined or failed
# sign-in still installs, and says so, rather than leaving the user with no plugin at all.
login() {
  if [[ "${FORCE_LOGIN}" -eq 0 ]] && has_login_profile; then
    SIGNED_IN=1
    ok "ArmorIQ login for ${PRODUCT}@$(backend_host) found, skipping sign-in"
    return 0
  fi
  if [[ "${SKIP_LOGIN}" -eq 1 ]]; then
    warn "skipping sign-in (--skip-login)"
  elif ! login_command; then
    warn "npx (Node.js) or bunx (Bun) is needed to sign in; skipping sign-in"
  else
    info "signing in with ${LOGIN_CMD[*]} login --product ${PRODUCT} --backend ${BACKEND}"
    local args=(login --product "${PRODUCT}" --backend "${BACKEND}")
    [[ "${FORCE_LOGIN}" -eq 1 ]] && args+=(--force)
    if ! ARMORIQ_BACKEND_URL="${BACKEND}" "${LOGIN_CMD[@]}" "${args[@]}" </dev/null; then
      warn "ArmorIQ sign-in did not complete"
    elif ! has_login_profile; then
      warn "sign-in finished but no ${PRODUCT} profile for ${BACKEND} is in ${CREDENTIALS}"
    else
      SIGNED_IN=1
      ok "signed in to ArmorIQ (${BACKEND})"
      return 0
    fi
  fi
  # A failed --force-login leaves the earlier login in place.
  if has_login_profile; then
    SIGNED_IN=1
    ok "keeping the existing ArmorIQ login for ${PRODUCT}@$(backend_host)"
  fi
}

configure() {
  local target file status
  target="$(target_config)"
  mkdir -p "${CONFIG_DIR}"
  backup_configs
  status="$(editor add "${target}" "${PACKAGE}" "${PLUGIN_SPEC}" "${PLUGIN_OPTIONS}")" \
    || die "could not update ${target}; it was left unchanged"
  case "${status}" in
    present) ok "${target} already loads ${PLUGIN_SPEC}" ;;
    *) ok "${status} ${PLUGIN_SPEC} in ${target}" ;;
  esac
  while IFS= read -r file; do
    [[ -n "${file}" && "${file}" != "${target}" ]] || continue
    status="$(editor remove "${file}" "${PACKAGE}")" || die "could not remove a stale entry from ${file}"
    [[ "${status}" == "removed" ]] && info "removed a stale ${PACKAGE} entry from ${file}"
  done < <(existing_configs)
  CONFIG_FILE="${target}"
}

verify() {
  section "Verifying"
  local file
  editor expect "${CONFIG_FILE}" "${PACKAGE}" "${PLUGIN_SPEC}" "${PLUGIN_OPTIONS}" >/dev/null \
    || die "the OpenCode config does not load ArmorOpenCode"
  while IFS= read -r file; do
    [[ -n "${file}" && "${file}" != "${CONFIG_FILE}" ]] || continue
    [[ "$(editor count "${file}" "${PACKAGE}")" == "0" ]] || die "${file} still has a ${PACKAGE} entry"
  done < <(existing_configs)
  ok "OpenCode config loads ${PLUGIN_SPEC}"
  if has_login_profile; then
    ok "ArmorIQ login profile ${PRODUCT}@$(backend_host) present"
  else
    warn "not signed in to ArmorIQ (${BACKEND}): ArmorOpenCode will run in monitor mode"
  fi
  if [[ -n "${V2_BIN}" && "${V2_SKIPPED}" -eq 0 ]]; then verify_v2_loads; fi
}

main() {
  if [[ "${DO_UNINSTALL}" -eq 1 ]]; then
    uninstall
    exit 0
  fi

  banner

  section "Checking prerequisites"
  detect_opencode
  find_js_runtime || die "node or bun is required. Install Node.js >= 20 from https://nodejs.org or Bun from https://bun.sh"
  write_config_editor
  local file
  while IFS= read -r file; do
    [[ -n "${file}" ]] || continue
    editor validate "${file}" >/dev/null || die "fix the OpenCode config above and re-run"
  done < <(existing_configs)
  check_config_json
  choose_backend
  fetch_source
  check_v2_entry
  PLUGIN_OPTIONS="{\"backendUrl\":\"${BACKEND}\"}"
  ok "${JS_RUNTIME}, backend ${BACKEND}"

  section "Connecting to ArmorIQ"
  reach_notice
  login

  section "Configuring OpenCode"
  configure

  verify
  printf "\n%sArmorOpenCode is installed.%s Restart OpenCode to load %s.\n" "${G}${B}" "${N}" "${PLUGIN_SPEC}"
  if [[ "${SIGNED_IN}" -eq 0 ]]; then
    printf "%sNot signed in: ArmorOpenCode runs in monitor mode and blocks nothing until you sign in.%s\n" "${Y}${B}" "${N}"
    printf "  sign in: %s%s%s, then start a new OpenCode session\n" "${B}" "$(sign_in_hint)" "${N}"
  fi
  [[ "${V2_SKIPPED}" -eq 0 ]] || warn "OpenCode ${V2_VERSION} is NOT guarded. Fix the warning above and re-run this script."
  info "uninstall: bash uninstall_armoropencode.sh (or this script with --uninstall)"
}

main "$@"
