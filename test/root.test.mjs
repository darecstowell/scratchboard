import assert from "node:assert/strict";
import { join } from "node:path";
import { test, writeRepo } from "./context.mjs";
import { resolveRoot } from "../src/root.mjs";

const DIRS = ["repo/deep/deeper", "repo/.git"];

const tree = (t, files = {}, extra = []) => writeRepo(t, files, { dirs: [...DIRS, ...extra] });

test("a config in the starting directory wins", async (t) => {
  const base = await tree(t, { "repo/deep/deeper/scratchboard.json": "{}" });
  const start = join(base, "repo", "deep", "deeper");
  const found = resolveRoot({}, start);
  assert.equal(found.root, start);
  assert.equal(found.configPath, join(start, "scratchboard.json"));
  assert.equal(found.source, "config");
});

test("a config in a parent directory is not discovered", async (t) => {
  const base = await tree(t, { "repo/scratchboard.json": "{}", "repo/deep/scratchboard.json": "{}" });
  const start = join(base, "repo", "deep", "deeper");
  const found = resolveRoot({}, start);
  assert.equal(found.root, join(base, "repo"));
  assert.equal(found.configPath, null);
  assert.equal(found.source, "git");
  assert.equal(found.startDir, start);
});

test("with no config the repo root wins", async (t) => {
  const base = await tree(t);
  const found = resolveRoot({}, join(base, "repo", "deep", "deeper"));
  assert.equal(found.root, join(base, "repo"));
  assert.equal(found.configPath, null);
  assert.equal(found.source, "git");
});

test("with no config and no git the current directory wins", async (t) => {
  const base = await tree(t, {}, ["loose"]);
  const found = resolveRoot({}, join(base, "loose"));
  assert.equal(found.root, join(base, "loose"));
  assert.equal(found.source, "cwd");
});

test("--config overrides the search and sets the root to its directory", async (t) => {
  const base = await tree(t, {
    "repo/scratchboard.json": "{}",
    "repo/other/scratchboard.json": "{}",
  });
  const found = resolveRoot(
    { config: "other/scratchboard.json" },
    join(base, "repo")
  );
  assert.equal(found.root, join(base, "repo", "other"));
  assert.equal(found.source, "flag");
});

test("--config names a missing file by the path the user typed", async (t) => {
  const base = await tree(t);
  assert.throws(
    () => resolveRoot({ config: "nope/scratchboard.json" }, join(base, "repo")),
    /no config at nope\/scratchboard\.json/
  );
});

test("--config on a directory is refused, not read as an empty config", async (t) => {
  const base = await tree(t, {}, ["repo/held"]);
  assert.throws(() => resolveRoot({ config: "held" }, join(base, "repo")), /no config at held/);
  assert.throws(() => resolveRoot({ config: "." }, join(base, "repo")), /no config at \./);
});
