// Critical alerts through Home Assistant: when an agent has been waiting for you and you haven't answered, its
// iPhone app can ring even on silent or in Do Not Disturb. Web Push (notify.mjs) can't: iOS only lets apps Apple
// approved do that, and Home Assistant's is one.
//
// Off until you set it up in the chat (bell → Critical alerts). Then the LAN gateway (lan.mjs) calls one webhook on
// Home Assistant, and your automation there sends the alert. The webhook's id is made by the gateway and kept there,
// encrypted; here is only the address. No agent gets a way to Home Assistant from this, or a tool that rings.
//
// It rings only when a request is still open after ALERT_AFTER_MS (so not while you're in the chat answering), and at
// most once every ALERT_EVERY_MS for all agents: the first one already brings you to everything that's waiting.
// It says which agent and nothing else: unlike Web Push, it isn't encrypted end to end to the phone.

export const ALERT_AFTER_MS = 2 * 60e3;
export const ALERT_EVERY_MS = 10 * 60e3;
const RETRY_MS = 60e3;
const HA_PORT = 8123;

/** { host, port, tls, link, lastSentAt, lastError, rangAt } or null when critical alerts are off. */
const config = (store) => JSON.parse(store.getMeta("alert") || "null");
/** Change part of it, unless alerts were turned off meanwhile. */
const patch = (store, p) => { const c = config(store); if (c) store.setMeta("alert", JSON.stringify({ ...c, ...p })); };

/** What the UI shows. */
export const alertView = (store) => {
  const c = config(store);
  return c && { host: c.host, port: c.port, tls: c.tls, lastSentAt: c.lastSentAt ?? null, lastError: c.lastError ?? null };
};

/** "192.168.1.50", "192.168.1.50:8123" or "https://192.168.1.50:8123/..." as { host, port, tls }, or null. */
export function parseAddress(text) {
  const m = String(text ?? "").trim().match(/^(?:(https?):\/\/)?([^/:\s]+)(?::(\d{1,5}))?(?:\/\S*)?$/i);
  return m && { host: m[2], port: Number(m[3] ?? HA_PORT), tls: m[1]?.toLowerCase() === "https" };
}

/** Turn alerts on, or point them elsewhere. Returns the webhook's id, which nothing shows again. */
export async function saveAlert(store, lan, { address, link }, actor) {
  const a = parseAddress(address);
  if (!a) throw Object.assign(new Error("Home Assistant's address: its IP and port, e.g. 192.168.1.50:8123"), { code: 400 });
  let origin = "";
  try { const u = new URL(link); if (/^https?:$/.test(u.protocol)) origin = u.origin; } catch { /* an alert without a link */ }
  const { alert, webhook } = await lan.setAlert(a);
  store.setMeta("alert", JSON.stringify({ host: alert.host, port: alert.port, tls: alert.tls, link: origin }));
  store.event(actor, "alert-on", null, { host: alert.host, port: alert.port });
  return webhook;
}

export async function removeAlert(store, lan, actor) {
  await lan.removeAlert();
  store.setMeta("alert", "");
  store.event(actor, "alert-off", null, {});
}

async function send(store, lan, data) {
  try { await lan.sendAlert(data); } catch (e) { patch(store, { lastSentAt: new Date().toISOString(), lastError: e.message }); throw e; }
  patch(store, { lastSentAt: new Date().toISOString(), lastError: null });
}

/** Ring now, to see that it works. */
export async function testAlert(store, lan) {
  const c = config(store);
  if (!c) throw Object.assign(new Error("Critical alerts are off"), { code: 409 });
  await send(store, lan, { title: "Test alert", message: "Critical alerts from Agents reach this phone.", url: c.link ? `${c.link}/#devices` : "" });
}

/**
 * For one request that waits for you until `until` (ms): returns a function to call now and then while it's open.
 * It rings once, when it's time, and then returns a promise (which never rejects); otherwise null.
 */
export function alertWatch(store, lan, { agent, until, now = Date.now }, log) {
  let at = now() + Math.min(ALERT_AFTER_MS, (until - now()) / 2); // sooner when a request doesn't wait long (APPROVAL_TIMEOUT_MINUTES)
  let done = false;
  return () => {
    if (done || now() < at) return null;
    const c = config(store);
    if (!c || now() - (c.rangAt ?? 0) < ALERT_EVERY_MS) return null; // off, or it just rang for another: this one may ring later
    done = true;
    patch(store, { rangAt: now() }); // before sending, so two waiting agents don't both ring
    const name = String(store.get(agent)?.displayName || agent).slice(0, 60);
    return send(store, lan, { title: `${name} is waiting for you`, message: "Open Agents to answer.", url: c.link ? `${c.link}/#agent=${agent}` : "" })
      .then(() => log("alert", `rang for ${agent}`), (e) => {
        patch(store, { rangAt: c.rangAt ?? 0 });
        done = false; at = now() + RETRY_MS;
        log("alert", `could not ring for ${agent}: ${e.message}`);
      });
  };
}
