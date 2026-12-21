import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { cpSync, readdirSync } from "node:fs";
import { llm } from "./fake-llm.mjs";
import { REPO_ROOT, createProjectFixture, readText, writeText, readJson, writeJson } from "./helpers.mjs";
import {
  addVersion, projectsDir, readHistory, replayProgram, rollbackProject, runProgram,
} from "../packages/runtime/dist/index.js";

const program = value => `import { ctx } from "@trama-dev/runtime"; await ctx.done({ value: "${value}" });`;
const base = program("base"), other = program("other"), candidate = program("candidate");

async function scene(t, name, during) {
  const at = label => join(projectsDir(), name + "-" + label);
  const project = name + "-worker";
  const worker = at("worker");
  createProjectFixture(worker, { programSource: base });
  createProjectFixture(at("judge"), { programSource: `
    import { ctx, agent } from "@trama-dev/runtime";
    const { value } = ctx.input.args.result;
    await agent.instruct(value);
    await ctx.done({ ok: value === "candidate", notes: "judged " + value });
  ` });
  createProjectFixture(at("writer"), { programSource: `
    import { ctx } from "@trama-dev/runtime";
    await ctx.done({ program: ${JSON.stringify(candidate)} });
  ` });
  cpSync(join(REPO_ROOT, "examples", "improve-by-check"), at("loop"), { recursive: true });
  const { version } = await addVersion(project, other);
  assert.equal(version, 2);
  const seen = [];
  t.mock.method(llm, "ask", async value => {
    seen.push(value);
    await during?.({ project, worker, value, version, seen });
    return "ok";
  });
  const round = (args = {}) => runProgram({
    projectDir: at("loop"), maxRepairAttempts: 0, timeout: 60_000,
    args: { project, check: name + "-judge", write: name + "-writer", inputs: [{}], ...args },
  });
  return {
    seen, worker, project, round, loop: at("loop"),
    current: () => readText(join(worker, "program.ts")),
    history: () => readHistory(worker),
  };
}

test("a newer version installed while the candidate is being judged survives promotion", async t => {
  const it = await scene(t, "race", async ({ project, version, value }) => {
    if (value === "candidate") await rollbackProject(project, version);
  });
  const result = await it.round();
  assert.deepEqual(it.seen, ["base", "candidate"]);
  assert.equal(it.current(), other);
  assert.equal(result.status, "done", result.reason);
  assert.equal(result.result.kept, false);
  assert.match(result.result.why, /changed|conflict/i);
  assert.deepEqual((await it.history()).versions.map(v => [v.reason, v.from]), [
    ["found", undefined], ["update", undefined], ["update", undefined], ["rollback", 2],
  ]);
});

test("a baseline changed by its own check is never silently relabelled as the new version", async t => {
  const it = await scene(t, "baseline", async ({ project, version, value }) => {
    if (value === "base") await rollbackProject(project, version);
  });
  const result = await it.round();
  assert.equal(it.current(), other);
  assert.equal(result.status, "done", result.reason);
  assert.equal(result.result.kept, false);
  assert.deepEqual(it.seen, ["base"]);
  assert.equal((await it.history()).versions.length, 3);
});

test("notes from the first run of a hand edit are not cached under a concurrent replacement", async t => {
  const it = await scene(t, "unrecorded", async ({ project, version, value }) => {
    if (value === "edited") await rollbackProject(project, version);
  });
  writeText(join(it.worker, "program.ts"), program("edited"));
  const result = await it.round();
  assert.equal(result.status, "done", result.reason);
  assert.equal(result.result.kept, false);
  assert.deepEqual(it.seen, ["edited"]);
  assert.equal(it.current(), other);
  assert.deepEqual(readJson(join(it.loop, "state.json")).notes, {});
});

test("once the live head changes, a passing candidate is not sent for further confirmation", async t => {
  const it = await scene(t, "confirm-stale", async ({ project, version, value }) => {
    if (value === "candidate") await rollbackProject(project, version);
  });
  const result = await it.round({ confirm: 2 });
  assert.equal(result.status, "done", result.reason);
  assert.equal(result.result.kept, false);
  assert.equal(it.current(), other);
  assert.deepEqual(it.seen, ["base", "candidate"]);
});

test("confirmation cannot overwrite a manual program or contract edit", async t => {
  for (const change of ["program", "contract"]) {
    const it = await scene(t, change, async ({ worker, seen }) => {
      if (seen.length !== 3) return;
      if (change === "program") writeText(join(worker, "program.ts"), other);
      else {
        const meta = join(worker, "meta.json");
        writeJson(meta, { ...readJson(meta), returns: { value: "string" } });
      }
    });
    const result = await it.round({ confirm: 1 });
    assert.deepEqual(it.seen, ["base", "candidate", "candidate"]);
    assert.equal(result.status, "done", result.reason);
    assert.equal(result.result.kept, false);
    assert.equal(result.result.confirmed, 1);
    assert.equal(it.current(), change === "program" ? other : base);
    if (change === "contract") assert.deepEqual(readJson(join(it.worker, "meta.json")).returns, { value: "string" });
    assert.equal((await it.history()).versions.length, 3);
  }
});

test("a round must start again even if two intervening rollbacks restore identical bytes", async t => {
  const it = await scene(t, "same-bytes", async ({ project, version, value }) => {
    if (value !== "candidate") return;
    await rollbackProject(project, version);
    await rollbackProject(project, 1);
  });
  const result = await it.round();
  assert.equal(result.status, "done", result.reason);
  assert.equal(result.result.kept, false);
  assert.match(result.result.why, /expected version 1, found 5/);
  assert.equal(it.current(), base);
  assert.equal((await it.history()).current, 5);
});

test("promotion refuses a substituted candidate even if the live version did not change", async t => {
  const it = await scene(t, "substituted", async ({ worker, value }) => {
    if (value === "candidate") writeText(join(worker, "history", "0003.ts"), other);
  });
  const result = await it.round();
  assert.equal(result.status, "done", result.reason);
  assert.equal(result.result.kept, false);
  assert.match(result.result.why, /source or contract/);
  assert.equal(it.current(), base);
  assert.equal((await it.history()).current, 1);
});

test("a guarded rollback compares the live head before a no-op and leaves ordinary rollback unconditional", async t => {
  const it = await scene(t, "guard");
  for (const ifCurrent of [undefined, 0, -1, 1.2, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1", null]) {
    await assert.rejects(rollbackProject(it.project, 2, { ifCurrent }), /positive version/);
  }
  await assert.rejects(rollbackProject(it.project, 2, {}), /positive version/);
  assert.equal(it.current(), base);
  await assert.rejects(rollbackProject(it.project, 1, { ifCurrent: 2 }), /expected version 2, found 1/);
  assert.deepEqual(await rollbackProject(it.project, 1, { ifCurrent: 1 }), { unchanged: true, version: 1 });
  assert.deepEqual(await rollbackProject(it.project, 2, { ifCurrent: 1 }), { version: 3, from: 2 });
  assert.equal(it.current(), other);
  await assert.rejects(rollbackProject(it.project, 1, { ifCurrent: 1 }), /expected version 1, found 3/);
  assert.deepEqual(await rollbackProject(it.project, 1), { version: 4, from: 1 });
  assert.equal(it.current(), base);
});

test("another aside is harmless and a promotion keeps the judged parent and candidate on record", async t => {
  const it = await scene(t, "beside", async ({ project, value }) => {
    if (value === "candidate") await addVersion(project, program("beside"));
  });
  const result = await it.round();
  assert.equal(result.status, "done", result.reason);
  assert.equal(result.result.kept, true);
  assert.equal(it.current(), candidate);
  const { current, versions } = await it.history();
  assert.equal(current, 5);
  assert.equal(versions[2].parent, 1);
  assert.equal(versions[3].aside, true);
  assert.equal(versions[4].from, 3);
});

test("a guarded promotion cannot silently drop a candidate's missing contract", async t => {
  const it = await scene(t, "lost-contract");
  const { version } = await addVersion(it.project, candidate, { returns: { value: "string" } });
  const { contract } = (await it.history()).versions.at(-1);
  assert.ok(contract);
  writeJson(join(it.worker, "history", "contracts", contract + ".json"), {});
  await assert.rejects(rollbackProject(it.project, version, { ifCurrent: 1 }), /source or contract/);
  assert.equal(it.current(), base);
  assert.equal((await it.history()).current, 1);
});

test("two rounds reaching a passing verdict together can promote only once, even with identical candidates", async t => {
  const both = Promise.withResolvers();
  let waiting = 0;
  const it = await scene(t, "two-rounds", async ({ value }) => {
    if (value !== "candidate") return;
    if (++waiting === 2) both.resolve();
    await both.promise;
  });
  const results = await Promise.all([it.round(), it.round()]);
  assert.equal(waiting, 2);
  for (const result of results) assert.equal(result.status, "done", result.reason);
  const rounds = results.map(r => r.result);
  assert.deepEqual(rounds.map(r => r.kept).sort(), [false, true]);
  assert.match(rounds.find(r => !r.kept).why, /expected version 1, found 5/);
  const { current, versions } = await it.history();
  assert.equal(current, 5);
  assert.equal(versions.at(-1).from, rounds.find(r => r.kept).to);
  assert.equal(it.current(), candidate);
});

test("the guarded promotion is journaled and a replay never reapplies it to a later head", async t => {
  const it = await scene(t, "replayed");
  const result = await it.round();
  assert.equal(result.result.kept, true);
  const journals = join(it.loop, "logs", "journal");
  const [file] = readdirSync(journals);
  const entries = readText(join(journals, file)).trim().split("\n").map(line => JSON.parse(line));
  const promotion = entries.find(e => e.kind === "call" && e.endpoint === "/project/rollback");
  assert.equal(promotion.request.ifCurrent, 1);
  assert.equal(promotion.request.version, 3);
  await rollbackProject(it.project, 2);
  const replay = await replayProgram({ projectDir: it.loop });
  assert.equal(replay.same, true);
  assert.equal((await it.history()).current, 5);
  assert.equal(it.current(), other);
});
