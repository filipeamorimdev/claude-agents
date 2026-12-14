import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { insideWorkspace } from "../engine.mjs";

test("file tools stay in the agent's folder, links that lead out of it included", async () => {
  const data = mkdtempSync(path.join(tmpdir(), "links-"));
  const work = path.join(data, "workspaces", "bob");
  mkdirSync(path.join(work, "notes"), { recursive: true });
  mkdirSync(path.join(data, "home"));
  writeFileSync(path.join(data, "home", "control.key"), "secret");
  writeFileSync(path.join(work, "notes", "a.md"), "hi");
  symlinkSync(path.join(data, "home", "control.key"), path.join(work, "key"));      // a link to a file outside
  symlinkSync(path.join(data, "home"), path.join(work, "home"));                    // a link to a folder outside
  symlinkSync("notes/a.md", path.join(work, "inside"));                             // a link that stays inside
  const check = insideWorkspace(work);
  const allowed = async (input) => !(await check({ tool_input: input })).hookSpecificOutput;
  for (const ok of [{ file_path: "notes/a.md" }, { file_path: path.join(work, "notes", "a.md") }, { file_path: "inside" },
    { file_path: "new/file.md" }, { path: "notes" }, { pattern: "**/*.md" }, { notebook_path: "x.ipynb" }]) {
    assert.ok(await allowed(ok), JSON.stringify(ok));
  }
  for (const no of [{ file_path: "key" }, { file_path: "home/control.key" }, { file_path: "home/new-file" }, { path: "home" },
    { file_path: "../../home/control.key" }, { file_path: path.join(data, "agents.db") }, { file_path: "/etc/passwd" }]) {
    assert.ok(!(await allowed(no)), JSON.stringify(no));
  }
});
