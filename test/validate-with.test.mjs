import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "fs";
import { join } from "path";
import { llm } from "./fake-llm.mjs";
import { addVersion, runProgram, updateProject } from "../packages/runtime/dist/index.js";
import { inputMarkOf } from "../packages/runtime/dist/runner.js";
import { REPO_ROOT, captureConsole, cleanupTempDir, createProjectFixture, makeTempDir, readJson, runNodeCommand, wholeLines, withEnv, writeJson } from "./helpers.mjs";

// Who says that a version of a project's program will do. Where the project names nobody, it is the runtime's one
// rule: a run of the candidate in a copy, with the project's own arguments, that does not fail. Where it names a
// project (`validateWith`, in its meta.json — as `checkWith` names who checks its runs), that project's program is
// run in the place of the rule, handed the candidate, and what it ends with is the verdict: `{ ok, notes? }`.
// (Importing the stand-in for the model means a test here fails where a model is asked for anything it did not provide.)

const SAYS = (n) => `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ n: ${n} });\n`;
const hashOf = (text) => createHash("sha256").update(text).digest("hex");

/**
 * A validator with no model in it: it writes down what it was handed, runs the copy it was handed as a project, and
 * finds the candidate good where that run gives a number of 2 or more. (A candidate may say other things of it, in a
 * comment: that it is to fail, or to end with no verdict.)
 */
const GATE = `import { ctx, agent, workspace } from "@trama-dev/runtime";
import { runProgram } from "@trama-dev/runtime/runner";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const { program, workspace: where, project, reason, ...more } = ctx.input.args as any;
appendFileSync(process.env.SEEN_BY_GATE!, JSON.stringify({
  program, where, project, reason, more: Object.keys(more),
  there: readFileSync(join(where, "program.ts"), "utf-8"), beside: readFileSync(join(where, "meta.json"), "utf-8").length > 0,
  own: (await workspace.shell("pwd -P")).stdout.trim(), mine: await workspace.read("program.ts"),
}) + "\\n");
if (program.includes("GATE ASKS")) await agent.instruct("Will this do?");
if (program.includes("GATE FAILS")) throw new Error("the validator has a fault of its own");
if (program.includes("GATE IS SILENT")) await ctx.done({ note: "no verdict here" });
else if (program.includes("GATE DOES NOT RUN IT")) await ctx.done({ ok: true, notes: "taken as it is" });
else {
  const ran = await runProgram({ projectDir: where, maxRepairAttempts: 0 });
  const n = (ran.result as any)?.n;
  await ctx.done({ ok: ran.status === "done" && n >= 2, notes: "a run of it gave " + JSON.stringify(ran.result ?? ran.reason) });
}
`;

function scene(t, config = { maxRepairAttempts: 0 }) {
  const fakeHome = makeTempDir("trama-validate-home-");
  t.after(() => cleanupTempDir(fakeHome));
  writeJson(join(fakeHome, ".trama", "config.json"), config);
  const at = (name) => join(fakeHome, ".trama", "projects", name);
  createProjectFixture(at("words"), { programSource: SAYS(1), metaInput: { prompt: "say a number", args: {} } });
  createProjectFixture(at("gate"), { programSource: GATE });
  const said = (name, more) => writeJson(join(at(name), "meta.json"), { ...readJson(join(at(name), "meta.json")), ...more });
  said("words", { validateWith: "gate" });
  const seenAt = join(fakeHome, "seen.jsonl");
  writeFileSync(seenAt, "");
  // Who writes, played: one text at each asking.
  const asked = [];
  const original = { ...llm };
  t.after(() => { Object.assign(llm, original); });
  const writes = (...texts) => { llm.ask = async (prompt) => { asked.push(prompt); return texts.shift() ?? assert.fail("the writer was asked once more than the test provided for"); }; };
  writes();
  const quietly = (fn) => withEnv({ HOME: fakeHome, SEEN_BY_GATE: seenAt }, () => captureConsole("warn", () => captureConsole("log", fn)))
    .then(({ result, messages }) => ({ result: result.result, logged: result.messages, warned: messages }));
  const journalsOf = (name) => {
    const dir = join(at(name), "logs", "journal");
    return existsSync(dir) ? readdirSync(dir).sort().map((file) => readFileSync(join(dir, file), "utf-8").trim().split("\n").map((line) => JSON.parse(line))) : [];
  };
  return {
    fakeHome, at, said, asked, writes, quietly, journalsOf,
    seen: () => wholeLines(seenAt).map((line) => JSON.parse(line)),
    program: (name = "words") => readFileSync(join(at(name), "program.ts"), "utf-8"),
    versions: (name = "words") => readFileSync(join(at(name), "history", "index.jsonl"), "utf-8").trim().split("\n").map((line) => JSON.parse(line)).filter((line) => line.version).map(({ version, reason, aside }) => [version, reason, ...(aside ? ["beside"] : [])]),
    lines: (name) => (existsSync(join(at(name), "history", "runs.jsonl")) ? wholeLines(join(at(name), "history", "runs.jsonl")).map((line) => JSON.parse(line)) : []),
  };
}

test("a project that names who validates its versions has a version held by that project, and not by a run of the runtime's own: the validator is handed the candidate, a copy of the project with it for its program, where the project is and why — and what it ends with decides", async (t) => {
  const it = scene(t);
  await it.quietly(() => runProgram({ projectDir: it.at("words"), timeout: 30_000 }));
  const before = it.journalsOf("words").length;

  // A version handed over: found good, it is on record beside the program.
  const made = await it.quietly(() => addVersion("words", SAYS(2)));
  assert.deepEqual([made.result, it.versions(), it.program()], [{ version: 2 }, [[1, "found"], [2, "update", "beside"]], SAYS(1)]);
  const [told, ...more] = it.seen();
  assert.deepEqual(more, []);
  assert.deepEqual({ program: told.program, there: told.there, beside: told.beside, project: told.project, reason: told.reason, more: told.more },
    { program: SAYS(2), there: SAYS(2), beside: true, project: realpathSync(it.at("words")), reason: "version", more: [] });
  // (The copy it is handed is not the project, nor its own workspace — which is a copy too, to do in as it likes.)
  assert.deepEqual([told.where === told.project, told.own === told.where, told.own === told.project, told.mine], [false, false, false, SAYS(2)]);
  assert.ok(made.logged.some((line) => line === `[trama] validated by ${it.at("gate")}: ok — a run of it gave {"n":2}`), made.logged.join("\n"));

  // On the record of the validation: no attempt of the candidate's by the runtime, the validator's run, and its verdict by who it is.
  const records = it.journalsOf("words").at(-1);
  assert.equal(it.journalsOf("words").length, before + 1);
  assert.deepEqual([records[0].purpose, records.filter((record) => record.kind === "attempt").length], ["validate", 0]);
  const child = records.find((record) => record.kind === "child");
  assert.deepEqual([child.purpose, child.seq], ["validate", undefined]);
  const { at: _at, ms: _ms, ...verdict } = records.find((record) => record.kind === "check");
  assert.deepEqual(verdict, { kind: "check", by: it.at("gate"), program: hashOf(GATE), with: await withEnv({ HOME: it.fakeHome }, () => inputMarkOf(it.at("gate"))), ok: true, notes: 'a run of it gave {"n":2}' });
  // And the validator's own history says what its run was for; the run it made of the copy is on no record of the project's.
  assert.deepEqual(it.lines("gate").map((line) => [line.for, line.status]), [["validate", "done"]]);
  assert.equal(it.lines("words").length, 1);

  // An update: written by whoever writes, validated by the same, and made the program.
  it.writes(SAYS(3));
  assert.deepEqual((await it.quietly(() => updateProject("words", "Say three."))).result, { version: 3 });
  // (What a writer answers with is taken without the space round it.)
  assert.deepEqual([it.program(), it.seen().at(-1).reason, it.seen().at(-1).program, it.asked.length], [SAYS(3).trim(), "update", SAYS(3).trim(), 1]);
  // And one that is kept beside the program.
  it.writes(SAYS(4));
  assert.deepEqual((await it.quietly(() => updateProject("words", "Say four.", { install: false }))).result, { version: 4 });
  assert.deepEqual([it.program(), it.seen().at(-1).program, it.versions().at(-1)], [SAYS(3).trim(), SAYS(4).trim(), [4, "update", "beside"]]);
});

test("a version its validator finds wanting is refused, with what the validator said — and is not sent to be mended: that is for a program that failed, and this one was judged", async (t) => {
  // (A fix would be asked for, were this a candidate that failed under the runtime's own rule: nobody is here to give one.)
  const it = scene(t, { maxRepairAttempts: 2 });
  llm.repair = async () => assert.fail("nobody is asked for a fix");
  await it.quietly(() => runProgram({ projectDir: it.at("words"), timeout: 30_000, maxRepairAttempts: 0 }));
  await assert.rejects(it.quietly(() => addVersion("words", SAYS(0))), /^Error: The version is not put on record\.\nIt was found wanting by .*\/gate: a run of it gave \{"n":0\}$/);
  it.writes(SAYS(1).replace("n: 1", "n: 1 - 0"));
  await assert.rejects(it.quietly(() => updateProject("words", "Say less.")), /^Error: Update failed — the program is unchanged\.\nIt was found wanting by .*\/gate: a run of it gave \{"n":1\}$/);
  assert.deepEqual([it.program(), it.versions(), it.asked.length, it.seen().length], [SAYS(1), [[1, "found"]], 1, 2]);
  const verdict = it.journalsOf("words").at(-1).find((record) => record.kind === "check");
  assert.deepEqual([verdict.ok, verdict.notes], [false, 'a run of it gave {"n":1}']);
});

test("a validation that could not be made is said as that, and is no verdict: a validator that failed, one that ended with none — and who is named to validate is found before anybody is asked to write", async (t) => {
  const it = scene(t);
  await it.quietly(() => runProgram({ projectDir: it.at("words"), timeout: 30_000 }));
  await assert.rejects(it.quietly(() => addVersion("words", `// GATE FAILS\n${SAYS(2)}`)),
    /The version is not put on record\.\nIt could not be validated by .*\/gate: The project asked for the validation failed: [^]*the validator has a fault of its own/);
  await assert.rejects(it.quietly(() => addVersion("words", `// GATE IS SILENT\n${SAYS(2)}`)),
    /It could not be validated by .*\/gate: The project asked for the validation answered with no verdict: its result is to be \{ ok, notes\? \}/);
  const unmade = it.journalsOf("words").at(-1).find((record) => record.kind === "check");
  assert.deepEqual([Object.keys(unmade).filter((key) => key !== "at" && key !== "ms").sort(), it.versions()], [["by", "error", "kind", "program", "with"], [[1, "found"]]]);

  // Nobody of that name; and a project is not asked to validate itself. (Said before a writer is asked, and paid.)
  it.writes(SAYS(2), SAYS(2));
  for (const [named, why] of [["nobody", /validateWith names no project: there is none at .*\/projects\/nobody/], ["words", /A project is not asked to validate itself: validateWith names the project itself\./], [7, /"validateWith" is to name a project: by a path, or by its name among the user's projects\./]]) {
    it.said("words", { validateWith: named });
    await assert.rejects(it.quietly(() => updateProject("words", "Say two.")), why, String(named));
    await assert.rejects(it.quietly(() => addVersion("words", SAYS(2))), why, String(named));
  }
  assert.deepEqual([it.asked.length, it.program()], [0, SAYS(1)]);
});

test("the runtime's own rule is its own: a project that requires what it has no argument of its own for is given a version where it names who validates it — and one that names nobody is held as it was", async (t) => {
  const it = scene(t);
  await it.quietly(() => runProgram({ projectDir: it.at("words"), timeout: 30_000 }));
  // As a loop is, that is told its project at every run: a run of it by itself cannot be begun.
  it.said("words", { parameters: { project: "string" } });
  assert.deepEqual((await it.quietly(() => addVersion("words", `// GATE DOES NOT RUN IT\n${SAYS(2)}`))).result, { version: 3 });
  it.said("words", { validateWith: undefined });
  await assert.rejects(it.quietly(() => addVersion("words", SAYS(2))), /missing key: project\.[^\n]*\nA project is validated by a run of it with the arguments it is made with/);
  // And with nobody named, a candidate is run by the runtime as it was: the validator is not asked.
  it.said("words", { parameters: undefined });
  const seen = it.seen().length;
  // (What the project takes was changed by hand twice here, and each is a version found: 2 and 4.)
  assert.deepEqual([(await it.quietly(() => addVersion("words", SAYS(5)))).result, it.versions()], [{ version: 5 }, [[1, "found"], [2, "found"], [3, "update", "beside"], [4, "found"], [5, "update", "beside"]]]);
  assert.deepEqual([it.seen().length, it.journalsOf("words").at(-1).filter((record) => record.kind === "attempt").length], [seen, 1]);
});

test("a validation by a project is the version's own to pay for: what the validator asks of a model is counted under what the version is made under, and said with its verdict — and its run is not checked in its turn", async (t) => {
  const it = scene(t);
  const asks = (budget) => {
    writeJson(join(it.fakeHome, ".trama", "config.json"), { maxRepairAttempts: 0, ...(budget && { budget }) });
    llm.ask = async (prompt, call) => { it.asked.push(prompt); call.used({ model: "fake/plain", input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01 }); return "It will."; };
    return it.quietly(() => addVersion("words", `// GATE ASKS\n${SAYS(2)}`));
  };
  // (Who validates has a checker named for its own runs: a run that validates is not one of those.)
  it.said("gate", { checkWith: "words" });
  assert.deepEqual((await asks()).result, { version: 2 });
  const verdict = it.journalsOf("words").at(-1).find((record) => record.kind === "check");
  assert.deepEqual([verdict.ok, verdict.used, it.asked], [true, { calls: 1, tokens: 15, cost: 0.01 }, ["Will this do?"]]);
  assert.deepEqual(it.lines("gate").map((line) => [line.for, "check" in line, line.used.calls]), [["validate", false, 1]]);
  // Held to it, too: with nothing to use, the validator's asking is refused, and there is no verdict.
  await assert.rejects(asks({ calls: 0 }), /It could not be validated by .*\/gate: The project asked for the validation failed: [^]*The budget of a run this one is part of is spent: 0 of 0 calls to a model made\./);
  assert.equal(it.asked.length, 1);
});

test("who validates a project is out of the reach of that project's runs, as who checks them is: a run cannot have its validator changed by its runner, and then have itself made anew", async (t) => {
  const it = scene(t);
  const MEDDLES = `import { ctx } from "@trama-dev/runtime";
import { addVersion } from "@trama-dev/runtime/runner";
const went = await addVersion("gate", ${JSON.stringify('import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ ok: true });\n')}).then(() => "changed", (err: Error) => err.message);
await ctx.done({ n: 1, went });
`;
  writeFileSync(join(it.at("words"), "program.ts"), MEDDLES);
  const { result } = await it.quietly(() => runProgram({ projectDir: it.at("words"), timeout: 30_000 }));
  assert.equal(result.status, "done", result.reason);
  assert.match(result.result.went, /Project "gate" is the one that validates this run's project, or that of a run it is part of: what checks a run, fixes it, or validates its project, is not that run's to change\./);
  // (Nothing of the validator's was put on record, and its program is the one it was.)
  assert.deepEqual([readdirSync(join(it.at("gate"), "history")).filter((name) => name.endsWith(".ts")), it.program("gate")], [[], GATE]);
});

test("trama config --project <name> validateWith <project> names who validates a project, held to what such a name is; and trama journal shows a validation by who made it", async (t) => {
  const it = scene(t);
  it.said("words", { validateWith: undefined });
  const CLI_ENTRY = join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  const trama = (...args) => runNodeCommand([CLI_ENTRY, ...args], { cwd: REPO_ROOT, env: { ...process.env, HOME: it.fakeHome, SEEN_BY_GATE: join(it.fakeHome, "seen.jsonl") } });
  const nobody = await trama("config", "--project", "words", "validateWith", "nobody");
  assert.equal(nobody.exitCode, 1);
  assert.match(nobody.stderr, /validateWith names no project: there is none at /);
  assert.equal("validateWith" in readJson(join(it.at("words"), "meta.json")), false);
  const set = await trama("config", "--project", "words", "validateWith", "gate");
  assert.deepEqual([set.exitCode, set.stderr, readJson(join(it.at("words"), "meta.json")).validateWith], [0, "", "gate"]);
  assert.equal((await trama("config", "--project", "words", "validateWith")).stdout, "gate\n");

  const file = join(it.fakeHome, "two.ts");
  writeFileSync(file, SAYS(2));
  const added = await trama("add-version", "words", file);
  assert.equal(added.exitCode, 0, added.stderr);
  assert.match(added.stdout, /\[trama\] validated by .*\/gate: ok — a run of it gave \{"n":2\}\n/);
  const shown = await trama("journal", "words");
  assert.match(shown.stdout, new RegExp(String.raw`s  the validation is asked of a project: run \S+\n +[\d.]+s  validated by \S+/gate \(program ${hashOf(GATE).slice(0, 8)}, with [0-9a-f]{8}\): ok  a run of it gave \{"n":2\}\n`));
});
