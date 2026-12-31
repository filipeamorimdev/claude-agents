// node --test: critical alerts (alerts.mjs), and the LAN gateway calling Home Assistant's webhook for them (lan.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { lanClient } from "../lan.mjs";
import { alertView, alertWatch, parseAddress, saveAlert, removeAlert, testAlert, ALERT_AFTER_MS, ALERT_EVERY_MS } from "../alerts.mjs";

const MIN = 60e3;
const fakeStore = () => {
  const meta = new Map(), events = [];
  return { events, getMeta: (k) => meta.get(k), setMeta: (k, v) => meta.set(k, String(v)), event: (...e) => events.push(e),
    get: (name) => ({ name, displayName: name === "alpha" ? "Alpha the first" : null }) };
};
const fakeLan = () => {
  const lan = { sent: [], fail: null, setAlert: async (a) => ({ alert: a, webhook: "agents-xyz" }), removeAlert: async () => {},
    sendAlert: async (d) => { if (lan.fail) throw new Error(lan.fail); lan.sent.push(d); } };
  return lan;
};
const setUp = async () => {
  const store = fakeStore(), lan = fakeLan(), clock = { t: 1e12 }, logs = [];
  await saveAlert(store, lan, { address: "192.168.1.50:8123", link: "https://agents.example/x?y" }, "human");
  const watch = (agent, minutes = 30) => alertWatch(store, lan, { agent, until: clock.t + minutes * MIN, now: () => clock.t }, (...l) => logs.push(l));
  return { store, lan, clock, logs, watch };
};

test("Home Assistant's address, however it was typed", () => {
  assert.deepEqual(parseAddress(" 192.168.1.50 "), { host: "192.168.1.50", port: 8123, tls: false });
  assert.deepEqual(parseAddress("192.168.1.50:80"), { host: "192.168.1.50", port: 80, tls: false });
  assert.deepEqual(parseAddress("https://192.168.1.50:443/lovelace/0"), { host: "192.168.1.50", port: 443, tls: true });
  for (const bad of ["", "ftp://192.168.1.50", "a b", null]) assert.equal(parseAddress(bad), null);
});

test("it rings once, only after the wait, and says no more than who is waiting", async () => {
  const { lan, clock, watch } = await setUp(), ring = watch("alpha");
  assert.equal(ring(), null);
  clock.t += ALERT_AFTER_MS - 1; assert.equal(ring(), null);
  clock.t += 1; await ring();
  clock.t += 20 * MIN; assert.equal(ring(), null);
  assert.deepEqual(lan.sent, [{ title: "Alpha the first is waiting for you", message: "Open Agents to answer.", url: "https://agents.example/#agent=alpha" }]);
});

test("a request that doesn't wait long rings half-way", async () => {
  const { lan, clock, watch } = await setUp(), ring = watch("alpha", 1);
  clock.t += MIN / 2; await ring();
  assert.equal(lan.sent.length, 1);
});

test("several agents waiting ring once, then again only later", async () => {
  const { lan, clock, watch } = await setUp(), a = watch("alpha"), b = watch("beta");
  clock.t += ALERT_AFTER_MS;
  const first = a();
  assert.equal(b(), null, "not even while the first is being sent");
  await first;
  clock.t += ALERT_EVERY_MS - 1; assert.equal(b(), null);
  clock.t += 1; await b();
  assert.deepEqual(lan.sent.map((s) => s.title), ["Alpha the first is waiting for you", "beta is waiting for you"]);
});

test("one that couldn't be sent is tried again a minute later, and shows why", async () => {
  const { store, lan, clock, logs, watch } = await setUp(), ring = watch("alpha");
  lan.fail = "Can't reach Home Assistant"; clock.t += ALERT_AFTER_MS; await ring();
  assert.equal(alertView(store).lastError, "Can't reach Home Assistant");
  assert.match(logs[0][1], /could not ring for alpha/);
  lan.fail = null; assert.equal(ring(), null);
  clock.t += MIN; await ring();
  assert.equal(lan.sent.length, 1);
  assert.equal(alertView(store).lastError, null);
});

test("off means off, also for a request that was already waiting", async () => {
  const { store, lan, clock, watch } = await setUp(), ring = watch("alpha");
  await removeAlert(store, lan, "human");
  clock.t += 5 * MIN; assert.equal(ring(), null);
  assert.equal(alertView(store), null);
  await assert.rejects(testAlert(store, lan), /off/);
  assert.deepEqual(store.events.map((e) => e[1]), ["alert-on", "alert-off"]);
});

test("the webhook's id isn't kept in the app or shown by it", async () => {
  const { store } = await setUp();
  assert.ok(!store.getMeta("alert").includes("agents-xyz"));
  assert.ok(!JSON.stringify([alertView(store), store.events]).includes("agents-xyz"));
});

// ---------- the real gateway, with a stand-in for Home Assistant ----------
const APP = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const freePort = () => new Promise((r) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });

test("the gateway calls the webhook for the app only, and gives no agent a way there", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "alerts-")), KEY = path.join(dir, "control.key"), PUB = path.join(dir, "control.pub");
  execFileSync(process.execPath, [path.join(APP, "control.mjs"), "keygen", KEY, PUB]);
  process.env.CONTROL_KEY = KEY;
  const LAN = path.join(dir, "lan"), STORE = path.join(LAN, "lan.json"); mkdirSync(LAN);
  const port = await freePort(), url = `http://127.0.0.1:${port}`, lan = lanClient(url);
  let gateway;
  const start = async () => {
    gateway = spawn(process.execPath, [path.join(APP, "lan.mjs")], { stdio: "ignore", env: { ...process.env, LAN_DIR: LAN, LAN_PORT: String(port), LAN_TMP: dir, CONTROL_PUB: PUB } });
    for (let i = 0; i < 50; i++) { try { if ((await fetch(`${url}/health`)).ok) return; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 100)); }
    throw new Error("the gateway didn't start");
  };
  t.after(() => gateway?.kill());
  await start();

  const got = []; let status = 200;
  const ha = http.createServer((req, res) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => { got.push({ method: req.method, url: req.url, body: b && JSON.parse(b) }); res.writeHead(status).end(); }); });
  ha.listen(0, "127.0.0.1"); await once(ha, "listening");
  t.after(() => { ha.closeAllConnections(); ha.close(); });

  await assert.rejects(lan.sendAlert({ title: "x" }), /aren't set up/);
  for (const host of ["8.8.8.8", "homeassistant.local", "127.0.0.1", "192.168.1.0/24"]) await assert.rejects(lan.setAlert({ host, port: 8123 }), /host:/);
  const { alert, webhook } = await lan.setAlert({ host: "192.168.1.50", port: 8123, tls: false });
  assert.deepEqual(alert, { host: "192.168.1.50", port: 8123, tls: false });
  assert.match(webhook, /^agents-[\w-]{32}$/);
  assert.ok(!readFileSync(STORE, "utf8").includes(webhook), "encrypted on disk");
  assert.ok(!JSON.stringify(await lan.state()).includes(webhook), "never shown again");
  assert.equal((await fetch(`${url}/_control/alert`, { method: "POST", body: "{}" })).status, 403, "unsigned");
  assert.deepEqual(await lan.forAgent("alpha"), []);
  assert.equal(await lan.open("alpha", "full", 60), null);

  // Point the saved alert at the stand-in: a gateway never accepts a loopback address from the app.
  gateway.kill(); await once(gateway, "exit");
  const db = JSON.parse(readFileSync(STORE, "utf8"));
  Object.assign(db.alert, { host: "127.0.0.1", port: ha.address().port });
  writeFileSync(STORE, JSON.stringify(db));
  await start();
  await lan.sendAlert({ title: "Alpha\nis waiting", message: "Open", url: "https://agents.example/#agent=alpha" });
  assert.deepEqual(got, [{ method: "POST", url: `/api/webhook/${webhook}`, body: { title: "Alpha is waiting", message: "Open", url: "https://agents.example/#agent=alpha" } }]);
  status = 405; await assert.rejects(lan.sendAlert({ title: "x" }), /answered 405/);

  await lan.removeAlert();
  assert.equal((await lan.state()).alert, null);
  await assert.rejects(lan.sendAlert({ title: "x" }), /aren't set up/);
});
