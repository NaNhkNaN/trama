import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync } from "fs";
import { join } from "path";
import "./fake-llm.mjs";
import { copyProject, readHistory, replayProgram, runProgram } from "../packages/runtime/dist/index.js";
import { REPO_ROOT, captureConsole, cleanupTempDir, createProjectFixture, makeTempDir, readJson, withEnv, writeJson, writeText } from "./helpers.mjs";

// A project made as a copy of a directory that is a project: one of the user's by its name, or any by its path —
// an example that came with the command line, a checker to be changed for one use. It is a making, and so the
// runner's: in a run it is asked of the run's runner — by a program, or by a `trama` in the run's shell — on the
// run's record, and not made where the run has no way to make projects. Nothing is run for it, and nothing
// validated: what arrives whole is a program found, on record from its first run.
// (Importing the stand-in for the model means a test here fails where a model is asked for anything.)

const CLI_ENTRY = join(REPO_ROOT, "packages", "cli", "dist", "index.js");
const TRAMA = `${JSON.stringify(process.execPath)} ${JSON.stringify(CLI_ENTRY)}`;
const EXAMPLES = join(REPO_ROOT, "examples");

/** A program that keeps a count from run to run, and says what a file beside it says. */
const KEEPS = `import { ctx, tools } from "@trama-dev/runtime";
ctx.state.runs = ((ctx.state.runs as number) ?? 0) + 1;
await ctx.done({ runs: ctx.state.runs, note: (await tools.read("notes/a.txt")).trim() });
`;
/** A program that runs each command its argument \`commands\` has, in its shell, and says how each went. */
const COMMANDS = `import { ctx, tools } from "@trama-dev/runtime";
const { commands = [], env } = ctx.input.args as { commands?: string[]; env?: Record<string, string> };
const ran = [];
for (const command of commands) {
  const sh = await tools.shell(command, { timeout: 240000, ...(env && { env }) });
  ran.push([sh.exitCode, sh.stdout.trim(), sh.stderr.trim()]);
}
await ctx.done({ ran });
`;
/** A program that asks its runner for a copy, itself. */
const COPIES = `import { ctx } from "@trama-dev/runtime";
import { copyProject } from "@trama-dev/runtime/runner";
const { from, name } = ctx.input.args as { from: string; name: string };
await ctx.done({ went: await copyProject(from, name).then((made) => made, (err: Error) => err.message) });
`;

function home(t) {
  const fakeHome = makeTempDir("trama-copy-home-");
  t.after(() => cleanupTempDir(fakeHome));
  writeJson(join(fakeHome, ".trama", "config.json"), { maxRepairAttempts: 0 });
  const at = (name) => join(fakeHome, ".trama", "projects", name);
  createProjectFixture(at("keeps"), { programSource: KEEPS, scaffold: false });
  writeText(join(at("keeps"), "notes", "a.txt"), "low tide\n");
  symlinkSync(join("notes", "a.txt"), join(at("keeps"), "the-note"));
  createProjectFixture(at("commander"), { programSource: COMMANDS });
  createProjectFixture(at("copies"), { programSource: COPIES });
  const quietly = async (fn) => (await withEnv({ HOME: fakeHome }, () => captureConsole("warn", () => captureConsole("log", fn)))).result.result;
  const journals = (dir) => readdirSync(join(dir, "logs", "journal")).filter((name) => name.endsWith(".jsonl")).sort()
    .map((name) => readFileSync(join(dir, "logs", "journal", name), "utf-8").split("\n").filter(Boolean).map((line) => JSON.parse(line)));
  return { fakeHome, at, quietly, journals, run: (name, more = {}) => quietly(() => runProgram({ projectDir: at(name), timeout: 300_000, ...more })) };
}

test("a project is made as a copy of a directory that is a project — one of the user's by its name, or any by its path: all that is in it as it is, but what the runtime made there of its runs; never over a project that is there; and nothing is run for it", async (t) => {
  const it = home(t);
  // The project has run twice: it has a record, a history, and a state of its own.
  assert.deepEqual((await it.run("keeps")).result, { runs: 1, note: "low tide" });
  assert.deepEqual((await it.run("keeps")).result, { runs: 2, note: "low tide" });
  assert.deepEqual(["history", "logs", "state.json"].map((name) => existsSync(join(it.at("keeps"), name))), [true, true, true]);
  // (And what the runtime makes for itself beside a program while a run of a version lasts, left there by a run that was killed.)
  writeText(join(it.at("keeps"), ".trama-run-left.ts"), "// left by a run\n");
  const before = readdirSync(join(it.at("keeps"), "logs", "journal")).length;

  // By its name: where the copy is comes back.
  assert.deepEqual(await it.quietly(() => copyProject("keeps", "mine")), { dir: it.at("mine") });
  const itsOwn = readdirSync(it.at("keeps")).filter((name) => !["history", "logs", "state.json"].includes(name) && !name.startsWith(".trama-")).sort();
  assert.deepEqual([readdirSync(it.at("mine")).sort(), itsOwn.includes("notes") && itsOwn.includes("the-note") && itsOwn.includes("program.ts")], [itsOwn, true]);
  assert.deepEqual([existsSync(join(it.at("keeps"), ".trama-run-left.ts")), existsSync(join(it.at("mine"), ".trama-run-left.ts"))], [true, false]);
  for (const file of ["program.ts", "meta.json", join("notes", "a.txt")]) assert.equal(readFileSync(join(it.at("mine"), file), "utf-8"), readFileSync(join(it.at("keeps"), file), "utf-8"), file);
  // (A link in it is the link it was — to what is beside it in the copy, and not back into the project it was copied from.)
  assert.equal(readlinkSync(join(it.at("mine"), "the-note")), join("notes", "a.txt"));
  // Nothing was run for it, there or here: and its first run is its own first, of a program found.
  assert.equal(readdirSync(join(it.at("keeps"), "logs", "journal")).length, before);
  assert.deepEqual((await it.run("mine")).result, { runs: 1, note: "low tide" });
  assert.deepEqual((await it.quietly(() => readHistory(it.at("mine")))).versions.map((one) => [one.version, one.reason]), [[1, "found"]]);
  assert.deepEqual((await it.run("keeps")).result, { runs: 3, note: "low tide" });

  // By a path: an example, as it comes.
  assert.deepEqual(await it.quietly(() => copyProject(join(EXAMPLES, "check-by-command"), "by-command")), { dir: it.at("by-command") });
  assert.deepEqual(readdirSync(it.at("by-command")).sort(), readdirSync(join(EXAMPLES, "check-by-command")).sort());

  // Never over what is there; under no name that is none; and of nothing that is no project. Nothing is made of any.
  writeText(join(it.at("mine"), "program.ts"), "// mine now\n");
  await assert.rejects(it.quietly(() => copyProject("keeps", "mine")), /^Error: There is a project named "mine" already: give the copy another name\.$/);
  assert.equal(readFileSync(join(it.at("mine"), "program.ts"), "utf-8"), "// mine now\n");
  await assert.rejects(it.quietly(() => copyProject("keeps", "../out")), /^Error: Invalid project name: "\.\.\/out"\./);
  const bare = join(it.fakeHome, "bare");
  mkdirSync(bare);
  writeText(join(bare, "program.ts"), KEEPS);
  // (Nor a directory that says something of itself and has no program; nor one whose meta.json says nothing a run could read.)
  const unprogrammed = join(it.fakeHome, "unprogrammed"), unread = join(it.fakeHome, "unread");
  writeJson(join(unprogrammed, "meta.json"), { input: { prompt: "p", args: {} } });
  writeJson(join(unread, "meta.json"), {});
  writeText(join(unread, "program.ts"), KEEPS);
  for (const [from, why] of [[bare, /is no project: a project is a directory with what it says of itself \(meta\.json\) and its program \(program\.ts\)\.$/], ["nobody", /is no project: /], [join(it.fakeHome, "nowhere"), /is no project: /], [unprogrammed, /is no project: /], [unread, /meta\.json/]]) {
    await assert.rejects(it.quietly(() => copyProject(from, "another")), why, from);
  }
  assert.deepEqual(readdirSync(join(it.fakeHome, ".trama", "projects")).sort(), ["by-command", "commander", "copies", "keeps", "mine"]);
  assert.equal(existsSync(join(it.fakeHome, ".trama", "out")), false);
});

test("in a run a copy is the runner's to make: asked by the run's program, and by a trama in the run's shell — trama copy, trama examples <name> — it is on the run's record, and is not made where the run has no way to make projects", async (t) => {
  const it = home(t);
  // By the program.
  const asked = await it.run("copies", { args: { from: "keeps", name: "by-program" } });
  assert.deepEqual(asked.result, { went: { dir: it.at("by-program") } });
  assert.deepEqual(it.journals(it.at("copies")).at(-1).filter((record) => record.kind === "call" && record.endpoint.startsWith("/project/")).map((record) => [record.endpoint, record.request.name]), [["/project/copy", "by-program"]]);

  // (A path the program names is named from where the program is — its own project, here: its runner is elsewhere.)
  assert.deepEqual((await it.run("copies", { args: { from: ".", name: "of-itself" } })).result, { went: { dir: it.at("of-itself") } });
  assert.equal(readFileSync(join(it.at("of-itself"), "program.ts"), "utf-8"), COPIES);

  // By a command in its shell: a copy of a project, and of an example — which the command finds, and its runner copies.
  const typed = await it.run("commander", { args: { commands: [`${TRAMA} copy keeps typed`, `${TRAMA} examples check-by-command --as judge`, `${TRAMA} examples check-by-command --as judge`] } });
  assert.deepEqual(typed.result.ran[0], [0, `typed is among your projects, a copy of keeps: ${it.at("typed")}`, ""]);
  assert.deepEqual(typed.result.ran[1].slice(0, 1).concat(typed.result.ran[1][1].split("\n")[0]), [0, `check-by-command is among your projects as judge: ${it.at("judge")}`]);
  assert.equal(typed.result.ran[2][0], 1);
  assert.match(typed.result.ran[2][2], /^Error: .*There is a project named "judge" already: give the copy another name \(--as <project>\)\.$/);
  assert.deepEqual(readdirSync(it.at("judge")).sort(), readdirSync(join(EXAMPLES, "check-by-command")).sort());
  assert.deepEqual(it.journals(it.at("commander")).at(-1).filter((record) => record.kind === "asked").map((record) => record.endpoint), ["/project/copy", "/project/copy", "/project/copy"]);

  // A run with no way to make projects makes none this way either: by its program, or by its shell.
  const without = await it.run("commander", { making: false, args: { commands: [`${TRAMA} copy keeps not-made`, `${TRAMA} examples check-by-command --as not-made`] } });
  for (const [exitCode, stdout, stderr] of without.result.ran) {
    assert.deepEqual([exitCode, stdout], [1, ""]);
    assert.match(stderr, /^Error: .*This run has no way to make projects, or change them: it was started without one/);
  }
  assert.match((await it.run("copies", { making: false, args: { from: "keeps", name: "not-made" } })).result.went, /This run has no way to make projects, or change them/);
  assert.equal(existsSync(it.at("not-made")), false);

  // And a replay of a run that had a copy made makes none: it is answered what the run was answered.
  // (Carried out again, it would be refused: the name is taken since.)
  const again = await it.quietly(() => replayProgram({ projectDir: it.at("copies"), run: it.journals(it.at("copies"))[0][0].run }));
  assert.deepEqual([again.same, again.result?.result], [true, { went: { dir: it.at("by-program") } }]);
});

test("what a trama in a run's shell asks its runner for by a name — a project described, a copy made — is among the runner's user's projects, whatever home the command was given: nothing is looked for, or made, in that home", async (t) => {
  // (So far, and no further: a command that finds a project itself before it asks — trama run <name>, trama history,
  // trama journal, trama list — looks in the home it was given, and finds none there. Known, and not decided: see the
  // CHANGELOG. This holds what is so by design.)
  const it = home(t);
  const elsewhere = makeTempDir("trama-copy-elsewhere-");
  t.after(() => cleanupTempDir(elsewhere));
  const ran = await it.run("commander", { args: { env: { HOME: elsewhere }, commands: [`${TRAMA} describe keeps --json`, `${TRAMA} copy keeps from-elsewhere`, `${TRAMA} describe from-elsewhere --json`] } });
  assert.equal(ran.status, "done", ran.reason);
  const [described, copied, itsCopy] = ran.result.ran;
  assert.deepEqual([described[0], JSON.parse(described[1]).name, described[2]], [0, "keeps", ""]);
  assert.deepEqual(copied, [0, `from-elsewhere is among your projects, a copy of keeps: ${it.at("from-elsewhere")}`, ""]);
  assert.deepEqual([itsCopy[0], JSON.parse(itsCopy[1]).name], [0, "from-elsewhere"]);
  assert.deepEqual(readdirSync(elsewhere), []);
  assert.equal(readJson(join(it.at("from-elsewhere"), "meta.json")).input.prompt, readJson(join(it.at("keeps"), "meta.json")).input.prompt);
});
