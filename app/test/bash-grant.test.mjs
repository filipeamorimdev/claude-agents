import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { openStore, validateAgent } from "../store.mjs";

const fresh = () => openStore(path.join(mkdtempSync(path.join(tmpdir(), "bash-grant-")), "agents.db"));
const agent = (store, name, tools) => {
  const { agent: a, errors } = validateAgent({ name, description: "test", prompt: "Runs the tests of this project every day.", tools }, "human");
  assert.deepEqual(errors ?? [], []);
  store.upsert(a, "human");
};

test("the Bash grant runs any command without asking, in the sandbox and without the human's network", () => {
  const store = fresh();
  agent(store, "with-bash", ["Read", "Bash"]);
  agent(store, "without-bash", ["Read"]);
  assert.deepEqual(store.autoApprove("with-bash", "npm test && rm -rf build"), { rules: [], lan: "none", bash: true });
  assert.equal(store.autoApprove("without-bash", "npm test && rm -rf build"), null);
});

test("the Bash grant asks again when the human set Bash to ask first", () => {
  const store = fresh();
  agent(store, "careful", ["Read", "Bash"]);
  store.setRule("careful", "Bash", "ask", "human");
  assert.equal(store.autoApprove("careful", "npm test"), null);
});
