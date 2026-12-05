import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { llm } from "./fake-llm.mjs";
import { runProgram, updateProject } from "../packages/runtime/dist/index.js";
import { REPO_ROOT, captureConsole, cleanupTempDir, createProjectFixture, makeTempDir, readJson, withEnv, writeJson } from "./helpers.mjs";

// The writer that has what is written run (examples/write-by-trial): it has another writer write, has the version
// run — by its own runner, in a copy of the copy it was handed — and has the writer write again, told what the runs
// came to. (Importing the stand-in for the model means a test here fails where a model is asked for anything that
// it did not provide.)

const TRIAL = join(REPO_ROOT, "examples", "write-by-trial");
const quietly = (fn) => captureConsole("warn", () => captureConsole("log", fn)).then(({ result }) => result);

/** A program that asks its model so many times, and says its word in capitals. */
const ASKS = (turns) => `import { ctx, agent } from "@trama-dev/runtime";
const TURNS = ${turns};
const { word } = ctx.input.args as { word?: string };
for (let turn = 0; turn < TURNS; turn++) await agent.complete({ messages: [{ role: "user", content: "turn " + turn }] });
await ctx.done({ said: (word ?? "none").toUpperCase() });
`;
/** One that says what is in a file of where it works, having asked so many times. */
const READS = (turns) => `import { ctx, agent, workspace } from "@trama-dev/runtime";
const TURNS = ${turns};
for (let turn = 0; turn < TURNS; turn++) await agent.complete({ messages: [{ role: "user", content: "turn " + turn }] });
// (Where it is given no workspace — as where a version of it is validated — it says the project's own word.)
await ctx.done({ said: (await workspace.read("in.txt").catch(() => "own")).trim().toUpperCase() });
`;
const FAULTY = 'throw new Error("the version has a fault");\n';
/**
 * A writer with no model in it. What it writes each time it is asked is said by `how.txt`, in the copy it works in:
 * a number (a program that asks so many times), `x` (one that fails), `w` (one that says its word small, which the judge finds wanting), `=` (the program it was handed, as it is),
 * `o` (the program the project had, put back), `?` (an answer with no program), `!` (a fault of its own); and a number
 * with `~` after it is that program with empty lines more at its end — the first where it is asked, the next where it is
 * told of one version that was run, and so on. And it notes what it was handed.
 */
const SCRIBE = (base, first = base) => `import { ctx, workspace } from "@trama-dev/runtime";
import { appendFileSync } from "node:fs";
const { prompt, program, kept, types, copy } = ctx.input.args as any;
if (prompt === undefined) await ctx.done({ nothing: "to write" });
else {
  appendFileSync(process.env.SEEN_BY_SCRIBE!, JSON.stringify({ prompt, program, kept, copy, inCopy: await workspace.read("program.ts").catch(() => null), knowsTheApi: typeof types === "string" && types.includes("interface Ctx") }) + "\\n");
  const step = (await workspace.read("how.txt")).trim().split(",")[(prompt.match(/ — kept at /g) ?? []).length];
  if (step === "!") throw new Error("the scribe has a fault of its own");
  if (step === "?") await ctx.done({ note: "no program here" });
  else if (step === "=") await ctx.done({ program, said: "left as it is" });
  else if (step === "o") await ctx.done({ program: ${JSON.stringify(first)}, said: "nothing I wrote is the better" });
  else if (step === "x") await ctx.done({ program: ${JSON.stringify(FAULTY)}, said: "a version with a fault" });
  else if (step === "w") await ctx.done({ program: ${JSON.stringify(base)}.replace(".toUpperCase()", ".toLowerCase()"), said: "says it small" });
  else await ctx.done({ program: ${JSON.stringify(base)}.replace("const TURNS = 1;", "const TURNS = " + step.replace("~", "") + ";") + (step.endsWith("~") ? "\\n\\n" : ""), said: "asks " + step.replace("~", "") + " times" });
}
`;
/** A judge with no model in it: good where the word is said in capitals; the fewer times the model was asked, the higher its score. */
const JUDGE = `import { ctx } from "@trama-dev/runtime";
const { result, args, used, workspace } = ctx.input.args as any;
await ctx.done({ ok: result.said === String(args.word).toUpperCase(), score: 10 - used.calls, notes: "asked " + used.calls + " times" + (workspace ? ", at work in " + workspace.split("/").slice(-2).join("/") : "") });
`;
const [A, B] = ["a", "b"].map((word) => ({ word }));

/** A home with the project `words`, a writer (`scribe`) that writes as `how` says, a judge — and the example, told of them. (`base`: what the scribe writes versions of; `first`: the project's program, where it is another.) */
function scene(t, how, own = {}, base = ASKS(1), first = base) {
  const fakeHome = makeTempDir("trama-trial-home-"), notes = makeTempDir("trama-trial-seen-");
  t.after(() => { cleanupTempDir(fakeHome); cleanupTempDir(notes); });
  writeJson(join(fakeHome, ".trama", "config.json"), { maxRepairAttempts: 0 });
  const at = (name) => join(fakeHome, ".trama", "projects", name);
  createProjectFixture(at("words"), { programSource: first, metaInput: { prompt: "the words", args: { word: "own" } } });
  writeFileSync(join(at("words"), "how.txt"), how);
  writeFileSync(join(at("words"), "in.txt"), "own\n");
  createProjectFixture(at("scribe"), { programSource: SCRIBE(base, first), metaInput: { prompt: "the scribe", args: {} } });
  createProjectFixture(at("judge"), { programSource: JUDGE, metaInput: { prompt: "the judge", args: {} } });
  cpSync(TRIAL, at("write-by-trial"), { recursive: true });
  const says = readJson(join(at("write-by-trial"), "meta.json"));
  writeJson(join(at("write-by-trial"), "meta.json"), { ...says, input: { ...says.input, args: { writer: "scribe", inputs: [A, B], check: "judge", ...own } } });
  // A model that is asked, and what a request to it takes: 500 tokens, and half a dollar where it has a price.
  const price = { cost: 0.5 };
  const original = { ...llm };
  t.after(() => { Object.assign(llm, original); });
  llm.complete = async (request, call) => { call.used({ model: "p/m", input: 500, output: 0, cacheRead: 0, cacheWrite: 0, cost: typeof price.cost === "function" ? price.cost(request) : price.cost }); return { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }; };
  const seen = join(notes, "seen.jsonl");
  writeFileSync(seen, "");
  const inHome = (fn) => withEnv({ HOME: fakeHome, SEEN_BY_SCRIBE: seen }, () => quietly(fn)).then(({ result }) => result);
  const lines = (name) => (existsSync(join(at(name), "history", "runs.jsonl")) ? readFileSync(join(at(name), "history", "runs.jsonl"), "utf-8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  return {
    fakeHome, at, inHome, lines, price,
    seen: () => readFileSync(seen, "utf-8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)),
    program: () => readFileSync(join(at("words"), "program.ts"), "utf-8"),
    /** Where the example keeps the versions it had run, as it says it: by the real path of its project. */
    keptAt: (n) => join(realpathSync(at("write-by-trial")), "work", `version-${n}.ts`),
    /** And where it keeps the program they were written from. */
    fromAt: () => join(realpathSync(at("write-by-trial")), "work", "before.ts"),
    /** What the example's last run ended with. */
    ended: () => {
      const dir = join(at("write-by-trial"), "logs", "journal");
      return readFileSync(join(dir, readdirSync(dir).sort().at(-1)), "utf-8").trim().split("\n").map((line) => JSON.parse(line)).findLast((record) => record.kind === "call" && record.endpoint === "/ctx/done").request.result;
    },
    update: (prompt = "Use less.") => inHome(() => updateProject("words", prompt, { updateWith: "write-by-trial" })),
  };
}
const good = (score, cost, tokens, requests) => `1 of 1 run found good; a mean score of ${score}; a run used ${cost === undefined ? "" : `$${cost}, `}${tokens} tokens in ${requests} request${requests === 1 ? "" : "s"} to its model.`;
/** What the writer is told the last time: to choose, and not to write. */
const CHOOSE = (it) => `Now choose: nothing more is written, and nothing is run again. What is handed over is one of the versions that were run, each kept where it is said above — or none of them, where none is better than the program it was written from, which then stays the program: it is kept at ${it.fromAt()}. Leave in program.ts the one you choose, to the letter as it is kept: program.ts, where you work, is what you wrote last. Anything else you leave there has not been run, and is not handed over: the version that was run last is.`;
const NOT_CHOSEN = "Asked to choose among what was run, the writer wrote another program, which was never run: what is handed over is the version that was run last.";
const AGAIN = "program.ts, where you work, is what you wrote last. Leave it where it is as good as it can be; or write it again, by what the runs say — it is run again when you are done.";

test("what a writer wrote is run, and the writer asked again, told what the runs came to — of what it wrote and of the program it was written from: so many times, and the last time to choose among what was run — the one it puts back is the update, as it was run", async (t) => {
  // (The last time it puts back the first version it wrote — with empty lines more at its end, which is no other program.)
  const it = scene(t, "5,3,5~", { tries: 2 });
  // (What an update before this one left of the versions it had run is not this one's.)
  mkdirSync(join(it.at("write-by-trial"), "work"));
  writeFileSync(join(it.at("write-by-trial"), "work", "version-9.ts"), "left by an update before");
  // (The project's program had never been run, and was on no record: the update is its version 1.)
  assert.deepEqual(await it.update(), { version: 1 });
  assert.equal(it.program(), ASKS(5));

  // What the writer was asked, each time: first what is asked, as any writer is — with the program, the copy and the API.
  const asked = it.seen();
  assert.deepEqual(asked.map((one) => [one.program, one.inCopy, one.kept, one.knowsTheApi]), [[ASKS(1), ASKS(1), true, true], [ASKS(5), ASKS(5), true, true], [ASKS(3), ASKS(3), true, true]]);
  assert.equal(new Set(asked.map((one) => one.copy)).size, 1);
  assert.equal(asked[0].prompt, "Use less.");
  // Then that, and what the runs came to: of the program it was written from, and of what it wrote — by the judge, and by the runner's count of what each run used.
  const before = ["The program it was written from:", `- started with {"word":"a"}: ${good(9, "0.5000", 500, 1)}`, `- started with {"word":"b"}: ${good(9, "0.5000", 500, 1)}`].join("\n");
  const first = [`What you wrote — kept at ${it.keptAt(1)}:`,
    `- started with {"word":"a"}: ${good(5, "2.5000", 2500, 5)} What was said of a run of it: asked 5 times`, `- started with {"word":"b"}: ${good(5, "2.5000", 2500, 5)} What was said of a run of it: asked 5 times`,
    "A run of it used 5 times what a run of the program it was written from did."].join("\n");
  const run = "What you wrote for this was run, to see what comes of it: 1 run of each of these — and as many of the program it was written from.";
  assert.equal(asked[1].prompt, ["Use less.", run, before, first, AGAIN].join("\n\n"));
  // And the next time, of every version that was run: the last time, it is told to choose — among them, or none of them.
  const second = [`What you wrote then (the second) — kept at ${it.keptAt(2)}:`,
    `- started with {"word":"a"}: ${good(7, "1.5000", 1500, 3)} What was said of a run of it: asked 3 times`, `- started with {"word":"b"}: ${good(7, "1.5000", 1500, 3)} What was said of a run of it: asked 3 times`,
    "A run of it used 3 times what a run of the program it was written from did."].join("\n");
  assert.equal(asked[2].prompt, ["Use less.", run, before, first, second, CHOOSE(it)].join("\n\n"));

  // Whose runs they were: this writer's, for the update — with all that the runs it asked for used (two of the program
  // it was written from, two of each version: 2 + 10 + 6 requests) — the writer's it asked, and the judge's. None is
  // the project's: what was run was a copy, which is gone; the versions that were run are kept, for the writer to go back to —
  // and the program they were written from, for it to put back.
  assert.deepEqual(it.lines("write-by-trial").map((line) => [line.for, line.status, line.used]), [["update", "done", { calls: 18, tokens: 9000, cost: 9 }]]);
  assert.deepEqual([it.lines("scribe").length, it.lines("judge").length, it.lines("words").length], [3, 6, 0]);
  assert.deepEqual(readdirSync(join(it.at("write-by-trial"), "work")).sort(), ["before.ts", "version-1.ts", "version-2.ts"]);
  assert.deepEqual([readFileSync(it.keptAt(1), "utf-8"), readFileSync(it.keptAt(2), "utf-8"), readFileSync(it.fromAt(), "utf-8")], [ASKS(5), ASKS(3), ASKS(1)]);
  assert.deepEqual(readdirSync(it.at("words")).filter((name) => /^(work|state\.json)$/.test(name)), []);
  // What it says it did: the writer's last word, how many versions were run, and which of them it hands over — as it was run, to the letter.
  assert.deepEqual(it.ended(), { program: ASKS(5), said: "asks 5 times", tried: 2, chose: 1 });
});

test("a writer that leaves its program as it is, or puts back one that was run, is not asked again, and nothing more is run; one that writes where it was to choose, fails when it is asked again, or answers with no program, has the version that was run last handed over; one that puts back the program it was written from has written no update — nor one that writes nothing the first time", async (t) => {
  // Left as it is, the first time it is told: one version was run, of three that might have been.
  const left = scene(t, "5,=", { tries: 3 });
  assert.deepEqual(await left.update(), { version: 1 });
  assert.deepEqual([left.program(), left.seen().length, left.lines("judge").length, left.ended().chose], [ASKS(5), 2, 4, 1]);
  assert.ok(left.seen()[1].prompt.endsWith(AGAIN));
  // A version that was run, put back before the last time: it is the choice — not run again, and nothing more written.
  const back = scene(t, "5,3,5,9", { tries: 3 });
  assert.deepEqual(await back.update(), { version: 1 });
  assert.deepEqual([back.program(), back.seen().length, back.lines("judge").length, back.ended()], [ASKS(5), 3, 6, { program: ASKS(5), said: "asks 5 times", tried: 2, chose: 1 }]);
  assert.ok(back.seen()[2].prompt.endsWith(AGAIN));

  // The last time. Left as it is: the version that was run last is the choice.
  const kept = scene(t, "5,3,=", { tries: 2 });
  await kept.update();
  assert.deepEqual([kept.program(), kept.ended()], [ASKS(3), { program: ASKS(3), said: "left as it is", tried: 2, chose: 2 }]);
  // Written anew, where it was to choose: what no run has shown is not handed over — the version that was run last is, and it is said why.
  const wrote = scene(t, "5,3,2", { tries: 2 });
  assert.deepEqual(await wrote.update(), { version: 1 });
  assert.deepEqual([wrote.program(), wrote.lines("judge").length, wrote.ended()], [ASKS(3), 6, { program: ASKS(3), said: "asks 2 times", tried: 2, chose: 2, stopped: NOT_CHOSEN }]);
  // The program it was written from, put back — the last time, or before: none of what was written is the better, and there is no update.
  for (const [how, runs, versions] of [["5,3,o", 6, "2 versions"], ["5,o,4", 4, "1 version"]]) {
    const none = scene(t, how, { tries: 2 });
    const why = `Of what was written for this, and run — ${versions} — none is the better, by its writer, who put back the program it was written from. What the writer said: nothing I wrote is the better`;
    await assert.rejects(() => none.update(), (err) => err.message.includes(`It was said that there is none to be written: ${why}`), how);
    assert.deepEqual([none.program(), none.lines("judge").length, none.ended()], [ASKS(1), runs, { unwritable: why, tried: runs / 2 - 1 }], how);
  }
  // (One try is what there is where none is said: the writer is told so the first time.)
  const once = scene(t, "5,=");
  await once.update();
  assert.ok(once.seen()[1].prompt.endsWith(CHOOSE(once)));

  for (const [how, why] of [["4,!", /^Asked again, the writer wrote no program \(its run failed: .*the scribe has a fault of its own.*\): what is handed over is the version that was run last\.$/s], ["4,?", "Asked again, the writer wrote no program (it answered with no program): what is handed over is the version that was run last."]]) {
    const it = scene(t, how, { tries: 2 });
    assert.deepEqual(await it.update(), { version: 1 }, how);
    assert.deepEqual([it.program(), it.lines("judge").length], [ASKS(4), 4], how);
    const { stopped, tried, chose } = it.ended();
    assert.deepEqual([tried, chose], [1, 1], how);
    if (typeof why === "string") assert.equal(stopped, why); else assert.match(stopped, why);
  }

  // A version the judge finds wanting is told as that — with what it used, which is no less for it.
  const wanting = scene(t, "w,=");
  await wanting.update();
  assert.match(wanting.seen()[1].prompt, /\n\nWhat you wrote — kept at [^\n]*:\n- started with \{"word":"a"\}: 0 of 1 run found good; a mean score of 9; a run used \$0\.5000, 500 tokens in 1 request to its model\. What was said of a run of it: asked 1 times\n- [^\n]*\nA run of it used 1 times what a run of the program it was written from did\.\n\n/);
  // By cost, where every run has one: with a request after a run's first at four times the price, twice the tokens is five times the cost.
  const dear = scene(t, "2,=");
  dear.price.cost = (request) => (/turn [1-9]/.test(JSON.stringify(request)) ? 2 : 0.5);
  await dear.update();
  assert.ok(dear.seen()[1].prompt.includes("a run used $2.5000, 1000 tokens in 2 requests to its model.") && dear.seen()[1].prompt.includes("\nA run of it used 5 times what a run of the program it was written from did.\n"), dear.seen()[1].prompt);

  for (const [how, why] of [["!", /The writer \(scribe\) wrote no program: its run failed: .*the scribe has a fault of its own/s], ["?", /The writer \(scribe\) wrote no program: it answered with no program/]]) {
    const it = scene(t, how);
    await assert.rejects(() => it.update(), why, how);
    assert.deepEqual([it.program(), it.lines("judge").length], [ASKS(1), 0], how);
  }
});

test("what the writer is told it is run on is its own to say, and what will not do is said before anybody is asked to write; run with nothing to write, it says so and ends", async (t) => {
  for (const [own, why] of [
    [{ inputs: undefined }, /It is not said what a version is to be run on: "inputs", a list of arguments/],
    [{ inputs: [] }, /It is not said what a version is to be run on/],
    [{ inputs: "not a list" }, /It is not said what a version is to be run on/],
    [{ inputs: [1] }, /It is not said what a version is to be run on/],
    [{ runs: 0 }, /"runs" is how many runs of each input: 1 or more\./],
    [{ runs: 1.5 }, /"runs" is how many runs of each input: 1 or more\./],
    [{ tries: 0 }, /"tries" is how many times a version is run and its writer asked again: 1 or more\./],
    [{ writer: "nobody" }, /"writer" names no project among yours: Project "nobody" not found/],
    [{ check: "nobody" }, /"check" names no project among yours: Project "nobody" not found/],
  ]) {
    const it = scene(t, "5,=", own);
    await assert.rejects(() => it.update(), why, JSON.stringify(own));
    assert.deepEqual([it.seen().length, it.program()], [0, ASKS(1)], JSON.stringify(own));
  }
  // (A list as a command line gives it — as JSON text — is a list. And a long text in an input is told by its beginning and its length.)
  const text = scene(t, "5,=", { inputs: JSON.stringify([{ word: "a", note: "y".repeat(301) }]), runs: 2 });
  await text.update();
  assert.match(text.seen()[1].prompt, /it: 2 runs of each of this — and as many of the program it was written from\.\n\nThe program it was written from:\n- started with \{"word":"a","note":"y{300}… \(301 characters\)"\}: 2 of 2 runs found good; a mean score of 9; a run used \$0\.5000, 500 tokens in 1 request to its model\.\n\nWhat you wrote/);
  assert.equal(text.lines("judge").length, 4);

  const alone = scene(t, "5,=");
  const { result } = await alone.inHome(() => runProgram({ projectDir: alone.at("write-by-trial"), timeout: 30_000 }));
  assert.deepEqual([result, alone.seen().length], [{ nothing: "to write: it was not handed what is asked" }, 0]);
});

test("a run works in a fresh copy of what is said for it, and with no judge it is told by whether it was done; a version that fails is told as that, with how — and what it used is held against nothing; where a run has no cost, by its tokens", async (t) => {
  const tasks = makeTempDir("trama-trial-tasks-");
  t.after(() => cleanupTempDir(tasks));
  for (const word of ["a", "b"]) { mkdirSync(join(tasks, word)); writeFileSync(join(tasks, word, "in.txt"), `${word}\n`); }
  const it = scene(t, "x,3,=", { tries: 3, check: undefined, from: join(tasks, "{word}") }, READS(1));
  it.price.cost = 0;
  assert.deepEqual(await it.update(), { version: 1 });
  assert.equal(it.program(), READS(3));
  const asked = it.seen();
  assert.equal(asked.length, 3);
  const done = (tokens, requests) => `1 of 1 run done; a run used ${tokens} tokens in ${requests} request${requests === 1 ? "" : "s"} to its model.`;
  const before = ["The program it was written from:", `- started with {"word":"a"}: ${done(500, 1)}`, `- started with {"word":"b"}: ${done(500, 1)}`].join("\n");
  const [, run, was, first, tail] = asked[1].prompt.split("\n\n");
  assert.deepEqual([run, was, tail], ["What you wrote for this was run, to see what comes of it: 1 run of each of these — and as many of the program it was written from.", before, AGAIN]);
  assert.match(first, new RegExp(`^What you wrote — kept at [^\\n]*/work/version-1\\.ts:\\n- started with \\{"word":"a"\\}: 0 of 1 run done; a run used 0 tokens in 0 requests to its model; 1 did not end done — the run failed: [^\\n]*the version has a fault[^\\n]*\\.\\n- started with \\{"word":"b"\\}: 0 of 1 run done; [^\\n]*$`));
  const second = asked[2].prompt.split("\n\n")[4];
  assert.equal(second, [`What you wrote then (the second) — kept at ${it.keptAt(2)}:`, `- started with {"word":"a"}: ${done(1500, 3)}`, `- started with {"word":"b"}: ${done(1500, 3)}`, "A run of it used 3 times what a run of the program it was written from did."].join("\n"));
  // (Told that it would be run again — and it left it: of three tries, two were made.)
  assert.ok(asked[2].prompt.endsWith(AGAIN));
  assert.deepEqual(readdirSync(join(it.at("write-by-trial"), "work")).sort(), ["before.ts", "version-1.ts", "version-2.ts"]);
  // (What each run worked in is gone, and what it was copied from is as it was.)
  assert.deepEqual(readdirSync(join(tasks, "a")), ["in.txt"]);

  // With a judge: each run was judged where it worked — a copy of its own, of what its input names — and found good by what it read there.
  const judged = scene(t, "2,=", { from: join(tasks, "{word}") }, READS(1));
  await judged.update();
  assert.deepEqual(judged.seen()[1].prompt.split("\n\n")[3].split("\n").slice(1, 3), [
    `- started with {"word":"a"}: ${good(8, "1.0000", 1000, 2)} What was said of a run of it: asked 2 times, at work in tried-1/work-0-0`,
    `- started with {"word":"b"}: ${good(8, "1.0000", 1000, 2)} What was said of a run of it: asked 2 times, at work in tried-1/work-1-0`,
  ]);

  // What a run is to work in, said by an argument that an input has not: said so, before anything is run.
  const lacks = scene(t, "5,=", { from: join(tasks, "{name}") }, READS(1));
  await assert.rejects(() => lacks.update(), /"from" has \{name\}, and an input has no such argument to put there\./);
  const none = scene(t, "5,=", { from: join(tasks, "nowhere-{word}") }, READS(1));
  await assert.rejects(() => none.update(), /A fresh copy of what a run works on could not be made: /);
});

test("with the writer that has a harness write (examples/write-by-harness): the harness is asked again where it wrote, told what the runs came to and to choose, and what it leaves there — the version that was run — is the update", async (t) => {
  const it = scene(t, "(the scribe is not asked)", { writer: "write-by-harness", check: undefined });
  for (const name of ["coding-harness", "write-by-harness"]) cpSync(join(REPO_ROOT, "examples", name), it.at(name), { recursive: true });
  // The model, played. To the harness — which is asked to rewrite program.ts — it writes a program that asks twice
  // and says it is done; told what the runs came to, it says at once that it is done. To the program that is run, it answers.
  const tasks = [];
  llm.complete = async (request, call) => {
    call.used({ model: "p/m", input: 500, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.5 });
    const said = request.context?.messages?.[0]?.content, task = typeof said === "string" ? said : (said ?? []).map((part) => part.text ?? "").join("");
    if (!task.startsWith("Rewrite program.ts")) return { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" };
    if (request.context.messages.length === 1) tasks.push(task);
    const does = request.context.messages.length === 1 && !task.includes("was run, to see what comes of it") ? { name: "write", args: { path: "program.ts", content: ASKS(2) } } : { name: "finish", args: { summary: "it is as it should be" } };
    return { role: "assistant", content: [{ type: "toolCall", id: `call-${Math.random()}`, name: does.name, arguments: does.args }], stopReason: "toolUse", model: "p/m", usage: { input: 500, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.5 } } };
  };
  assert.deepEqual(await it.update(), { version: 1 });
  assert.equal(it.program(), ASKS(2));
  assert.equal(tasks.length, 2);
  assert.match(tasks[0], /^Rewrite program\.ts, in the current directory: a TypeScript program for the trama runtime\. What is asked of the new version:\n\nUse less\.\n\nThe directory is a copy/);
  const told = [
    "Use less.",
    "What you wrote for this was run, to see what comes of it: 1 run of each of these — and as many of the program it was written from.",
    ["The program it was written from:", '- started with {"word":"a"}: 1 of 1 run done; a run used $0.5000, 500 tokens in 1 request to its model.', '- started with {"word":"b"}: 1 of 1 run done; a run used $0.5000, 500 tokens in 1 request to its model.'].join("\n"),
    [`What you wrote — kept at ${it.keptAt(1)}:`, '- started with {"word":"a"}: 1 of 1 run done; a run used $1.0000, 1000 tokens in 2 requests to its model.', '- started with {"word":"b"}: 1 of 1 run done; a run used $1.0000, 1000 tokens in 2 requests to its model.',
      "A run of it used 2 times what a run of the program it was written from did."].join("\n"),
    CHOOSE(it),
  ].join("\n\n");
  assert.ok(tasks[1].startsWith(`Rewrite program.ts, in the current directory: a TypeScript program for the trama runtime. What is asked of the new version:\n\n${told}\n\nThe directory is a copy`), tasks[1]);
  // Whose runs: the harness's twice, for the writer's two — and all of them this writer's, for the update: three
  // requests of the harness (it wrote, it was done; it was done), two of the program it was written from, four of what was written.
  assert.deepEqual([it.lines("coding-harness").length, it.lines("write-by-harness").length, it.lines("words").length], [2, 2, 0]);
  assert.deepEqual(it.lines("write-by-trial").map((line) => [line.for, line.status, line.used.calls]), [["update", "done", 9]]);
});

test("in the loop (examples/improve-by-check): a version its writer saw run dearer is written again before the loop has it judged — and the loop judges, and keeps, the one that was handed over", async (t) => {
  // The program asks three times. Its writer first writes one that asks five; told what a run of that used, one that
  // asks twice; and leaves that as it is. (It is run on the input the loop may show: the one held back decides.)
  const it = scene(t, "5,2,=", { inputs: [A], tries: 2 }, ASKS(1), ASKS(3));
  cpSync(join(REPO_ROOT, "examples", "improve-by-check"), it.at("improve"), { recursive: true });
  const { result } = await it.inHome(() => runProgram({
    projectDir: it.at("improve"), label: "improve", timeout: 120_000,
    args: { project: "words", check: "judge", inputs: [A], heldBack: [B], by: "score", ask: "Use less.", write: "write-by-trial" },
  }));
  assert.deepEqual([result.kept, result.from, result.to, result.before, result.after], [true, 1, 2, { ok: 1, of: 1, score: 7 }, { ok: 1, of: 1, score: 8 }], JSON.stringify(result));
  assert.equal(it.program(), ASKS(2));
  const asked = it.seen();
  assert.deepEqual(asked.map((one) => [one.program, one.kept]), [[ASKS(3), false], [ASKS(5), false], [ASKS(2), false]]);
  // (What the loop asks is what this writer hands on, as it is: here, what is wanted in words — no run was found wanting.)
  assert.equal(asked[0].prompt, "Use less.");
  assert.ok(asked[1].prompt.startsWith(asked[0].prompt) && asked[1].prompt.includes("A run of it used 1.67 times what a run of the program it was written from did.") && asked[1].prompt.endsWith(AGAIN), asked[1].prompt);
  assert.ok(asked[2].prompt.includes("A run of it used 0.67 times what a run of the program it was written from did.") && asked[2].prompt.endsWith(CHOOSE(it)), asked[2].prompt);
  // The project's runs are the loop's: two of the program, two of the version — none is one the writer had made.
  assert.deepEqual(it.lines("words").map((line) => line.version), [1, 1, 2, 2]);
  assert.deepEqual(it.lines("write-by-trial").map((line) => [line.for, line.status]), [["update", "done"]]);
});

test("in the loop, a writer that puts back the program it was written from has the round end with no update, and nothing judged but the program as it is", async (t) => {
  const it = scene(t, "5,o", { inputs: [A], tries: 2 }, ASKS(1), ASKS(3));
  cpSync(join(REPO_ROOT, "examples", "improve-by-check"), it.at("improve"), { recursive: true });
  const { result } = await it.inHome(() => runProgram({
    projectDir: it.at("improve"), label: "improve", timeout: 120_000,
    args: { project: "words", check: "judge", inputs: [A], heldBack: [B], by: "score", ask: "Use less.", write: "write-by-trial" },
  }));
  assert.deepEqual([result.kept, result.from, result.to, result.before], [false, 1, undefined, { ok: 1, of: 1, score: 7 }], JSON.stringify(result));
  assert.match(result.why, /^No update came of the asking: .*It was said that there is none to be written: Of what was written for this, and run — 1 version — none is the better, by its writer/s);
  assert.equal(it.program(), ASKS(3));
  // (The project's runs are the loop's two, of the program as it is: no version was put on record, and none run by its number.)
  assert.deepEqual(it.lines("words").map((line) => line.version), [1, 1]);
});

test("the writer type-checks against the API a program has, as it is written", (t) => {
  const dir = makeTempDir("trama-types-");
  t.after(() => cleanupTempDir(dir));
  cpSync(TRIAL, dir, { recursive: true });
  mkdirSync(join(dir, "node_modules", "@trama-dev"), { recursive: true });
  symlinkSync(join(REPO_ROOT, "packages", "runtime"), join(dir, "node_modules", "@trama-dev", "runtime"));
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
    compilerOptions: { noEmit: true, strict: true, target: "es2022", module: "nodenext", moduleResolution: "nodenext", skipLibCheck: true, types: ["node"], typeRoots: [join(REPO_ROOT, "node_modules", "@types")] },
    files: ["program.ts"],
  }));
  try {
    execFileSync(process.execPath, [join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", dir], { encoding: "utf-8", stdio: "pipe" });
  } catch (err) {
    assert.fail(`the writer does not type-check:\n${err.stdout}${err.stderr}`);
  }
});
