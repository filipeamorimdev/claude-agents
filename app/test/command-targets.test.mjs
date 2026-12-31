// node --test: which devices an approval card shows for a command (lan.mjs commandTargets).
import test from "node:test";
import assert from "node:assert/strict";
import { commandTargets } from "../lan.mjs";

const T = [
  { id: "router", name: "Router", host: "10.0.0.1", port: 8443, mode: "full" },
  { id: "dns", name: "DNS", host: "10.0.0.99", port: 22, mode: "full" },
  { id: "truenas", name: "TrueNAS", host: "10.0.0.10", port: 22, mode: "full" },
  { id: "portainer", name: "Portainer", host: "10.0.0.10", port: 31015, mode: "full" },
  { id: "scrutiny", name: "Scrutiny", host: "10.0.0.10", port: 10002, mode: "read" },
  { id: "web", name: "Web", host: "10.0.0.20", port: 80, mode: "read" },
];
const ids = (cmd) => commandTargets(cmd, T).targets.map((t) => t.id);

test("lan-ssh: the device it signs in to, not the others on that machine", () => {
  assert.deepEqual(ids("lan-ssh truenas uptime"), ["truenas"]);
  assert.deepEqual(ids("lan-ssh -l root --login TRUENAS_SSH_PASSWORD truenas df -h"), ["truenas"]);
  assert.deepEqual(ids("lan-ssh --login=X -- 10.0.0.10 df -h"), ["truenas"]);
  assert.deepEqual(ids("lan-ssh truenas uptime; lan-ssh 'dns' uptime"), ["dns", "truenas"]);
  assert.deepEqual(ids("sh -c 'lan-ssh dns uptime'"), ["dns"]);
});

test("a device another one is told to talk to shows too", () => {
  assert.deepEqual(ids("lan-ssh -l root --login P truenas dig agents.home @10.0.0.99 +short +tries=1 +time=3"), ["dns", "truenas"]);
  assert.deepEqual(ids("lan-ssh truenas ssh root@10.0.0.99 reboot"), ["dns", "truenas"]);
});

test("an address with a port is that one", () => {
  assert.deepEqual(ids("lan curl -s http://10.0.0.10:10002/api/summary"), ["scrutiny"]);
  assert.deepEqual(ids("lan curl -s http://10.0.0.20/"), ["web"]);
  assert.deepEqual(ids("lan-connect 10.0.0.10 31015"), ["portainer"]);
  assert.deepEqual(ids("lan curl http://10.0.0.10:9999/"), []); // not granted: the gateway refuses it
  assert.deepEqual(ids("lan nmap 10.0.0.1"), ["router"]);
});

test("a longer address isn't a shorter one, and a name alone isn't a device", () => {
  assert.deepEqual(ids("ping 10.0.0.100; ping 110.0.0.1"), []);
  assert.deepEqual(ids("cat truenas.txt"), []);
});

test("a device picked as the command runs is said to be open", () => {
  assert.equal(commandTargets('for d in truenas dns; do lan-ssh "$d" uptime; done', T).open, true);
  assert.equal(commandTargets("lan-ssh truenas uptime", T).open, false);
  assert.deepEqual(commandTargets("df -h", T), { targets: [], open: false });
});
