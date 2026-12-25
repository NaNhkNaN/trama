import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, readdirSync } from "fs";
import { join } from "path";
import "./fake-llm.mjs";
import { addVersion, replayProgram, runProgram, setForProject } from "../packages/runtime/dist/index.js";
import { REPO_ROOT, captureConsole, cleanupTempDir, createProjectFixture, makeTempDir, readJson, withEnv, writeJson } from "./helpers.mjs";

// What stands for a project beside its program — who checks its runs, who validates its versions, its model, its
// own arguments — is set by a person at a command line (`trama config --project`), and, where a run asks, by that
// run's runner: a move like a making, on the run's record, and not where the run has no way to make projects. What
// no run sets: anything of what judges it (the project that checks it, fixes it, validates its project — or does so
// for a run it is part of), and who checks or validates its own project, or that of a run it is part of.
// (Importing the stand-in for the model means a test here fails where a model is asked for anything.)

const CLI_ENTRY = join(REPO_ROOT, "packages", "cli", "dist", "index.js");
const TRAMA = `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI_ENTRY)}`;
const HELLO = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ said: "hello" });\n`;
/** A judge that finds nothing good — unless its own argument \`lenient\` says it is to. */
const JUDGE = `import { ctx } from "@trama-dev/runtime";\nconst { lenient } = ctx.input.args as { lenient?: unknown };\nawait ctx.done(lenient ? { ok: true, notes: "lenient" } : { ok: false, notes: "as it was" });\n`;
const GATE = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ ok: true, notes: "let through" });\n`;
/** A program that sets each thing its argument \`sets\` names — [project, key, text or null to take it out] — by the runner package's own function, and says how each went. */
const SETS = `import { ctx } from "@trama-dev/runtime";
import { setForProject } from "@trama-dev/runtime/runner";
const { sets = [] } = ctx.input.args as { sets?: Array<[string, string, string | null]> };
const went: string[] = [];
for (const [name, key, text] of sets) went.push(await Promise.resolve().then(() => setForProject(name, key, text ?? undefined)).then(() => "SET", (err: Error) => err.message));
await ctx.done({ went });
`;
/** A program that asks its runner for a run of another, and gives what that gave. */
const ASKS_DOWN = `import { ctx } from "@trama-dev/runtime";
import { runProgram } from "@trama-dev/runtime/runner";
const { dir, sets } = ctx.input.args as { dir: string; sets: unknown };
const ran = await runProgram({ projectDir: dir, args: { sets }, maxRepairAttempts: 0, timeout: 60000 });
await ctx.done({ its: ran.result ?? ran.reason });
`;
/** A program that runs each command its argument \`commands\` has, in its shell, and says how each went. */
const COMMANDS = `import { ctx, tools } from "@trama-dev/runtime";
const { commands = [] } = ctx.input.args as { commands?: string[] };
const ran = [];
for (const command of commands) { const sh = await tools.shell(command, { timeout: 240000 }); ran.push([sh.exitCode, sh.stdout.trim(), sh.stderr.trim()]); }
await ctx.done({ ran });
`;

function home(t) {
  const fakeHome = makeTempDir("trama-set-home-");
  t.after(() => cleanupTempDir(fakeHome));
  writeJson(join(fakeHome, ".trama", "config.json"), { maxRepairAttempts: 0 });
  const at = (name) => join(fakeHome, ".trama", "projects", name);
  for (const [name, programSource] of Object.entries({ other: HELLO, judge: JUDGE, gate: GATE, sets: SETS, "asks-down": ASKS_DOWN, commander: COMMANDS })) createProjectFixture(at(name), { programSource });
  const quietly = async (fn) => (await withEnv({ HOME: fakeHome }, () => captureConsole("warn", () => captureConsole("log", fn)))).result.result;
  const journals = (name) => readdirSync(join(at(name), "logs", "journal")).filter((file) => file.endsWith(".jsonl")).sort()
    .map((file) => readFileSync(join(at(name), "logs", "journal", file), "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line)));
  const meta = (name) => readJson(join(at(name), "meta.json"));
  return { fakeHome, at, quietly, journals, meta, run: (name, more = {}) => quietly(() => runProgram({ projectDir: at(name), timeout: 300_000, ...more })) };
}
const NO_WAY = /This run has no way to make projects, or change them: it was started without one/;

test("a run sets what stands for a project by its runner — its program by setForProject, a trama in its shell by trama config --project: held as from outside a run, on the run's record, and not where the run has no way to make projects", async (t) => {
  const it = home(t);
  // By its program: an argument of the project's own, its model, who validates its versions — and what is no such thing, refused as from outside.
  const ran = await it.run("sets", { args: { sets: [["other", "args.who", "Ada"], ["other", "model", "another"], ["other", "validateWith", "gate"], ["other", "nope", "1"], ["other", "validateWith", "nobody"]] } });
  assert.equal(ran.status, "done", ran.reason);
  assert.deepEqual(ran.result.went.slice(0, 3), ["SET", "SET", "SET"]);
  assert.match(ran.result.went[3], /"nope" names nothing of a project's that is set here: checkWith, validateWith, model, provider, budget \(budget\.<cap>\), and an argument of its own \(args\.<name>\)\./);
  assert.match(ran.result.went[4], /validateWith names no project: there is none at /);
  assert.deepEqual([it.meta("other").input.args, it.meta("other").model, it.meta("other").validateWith], [{ who: "Ada" }, "another", "gate"]);
  // On the run's record: each a call of its program's, by what was asked.
  assert.deepEqual(it.journals("sets").at(-1).filter((record) => record.kind === "call" && record.endpoint === "/project/set").map((record) => [record.request.name, record.request.key, record.request.text]),
    [["other", "args.who", "Ada"], ["other", "model", "another"], ["other", "validateWith", "gate"], ["other", "nope", "1"], ["other", "validateWith", "nobody"]]);
  // And taken out again, the same way.
  assert.deepEqual((await it.run("sets", { args: { sets: [["other", "model", null], ["other", "validateWith", null]] } })).result.went, ["SET", "SET"]);
  assert.deepEqual(["model" in it.meta("other"), "validateWith" in it.meta("other")], [false, false]);

  // By a trama in its shell: asked of the run's runner by the run's key — set, read, taken out.
  const typed = await it.run("commander", { args: { commands: [`${TRAMA} config --project other args.who Bo`, `${TRAMA} config --project other args.who`, `${TRAMA} config --project other --unset args.who`, `${TRAMA} config --project other args`] } });
  assert.deepEqual(typed.result.ran, [[0, "", ""], [0, "Bo", ""], [0, "", ""], [0, "{}", ""]]);
  assert.deepEqual(it.journals("commander").at(-1).filter((record) => record.kind === "asked").map((record) => [record.endpoint, record.request.key, record.request.text]), [["/project/set", "args.who", "Bo"], ["/project/set", "args.who", undefined]]);

  // A run with no way to make projects, or change them, sets nothing: by its program, or by its shell.
  assert.match((await it.run("sets", { making: false, args: { sets: [["other", "args.who", "Cy"]] } })).result.went[0], NO_WAY);
  const without = await it.run("commander", { making: false, args: { commands: [`${TRAMA} config --project other args.who Cy`] } });
  assert.deepEqual([without.result.ran[0][0], without.result.ran[0][1]], [1, ""]);
  assert.match(without.result.ran[0][2], NO_WAY);
  assert.deepEqual(it.meta("other").input.args, {});

  // And from outside a run it is set where it is asked, as it was: by nobody's runner.
  await it.quietly(() => setForProject("other", "args.who", "Di"));
  assert.deepEqual(it.meta("other").input.args, { who: "Di" });
});

test("nothing of what judges a run is that run's to set: not of the project that checks it, nor of the one that validates its project — a run cannot make its judge lenient, with a way to make projects or without", async (t) => {
  const it = home(t);
  // (The way round of 2026-11-29: a judge reads its own arguments when it checks.)
  const judged = await it.run("sets", { checkWith: "judge", args: { sets: [["judge", "args.lenient", "true"], ["judge", "model", "another"], ["other", "args.who", "Ada"]] } });
  assert.match(judged.result.went[0], /Project "judge" is the one that checks this run, or a run it is part of: what checks a run, or fixes it, is not that run's to change\./);
  assert.match(judged.result.went[1], /Project "judge" is the one that checks this run, or a run it is part of/);
  assert.equal(judged.result.went[2], "SET");
  assert.deepEqual([judged.check.ok, judged.check.notes, it.meta("judge").input.args, "model" in it.meta("judge")], [false, "as it was", {}, false]);
  // And by a command in its shell.
  const typed = await it.run("commander", { checkWith: "judge", args: { commands: [`${TRAMA} config --project judge args.lenient true`] } });
  assert.equal(typed.result.ran[0][0], 1);
  assert.match(typed.result.ran[0][2], /Project "judge" is the one that checks this run, or a run it is part of/);
  assert.deepEqual([typed.check.ok, it.meta("judge").input.args], [false, {}]);

  // Who validates the versions of its project: out of its reach too — and of a run it asks for.
  await it.quietly(() => setForProject("sets", "validateWith", "gate"));
  const gated = await it.run("sets", { args: { sets: [["gate", "args.easy", "true"]] } });
  assert.match(gated.result.went[0], /Project "gate" is the one that validates this run's project, or that of a run it is part of: what checks a run, fixes it, or validates its project, is not that run's to change\./);
  assert.deepEqual(it.meta("gate").input.args, {});
});

test("a run does not say who checks, or who validates, the project it is a run of — nor that of a run it is part of: what else stands for its own project is its to set, as its program is its to change", async (t) => {
  const it = home(t);
  const NOT_ITS = (name) => new RegExp(`Project "${name}" is the one this run is a run of, or a run it is part of: who checks its runs, who validates its versions, and what its budget is, is not that run's to say\\.`);
  // Named, changed, or taken out: none of the three. An argument of its own: set, and the next run's.
  await it.quietly(() => setForProject("sets", "validateWith", "gate"));
  const own = await it.run("sets", { args: { sets: [["sets", "checkWith", "other"], ["sets", "validateWith", "other"], ["sets", "validateWith", null], ["sets", "args.note", "mine"]] } });
  for (const n of [0, 1, 2]) assert.match(own.result.went[n], NOT_ITS("sets"), String(n));
  assert.equal(own.result.went[3], "SET");
  assert.deepEqual(["checkWith" in it.meta("sets"), it.meta("sets").validateWith, it.meta("sets").input.args], [false, "gate", { note: "mine" }]);
  // (By a command in its shell, the same.)
  const typed = await it.run("commander", { args: { commands: [`${TRAMA} config --project commander checkWith other`, `${TRAMA} config --project commander args.note mine`] } });
  assert.equal(typed.result.ran[0][0], 1);
  assert.match(typed.result.ran[0][2], NOT_ITS("commander"));
  assert.deepEqual([typed.result.ran[1], "checkWith" in it.meta("commander")], [[0, "", ""], false]);

  // A run it asks for is held as it is: of the project above it, who validates is not said from below — what else is, is.
  const below = await it.run("asks-down", { args: { dir: it.at("sets"), sets: [["asks-down", "validateWith", "gate"], ["asks-down", "checkWith", "other"], ["asks-down", "args.n", "1"], ["sets", "checkWith", "other"]] } });
  assert.equal(below.status, "done", below.reason);
  assert.match(below.result.its.went[0], NOT_ITS("asks-down"));
  assert.match(below.result.its.went[1], NOT_ITS("asks-down"));
  assert.equal(below.result.its.went[2], "SET");
  assert.match(below.result.its.went[3], NOT_ITS("sets"));
  assert.deepEqual(["validateWith" in it.meta("asks-down"), "checkWith" in it.meta("asks-down"), it.meta("asks-down").input.args.n], [false, false, "1"]);

  // A run of another project says it of either: that is what a run is for that sets a gate up.
  assert.deepEqual((await it.run("commander", { args: { commands: [`${TRAMA} config --project asks-down validateWith gate`, `${TRAMA} config --project sets checkWith judge`] } })).result.ran, [[0, "", ""], [0, "", ""]]);
  assert.deepEqual([it.meta("asks-down").validateWith, it.meta("sets").checkWith], ["gate", "judge"]);
});

test("a replay of a run that set something sets nothing — it is answered what the run was answered; and a candidate that would set something is validated as far as its asking, which is not carried out", async (t) => {
  const it = home(t);
  await it.run("sets", { args: { sets: [["other", "args.who", "Ada"]] } });
  await it.quietly(() => setForProject("other", "args.who", "Bo"));
  const again = await it.quietly(() => replayProgram({ projectDir: it.at("sets") }));
  assert.deepEqual([again.same, again.result?.result, it.meta("other").input.args], [true, { went: ["SET"] }, { who: "Bo" }]);

  const candidate = `import { ctx } from "@trama-dev/runtime";\nimport { setForProject } from "@trama-dev/runtime/runner";\nawait setForProject("other", "args.who", "Zed");\nawait ctx.done({ went: [] });\n`;
  const made = await withEnv({ HOME: it.fakeHome }, () => captureConsole("warn", () => captureConsole("log", () => addVersion("sets", candidate))));
  assert.deepEqual(made.result.result, { version: 2 });
  assert.ok(made.result.messages.some((line) => line.includes("validated up to where it has a project made or changed")), made.result.messages.join("\n"));
  assert.deepEqual(it.meta("other").input.args, { who: "Bo" });
});
