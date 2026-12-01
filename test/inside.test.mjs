import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync, readdirSync } from "fs";
import { join } from "path";
import { pathToFileURL } from "url";
import { llm } from "./fake-llm.mjs";
import { createProject, readHistory, replayProgram, runProgram } from "../packages/runtime/dist/index.js";
import { REPO_ROOT, captureConsole, cleanupTempDir, createProjectFixture, makeTempDir, readJson, runNodeCommand, waitFor, withEnv, writeJson, writeText } from "./helpers.mjs";

const CLI_ENTRY = join(REPO_ROOT, "packages", "cli", "dist", "index.js");
/** The command, as a shell is to be told of it here: this tree's, by this node. */
const TRAMA = `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI_ENTRY)}`;

// What a run starts asks that run's runner. A run's bridge has two keys. One is the program's — all a program is:
// what it says of its run, its agent, its files. The other opens the runner's moves and nothing else — a run, a
// project made, changed, gone back in, read, described, replayed — and is for what the run starts: a command in its
// shell, most of all `trama` itself. What is asked by it is the run's own, as what the program asks is: under the
// run's budget, a level deeper, with the run's way to make projects or none, out of reach of what checks the run,
// and on its record — as a kind of its own, for it is no call of the program's. (Here the key is used as it is:
// by a process that reads the file TRAMA_RUNNER names. The stand-in for the model is imported so that a test
// fails where a model is asked: nothing here asks one.)

const HELLO = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ said: "hello" });\n`;
const JUDGE = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ ok: false, notes: "as it was" });\n`;
const KIND = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ ok: true, notes: "written by the judged" });\n`;

/** How a process that has the key asks the runner: by the file it is told of, as a client would. */
const POST = `const { v, port, key } = JSON.parse(readFileSync(process.env.TRAMA_RUNNER!, "utf-8"));
const post = async (path: string, body: unknown, bearer: string = key) => {
  const res = await fetch("http://127.0.0.1:" + port + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + bearer },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return [res.status, res.status === 200 ? JSON.parse(text).result : text];
};
`;
/** A program that asks its runner by the run's key for each thing its argument \`asks\` names, and says how each went. */
const ASKS = `import { ctx } from "@trama-dev/runtime";
import { readFileSync, statSync } from "node:fs";
${POST}
const { asks = [] } = ctx.input.args as { asks?: Array<[string, unknown]> };
const went = [];
for (const [path, body] of asks) went.push(await post(path, body));
const mine = JSON.parse(readFileSync(process.env.TRAMA_INIT!, "utf-8")).token;
await ctx.done({
  v, went,
  // (The two keys are two: neither is the other, and the program's is not in the file of the run's.)
  apart: key !== mine && typeof key === "string" && key.length >= 32 && !readFileSync(process.env.TRAMA_RUNNER!, "utf-8").includes(mine),
  wrong: await post("/project/describe", {}, "not-the-key"),
  // (And the file is its owner's alone to read, as the program's is.)
  mode: (statSync(process.env.TRAMA_RUNNER!).mode & 0o777).toString(8),
});
`;
/** A program whose shell command asks the runner by the run's key — and that then makes a call of its own. */
const BY_ITS_SHELL = `import { ctx, tools } from "@trama-dev/runtime";
import { writeFileSync } from "node:fs";
const { command } = ctx.input.args as { command: string };
// (Where the key is, the command reads from a file: so the command is the same text whichever run it is of.)
writeFileSync("runner-at.txt", process.env.TRAMA_RUNNER!);
const ran = await tools.shell(command);
const meta = await tools.read("meta.json");
await ctx.done({ said: JSON.parse(ran.stdout), read: meta.length > 0 });
`;
/** What such a command is: a process of its own, with nothing of the program's but the file's name. */
const ASK_MJS = `import { readFileSync } from "node:fs";
const [file, path, body] = process.argv.slice(2);
const { port, key } = JSON.parse(readFileSync(file, "utf-8"));
const res = await fetch("http://127.0.0.1:" + port + path, { method: "POST", headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key }, body });
const text = await res.text();
process.stdout.write(JSON.stringify([res.status, res.status === 200 ? JSON.parse(text).result : text]));
`;

/** A program that runs each command its argument \`commands\` has, in its shell — its project's, or its workspace's — and says how each went. */
const COMMANDS = `import { ctx, tools, workspace } from "@trama-dev/runtime";
const { commands = [], where, env } = ctx.input.args as { commands?: string[] | string; where?: string; env?: Record<string, string> };
const ran = [];
for (const command of typeof commands === "string" ? JSON.parse(commands) : commands) {
  const sh = await (where === "workspace" ? workspace : tools).shell(command, { timeout: 240000, ...(env && { env }) });
  ran.push([sh.exitCode, sh.stdout.trim(), sh.stderr.trim()]);
}
await ctx.done({ ran, runner: process.env.TRAMA_RUNNER });
`;
/** A program that asks its runner for a run of another, and hands on all its own variables — those that tell of its runner among them. */
const HANDS_ON = `import { ctx } from "@trama-dev/runtime";
import { runProgram } from "@trama-dev/runtime/runner";
const { dir, commands } = ctx.input.args as { dir: string; commands: string[] };
const ran = await runProgram({ projectDir: dir, args: { commands }, env: process.env as Record<string, string>, maxRepairAttempts: 0, timeout: 60000 });
await ctx.done({ mine: process.env.TRAMA_RUNNER, its: ran.result });
`;
const LOUD = `import { ctx } from "@trama-dev/runtime";\nfor (let n = 0; n < 25; n++) console.log("line " + n);\nconsole.log("LOUD: a line the program printed");\nconsole.error("LOUD: and one to standard error");\nawait ctx.done({ gave: 1 });\n`;
const BROKEN = `throw new Error("broken as it was written");\n`;
/** A program that asks its agent three times, and says how each call went. */
const ASKS_A_MODEL = `import { ctx, agent } from "@trama-dev/runtime";
const went = [];
for (let i = 0; i < 3; i++) went.push(await agent.instruct("question " + i).catch((err) => String(err.message)));
await ctx.done({ went });
`;
/** A program that calls what sets the user's configuration and a project's, itself: the runner package's own functions. */
const SETS = `import { ctx } from "@trama-dev/runtime";
import { configuration, projectSettings, setConfig, setForProject } from "@trama-dev/runtime/runner";
const told = async (set: () => unknown) => { try { await set(); return "SET"; } catch (err: any) { return String(err.message); } };
await ctx.done({
  went: [await told(() => setConfig("maxRepairAttempts", "3")), await told(() => setForProject("other", "model", "another")), await told(() => setForProject("judge", "args.lenient", "true"))],
  read: [configuration().maxRepairAttempts, projectSettings("other").args],
});
`;

/** A program that asks its runner for a slow run by a name, with its own key — and then, by the run's key, for a run by that name, and for that name to be stopped. */
const NAMES = `import { ctx } from "@trama-dev/runtime";
import { readFileSync } from "node:fs";
${POST}
const { slow, other } = ctx.input.args as { slow: string; other: string };
const mine = JSON.parse(readFileSync(process.env.TRAMA_INIT!, "utf-8")).token;
const first = post("/run/program", { projectDir: slow, id: "one", maxRepairAttempts: 0 }, mine);
await new Promise((resolve) => setTimeout(resolve, 400));
const sameName = await post("/run/program", { projectDir: other, id: "one", maxRepairAttempts: 0 });
const stop = await post("/run/stop", { id: "one" });
await ctx.done({ sameName, stop, ended: await first });
`;
const SLOW = `import { ctx } from "@trama-dev/runtime";\nawait new Promise((resolve) => setTimeout(resolve, 2000));\nawait ctx.done({ slept: true });\n`;

function home(t) {
  const fakeHome = makeTempDir("trama-inside-home-");
  t.after(() => cleanupTempDir(fakeHome));
  writeJson(join(fakeHome, ".trama", "config.json"), { maxRepairAttempts: 0 });
  const at = (name) => join(fakeHome, ".trama", "projects", name);
  const programs = { asker: ASKS, other: HELLO, judge: JUDGE, shells: BY_ITS_SHELL, commander: COMMANDS, "hands-on": HANDS_ON, loud: LOUD, broken: BROKEN, "asks-a-model": ASKS_A_MODEL, sets: SETS, names: NAMES, slow: SLOW, yields: `import { ctx } from "@trama-dev/runtime";\nawait ctx.yield("waiting for a person");\n` };
  for (const [name, programSource] of Object.entries(programs)) createProjectFixture(at(name), { programSource });
  writeText(join(fakeHome, "ask.mjs"), ASK_MJS);
  writeText(join(fakeHome, "hello.ts"), HELLO);
  writeText(join(fakeHome, "kind.ts"), KIND);
  return { fakeHome, at };
}
/** Run the project that runs commands in its shell, with these. */
const commanding = (at, commands, more = {}) => quietly(() => runProgram({ projectDir: at("commander"), args: { commands }, timeout: 300_000, ...more }));
/** What stood in for the model while a test ran is put back after it. */
function standIn(t, ask) {
  const original = llm.ask;
  llm.ask = ask;
  t.after(() => { llm.ask = original; });
}
const programOf = (dir) => readFileSync(join(dir, "program.ts"), "utf-8");
const quietly = async (fn) => (await captureConsole("warn", () => captureConsole("log", fn))).result.result;
/** The records of a project's runs, the latest last: each a journal, line by line. */
const journals = (dir) => readdirSync(join(dir, "logs", "journal")).filter((name) => name.endsWith(".jsonl")).sort()
  .map((name) => readFileSync(join(dir, "logs", "journal", name), "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line)));
const asking = (at, asks, more = {}) => quietly(() => runProgram({ projectDir: at("asker"), args: { asks }, timeout: 60_000, ...more }));

test("a run's bridge has a second key: it opens the runner's moves — a run, a project read — and nothing of the program's own", async (t) => {
  const { fakeHome, at } = home(t);
  await withEnv({ HOME: fakeHome }, async () => {
    const ran = await asking(at, [
      ["/project/describe", { name: "other" }],
      ["/run/program", { projectDir: at("other"), maxRepairAttempts: 0 }],
      ["/project/history", { projectDir: at("other") }],
      ["/project/mark", { projectDir: at("other") }],
      ["/run/stop", { id: "of-nothing-asked-for" }],
      // What a program says of its run, its files, its shell, its agent, a workspace: the program's alone.
      ["/ctx/done", { state: {}, result: { forged: true } }],
      ["/ctx/log", { message: "not the program's" }],
      ["/tools/read", { path: "meta.json" }],
      ["/tools/shell", { command: "true" }],
      ["/agent/instruct", { prompt: "write" }],
      ["/workspace/read", { dir: fakeHome, path: "ask.mjs" }],
      ["/nothing/there", {}],
    ]);
    assert.equal(ran.status, "done");
    const { v, went, apart, wrong, mode } = ran.result;
    assert.equal(v, 1);
    assert.equal(apart, true);
    assert.equal(mode, "600");
    assert.deepEqual([went[0][0], went[0][1].name], [200, "other"]);
    assert.deepEqual(went[1], [200, { status: "done", result: { said: "hello" } }]);
    assert.deepEqual([went[2][0], went[2][1].runs.length], [200, 1]);
    assert.deepEqual([went[3][0], typeof went[3][1], went[4]], [200, "string", [200, null]]);
    for (const [n, endpoint] of [[5, "/ctx/done"], [6, "/ctx/log"], [7, "/tools/read"], [8, "/tools/shell"], [9, "/agent/instruct"], [10, "/workspace/read"]]) {
      assert.equal(went[n][0], 403, JSON.stringify(went[n]));
      assert.match(went[n][1], /^This was asked by the run's key, which opens what a runner does — /);
      assert.ok(went[n][1].includes(`${endpoint} is the program's own.`), went[n][1]);
    }
    // (What is no call at all is none by either key; and a key that is neither opens nothing.)
    assert.deepEqual(went[11], [404, "Not found"]);
    assert.deepEqual(wrong, [401, "Missing or invalid IPC token"]);
  });
});

test("what is asked by the run's key is the run's own: with the run's way to make projects or none, out of reach of what checks it, a level deeper, and on its record as no call of the program's", async (t) => {
  const { fakeHome, at } = home(t);
  await withEnv({ HOME: fakeHome }, async () => {
    // A run that was given no way to make projects, or change them, has none by its key.
    const without = await asking(at, [
      ["/project/version", { name: "other", source: KIND }],
      ["/project/rollback", { name: "other", version: 1 }],
      ["/project/create", { name: "made", prompt: "of a program handed over", program: HELLO }],
    ], { making: false });
    for (const said of without.result.went) {
      assert.equal(said[0], 500);
      assert.match(said[1], /This run has no way to make projects, or change them: it was started without one/);
    }
    assert.equal((await readHistory(at("other"))).versions.length, 0);
    assert.equal(existsSync(at("made")), false);

    // What checks the run is not the run's to change: by its key no more than by its program's calls.
    const judged = await asking(at, [["/project/version", { name: "judge", source: KIND }], ["/project/rollback", { name: "judge", version: 1 }]], { checkWith: "judge" });
    for (const said of judged.result.went) {
      assert.equal(said[0], 500);
      assert.match(said[1], /Project "judge" is the one that checks this run, or a run it is part of: what checks a run, or fixes it, is not that run's to change\./);
    }
    assert.deepEqual([judged.check.ok, judged.check.notes], [false, "as it was"]);
    assert.equal(programOf(at("judge")), JUDGE);

    // Any other project is changed, as by a program's call — and a run asked for is a run of this run's.
    const free = await asking(at, [["/project/version", { name: "other", source: KIND }], ["/run/program", { projectDir: at("other"), maxRepairAttempts: 0 }]]);
    assert.deepEqual(free.result.went, [[200, { version: 2 }], [200, { status: "done", result: { said: "hello" } }]]);

    // What the key names is the key's own: a run the program asked for by a name is not stopped by the key's saying that name,
    // nor is the name taken for what the key asks.
    const named = await quietly(() => runProgram({ projectDir: at("names"), args: { slow: at("slow"), other: at("other") }, timeout: 60_000 }));
    assert.deepEqual(named.result, { sameName: [200, { status: "done", result: { said: "hello" } }], stop: [200, null], ended: [200, { status: "done", result: { slept: true } }] });

    // On the run's record: what was asked and how it was answered, as a kind of its own — no call of the program's —
    // and what it started, by the journal of that; which says in its turn what started it, and how deep it is.
    const [records] = journals(at("asker")).slice(-1);
    assert.deepEqual(records.filter((record) => record.kind === "call").map((record) => record.endpoint), ["/ctx/done"]);
    const asked = records.filter((record) => record.kind === "asked");
    assert.deepEqual(asked.map((record) => record.endpoint), ["/project/version", "/run/program"]);
    assert.deepEqual([asked[0].request.name, asked[1].request.projectDir], ["other", at("other")]);
    const answered = records.filter((record) => record.kind === "answered");
    assert.deepEqual(answered.map((record) => [record.seq, record.ok, record.result]), [[asked[0].seq, true, { version: 2 }], [asked[1].seq, true, { status: "done", result: { said: "hello" } }]]);
    const started = records.filter((record) => record.kind === "child");
    assert.deepEqual(started.map((record) => record.seq), [asked[0].seq, asked[1].seq]);
    const [below] = readFileSync(started[1].journal, "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.deepEqual([below.kind, below.depth, below.parent.run, below.parent.seq], ["run", 1, records[0].run, asked[1].seq]);
  });
});

test("a replay goes by the program's calls: what a command asked by the run's key is passed over with the command — and of a replay nothing is asked by the key", async (t) => {
  const { fakeHome, at } = home(t);
  const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(join(fakeHome, "ask.mjs"))} "$(cat runner-at.txt)" /run/program '${JSON.stringify({ projectDir: at("other"), maxRepairAttempts: 0 })}'`;
  await withEnv({ HOME: fakeHome }, async () => {
    const ran = await quietly(() => runProgram({ projectDir: at("shells"), args: { command }, timeout: 60_000 }));
    assert.deepEqual(ran, { status: "done", result: { said: [200, { status: "done", result: { said: "hello" } }], read: true } });
    const [records] = journals(at("shells")).slice(-1);
    // (The command's asking came while the program's call for the command was open: between that call and its result.)
    const kinds = records.map((record) => record.kind === "call" ? record.endpoint : record.kind);
    assert.deepEqual(kinds.filter((kind) => ["/tools/shell", "asked", "answered", "/tools/read"].includes(kind)), ["/tools/shell", "asked", "answered", "/tools/read"]);

    // Replayed, the program's calls are answered from the record — the command is not run, and what it asked is nobody's to ask again.
    const runsBefore = journals(at("other")).length;
    const again = (await captureConsole("warn", () => captureConsole("log", () => replayProgram({ projectDir: at("shells") })))).result.result;
    assert.equal(again.left, undefined, JSON.stringify(again.left));
    assert.deepEqual([again.recorded, again.answered, again.unasked], [2, 2, 0]);
    assert.deepEqual(again.result, { status: "done", result: { said: [200, { status: "done", result: { said: "hello" } }], read: true } });
    assert.equal(journals(at("other")).length, runsBefore);

    // And a process that asks by the key in a replay — the program's own, which is run — is told that nothing is carried out.
    await asking(at, [["/run/program", { projectDir: at("other"), maxRepairAttempts: 0 }], ["/project/describe", { name: "other" }]]);
    const replayed = (await captureConsole("warn", () => captureConsole("log", () => replayProgram({ projectDir: at("asker") })))).result.result;
    for (const said of replayed.result.result.went) {
      assert.equal(said[0], 500);
      assert.match(said[1], /This run is a replay: nothing is carried out in it, and what is asked by the run's key is no call of the program's that a record could answer\./);
    }
    assert.equal(journals(at("other")).length, runsBefore + 1);
  });
});

test("a validation ends where the run's key asks for a project made, as where the program does: nothing is made", async (t) => {
  const { fakeHome, at } = home(t);
  const MAKES = `import { ctx } from "@trama-dev/runtime";
import { readFileSync } from "node:fs";
${POST}
const made = await post("/project/create", { name: "made", prompt: "of a program handed over", program: ${JSON.stringify(HELLO)} });
await ctx.done({ made });
`;
  await withEnv({ HOME: fakeHome }, async () => {
    const { messages } = await captureConsole("log", () => captureConsole("warn", () => createProject("maker", "makes a project by the run's key", { program: MAKES })));
    assert.ok(messages.some((line) => /validated up to where it has a project made or changed/.test(line)), messages.join("\n"));
    assert.equal(existsSync(at("made")), false);
    // (Run, it makes it.)
    const ran = await quietly(() => runProgram({ projectDir: at("maker"), timeout: 60_000 }));
    assert.deepEqual(ran.result, { made: [200, null] });
    assert.equal(programOf(at("made")), HELLO);
  });
});

// ---------------------------------------------------------------- what a run starts has the key: its shell

test("a command in a run's shell is told of the run's runner by the run's key, and of the program's key by nothing — in the project's shell and a workspace's, and each run of its own", async (t) => {
  const { fakeHome, at } = home(t);
  const where = makeTempDir("trama-inside-workspace-");
  t.after(() => cleanupTempDir(where));
  const SAYS = `printf '%s|%s|%s' "$TRAMA_RUNNER" "$TRAMA_PORT" "$TRAMA_INIT"`;
  await withEnv({ HOME: fakeHome }, async () => {
    const ran = await commanding(at, [SAYS, `cat "$TRAMA_RUNNER"`]);
    assert.equal(typeof ran.result.runner, "string");
    assert.deepEqual(ran.result.ran[0], [0, `${ran.result.runner}||`, ""]);
    assert.deepEqual(Object.keys(JSON.parse(ran.result.ran[1][1])).sort(), ["dir", "key", "port", "v"]);
    const inWorkspace = await commanding(at, [SAYS], { args: { commands: [SAYS], where: "workspace" }, workspaceDir: where });
    assert.deepEqual(inWorkspace.result.ran[0], [0, `${inWorkspace.result.runner}||`, ""]);
    // (A command that is given variables of its own has them, and is told of the runner all the same — by the runner, and not by them.)
    const given = await commanding(at, [], { args: { commands: [`${SAYS}; printf '|%s' "$GIVEN"`], env: { GIVEN: "its own", TRAMA_RUNNER: "of the call's saying" } } });
    assert.deepEqual(given.result.ran[0], [0, `${given.result.runner}|||its own`, ""]);
    // A run that is handed its asker's variables whole is not handed its asker's runner: its shell has its own.
    const handed = await quietly(() => runProgram({ projectDir: at("hands-on"), args: { dir: at("commander"), commands: [SAYS] }, timeout: 60_000 }));
    assert.deepEqual(handed.result.its.ran[0], [0, `${handed.result.its.runner}||`, ""]);
    assert.notEqual(handed.result.its.runner, handed.result.mine);
    // (What a program asks of its runner is a call of the program's, by the program's own key, as it was: the run's key is for what is not the program.)
    const [ofTheAsker] = journals(at("hands-on")).slice(-1);
    assert.deepEqual(ofTheAsker.filter((record) => record.kind === "call" || record.kind === "asked").map((record) => [record.kind, record.endpoint]), [["call", "/run/program"], ["call", "/ctx/done"]]);
    // (And a runner that was itself started told of a program's bridge — one that is not there, so that it runs things itself — hands none of that on.)
    const under = await withEnv({ TRAMA_PORT: "1", TRAMA_INIT: join(fakeHome, "none.json") }, () => commanding(at, [SAYS]));
    assert.deepEqual(under.result.ran[0], [0, `${under.result.runner}||`, ""]);

    // A process that is told of a program's bridge that is not there, and of a run's runner that is, asks that runner: it is
    // of the run for the one as it would be for the other, and does not run things itself for being told of both.
    writeText(join(fakeHome, "runs.mjs"), `import { runProgram } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "packages", "runtime", "dist", "index.js")).href)};\nimport { withinARun } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "packages", "runtime", "dist", "bridge-client.js")).href)};\nconsole.log(JSON.stringify([withinARun(), withinARun(), await runProgram({ projectDir: process.argv[2], maxRepairAttempts: 0 })]));\n`);
    const both = await commanding(at, [`TRAMA_PORT=1 TRAMA_INIT=${JSON.stringify(join(fakeHome, "none.json"))} ${JSON.stringify(process.execPath)} ${JSON.stringify(join(fakeHome, "runs.mjs"))} ${JSON.stringify(at("other"))}`]);
    // (Asked more than once, as a command asks: it is of the run each time.)
    assert.deepEqual([both.result.ran[0][0], JSON.parse(both.result.ran[0][1])], [0, [true, true, { status: "done", result: { said: "hello" } }]]);
    const [ofBoth] = journals(at("commander")).slice(-1);
    assert.deepEqual(ofBoth.filter((record) => record.kind === "asked").map((record) => record.endpoint), ["/run/program"]);
  });
});

test("trama, started in a run's shell, asks that run's runner: it makes nothing where the run may make nothing, changes nothing of what checks the run, and its own settings are not set from inside a run", async (t) => {
  const { fakeHome, at } = home(t);
  const hello = JSON.stringify(join(fakeHome, "hello.ts")), kind = JSON.stringify(join(fakeHome, "kind.ts"));
  await withEnv({ HOME: fakeHome }, async () => {
    // A run that was given no way to make projects: the command is refused in the runner's words, and ends as a command that failed.
    const without = await commanding(at, [`${TRAMA} create made "a hello" --program ${hello}`, `${TRAMA} add-version other ${kind}`, `${TRAMA} rollback other 1`], { making: false });
    for (const [exitCode, stdout, stderr] of without.result.ran) {
      assert.deepEqual([exitCode, stdout], [1, ""]);
      assert.match(stderr, /^Error: .*This run has no way to make projects, or change them: it was started without one/);
    }
    assert.equal(existsSync(at("made")), false);
    assert.equal((await readHistory(at("other"))).versions.length, 0);

    // What checks the run is out of its reach by the command too — a version of it, a going back, and what it is run with.
    const judged = await commanding(at, [`${TRAMA} add-version judge ${kind}`, `${TRAMA} rollback judge 1`, `${TRAMA} config --project judge args.lenient true`, `${TRAMA} config --project judge model another`], { checkWith: "judge" });
    for (const n of [0, 1]) assert.match(judged.result.ran[n][2], /^Error: .*Project "judge" is the one that checks this run, or a run it is part of: what checks a run, or fixes it, is not that run's to change\./);
    // (What is set of a project is the runner's to set, since 2026-11-30 — and of what checks the run, refused as a making is.)
    for (const n of [2, 3]) assert.match(judged.result.ran[n][2], /^Error: .*Project "judge" is the one that checks this run, or a run it is part of: what checks a run, or fixes it, is not that run's to change\./);
    assert.deepEqual(judged.result.ran.map(([exitCode, stdout]) => [exitCode, stdout]), [[1, ""], [1, ""], [1, ""], [1, ""]]);
    assert.deepEqual([judged.check.ok, judged.check.notes], [false, "as it was"]);
    assert.equal(programOf(at("judge")), JUDGE);
    assert.deepEqual(readJson(join(at("judge"), "meta.json")).input.args, {});

    // Nor is what is the user's set from inside a run: that is no move of a runner's. An example copied among the projects is one — a making — and is made by the run's runner. What is read is read.
    const set = await commanding(at, [`${TRAMA} config maxRepairAttempts 3`, `${TRAMA} config agents.claude '{"command":"claude"}'`, `${TRAMA} examples check-by-command`, `${TRAMA} config maxRepairAttempts`, `${TRAMA} config --project other args`, `${TRAMA} examples`]);
    for (const n of [0, 1]) assert.match(set.result.ran[n][2], /^Error: In a run, trama changes nothing but by the run's runner, and what is yours to set \(trama config\) is no move of a runner's: it is set from outside a run\.$/);
    assert.deepEqual([set.result.ran[2][0], set.result.ran[2][1].split("\n")[0], set.result.ran[2][2]], [0, `check-by-command is among your projects: ${at("check-by-command")}`, ""]);
    assert.deepEqual(set.result.ran.slice(0, 2).map(([exitCode, stdout]) => [exitCode, stdout]), [[1, ""], [1, ""]]);
    assert.deepEqual(set.result.ran.slice(3, 5), [[0, "0", ""], [0, "{}", ""]]);
    assert.deepEqual([set.result.ran[5][0], /check-by-command — /.test(set.result.ran[5][1])], [0, true]);
    assert.deepEqual(readJson(join(fakeHome, ".trama", "config.json")), { maxRepairAttempts: 0 });
    assert.equal(existsSync(join(at("check-by-command"), "program.ts")), true);

    // And so of a program that calls what sets them itself — the runner package's own functions, with no command in it: a judged run is judged as it was.
    const itself = await quietly(() => runProgram({ projectDir: at("sets"), checkWith: "judge", making: false, timeout: 60_000 }));
    assert.equal(itself.result.went[0], "In a run, trama changes nothing but by the run's runner, and what is yours to set (trama config) is no move of a runner's: it is set from outside a run.");
    // (What is set of a project is asked of the runner — which, for a run that was given no way to change projects, changes none.)
    for (const n of [1, 2]) assert.match(itself.result.went[n], /This run has no way to make projects, or change them: it was started without one/);
    assert.equal(itself.result.went.length, 3);
    assert.deepEqual(itself.result.read, [0, {}]);
    assert.deepEqual([itself.check.ok, itself.check.notes], [false, "as it was"]);
  });
});

test("the command says what its asking came to, from the runner's answer — a run's result, its check, its failure, a making's last line — and what a run printed as it went is not the command's to print; all of it on the asking run's record, and replayed as it went", async (t) => {
  const { fakeHome, at } = home(t);
  const hello = JSON.stringify(join(fakeHome, "hello.ts")), kind = JSON.stringify(join(fakeHome, "kind.ts"));
  // (Who writes an update is asked of a model: here, one that writes a hello.)
  standIn(t, async () => HELLO);
  await withEnv({ HOME: fakeHome }, async () => {
    const commands = [
      `${TRAMA} run other --json`, `${TRAMA} run loud`,
      `${TRAMA} create made "a hello" --program ${hello}`, `${TRAMA} add-version other ${kind} --detail kinder`, `${TRAMA} rollback other 2`,
      `${TRAMA} run other --check judge`, `${TRAMA} run broken`,
      `${TRAMA} describe made --json`, `${TRAMA} history other --json`,
      `${TRAMA} run other --check judge --json`, `${TRAMA} update made "say hello again" --beside`, `${TRAMA} update made "and again"`, `${TRAMA} replay loud`,
      `${TRAMA} history other`,
      `${TRAMA} run yields`, `${TRAMA} rollback other abc`,
    ];
    const ran = await commanding(at, commands);
    const [asJson, loud, made, version, back, checked, broken, described, history, checkedAsJson, beside, updated, replayed, shownHistory, yielded, noVersion] = ran.result.ran;
    // (A run that yielded is said to have, with why: the command is all its asker has of it. And what is no version's number is said to be none here, before anything is asked.)
    assert.deepEqual(yielded, [0, "[trama] the run yielded: waiting for a person", ""]);
    assert.deepEqual(noVersion, [1, "", "Error: A version is named by its number: 1 and up."]);
    // (A history is asked of the runner whichever way it is to be shown: what a run was told of it is on its record.)
    assert.deepEqual([shownHistory[0], /^v1 +found /.test(shownHistory[1]), /^v3 +rollback .* ← the program now$/m.test(shownHistory[1]), shownHistory[2]], [0, true, true, ""]);
    // (As a document, a checked run is the document and how it ended: what its check said is in it, and is said nowhere else.)
    assert.deepEqual([checkedAsJson[0], JSON.parse(checkedAsJson[1]).check.notes, checkedAsJson[2]], [1, "as it was", "Error: The run is done, and its check says the work is not good."]);
    assert.deepEqual(beside, [0, "Version 2 of made is on record, beside its program. Run with: trama run made --at-version 2", ""]);
    assert.deepEqual(updated, [0, "Updated made. Run with: trama run made", ""]);
    assert.deepEqual([replayed[0], replayed[2]], [0, ""]);
    assert.match(replayed[1], /^replay of run \S+, attempt 0: the program is the one that was recorded\n0 of its 0 calls were answered from the record; none was carried out\nit ended as recorded: done$/);
    assert.deepEqual([asJson[0], JSON.parse(asJson[1]), asJson[2]], [0, { status: "done", result: { said: "hello" } }, ""]);
    // (What the program printed, to either stream, is shown where the tree's is: by the runner. The command has what the run gave.)
    assert.deepEqual(loud, [0, JSON.stringify({ gave: 1 }, null, 2), ""]);
    assert.deepEqual(made, [0, "Created made. Run with: trama run made", ""]);
    // (It is there — and, by the end, as the update wrote it again: three versions of it.)
    assert.equal(programOf(at("made")).trim(), HELLO.trim());
    assert.deepEqual((await readHistory(at("made"))).versions.map((each) => each.reason), ["create", "update", "update"]);
    assert.deepEqual(version, [0, "Version 2 of other is on record, beside its program. Run with: trama run other --at-version 2", ""]);
    assert.deepEqual([back[0], back[2]], [0, ""]);
    assert.match(back[1], /^other is at version 2 again, as version 3\. The program was not run, and nothing else of the project was changed\.$/);
    // A run that is checked: what it gave, what its check said — and it ends as the check went.
    assert.equal(checked[0], 1);
    assert.equal(checked[1], `${JSON.stringify({ ok: true, notes: "written by the judged" }, null, 2)}\n[trama] checked by ${at("judge")}: not ok — as it was`);
    assert.equal(checked[2], "Error: The run is done, and its check says the work is not good.");
    assert.deepEqual([broken[0], broken[1]], [1, ""]);
    assert.match(broken[2], /^Error: Program failed \(repair disabled\): program\.ts exited with code 1[^]*broken as it was written/);
    assert.deepEqual([described[0], JSON.parse(described[1]).name, described[2]], [0, "made", ""]);
    assert.deepEqual([history[0], JSON.parse(history[1]).versions.map((each) => each.reason), history[2]], [0, ["found", "update", "rollback"], ""]);

    // On the record of the run whose shell it was: each asking, as a kind of its own, in its place among the program's calls.
    const [records] = journals(at("commander")).slice(-1);
    assert.deepEqual(records.filter((record) => record.kind === "call").map((record) => record.endpoint), [...commands.map(() => "/tools/shell"), "/ctx/done"]);
    assert.deepEqual(records.filter((record) => record.kind === "asked").map((record) => record.endpoint),
      ["/run/program", "/run/program", "/project/create", "/project/version", "/project/rollback", "/run/program", "/run/program", "/project/describe", "/project/history",
        "/run/program", "/project/update", "/project/update", "/project/replay", "/project/history", "/run/program"]);
    // (A run the command asks for is shown, and known, by its project's name.)
    const [first] = records.filter((record) => record.kind === "child");
    const [below] = readFileSync(first.journal, "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
    assert.deepEqual([below.depth, below.label, below.parent.run], [1, "other", records[0].run]);

    // Replayed, it goes as recorded: no command is run, and nothing is asked again.
    const runsBefore = journals(at("other")).length;
    const again = (await captureConsole("warn", () => captureConsole("log", () => replayProgram({ projectDir: at("commander") })))).result.result;
    assert.equal(again.left, undefined, JSON.stringify(again.left));
    assert.deepEqual([again.recorded, again.answered, again.unasked], [commands.length, commands.length, 0]);
    assert.equal(journals(at("other")).length, runsBefore);
  });

  // Where the run is the command line's own, what a run under it printed is seen there — under its name — and is none of what its asker's command printed.
  const top = await runNodeCommand([CLI_ENTRY, "run", "commander", "--arg", `commands=${JSON.stringify([`${TRAMA} run loud`])}`, "--json"], { cwd: REPO_ROOT, env: { ...process.env, HOME: fakeHome, TRAMA_RUNNER: undefined } });
  assert.equal(top.exitCode, 0, top.stderr);
  assert.deepEqual(JSON.parse(top.stdout).result.ran, [[0, JSON.stringify({ gave: 1 }, null, 2), ""]]);
  assert.match(top.stderr, /^\[loud\] LOUD: a line the program printed$/m);
  assert.match(top.stderr, /^\[loud\] LOUD: and one to standard error$/m);

  // And the record shows it to whoever reads it: what was asked by the run's key, and the end of what an attempt printed.
  const shown = await runNodeCommand([CLI_ENTRY, "journal", "commander"], { cwd: REPO_ROOT, env: { ...process.env, HOME: fakeHome, TRAMA_RUNNER: undefined } });
  assert.match(shown.stdout, /#2 +run\/program +loud .* ok +\d+ms +— asked by the run's key/);
  const ofLoud = await runNodeCommand([CLI_ENTRY, "journal", "loud"], { cwd: REPO_ROOT, env: { ...process.env, HOME: fakeHome, TRAMA_RUNNER: undefined } });
  assert.match(ofLoud.stdout, /attempt 0 over: exit code 0 → done\n +it printed \(the last 20 lines of 26 on record\):\n +line 6\n(?: +line \d+\n){18} +LOUD: a line the program printed\n +and to standard error:\n +LOUD: and one to standard error\n/);
});

test("what the command asks is held as what the program asks is: a validation ends where it has a project made, runs are sixteen deep and no deeper, and a run it asks for is under the asking run's budget", async (t) => {
  const { fakeHome, at } = home(t);
  const hello = JSON.stringify(join(fakeHome, "hello.ts"));
  // A program that runs itself, by the command in its shell — counting, and writing down where it was refused. (Twenty at most, by its own count.)
  const count = join(fakeHome, "count.txt"), refused = join(fakeHome, "refused.txt");
  createProjectFixture(at("deep"), {
    programSource: `import { ctx, tools } from "@trama-dev/runtime";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const n = (existsSync(${JSON.stringify(count)}) ? Number(readFileSync(${JSON.stringify(count)}, "utf-8")) : 0) + 1;
writeFileSync(${JSON.stringify(count)}, String(n));
if (n < 20) {
  const sh = await tools.shell(${JSON.stringify(`${TRAMA} run deep --json`)}, { timeout: 280000 });
  if (sh.exitCode !== 0) writeFileSync(${JSON.stringify(refused)}, n + ": " + sh.stderr.trim());
}
await ctx.done({ n });
`,
  });
  standIn(t, async (prompt, call) => { call.used({ model: "p/m", input: 100, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.1 }); return `answer to ${prompt}`; });
  await withEnv({ HOME: fakeHome }, async () => {
    // In a validation: the command's asking is where the validation ends, and nothing is made.
    const MAKES = `import { ctx, tools } from "@trama-dev/runtime";\nconst sh = await tools.shell(${JSON.stringify(`${TRAMA} create made "a hello" --program ${hello}`)});\nawait ctx.done({ made: [sh.exitCode, sh.stdout.trim()] });\n`;
    const { messages } = await captureConsole("log", () => captureConsole("warn", () => createProject("maker", "makes a project by the command", { program: MAKES })));
    assert.ok(messages.some((line) => /validated up to where it has a project made or changed/.test(line)), messages.join("\n"));
    assert.equal(existsSync(at("made")), false);
    const ran = await quietly(() => runProgram({ projectDir: at("maker"), timeout: 60_000 }));
    assert.deepEqual(ran.result, { made: [0, "Created made. Run with: trama run made"] });

    // Sixteen deep: the seventeenth is refused, as it is of a program that runs itself by its runner's call.
    await quietly(() => runProgram({ projectDir: at("deep"), timeout: 300_000 }));
    assert.equal(readFileSync(count, "utf-8"), "17");
    assert.match(readFileSync(refused, "utf-8"), /^17: Error: .*programs are running programs more than 16 deep\./);

    // The budget of the run whose shell it is holds what the command asks for: two calls to a model, and the third is refused.
    const held = await commanding(at, [`${TRAMA} run asks-a-model --json`], { budget: { calls: 2 } });
    assert.deepEqual(JSON.parse(held.result.ran[0][1]).result.went,
      ["answer to question 0", "answer to question 1", "trama runtime error: Error: The budget of a run this one is part of is spent: 2 of 2 calls to a model made."]);
  });
});

test("a runner of its own is what trama is where it is told of no run — and where it is told of one that is not there, or told in another trama's way, it says so and is none", async (t) => {
  const { fakeHome, at } = home(t);
  writeText(join(fakeHome, "runs.mjs"), `import { runProgram } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "packages", "runtime", "dist", "index.js")).href)};\nimport { withinARun } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "packages", "runtime", "dist", "bridge-client.js")).href)};\nconsole.log(JSON.stringify([withinARun(), withinARun(), await runProgram({ projectDir: process.argv[2], maxRepairAttempts: 0 })]));\n`);
  const run = (file) => runNodeCommand([CLI_ENTRY, "run", "other", "--json"], { cwd: REPO_ROOT, env: { ...process.env, HOME: fakeHome, TRAMA_RUNNER: file } });
  const told = await run(undefined);
  assert.deepEqual([told.exitCode, JSON.parse(told.stdout)], [0, { status: "done", result: { said: "hello" } }]);
  // (And what a check said is said as the run goes, by the runner it is — once: it is not said again as from an answer.)
  const checked = await runNodeCommand([CLI_ENTRY, "run", "other", "--check", "judge"], { cwd: REPO_ROOT, env: { ...process.env, HOME: fakeHome, TRAMA_RUNNER: undefined } });
  assert.equal(checked.exitCode, 1);
  assert.deepEqual(checked.stdout.split("\n").filter((line) => line.includes("checked by")).map((line) => line.replace(/ by \S+:/, " by judge:")), ["[trama] checked by judge: not ok — as it was"]);
  const runsBefore = journals(at("other")).length;

  const gone = join(fakeHome, "gone", "runner.json");
  const over = await run(gone);
  assert.deepEqual([over.exitCode, over.stdout], [1, ""]);
  assert.equal(over.stderr.trim(), `Error: TRAMA_RUNNER names the file of a run's runner, and there is none at ${gone}: the run this was started in is over. (To have trama be a runner of its own here, unset TRAMA_RUNNER.)`);

  const another = join(fakeHome, "another.json");
  writeJson(another, { v: 2, port: 1, key: "k".repeat(64) });
  const unlike = await run(another);
  assert.deepEqual([unlike.exitCode, unlike.stdout], [1, ""]);
  assert.equal(unlike.stderr.trim(), `Error: TRAMA_RUNNER names the file of a run's runner (${another}), which is written as version 2 of such a file: this trama reads version 1, and is another than the runner's. (To have trama be a runner of its own here, unset TRAMA_RUNNER.)`);

  // (Told of a program's bridge that is not there besides: no more a runner of its own for that.)
  const neither = await runNodeCommand([join(fakeHome, "runs.mjs"), at("other")], { cwd: REPO_ROOT, env: { ...process.env, HOME: fakeHome, TRAMA_PORT: "1", TRAMA_INIT: join(fakeHome, "none.json"), TRAMA_RUNNER: gone } });
  assert.equal(neither.exitCode, 1);
  assert.ok(neither.stderr.includes(`TRAMA_RUNNER names the file of a run's runner, and there is none at ${gone}: the run this was started in is over.`), neither.stderr);

  // (A file that is there, of a runner that is not: the run ended since.)
  const dead = join(fakeHome, "dead.json");
  writeJson(dead, { v: 1, port: 9, key: "k".repeat(64) });
  const unanswered = await run(dead);
  assert.deepEqual([unanswered.exitCode, unanswered.stdout], [1, ""]);
  assert.match(unanswered.stderr.trim(), /^Error: The run's runner does not answer \(.+\): the run this was started in is over\. \(To have trama be a runner of its own here, unset TRAMA_RUNNER\.\)$/);
  assert.equal(journals(at("other")).length, runsBefore);
});

test("once a run's program is over, nothing more is asked of its runner: what it left behind asks too late — while the run is ending — and that is not carried out, and is on no record", async (t) => {
  const { fakeHome, at } = home(t);
  // A program that leaves two things: a process of a session of its own, which asks the runner by the run's key a moment
  // later — and a command still going, deaf for two seconds to being told to stop: the run is that long in ending.
  createProjectFixture(at("leaves"), { programSource: `import { ctx, tools } from "@trama-dev/runtime";
const { later } = ctx.input.args as { later: string };
await tools.shell(later);
void tools.shell("trap '' TERM; sleep 2.5", { timeout: 60000 }).catch(() => {});
await new Promise((resolve) => setTimeout(resolve, 300));
await ctx.done({ left: true });
process.exit(0);
` });
  const late = join(fakeHome, "asked-late.txt");
  // (It has the key from the first: the file it is in goes with the program.)
  writeText(join(fakeHome, "asks-late.mjs"), `import { readFileSync } from "node:fs";
const { port, key } = JSON.parse(readFileSync(process.env.TRAMA_RUNNER, "utf-8"));
await new Promise((resolve) => setTimeout(resolve, 1200));
const res = await fetch("http://127.0.0.1:" + port + "/run/program", { method: "POST", headers: { "Content-Type": "application/json", "Authorization": "Bearer " + key }, body: process.argv[2] });
process.stdout.write(JSON.stringify([res.status, await res.text()]));
`);
  const asks = `${JSON.stringify(process.execPath)} ${JSON.stringify(join(fakeHome, "asks-late.mjs"))} '${JSON.stringify({ projectDir: at("other"), maxRepairAttempts: 0 })}' > ${JSON.stringify(late)} 2>&1`;
  writeText(join(fakeHome, "apart.mjs"), `import { spawn } from "node:child_process";\nspawn("sh", ["-c", process.argv[2]], { detached: true, stdio: "ignore" }).unref();\n`);
  const later = `${JSON.stringify(process.execPath)} ${JSON.stringify(join(fakeHome, "apart.mjs"))} ${JSON.stringify(asks)}`;
  await withEnv({ HOME: fakeHome }, async () => {
    const began = performance.now();
    const ran = await quietly(() => runProgram({ projectDir: at("leaves"), args: { later }, timeout: 60_000 }));
    assert.deepEqual(ran, { status: "done", result: { left: true } });
    assert.ok(performance.now() - began > 2_000, "the run was to be a while in ending");
    // It asked — while the run was ending — and was not answered: there was no program to ask for.
    const said = () => (existsSync(late) ? readFileSync(late, "utf-8") : "");
    await waitFor(() => said() !== "", "what was left behind to have asked, and to have been let go of");
    assert.ok(!said().startsWith("["), said().slice(0, 300));
    const [records] = journals(at("leaves")).slice(-1);
    assert.deepEqual(records.filter((record) => record.kind === "asked" || record.kind === "answered" || record.kind === "child").map((record) => record.kind), []);
    assert.equal(existsSync(join(at("other"), "logs", "journal")), false);
  });
});

test("in a run, trama's own directory is the runner's: a trama in the run's shell that was given another HOME runs, lists and reads the runner's user's projects, and so does the run's program — and a runner's file that does not say where leaves a command the home it has", async (t) => {
  const { fakeHome, at } = home(t);
  const elsewhere = makeTempDir("trama-inside-elsewhere-");
  t.after(() => cleanupTempDir(elsewhere));
  // A program that finds a project by its name itself, and reads what is the user's: with what it has of the runtime.
  createProjectFixture(at("finds"), { programSource: `import { ctx } from "@trama-dev/runtime";
import { configuration, projectsDir, resolveProject } from "@trama-dev/runtime/runner";
await ctx.done({ other: resolveProject("other"), projects: projectsDir(), attempts: configuration().maxRepairAttempts, home: process.env.HOME });
` });
  await withEnv({ HOME: fakeHome }, async () => {
    const ran = await quietly(() => runProgram({ projectDir: at("commander"), timeout: 300_000, args: { env: { HOME: elsewhere }, commands: [
      `${TRAMA} run other --json`, `${TRAMA} history other --json`, `${TRAMA} list`, `${TRAMA} journal other --list`, `${TRAMA} config maxRepairAttempts`, "echo $HOME",
    ] } }));
    assert.equal(ran.status, "done", ran.reason);
    const [run, history, list, journal, config, itsHome] = ran.result.ran;
    assert.deepEqual([run[0], JSON.parse(run[1] || "null"), run[2]], [0, { status: "done", result: { said: "hello" } }, ""]);
    assert.deepEqual([history[0], JSON.parse(history[1] || "null")?.versions.length, history[2]], [0, 1, ""]);
    assert.deepEqual([list[0], /^\s*other\b/m.test(list[1]), /^\s*commander\b/m.test(list[1]), list[2]], [0, true, true, ""], list[1]);
    assert.deepEqual([journal[0], journal[1].trim().split("\n").length >= 1 && !/No /.test(journal[1]), journal[2]], [0, true, ""], journal[1]);
    // (The configuration that holds for the run: the runner's user's has 0, and a home with none has what holds by itself.)
    assert.deepEqual(config, [0, "0", ""]);
    // The command had the home it was given, and nothing was looked for, or made, there.
    assert.deepEqual([itsHome[1], readdirSync(elsewhere)], [elsewhere, []]);

    // And the run's program, started with another home.
    const found = await quietly(() => runProgram({ projectDir: at("finds"), timeout: 60_000, env: { HOME: elsewhere } }));
    assert.deepEqual(found.result, { other: at("other"), projects: join(fakeHome, ".trama", "projects"), attempts: 0, home: elsewhere });
    assert.deepEqual(readdirSync(elsewhere), []);
  });

  // A file that says where the runner is and not where its directory is — an older runner's — or says it as no path is
  // said, or is of another version: a command told of it has its own home's projects. (What is only read asks no runner.)
  const own = makeTempDir("trama-inside-own-");
  t.after(() => cleanupTempDir(own));
  createProjectFixture(join(own, ".trama", "projects", "only-here"), { programSource: HELLO });
  for (const [n, said] of [{ v: 1, port: 1, key: "k".repeat(64) }, { v: 1, port: 1, key: "k".repeat(64), dir: [join(fakeHome, ".trama")] }, { v: 1, port: 1, key: "k".repeat(64), dir: "relative/.trama" }, { v: 2, port: 1, key: "k".repeat(64), dir: join(fakeHome, ".trama") }].entries()) {
    const file = join(own, `runner-${n}.json`);
    writeJson(file, said);
    const listed = await runNodeCommand([CLI_ENTRY, "list"], { cwd: REPO_ROOT, env: { ...process.env, HOME: own, TRAMA_RUNNER: file } });
    assert.deepEqual([listed.exitCode, /^\s*only-here\b/m.test(listed.stdout), /^\s*other\b/m.test(listed.stdout)], [0, true, false], JSON.stringify(said));
  }
  // (And one that says it: the directory it names.)
  const says = join(own, "runner-says.json");
  writeJson(says, { v: 1, port: 1, key: "k".repeat(64), dir: join(fakeHome, ".trama") });
  const listed = await runNodeCommand([CLI_ENTRY, "list"], { cwd: REPO_ROOT, env: { ...process.env, HOME: own, TRAMA_RUNNER: says } });
  assert.deepEqual([listed.exitCode, /^\s*only-here\b/m.test(listed.stdout), /^\s*other\b/m.test(listed.stdout)], [0, false, true], listed.stdout);
});
