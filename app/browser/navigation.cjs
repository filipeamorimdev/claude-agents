// Loaded by the browser's MCP server for every tab (--init-page), inside the browser container.
//
// The browser opens pages only on the sites you allowed (BROWSER_SITES), each a whole domain: olx.pt (or https://www.olx.pt,
// or *.olx.pt) opens olx.pt and every subdomain (domains.cjs). A page on an allowed site loads whatever it
// needs (images, scripts, sign-in frames) from anywhere on the internet, but never from the internal
// network (the vault, the app, the browser itself) or a bare IP address, except the devices on your network you
// let this agent's browser reach (approved in the chat) (BROWSER_LAN), which go through the LAN gateway.
//
// Playwright's route sees only the first request of a navigation, not where a server redirects it (a 301/302 from an
// allowed site to another one). So each tab also has a DevTools session that pauses its top frame's document responses:
// a redirect to a site that isn't allowed gets the blocked page instead of being followed.
//
// Logins: Playwright types a saved login when the agent names it (browser_type, browser_fill_form), whatever the field.
// Here each one is typed only into a field whose own frame is on the login's site (its domain, subdomains included):
// never into another allowed site, or another site's frame inside an allowed page (an ad, a widget). A login without a
// site (the stack's BROWSER_SECRETS) goes only on the sites the browser may open.

const { readFileSync } = require("node:fs");
const path = require("node:path");
const { domainOf, onDomain } = require("./domains.cjs");

const domains = [...new Set((process.env.BROWSER_SITES || "").split(";").map(domainOf).filter(Boolean))];
// The devices on your network this agent's browser may open (the guard reads them from the LAN gateway, which also
// enforces them): [{ host, port, tls, mode }]. Only these private addresses go anywhere; the proxy setting sends them
// to the gateway, never straight out.
let devices = [];
try { devices = JSON.parse(process.env.BROWSER_LAN || "[]"); } catch { devices = []; }

const allowed = (url) => onDomain(url.hostname, domains);
const portOf = (url) => Number(url.port || (url.protocol === "https:" ? 443 : 80));
const deviceFor = (url) => devices.find((d) => d.host === url.hostname && d.port === portOf(url));

// No dot (docker service names, localhost), IP literals and local-only suffixes.
const internal = (host) => !host.includes(".") || /^[\d.]+$/.test(host) || host.startsWith("[")
  || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host);

const routed = new WeakSet();
const watched = new WeakSet();

/** Whether the tab's top frame may open url (a URL): a device it may reach, or an allowed site off the internal network. */
const opens = (url) => /^https?:$/.test(url.protocol) && (!!deviceFor(url) || (!internal(url.hostname) && allowed(url)));

// What a page on a site that isn't allowed shows instead (no script, nothing loaded): which address to ask for.
const escape = (t) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const blockedPage = (origin) => `<!doctype html><meta charset="utf-8"><title>${escape(origin)} is not allowed</title>
<h1>${escape(origin)} is not one of the sites this browser may open</h1>
<p>Agent: call <b>request_site</b> with <code>${escape(origin)}</code> and why you need it (it asks for its main domain, with every subdomain).
The human approves it in the chat; then the browser restarts in a few seconds (sign-ins are kept) and you open this page again.</p>`;

const blockedHeaders = { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'", "cache-control": "no-store" };

/** Server redirects in this tab's top frame: followed only to a site it may open. */
async function watchRedirects(page) {
  if (watched.has(page)) return;
  watched.add(page);
  const cdp = await page.context().newCDPSession(page);
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const top = frameTree.frame.id; // the same for the tab's whole life
  cdp.on("Fetch.requestPaused", (e) => {
    const go = () => cdp.send("Fetch.continueRequest", { requestId: e.requestId }).catch(() => {});
    const status = e.responseStatusCode ?? 0;
    if (e.frameId !== top || status < 300 || status > 399) return go();
    const location = (e.responseHeaders ?? []).find((h) => h.name.toLowerCase() === "location")?.value;
    let to;
    try { to = new URL(location, e.request.url); } catch { return go(); } // no usable Location: Chromium shows the response
    if (opens(to)) return go();
    const origin = /^https?:$/.test(to.protocol) ? to.origin : `${to.protocol}…`;
    return cdp.send("Fetch.fulfillRequest", { requestId: e.requestId, responseCode: 403,
      responseHeaders: Object.entries(blockedHeaders).map(([name, value]) => ({ name, value })),
      body: Buffer.from(blockedPage(origin)).toString("base64") }).catch(go);
  });
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Response" }] });
}

// ---------- logins: typed only on their own site ----------

/** The logins this browser holds, { NAME: value }, read the way Playwright reads its --secrets file. */
const secrets = (() => {
  const file = process.argv.find((a) => a.startsWith("--secrets="))?.slice("--secrets=".length);
  if (!file) return {};
  const text = readFileSync(file, "utf8");
  try { // Playwright's own parser, from the server running this file
    const from = require.main?.filename ?? process.argv[1];
    return require(require.resolve("playwright-core/lib/utilsBundle", { paths: [path.dirname(from)] })).dotenv.parse(text);
  } catch { // the vault writes NAME=value, the value bare or in quotes it doesn't contain
    return Object.fromEntries(text.split("\n").map((l) => /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(l)).filter(Boolean)
      .map(([, n, v]) => [n, /^(['"`])([\s\S]*)\1$/.exec(v.trim())?.[2] ?? v.trim()]));
  }
})();
let loginSites = {}; // { NAME: "https://www.olx.pt" or "http://192.168.1.20:80" or "" }, from the vault through the guard
try { loginSites = JSON.parse(process.env.BROWSER_LOGIN_SITES || "{}"); } catch { loginSites = {}; }

const loginIn = (value) => typeof value === "string" && value
  ? Object.keys(secrets).find((n) => secrets[n] && secrets[n] === value) : undefined;

/** The address a frame's content comes from: its own, or for about:blank and srcdoc frames, its parent's. */
function frameUrl(frame) {
  for (let f = frame; f; f = f.parentFrame()) {
    try { const u = new URL(f.url()); if (/^https?:$/.test(u.protocol)) return u; } catch { /* next */ }
  }
  return null;
}

/** Whether a login may be typed into a field on url: its site, or any allowed site for a login without one. */
function mayType(name, url) {
  if (!url) return false;
  const site = loginSites[name];
  if (!site) return !!deviceFor(url) || (!internal(url.hostname) && allowed(url));
  let s;
  try { s = new URL(site); } catch { return false; }
  if (/^[\d.]+$/.test(s.hostname)) return url.hostname === s.hostname && portOf(url) === portOf(s); // a device: that address
  const domain = domainOf(s.hostname);
  return !!domain && onDomain(url.hostname, [domain]) && (s.protocol === "http:" || url.protocol === "https:");
}

/**
 * Wraps the two calls Playwright types through (Locator.fill and pressSequentially end in Frame.fill and Frame.type):
 * when the value is a login, the field is looked up first and its frame's site checked. The server and this file run
 * the same Playwright, so its classes are the ones the page uses.
 */
function guardLogins(page) {
  const Frame = page.mainFrame().constructor;
  if (Frame.prototype.__loginsOnTheirSite || !Object.keys(secrets).length) return;
  for (const method of ["fill", "type"]) {
    const original = Frame.prototype[method];
    if (typeof original !== "function") { console.error(`navigation.cjs: Frame.${method} is missing: logins can't be checked`); continue; }
    Frame.prototype[method] = async function (selector, value, options = {}) {
      const name = loginIn(value);
      if (name) {
        const handle = await this.locator(selector).elementHandle({ timeout: options.timeout });
        const url = frameUrl(await handle.ownerFrame());
        await handle.dispose().catch(() => {});
        if (!mayType(name, url)) {
          const where = loginSites[name] ? (() => { try { return new URL(loginSites[name]).host; } catch { return loginSites[name]; } })() : "the sites this browser may open";
          throw new Error(`${name} is a login for ${where}: it is typed only into fields on that site, and this field is on ${url ? url.host : "a page without an address"}. ` +
            "Open the site's own sign-in page and type it there.");
        }
      }
      return original.call(this, selector, value, options);
    };
  }
  Frame.prototype.__loginsOnTheirSite = true;
}

exports.default = async ({ page }) => { // Playwright calls the default export, for every tab
  guardLogins(page);
  const context = page.context();
  // The page rule first: if anything below fails, the tab still opens only what it may.
  if (!routed.has(context)) {
    routed.add(context); // one rule per browser context covers its tabs and popups
    context.on("page", (p) => watchRedirects(p).catch((e) => console.error(`navigation.cjs: redirects aren't watched in a tab: ${e.message}`)));
    await installRoute(context);
  }
  await watchRedirects(page).catch((e) => console.error(`navigation.cjs: redirects aren't watched in a tab: ${e.message}`));
};

function installRoute(context) {
  return context.route("**", (route) => {
    const request = route.request();
    let url;
    try { url = new URL(request.url()); } catch { return route.abort("blockedbyclient"); }
    if (!/^https?:$/.test(url.protocol)) return route.abort("blockedbyclient");
    const device = deviceFor(url);
    if (device) {
      // A device that speaks https is opened as http://: the gateway does the https (its certificate is often self-signed).
      if (url.protocol === "https:" && device.tls) {
        url.protocol = "http:";
        return route.fulfill({ status: 307, headers: { location: url.href.replace(/^http:\/\/([^/]+)/, `http://${device.host}:${device.port}`) } });
      }
      return route.continue();
    }
    if (internal(url.hostname)) return route.abort("blockedbyclient");
    const topLevel = request.isNavigationRequest() && !request.frame().parentFrame();
    if (topLevel && !allowed(url)) {
      return route.fulfill({ status: 403, body: blockedPage(url.origin), headers: blockedHeaders })
        .catch(() => route.abort("blockedbyclient").catch(() => {}));
    }
    return route.continue();
  });
}
