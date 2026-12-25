import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { REPO_ROOT, cleanupTempDir, createProjectFixture, makeTempDir, readJson, runNodeCommand, writeJson, writeText } from "./helpers.mjs";

// What stands where a command says nothing — who writes, who fixes, which model, what a run may use; and of a
// project: who checks its runs, its model, its own arguments — is said from the command line: trama config. (It was
// said by editing JSON, which is what both first users did.) And a run names who fixes it: --fix-with.

const CLI_ENTRY = join(REPO_ROOT, "packages", "cli", "dist", "index.js");
const GOOD = (n) => `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ n: ${n} });\n`;

function home(t) {
  const fakeHome = makeTempDir("trama-config-home-");
  t.after(() => cleanupTempDir(fakeHome));
  const at = (name) => join(fakeHome, ".trama", "projects", name);
  const trama = (...args) => runNodeCommand([CLI_ENTRY, ...args], { cwd: REPO_ROOT, env: { ...process.env, HOME: fakeHome } });
  const FILE = join(fakeHome, ".trama", "config.json");
  return { fakeHome, at, trama, FILE, file: () => (existsSync(FILE) ? readJson(FILE) : undefined) };
}

test("trama config: the user's configuration is shown as it holds, and a thing of it is set, or taken out, from the command line — held to what the configuration is held to, and written only where it holds", async (t) => {
  const it = home(t);
  // With nothing said, all of it: what a fresh home has.
  const all = await it.trama("config");
  assert.deepEqual([all.exitCode, all.stderr], [0, ""]);
  assert.deepEqual(JSON.parse(all.stdout), { provider: "anthropic", model: "claude-opus-5-5", maxRepairAttempts: 3, defaultTimeout: 300000, journalRuns: 20, agentChanges: "keep" });
  assert.equal(it.file(), undefined, "looking writes nothing");

  // Who fixes: a project, which is to be there.
  const nobody = await it.trama("config", "repairWith", "nobody");
  assert.equal(nobody.exitCode, 1);
  assert.match(nobody.stderr, /repairWith names no project: there is none at .*\/\.trama\/projects\/nobody/);
  assert.equal(it.file(), undefined);
  createProjectFixture(it.at("mender"), { programSource: GOOD(0) });
  const set = await it.trama("config", "repairWith", "mender");
  assert.deepEqual([set.exitCode, set.stderr, it.file()], [0, "", { repairWith: "mender" }]);
  assert.equal((await it.trama("config", "repairWith")).stdout, "mender\n");
  assert.equal(JSON.parse((await it.trama("config")).stdout).repairWith, "mender");
  // A number is a number; what is none is refused, and nothing is written.
  await it.trama("config", "maxRepairAttempts", "1");
  assert.deepEqual(it.file(), { repairWith: "mender", maxRepairAttempts: 1 });
  for (const [key, value, why] of [
    ["maxRepairAttempts", "many", /"maxRepairAttempts" is a number, and "many" is none\./],
    ["maxRepairAttempts", "1.5", /Invalid config: "maxRepairAttempts" must be a non-negative integer \(got 1\.5\)/],
    ["agentChanges", "some", /Invalid config: "agentChanges" must be "keep" or "discard"/],
    ["colour", "blue", /The configuration has no "colour": it holds provider, model, maxRepairAttempts, defaultTimeout, journalRuns, agentChanges, repairWith, updateWith, createWith, agents, budget\./],
    ["model.name", "x", /"model\.name" names nothing the configuration holds: a part is named of agents \(agents\.<name>\) and of budget \(budget\.cost, budget\.tokens, budget\.calls\) alone\./],
    ["agents.claude", "npx an-adapter", /"agents\.claude" is written as JSON, and this is none: /],
    ["budget.cost", "-1", /Invalid config: /],
  ]) {
    const refused = await it.trama("config", key, value);
    assert.equal(refused.exitCode, 1, key);
    assert.match(refused.stderr, why, key);
    assert.deepEqual(it.file(), { repairWith: "mender", maxRepairAttempts: 1 }, key);
  }
  // A part of a budget, and an agent from outside by its name — as JSON.
  await it.trama("config", "budget.cost", "2.5");
  await it.trama("config", "agents.claude", '{"command":"npx","args":["-y","an-adapter"]}');
  await it.trama("config", "model", "another-model");
  assert.deepEqual(it.file(), { repairWith: "mender", maxRepairAttempts: 1, budget: { cost: 2.5 }, agents: { claude: { command: "npx", args: ["-y", "an-adapter"] } }, model: "another-model" });
  assert.equal((await it.trama("config", "budget.cost")).stdout, "2.5\n");
  // Taken out: the thing, or the part — and with its last part the whole.
  for (const key of ["repairWith", "budget.cost", "maxRepairAttempts"]) assert.equal((await it.trama("config", key, "--unset")).exitCode, 0, key);
  assert.deepEqual(it.file(), { agents: { claude: { command: "npx", args: ["-y", "an-adapter"] } }, model: "another-model" });
  assert.equal((await it.trama("config", "repairWith")).stdout, "");
  // Prototype properties are not configuration keys.
  for (const key of ["toString", "constructor", "__proto__", "agents.toString"]) {
    const proto = await it.trama("config", key);
    assert.deepEqual([proto.exitCode, proto.stdout, proto.stderr], [0, "", ""], key);
  }
  const both = await it.trama("config", "model", "x", "--unset");
  assert.equal(both.exitCode, 1);
  assert.match(both.stderr, /--unset takes a thing out: it is given no value\./);
  // What else the file had is kept as it was; a file that is no configuration is said to be none, and is left.
  writeJson(it.FILE, { model: "m", note: "of the user's own" });
  await it.trama("config", "journalRuns", "5");
  assert.deepEqual(it.file(), { model: "m", note: "of the user's own", journalRuns: 5 });
  writeText(it.FILE, "{ not json");
  const broken = await it.trama("config", "journalRuns", "6");
  assert.equal(broken.exitCode, 1);
  assert.match(broken.stderr, /Malformed config at /);
  assert.equal(readFileSync(it.FILE, "utf-8"), "{ not json");
});

test("trama config --project: who checks a project's runs, its model and its own arguments are set from the command line — an argument held to what the project says it takes", async (t) => {
  const it = home(t);
  createProjectFixture(it.at("sum"), { programSource: `import { ctx } from "@trama-dev/runtime";
const { a = 0, b = 0 } = ctx.input.args as { a?: number; b?: number };
await ctx.done({ sum: a + b });
` });
  const META = { description: "Adds two numbers.", parameters: { "a?": "number", "b?": "number" }, returns: { sum: "number" }, input: { prompt: "p", args: {} } };
  writeJson(join(it.at("sum"), "meta.json"), META);
  createProjectFixture(it.at("judge"), { programSource: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ ok: false, notes: "never good enough" });\n` });
  const meta = () => readJson(join(it.at("sum"), "meta.json"));
  const shown = await it.trama("config", "--project", "sum");
  assert.deepEqual([shown.exitCode, JSON.parse(shown.stdout)], [0, { args: {} }]);

  // An argument of its own: read as what the project says it takes, and what a run has where the run gives none.
  assert.equal((await it.trama("config", "--project", "sum", "args.a", "2")).exitCode, 0);
  assert.deepEqual(meta(), { ...META, input: { prompt: "p", args: { a: 2 } } });
  assert.deepEqual(JSON.parse((await it.trama("run", "sum", "--arg", "b=3", "--json")).stdout).result, { sum: 5 });
  for (const [key, value, why] of [
    ["args.a", "two", /The arguments do not fit what .*sum takes/],
    ["args.c", "1", /sum does not take "c": it takes a, b\./],
    ["args", "1", /"args" names nothing of a project's that is set here: checkWith, validateWith, model, provider, budget \(budget\.<cap>\), and an argument of its own \(args\.<name>\)\./],
    ["checkWith", "nobody", /checkWith names no project: there is none at /],
    ["checkWith", "sum", /A project is not asked to check itself/],
    ["model", "", /"model" must be a non-empty string/],
  ]) {
    const refused = await it.trama("config", "--project", "sum", key, value);
    assert.equal(refused.exitCode, 1, key);
    assert.match(refused.stderr, why, key);
    assert.deepEqual(meta(), { ...META, input: { prompt: "p", args: { a: 2 } } }, key);
  }
  // Who checks its runs, from then on: a run that names nobody is checked by it.
  assert.equal((await it.trama("config", "--project", "sum", "checkWith", "judge")).exitCode, 0);
  assert.equal(meta().checkWith, "judge");
  const ran = await it.trama("run", "sum", "--json");
  assert.deepEqual([ran.exitCode, JSON.parse(ran.stdout).check.ok, JSON.parse(ran.stdout).check.notes], [1, false, "never good enough"]);
  await it.trama("config", "--project", "sum", "model", "its-own-model");
  assert.deepEqual(JSON.parse((await it.trama("config", "--project", "sum")).stdout), { checkWith: "judge", model: "its-own-model", args: { a: 2 } });
  assert.equal((await it.trama("config", "--project", "sum", "args.a")).stdout, "2\n");
  assert.equal((await it.trama("config", "--project", "sum", "args.toString")).stdout, "");
  // Taken out again: the project is as it was.
  for (const key of ["checkWith", "model", "args.a"]) assert.equal((await it.trama("config", "--project", "sum", key, "--unset")).exitCode, 0, key);
  assert.deepEqual(meta(), META);
  // Of a project that says nothing of what it takes, an argument is the text it was given.
  await it.trama("config", "--project", "judge", "args.strict", "yes");
  assert.deepEqual(readJson(join(it.at("judge"), "meta.json")).input.args, { strict: "yes" });
  const none = await it.trama("config", "--project", "nobody");
  assert.equal(none.exitCode, 1);
  assert.match(none.stderr, /Project "nobody" not found/);
});

test("trama run --fix-with: a run names the project that is asked for a fix, where its program fails", async (t) => {
  const it = home(t);
  createProjectFixture(it.at("fails"), { programSource: `throw new Error("it breaks");\n` });
  createProjectFixture(it.at("mender"), { programSource: `import { ctx } from "@trama-dev/runtime";
const { program } = ctx.input.args as { program?: string };
await ctx.done(program === undefined ? { nothing: "to fix" } : { program: ${JSON.stringify(GOOD(7))} });
` });
  const ran = await it.trama("run", "fails", "--fix-with", "mender", "--json");
  assert.deepEqual([ran.exitCode, JSON.parse(ran.stdout)], [0, { status: "done", result: { n: 7 } }]);
  assert.equal(readFileSync(join(it.at("fails"), "program.ts"), "utf-8"), GOOD(7));
  assert.equal(existsSync(it.at("program-fixer")), false, "nobody else was looked for");
  const nobody = await it.trama("run", "fails", "--fix-with", "nobody");
  assert.equal(nobody.exitCode, 1);
  assert.match(nobody.stderr, /repairWith names no project: there is none at /);
});

test("a part named __proto__ is a name like any: of a budget it is no cap, and is said to be none — it is not taken and dropped", async (t) => {
  const { REPO_ROOT: ROOT, cleanupTempDir: cleanup, makeTempDir: make, runNodeCommand: node } = await import("./helpers.mjs");
  const { existsSync: there } = await import("node:fs");
  const { join: at } = await import("node:path");
  const home = make("trama-config-home-");
  t.after(() => cleanup(home));
  const set = await node([at(ROOT, "packages", "cli", "dist", "index.js"), "config", "budget.__proto__", "5"], { cwd: ROOT, env: { ...process.env, HOME: home, TRAMA_RUNNER: undefined } });
  assert.deepEqual([set.exitCode, set.stdout], [1, ""]);
  assert.match(set.stderr, /"budget" has no cap "__proto__"/);
  assert.equal(there(at(home, ".trama", "config.json")), false);
});

test("the configuration is set by one at a time: several that set a part of it at once all have their part in it — and one that finds another at it waits, says so where it waited in vain, and takes over from one long gone", async (t) => {
  const { utimesSync, writeFileSync: write } = await import("node:fs");
  const it = home(t);
  const names = Array.from({ length: 8 }, (_, n) => `a${n}`);
  const set = await Promise.all(names.map((name) => it.trama("config", `agents.${name}`, '{"command":"npx","args":["-y","an-adapter"]}')));
  assert.deepEqual(set.map((one) => [one.exitCode, one.stderr]), names.map(() => [0, ""]));
  assert.deepEqual(Object.keys(it.file().agents).sort(), names);
  assert.equal(existsSync(`${it.FILE}.claim`), false);
  // Another is at it, as far as anyone can tell: waited for, and then said — nothing is written.
  write(`${it.FILE}.claim`, "");
  const waited = await it.trama("config", "maxRepairAttempts", "1");
  assert.deepEqual([waited.exitCode, waited.stdout, it.file().maxRepairAttempts], [1, "", undefined]);
  assert.match(waited.stderr, /The configuration is being set by another trama: nothing was set\. \(What says so is .*config\.json\.claim — left by one that died, it is taken over after a minute\.\)/);
  // (And one long gone is no longer in the way.)
  const longAgo = new Date(Date.now() - 10 * 60_000);
  utimesSync(`${it.FILE}.claim`, longAgo, longAgo);
  assert.equal((await it.trama("config", "maxRepairAttempts", "1")).exitCode, 0);
  assert.deepEqual([it.file().maxRepairAttempts, existsSync(`${it.FILE}.claim`)], [1, false]);
});

test("what is said of a thing in a configuration, or of a project, that is not what it is to be says what it is: not [object Object]", async (t) => {
  const it = home(t);
  for (const [key, value, shown] of [["maxRepairAttempts", {}, "{}"], ["defaultTimeout", [1, 2], "[1,2]"], ["journalRuns", { a: 1 }, '{"a":1}']]) {
    writeJson(it.FILE, { [key]: value });
    const said = await it.trama("config");
    assert.equal(said.exitCode, 1, key);
    assert.ok(said.stderr.includes(`"${key}" must be `) && said.stderr.includes(`(got ${shown})`), said.stderr);
  }
  writeJson(it.FILE, {});
  // A project whose meta.json says what it was made with in no text: listed by its name, with nothing for that.
  createProjectFixture(it.at("odd"), { programSource: GOOD(1) });
  writeJson(join(it.at("odd"), "meta.json"), { ...readJson(join(it.at("odd"), "meta.json")), input: { prompt: { text: "x" }, args: {} } });
  const listed = await it.trama("list");
  assert.equal(listed.exitCode, 0, listed.stderr);
  assert.match(listed.stdout, /^  odd    \d{4}-/m);
  assert.doesNotMatch(listed.stdout, /object Object/);
});

test("a project's own arguments are set one at a time, each held to what the project takes — and not to the project's having all it requires, which a run gives it; and by one at a time, as the configuration is", async (t) => {
  const it = home(t);
  createProjectFixture(it.at("loop"), { programSource: GOOD(1) });
  writeJson(join(it.at("loop"), "meta.json"), { ...readJson(join(it.at("loop"), "meta.json")), parameters: { project: "string", check: "string", "runs?": "number" } });
  const own = () => readJson(join(it.at("loop"), "meta.json")).input.args;
  // Two it requires, and has neither: the first is set though the second is missing still.
  for (const [arg, value] of [["project", "words"], ["check", "judge"], ["runs", "3"]]) {
    const set = await it.trama("config", "--project", "loop", `args.${arg}`, value);
    assert.deepEqual([set.exitCode, set.stderr], [0, ""], arg);
  }
  assert.deepEqual(own(), { project: "words", check: "judge", runs: 3 });
  // (Held all the same: what is no number where a number is taken, and what the project does not take.)
  assert.match((await it.trama("config", "--project", "loop", "args.runs", "many")).stderr, /The arguments do not fit what .* takes — runs: /);
  assert.match((await it.trama("config", "--project", "loop", "args.other", "x")).stderr, /loop does not take "other": it takes project, check, runs\./);
  assert.deepEqual(own(), { project: "words", check: "judge", runs: 3 });
  // And by one at a time: several that set an argument each at once all have theirs in it.
  createProjectFixture(it.at("plain"), { programSource: GOOD(1) });
  const names = Array.from({ length: 8 }, (_, n) => `a${n}`);
  const set = await Promise.all(names.map((name) => it.trama("config", "--project", "plain", `args.${name}`, "v")));
  assert.deepEqual(set.map((one) => [one.exitCode, one.stderr]), names.map(() => [0, ""]));
  assert.deepEqual(Object.keys(readJson(join(it.at("plain"), "meta.json")).input.args).sort(), names);
  // (Another is at it, as far as anyone can tell: waited for, and said — nothing is set.)
  const { writeFileSync: write } = await import("node:fs");
  write(join(it.at("plain"), "history", ".set"), "");
  const waited = await it.trama("config", "--project", "plain", "args.late", "v");
  assert.equal(waited.exitCode, 1);
  assert.match(waited.stderr, /Something of plain is being set by another trama: nothing was set\./);
  assert.equal("late" in readJson(join(it.at("plain"), "meta.json")).input.args, false);
});

test("an argument of a project's own named __proto__ is a name like any: set where the project takes whatever it is given, refused where it says what it takes — and what is refused leaves nothing in the project", async (t) => {
  const { readdirSync } = await import("node:fs");
  const it = home(t);
  // (Projects nothing was run of yet: there is no history in them, nor a place for one.)
  createProjectFixture(it.at("plain"), { programSource: GOOD(1), scaffold: false });
  createProjectFixture(it.at("held"), { programSource: GOOD(1), scaffold: false });
  writeJson(join(it.at("held"), "meta.json"), { ...readJson(join(it.at("held"), "meta.json")), parameters: { "n?": "number" } });
  const was = { plain: readdirSync(it.at("plain")).sort(), held: readdirSync(it.at("held")).sort() };
  assert.deepEqual([was.plain.includes("history"), was.held.includes("history")], [false, false]);
  for (const [name, key, value, why] of [
    ["plain", "nothing", "x", /"nothing" names nothing of a project's that is set here/],
    ["plain", "args.", "x", /names nothing of a project's that is set here/],
    ["held", "args.n", "many", /The arguments do not fit what .* takes — n: /],
    ["held", "args.other", "x", /held does not take "other": it takes n\./],
    ["held", "args.__proto__", "bar", /held does not take "__proto__": it takes n\./],
  ]) {
    const refused = await it.trama("config", "--project", name, key, value);
    assert.equal(refused.exitCode, 1, key);
    assert.match(refused.stderr, why, key);
    assert.deepEqual(readdirSync(it.at(name)).sort(), was[name], key);
  }
  const set = await it.trama("config", "--project", "plain", "args.__proto__", "bar");
  assert.deepEqual([set.exitCode, set.stderr], [0, ""]);
  const own = readJson(join(it.at("plain"), "meta.json")).input.args;
  assert.deepEqual([Object.keys(own), Object.getOwnPropertyDescriptor(own, "__proto__")?.value], [["__proto__"], "bar"]);
  assert.equal((await it.trama("config", "--project", "plain", "args.__proto__", "--unset")).exitCode, 0);
  assert.deepEqual(Object.keys(readJson(join(it.at("plain"), "meta.json")).input.args), []);
});

test("a role named by a path is held by where that is — not as it was written, from wherever trama was run then; and null, of a thing that is written as JSON, is the thing taken out", async (t) => {
  const { relative } = await import("node:path");
  const it = home(t);
  const dir = join(it.fakeHome, "elsewhere", "mender");
  createProjectFixture(dir, { programSource: GOOD(0) });
  // (Run in the repository: the path is said from there.)
  const set = await it.trama("config", "repairWith", relative(REPO_ROOT, dir));
  assert.deepEqual([set.exitCode, set.stderr, it.file()], [0, "", { repairWith: dir }]);
  // (By the user's home, it is the same from anywhere: as it was written.)
  assert.equal((await it.trama("config", "repairWith", "~/elsewhere/mender")).exitCode, 0);
  assert.deepEqual(it.file(), { repairWith: "~/elsewhere/mender" });
  // (And a name that only begins with "~" is no word for the user's home: it is a path like any, said from where trama is run, and held by where that is.)
  const { mkdirSync: make, realpathSync: real } = await import("node:fs");
  const from = join(it.fakeHome, "from-here");
  make(from);
  createProjectFixture(join(from, "~mender"), { programSource: GOOD(0) });
  const odd = await runNodeCommand([CLI_ENTRY, "config", "repairWith", "~mender"], { cwd: from, env: { ...process.env, HOME: it.fakeHome } });
  assert.deepEqual([odd.exitCode, odd.stderr, it.file()], [0, "", { repairWith: join(real(from), "~mender") }]);
  await it.trama("config", "budget.cost", "2");
  assert.deepEqual(it.file().budget, { cost: 2 });
  const none = await it.trama("config", "budget", "null");
  assert.deepEqual([none.exitCode, none.stderr, "budget" in it.file()], [0, "", false]);
});
