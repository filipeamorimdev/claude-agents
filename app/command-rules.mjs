// Auto-approval: rules that let one agent run certain commands without asking you each time (run_command).
//
// Off by default: an agent with no rules asks for every command. You add rules per agent (UI or CLI); agents can't.
//   exact   the command must be exactly this, e.g. "df -h"
//   prefix  the command must start with this, e.g. "git status" or "lan curl -s http://192.168.1.50:8123/api/"
//   lan     what an auto-approved command may reach on your network: "none" (default), "read" (GET only) or "full",
//           never more than the targets you granted the agent (lan.mjs)
//
// Read-only commands (also off by default, a switch per agent): with it on, a command that only reads runs without
// asking, no rule needed:
//   - in its own folder: ls, cat, grep, find, jq, wc... (READ_ONLY below), with no network at all (no "..", "~",
//     absolute paths outside it, /tmp, which every agent's commands share, globs that climb out, or a symlink that
//     leads out of it)
//   - on a device you granted it: any read-only command, `lan-ssh <device> <command>`, or a pipeline of them in quotes
//     (`lan-ssh pi 'journalctl -u nginx | grep -i error | tail -n 20'`): cat, ls, grep, df, ps, systemctl status,
//     journalctl, docker ps/logs, ip addr, iptables -L, smartctl -a, sysctl, kubectl get... (REMOTE_READ_ONLY), and
//     `lan curl http://<device>/...` (GET only). As root too (--sudo), but not when a word points at private data there
//     (keys, passwords, tokens, .env, shadow...: PRIVATE_WORD), and not a file that acts when opened (a watchdog, a raw
//     disk: opensOk)
// Anything else still asks: a command that writes, deletes or installs, restarts or changes a device, private data,
// anything that reaches the internet, git, sed, awk, scripts.
//
// A command is auto-approved when an exact rule is that whole command, character for character (any command: a
// script with ; | $(...) too, e.g. from "Always allow this command"), or when it is plain: no ; & > < ( ) newline,
// no $ or ` outside single quotes (so no chaining, redirects, subshells or substitutions), and what follows a prefix
// rule is plain words only: no quotes, backslashes or globs (PLAIN_REST). A pipeline (a | b | c) is auto-approved only
// when every part matches a rule; its LAN access is the least any of its prefix rules gives. Anything else asks you.
// Some commands never run without you, whatever the rules say: anything that mentions the log, the database,
// the agents CLI or purging. Auto-approved commands are logged like any other, marked with the rule that let them run.

import { realpathSync, readdirSync, lstatSync, readlinkSync } from "node:fs";
import path from "node:path";
import { privateIPv4 } from "./address.mjs";

export const RULE_KINDS = ["exact", "prefix"];
export const RULE_LAN = ["none", "read", "full"];
// As long as a command may be (COMMAND_MAX in shell.mjs), so "Always allow" works on any command an agent can run.
export const PATTERN_MAX = 2000;

/** Never auto-approved, whatever the rules say: these always wait for you. */
const NEVER = /\bagents\b|\bpurge\b|agent_log|agents\.db|\/data\b|\/run\/control|\blogs?\b.*\b(rm|delete|truncate)\b/i;

/**
 * The parts of a plain pipeline ("a | b"), or null when the command chains, redirects or substitutes anything.
 * Quotes are respected: inside single quotes everything is text; inside double quotes only $ and ` are special.
 */
export function pipelineParts(cmd) {
  return splitPipeline(cmd)?.map((p) => p.replace(/\s+/g, " ")) ?? null;
}

/**
 * The same parts as the shell will read them: nothing collapsed, so a tab or a line break inside quotes stays what it is
 * (the read-only check judges this text, not a tidied copy: `'cat x<newline>reboot'` is two commands on a device).
 */
function splitPipeline(cmd) {
  const s = String(cmd ?? "");
  const parts = [];
  let cur = "", quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") { if (c === "'") quote = null; cur += c; continue; }
    if (c === "\\") { if (i + 1 >= s.length || s[i + 1] === "\n") return null; cur += c + s[++i]; continue; }
    if (c === "$" || c === "`") return null;
    if (quote === '"') { if (c === '"') quote = null; cur += c; continue; }
    if (c === "'" || c === '"') { quote = c; cur += c; continue; }
    if (";&<>()\n\r{}".includes(c)) return null;
    if (c === "|") {
      if (s[i + 1] === "|") return null;
      parts.push(cur.trim()); cur = ""; continue;
    }
    cur += c;
  }
  if (quote) return null;
  parts.push(cur.trim());
  return parts.every(Boolean) ? parts : null;
}

/** Validate a rule from the UI or CLI. Returns { errors, rule }. */
export function validateRule({ kind = "exact", pattern = "", lan = "none", note = "" } = {}) {
  const errors = [];
  const raw = String(pattern ?? "").trim();
  const plain = pipelineParts(raw)?.length === 1;
  // An exact rule for anything but one plain command (a script, a pipeline, $(...)) is kept as typed, and matches only
  // that text, character for character (see autoApproval).
  const p = plain || kind !== "exact" ? raw.replace(/\s+/g, " ") : raw;
  if (!RULE_KINDS.includes(kind)) errors.push('kind: "exact" or "prefix"');
  if (!RULE_LAN.includes(lan)) errors.push('lan: "none", "read" or "full"');
  if (!p) errors.push("pattern: the command (or its start)");
  else if (p.length > PATTERN_MAX) errors.push(`pattern: at most ${PATTERN_MAX} characters`);
  else if (kind === "prefix" && !plain) errors.push("pattern: a \"starts with\" rule is one plain command, without ; & | > < $ ` ( ) or line breaks (an exact rule can be anything)");
  else if (NEVER.test(p)) errors.push("pattern: commands about the log, the database, the agents CLI or purging always need your OK");
  else if (kind === "prefix" && p.length < 2) errors.push("pattern: a prefix of at least 2 characters");
  return { errors, rule: { kind, pattern: p, lan, note: String(note ?? "").replace(/\s+/g, " ").trim().slice(0, 200) } };
}

// Commands that only read and print. Each maps to a check of its arguments (words, unquoted): false = not read-only.
// Left out on purpose: anything that can write a file or run another program from its arguments or config
// (sed -i / w, awk system(), git hooks and pager, env CMD, xargs, tee, curl -o...), and anything that reaches a network.
// A one-letter option is refused wherever it sits in a group of them: "-uo" is "-u -o". (A group can also be one option
// and its value, "-k2o": refused too, which only costs an ask.)
const hasOpt = (x, b) => x === b || x.startsWith(`${b}=`) || (/^-[^-]$/.test(b) && /^-[^-]/.test(x) && x.slice(1).includes(b[1]));
const noOpt = (...bad) => (w) => !w.some((x) => bad.some((b) => hasOpt(x, b)));
const any = () => true;
// --files0-from=F reads the names of the files to open from F, where no path check sees them.
const LISTS = ["--files0-from"];
// Options that follow symlinks found inside a folder (the paths named on the command line are checked, these aren't).
const both = (...checks) => (w) => checks.every((c) => c(w));
const READ_ONLY = {
  ls: (w) => !(w.some((x) => hasOpt(x, "-R") || x === "--recursive") && w.some((x) => hasOpt(x, "-L") || x === "--dereference")),
  cat: any, head: any, tail: any, wc: noOpt(...LISTS), stat: any, du: noOpt(...LISTS, "-L", "--dereference"), df: any, pwd: any, echo: any, printf: any,
  whoami: any, id: any, uname: any, printenv: any, which: any, cut: any, tr: any, nl: any, column: any, basename: any,
  // A checksum file (-c) names the files to read.
  dirname: any, realpath: any, readlink: any, md5sum: noOpt("-c", "--check"), sha1sum: noOpt("-c", "--check"),
  sha256sum: noOpt("-c", "--check"), sha512sum: noOpt("-c", "--check"), cksum: noOpt("-c", "--check"),
  cmp: any, diff: noOpt("-r", "--recursive", "--from-file", "--to-file"), comm: any,
  grep: noOpt("-R", "--dereference-recursive"), egrep: noOpt("-R", "--dereference-recursive"), fgrep: noOpt("-R", "--dereference-recursive"),
  jq: any, rev: any, fold: any, paste: any,
  join: any, tac: any, od: any, hexdump: any, seq: any, true: any, false: any, uptime: any, free: any, ps: any,
  date: noOpt("-s", "--set"),
  file: noOpt("-C", "--compile"),
  tree: noOpt("-o", "-l", "--fromfile"),
  sort: noOpt("-o", "--output", "--compress-program", "-T", "--temporary-directory", ...LISTS),
  rg: noOpt("--pre", "-L", "--follow"),
  find: (w) => !w.some((x) => /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls|files0-from|L|H|follow)$/.test(x)),
  uniq: (w) => w.filter((x) => !x.startsWith("-")).length <= 1, // a second name is a file it writes
  hostname: both((w) => w.every((x) => x.startsWith("-")), noOpt("-F", "--file", "-b", "--boot")),
  env: (w) => w.length === 0, // env CMD runs CMD
};
/**
 * Shell words of one plain command, quotes removed (splitPipeline already refused $ ` ; & > < { } and the rest).
 * Split on unquoted spaces and tabs, as sh splits them.
 * glob: the word has an unquoted * ? or [, which the shell expands into names.
 * tilde: an unquoted ~ the shell may expand into a home folder (at the start, or after = or :).
 */
function words(part) {
  const out = []; let cur = null, q = null;
  for (let i = 0; i < part.length; i++) {
    const c = part[i];
    // As sh reads it: in double quotes a backslash escapes only $ ` " \ and a newline, and stays text before anything else.
    if (q === '"' && c === "\\" && i + 1 < part.length && '$`"\\\n'.includes(part[i + 1])) { cur.text += part[++i]; continue; }
    if (q) { if (c === q) q = null; else cur.text += c; continue; }
    if (c === " " || c === "\t") { if (cur) out.push(cur); cur = null; continue; }
    cur ??= { text: "", glob: false, tilde: false };
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === "\\") { cur.text += part[++i] ?? ""; continue; }
    if ("*?[".includes(c)) cur.glob = true;
    if (c === "~" && (cur.text === "" || /[=:]$/.test(cur.text))) cur.tilde = true;
    cur.text += c;
  }
  if (cur) out.push(cur);
  return out;
}
// The paths a word may name: itself, what follows = (--file=x), what follows a one-letter option (-fx).
const pathsOf = (w) => [w, ...(w.includes("=") ? [w.slice(w.indexOf("=") + 1)] : []), ...(/^-[A-Za-z]./.test(w) ? [w.slice(2)] : [])];
/** Whether a path stays in the agent's own folder: relative, no .., no ~, no glob that could climb out. */
function staysHome(p, glob, home) {
  if (p.startsWith("~")) return false;
  if (p.split("/").includes("..")) return false;
  // Not /tmp: every agent's commands share the sandbox's /tmp, so one agent could read what another left there.
  if (p.startsWith("/") && !(p === home || p.startsWith(`${home}/`))) return false;
  // A glob is expanded by the shell: "*.txt" is fine, ".?" is "..", "/w*/x" is anywhere.
  if (glob && (p.includes("/") || p.startsWith("."))) return false;
  return true;
}
const MAX_LINKS = 40; // as many symlinks as Linux follows in one path

/**
 * Whether a path, as the sandbox sees it, really stays in the folder once symlinks are followed. local: the same folder
 * as this container sees it (the sandbox's home, e.g. /workspaces/<agent>, is local here).
 *
 * Symlinks are followed by hand, the way the sandbox would, never by this container: a link's target means what it
 * means there. `x -> /workspaces/bob/secret` doesn't exist here (this container has no /workspaces), so asking this
 * container (existsSync, realpath) would see a broken link and judge it by its folder, while the sandbox opens bob's file.
 * So every part of the path that is a symlink is read (lstat, readlink), its target resolved against the sandbox's
 * paths, and the path must end up in the folder: a link to anywhere else, or a broken one pointing out, asks. A part that
 * doesn't exist (a file not made yet) is fine: nothing past it can be a link.
 */
function realStaysHome(p, home, local) {
  const inside = (abs) => abs === home || abs.startsWith(`${home}/`);
  const above = (abs) => abs === "/" || `${home}/`.startsWith(`${abs}/`); // "/", "/workspaces": on the way to the folder
  const parts = (s) => s.split("/").filter(Boolean);
  let queue = parts(p.startsWith("/") ? p : `${home}/${p}`);
  let cur = []; // resolved so far, in the sandbox's paths
  let links = 0;
  while (queue.length) {
    const c = queue.shift();
    if (c === ".") continue;
    if (c === "..") { cur.pop(); continue; }
    const next = `/${[...cur, c].join("/")}`;
    if (!inside(next)) {
      if (above(next)) { cur.push(c); continue; } // the sandbox's own folders, not the agent's: no link of its there
      return false;
    }
    let st = null;
    try { st = lstatSync(path.join(local, next.slice(home.length))); } catch { st = null; } // not there (yet)
    if (st?.isSymbolicLink()) {
      if (++links > MAX_LINKS) return false;
      let target;
      try { target = readlinkSync(path.join(local, next.slice(home.length))); } catch { return false; }
      if (target.startsWith("/")) cur = []; // an absolute target starts again at the sandbox's root
      queue = [...parts(target), ...queue];
      continue;
    }
    cur.push(c);
  }
  return inside(`/${cur.join("/")}`);
}

/** Whether every entry of the folder (what a glob without "/" can match) stays in it once symlinks are followed. */
function entriesStayHome(home, local) {
  let names;
  try { names = readdirSync(local); } catch { return false; }
  return names.every((n) => realStaysHome(n, home, local));
}

/** Whether one part of a pipeline only reads inside the agent's own folder (see isReadOnly). Sets ctx.globbed. */
function localPartOk(part, home, local, localReal, ctx) {
  const ws = words(part);
  const [name, ...rest] = ws.map((w) => w.text);
  const check = Object.hasOwn(READ_ONLY, name ?? "") ? READ_ONLY[name] : null;
  if (!check || ws[0].glob || !check(rest)) return false;
  return ws.slice(1).every((w) => {
    ctx.globbed ||= w.glob;
    return pathsOf(w.text).every((p) => staysHome(p, w.glob, home) && (!local || w.glob || realStaysHome(p, home, local)));
  });
}

// ----- reading on a device you granted (lan-ssh) and from one (lan curl), with read-only commands on -----
// Words that point at private data on a device: these still ask, whatever the command. Matched on every word of the
// remote command (a path, a setting's name), so `cat /etc/shadow`, `cat ~/.ssh/id_rsa`, `cat app/.env`,
// `nvram get wl0_wpa_psk` or `cat /proc/1/environ` wait for you.
const PRIVATE_WORD = /shadow|sudoers|\.ssh\b|id_(rsa|dsa|ecdsa|ed25519)|authorized_keys|\.env\b|\.envrc|\.netrc|\.pgpass|\.my\.cnf|\.aws\b|\.kube\b|\.docker\b|\.gnupg|\.password-store|keyring|secret|token|passw|passphrase|\bpass\b|_pass|_pwd\b|\.pwd\b|credential|\bauth|private|\.(pem|p12|pfx|jks|kdbx)\b|keystore|wallet|environ\b|_history\b|\bhistory\b|psk|wpa|(^|[^a-z])keys?([^a-z]|$)|cookie|session|vault|backup|dump|\.sql\b|\.db\b|sqlite/i;
// The first word that isn't an option: a subcommand ("systemctl status", "docker ps").
const sub = (w) => w.find((x) => !x.startsWith("-"));
const subIn = (...ok) => (w) => !w[0]?.startsWith("-") && ok.includes(sub(w));
const subOrNone = (...ok) => (w) => w.length === 0 || subIn(...ok)(w);
// systemd's tools can be pointed at another machine or container: that's not the device you granted.
const thisMachine = noOpt("-H", "--host", "-M", "--machine");
// `<tool> --version` and the like, and nothing else: given anything else these run programs or scripts.
const versionOnly = (w) => w.length === 1 && ["--version", "-version", "-V", "-v", "version"].includes(w[0]);
const VERSIONS = Object.fromEntries(["node", "npm", "python", "python3", "perl", "php", "java", "go", "rustc", "cargo", "gcc", "make",
  "nginx", "apache2", "httpd", "openssl", "ssh", "curl", "wget", "git", "terraform"].map((n) => [n, versionOnly]));
const dockerRead = (w) => {
  if (w[0]?.startsWith("-")) return false; // -H another daemon, --config another config
  const [a, b] = w;
  // Not inspect or compose config: they print the containers' environment, where passwords live.
  if (["ps", "images", "version", "info", "logs", "top", "port", "stats", "diff", "history", "events"].includes(a)) return true;
  if (a === "compose") return ["ls", "ps", "logs", "images", "top", "version"].includes(b);
  if (a === "container") return ["ls", "ps", "list", "logs", "top", "port", "stats", "diff"].includes(b);
  if (a === "image") return ["ls", "list", "history"].includes(b);
  if (["network", "volume", "context", "node", "service", "stack"].includes(a)) return ["ls", "list"].includes(b);
  return a === "system" && ["df", "info", "events"].includes(b);
};
// iptables: listing only. -Z (zero the counters) and every change ask, in a group of letters too (-nvLZ).
const iptablesRead = (w) => w.some((x) => hasOpt(x, "-L") || hasOpt(x, "-S") || x === "--list" || x === "--list-rules")
  && !w.some((x) => /^-[^-]*[AIDRFZNXPE]/.test(x) || /^--(append|insert|delete|replace|flush|zero|new-chain|delete-chain|policy|rename-chain|modprobe)/.test(x));
// On a device, the same READ_ONLY commands (paths may be anywhere there: reading the device is the point), minus the
// ones that print every environment variable or search whole trees (grep -r, rg) where private files hide, plus the
// usual looks at a machine's state. Each only reads; anything that changes state (systemctl restart, ip link set,
// docker rm, dmesg -c, ss -K, journalctl --vacuum, sysctl -w, iptables -F, smartctl -t...) is refused and asks.
const { env: _e, printenv: _p, rg: _r, ...REMOTE_BASE } = READ_ONLY;
const noRecurse = noOpt("-r", "-R", "--recursive", "--dereference-recursive", "-d", "--directories");
const REMOTE_READ_ONLY = {
  ...REMOTE_BASE, ...VERSIONS,
  grep: noRecurse, egrep: noRecurse, fgrep: noRecurse,
  // files and text
  strings: any, base64: any, base32: any, test: any, expr: any, lsattr: any, getfacl: any, namei: any, whereis: any, locate: any,
  zcat: any, bzcat: any, xzcat: any, zstdcat: noOpt("-o", "--output-dir-flat", "--output-dir-mirror"),
  // the system and its services
  systemctl: both((w) => w.length === 0 || ["status", "show", "cat", "list-units", "list-unit-files", "list-timers", "list-sockets",
    "list-dependencies", "list-jobs", "list-paths", "list-automounts", "is-active", "is-enabled", "is-failed", "is-system-running",
    "get-default"].includes(sub(w)), thisMachine),
  // --cursor-file writes the cursor to that file when it's done (as root: any file).
  journalctl: (w) => !w.some((x) => /^--(vacuum-|rotate|flush|sync|relinquish|smart-relinquish|setup-keys|update-catalog|file|directory|root|image|cursor-file)/.test(x) || hasOpt(x, "-D") || hasOpt(x, "-i")),
  hostnamectl: both((w) => w.length === 0 || (w.length === 1 && w[0] === "status"), thisMachine),
  timedatectl: both(subOrNone("status", "show", "timesync-status", "show-timesync", "list-timezones"), thisMachine),
  localectl: both(subOrNone("status", "list-locales", "list-keymaps"), thisMachine),
  networkctl: both(subOrNone("list", "status", "lldp"), thisMachine),
  resolvectl: both(subOrNone("status", "statistics"), thisMachine),
  "systemd-analyze": both(subOrNone("time", "blame", "critical-chain"), thisMachine),
  service: (w) => (w.length === 1 && w[0] === "--status-all") || (w.length === 2 && w[1] === "status" && !w[0].startsWith("-")),
  "rc-status": any, "rc-service": (w) => w.length === 2 && w[1] === "status" && !w[0].startsWith("-"),
  crontab: (w) => w.length === 1 && w[0] === "-l",
  sysctl: (w) => !w.some((x) => x.includes("=") || hasOpt(x, "-w") || hasOpt(x, "-p") || x === "--write" || x.startsWith("--load") || x === "--system"),
  lsb_release: any, getconf: any, locale: any, groups: any, users: any, getent: any, pstree: any, pidof: any, pmap: any,
  uptime: any, free: any, df: any, nproc: any, arch: any, vmstat: any, iostat: any, mpstat: any, sar: noOpt("-o"),
  w: any, who: any, last: noOpt("-f"), lastlog: noOpt("-C", "--clear", "-S", "--set"), pgrep: any, lsof: any, fuser: noOpt("-k", "--kill"),
  top: (w) => w.some((x) => hasOpt(x, "-b")),
  dmesg: noOpt("-c", "-C", "--clear", "-n", "--console-level", "-D", "--console-off", "-E", "--console-on", "-F", "--file"),
  // hardware and disks
  lsblk: any, lscpu: any, lsusb: any, lspci: any, lsmod: any, findmnt: any, lshw: noOpt("-dump"), dmidecode: noOpt("--dump-bin"),
  sensors: noOpt("-s", "--set", "-c", "--config-file"),
  mount: (w) => w.length === 0 || (w.length === 1 && hasOpt(w[0], "-l")),
  swapon: (w) => w.length > 0 && w.every((x) => /^(--show(=[\w,]+)?|-s|--summary|--noheadings|--raw|--bytes)$/.test(x)),
  fdisk: (w) => w[0] === "-l" || w[0] === "--list",
  smartctl: noOpt("-s", "--smart", "-o", "--offlineauto", "-S", "--saveauto", "-t", "--test", "-C", "--captive", "-X", "--abort", "--set"),
  mdadm: (w) => ["--detail", "-D", "--query", "-Q", "--examine", "-E", "--detail-platform"].includes(w[0])
    && w.slice(1).every((x) => !x.startsWith("-") || ["--scan", "-s", "--verbose", "-v", "--brief", "-b"].includes(x)),
  lvs: any, vgs: any, pvs: any, lvdisplay: any, vgdisplay: any, pvdisplay: any,
  zpool: subIn("list", "status", "iostat"), zfs: subIn("list", "get"),
  btrfs: (w) => {
    const [a, b] = w;
    return (["filesystem", "fi"].includes(a) && ["show", "df", "usage", "du"].includes(b)) || (["subvolume", "sub"].includes(a) && ["list", "show"].includes(b))
      || (["device", "dev"].includes(a) && b === "stats" && !w.some((x) => hasOpt(x, "-z") || x === "--reset"))
      || (["scrub", "balance"].includes(a) && b === "status") || (a === "version" && w.length === 1);
  },
  vcgencmd: (w) => w.length >= 1 && w.length <= 2 && /^(measure_[a-z_]+|get_[a-z_]+|version|commands)$/.test(w[0]) && !w[1]?.startsWith("-"),
  // network
  ip: (w) => !w.some((x) => /^(add|del|delete|set|flush|change|replace|append|prepend|restore|exec|netns|-b|-batch|-force|-n|-netns)$/.test(x)),
  ss: noOpt("-K", "--kill", "-D", "--diag", "-F", "--filter"), netstat: any,
  ifconfig: (w) => w.length <= 1, iwconfig: (w) => w.length <= 1, iwgetid: any,
  route: (w) => w.every((x) => /^-[nveFC]+$/.test(x)),
  arp: (w) => w.every((x) => !x.startsWith("-") || /^-[anveHi]+$/.test(x)),
  ethtool: (w) => w.length === 1 ? !w[0].startsWith("-")
    : w.length === 2 && /^(-i|--driver|-S|--statistics|-k|--show-features|-a|--show-pause|-g|--show-ring|-c|--show-coalesce|-l|--show-channels|-T|--show-time-stamping|-m|--module-info|--show-eee|-P|--show-permaddr)$/.test(w[0]),
  iptables: iptablesRead, ip6tables: iptablesRead,
  "iptables-save": noOpt("-f", "--file", "-M", "--modprobe"), "ip6tables-save": noOpt("-f", "--file", "-M", "--modprobe"),
  nft: (w) => { const i = w.findIndex((x) => !x.startsWith("-")); return i >= 0 && w[i] === "list" && w.slice(0, i).every((x) => /^-[ansjNyt]+$/.test(x)); },
  ufw: (w) => w[0] === "status" && w.slice(1).every((x) => ["verbose", "numbered"].includes(x)),
  wg: (w) => w[0] === "show" && !w.some((x) => /private|preshared|dump/.test(x)),
  tailscale: subIn("status", "ip", "version"),
  nvram: (w) => w.length === 2 && w[0] === "get",
  // containers
  docker: dockerRead, podman: dockerRead,
  kubectl: subIn("get", "describe", "logs", "top", "version", "api-resources", "api-versions", "events", "explain"),
  helm: subIn("list", "ls", "status", "version"),
  // packages
  dpkg: (w) => w.length >= 1 && ["-l", "--list", "-s", "--status", "-L", "--listfiles", "-S", "--search"].includes(w[0]),
  "dpkg-query": any,
  apt: subIn("list", "show", "policy", "search"), "apt-cache": subIn("show", "policy", "search", "showpkg", "depends", "rdepends"),
  opkg: subIn("list", "list-installed", "list-upgradable", "info", "status", "files", "search", "whatdepends"),
  apk: subIn("info", "list", "policy", "search", "version"),
  snap: subIn("list", "info", "services", "version", "connections", "changes", "tasks"),
  pip: (w) => versionOnly(w) || subIn("list", "show", "freeze")(w), pip3: (w) => versionOnly(w) || subIn("list", "show", "freeze")(w),
};
// Opening some files does something, or hands over everything private at once, whoever asks: a watchdog reboots the
// device unless it's fed, reading /proc/kmsg or a trace_pipe takes the messages from whoever reads them, reading a
// process's /proc/<pid>/fd/N takes what was sent to it (a pipe, a socket), debugfs files may act on a read, and a raw
// disk or memory holds every file there. So these ask: a watchdog, a memory image, a process's open files, trace_pipe or
// debugfs, whatever the command; a path through a folder named dev (/dev/..., /proc/1/root/dev/...), except a disk named
// to the tools that look at disks (smartctl, fdisk -l, lsblk...), and anything there to ls or stat, which don't open
// what they look at.
const NEVER_OPEN = /watchdog|trace_pipe|^\/sys\/kernel\/debug(\/|$)|^\/proc\/(kcore|kmsg|[^/]+(\/task\/[^/]+)?\/(mem|pagemap|fd\/.*))$/;
const DISK = /^\/dev\/(sd|hd|vd|xvd|nvme|mmcblk|md|dm-|mapper\/|disk\/|sg|sr|loop|zd|nbd|bcache)[\w/.:+-]*$/;
const DISK_TOOLS = new Set(["smartctl", "fdisk", "lsblk", "mdadm", "btrfs", "findmnt", "df", "lvs", "vgs", "pvs", "lvdisplay", "vgdisplay", "pvdisplay"]);
const LOOKS_ONLY = new Set(["ls", "stat", "readlink", "realpath", "namei", "lsattr", "getfacl", "basename", "dirname", "echo", "printf"]);
function opensOk(name, args) {
  return args.every((x) => pathsOf(x).every((p) => {
    const n = path.posix.normalize(p);
    if (NEVER_OPEN.test(n)) return false;
    if (!p.includes("/") || !n.split("/").includes("dev")) return true; // "dev" alone is a name: docker logs dev
    return LOOKS_ONLY.has(name) || (DISK_TOOLS.has(name) && DISK.test(n));
  }));
}
// What a device's shell might treat specially even inside quotes (Windows' cmd ignores single quotes, PowerShell runs
// $(...) in double ones): none of it may appear in an auto-approved remote command, quoted or not, and | only as a pipe.
// ( ) { } only inside quotes (docker ps --format '{{.Names}}'): splitPipeline refuses them outside.
const REMOTE_SPECIAL = /[;&<>$`\n\r]/;
/**
 * What `lan-ssh` sends the device once this sandbox's shell has read the command: { remote: the words after the device,
 * joined with spaces (bin/lan-ssh.mjs), sudo: whether it runs as root (--sudo NAME: the gateway runs it with
 * `sudo -- sh -c` there) }. Null unless it's `lan-ssh [-l user] [--login NAME] [--sudo NAME] <device> <words...>`, with
 * no word this shell would expand (a glob, ~).
 */
function sshRemote(part) {
  const ws = words(part);
  if (ws[0]?.text !== "lan-ssh" || ws.some((x) => x.glob || x.tilde)) return null;
  const w = ws.slice(1).map((x) => x.text);
  let sudo = false;
  while (w[0]?.startsWith("-")) {
    const flag = w.shift();
    if (flag === "--") break;
    if (!/^(-l|--user|--login|--sudo)(=|$)/.test(flag)) return null; // anything lan-ssh doesn't know
    if (flag.includes("=") ? !flag.slice(flag.indexOf("=") + 1) : !w.shift()) return null; // lan-ssh refuses an empty value too
    if (flag.startsWith("--sudo")) sudo = true;
  }
  const [device, ...rest] = w;
  return device && rest.length ? { remote: rest.join(" "), sudo } : null;
}
// Read-only, but not as root: run with sudo they write caches and logs in the home folder of the user signed in (sudo
// keeps HOME on some systems), owned by root, and the user's own commands fail there afterwards. None needs root to read.
const NOT_AS_ROOT = new Set([...Object.keys(VERSIONS), "pip", "pip3", "kubectl", "helm", "podman"]);
/**
 * Whether the device's shell, reading this text, only runs read-only commands: one command or a pipeline of them
 * (`journalctl -u nginx | grep -i error | tail -n 20`), each in REMOTE_READ_ONLY with arguments that pass its check,
 * no glob or ~ the device would expand, nothing private (PRIVATE_WORD) and nothing that acts when opened (opensOk).
 */
function remoteReadOnly(remote, sudo = false) {
  if (REMOTE_SPECIAL.test(remote) || PRIVATE_WORD.test(remote)) return false;
  const parts = splitPipeline(remote);
  return !!parts && parts.every((part) => {
    const ws = words(part);
    if (!ws.length || ws.some((x) => x.glob || x.tilde || x.text.includes("|"))) return false;
    const [name, ...args] = ws.map((x) => x.text);
    const check = Object.hasOwn(REMOTE_READ_ONLY, name) && !(sudo && NOT_AS_ROOT.has(name)) ? REMOTE_READ_ONLY[name] : null;
    return !!check && check(args) && ![name, ...args].some((x) => PRIVATE_WORD.test(x)) && opensOk(name, args);
  });
}
/**
 * `lan-ssh [-l user] [--login NAME] [--sudo NAME] <device> <read-only command or pipeline>`. As root (--sudo) the same
 * checks hold, as they do for an agent that signs in as root: it reads more, never anything named private, and nothing
 * that writes or acts when opened.
 */
function sshPartOk(part) {
  const r = sshRemote(part);
  return r != null && remoteReadOnly(r.remote, r.sudo);
}
// curl options that only shape a read: what to print, how long to wait, which headers to send. Not -o/-O/-D/-c (write
// files), -d/-F/-T/-X/--json (another method or an upload), -K (a config file), -x/--noproxy (around the gateway),
// -w (it can write files too), -b/-H @file (read a file into the request).
const CURL_FLAGS = /^(-[sSfLiIkvgG]+|--(silent|show-error|fail|fail-with-body|location|include|head|insecure|verbose|compressed|globoff|get|no-progress-meter|no-buffer|http1\.1))$/;
const CURL_VALUE = /^(-H|--header|-m|--max-time|--connect-timeout|-A|--user-agent|--max-redirs|--retry|--retry-delay|-e|--referer|-r|--range)$/;
/** An http:// address of a device on your network (the gateway lets through only the ones granted to the agent). */
const deviceUrl = (x) => { try { const u = new URL(x); return u.protocol === "http:" && !u.username && !u.password && privateIPv4(u.hostname); } catch { return false; } };
/** `lan curl <read options> http://<device>/...`: a GET (or HEAD), which the gateway also enforces (read-only token). */
function curlPartOk(part) {
  const ws = words(part);
  if (ws.length < 3 || ws[0].text !== "lan" || ws[1].text !== "curl" || ws.some((w) => w.glob)) return false;
  const w = ws.slice(2).map((x) => x.text);
  let urls = 0;
  for (let i = 0; i < w.length; i++) {
    const x = w[i];
    if (CURL_VALUE.test(x)) { const v = w[++i]; if (v == null || v.startsWith("@")) return false; continue; }
    if (x.startsWith("-")) { if (!CURL_FLAGS.test(x)) return false; continue; }
    if (!deviceUrl(x)) return false;
    urls++;
  }
  return urls > 0;
}

/**
 * Whether a command only reads, and what it needs to: { lan: "none" | "read" | "full" } or null (ask the human).
 * Every part of the pipeline is one of:
 *   - a READ_ONLY command in the agent's own folder (isReadOnly)
 *   - `lan-ssh <device> <command>` where the command, or each part of a quoted pipeline, only reads on the device
 *     (REMOTE_READ_ONLY) and names nothing private (PRIVATE_WORD), as root too with --sudo (remoteReadOnly). It needs full LAN
 *     access (the gateway runs ssh only for a device granted with full access), and the token can do nothing but this
 *     text, which was checked word by word, as this sandbox's shell and then the device's would read it
 *   - `lan curl <read options> http://<device>/...`: read LAN access (GET, HEAD, OPTIONS only, at the gateway)
 * The gateway still lets a command reach only the devices you granted this agent: this never adds a device.
 */
export function readOnlyApproval(cmd, agent, workspaces = "/workspaces", local = null) {
  const s = String(cmd ?? "").trim();
  if (!s || NEVER.test(s)) return null;
  const parts = splitPipeline(s); // as the shell reads it, nothing collapsed
  if (!parts) return null;
  const home = `${workspaces}/${agent}`;
  let localReal = null;
  if (local) { try { localReal = realpathSync(local); } catch { return null; } }
  const ctx = { globbed: false };
  let lan = "none";
  for (const part of parts) {
    if (sshPartOk(part)) lan = "full";
    else if (curlPartOk(part)) { if (lan === "none") lan = "read"; }
    else if (!localPartOk(part, home, local, localReal, ctx)) return null;
  }
  if (local && ctx.globbed && !entriesStayHome(home, local)) return null;
  return { lan };
}

/**
 * Whether a command only reads, inside the agent's own folder: every part of the pipeline is a READ_ONLY command whose
 * arguments pass its check, and no word points outside its folder (.., ~, an absolute path elsewhere, a climbing glob).
 * workspaces: where the agents' folders are in the command sandbox (shell.mjs).
 * local: the agent's folder as this container sees it. With it, symlinks are followed too: a word, or what a glob can
 * match, that leads out of the folder makes the command ask. Without it (tests of the text alone) they aren't.
 */
export function isReadOnly(cmd, agent, workspaces = "/workspaces", local = null) {
  return readOnlyApproval(cmd, agent, workspaces, local)?.lan === "none";
}

const LAN_ORDER = { none: 0, read: 1, full: 2 };
// What may follow a prefix: plain words only. No quotes, backslashes, globs or anything else a shell treats specially,
// because some commands hand their arguments to another shell: `lan-ssh router nvram get 'x; reboot'` (or ssh) runs
// `reboot` on the device, and `sh -c`, `env`, `xargs` or `find -exec` do the same locally. Quoting stays allowed in the
// approved prefix itself (e.g. -o ProxyCommand='lan-connect %h %p') and in exact rules, which run only the text you approved.
const PLAIN_REST = /^[A-Za-z0-9 _.,:=@%+/-]*$/;
// A prefix ends where a word ends: "ls" matches "ls -la", not "lsblk"; one ending in "/", ":" or "=" (a URL, an
// option) matches whatever follows it.
const matches = (rule, part) => rule.kind === "exact" ? part === rule.pattern
  : part === rule.pattern || (part.startsWith(rule.pattern) && (/[\s/:=]$/.test(rule.pattern) || part[rule.pattern.length] === " ")
    && PLAIN_REST.test(part.slice(rule.pattern.length)));

/**
 * Whether a command runs without asking. Returns { rules: [ids], lan } or null (ask the human).
 * rules: the agent's rules ({ id, kind, pattern, lan }).
 */
export function autoApproval(rules, cmd) {
  if (!rules?.length || NEVER.test(String(cmd ?? ""))) return null;
  // An exact rule matching the whole command as typed: it runs only the text you approved, whatever it holds.
  const whole = rules.find((r) => r.kind === "exact" && r.pattern === String(cmd).trim());
  if (whole) return { rules: [whole.id], lan: whole.lan };
  const parts = pipelineParts(String(cmd).trim());
  if (!parts) return null;
  const used = [];
  for (const part of parts) {
    // The most specific rule that matches: an exact one, else the longest prefix.
    const r = rules.filter((x) => matches(x, part)).sort((a, b) => (b.kind === "exact") - (a.kind === "exact") || b.pattern.length - a.pattern.length)[0];
    if (!r) return null;
    used.push(r);
  }
  // The LAN access is the least any prefix rule gives: an exact command does only what it says, so it doesn't count
  // (e.g. "jq ." after a "lan curl" with read access). Only exact rules: the most they give.
  const prefixes = used.filter((r) => r.kind === "prefix");
  const lan = prefixes.length ? prefixes.reduce((m, r) => (LAN_ORDER[r.lan] < LAN_ORDER[m] ? r.lan : m), "full")
    : used.reduce((m, r) => (LAN_ORDER[r.lan] > LAN_ORDER[m] ? r.lan : m), "none");
  return { rules: [...new Set(used.map((r) => r.id))], lan };
}
