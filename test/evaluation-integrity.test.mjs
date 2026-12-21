// Regression cases for the boundary between a run, its judge and its recorded history.
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, readdirSync, renameSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { llm } from "./fake-llm.mjs";
import {
  REPO_ROOT, createProjectFixture, readJson, readText, writeJson, writeText,
} from "./helpers.mjs";
import {
  addVersion, inputMarkOf, projectsDir, readHistory, replayProgram, rollbackProject,
  runProgram, setForProject, updateProject,
} from "../packages/runtime/dist/index.js";

// helpers.mjs supplies a temporary home per test file. Each case owns its
// projects, and even an unexpected repair can never call a live provider.
function project(name, source, fields = {}, args = {}) {
  const dir = join(projectsDir(), name);
  createProjectFixture(dir, { programSource: source });
  writeJson(join(dir, "meta.json"), { input: { prompt: name, args }, ...fields });
  return dir;
}

function example(name, as) {
  const dir = join(projectsDir(), as);
  cpSync(join(REPO_ROOT, "examples", name), dir, { recursive: true });
  return dir;
}

function run(projectDir, options = {}) {
  return runProgram({ projectDir, maxRepairAttempts: 0, timeout: 60_000, ...options });
}

const answers = n => `import { ctx } from "@trama-dev/runtime"; await ctx.done({ n: ${n} });`;
const sourceOf = dir => readText(join(dir, "program.ts"));
const versionsOf = dir => readHistory(dir, { runs: 0 });

test("a writer in flight cannot undo a newer rollback or settings edit, or claim the newer version as its parent", async (t) => {
  const dir = project("changing", answers(1));
  await run(dir);
  const other = await addVersion("changing", answers(2));
  let calls = 0;
  t.mock.method(llm, "ask", async () => {
    if (++calls === 1) await rollbackProject("changing", other.version);
    else await setForProject("changing", "args.colour", "green");
    return answers(3);
  });
  const change = () => updateProject("changing", "Write three", { returns: { n: "number" } });
  await assert.rejects(change, /changed while preparing/);
  await assert.rejects(change, /changed while preparing/);
  assert.equal(calls, 2);
  assert.equal(sourceOf(dir), answers(2));
  const meta = readJson(join(dir, "meta.json"));
  assert.deepEqual(meta.input.args, { colour: "green" });
  assert.equal(meta.returns, undefined);
  const { current, versions } = await versionsOf(dir);
  assert.equal(current, 3);
  assert.deepEqual(versions.map(v => [v.reason, v.parent]), [["found", undefined], ["update", 1], ["rollback", undefined]]);
  assert.equal(existsSync(join(dir, "history", ".set")), false);
});

test("a handed-in version validated against stale settings is not recorded", async (t) => {
  const dir = project("validating", answers(1));
  t.mock.method(llm, "ask", async () => {
    await setForProject("validating", "args.changed", "yes");
    return "ok";
  });
  await assert.rejects(addVersion("validating", `
    import { agent, ctx } from "@trama-dev/runtime";
    await ctx.done({ result: await agent.instruct("validate") });
  `), /changed while preparing/);
  assert.equal((await versionsOf(dir)).versions.length, 1);
  assert.equal(sourceOf(dir), answers(1));
  assert.equal(readJson(join(dir, "meta.json")).input.args.changed, "yes");
});

test("the program, checker and input mark use the admitted snapshot even if defaults and caller data change", async (t) => {
  const args = { detail: { word: "before" }, extra: "judge only" };
  const dir = project("admission", `
    import { ctx, agent } from "@trama-dev/runtime";
    await agent.instruct("change defaults here");
    await ctx.done({ received: ctx.input.args });
  `, { parameters: { count: "number", detail: "object" } }, { count: "2" });
  const checkWith = project("admission-judge", `
    import { ctx } from "@trama-dev/runtime";
    await ctx.done({ ok: true, notes: JSON.stringify(ctx.input.args.args) });
  `);
  const original = await inputMarkOf(dir, args);
  t.mock.method(llm, "ask", async () => {
    args.detail.word = "after";
    await setForProject("admission", "args.count", "3");
    return "changed";
  });
  const result = await run(dir, { args, checkWith });
  const received = { count: 2, detail: { word: "before" } };
  assert.deepEqual(result.result, { received });
  assert.deepEqual(JSON.parse(result.check.notes), { ...received, extra: "judge only" });
  assert.equal((await readHistory(dir)).runs.at(-1).input, original);
  assert.notEqual(await inputMarkOf(dir, args), original);
  assert.equal(readJson(join(dir, "meta.json")).input.args.count, 3);
});

test("a checker sees the numbered program and its own contract, before as well as after promotion", async () => {
  const dir = project("numbered", answers(1), { returns: { n: "number" } });
  const checkWith = project("inspect-source", `
    import { ctx, workspace } from "@trama-dev/runtime";
    const source = await workspace.read("program.ts");
    const meta = JSON.parse(await workspace.read("meta.json"));
    await ctx.done({ ok: ctx.input.args.result.word === "candidate",
      notes: JSON.stringify([source, meta.returns]) });
  `);
  const candidate = 'import { ctx } from "@trama-dev/runtime"; await ctx.done({ word: "candidate" });';
  const returns = { word: "string" };
  const { version } = await addVersion("numbered", candidate, { returns });
  const check = async options => {
    const result = await run(dir, { checkWith, ...options });
    assert.equal(result.check.ok, true);
    assert.deepEqual(JSON.parse(result.check.notes), [candidate, returns]);
  };
  await check({ version });
  assert.equal(sourceOf(dir), answers(1));
  assert.deepEqual(readJson(join(dir, "meta.json")).returns, { n: "number" });
  await rollbackProject("numbered", version);
  await check({});
});

test("natural completion must satisfy returns, while no contract, json and explicit yields still work", async () => {
  const empty = "export {};";
  const dir = project("implicit", empty, { returns: { n: "number" } });
  const r = await run(dir);
  assert.equal(r.status, "failed");
  assert.match(r.reason, /result does not fit/);
  await assert.rejects(addVersion("implicit", empty), /result does not fit/);
  assert.deepEqual(await run(project("plain-exit", empty)), { status: "done" });
  assert.deepEqual(await run(project("json-exit", empty, { returns: "json" })), { status: "done" });
  const yielding = project("yield-exit", 'import { ctx } from "@trama-dev/runtime"; await ctx.yield("pause");', { returns: { n: "number" } });
  assert.equal((await run(yielding)).status, "yielded");
});

test("an explicitly declared __proto__ argument survives fitting, setting and IPC", async () => {
  const key = "__proto__";
  const dir = project("literal-key", `
    import { ctx } from "@trama-dev/runtime";
    await ctx.done({ own: Object.hasOwn(ctx.input.args, "__proto__"), value: ctx.input.args["__proto__"] });
  `, { parameters: { [key]: "string" } });
  await setForProject("literal-key", "args." + key, "default");
  assert.deepEqual((await run(dir)).result, { own: true, value: "default" });
  assert.deepEqual((await run(dir, { args: { [key]: "override" } })).result, { own: true, value: "override" });
});

test("replay of createWorkspace matches recorded reads without recreating a missing directory", async () => {
  const where = join(projectsDir(), "replay-workspace");
  const dir = project("replay-creation", `
    import { ctx } from "@trama-dev/runtime";
    import { createWorkspace } from "@trama-dev/runtime/runner";
    const space = createWorkspace(${JSON.stringify(where)});
    await ctx.done({ files: await space.list("*") });
  `);
  assert.deepEqual((await run(dir)).result, { files: [] });
  renameSync(where, where + "-moved");
  const replay = await replayProgram({ projectDir: dir });
  assert.equal(replay.same, true);
  assert.equal(replay.answered, 1);
  assert.equal(existsSync(where), false);
});

test("verdict reuse distinguishes output contracts even when the source and input are identical", async (t) => {
  const dir = project("projection", answers(1));
  project("projection-check", 'import { ctx } from "@trama-dev/runtime"; await ctx.done({ ok: ctx.input.args.result.n === 1 });');
  const loop = example("improve-by-check", "projection-loop");
  const round = () => run(loop, { args: { project: "projection", check: "projection-check", inputs: [{}] } });
  t.mock.method(llm, "ask", async () => "NO PROGRAM: no update");
  assert.equal((await round()).result.before.ok, 1);
  const v = await addVersion("projection", answers(1), { returns: { "different?": "number" } });
  await rollbackProject("projection", v.version);
  assert.equal((await round()).result.before.ok, 0);
  assert.equal((await readHistory(dir)).runs.length, 2);
  await rollbackProject("projection", 1);
  assert.equal((await round()).result.before.ok, 1);
  assert.equal((await readHistory(dir)).runs.length, 2);
});

test("task fingerprints distinguish a new path, same-length edits and ambiguous links, and replay never re-reads the task", async (t) => {
  const target = project("tasks", `
    import { ctx, workspace } from "@trama-dev/runtime";
    await ctx.done({ text: await workspace.read("word") });
  `);
  project("task-check", 'import { ctx } from "@trama-dev/runtime"; await ctx.done({ ok: ctx.input.args.result.text === "yes" });');
  const loop = example("improve-by-check", "task-loop");
  const first = join(projectsDir(), "one"), second = join(projectsDir(), "two");
  writeText(join(first, "word"), "yes");
  writeText(join(second, "word"), "yes");
  t.mock.method(llm, "ask", async () => "NO PROGRAM: no update");
  const round = async (from, ok, count) => {
    const result = await run(loop, { args: { project: "tasks", check: "task-check", inputs: [{}], from } });
    assert.equal(result.status, "done", result.reason);
    assert.equal(result.result.before.ok, ok);
    assert.equal((await readHistory(target)).runs.length, count);
  };
  await round(first, 1, 1);
  await round(first, 1, 1);
  await round(second, 1, 2);
  writeText(join(second, "word"), "nay");
  await round(second, 0, 3);
  symlinkSync("word", join(second, "alias"));
  await round(second, 0, 4);
  await round(second, 0, 5);
  const last = (await readHistory(loop)).runs.at(-1).run;
  renameSync(second, second + "-moved");
  assert.equal((await replayProgram({ projectDir: loop, run: last })).same, true);
  assert.equal((await readHistory(target)).runs.length, 5);
});

const scribe = `
  import { ctx, agent } from "@trama-dev/runtime";
  await ctx.done({ program: await agent.instruct(ctx.input.args.prompt) });
`;

test("a rejected trial start never supplies a candidate and removes its reservation", async (t) => {
  const trial = example("write-by-trial", "trial-refused");
  project("refused-scribe", scribe);
  const copy = project("trial-copy", answers(1), { parameters: { n: "number" } });
  const ask = t.mock.method(llm, "ask", async () => answers(2));
  writeText(join(trial, "work", "user-file.txt"), "preserve");
  const result = await run(trial, { workspaceDir: copy, args: {
    prompt: "write", writer: "refused-scribe", copy, inputs: [{ n: "invalid" }],
  } });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /trial run could not be begun.*arguments do not fit/is);
  assert.equal(result.result, undefined);
  assert.equal(ask.mock.callCount(), 1);
  assert.deepEqual(readdirSync(join(trial, "work")), ["user-file.txt"]);
  assert.equal(sourceOf(copy), answers(1));
});

test("concurrent trials use separate directories, repeat from the same state and preserve distinct notes", async (t) => {
  const trial = example("write-by-trial", "trial-overlap");
  project("overlap-scribe", scribe);
  project("overlap-judge", `
    import { ctx } from "@trama-dev/runtime";
    const n = ctx.state.n = (ctx.state.n ?? 0) + 1;
    await ctx.done({ ok: ctx.input.args.result.n === 1, notes: "observation-" + n });
  `);
  const stateful = `import { ctx } from "@trama-dev/runtime";
    ctx.state.n = (ctx.state.n ?? 0) + 1;
    await ctx.done({ n: ctx.state.n });`;
  const tryOne = name => {
    const copy = project("copy-" + name, answers(0));
    return run(trial, { workspaceDir: copy, args: {
      prompt: name, copy, writer: "overlap-scribe", check: "overlap-judge", runs: 2, inputs: [{}],
    } });
  };
  const observed = [];
  let nested;
  t.mock.method(llm, "ask", async prompt => {
    const source = stateful + "\n// " + prompt.split("\n")[0];
    if (prompt.includes("Now choose")) {
      const path = prompt.match(/kept at (.*version-1\.ts):/)[1];
      observed.push({ path, prompt });
      // Hold the first writer at its choice, with its copies still in use.
      if (prompt.startsWith("outer")) nested = await tryOne("inner");
      return readText(path);
    }
    return source;
  });
  const outer = await tryOne("outer");
  assert.deepEqual([outer.status, nested?.status], ["done", "done"]);
  assert.deepEqual([outer.result.program, nested.result.program], [stateful + "\n// outer", stateful + "\n// inner"]);
  assert.equal(new Set(observed.map(x => x.path)).size, 2);
  assert.match(observed[0].prompt, /2 of 2 runs found good.*observation-1.*observation-2/);
  assert.match(observed[1].prompt, /2 of 2 runs found good.*observation-3.*observation-4/);
  assert.deepEqual(readdirSync(join(trial, "work")), ["version-1.ts"]);
  assert.deepEqual(readdirSync(trial).filter(n => n.startsWith(".trama-trial-")), []);
});
