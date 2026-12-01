import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import "./fake-llm.mjs";
import { addVersion, describeProject, runProgram } from "../packages/runtime/dist/index.js";
import { REPO_ROOT, captureConsole, cleanupTempDir, createProjectFixture, makeTempDir, readJson, withEnv, writeJson } from "./helpers.mjs";

// The validator that is in the repository to begin from (examples/validate-by-replay): named as a project's
// validateWith, it holds a version of that project's program to every run of the project that is on record — the
// version is run with each call answered from the record, nothing carried out and nothing used — and finds it good
// where it gets through them all. (Importing the stand-in for the model means a test here fails where a model is asked.)

const EXAMPLE = join(REPO_ROOT, "examples", "validate-by-replay");
/** A program that reads a file and counts its words — or does `more` with what it read. */
const COUNTS = (more = "text.split(\" \").length", file = "data.txt") => `import { ctx, tools } from "@trama-dev/runtime";
const text = await tools.read(${JSON.stringify(file)});
await ctx.done({ words: ${more} });
`;

function scene(t, own = {}) {
  const home = makeTempDir("trama-by-replay-home-");
  t.after(() => cleanupTempDir(home));
  writeJson(join(home, ".trama", "config.json"), { maxRepairAttempts: 0 });
  const at = (name) => join(home, ".trama", "projects", name);
  createProjectFixture(at("counts"), { programSource: COUNTS() });
  writeFileSync(join(at("counts"), "data.txt"), "the heron waits at low tide");
  writeFileSync(join(at("counts"), "other.txt"), "two words");
  cpSync(EXAMPLE, at("by-replay"), { recursive: true });
  const meta = readJson(join(at("by-replay"), "meta.json"));
  writeJson(join(at("by-replay"), "meta.json"), { ...meta, input: { ...meta.input, args: own } });
  writeJson(join(at("counts"), "meta.json"), { ...readJson(join(at("counts"), "meta.json")), validateWith: "by-replay" });
  const quietly = (fn) => withEnv({ HOME: home }, () => captureConsole("warn", () => captureConsole("log", fn))).then(({ result }) => result.result);
  return { home, at, quietly, add: (source) => quietly(() => addVersion("counts", source)), run: () => quietly(() => runProgram({ projectDir: at("counts"), timeout: 30_000 })) };
}

test("validate-by-replay holds a version to the runs on record: one that gets through each of them is good — whatever it then makes of what it was answered — and one that asks for what no run was answered, or does not end as the run ended, is not", async (t) => {
  const it = scene(t);
  assert.deepEqual((await it.run()).result, { words: 6 });
  assert.deepEqual((await it.run()).result, { words: 6 });
  // Another program, that asks the same: it is answered from the record, and what it gives is its own.
  assert.deepEqual(await it.add(COUNTS("text.length")), { version: 2 });
  // One that asks otherwise at the same place is answered what was answered there (it is another file it names: nothing is read).
  assert.deepEqual(await it.add(COUNTS("text.split(\" \").length", "other.txt")), { version: 3 });
  // One that asks once more than any run on record was answered leaves the record there.
  await assert.rejects(it.add(COUNTS().replace("await ctx.done", "await tools.read(\"other.txt\");\nawait ctx.done")),
    /The version is not put on record\.\nIt was found wanting by .*by-replay: Held to the 2 runs of the project on record, it does not get through 2 of them — run \S+: it left the record at its call 2 \(\/tools\/read\): /);
  // And one that fails, where the run on record was done.
  await assert.rejects(it.add(COUNTS("(() => { throw new Error(\"no count\"); })()")),
    /It was found wanting by .*by-replay: Held to the 2 runs of the project on record, it does not get through 2 of them — run \S+: it failed, where the run on record was done/);
  // Nothing was carried out by any of it, and nothing of the project changed: its record is the two runs, and the validations.
  assert.equal(readFileSync(join(it.at("counts"), "program.ts"), "utf-8"), COUNTS());
  assert.equal(readFileSync(join(it.at("counts"), "history", "runs.jsonl"), "utf-8").trim().split("\n").length, 2);
});

test("validate-by-replay, told to be strict, holds a version to asking what was asked and ending as the run ended — a change that is meant to change nothing; and with no run on record it has no verdict", async (t) => {
  const it = scene(t, { strict: true });
  // No run of the project is on record: there is nothing to hold a version to, and that is no verdict either way.
  await assert.rejects(it.add(COUNTS("text.length")), /It could not be validated by .*by-replay: The project asked for the validation failed: [^]*No run of the project is on record: there is nothing to hold a version to/);
  await it.run();
  // The same calls and the same end, written otherwise: good.
  assert.deepEqual(await it.add(COUNTS("text.split(/ /).length")), { version: 2 });
  // Another end, or another asking: not what was meant.
  await assert.rejects(it.add(COUNTS("text.length")), /it does not get through 1 of them — run \S+: it ended otherwise than the run on record/);
  await assert.rejects(it.add(COUNTS("text.split(\" \").length", "other.txt")), /it does not get through 1 of them — run \S+: it left the record at its call 1 \(\/tools\/read\): /);

  // And a run on record that does not say what a replay has to begin from is none to hold a version to: no verdict, again.
  const dir = join(it.at("counts"), "logs", "journal");
  for (const name of readdirSync(dir)) {
    const records = readFileSync(join(dir, name), "utf-8").trim().split("\n");
    if (JSON.parse(records[0]).purpose === "run") writeFileSync(join(dir, name), records.filter((line) => JSON.parse(line).kind !== "attempt").join("\n") + "\n");
  }
  await assert.rejects(it.add(COUNTS("text.split(/ /).length")), /It could not be validated by .*by-replay: The project asked for the validation failed: [^]*No run of the project that is on record can be replayed: there is nothing to hold a version to/);
});

test("validate-by-replay says what it is and what it takes; and run by itself, as a new version of it is where nobody is named to validate it, it has nothing to validate and says so", async (t) => {
  const it = scene(t);
  const said = await it.quietly(() => describeProject(it.at("by-replay")));
  assert.deepEqual([said.schema.parameters.required, Object.keys(said.parameters), Object.keys(said.returns)], [[], ["strict?", "program?", "workspace?", "project?", "reason?"], ["ok", "notes"]]);
  const alone = await it.quietly(() => runProgram({ projectDir: it.at("by-replay"), timeout: 30_000 }));
  assert.deepEqual([alone.status, alone.result.ok], ["done", false]);
  assert.match(alone.result.notes, /^Nothing was validated: this was not handed a version/);
  assert.equal(existsSync(join(EXAMPLE, "README.md")), true);

  // And it type-checks against the API a program has, as it is written. (As a project has the runtime: by its name, among its own modules.)
  const dir = makeTempDir("trama-types-");
  t.after(() => cleanupTempDir(dir));
  cpSync(EXAMPLE, dir, { recursive: true });
  mkdirSync(join(dir, "node_modules", "@trama-dev"), { recursive: true });
  symlinkSync(join(REPO_ROOT, "packages", "runtime"), join(dir, "node_modules", "@trama-dev", "runtime"));
  writeJson(join(dir, "tsconfig.json"), {
    compilerOptions: { noEmit: true, strict: true, target: "es2022", module: "nodenext", moduleResolution: "nodenext", skipLibCheck: true, types: ["node"], typeRoots: [join(REPO_ROOT, "node_modules", "@types")] },
    files: ["program.ts"],
  });
  try {
    execFileSync(process.execPath, [join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", dir], { encoding: "utf-8", stdio: "pipe" });
  } catch (err) {
    assert.fail(`examples/validate-by-replay/program.ts does not type-check:\n${err.stdout}`);
  }
});
