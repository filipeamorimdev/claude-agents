import { test } from "node:test";
import assert from "node:assert/strict";
import { subnet, fromStack } from "../ui-server.mjs";

test("the chat refuses the stack's own containers, not the gateway or anyone else", () => {
  const nets = ["172.30.0.0/24", "172.30.1.0/24"].map(subnet);
  for (const other of ["172.30.0.5", "172.30.1.2", "::ffff:172.30.1.250", "172.30.0.254"]) assert.ok(fromStack(other, nets), other);
  // the networks' gateways (the published port, the host), the LAN, loopback, IPv6
  for (const ok of ["172.30.0.1", "::ffff:172.30.1.1", "192.168.1.20", "10.8.0.3", "127.0.0.1", "::1", "fe80::1", "", undefined]) {
    assert.ok(!fromStack(ok, nets), String(ok));
  }
  assert.equal(subnet("nonsense"), null);
  assert.equal(subnet("172.30.0.0/4"), null);
});
