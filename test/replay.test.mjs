import assert from "node:assert/strict";
import test, { after } from "node:test";
import { appendFileSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "fs";
import { join } from "path";
import { createServer } from "http";
import { llm } from "./fake-llm.mjs";
import { replayAll, replayProgram, runProgram, validateProgram } from "../packages/runtime/dist/runner.js";
import { createBackend } from "../packages/runtime/dist/runner-backend.js";
import { printJournals } from "../packages/runtime/dist/journal-view.js";
import { REPO_ROOT, captureConsole, cleanupTempDir, createProjectFixture, isAlive, makeTempDir, pidIn, runNodeCommand, waitFor } from "./helpers.mjs";

// A replay: a project's program run again with its calls answered from the record of an earlier run, and none of
// them carried out. Nothing is asked of a model, nothing is written to the project, nothing is spent: what comes of
// it is how far the program went the way it had gone, and where it left the record.
//
// (The model is a stand-in that exists while a run is recorded and at no other time: a replay that asked it
// anything would be answered "the test did not expect a request to the model", and would not go as recorded.)

const defaultsHome = makeTempDir("trama-replay-defaults-");
const realHome = process.env.HOME;
process.env.HOME = defaultsHome;
after(() => {
  process.env.HOME = realHome;
  cleanupTempDir(defaultsHome);
});

const reply = (content, stopReason = "stop") => ({
  role: "assistant", content, api: "an-api", provider: "p", model: "m", stopReason, timestamp: 7,
  usage: { input: 400, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 400, cost: { input: 0.4, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.4 } },
});
const says = (text) => reply([{ type: "text", text }]);
const lastSaid = (request) => { const { content } = request.context.messages.at(-1); return typeof content === "string" ? content : JSON.stringify(content); };

const project = (t, programSource) => {
  const projectDir = makeTempDir("trama-replay-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { programSource });
  return projectDir;
};
/** Run a project with the model stood in for, so that the run is on record — and with no model once it is. */
async function recorded(projectDir, stubs = {}, more = {}) {
  const original = { ...llm };
  Object.assign(llm, stubs);
  try {
    return await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 20_000, ...more });
  } finally {
    Object.assign(llm, original);
  }
}
const replay = (projectDir, more = {}) => replayProgram({ projectDir, ...more });
const journalDir = (projectDir) => join(projectDir, "logs", "journal");
const runsOf = (projectDir) => readdirSync(journalDir(projectDir)).sort().map((file) => file.replace(/\.jsonl$/, ""));
const recordsOf = (projectDir, run = runsOf(projectDir).at(-1)) =>
  readFileSync(join(journalDir(projectDir), `${run}.jsonl`), "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
const rewrite = (projectDir, run, change) =>
  writeFileSync(join(journalDir(projectDir), `${run}.jsonl`), change(recordsOf(projectDir, run)).map((record) => JSON.stringify(record)).join("\n") + "\n");
/** All that a project holds, but what its runtime is linked in by: each file by its path, with what is in it. */
function held(dir, under = "") {
  return readdirSync(join(dir, under)).sort().flatMap((name) => {
    const path = join(under, name);
    if (name === "node_modules") return [];
    return statSync(join(dir, path)).isDirectory() ? held(dir, path) : [[path, readFileSync(join(dir, path), "utf-8")]];
  });
}

const WORKS = `import { ctx, agent, tools } from "@trama-dev/runtime";
const messages: any[] = [{ role: "user", content: "Count." }];
const first = await agent.complete({ messages });
const ran = await tools.shell("echo ran >> ran.txt; echo out");
await tools.write("made.txt", "made by the program");
const read = await tools.read("made.txt");
let missing = "";
try { await tools.read("no-such.txt"); } catch (err: any) { missing = String(err.message); }
const failed = await tools.shell("echo no >&2; exit 3");
messages.push(first, { role: "user", content: ran.stdout + read });
const second: any = await agent.complete({ messages });
await ctx.log("nearly done");
await ctx.done({ said: second.content[0].text, ran: ran.stdout, read, missing, failed });
`;
const model = { complete: async (request) => says(`said to: ${lastSaid(request)}`) };

test("a run is replayed from its record: every call answered as it was and none carried out — nothing asked of a model, nothing written, the project as it was", async (t) => {
  const projectDir = project(t, WORKS);
  const first = await recorded(projectDir, model);
  const done = { said: "said to: out\nmade by the program", ran: "out\n", read: "made by the program", missing: "trama runtime error: Error: File not found: no-such.txt", failed: { exitCode: 3, stdout: "", stderr: "no\n" } };
  assert.deepEqual(first, { status: "done", result: done });
  assert.equal(readFileSync(join(projectDir, "ran.txt"), "utf-8"), "ran\n");

  // The project as it was before the run, as far as the run's own work goes: what it made is taken away again.
  rmSync(join(projectDir, "ran.txt"));
  rmSync(join(projectDir, "made.txt"));
  const before = held(projectDir), [run] = runsOf(projectDir);

  assert.deepEqual(await replay(projectDir), {
    run, attempt: 0, sameProgram: true,
    // (Seven calls of the program's to the world: what it says to its own run — a line logged, its end — is no part of them.)
    recorded: 7, answered: 7, unasked: 0, other: [],
    result: { status: "done", result: done }, recordedResult: { status: "done", result: done },
    sameEnd: true, same: true,
  });
  // Nothing was carried out — no command ran, no file was written — and nothing of the project is other than it
  // was: its state, its log, its journals (a replay is not a run of the project's, and leaves no journal).
  assert.deepEqual(held(projectDir), before);
  assert.deepEqual(runsOf(projectDir), [run]);

  // The run to answer from is the latest that is one: a validation since is not.
  await recorded(projectDir, model);
  const [, second] = runsOf(projectDir);
  const original = { ...llm };
  Object.assign(llm, model);
  try {
    await validateProgram(projectDir, createBackend({ provider: "fake", model: "plain" }), WORKS, { timeout: 20_000, maxRepairAttempts: 0, journalRuns: 20 });
  } finally {
    Object.assign(llm, original);
  }
  assert.equal(runsOf(projectDir).length, 3);
  assert.equal((await replay(projectDir)).run, second);
  // ...or the one that is named.
  assert.equal((await replay(projectDir, { run })).run, run);
  await assert.rejects(replay(projectDir, { run: "2020-01-01T00-00-00-000Z-aaaaaa" }), /No journal for run "2020-01-01T00-00-00-000Z-aaaaaa"/);
  const fresh = project(t, WORKS);
  await assert.rejects(replay(fresh), /No run of the project is on record/);
});

test("a journal is read as far as its records go: a last line cut off in the writing, and a line that is no record, are passed over — by a replay, and by what shows the run", async (t) => {
  const projectDir = project(t, `import { ctx, tools } from "@trama-dev/runtime";
const { stdout } = await tools.shell("echo out");
await ctx.done({ ran: stdout });
`);
  assert.deepEqual(await recorded(projectDir), { status: "done", result: { ran: "out\n" } });
  const [run] = runsOf(projectDir);
  const shown = async () => (await captureConsole("log", async () => printJournals(projectDir, "it", { run }))).messages.join("\n");
  const whole = await replay(projectDir), told = await shown();
  assert.deepEqual([whole.run, whole.sameProgram], [run, true]);
  assert.match(told, /echo out/);

  // Lines that are JSON and no record of anything — and, last, a record cut off in the writing.
  appendFileSync(join(journalDir(projectDir), `${run}.jsonl`), 'null\n7\n"a text"\n[1, 2]\n{"at":1,"kind":"ca');
  assert.deepEqual(await replay(projectDir), whole);
  assert.equal(await shown(), told);
});

test("a program that was changed is answered as far as it asks what was asked: where it first asks otherwise it has left the record, and the replay ends there, saying where", async (t) => {
  const projectDir = project(t, WORKS);
  await recorded(projectDir, model);
  const before = held(projectDir);
  const tried = (program, more = {}) => replay(projectDir, { program, ...more });

  // Another command: the first call is answered, and the second is where it leaves. The program is stopped there.
  const other = await tried(WORKS.replace("echo ran >> ran.txt; echo out", "echo other >> ran.txt; echo out"));
  assert.deepEqual({ ...other, left: { ...other.left, why: "" } }, {
    run: other.run, attempt: 0, sameProgram: false, recorded: 7, answered: 1, unasked: 6, other: [],
    left: { call: 2, endpoint: "/tools/shell", why: "" }, recordedResult: other.recordedResult, sameEnd: false, same: false,
  });
  assert.equal(other.left.why, `/command at character 5: asked "echo other >> ran.txt; echo out" | recorded "echo ran >> ran.txt; echo out"`);
  // (What is tried is given to the replay: the project's own program is as it was, and nothing of it has run.)
  assert.deepEqual(held(projectDir), before);

  // The same, a call answered wherever its kind is the recorded one, whatever it asks: it gets through what was
  // answered — which is another thing to know of it — and each call that asked otherwise is said.
  const loose = await tried(WORKS.replace("echo ran >> ran.txt; echo out", "echo other >> ran.txt; echo out"), { loose: true });
  // (It ended as recorded, and yet did not go as recorded: it asked otherwise on the way.)
  assert.deepEqual([loose.answered, loose.unasked, loose.left, loose.result.status, loose.sameEnd, loose.same], [7, 0, undefined, "done", true, false]);
  assert.deepEqual(loose.other.map(({ call, endpoint }) => [call, endpoint]), [[2, "/tools/shell"]]);
  assert.match(loose.other[0].difference, /^\/command at character 5: asked "echo other/);

  // A call of another kind is off the record by either rule.
  for (const how of [{}, { loose: true }]) {
    const kind = await tried(WORKS.replace(`await tools.write("made.txt", "made by the program");`, `await tools.read("ran.txt");`), how);
    assert.deepEqual([kind.answered, kind.left], [2, { call: 3, endpoint: "/tools/read", why: "another call: asked /tools/read | recorded /tools/write" }]);
  }
  // One call more than the record has: it leaves where the record ends.
  const beyond = await tried(WORKS.replace(`await ctx.log("nearly done");`, `await tools.read("made.txt");`));
  assert.deepEqual([beyond.answered, beyond.unasked, beyond.left], [7, 0, { call: 8, endpoint: "/tools/read", why: "the record has no more calls" }]);
  // One call fewer, at the end: it goes its own whole way, which is not the record's.
  const short = await tried(WORKS.replace("const second: any = await agent.complete({ messages });", "const second: any = first;"));
  assert.deepEqual([short.answered, short.unasked, short.left, short.result.status, short.same], [6, 1, undefined, "done", false]);

  // What a program says to its own run is no call to the world: a line more in its log, or none, changes nothing...
  const quiet = await tried(WORKS.replace(`await ctx.log("nearly done");`, `await ctx.log("one"); await ctx.log("two");`));
  assert.deepEqual([quiet.answered, quiet.sameProgram, quiet.same], [7, false, true]);
  // ...and its end is carried out, to be held against the recorded end: the whole way, to another end.
  const ended = await tried(WORKS.replace("said: second.content[0].text,", "said: 'something else',"));
  assert.deepEqual([ended.answered, ended.unasked, ended.left, ended.same], [7, 0, undefined, false]);
  assert.deepEqual([ended.result.result.said, ended.recordedResult.result.said], ["something else", "said to: out\nmade by the program"]);
  // A program that fails where the recorded one did not: that is its end.
  const fails = await tried(WORKS.replace(`await ctx.log("nearly done");`, `throw new Error("it breaks here");`));
  assert.deepEqual([fails.answered, fails.result.status, fails.sameEnd, fails.same], [7, "failed", false, false]);
  assert.match(fails.result.reason, /it breaks here/);
});

test("nothing of a replayed run is carried out, wherever it had its effect: no command runs again, no request is sent again — and a request is known for the recorded one though its secrets are not on record", async (t) => {
  const outside = makeTempDir("trama-replay-outside-");
  t.after(() => cleanupTempDir(outside));
  const marker = join(outside, "ran.txt"), release = join(outside, "release");
  let hits = 0;
  const server = createServer((req, res) => { hits += 1; res.end(`hit ${hits}, ${req.headers.authorization === "Bearer s3cret" ? "let in" : "kept out"}`); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}/`;
  const projectDir = project(t, `import { ctx, tools } from "@trama-dev/runtime";
const { marker, url, release } = ctx.input.args as any;
const ran = await tools.shell("echo ran >> " + JSON.stringify(marker) + "; while [ ! -e " + JSON.stringify(release) + " ]; do sleep 0.05; done; echo let go");
const got = await tools.fetch(url, { headers: { Authorization: "Bearer s3cret" } });
await ctx.done({ ran: ran.stdout, got: got.body });
`);
  // The command ends when it is let go, and not before: by the test, once the command is seen to be at work.
  const running = recorded(projectDir, {}, { args: { marker, url, release } });
  await waitFor(() => existsSync(marker), "the command to be at work");
  writeFileSync(release, "");
  const first = await running;
  assert.deepEqual(first, { status: "done", result: { ran: "let go\n", got: "hit 1, let in" } });
  assert.doesNotMatch(readFileSync(join(journalDir(projectDir), `${runsOf(projectDir)[0]}.jsonl`), "utf-8"), /s3cret/);

  // (With what the run was started with, which is on record: nothing is given to the replay.)
  // And in the replay nothing lets the command go: one that was run again — or waited for, in any way — would not
  // end, and the replay would be stopped at its time with no result. (No clock is asked how long the replay took:
  // that says how busy the machine is.)
  rmSync(release);
  const again = await replay(projectDir, { timeout: 20_000 });
  assert.deepEqual([again.answered, again.left, again.result, again.same], [2, undefined, first, true]);
  assert.equal(readFileSync(marker, "utf-8"), "ran\n", "the command ran once: when the run was recorded");
  assert.equal(hits, 1, "the request was sent once");
});

test("a run that failed is replayed to its failure: that is its end, and the same one — in whatever words", async (t) => {
  const FAILS = `import { ctx, tools } from "@trama-dev/runtime";\nconst ran = await tools.shell("echo out");\nthrow new Error("it fails after " + ran.stdout.trim() + ", in " + process.cwd());\n`;
  const projectDir = project(t, FAILS);
  const first = await recorded(projectDir);
  assert.equal(first.status, "failed");
  const again = await replay(projectDir);
  assert.deepEqual([again.answered, again.left, again.result.status, again.recordedResult.status, again.sameEnd, again.same], [1, undefined, "failed", "failed", true, true]);
  assert.match(again.result.reason, /it fails after out, in /);
  assert.notEqual(again.result.reason, again.recordedResult.reason, "it failed in a copy: the words tell of where");
  // One that no longer fails has another end.
  const mended = await replay(projectDir, { program: FAILS.replace(/throw new Error\(.*\);/, "await ctx.done({});") });
  assert.deepEqual([mended.answered, mended.result.status, mended.sameEnd, mended.same], [1, "done", false, false]);

  // A program that comes to the recorded end without making every recorded call did not go as recorded.
  const SPARE = `import { ctx, tools } from "@trama-dev/runtime";\nconst ran = await tools.shell("echo out");\nawait tools.shell("echo spare");\nawait ctx.done({ ran: ran.stdout });\n`;
  const spare = project(t, SPARE);
  assert.equal((await recorded(spare)).status, "done");
  const fewer = await replay(spare, { program: SPARE.replace(`await tools.shell("echo spare");\n`, "") });
  assert.deepEqual([fewer.recorded, fewer.answered, fewer.unasked, fewer.left, fewer.sameEnd, fewer.same], [2, 1, 1, undefined, true, false]);
});

test("a run the program asked for is answered from the record and not started; and what a program asks by the place it is in is known for what it asked, though a replay runs it in a copy", async (t) => {
  const base = makeTempDir("trama-replay-session-");
  t.after(() => cleanupTempDir(base));
  const main = join(base, "main"), other = join(base, "other");
  createProjectFixture(other, { programSource: `import { ctx, tools } from "@trama-dev/runtime";\nawait tools.shell("echo ran >> ran.txt");\nawait ctx.done({ doubled: Number(ctx.input.args.n) * 2 });\n` });
  const MAIN = `import { ctx, tools } from "@trama-dev/runtime";
import { runProgram } from "@trama-dev/runtime/runner";
const here = await tools.shell("echo in " + JSON.stringify(process.cwd()));
const child = await runProgram({ projectDir: "../other", args: { n: 2 }, maxRepairAttempts: 0 });
await ctx.done({ here: here.stdout, child });
`;
  createProjectFixture(main, { programSource: MAIN });
  const first = await recorded(main);
  assert.deepEqual([first.status, first.result.child], ["done", { status: "done", result: { doubled: 4 } }]);
  assert.match(first.result.here, /^in .*\/main\n$/);

  // (Each call of such a run is named anew by the program's client, so that it can be stopped: no part of what was asked.)
  const again = await replay(main);
  assert.deepEqual([again.recorded, again.answered, again.left, again.result, again.same], [2, 2, undefined, first, true]);
  assert.equal(readFileSync(join(other, "ran.txt"), "utf-8"), "ran\n", "the other program ran once: when the run was recorded");
  assert.equal(runsOf(other).length, 1);

  // A run the program stopped: its word to stop it is said of that call, and is no call of its own — in a replay
  // the run is answered at once, as stopped, and there is nothing in flight to stop.
  const slow = join(base, "slow"), stops = join(base, "stops");
  createProjectFixture(slow, { programSource: `import { ctx, tools } from "@trama-dev/runtime";\nawait tools.shell("sleep 20");\nawait ctx.done({});\n` });
  createProjectFixture(stops, { programSource: `import { ctx, tools } from "@trama-dev/runtime";
import { runProgram } from "@trama-dev/runtime/runner";
const stop = new AbortController();
setTimeout(() => stop.abort(), 600);
const child = await runProgram({ projectDir: "../slow", maxRepairAttempts: 0, signal: stop.signal });
const after = await tools.shell("echo after");
await ctx.done({ child: child.status, after: after.stdout });
` });
  const stopped = await recorded(stops);
  assert.deepEqual(stopped, { status: "done", result: { child: "failed", after: "after\n" } });
  assert.deepEqual(recordsOf(stops).filter((record) => record.kind === "call").map((record) => record.endpoint), ["/run/program", "/run/stop", "/tools/shell", "/ctx/done"]);
  const once = await replay(stops);
  assert.deepEqual([once.recorded, once.answered, once.left, once.result, once.same], [2, 2, undefined, stopped, true]);

  // Another project asked for is another call.
  const elsewhere = await replay(main, { program: MAIN.replace(`"../other"`, `"../another"`) });
  assert.deepEqual([elsewhere.answered, elsewhere.left.call, elsewhere.left.endpoint], [1, 2, "/run/program"]);
  assert.match(elsewhere.left.why, /^\/projectDir at character \d+: asked ".*\/another" \| recorded ".*\/other"$/);
  assert.doesNotMatch(elsewhere.left.why, /trama-replay-[A-Za-z0-9]{6}\//, "said by the project's place, not by the copy's");
});

const COUNTS = `import { ctx, agent } from "@trama-dev/runtime";
let counted = 0;
const answer = await agent.instruct("count twice", { tools: [{
  name: "count", description: "Counts once more", parameters: { by: "number" },
  run: ({ by }: any) => { counted += by; return "it is " + counted; },
}] });
await ctx.done({ answer, counted });
`;

test("an agent call that had tools of the program's own is replayed with them: the program is asked again what it was asked, and where a tool answers otherwise that is the program leaving its record", async (t) => {
  const projectDir = project(t, COUNTS);
  const asked = [];
  const first = await recorded(projectDir, { ask: async (_prompt, call) => {
    const [count] = call.ownTools;
    asked.push(await count.run({ by: 2 }, "c1", call.signal), await count.run({ by: 3 }, "c2", call.signal));
    return "counted to five";
  } });
  assert.deepEqual([first.result, asked.map((answer) => answer.text)], [{ answer: "counted to five", counted: 5 }, ["it is 2", "it is 5"]]);

  // What the tools did in the program is done again — it counted — though no agent is at work.
  const again = await replay(projectDir);
  assert.deepEqual([again.recorded, again.answered, again.result, again.same], [1, 1, { status: "done", result: { answer: "counted to five", counted: 5 } }, true]);

  // A tool that answers otherwise than it did.
  const other = await replay(projectDir, { program: COUNTS.replace(`return "it is " + counted;`, `return "now " + counted;`) });
  assert.deepEqual([other.answered, other.left.call, other.left.endpoint, other.result], [0, 1, "/agent/instruct", undefined]);
  assert.equal(other.left.why, `its tool "count" answered otherwise: "now 2" | recorded "it is 2"`);
  // A tool that fails where it had answered.
  const failing = await replay(projectDir, { program: COUNTS.replace(`return "it is " + counted;`, `if (counted > 2) throw new Error("too many"); return "it is " + counted;`) });
  assert.equal(failing.left.why, `its tool "count" answered otherwise: failed, "too many" | recorded "it is 5"`);
  // A tool the program no longer has: the call is another call, by what it declares...
  const gone = await replay(projectDir, { program: COUNTS.replace(`name: "count"`, `name: "tally"`) });
  assert.deepEqual([gone.answered, gone.left.call], [0, 1]);
  assert.match(gone.left.why, /^\/tools\/0\/name/);
  // ...and where that is let pass, there is still nobody to ask what was asked.
  const passed = await replay(projectDir, { program: COUNTS.replace(`name: "count"`, `name: "tally"`), loose: true });
  assert.deepEqual([passed.answered, passed.left], [0, { call: 1, endpoint: "/agent/instruct", why: `the record has its tool "count" asked, and the call has no such tool of the program's now` }]);

  // A tool that fails in the very words it had answered in has not answered the same.
  const PLAIN = COUNTS.replace(`return "it is " + counted;`, `return "no";`);
  const plain = project(t, PLAIN);
  await recorded(plain, { ask: async (_prompt, call) => { await call.ownTools[0].run({ by: 1 }, "c1", call.signal); return "asked"; } });
  assert.equal((await replay(plain)).same, true);
  const throws = await replay(plain, { program: PLAIN.replace(`return "no";`, `throw new Error("no");`) });
  assert.equal(throws.left.why, `its tool "count" answered otherwise: failed, "no" | recorded "no"`);

  // The same of a call that is answered in a shape.
  const SHAPED = `import { ctx, agent } from "@trama-dev/runtime";
let counted = 0;
const answer = await agent.generate({ prompt: "count once", schema: { total: "number" }, tools: [{
  name: "count", description: "Counts once more", parameters: { by: "number" },
  run: ({ by }: any) => { counted += by; return "it is " + counted; },
}] });
await ctx.done({ answer, counted });
`;
  const shaped = project(t, SHAPED);
  const made = await recorded(shaped, { ask: async (_prompt, call) => {
    await call.ownTools[0].run({ by: 4 }, "c1", call.signal);
    return JSON.stringify({ total: 4 });
  } });
  assert.deepEqual(made, { status: "done", result: { answer: { total: 4 }, counted: 4 } });
  const shapedAgain = await replay(shaped);
  assert.deepEqual([shapedAgain.answered, shapedAgain.result, shapedAgain.same], [1, made, true]);
});

const KEEPS = `import { ctx, agent } from "@trama-dev/runtime";
ctx.state.n = (Number(ctx.state.n) || 0) + 1;
const said: any = await agent.complete({ messages: [{ role: "user", content: "It is run " + ctx.state.n }] });
await ctx.done({ n: ctx.state.n, said: said.content[0].text });
`;

test("a run begins from the state it began from: that is on record with it, and a replay begins there — whatever the project's state has come to since", async (t) => {
  const projectDir = project(t, KEEPS);
  for (const n of [1, 2, 3]) assert.deepEqual((await recorded(projectDir, model)).result, { n, said: `said to: It is run ${n}` });
  const [one, two, three] = runsOf(projectDir);
  const beganWith = (run) => recordsOf(projectDir, run).find((record) => record.kind === "attempt").state;
  assert.deepEqual([one, two, three].map(beganWith), [{}, { n: 1 }, { n: 2 }]);

  const before = held(projectDir);
  for (const [run, n] of [[one, 1], [two, 2], [three, 3]]) {
    const again = await replay(projectDir, { run });
    assert.deepEqual([again.answered, again.result, again.same], [1, { status: "done", result: { n, said: `said to: It is run ${n}` } }, true], run);
  }
  assert.deepEqual(held(projectDir), before);
  assert.equal(JSON.parse(readFileSync(join(projectDir, "state.json"), "utf-8")).n, 3);

  // A record made before the state was kept with it (0.8.0 and before: its attempt has, in the state's place, how
  // often the state had been kept — `iteration`): of a run that began with none, that is known all the same...
  const asItWas = (iteration) => (records) => records.map(({ state: _state, ...record }) => (record.kind === "attempt" ? { ...record, iteration } : record));
  rewrite(projectDir, one, asItWas(0));
  assert.equal((await replay(projectDir, { run: one })).same, true);
  // ...and of any other it is not, and nothing is replayed from a state made up.
  rewrite(projectDir, two, asItWas(1));
  await assert.rejects(replay(projectDir, { run: two }), /The record of run \S+ does not say what state it began from \(it was made before that was kept\)/);
});

test("calls that were in flight together are answered in whatever order they are made again; calls that followed one another are not", async (t) => {
  const TOGETHER = `import { ctx, agent, tools } from "@trama-dev/runtime";
const [slow, quick] = await Promise.all([tools.shell("sleep 0.3; echo slow"), tools.shell("echo quick"), tools.read("program.ts")]);
const said: any = await agent.complete({ messages: [{ role: "user", content: slow.stdout + quick.stdout }] });
const then = await tools.shell("echo then");
await ctx.done({ said: said.content[0].text, then: then.stdout });
`;
  const projectDir = project(t, TOGETHER);
  await recorded(projectDir, model);
  const [run] = runsOf(projectDir);
  const calls = recordsOf(projectDir).filter((record) => record.kind === "call").map((record) => record.endpoint);
  assert.deepEqual([...calls.slice(0, 3)].sort(), ["/tools/read", "/tools/shell", "/tools/shell"]);
  // As recorded — and with the three written down in the opposite order of arrival, as they may as well have come.
  for (let time = 0; time < 3; time += 1) { const again = await replay(projectDir); assert.deepEqual([again.answered, again.left, again.same], [5, undefined, true]); }
  rewrite(projectDir, run, (records) => {
    const at = records.map((record, n) => (record.kind === "call" ? n : -1)).filter((n) => n >= 0).slice(0, 3);
    const [a, , c] = at.map((n) => records[n]);
    records[at[0]] = c; records[at[2]] = a;
    return records;
  });
  for (let time = 0; time < 3; time += 1) { const again = await replay(projectDir); assert.deepEqual([again.answered, again.left, again.same], [5, undefined, true]); }

  // One after the other is an order: made the other way round, the first is already off the record.
  const turned = await replay(projectDir, { program: TOGETHER.replace(`const then = await tools.shell("echo then");`, "").replace("const [slow, quick]", `const then = await tools.shell("echo then");\nconst [slow, quick]`) });
  assert.deepEqual([turned.answered, turned.left.call, turned.left.endpoint], [0, 1, "/tools/shell"]);
});

test("a record answers only what it has whole: a call that was never answered, or whose record was too large to keep whole, is where a replay ends", async (t) => {
  // A call in flight when the run's time was up: asked, and never answered.
  const waits = project(t, `import { ctx, tools } from "@trama-dev/runtime";
const quick = await tools.shell("echo quick");
await tools.shell("sleep 30", { timeout: 60000 });
await ctx.done({ quick: quick.stdout });
`);
  assert.equal((await recorded(waits, {}, { timeout: 1500 })).status, "failed");
  const cut = await replay(waits);
  assert.deepEqual([cut.answered, cut.left, cut.result], [1, { call: 2, endpoint: "/tools/shell", why: "the record has no answer for it: the run ended before it was answered" }, undefined]);

  // What was written was more than a record keeps of a text.
  const large = project(t, `import { ctx, tools } from "@trama-dev/runtime";
await tools.write("large.txt", "x".repeat(300_000));
await ctx.done({});
`);
  assert.equal((await recorded(large)).status, "done");
  const big = await replay(large);
  assert.deepEqual([big.answered, big.left], [0, { call: 1, endpoint: "/tools/write", why: "the record does not have it whole: it was too large to keep" }]);

  // An end that was too large to keep whole is no end to hold another against: the record does not say how it ended.
  const ends = project(t, `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ much: "x".repeat(300_000) });\n`);
  assert.equal((await recorded(ends)).status, "done");
  const ended = await replay(ends);
  assert.deepEqual([ended.recorded, ended.left, ended.result.status, ended.recordedResult, ended.sameEnd, ended.same], [0, undefined, "done", undefined, false, false]);
});

test("a run that was repaired is replayed by its last attempt: the program that came of it", async (t) => {
  const BROKEN = `import { ctx, agent } from "@trama-dev/runtime";\nconst said: any = await agent.complete({ messages: [{ role: "user", content: "first" }] });\nthrow new Error("broken after " + said.content[0].text);\n`;
  const FIXED = `import { ctx, agent, tools } from "@trama-dev/runtime";\nconst said: any = await agent.complete({ messages: [{ role: "user", content: "mended" }] });\nconst ran = await tools.shell("echo ran in " + JSON.stringify(process.cwd()));\nawait ctx.done({ said: said.content[0].text, ran: ran.stdout });\n`;
  const projectDir = project(t, BROKEN);
  const first = await recorded(projectDir, { ...model, repair: async () => FIXED }, { maxRepairAttempts: 1 });
  assert.deepEqual([first.status, first.result.said], ["done", "said to: mended"]);
  // (The fix was tried, and so recorded, in a copy of the project: what it asked by its own place has that place in it.)
  const attempts = recordsOf(projectDir).filter((record) => record.kind === "attempt");
  assert.deepEqual(attempts.map((record) => record.attempt), [0, 1]);
  assert.notEqual(attempts[1].dir, attempts[0].dir);
  assert.equal(first.result.ran, `ran in ${attempts[1].dir}\n`);

  const again = await replay(projectDir);
  assert.deepEqual([again.attempt, again.sameProgram, again.recorded, again.answered, again.result, again.same], [1, true, 2, 2, first, true]);
  // The program as it was before the fix leaves that record at once: it asks what the first attempt asked.
  const before = await replay(projectDir, { program: BROKEN });
  assert.deepEqual([before.attempt, before.answered, before.left.call, before.left.endpoint], [1, 0, 1, "/agent/complete"]);
});

test("trama replay says how a replay went, and ends as it went: the whole way to the recorded end, or not", async (t) => {
  const CLI_ENTRY = join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  const fakeHome = makeTempDir("trama-replay-home-");
  t.after(() => cleanupTempDir(fakeHome));
  const projectDir = join(fakeHome, ".trama", "projects", "demo");
  const DEMO = `import { ctx, tools } from "@trama-dev/runtime";\nconst ran = await tools.shell("echo ran >> ran.txt; echo out");\nawait tools.write("made.txt", "v1");\nawait ctx.done({ out: ran.stdout });\n`;
  createProjectFixture(projectDir, { programSource: DEMO });
  const trama = (...args) => runNodeCommand([CLI_ENTRY, ...args], { cwd: REPO_ROOT, env: { ...process.env, HOME: fakeHome } });
  assert.equal((await trama("run", "demo")).exitCode, 0);
  const [run] = runsOf(projectDir);

  const same = await trama("replay", "demo");
  assert.equal(same.exitCode, 0, same.stderr);
  assert.match(same.stdout, new RegExp(`replay of run ${run}, attempt 0: the program is the one that was recorded`));
  assert.match(same.stdout, /2 of its 2 calls were answered from the record; none was carried out/);
  assert.match(same.stdout, /it ended as recorded: done/);
  // (What the replayed program prints is shown as a replay's, and not as a run's.)
  assert.deepEqual(same.stdout.split("\n").filter((line) => line.includes("[trama] done")), ["[replay] [trama] done"]);
  assert.equal(readFileSync(join(projectDir, "ran.txt"), "utf-8"), "ran\n", "the command ran once: when the run was recorded");

  writeFileSync(join(projectDir, "program.ts"), DEMO.replace(`"v1"`, `"v2"`));
  const left = await trama("replay", "demo");
  assert.equal(left.exitCode, 1);
  assert.match(left.stdout, /attempt 0: the program is not the one that was recorded/);
  assert.match(left.stdout, /1 of its 2 calls were answered from the record; none was carried out/);
  assert.match(left.stdout, /it left the record at its call 2 \(\/tools\/write\): \/content at character 1: asked "v2" \| recorded "v1"/);
  assert.equal(readFileSync(join(projectDir, "made.txt"), "utf-8"), "v1");

  const loose = await trama("replay", "demo", run, "--loose");
  assert.equal(loose.exitCode, 1);
  assert.match(loose.stdout, /2 of its 2 calls were answered from the record; none was carried out/);
  assert.match(loose.stdout, /1 of them asked otherwise than was recorded:\n +call 2 \(\/tools\/write\): \/content at character 1: asked "v2" \| recorded "v1"/);
  assert.match(loose.stdout, /it ended as recorded: done/);

  const none = await trama("replay", "demo", "2020-01-01T00-00-00-000Z-aaaaaa");
  assert.equal(none.exitCode, 1);
  assert.match(none.stderr, /No journal for run "2020-01-01T00-00-00-000Z-aaaaaa"/);
  assert.equal(existsSync(join(projectDir, "ran.txt")), true);
});

// --- A program held to all its records, and a replay asked for by a program ---

test("a program is held to every run on record: each is replayed by itself, one that cannot be is said, and there is one answer for all", async (t) => {
  const projectDir = project(t, KEEPS);
  for (const n of [1, 2, 3]) assert.equal((await recorded(projectDir, model)).result.n, n);
  const [one, two, three] = runsOf(projectDir);
  // (A validation among them is no run of the project's.)
  const original = { ...llm };
  Object.assign(llm, model);
  try {
    await validateProgram(projectDir, createBackend({ provider: "fake", model: "plain" }), KEEPS, { timeout: 20_000, maxRepairAttempts: 0, journalRuns: 20 });
  } finally {
    Object.assign(llm, original);
  }
  assert.equal(runsOf(projectDir).length, 4);
  const before = held(projectDir);

  const all = await replayAll({ projectDir });
  assert.deepEqual(all.runs.map(({ run }) => run), [one, two, three]);
  assert.deepEqual(all.runs.map((each) => [each.replay.answered, each.replay.result.result.n, each.replay.same, each.notReplayed]), [[1, 1, true, undefined], [1, 2, true, undefined], [1, 3, true, undefined]]);
  assert.deepEqual([all.replayed, all.same], [3, true]);
  // Each is what replaying that run alone comes to.
  assert.deepEqual(all.runs[1].replay, await replay(projectDir, { run: two }));
  assert.deepEqual(held(projectDir), before);

  // A program that goes another way on some of them: not the same, and which is said.
  const partly = await replayAll({ projectDir, program: KEEPS.replace(`"It is run " + ctx.state.n`, `(ctx.state.n > 1 ? "Now run " : "It is run ") + ctx.state.n`) });
  assert.deepEqual(partly.runs.map((each) => [each.replay.same, each.replay.left?.call]), [[true, undefined], [false, 1], [false, 1]]);
  assert.deepEqual([partly.replayed, partly.same], [3, false]);
  const loosely = await replayAll({ projectDir, loose: true, program: KEEPS.replace(`"It is run "`, `"This is run "`) });
  assert.deepEqual(loosely.runs.map((each) => [each.replay.answered, each.replay.other.length, each.replay.sameEnd, each.replay.same]), [[1, 1, true, false], [1, 1, true, false], [1, 1, true, false]]);

  // A run whose record cannot be replayed is passed over, with why: the others say what they say.
  rewrite(projectDir, two, (records) => records.map(({ state: _state, ...record }) => record));
  const some = await replayAll({ projectDir });
  assert.deepEqual(some.runs.map((each) => [each.run, each.replay?.same, each.notReplayed === undefined]), [[one, true, true], [two, undefined, false], [three, true, true]]);
  assert.match(some.runs[1].notReplayed, /does not say what state it began from/);
  assert.deepEqual([some.replayed, some.same], [2, true]);
  // Where none can be, nothing was shown to be the same.
  for (const run of [one, three]) rewrite(projectDir, run, (records) => records.filter((record) => record.kind !== "attempt" && record.kind !== "exit"));
  const none = await replayAll({ projectDir });
  assert.deepEqual([none.runs.length, none.replayed, none.same], [3, 0, false]);
  // And a project with no run on record has nothing to be held to.
  await assert.rejects(replayAll({ projectDir: project(t, KEEPS) }), /No run of the project is on record/);
});

test("trama replay --all says of each run how its replay went, and ends well only where all that were replayed went as recorded", async (t) => {
  const CLI_ENTRY = join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  const fakeHome = makeTempDir("trama-replay-home-");
  t.after(() => cleanupTempDir(fakeHome));
  const projectDir = join(fakeHome, ".trama", "projects", "demo");
  const DEMO = `import { ctx, tools } from "@trama-dev/runtime";\nctx.state.n = (Number(ctx.state.n) || 0) + 1;\nconst ran = await tools.shell("echo run " + ctx.state.n);\nawait ctx.done({ out: ran.stdout });\n`;
  createProjectFixture(projectDir, { programSource: DEMO });
  const trama = (...args) => runNodeCommand([CLI_ENTRY, ...args], { cwd: REPO_ROOT, env: { ...process.env, HOME: fakeHome } });
  for (const _time of [1, 2]) assert.equal((await trama("run", "demo")).exitCode, 0);
  const [one, two] = runsOf(projectDir);

  const same = await trama("replay", "demo", "--all");
  assert.equal(same.exitCode, 0, same.stderr);
  assert.match(same.stdout, new RegExp(`${one}: as recorded \\(1 call, done\\)\\n${two}: as recorded \\(1 call, done\\)\\n`));
  assert.match(same.stdout, /2 of 2 runs replayed went as recorded/);

  writeFileSync(join(projectDir, "program.ts"), DEMO.replace(`"echo run " + ctx.state.n`, `ctx.state.n > 1 ? "echo again" : "echo run 1"`));
  const partly = await trama("replay", "demo", "--all");
  assert.equal(partly.exitCode, 1);
  assert.match(partly.stdout, new RegExp(`${one}: as recorded \\(1 call, done\\)\\n${two}: left the record at its call 1 \\(/tools/shell\\): /command at character 5: asked "echo again" \\| recorded "echo run 2"\\n`));
  assert.match(partly.stdout, /1 of 2 runs replayed went as recorded/);

  const loosely = await trama("replay", "demo", "--all", "--loose");
  assert.equal(loosely.exitCode, 1);
  assert.match(loosely.stdout, new RegExp(`${two}: 1 of its 1 call asked otherwise than was recorded; the first, call 1 \\(/tools/shell\\): /command at character 5: asked "echo again"`));

  const both = await trama("replay", "demo", one, "--all");
  assert.equal(both.exitCode, 1);
  assert.match(both.stderr, /--all replays every run: name one, or give --all/);

  writeFileSync(join(projectDir, "program.ts"), DEMO.replace("out: ran.stdout", "out: 'other'"));
  const ends = await trama("replay", "demo", "--all");
  assert.equal(ends.exitCode, 1);
  assert.match(ends.stdout, new RegExp(`${one}: ended otherwise than was recorded: done \\(recorded: done\\)\n`));
  assert.match(ends.stdout, /0 of 2 runs replayed went as recorded\n/);

  // A run that cannot be replayed is said, and does not stand in the way of the others.
  writeFileSync(join(projectDir, "program.ts"), DEMO);
  rewrite(projectDir, two, (records) => records.map(({ state: _state, ...record }) => record));
  const some = await trama("replay", "demo", "--all");
  assert.equal(some.exitCode, 0, some.stdout);
  assert.match(some.stdout, new RegExp(`${two}: not replayed — The record of run ${two} does not say what state it began from`));
  assert.match(some.stdout, /1 of 1 run replayed went as recorded; 1 could not be replayed\n/);
});

test("a program asks for a replay as it asks for a run: its runner makes it, nothing of the replayed run is carried out, and what it is answered is what a replay comes to", async (t) => {
  const base = makeTempDir("trama-replay-asked-");
  t.after(() => cleanupTempDir(base));
  const target = join(base, "target"), asker = join(base, "asker");
  const TARGET = `import { ctx, tools } from "@trama-dev/runtime";\nconst ran = await tools.shell("echo ran >> ran.txt; echo out");\nawait ctx.done({ out: ran.stdout });\n`;
  createProjectFixture(target, { programSource: TARGET });
  assert.equal((await recorded(target)).status, "done");
  const [run] = runsOf(target);
  const ASKER = `import { ctx } from "@trama-dev/runtime";
import { replayAll, replayProgram } from "@trama-dev/runtime/runner";
import { readFileSync } from "node:fs";
const program = readFileSync("../target/program.ts", "utf-8");
const same = await replayProgram({ projectDir: "../target" });
const other = await replayProgram({ projectDir: "../target", run: ${JSON.stringify(run)}, program: program.replace("echo out", "echo other") });
const loose = await replayProgram({ projectDir: "../target", loose: true, program: program.replace("echo out", "echo other") });
const all = await replayAll({ projectDir: "../target" });
let none = "";
try { await replayProgram({ projectDir: "../target", run: "2020-01-01T00-00-00-000Z-aaaaaa" }); } catch (err: any) { none = String(err.message); }
let both = "";
try { await replayAll({ projectDir: "../target", run: ${JSON.stringify(run)} } as any); } catch (err: any) { both = String(err.message); }
await ctx.done({ same, other, loose, all, none, both });
`;
  createProjectFixture(asker, { programSource: ASKER });
  const first = await recorded(asker);
  assert.equal(first.status, "done", first.reason);
  const { same, other, loose, all, none, both } = first.result;
  // (As a replay made by a runner that is in no program's run: the same thing, to the field.)
  assert.deepEqual(same, JSON.parse(JSON.stringify(await replay(target))));
  assert.deepEqual([same.run, same.answered, same.same], [run, 1, true]);
  assert.deepEqual([other.answered, other.left.call, other.left.endpoint, other.same], [0, 1, "/tools/shell", false]);
  assert.deepEqual([loose.answered, loose.other.length, loose.sameEnd, loose.same], [1, 1, true, false]);
  assert.deepEqual([all.runs.map((each) => each.run), all.replayed, all.same, all.runs[0].replay], [[run], 1, true, same]);
  assert.match(none, /^trama runtime error: .*No journal for run "2020-01-01T00-00-00-000Z-aaaaaa"/);
  assert.equal(both, "trama runtime error: Invalid field: run (every run is replayed, or the one named: not both)");
  assert.equal(readFileSync(join(target, "ran.txt"), "utf-8"), "ran\n", "the target's command ran once: when its run was recorded");
  assert.deepEqual(runsOf(target), [run], "and a replay left it no journal");
  // On the asker's record, each is a call like any: what was asked, and what it was answered.
  const calls = recordsOf(asker).filter((record) => record.kind === "call");
  assert.deepEqual(calls.map((record) => record.endpoint), [...Array.from({ length: 6 }, () => "/project/replay"), "/ctx/done"]);
  assert.deepEqual([calls[0].request.projectDir.endsWith("/target"), calls[3].request.all, calls[1].request.run], [true, true, run]);

  // A validation makes it for real: it costs nothing and does nothing, and is no hand-off.
  await validateProgram(asker, createBackend({ provider: "fake", model: "plain" }), ASKER, { timeout: 20_000, maxRepairAttempts: 0, journalRuns: 20 });
  const validation = recordsOf(asker);
  assert.equal(validation[0].purpose, "validate");
  assert.deepEqual([validation.filter((record) => record.kind === "result" && record.ok).length, validation.find((record) => record.kind === "exit").validated], [5, undefined]);
  assert.equal(validation.filter((record) => record.kind === "result" && !record.ok).length, 2, "the two that were refused, and no other");
  assert.equal(readFileSync(join(target, "ran.txt"), "utf-8"), "ran\n");

  // And the asker replayed: its replays are calls on its record, answered from it — the target's own record is not gone to.
  rmSync(journalDir(target), { recursive: true });
  const again = await replay(asker);
  assert.deepEqual([again.recorded, again.answered, again.left, again.result, again.same], [6, 6, undefined, first, true]);
});

test("a replay a program asked for is the program's: stopped when the program says so, with what the run was started with, and gone when it is over", async (t) => {
  const base = makeTempDir("trama-replay-stopped-");
  t.after(() => cleanupTempDir(base));
  const target = join(base, "target"), stopper = join(base, "stopper"), pidFile = join(base, "replayed.pid");
  createProjectFixture(target, { programSource: `import { ctx, tools } from "@trama-dev/runtime";\nconst ran = await tools.shell("echo out");\nawait ctx.done({ out: ran.stdout });\n` });
  assert.equal((await recorded(target)).status, "done");
  createProjectFixture(stopper, { programSource: `import { ctx } from "@trama-dev/runtime";
import { replayProgram } from "@trama-dev/runtime/runner";
import { readFileSync } from "node:fs";
// The target's program, made to go on for ten minutes once it has been answered.
const program = 'import { writeFileSync } from "node:fs";\\n' + readFileSync("../target/program.ts", "utf-8")
  .replace("await ctx.done", "writeFileSync(process.env.PID_FILE!, String(process.pid)); await new Promise((resolve) => setTimeout(resolve, 600_000)); await ctx.done");
const stop = new AbortController();
setTimeout(() => stop.abort(), 1500);
const began = Date.now();
let said = "";
try { await replayProgram({ projectDir: "../target", program, signal: stop.signal }); } catch (err: any) { said = String(err.message); }
await ctx.done({ said, seconds: Math.round((Date.now() - began) / 1000) });
` });
  const { status, result } = await recorded(stopper, {}, { env: { PID_FILE: pidFile }, timeout: 60_000 });
  assert.equal(status, "done");
  assert.match(result.said, /The replay was stopped before it finished/);
  assert.ok(result.seconds < 20, `stopped in ${result.seconds}s`);
  const pid = pidIn(pidFile);
  assert.ok(pid, "the replayed program was started, with the run's variables");
  assert.equal(isAlive(pid), false, "and is gone");

  // While a replay it asked for goes on, the program is waiting, not working: its own time is not used up by it.
  const waits = join(base, "waits");
  createProjectFixture(waits, { programSource: `import { ctx } from "@trama-dev/runtime";
import { replayProgram } from "@trama-dev/runtime/runner";
import { readFileSync } from "node:fs";
const program = readFileSync("../target/program.ts", "utf-8").replace("await ctx.done", "await new Promise((resolve) => setTimeout(resolve, 4000)); await ctx.done");
const went = await replayProgram({ projectDir: "../target", program });
await ctx.done({ answered: went.answered, ended: went.result?.status });
` });
  assert.deepEqual(await recorded(waits, {}, { timeout: 2500 }), { status: "done", result: { answered: 1, ended: "done" } });
});

test("a run that is still going is not the latest to replay: a program that replays its own project is answered from the run before — and a run that is named is replayed though it is going", async (t) => {
  const projectDir = project(t, `import { ctx } from "@trama-dev/runtime";
import { replayProgram } from "@trama-dev/runtime/runner";
let went: any;
try { went = await replayProgram({ projectDir: process.cwd() }); } catch (err: any) { went = { none: String(err.message) }; }
await ctx.done({ run: went.run ?? null, same: went.same ?? null, none: went.none ?? null });
`);
  const first = await recorded(projectDir);
  assert.deepEqual([first.status, first.result.run], ["done", null]);
  assert.match(first.result.none, /No run of the project is on record/);
  const [one] = runsOf(projectDir);
  // The second run replays the first — in which the program asked for a replay and was told there was none: a call on record, answered again.
  const second = await recorded(projectDir);
  assert.deepEqual(second, { status: "done", result: { run: one, same: true, none: null } });
  const [, two] = runsOf(projectDir);
  assert.equal((await replay(projectDir)).run, two);

  // A project asked for a fix holds what it mends to the run that failed — which is going on, and waiting for it.
  const base = makeTempDir("trama-replay-fix-");
  t.after(() => cleanupTempDir(base));
  const broken = join(base, "broken"), fixer = join(base, "fixer"), seen = join(base, "went.json");
  const BROKEN = `import { ctx, tools } from "@trama-dev/runtime";\nconst ran = await tools.shell("echo a b c");\nawait ctx.done({ words: ran.stdout.trim().split(" ").lenght.toFixed(0) });\n`;
  createProjectFixture(broken, { programSource: BROKEN });
  createProjectFixture(fixer, { programSource: `import { ctx } from "@trama-dev/runtime";
import { replayProgram } from "@trama-dev/runtime/runner";
import { writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
const { program, journal } = ctx.input.args as any;
const fixed = program.replace("lenght", "length");
const went = await replayProgram({ projectDir: dirname(dirname(dirname(journal))), run: basename(journal, ".jsonl"), program: fixed });
writeFileSync(process.env.SEEN!, JSON.stringify({ went, unfixed: await replayProgram({ projectDir: dirname(dirname(dirname(journal))), run: basename(journal, ".jsonl") }) }));
await ctx.done({ program: fixed });
` });
  const mended = await recorded(broken, {}, { repairWith: fixer, maxRepairAttempts: 1, env: { SEEN: seen }, timeout: 30_000 });
  assert.deepEqual(mended, { status: "done", result: { words: "3" } });
  const { went, unfixed } = JSON.parse(readFileSync(seen, "utf-8"));
  // The fix goes the whole way of what the failed attempt had done, and ends where that did not.
  assert.deepEqual([went.run, went.attempt, went.sameProgram, went.recorded, went.answered, went.left, went.result, went.recordedResult.status, went.sameEnd],
    [runsOf(broken)[0], 0, false, 1, 1, undefined, { status: "done", result: { words: "3" } }, "failed", false]);
  // The program as it failed fails again, as recorded.
  assert.deepEqual([unfixed.sameProgram, unfixed.answered, unfixed.result.status, unfixed.same], [true, 1, "failed", true]);
});

test("a use of a tool of the program's that the record does not have whole — what it was called with, or what the program answered, was too large to keep — makes its call one the record cannot answer", async (t) => {
  const { createReplay, readRecording } = await import("../packages/runtime/dist/replay.js");
  const { writeFileSync, mkdirSync } = await import("fs");
  const projectDir = makeTempDir("trama-replay-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, {});
  const run = "2026-01-01T00-00-00-000Z-abcdef";
  const recorded = (more) => {
    const lines = [
      // (As a journal begins, to the letter: by that it is known for one.)
      { at: 0, kind: "run", v: 1, run, pid: process.pid, purpose: "run", project: projectDir },
      { at: 1, kind: "attempt", attempt: 0, dir: projectDir, resumed: false, state: {} },
      { at: 2, kind: "call", seq: 1, endpoint: "/agent/instruct", request: { prompt: "look" } },
      { at: 3, kind: "tool-call", seq: 1, tool: 1, id: "t1", name: "look", args: { at: "x" }, ...more.called },
      { at: 4, kind: "tool-result", seq: 1, tool: 1, ms: 1, ok: true, result: "seen", ...more.answered },
      { at: 5, kind: "result", seq: 1, ms: 3, ok: true, result: "done looking" },
      ...(more.full ? [{ at: 5, kind: "full", bytes: 1, note: "calls after this point are not recorded" }] : []),
      { at: 6, kind: "end", result: { status: "done" } },
    ];
    mkdirSync(join(projectDir, "logs", "journal"), { recursive: true });
    writeFileSync(join(projectDir, "logs", "journal", `${run}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    const [call] = readRecording(projectDir, run).calls;
    return [call.answer ?? null, call.unanswerable ?? null];
  };
  /** Why a replay leaves such a record at the call after its last. */
  const leftAfter = (more) => {
    recorded(more);
    const replay = createReplay(readRecording(projectDir, run));
    replay.answered(replay.take("/agent/instruct", { prompt: "look" }));
    try { replay.take("/tools/read", { path: "x" }); } catch { /* (It has left the record: why is kept.) */ }
    return replay.state.left?.why;
  };
  const CUT = [{ path: ["args"], cut: "object" }], NOT_WHOLE = "the record does not have it whole: it was too large to keep";
  assert.deepEqual(recorded({}), [{ ok: true, result: "done looking" }, null]);
  assert.deepEqual(recorded({ called: { cuts: CUT } }), [null, NOT_WHOLE]);
  assert.deepEqual(recorded({ answered: { cuts: CUT } }), [null, NOT_WHOLE]);
  // So does a request to a model that the record has only as what it adds to one that was cut.
  const written = (lines) => {
    writeFileSync(join(projectDir, "logs", "journal", `${run}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    return readRecording(projectDir, run);
  };
  const head = { at: 0, kind: "run", v: 1, run, pid: process.pid, purpose: "run", project: projectDir }, attempt = { at: 1, kind: "attempt", attempt: 0, dir: projectDir, resumed: false, state: {} };
  const asks = (cut) => written([head, attempt,
    { at: 2, kind: "call", seq: 1, endpoint: "/agent/complete", request: { messages: [{ role: "user", content: "one" }] }, ...(cut && { cuts: CUT }) },
    { at: 3, kind: "result", seq: 1, ms: 1, ok: true, result: "first" },
    { at: 4, kind: "call", seq: 2, endpoint: "/agent/complete", request: { messagesBefore: 1, messages: [{ role: "user", content: "two" }] } },
    { at: 5, kind: "result", seq: 2, ms: 1, ok: true, result: "second" },
    { at: 6, kind: "end", result: { status: "done" } }]).calls.map((call) => call.unanswerable ?? call.answer.result);
  assert.deepEqual([asks(false), asks(true)], [["first", "second"], [NOT_WHOLE, NOT_WHOLE]]);
  // (And a record that came to its size in an attempt before the last says so of the last: nothing of that one is on it.)
  assert.equal(written([head, attempt, { at: 2, kind: "full", bytes: 1 }, { ...attempt, at: 3, attempt: 1 }, { at: 4, kind: "end", result: { status: "done" } }]).full, true);

  // And a record that came to its size has no more of the run's calls than it had room for: where a replay comes past them, that is why.
  assert.deepEqual([leftAfter({}), leftAfter({ full: true })],
    ["the record has no more calls", "the record has no more calls: it came to its size while the run was going, and what the run asked after that is not on it"]);
});

test("a tool of the program's own that is asked again in a replay is asked where the program is run for it: what it was called with, and what it answers, are read by place — as what the program asks is", async (t) => {
  // A program that says where it is, and has a tool that is told a place and says whether that is where it is.
  const LOOKS = `import { ctx, agent } from "@trama-dev/runtime";
const answer = await agent.instruct("you are at " + process.cwd(), { tools: [{
  name: "look", description: "Says whether a place is this one", parameters: { at: "string" },
  run: ({ at }: any) => (at === process.cwd() ? "here: " : "elsewhere: ") + at,
}] });
await ctx.done({ answer });
`;
  const projectDir = project(t, LOOKS);
  let said;
  const first = await recorded(projectDir, { ask: async (prompt, call) => {
    said = await call.ownTools[0].run({ at: prompt.replace("you are at ", "") }, "l1", call.signal);
    return "looked";
  } });
  assert.deepEqual([first.result, said.text.startsWith("here: ")], [{ answer: "looked" }, true]);
  // The replay runs it in a copy: the tool is called with the copy's place where the record has the project's, and what it answers is read as said from the project's.
  const again = await replay(projectDir);
  assert.deepEqual([again.left ?? null, again.answered, again.same, again.result], [null, 1, true, { status: "done", result: { answer: "looked" } }]);

  // And a record made where the program was run in a copy — a fix that was tried — has the copy's place in what its
  // tool was called with, and in what it answered, as in what it asked: all of it is read as the project's.
  const { realpathSync } = await import("node:fs"), { basename: nameOf, dirname: parentOf } = await import("node:path");
  const run = runsOf(projectDir).at(-1), home = parentOf(realpathSync(projectDir));
  rewrite(projectDir, run, (records) => records.map((record) => (record.kind === "run" ? record
    : { ...JSON.parse(JSON.stringify(record).split(home).join("/a-copy-was-here")), ...(record.kind === "attempt" && { dir: join("/a-copy-was-here", nameOf(projectDir)) }) })));
  assert.equal(recordsOf(projectDir, run).filter((record) => record.kind === "tool-call" || record.kind === "tool-result").every((record) => JSON.stringify(record).includes("/a-copy-was-here")), true);
  const moved = await replay(projectDir, { run });
  assert.deepEqual([moved.left ?? null, moved.answered, moved.same], [null, 1, true]);
});

test("liveAfter prefix replay hands off cleanly before a parent budget-spent model refusal or trailing unanswered in-flight call while dry-run replay stays strict", async (t) => {
  const { mkdirSync, realpathSync, writeFileSync } = await import("node:fs");
  const { readRecording, createReplay } = await import("../packages/runtime/dist/replay.js");
  const rawDir = makeTempDir("trama-replay-tail-");
  t.after(() => cleanupTempDir(rawDir));
  const projectDir = realpathSync(rawDir);
  mkdirSync(join(projectDir, "logs", "journal"), { recursive: true });
  const run = "2026-12-25T00-00-00-000Z-a1b2c3";
  const lines = [
    { at: 0, kind: "run", v: 1, run, pid: process.pid, purpose: "run", project: projectDir },
    { at: 1, kind: "attempt", attempt: 0, dir: projectDir, resumed: false, state: {} },
    { at: 2, kind: "call", seq: 1, endpoint: "/agent/complete", request: { messages: [{ role: "user", content: "turn-1" }] } },
    { at: 3, kind: "result", seq: 1, ms: 5, ok: true, result: { role: "assistant", content: [{ type: "text", text: "ok-1" }] } },
    { at: 4, kind: "call", seq: 2, endpoint: "/agent/complete", request: { messagesBefore: 1, messages: [{ role: "user", content: "turn-2" }] } },
    { at: 5, kind: "result", seq: 2, ms: 1, ok: false, error: "The budget is spent: 1 of 1 calls to a model made." },
    { at: 6, kind: "call", seq: 3, endpoint: "/ctx/usage", request: {} },
    { at: 7, kind: "end", result: { status: "failed", reason: "The budget is spent" } },
  ];
  writeFileSync(join(projectDir, "logs", "journal", `${run}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");

  const rec = readRecording(projectDir, run);
  let liveInfo;
  const forkReplay = createReplay(rec, {
    liveAfter: true,
    untilModelCall: 2,
    onLive: (info) => { liveInfo = info; },
  });
  const first = forkReplay.tryTake("/agent/complete", { messages: [{ role: "user", content: "turn-1" }] });
  assert.ok(first, "first answered model call must replay from record");
  forkReplay.answered(first);
  // Trailing budget-spent model refusal and unanswered `/ctx/usage` were stripped for liveAfter, so the fork is now live!
  assert.equal(forkReplay.active(), false);
  assert.deepEqual(liveInfo, { replayedCalls: 1, modelCallsReplayed: 1 });
  assert.equal(forkReplay.tryTake("/agent/complete", { messages: [{ role: "user", content: "turn-2" }] }), undefined);

  // Pure dry-run replay still strictly reports the unanswered trailing `/ctx/usage` call when reached.
  const dryReplay = createReplay(rec);
  dryReplay.answered(dryReplay.take("/agent/complete", { messages: [{ role: "user", content: "turn-1" }] }));
  dryReplay.answered(dryReplay.take("/agent/complete", { messages: [{ role: "user", content: "turn-1" }, { role: "user", content: "turn-2" }] }));
  assert.throws(() => dryReplay.take("/ctx/usage", {}));
  assert.match(dryReplay.state.left?.why ?? "", /no answer for it: the run ended before it was answered/);
});

test("replayOnRepair fast-forwards completed prefix calls and checkpoints at zero model cost during crash repair, falls back live on mismatch, and produces deterministically replayable journals", async (t) => {
  const { readFileSync } = await import("node:fs");
  const { summarizeJournal } = await import("../packages/runtime/dist/index.js");

  const PIPELINE_BROKEN = `import { agent, ctx, tools } from "@trama-dev/runtime";
const step1 = await agent.instruct("stage-1-plan");
ctx.state.plan = step1;
await ctx.checkpoint();
await tools.write("stage1.txt", step1);
const step2 = await agent.instruct("stage-2-transform:" + step1);
// Crash at stage 3 before fixing!
const crashPayload: any = undefined;
const bad = crashPayload.mustExist.trim();
const step3 = await agent.instruct("stage-3-finalize:" + step2 + ":" + bad);
await ctx.done({ plan: String(ctx.state.plan), out: step3, saved: await tools.read("stage1.txt") });
`;

  const PIPELINE_FIXED = PIPELINE_BROKEN.replace(
    "const crashPayload: any = undefined;\nconst bad = crashPayload.mustExist.trim();",
    'const bad = "ok";',
  );

  // 1. Without `replayOnRepair` under tight `{ calls: 4 }` budget:
  //    attempt 0 uses 2 calls (`stage-1-plan`, `stage-2-transform`), fixer uses 1 call (= 3), and attempt 1 re-runs from scratch -> hits 4-call budget cap at stage 2!
  const pScratch = project(t, PIPELINE_BROKEN);
  let scratchAskCalls = 0;
  const originalAsk = llm.ask;
  const originalRepair = llm.repair;
  t.after(() => {
    llm.ask = originalAsk;
    llm.repair = originalRepair;
  });

  llm.ask = async (prompt, call) => {
    scratchAskCalls += 1;
    call.used?.({ model: "fake/plain", input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.01 });
    return `ans(${prompt})`;
  };
  llm.repair = async (_prompt, call) => {
    call.used?.({ model: "fake/plain", input: 150, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.01 });
    return PIPELINE_FIXED;
  };

  const scratchRes = await runProgram({
    projectDir: pScratch,
    maxRepairAttempts: 1,
    replayOnRepair: false,
    budget: { calls: 4 },
    timeout: 30_000,
  });
  assert.equal(scratchRes.status, "failed", "from-scratch repair must exhaust tight 4-call budget re-running prefix stages");
  assert.match(scratchRes.reason ?? "", /budget is spent/i);

  // 2. With `replayOnRepair: true` under the exact same `{ calls: 4 }` budget:
  //    attempt 0 uses 2 calls, fixer uses 1 call (= 3), attempt 1 replays stages 1-2 + checkpoint + tools.write at $0 (0 calls), and runs stage 3 live (= 4 calls total)!
  const pReplay = project(t, PIPELINE_BROKEN);
  let replayAskCalls = 0;
  llm.ask = async (prompt, call) => {
    replayAskCalls += 1;
    call.used?.({ model: "fake/plain", input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.01 });
    return `ans(${prompt})`;
  };
  const replayFixRes = await runProgram({
    projectDir: pReplay,
    maxRepairAttempts: 1,
    replayOnRepair: true,
    budget: { calls: 4 },
    timeout: 30_000,
  });
  assert.equal(replayFixRes.status, "done", replayFixRes.reason);
  assert.equal(replayAskCalls, 3, "stages 1 and 2 must not re-invoke the LLM during repair attempt 1 (2 prefix + 1 suffix = 3 ask calls)");
  assert.deepEqual(replayFixRes.result, {
    plan: "ans(stage-1-plan)",
    out: "ans(stage-3-finalize:ans(stage-2-transform:ans(stage-1-plan)):ok)",
    saved: "ans(stage-1-plan)",
  });
  assert.equal(readFileSync(join(pReplay, "stage1.txt"), "utf-8"), "ans(stage-1-plan)");

  const dig = await summarizeJournal(pReplay);
  assert.equal(dig?.forkedFrom?.modelCallsReplayed, 2);
  const dryCheck = await replay(pReplay);
  assert.equal(dryCheck.same, true, JSON.stringify(dryCheck));

  // 3. When the repair modifies an earlier call (`stage-2-transform-v2`), `liveOnMismatch` seamlessly drops to live execution at stage 2 without throwing `LeftTheRecord`!
  const pDiverge = project(t, PIPELINE_BROKEN);
  let divergeAskCalls = 0;
  llm.ask = async (prompt, call) => {
    divergeAskCalls += 1;
    call.used?.({ model: "fake/plain", input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.01 });
    return `ans(${prompt})`;
  };
  llm.repair = async (_prompt, call) => {
    call.used?.({ model: "fake/plain", input: 150, output: 50, cacheRead: 0, cacheWrite: 0, cost: 0.01 });
    return PIPELINE_FIXED.replace("stage-2-transform:", "stage-2-transform-v2:");
  };
  const divergeRes = await runProgram({
    projectDir: pDiverge,
    maxRepairAttempts: 1,
    replayOnRepair: true,
    budget: { calls: 5 },
    timeout: 30_000,
  });
  assert.equal(divergeRes.status, "done", divergeRes.reason);
  assert.equal(divergeAskCalls, 4, "stage 1 replays at $0 while modified stage 2 and stage 3 run live (2 initial + 2 live = 4 ask calls)");
  const divDig = await summarizeJournal(pDiverge);
  assert.equal(divDig?.forkedFrom?.modelCallsReplayed, 1);
  assert.equal(divDig?.forkedFrom?.diverged, true);
  assert.equal((await replay(pDiverge)).same, true);
});

test("repaired runs preserve clean starting state across crashed checkpoints, support meta.json replayOnRepair, and replay deterministically when replayed answers echo the project path", async (t) => {
  const { readFileSync, writeFileSync } = await import("node:fs");

  // 1. From-scratch repair (`replayOnRepair: false`) must NOT double-apply partial `ctx.checkpoint()` writes from crashed attempt 0!
  const STATEFUL_CRASH = `import { agent, ctx } from "@trama-dev/runtime";
for (const tag of ["s1", "s2", "s3"]) {
  await agent.instruct(tag);
  ctx.state.checkpoints = Number(ctx.state.checkpoints ?? 0) + 1;
  await ctx.checkpoint();
}
const boom: any = undefined;
await ctx.done({ checkpoints: ctx.state.checkpoints, tail: boom.missing });
`;
  const STATEFUL_FIXED = STATEFUL_CRASH.replace(
    "const boom: any = undefined;\nawait ctx.done({ checkpoints: ctx.state.checkpoints, tail: boom.missing });",
    'await ctx.done({ checkpoints: ctx.state.checkpoints, tail: "fixed" });',
  );

  const originalAsk = llm.ask;
  const originalRepair = llm.repair;
  t.after(() => {
    llm.ask = originalAsk;
    llm.repair = originalRepair;
  });

  const pCleanScratch = project(t, STATEFUL_CRASH);
  llm.ask = async (prompt, call) => {
    call.used?.({ model: "fake/plain", input: 40, output: 10, cacheRead: 0, cacheWrite: 0, cost: 0.001 });
    return `ok:${prompt}`;
  };
  llm.repair = async (_prompt, call) => {
    call.used?.({ model: "fake/plain", input: 60, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0.001 });
    return STATEFUL_FIXED;
  };
  const scratchFixed = await runProgram({
    projectDir: pCleanScratch,
    maxRepairAttempts: 1,
    replayOnRepair: false,
    budget: { calls: 9 },
    timeout: 30_000,
  });
  assert.equal(scratchFixed.status, "done", scratchFixed.reason);
  assert.deepEqual(scratchFixed.result, { checkpoints: 3, tail: "fixed" }, "repaired run must begin from pre-crash state rather than doubling checkpoints to 6");
  assert.equal((await replay(pCleanScratch)).same, true);

  // 2. `meta.json` `"replayOnRepair": true` + Stage-1 answer echoing `projectDir` written to `tools.write` must replay with `same === true` (`attemptPlace` coordinate symmetry)!
  const ECHO_BROKEN = `import { agent, ctx, tools } from "@trama-dev/runtime";
const s1 = await agent.instruct("inspect-here");
await tools.write("artifact.json", JSON.stringify({ note: s1 }));
const crash: any = null;
const s2 = await agent.instruct("after:" + crash.nope);
await ctx.done({ wrote: true, s2 });
`;
  const ECHO_FIXED = ECHO_BROKEN.replace('const crash: any = null;\nconst s2 = await agent.instruct("after:" + crash.nope);', 'const s2 = await agent.instruct("after:fixed");');
  const pEcho = project(t, ECHO_BROKEN);
  const metaObj = JSON.parse(readFileSync(join(pEcho, "meta.json"), "utf-8"));
  metaObj.replayOnRepair = true;
  writeFileSync(join(pEcho, "meta.json"), JSON.stringify(metaObj, null, 2) + "\n");

  let echoAsks = 0;
  llm.ask = async (prompt) => {
    echoAsks += 1;
    // Echo the live `pEcho` directory path inside the Stage-1 LLM reply!
    return prompt === "inspect-here" ? ` inspected files under ${pEcho}/data ` : `done:${prompt}`;
  };
  llm.repair = async () => ECHO_FIXED;

  const echoRes = await runProgram({
    projectDir: pEcho,
    maxRepairAttempts: 1,
    timeout: 30_000,
  });
  assert.equal(echoRes.status, "done", echoRes.reason);
  assert.equal(echoAsks, 2, "meta.json replayOnRepair=true must replay Stage 1 without re-asking the model (1 prefix + 1 live suffix = 2 asks)");
  const echoReplay = await replay(pEcho);
  assert.equal(echoReplay.same, true, `expected post-repair replay same===true when Stage-1 answer echoed projectDir, got ${JSON.stringify(echoReplay)}`);
});

test("replayProgram preserves ctx.making parity and pure dry-run replay never leaks trailing IPC calls to live handlers after leaving the record", async (t) => {
  const { runProgram: runPublicProgram } = await import("../packages/runtime/dist/index.js");
  // 1. `ctx.making: true` and `ctx.making: false` are both preserved faithfully across `replayProgram`!
  const pMakeTrue = project(t, `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ making: ctx.making });\n`);
  const rTrue = await runPublicProgram({ projectDir: pMakeTrue, making: true, maxRepairAttempts: 0 });
  assert.deepEqual(rTrue, { status: "done", result: { making: true } });
  const repTrue = await replayProgram({ projectDir: pMakeTrue });
  assert.equal(repTrue.same, true, JSON.stringify(repTrue));
  assert.deepEqual(repTrue.result, { status: "done", result: { making: true } });

  const pMakeFalse = project(t, `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ making: ctx.making });\n`);
  const rFalse = await runPublicProgram({ projectDir: pMakeFalse, making: false, maxRepairAttempts: 0 });
  assert.deepEqual(rFalse, { status: "done", result: { making: false } });
  const repFalse = await replayProgram({ projectDir: pMakeFalse });
  assert.equal(repFalse.same, true, JSON.stringify(repFalse));
  assert.deepEqual(repFalse.result, { status: "done", result: { making: false } });

  // 2. Once a pure dry-run replay leaves its record (`state.left`), a second concurrent request while `programOver()` is still false must NOT fall through to live handlers!
  const { EventEmitter } = await import("node:events");
  const { createIPCServer } = await import("../packages/runtime/dist/ipc-server.js");
  const { createReplay } = await import("../packages/runtime/dist/replay.js");
  const dryReplay = createReplay({ run: "sample", attempt: 0, calls: [], state: {} });
  let liveHits = 0;
  let leftStops = 0;
  dryReplay.whenLeft(() => { leftStops += 1; });
  const server = createIPCServer({
    token: "test-tok",
    journal: { call: () => ({ seq: 1, end() {} }) },
    programOver: () => false,
    replaying: dryReplay,
    usage() { liveHits += 1; return {}; },
  });
  const sendSyntheticUsage = () => {
    const req = Object.assign(new EventEmitter(), {
      method: "POST",
      url: "/ctx/usage",
      headers: { authorization: "Bearer test-tok" },
    });
    const res = Object.assign(new EventEmitter(), {
      writeHead(code) { this.status = code; },
      end() { this.writableEnded = true; },
    });
    server.emit("request", req, res);
    req.emit("data", Buffer.from("{}"));
    req.emit("end");
    return res;
  };
  const first = sendSyntheticUsage();
  const second = sendSyntheticUsage();
  await new Promise(setImmediate);
  assert.equal(leftStops, 1);
  assert.equal(liveHits, 0, "trailing IPC request after dry-run LeftTheRecord must never reach live handler");
  assert.equal(first.status, undefined);
  assert.equal(second.status, undefined);
});
