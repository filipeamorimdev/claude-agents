// Site logins for the browser agent: the rules shared by the vault (vault.mjs, its own container)
// and the app, plus the client the app uses to reach the vault over the internal network.
//
// A login is a NAME (e.g. VINTED_PASSWORD) and a value. Agents only ever see names: they type a name
// into a sign-in form and the browser fills in the value. The value goes from the chat UI straight
// to the vault and never into the database, the logs or an agent's context. Only you see one again:
// the chat's Show button, behind your password (vaultReveal).

export const LOGIN_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
export const AGENT_NAME_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
/** The header that tells the browser's guard which agent is calling (set by the app, never by the agent). */
export const AGENT_HEADER = "X-Agent";
export const MAX_LOGIN_VALUE = 4096;
import { deviceOf } from "./address.mjs";
import { signer } from "./control.mjs";
import { domainOf, onDomain } from "./browser/domains.cjs";
export { deviceOf };
export { parseAddress } from "./address.mjs";
const HOST_RE = /^(\*\.)?([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

/** The origin of a web address ("vinted.pt/login" -> "https://vinted.pt"), or null for anything else. */
export function originOf(site) {
  const s = String(site ?? "").trim();
  if (!s) return null;
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(s) ? s : `https://${s}`);
    if (!/^https?:$/.test(u.protocol) || !HOST_RE.test(u.hostname) || u.username || u.password) return null;
    return u.origin;
  } catch { return null; }
}

/**
 * Where a login is used: a website's origin, or a device on your network as the browser opens it (always
 * http://IP:PORT: the LAN gateway does the https). Null for anything else.
 */
export function loginSite(site) {
  const d = deviceOf(site);
  return d ? `http://${d.host}:${d.port}` : originOf(site);
}

/**
 * A site the browser may open, as the main domain it stands for: "https://www.olx.pt", "auth.olx.pt", "*.olx.pt" and
 * "olx.pt" are all "olx.pt", which opens olx.pt and every subdomain (app/browser/domains.cjs). Null when it isn't one:
 * never a bare name, an IP or a public suffix, so the browser can't be pointed at the internal network (vault, browser, app).
 */
export const siteRule = (site) => domainOf(site);

/** Whether a rule list lets the browser open an origin: its host is on one of their domains (the same matching as app/browser/navigation.cjs). */
export function siteAllowed(origin, rules) {
  const host = (() => { try { return new URL(origin).hostname; } catch { return ""; } })();
  return onDomain(host, rules.map(domainOf).filter(Boolean));
}

/** Agents with a browser that fills in vault logins: the registry flag `logins`, the "browser" server by default. */
export const usesLogins = (tools, registry) =>
  tools.some((t) => t.startsWith("mcp__") && (registry[t.slice(5)]?.logins ?? t === "mcp__browser"));

/** Resolves once something answers at url without a server error (the browser's guard says 503 while it restarts), or after ms. */
export async function waitUntilUp(url, ms = 30_000) {
  for (const until = Date.now() + ms; Date.now() < until;) {
    try { if ((await fetch(url, { signal: AbortSignal.timeout(2000) })).status < 500) return true; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  return false;
}

const vaultUrl = () => process.env.VAULT_URL || "http://vault:8932";
/** One signed call to the vault (control.mjs). */
function vaultCaller(url) {
  const sign = signer();
  return async (method, p, body) => {
    const text = body ? JSON.stringify(body) : "";
    const headers = { ...(body ? { "Content-Type": "application/json" } : {}), ...sign(method, p, text) };
    let res;
    try {
      res = await fetch(url + p, { method, headers, body: body ? text : undefined, signal: AbortSignal.timeout(5000) });
    } catch {
      throw Object.assign(new Error("The vault isn't running: the human should check the claude-agents-vault container (its logs), or redeploy the stack"), { code: 503 });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `The vault answered ${res.status}`), { code: res.status < 500 ? res.status : 502 });
    return data;
  };
}

/** The vault's API. It never returns a value: list gives names, sites and where each came from. Agents' tools hold it (engine.mjs). */
export function vaultClient(url = vaultUrl()) {
  const call = vaultCaller(url);
  return {
    /** { logins: [{ name, site, source: "vault"|"stack", updatedAt, agents }], sites: [{ rule, source }] } */
    list: () => call("GET", "/logins"),
    /** grant: agents that may use it from now on (added to those that already may). */
    save: (name, value, site, grant = []) => call("PUT", `/logins/${name}`, { value, site, grant }),
    /** Exactly these agents may use the login (also one from BROWSER_SECRETS). */
    grant: (name, agents) => call("POST", `/grants/${name}`, { agents }),
    remove: (name) => call("DELETE", `/logins/${name}`),
    /** Let the browser open a site, or stop it ({ add } or { remove }: a rule as siteRule takes it). */
    sites: (change) => call("POST", "/sites", change),
  };
}

/**
 * One login's value, for the chat's Show button and nothing else (ui-server.mjs, behind your password). Kept apart from
 * vaultClient, which agents' tools hold, so no tool ever has a way to read a value.
 */
export function vaultReveal(url = vaultUrl()) {
  const call = vaultCaller(url);
  return async (name) => (await call("POST", `/logins/${name}/reveal`)).value;
}
