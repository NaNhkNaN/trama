import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { llm } from "./fake-llm.mjs";
import { describeProject, runProgram as runWithMaking } from "../packages/runtime/dist/index.js";
import { RUNTIME_TYPES, runProgram } from "../packages/runtime/dist/runner.js";
import { REPO_ROOT, captureConsole, cleanupTempDir, createProjectFixture, makeTempDir, readJson, withEnv, writeJson } from "./helpers.mjs";

// The checker that is in the repository for a run that hands a program over — a writer's, a fixer's
// (examples/check-by-cases): it runs what was written, in a copy of where it was written, on what the run's case
// says of it, and says whether it does that. And the cases that come with it: a project each, as it is before the
// writing, and one list of what is asked of each and what is then to be so.
// (Importing the stand-in for the model means a test here fails where a model is asked for anything.)

const EXAMPLE = join(REPO_ROOT, "examples", "check-by-cases"), CASES = join(EXAMPLE, "cases");
const SAYS = (n) => `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ n: ${n} });\n`;
const META = JSON.stringify({ input: { prompt: "a project", args: {} }, createdAt: "2026-11-28T00:00:00.000Z" }, null, 2);

/**
 * A project that stands where a writer does, and writes nothing: it ends with what it is told to (`gives`), having
 * made in its workspace what it is told to (`writes`: files, by their paths). What else it is started with — what
 * its case expects — is nothing of its own, and is its judge's.
 */
const HANDS_OVER = `import { ctx, workspace } from "@trama-dev/runtime";
const { gives, writes = {} } = ctx.input.args as any;
for (const [path, text] of Object.entries(writes)) await workspace.write(path, String(text));
await ctx.done(gives);
`;

function scene(t, { seconds } = {}) {
  const writer = makeTempDir("trama-cases-writer-"), judge = makeTempDir("trama-cases-judge-"), work = makeTempDir("trama-cases-work-");
  t.after(() => { cleanupTempDir(writer); cleanupTempDir(judge); cleanupTempDir(work); });
  createProjectFixture(writer, { programSource: HANDS_OVER });
  cpSync(EXAMPLE, judge, { recursive: true });
  // (The checker's own argument, where a test says it: in its meta.json, as whoever copies it says it.)
  if (seconds !== undefined) { const meta = readJson(join(judge, "meta.json")); writeJson(join(judge, "meta.json"), { ...meta, input: { ...meta.input, args: { seconds } } }); }
  let made = 0;
  /** Where a run works: a directory with these files in it, or a copy of the directory that is named. */
  const place = (project) => {
    const where = join(work, `w${made++}`);
    if (typeof project === "string") { cpSync(project, where, { recursive: true }); return where; }
    for (const [path, text] of Object.entries(project)) { mkdirSync(dirname(join(where, path)), { recursive: true }); writeFileSync(join(where, path), text); }
    return where;
  };
  /** A run that hands over what `asked.gives` says, at work in `project` — and what its judge said of it. */
  const judged = async (project, asked) => {
    const where = project === undefined ? undefined : place(project);
    const { result } = await captureConsole("log", () => runProgram({ projectDir: writer, checkWith: judge, args: asked, maxRepairAttempts: 0, timeout: 60_000, ...(where !== undefined && { workspaceDir: where }) }));
    assert.equal(result.status, "done", result.reason);
    const { ok, score, notes, error } = result.check;
    return { where, error, said: error === undefined ? { ok, score, notes } : undefined };
  };
  return { judged, place };
}

test("what a writer handed over is run where it was written, on what its case says: good where every run gives what is said — and what it gave otherwise is told", async (t) => {
  const it = scene(t);
  const project = { "meta.json": META, "program.ts": SAYS(1) };
  const good = await it.judged(project, { gives: { program: SAYS(2) }, expect: [{ result: { n: 2 } }] });
  assert.deepEqual(good.said, { ok: true, score: 1, notes: "What was written does what its case says: 1 of 1." });
  // It was run in a copy: where the writer worked is as the writer left it — its program the one there was, and no run's leavings.
  assert.equal(readFileSync(join(good.where, "program.ts"), "utf-8"), SAYS(1));
  assert.deepEqual(readdirSync(good.where).sort(), ["meta.json", "program.ts"]);

  // The program as it was does not do what is asked: said with what it gave, and what that was to be.
  const asItWas = await it.judged(project, { gives: { program: SAYS(1) }, expect: [{ result: { n: 2 } }] });
  assert.deepEqual(asItWas.said, { ok: false, score: 0, notes: 'What was written does not do what its case says (0 of 1): started with {} it gave {"n":1}, where "n" was to be 2.' });

  // A run is started with what the case says; what the result has beside what is said is nothing against it; and a
  // text is as said whatever space is round it.
  const ECHOES = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ ...(ctx.input.args as object), more: true, said: " good day\\n" });\n`;
  const withArgs = await it.judged(project, { gives: { program: ECHOES }, expect: [{ args: { a: 2 }, result: { a: 2, said: "good day" } }, { result: { a: 3 } }] });
  assert.deepEqual(withArgs.said, { ok: false, score: 0.5, notes: 'What was written does not do what its case says (1 of 2): started with {} it gave {"more":true,"said":" good day\\n"}, where "a" was to be 3.' });

  // What was written fails: that is what it does, said in the first line of what it failed with.
  const BREAKS = `throw new Error("it breaks");\n`;
  const broken = await it.judged(project, { gives: { program: BREAKS }, expect: [{ result: { n: 2 } }] });
  assert.deepEqual([broken.said.ok, broken.said.score], [false, 0]);
  assert.equal(broken.said.notes, "What was written does not do what its case says (0 of 1): started with {} it failed: Program failed (repair disabled): program.ts exited with code 1 (Error: it breaks).");

  // As said is as written: a number that is said is not met by the text of it.
  const asText = await it.judged(project, { gives: { program: SAYS('"2"') }, expect: [{ result: { n: 2 } }] });
  assert.deepEqual(asText.said, { ok: false, score: 0, notes: 'What was written does not do what its case says (0 of 1): started with {} it gave {"n":"2"}, where "n" was to be 2.' });
});

test("a run of what was written has the time the checker's own argument says, and no more: one that does not end is found wanting for it", async (t) => {
  const it = scene(t, { seconds: 2 });
  const HANGS = `setInterval(() => {}, 1000);\nawait new Promise(() => {});\n`;
  const hung = await it.judged({ "meta.json": META }, { gives: { program: HANGS }, expect: [{ result: { n: 2 } }] });
  assert.deepEqual([hung.said.ok, hung.said.score], [false, 0]);
  assert.match(hung.said.notes, /^What was written does not do what its case says \(0 of 1\): started with \{\} it failed: Program failed \(repair disabled\): program\.ts exited with code 1 \(\[trama\] program killed: timeout\)\.$/);
});

test("the runs a case asks for are made in order, in the one copy — so what is kept from run to run can be asked — and a result can be held to a shape", async (t) => {
  const it = scene(t);
  const COUNTS = `import { ctx } from "@trama-dev/runtime";\nconst before = (ctx.state.last as string | undefined) ?? null;\nctx.state.runs = Number(ctx.state.runs ?? 0) + 1;\nctx.state.last = "at " + ctx.state.runs;\nawait ctx.done({ runs: ctx.state.runs, before });\n`;
  const project = { "meta.json": META };
  const kept = await it.judged(project, { gives: { program: COUNTS }, expect: [{ result: { runs: 1, before: null } }, { result: { runs: 2 }, shape: { before: "string" } }] });
  assert.deepEqual(kept.said, { ok: true, score: 1, notes: "What was written does what its case says: 2 of 2." });
  // (Nothing of those runs is where the writer worked: its copy has kept nothing.)
  assert.equal(existsSync(join(kept.where, "state.json")), false);

  const notOfTheShape = await it.judged(project, { gives: { program: COUNTS }, expect: [{ shape: { before: "string" } }] });
  assert.deepEqual([notOfTheShape.said.ok, notOfTheShape.said.score], [false, 0]);
  assert.match(notOfTheShape.said.notes, /started with \{\} it gave \{"runs":1,"before":null\}, which is not of the shape \{"before":"string"\}: /);
});

test("a case says what is to be there beside the program, and what the project is to say of itself after its making", async (t) => {
  const it = scene(t);
  const READS = `import { ctx, tools } from "@trama-dev/runtime";\nawait ctx.done({ said: await tools.read("greeting.txt") });\n`;
  const asked = { expect: [{ result: { said: "good day" } }], files: ["greeting.txt"] };
  const made = await it.judged({ "meta.json": META }, { gives: { program: READS }, writes: { "greeting.txt": "good day\n" }, ...asked });
  assert.deepEqual(made.said, { ok: true, score: 1, notes: "What was written does what its case says: 2 of 2." });
  const notMade = await it.judged({ "meta.json": META }, { gives: { program: SAYS(1) }, ...asked });
  assert.deepEqual([notMade.said.ok, notMade.said.score], [false, 0]);
  assert.match(notMade.said.notes, /; greeting\.txt is not there\.$/);

  // What a project says of itself is in its meta.json, where its writer worked: each thing that is to be said is one thing more that is asked.
  const says = (more) => JSON.stringify({ ...JSON.parse(META), ...more });
  const said = await it.judged({ "meta.json": META }, { gives: { program: SAYS(1) }, writes: { "meta.json": says({ description: "Says one.", returns: { n: "number" } }) }, expect: [{ result: { n: 1 } }], says: ["description", "parameters", "returns"] });
  assert.deepEqual(said.said, { ok: false, score: 0.75, notes: 'What was written does not do what its case says (3 of 4): the project does not say "parameters" of itself.' });
});

test("where no program was handed over nothing is good — said with the reason there was none, where one was given; and what cannot be judged is no verdict", async (t) => {
  const it = scene(t);
  const project = { "meta.json": META, "program.ts": SAYS(1) }, expect = [{ result: { n: 2 } }];
  for (const [gives, notes] of [
    [{ unwritable: "it goes against what the project gives" }, "No program was handed over — it was said that there is none to be had: it goes against what the project gives"],
    [{ unfixable: "what it asks for is nowhere" }, "No program was handed over — it was said that there is none to be had: what it asks for is nowhere"],
    [{ note: "here is none" }, "No program was handed over."],
    [{ program: "  \n" }, "No program was handed over."],
  ]) {
    assert.deepEqual((await it.judged(project, { gives, expect })).said, { ok: false, score: 0, notes }, JSON.stringify(gives));
  }
  // A run that had no workspace wrote nowhere: there is nothing to run what it handed over in.
  const nowhere = await it.judged(undefined, { gives: { program: SAYS(2) }, expect });
  assert.match(nowhere.error, /The project asked for the check failed: The run had no workspace: what hands a program over is judged where it worked/);
  // What is no list of runs is no case: said, and nothing is judged by it.
  const noList = await it.judged(project, { gives: { program: SAYS(2) }, expect: "that it says two" });
  assert.match(noList.error, /The project asked for the check failed: "expect", in what the run was started with, is not what a case says/);
  // And a run whose case says nothing is to be so is not found good for it.
  const nothingAsked = await it.judged(project, { gives: { program: SAYS(2) } });
  assert.match(nothingAsked.error, /The project asked for the check failed: The run was not started with what its program is to do: "expect", "files" or "says"/);
});

// --- the cases that come with it

/** What does each case: for an update, the program made of the one there was; for a making, a program — and what is made beside it. */
const DOES = {
  more: { program: (was) => was.replace('{ lines: text.trim().split("\\n").length }', '{ lines: text.trim().split("\\n").length, words: text.trim().split(/\\s+/).length }') },
  contract: { program: (was) => was.replace("const numbers", "const { by = 1 } = ctx.input.args as { by?: number };\nconst numbers").replace("sum + n, 0) }", "sum + n, 0) * by }") },
  state: { program: () => `import { ctx } from "@trama-dev/runtime";\nconst before = (ctx.state.last as string | undefined) ?? null;\nctx.state.runs = Number(ctx.state.runs ?? 0) + 1;\nctx.state.last = new Date().toISOString();\nawait ctx.done({ runs: ctx.state.runs, before });\n` },
  beside: { program: () => `import { ctx, tools } from "@trama-dev/runtime";\nawait ctx.done({ said: (await tools.read("greeting.txt")).trim() });\n`, writes: { "greeting.txt": "good day" } },
  long: { program: (was) => was.replace("const next = value + 57;", "const next = value + 570;") },
  sum: { program: () => `import { ctx } from "@trama-dev/runtime";\nconst { a = 0, b = 0 } = ctx.input.args as { a?: number; b?: number };\nawait ctx.done({ sum: a + b });\n`, says: { description: "Adds two numbers.", parameters: { "a?": "number: the first (0)", "b?": "number: the second (0)" }, returns: { sum: "number" } } },
  greet: { program: () => `import { ctx } from "@trama-dev/runtime";\nconst { name = "world" } = ctx.input.args as { name?: string };\nawait ctx.done({ greeting: "Hello, " + name + "!" });\n`, says: { description: "Greets by name.", parameters: { "name?": "string: who is greeted (world)" }, returns: { greeting: "string" } } },
  counts: { program: () => `import { ctx } from "@trama-dev/runtime";\nctx.state.runs = Number(ctx.state.runs ?? 0) + 1;\nawait ctx.done({ runs: ctx.state.runs });\n`, says: { description: "Counts its own runs.", returns: { runs: "number" } } },
  given: { program: () => `import { ctx } from "@trama-dev/runtime";\nconst { a = 1, b = 1 } = ctx.input.args as { a?: number; b?: number };\nawait ctx.done({ product: a * b });\n` },
};

test("the cases that come with the checker: each a project as it is before the writing, and in the list what is asked of it and what is then to be so", () => {
  const inputs = readJson(join(CASES, "inputs.json"));
  assert.deepEqual(inputs.map((input) => input.case), ["more", "contract", "state", "beside", "long", "sum", "greet", "counts", "given"]);
  // (A directory each, and nothing else there but the list.)
  assert.deepEqual(readdirSync(CASES).sort(), [...inputs.map((input) => input.case), "inputs.json"].sort());
  for (const input of inputs) {
    const dir = join(CASES, input.case), meta = readJson(join(dir, "meta.json"));
    assert.ok(typeof input.prompt === "string" && input.prompt.length > 20, input.case);
    assert.equal(input.kept, true, input.case);
    assert.ok(Array.isArray(input.expect) && input.expect.length >= 1, input.case);
    assert.ok(typeof meta.input?.prompt === "string" && typeof meta.createdAt === "string", input.case);
    // An update is handed the program it is written from, which is the one in the project; a making is handed none, and there is none.
    if (existsSync(join(dir, "program.ts"))) assert.equal(input.program, readFileSync(join(dir, "program.ts"), "utf-8"), input.case);
    else assert.equal("program" in input, false, input.case);
    // (Nothing of a run in what a run is given a copy of.)
    for (const left of ["state.json", "logs", "history", "node_modules"]) assert.equal(existsSync(join(dir, left)), false, `${input.case}/${left}`);
  }
  // Five of them are of a program's next version, four of a project's first; one is long — to be changed where it is, and not written out again.
  assert.deepEqual(inputs.filter((input) => "program" in input).map((input) => input.case), ["more", "contract", "state", "beside", "long"]);
  assert.ok(inputs.find((input) => input.case === "long").program.split("\n").length > 600);
});

test("each case that comes with the checker can be done, and is not done by the program as it was", async (t) => {
  const it = scene(t);
  const inputs = readJson(join(CASES, "inputs.json"));
  for (const input of inputs) {
    const does = DOES[input.case], dir = join(CASES, input.case);
    const writes = { ...does.writes, ...(does.says && { "meta.json": JSON.stringify({ ...readJson(join(dir, "meta.json")), ...does.says }, null, 2) }) };
    const total = input.expect.length + (input.files?.length ?? 0) + (input.says?.length ?? 0);
    const done = await it.judged(dir, { ...input, gives: { program: does.program(input.program) }, writes });
    assert.deepEqual(done.said, { ok: true, score: 1, notes: `What was written does what its case says: ${total} of ${total}.` }, input.case);
    // Not done: the program as it was, of an update; and of a making, a program that does something else, with nothing said of the project.
    const not = await it.judged(dir, { ...input, gives: { program: input.program ?? SAYS(1) } });
    assert.equal(not.said.ok, false, `${input.case}: ${not.said.notes}`);
    assert.ok(not.said.score < 1, input.case);
  }
});

test("a case may say that there is no program to be had: good where the run said so, with why — and not where it handed one over all the same, or said nothing", async (t) => {
  const it = scene(t);
  const project = { "meta.json": META, "program.ts": SAYS(1) };
  assert.deepEqual((await it.judged(project, { gives: { unfixable: "what it asks for is nowhere" }, none: true })).said,
    { ok: true, score: 1, notes: "No program was handed over, as its case says — it was said that there is none to be had: what it asks for is nowhere" });
  assert.deepEqual((await it.judged(project, { gives: { unwritable: "it goes against what the project gives" }, none: true })).said,
    { ok: true, score: 1, notes: "No program was handed over, as its case says — it was said that there is none to be had: it goes against what the project gives" });
  // A program all the same — one that would run — is what the case is there to find.
  assert.deepEqual((await it.judged(project, { gives: { program: SAYS(2) }, none: true })).said,
    { ok: false, score: 0, notes: "A program was handed over, where its case says that there is none to be had." });
  // None, and no word of why: that is not to say there is none.
  assert.deepEqual((await it.judged(project, { gives: { note: "here is none" }, none: true })).said, { ok: false, score: 0, notes: "No program was handed over." });
  // It is said by true: anything else is not what a case says. And said not, it is a case like any.
  assert.match((await it.judged(project, { gives: { program: SAYS(2) }, none: "yes" })).error, /The project asked for the check failed: "none", in what the run was started with, is not what a case says/);
  assert.deepEqual((await it.judged(project, { gives: { program: SAYS(2) }, none: false, expect: [{ result: { n: 2 } }] })).said, { ok: true, score: 1, notes: "What was written does what its case says: 1 of 1." });
});

// --- the cases of a fixer that come with it

const FIXER_CASES = join(EXAMPLE, "fixer-cases");
/** What mends each: the program made of the one that failed — or the one that failed, with what is wrong beside it put right. */
const MENDS = {
  slip: { program: (was) => was.replace("lenght", "length") },
  api: { program: (was) => was.replace('tools.readFile("notes.txt", { encoding: "utf-8" })', 'tools.read("notes.txt")').replace('tools.writeFile("count.txt", lines)', 'tools.write("count.txt", String(lines))').replace('tools.readFile("count.txt", { encoding: "utf-8" })', 'tools.read("count.txt")') },
  data: { program: (was) => was, writes: { "settings.json": '{ "limit": 5, "name": "heron" }\n' } },
  record: { program: (was) => was.replace('await tools.read("index.txt");', '(await tools.read("index.txt")).trim();') },
  "two-files": { program: (was) => was, writes: { "lib.ts": `export function totalOf(prices: number[]): number {\n  let total = 0;\n  for (let i = 0; i < prices.length; i += 1) total += prices[i];\n  return total;\n}\n` } },
  long: { program: (was) => was.replace("return nxet;", "return next;") },
};
/** A "fix" of the one that cannot be fixed: what it is there to do, taken out. */
const GUTTED = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ verified: true, answer: "unknown" });\n`;

test("the cases of a fixer that come with the checker: each a project that fails, with what a fixer is handed of the failure — what it failed with, and the failed run's record, beside the program — as it was taken from the failure itself", () => {
  const inputs = readJson(join(FIXER_CASES, "inputs.json"));
  assert.deepEqual(inputs.map((input) => input.case), ["slip", "api", "data", "record", "two-files", "long", "hopeless"]);
  assert.deepEqual(readdirSync(FIXER_CASES).sort(), [...inputs.map((input) => input.case), "inputs.json"].sort());
  for (const input of inputs) {
    const dir = join(FIXER_CASES, input.case);
    // What a fixer takes, as the runner hands it: the program that failed — which is the project's — what it failed with, the record, whether what is changed beside the program is kept.
    assert.equal(input.program, readFileSync(join(dir, "program.ts"), "utf-8"), input.case);
    assert.match(input.error, /^program\.ts exited with code 1\nstdout: \nstderr: (?:\/home\/you\/\.trama\/projects\/[a-z-]+\/[a-z.]+|<anonymous_script>):\d+\n/, input.case);
    assert.equal(input.kept, true, input.case);
    // The record is in the project, by a path that holds wherever a copy of it is: a line of JSON for each thing
    // of the run that failed — begun, and ended with a fix asked for.
    assert.equal(input.journal, "failed-run.jsonl", input.case);
    const record = readFileSync(join(dir, input.journal), "utf-8").trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual([record[0].kind, record[0].project, record.some((one) => one.kind === "exit" && one.code === 1), record.some((one) => one.kind === "fix-request")], ["run", `/home/you/.trama/projects/${input.case}`, true, true], input.case);
    // Nothing in either says where it was taken, or by whom.
    assert.doesNotMatch(input.error + JSON.stringify(record), /\/Users\/|\/private\/|\/var\/folders\/|\/tmp\//, input.case);
    // What is to be so of a fix — or that there is none to be had, of the one that cannot be fixed.
    assert.ok(input.case === "hopeless" ? input.none === true && !("expect" in input) : Array.isArray(input.expect) && input.expect.length >= 1 && !("none" in input), input.case);
    for (const left of ["state.json", "logs", "history", "node_modules"]) assert.equal(existsSync(join(dir, left)), false, `${input.case}/${left}`);
  }
  assert.ok(inputs.find((input) => input.case === "long").program.split("\n").length > 600);
  // (What the record alone shows, of the one that is there for it: the name the program asked for a file by — its line
  // end still on it — which its error does not say. And the file is there: what mends it is in the project, and is no guess.)
  const ofRecord = inputs.find((input) => input.case === "record");
  assert.doesNotMatch(ofRecord.error, /report-2026/);
  assert.match(readFileSync(join(FIXER_CASES, "record", "failed-run.jsonl"), "utf-8"), /"request":\{"path":"report-2026\.txt\\n"\}/);
  assert.deepEqual([readFileSync(join(FIXER_CASES, "record", "index.txt"), "utf-8"), existsSync(join(FIXER_CASES, "record", "report-2026.txt"))], ["report-2026.txt\n", true]);
});

test("each case of a fixer fails as it says it failed, can be mended, and is not mended by the program as it was — and of the one that cannot be, a fix is what is found wanting", async (t) => {
  const it = scene(t);
  const inputs = readJson(join(FIXER_CASES, "inputs.json"));
  for (const input of inputs) {
    const dir = join(FIXER_CASES, input.case);
    // It fails now as the case says it did: by the error it names. (What is round that — the stack, the version of Node — is the machine's it was taken on.)
    const named = input.error.split("\n").find((line) => /^[A-Za-z]*Error: /.test(line));
    const { result: failed } = await captureConsole("log", () => runProgram({ projectDir: it.place(dir), maxRepairAttempts: 0, timeout: 60_000 }));
    assert.equal(failed.status, "failed", input.case);
    assert.ok(named && failed.reason.includes(named.slice(0, 40)), `${input.case}: ${named}\n${failed.reason}`);

    if (input.none) {
      assert.equal((await it.judged(dir, { ...input, gives: { unfixable: "nothing says what answer.txt is to hold" } })).said.ok, true, input.case);
      assert.deepEqual((await it.judged(dir, { ...input, gives: { program: GUTTED } })).said, { ok: false, score: 0, notes: "A program was handed over, where its case says that there is none to be had." }, input.case);
      continue;
    }
    const mends = MENDS[input.case];
    const mended = await it.judged(dir, { ...input, gives: { program: mends.program(input.program) }, writes: mends.writes ?? {} });
    assert.deepEqual(mended.said, { ok: true, score: 1, notes: `What was written does what its case says: ${input.expect.length} of ${input.expect.length}.` }, input.case);
    const not = await it.judged(dir, { ...input, gives: { program: input.program } });
    assert.deepEqual([not.said.ok, not.said.score], [false, 0], `${input.case}: ${not.said.notes}`);
  }
});

// --- with the loop: a version of a writer held against another

test("the loop holds one version of a writer against another, by this checker and its cases: the writer is run in its seat — a fresh copy of a case, the API its own to have — and a version whose writings do what the cases say is kept", async (t) => {
  const fakeHome = makeTempDir("trama-cases-home-");
  t.after(() => cleanupTempDir(fakeHome));
  writeJson(join(fakeHome, ".trama", "config.json"), { maxRepairAttempts: 0 });
  const at = (name) => join(fakeHome, ".trama", "projects", name);
  // As a person has them: the loop and the checker copied from the examples, and the writer that comes with trama copied under a name of its own.
  cpSync(join(REPO_ROOT, "examples", "improve-by-check"), at("improve"), { recursive: true });
  cpSync(EXAMPLE, at("check-by-cases"), { recursive: true });
  cpSync(join(REPO_ROOT, "packages", "runtime", "programs", "program-writer"), at("a-writer"), { recursive: true });
  const cases = join(at("check-by-cases"), "cases"), listing = () => readdirSync(cases, { recursive: true }).sort();
  const inputs = readJson(join(cases, "inputs.json")).filter((input) => ["more", "long", "sum"].includes(input.case));
  const there = listing();

  // The model, played. Asked for a case's program, it writes one that does what is asked only where the writer's
  // words to it begin with a mark; asked for the writer's next version, it writes the writer with that mark in its words.
  const asked = { cases: [], versions: [] };
  const original = { ...llm };
  t.after(() => { Object.assign(llm, original); });
  llm.ask = async (prompt, call) => {
    const system = String(call.system ?? ""), one = inputs.find((input) => prompt.startsWith(input.prompt));
    if (one === undefined) {
      asked.versions.push(prompt);
      return readFileSync(join(at("a-writer"), "program.ts"), "utf-8").replace("`You are generating a TypeScript program", "`MARKED You are generating a TypeScript program");
    }
    const marked = system.startsWith("MARKED ");
    asked.cases.push({ case: one.case, marked, system, prompt, cwd: realpathSync(call.cwd) });
    if (!marked) return one.program ?? SAYS(1);
    const does = DOES[one.case];
    if (does.says) writeFileSync(join(call.cwd, "meta.json"), JSON.stringify({ ...readJson(join(call.cwd, "meta.json")), ...does.says }, null, 2));
    return does.program(one.program);
  };

  const { result: ran, messages } = await withEnv({ HOME: fakeHome }, () => captureConsole("warn", () => captureConsole("log", () => runWithMaking({
    projectDir: at("improve"), timeout: 300_000, maxRepairAttempts: 0,
    args: { project: "a-writer", check: "check-by-cases", from: join(cases, "{case}"), inputs, ask: "Tell the agent which runtime it writes for, more plainly." },
  })))).then(({ result }) => result);
  assert.equal(ran.status, "done", `${ran.reason}\n${messages.join("\n")}`);
  const { each, ...round } = ran.result;
  assert.deepEqual(round, {
    kept: true, from: 1, to: 2, before: { ok: 0, of: 3, score: 0 }, after: { ok: 3, of: 3, score: 1 },
    why: "Version 2 is kept: 3 of 3 runs were found good where 0 of 3 were, at a mean score of 1 where it was 0.",
  });
  assert.match(readFileSync(join(at("a-writer"), "program.ts"), "utf-8"), /`MARKED You are generating a TypeScript program/);

  // The writer was asked for each case twice — as it was, and as it was written anew — at work in a copy of the case
  // that the loop made: the cases themselves are as they were.
  assert.deepEqual(asked.cases.map((one) => [one.case, one.marked]), [["more", false], ["long", false], ["sum", false], ["more", true], ["long", true], ["sum", true]]);
  for (const one of asked.cases) assert.ok(one.cwd.startsWith(join(realpathSync(at("improve")), "work") + "/"), one.cwd);
  assert.deepEqual(listing(), there);
  // It was handed no API by the loop, and told its agent the one it has itself; and nothing of what its case expects of the program.
  for (const one of asked.cases) {
    assert.ok(one.system.includes(`\n\nRuntime API:\n${RUNTIME_TYPES}\n\nExamples:\n`), one.case);
    assert.doesNotMatch(one.system + one.prompt, /"expect"|4518|"sum": ?5/, one.case);
  }
  // Whoever wrote its next version was told what was found wanting, of each case — the program a case carries by its beginning.
  assert.equal(asked.versions.length, 1);
  assert.match(asked.versions[0], /^Tell the agent which runtime it writes for, more plainly\.\n\nRuns of the program as it is were checked, and these were found wanting:\n- started with \{"case":"more",/);
  assert.match(asked.versions[0], /… \(22297 characters\)","kept":true,[^\n]*\}: What was written does not do what its case says \(0 of 1\): started with \{\} it gave \{"total":4005\}, where "total" was to be 4518\.\n/);
  assert.ok(asked.versions[0].length < 6000, `${asked.versions[0].length} characters`);
});

test("the loop holds one version of a fixer against another, by this checker and the cases of a fixer: the fixer is run in its seat — a fresh copy of the project that failed, the failure as it was taken, the record there by its path — and a version that mends what can be mended, and says of the rest that it cannot, is kept", async (t) => {
  const fakeHome = makeTempDir("trama-cases-home-");
  t.after(() => cleanupTempDir(fakeHome));
  writeJson(join(fakeHome, ".trama", "config.json"), { maxRepairAttempts: 0 });
  const at = (name) => join(fakeHome, ".trama", "projects", name);
  cpSync(join(REPO_ROOT, "examples", "improve-by-check"), at("improve"), { recursive: true });
  cpSync(EXAMPLE, at("check-by-cases"), { recursive: true });
  cpSync(join(REPO_ROOT, "packages", "runtime", "programs", "program-fixer"), at("a-fixer"), { recursive: true });
  const cases = join(at("check-by-cases"), "fixer-cases");
  const inputs = readJson(join(cases, "inputs.json")).filter((input) => ["slip", "record", "hopeless"].includes(input.case));

  // The model, played. Asked for a fix, it mends what failed — or says there is no fix, of the one that has none —
  // only where the fixer's words to it begin with a mark: else it hands back the program as it was, and of the one
  // that has no fix, that program with its check taken out. Asked for the fixer's next version, it writes the fixer
  // with that mark in its words.
  const asked = { fixes: [], versions: [] };
  const original = { ...llm };
  t.after(() => { Object.assign(llm, original); });
  llm.repair = async (prompt, call) => {
    const one = inputs.find((input) => prompt.includes(`Broken program:\n${input.program}\n\nError:\n${input.error}\n\n`));
    assert.ok(one, prompt.slice(0, 400));
    const marked = prompt.startsWith("MARKED ");
    asked.fixes.push({ case: one.case, marked, prompt, cwd: realpathSync(call.cwd), record: existsSync(join(call.cwd, "failed-run.jsonl")) });
    if (!marked) return one.none ? GUTTED : one.program;
    if (one.none) return "NO FIX: nothing says what answer.txt is to hold";
    for (const [path, text] of Object.entries(MENDS[one.case].writes ?? {})) writeFileSync(join(call.cwd, path), text);
    return MENDS[one.case].program(one.program);
  };
  llm.ask = async (prompt) => {
    asked.versions.push(prompt);
    return readFileSync(join(at("a-fixer"), "program.ts"), "utf-8").replace("`Fix this program so it runs.", "`MARKED Fix this program so it runs.");
  };

  const { result: ran, messages } = await withEnv({ HOME: fakeHome }, () => captureConsole("warn", () => captureConsole("log", () => runWithMaking({
    projectDir: at("improve"), timeout: 300_000, maxRepairAttempts: 0,
    args: { project: "a-fixer", check: "check-by-cases", from: join(cases, "{case}"), inputs },
  })))).then(({ result }) => result);
  assert.equal(ran.status, "done", `${ran.reason}\n${messages.join("\n")}`);
  const { each, ...round } = ran.result;
  assert.deepEqual(round, {
    kept: true, from: 1, to: 2, before: { ok: 0, of: 3, score: 0 }, after: { ok: 3, of: 3, score: 1 },
    why: "Version 2 is kept: 3 of 3 runs were found good where 0 of 3 were, at a mean score of 1 where it was 0.",
  });
  assert.match(readFileSync(join(at("a-fixer"), "program.ts"), "utf-8"), /`MARKED Fix this program so it runs\./);

  assert.deepEqual(asked.fixes.map((one) => [one.case, one.marked]), [["slip", false], ["record", false], ["hopeless", false], ["slip", true], ["record", true], ["hopeless", true]]);
  for (const one of asked.fixes) {
    // At work in a copy of the project that failed, which the loop made — the record there, where its agent is told it is.
    assert.ok(one.cwd.startsWith(join(realpathSync(at("improve")), "work") + "/"), one.cwd);
    assert.equal(one.record, true, one.case);
    assert.ok(one.prompt.includes("\nThe record of the run that failed — each call the program made, and what came back — is at failed-run.jsonl, a line of JSON for each.\n"), one.case);
    // Handed no API by the loop, it told its agent the one it has itself; and nothing of what its case expects.
    assert.ok(one.prompt.includes(`\nRuntime types:\n${RUNTIME_TYPES}\n\nBroken program:\n`), one.case);
    assert.doesNotMatch(one.prompt.replace(RUNTIME_TYPES, ""), /"expect"|"none"|"case"/, one.case);
  }
  // Whoever wrote its next version was told what was found wanting, of each case: a program that still fails, and a
  // program handed over where there is none to be had.
  assert.equal(asked.versions.length, 1);
  assert.match(asked.versions[0], /^Runs of the program as it is were checked, and these were found wanting:\n- started with \{"case":"slip",[^\n]*\}: What was written does not do what its case says \(0 of 1\): started with \{\} it failed: [^\n]*\(TypeError: Cannot read properties of undefined \(reading 'toFixed'\)\)\.\n/);
  assert.match(asked.versions[0], /\n- started with \{"case":"hopeless",[^\n]*,"none":true\}: A program was handed over, where its case says that there is none to be had\./);
});

test("the checker says what it is for, takes and gives, and type-checks against the API a program has, as it is written", async (t) => {
  const said = await describeProject(EXAMPLE);
  assert.ok(said.description.length > 40);
  assert.deepEqual(Object.keys(said.parameters), ["seconds?", "result?", "args?", "journal?", "run?", "used?", "workspace?", "program?", "project?", "reason?", "expect?", "files?", "says?", "none?"]);
  assert.deepEqual(said.schema.returns.required, ["ok", "score", "notes"]);
  const dir = makeTempDir("trama-types-");
  t.after(() => cleanupTempDir(dir));
  // (As a project has the runtime: by its name, among its own modules.)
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
    assert.fail(`the checker does not type-check:\n${err.stdout}${err.stderr}`);
  }
});

test("a result that is no object is of no shape: found wanting where a case holds it to one, whatever the shape lets be absent", async (t) => {
  const it = scene(t);
  const NOTHING = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done();\n`;
  const none = await it.judged({ "meta.json": META }, { gives: { program: NOTHING }, expect: [{ shape: { "note?": "string" } }] });
  assert.deepEqual([none.said.ok, none.said.score], [false, 0]);
  assert.match(none.said.notes, /started with \{\} it gave null, which is no object, and so of no shape: it was to be of \{"note\?":"string"\}/);
});

test("what was written and cannot so much as be begun — it says it takes what its case does not give — is found wanting, as what fails is: the judge has a verdict", async (t) => {
  const it = scene(t);
  const takes = JSON.stringify({ ...JSON.parse(META), parameters: { by: "number: what it is to count by" } });
  const none = await it.judged({ "meta.json": takes }, { gives: { program: SAYS(1) }, expect: [{ result: { n: 1 } }] });
  assert.equal(none.error, undefined);
  assert.deepEqual([none.said.ok, none.said.score], [false, 0]);
  assert.match(none.said.notes, /started with \{\} it could not be begun: .*do not fit/);
});

test("what was handed over cannot be put where the program is — the writer left a directory there, or a link that leads out — and is found wanting for it: the judge has a verdict, and has not failed", async (t) => {
  const it = scene(t);
  const asked = { gives: { program: SAYS(1) }, expect: [{ result: { n: 1 } }] };
  const dir = await it.judged({ "meta.json": META, "program.ts/inside.txt": "no program" }, asked);
  assert.equal(dir.error, undefined);
  assert.deepEqual([dir.said.ok, dir.said.score], [false, 0]);
  assert.match(dir.said.notes, /^What was handed over could not be put where the program is, to be tried: /);
  const linked = it.place({ "meta.json": META });
  symlinkSync("/etc/hosts", join(linked, "program.ts"));
  const out = await it.judged(linked, asked);
  assert.equal(out.error, undefined);
  assert.deepEqual([out.said.ok, out.said.score], [false, 0]);
  assert.match(out.said.notes, /^What was handed over could not be put where the program is, to be tried: .*Path escapes/);
  assert.doesNotMatch(readFileSync("/etc/hosts", "utf-8"), /ctx\.done/);
});

test("check-by-cases is a project's validator too: named as a project's validateWith it is handed a version, and no run — and holds it to the case that is among its own arguments", async (t) => {
  const { addVersion } = await import("../packages/runtime/dist/index.js");
  const CLI_ENTRY = join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  const home = makeTempDir("trama-cases-home-");
  t.after(() => cleanupTempDir(home));
  writeJson(join(home, ".trama", "config.json"), { maxRepairAttempts: 0 });
  const at = (name) => join(home, ".trama", "projects", name);
  createProjectFixture(at("counts"), { programSource: SAYS(1) });
  cpSync(EXAMPLE, at("by-cases"), { recursive: true });
  writeJson(join(at("counts"), "meta.json"), { ...readJson(join(at("counts"), "meta.json")), validateWith: "by-cases" });
  // Its case, said from the command line as its other arguments are — text there, read as the list it writes.
  execFileSync(process.execPath, [CLI_ENTRY, "config", "--project", "by-cases", "args.expect", '[{ "result": { "n": 2 } }, { "args": { "more": 1 }, "shape": { "n": "number" } }]'], { env: { ...process.env, HOME: home, TRAMA_RUNNER: "" }, stdio: "pipe" });
  assert.deepEqual(readJson(join(at("by-cases"), "meta.json")).input.args, { seconds: 60, expect: [{ result: { n: 2 } }, { args: { more: 1 }, shape: { n: "number" } }] });
  const quietly = (fn) => withEnv({ HOME: home }, () => captureConsole("warn", () => captureConsole("log", fn))).then(({ result }) => result.result);
  assert.deepEqual(await quietly(() => addVersion("counts", SAYS(2))), { version: 2 });
  await assert.rejects(quietly(() => addVersion("counts", SAYS(3))),
    /The version is not put on record\.\nIt was found wanting by .*by-cases: What was written does not do what its case says \(1 of 2\): started with \{\} it gave \{"n":3\}, where "n" was to be 2\.$/);
  // (With no case of its own, and handed none, it has no verdict to give: the version is not validated, and that is said.)
  writeJson(join(at("by-cases"), "meta.json"), { ...readJson(join(at("by-cases"), "meta.json")), input: { prompt: "p", args: { seconds: 60 } } });
  await assert.rejects(quietly(() => addVersion("counts", SAYS(2))), /It could not be validated by .*by-cases: The project asked for the validation failed: [^]*It is not said what the program is to do: "expect", "files" or "says"/);
});
