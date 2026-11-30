import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, writeFileSync, symlinkSync, statSync, rmSync } from "fs";
import { basename, join } from "path";
import { tmpdir } from "os";
import { execFileSync } from "child_process";
import { createServer } from "net";
import { llm } from "./fake-llm.mjs";
import { installValidatedProgram, runProgram, RUNTIME_TYPES, validateProgram } from "../packages/runtime/dist/runner.js";
import { createBackend } from "../packages/runtime/dist/runner-backend.js";
import { ensureProjectScaffold, loadConfig, loadState } from "../packages/runtime/dist/project.js";
import { copyToHistory } from "../packages/runtime/dist/history.js";
import { printJournals } from "../packages/runtime/dist/journal-view.js";
import { createTools } from "../packages/runtime/dist/tools.js";
import { openJournal } from "../packages/runtime/dist/journal.js";
import {
  REPO_ROOT, captureConsole, cleanupTempDir, createProjectFixture, isAlive, makeTempDir, pidIn, readJson, startRunnerProcess, waitFor,
  withEnv, writeJson, writeText,
} from "./helpers.mjs";

// The copies a run makes are looked for in the temp directory (copiesInTemp). It is one of this file's own: what
// another process makes meanwhile — a test file run beside this one, a run of trama's on the same machine — is made
// elsewhere, and is not taken for a copy this file left behind.
const ownTemp = mkdtempSync(join(tmpdir(), "trama-runner-temp-"));
process.env.TMPDIR = ownTemp;
test.after(() => cleanupTempDir(ownTemp));

test("loadState returns an empty object when state.json is missing", (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  assert.deepEqual(loadState(projectDir), {});
});

test("loadState parses valid JSON state", (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { state: { counter: 2 } });

  assert.deepEqual(loadState(projectDir), { counter: 2 });
});

test("loadState throws a clear error for corrupt JSON", (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { state: "{broken json" });

  assert.throws(
    () => loadState(projectDir),
    /Corrupt state\.json .*cannot safely continue/,
  );
});

test("copyToHistory continues numbering correctly past 9999", (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir);

  writeFileSync(join(projectDir, "history", "9999.ts"), "// old");
  writeFileSync(join(projectDir, "history", "10000.ts"), "// newer");
  writeFileSync(join(projectDir, "program.ts"), "// latest");

  copyToHistory(projectDir, "update", "prompt");

  assert.equal(existsSync(join(projectDir, "history", "10001.ts")), true);

  const entries = readFileSync(join(projectDir, "history", "index.jsonl"), "utf-8")
    .trim()
    .split("\n")
    .map(line => JSON.parse(line));
  assert.equal(entries.at(-1).version, 10001);
  assert.equal(entries.at(-1).reason, "update");
});

test("copyToHistory creates 0001.ts as the first entry when history is empty", (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir);
  writeFileSync(join(projectDir, "program.ts"), "// first");

  copyToHistory(projectDir, "create");

  assert.equal(existsSync(join(projectDir, "history", "0001.ts")), true);
  assert.equal(readFileSync(join(projectDir, "history", "0001.ts"), "utf-8"), "// first");

  const entries = readFileSync(join(projectDir, "history", "index.jsonl"), "utf-8")
    .trim().split("\n").map(l => JSON.parse(l));
  assert.equal(entries.at(-1).version, 1);
  assert.equal(entries.at(-1).reason, "create");
  // "create" without detail should not have error or prompt keys
  assert.equal("error" in entries.at(-1), false);
  assert.equal("prompt" in entries.at(-1), false);
});

test("versions recorded by several at once are all on record, each under a number of its own", async (t) => {
  const projectDir = makeTempDir("trama-history-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { programSource: "A PROGRAM" });
  // Runs of one project, each recording versions of it: the number one of them read as the next may be another's by the time it takes it.
  const records = `import { copyToHistory } from ${JSON.stringify(new URL("../packages/runtime/dist/history.js", import.meta.url).href)};
for (let n = 0; n < 60; n += 1) copyToHistory(process.argv[1], "update", "by " + process.pid);`;
  const { spawn } = await import("child_process");
  const ended = await Promise.all([1, 2, 3, 4].map(() => new Promise((resolve) => {
    let said = "";
    const child = spawn(process.execPath, ["--input-type=module", "-e", records, projectDir], { stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.on("data", (chunk) => { said += chunk; });
    child.once("exit", (code) => resolve({ code, said: said.split("\n").find((line) => /Error/.test(line)) ?? "" }));
  })));
  assert.deepEqual(ended, [1, 2, 3, 4].map(() => ({ code: 0, said: "" })));
  const files = readdirSync(join(projectDir, "history")).filter((name) => name.endsWith(".ts")).sort();
  assert.equal(files.length, 240);
  const index = readFileSync(join(projectDir, "history", "index.jsonl"), "utf-8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(index.map((entry) => entry.version).sort((a, b) => a - b), Array.from({ length: 240 }, (_, at) => at + 1));
});

test("copyToHistory records error detail for repair entries", (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir);
  writeFileSync(join(projectDir, "program.ts"), "// repaired");

  copyToHistory(projectDir, "repair", "something broke");

  const entries = readFileSync(join(projectDir, "history", "index.jsonl"), "utf-8")
    .trim().split("\n").map(l => JSON.parse(l));
  assert.equal(entries.at(-1).reason, "repair");
  assert.equal(entries.at(-1).error, "something broke");
});

test("runProgram scaffolds and executes a minimal shared project", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { scaffold: false });

  await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 30_000 });

  assert.equal(readFileSync(join(projectDir, "output.txt"), "utf-8"), "ran");
  assert.deepEqual(readJson(join(projectDir, "package.json")), { type: "module" });
  assert.equal(existsSync(join(projectDir, ".gitignore")), true);
  assert.equal(existsSync(join(projectDir, "logs", "latest.jsonl")), true);
  assert.equal(existsSync(join(projectDir, "history")), true);

  const state = readJson(join(projectDir, "state.json"));
  assert.deepEqual(state, { status: "ok" });

  const logs = readFileSync(join(projectDir, "logs", "latest.jsonl"), "utf-8")
    .trim()
    .split("\n")
    .map(line => JSON.parse(line));
  assert.deepEqual(logs.map(entry => entry.message), ["ran", "done"]);
});

test("runProgram rejects missing projects before execution", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  await assert.rejects(
    async () => runProgram({ projectDir: join(projectDir, "missing"), maxRepairAttempts: 0 }),
    /Project not found/,
  );
});

test("runProgram refuses to overwrite a real project-local runtime directory", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { scaffold: false });
  mkdirSync(join(projectDir, "node_modules", "@trama-dev", "runtime"), { recursive: true });
  writeFileSync(join(projectDir, "node_modules", "@trama-dev", "runtime", "marker.txt"), "user-owned");

  await assert.rejects(
    async () => runProgram({ projectDir, maxRepairAttempts: 0, timeout: 30_000 }),
    /exists and is not a symlink/,
  );
  assert.equal(existsSync(join(projectDir, "node_modules", "@trama-dev", "runtime", "marker.txt")), true);
});

test("runProgram stops immediately on corrupt state", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { scaffold: false, state: "{broken json" });

  await assert.rejects(
    async () => runProgram({ projectDir, maxRepairAttempts: 0, timeout: 30_000 }),
    /Corrupt state\.json/,
  );
});

test("runProgram wall-clock timeout kills the child during tools.shell", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { tools } from "@trama-dev/runtime";
await tools.shell("sleep 60");`,
  });

  const start = Date.now();
  const result = await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 1_500 });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /timeout/i);
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 5_000, `Expected <5s, got ${elapsed}ms`);
});

test("runProgram includes buffered stdout in failure errors", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `console.log("stdout-hint");
throw new Error("boom");`,
  });

  const result = await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 30_000 });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /stdout: stdout-hint[\s\S]*stderr: .*boom/s);
});

test("runProgram records successful repairs in history and logs the repair attempt", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: 'throw new Error("boom");',
  });

  const fixedProgram = `import { ctx, tools } from "@trama-dev/runtime";
await tools.write("repaired.txt", "ok");
await ctx.done();
`;

  const originalRepair = llm.repair;
  llm.repair = async function repair(prompt) {
    assert.match(prompt, /Error:\n[\s\S]*boom/, "the fix request carries the failure");
    // A model rarely returns the program alone, whatever it was told.
    return "Here is the fixed program:\n\n```typescript\n" + fixedProgram + "```\n";
  };

  try {
    await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 30_000 });
  } finally {
    llm.repair = originalRepair;
  }

  // What is installed is the program in the reply, without the wrapping around it.
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), fixedProgram.trim());
  // (The program as it failed is the version before it: it was put on record when it was run.)
  assert.equal(readFileSync(join(projectDir, "history", "0001.ts"), "utf-8"), 'throw new Error("boom");');
  assert.equal(readFileSync(join(projectDir, "history", "0002.ts"), "utf-8"), fixedProgram.trim());
  // The fix is tried on a copy of the project; what it wrote is merged back because it worked.
  assert.equal(readFileSync(join(projectDir, "repaired.txt"), "utf-8"), "ok");

  const history = readFileSync(join(projectDir, "history", "index.jsonl"), "utf-8")
    .trim()
    .split("\n")
    .map(line => JSON.parse(line));
  assert.equal(history.at(-1).reason, "repair");
  assert.match(history.at(-1).error, /boom/);

  const logs = readFileSync(join(projectDir, "logs", "latest.jsonl"), "utf-8")
    .trim()
    .split("\n")
    .map(line => JSON.parse(line));
  assert.equal(logs.some(entry => entry.message === "Repair attempt 1/1"), true);
  assert.equal(logs.some(entry => entry.message === "done"), true);
});

test("runProgram surfaces repair failures after retries are exhausted", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: 'throw new Error("boom");',
  });

  const originalRepair = llm.repair;
  llm.repair = async function repair() {
    throw new Error("repair blew up");
  };

  try {
    const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 30_000 });
    assert.equal(result.status, "failed");
    // (Whoever was asked for the fix failed — the runtime's own fixer, whose agent could not be asked: said as its run said it.)
    assert.match(result.reason, /No fix came back: The project asked for the fix failed: [^]*repair blew up/);
  } finally {
    llm.repair = originalRepair;
  }
});

test("runProgram patches existing package.json that lacks type:module", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, {
    scaffold: false,
    packageJson: { name: "user-pkg", version: "2.0.0" },
  });

  await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 30_000 });

  const pkg = readJson(join(projectDir, "package.json"));
  assert.equal(pkg.type, "module");
  assert.equal(pkg.name, "user-pkg");
  assert.equal(pkg.version, "2.0.0");
});

test("runProgram rejects invalid timeout values passed via the public API", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { scaffold: false });

  await assert.rejects(
    async () => runProgram({ projectDir, maxRepairAttempts: 0, timeout: Number.NaN }),
    /Invalid timeout: NaN/,
  );
});

test("runProgram surfaces malformed config.json instead of silently using defaults", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  const fakeHome = makeTempDir("trama-home-");
  t.after(() => cleanupTempDir(projectDir));
  t.after(() => cleanupTempDir(fakeHome));
  createProjectFixture(projectDir, { scaffold: false });
  writeText(join(fakeHome, ".trama", "config.json"), "{bad json");

  await withEnv({ HOME: fakeHome }, async () => {
    await assert.rejects(
      async () => runProgram({ projectDir, maxRepairAttempts: 0, timeout: 30_000 }),
      /Malformed config/,
    );
  });
});

test("runProgram rejects invalid maxRepairAttempts values passed via the public API", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { scaffold: false });

  await assert.rejects(
    async () => runProgram({ projectDir, maxRepairAttempts: -1, timeout: 30_000 }),
    /Invalid maxRepairAttempts: -1/,
  );
  await assert.rejects(
    async () => runProgram({ projectDir, maxRepairAttempts: 1.5, timeout: 30_000 }),
    /Invalid maxRepairAttempts: 1.5/,
  );
});

test("runProgram refuses to overwrite a malformed package.json", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, {
    scaffold: false,
    packageJson: { type: "module" },
  });
  const malformed = "{\n  \"name\": \"demo\",\n";
  writeFileSync(join(projectDir, "package.json"), malformed);

  await assert.rejects(
    async () => runProgram({ projectDir, maxRepairAttempts: 0, timeout: 30_000 }),
    /Malformed package\.json .*will not overwrite it automatically/,
  );
  assert.equal(readFileSync(join(projectDir, "package.json"), "utf-8"), malformed);
});

test("runProgram appends missing trama exclusions to an existing .gitignore", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, {
    scaffold: false,
    packageJson: { type: "module" },
  });
  writeFileSync(join(projectDir, ".gitignore"), "README.md\n");

  await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 30_000 });

  const lines = readFileSync(join(projectDir, ".gitignore"), "utf-8").trim().split("\n");
  assert.equal(lines.includes("README.md"), true);
  assert.equal(lines.includes("node_modules/"), true);
  assert.equal(lines.includes("state.json"), true);
  assert.equal(lines.includes("logs/"), true);
  assert.equal(lines.includes("history/"), true);
});

test("runProgram replaces a stale symlink with the correct target", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { scaffold: false });

  // Create a stale symlink pointing to a nonexistent path
  const linkDir = join(projectDir, "node_modules", "@trama-dev");
  mkdirSync(linkDir, { recursive: true });
  symlinkSync("/tmp/nonexistent-old-trama", join(linkDir, "runtime"), "dir");

  await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 30_000 });
  assert.equal(readFileSync(join(projectDir, "output.txt"), "utf-8"), "ran");
});

test("runProgram rejects symlinked meta.json that points outside the project", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  const outsideDir = makeTempDir("trama-outside-");
  t.after(() => {
    cleanupTempDir(projectDir);
    cleanupTempDir(outsideDir);
  });
  createProjectFixture(projectDir, { scaffold: false });

  writeJson(join(outsideDir, "meta.json"), {
    input: { prompt: "outside prompt", args: {} },
    createdAt: "2026-03-28T00:00:00.000Z",
    piVersion: "0.63.1",
  });
  rmSync(join(projectDir, "meta.json"));
  symlinkSync(join(outsideDir, "meta.json"), join(projectDir, "meta.json"));

  await assert.rejects(
    async () => runProgram({ projectDir, maxRepairAttempts: 0, timeout: 30_000 }),
    /Path escapes project directory via symlink: meta\.json/,
  );
});

test("runProgram rejects symlinked program.ts that points outside the project", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  const outsideDir = makeTempDir("trama-outside-");
  t.after(() => {
    cleanupTempDir(projectDir);
    cleanupTempDir(outsideDir);
  });
  createProjectFixture(projectDir, { scaffold: false });

  const outsideProgram = `console.log("outside");`;
  writeText(join(outsideDir, "program.ts"), outsideProgram);
  rmSync(join(projectDir, "program.ts"));
  symlinkSync(join(outsideDir, "program.ts"), join(projectDir, "program.ts"));

  await assert.rejects(
    async () => runProgram({ projectDir, maxRepairAttempts: 0, timeout: 30_000 }),
    /Path escapes project directory via symlink: program\.ts/,
  );
  assert.equal(readFileSync(join(outsideDir, "program.ts"), "utf-8"), outsideProgram);
});

// --- Regression tests ---

test("loadState rejects non-object JSON values (string, array, null)", (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  for (const [label, content] of [["string", '"hello"'], ["array", "[1,2]"], ["null", "null"], ["number", "42"]]) {
    createProjectFixture(projectDir, { state: content });
    assert.throws(
      () => loadState(projectDir),
      /Corrupt state\.json/,
      `should reject ${label}`,
    );
  }
});

test("loadConfig rejects invalid field values", async (t) => {
  const fakeHome = makeTempDir("trama-home-");
  t.after(() => cleanupTempDir(fakeHome));

  const cases = [
    [{ defaultTimeout: 0 }, /defaultTimeout/],
    [{ defaultTimeout: -100 }, /defaultTimeout/],
    [{ provider: 123 }, /provider/],
    [{ model: "" }, /model/],
    [{ agentChanges: "some" }, /"agentChanges" must be "keep" or "discard" \(got "some"\)/],
    [{ agentChanges: true }, /"agentChanges" must be "keep" or "discard" \(got true\)/],
  ];

  for (const [override, pattern] of cases) {
    writeJson(join(fakeHome, ".trama", "config.json"), override);
    await withEnv({ HOME: fakeHome }, () => {
      assert.throws(() => loadConfig(), pattern, `should reject ${JSON.stringify(override)}`);
    });
  }
  // A field an earlier trama had and this one has not is passed over, whatever it holds: a configuration written for that one still loads.
  writeJson(join(fakeHome, ".trama", "config.json"), { defaultMaxIterations: -1, defaultTimeout: 1234 });
  assert.equal((await withEnv({ HOME: fakeHome }, () => loadConfig())).defaultTimeout, 1234);
});

test("runProgram does not trigger repair when program succeeds", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { scaffold: false });

  const originalRepair = llm.repair;
  let repairCalled = false;
  llm.repair = async function repair() {
    repairCalled = true;
    return 'throw new Error("repair should not run");';
  };

  try {
    await runProgram({ projectDir, maxRepairAttempts: 3, timeout: 30_000 });
    assert.equal(repairCalled, false, "repair should not be called when program succeeds");
    assert.equal(readFileSync(join(projectDir, "output.txt"), "utf-8"), "ran");
  } finally {
    llm.repair = originalRepair;
  }
});

test("runProgram throws immediately when repair LLM call fails (does not re-run broken program)", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { tools } from "@trama-dev/runtime";
let runCount = 0;
try {
  runCount = parseInt(await tools.read("run-count.txt"), 10) || 0;
} catch {
  // First run: file does not exist yet.
}
await tools.write("run-count.txt", String(runCount + 1));
throw new Error("boom");`,
  });

  const originalRepair = llm.repair;
  llm.repair = async function repair() {
    throw new Error("LLM unavailable");
  };

  try {
    const result = await runProgram({ projectDir, maxRepairAttempts: 3, timeout: 30_000 });
    assert.equal(result.status, "failed");
    assert.match(result.reason, /Failed after 1 repair attempt\(s\)/);
    assert.equal(readFileSync(join(projectDir, "run-count.txt"), "utf-8"), "1");
  } finally {
    llm.repair = originalRepair;
  }
});

test("runProgram only records repair history after the repaired program succeeds", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: 'throw new Error("original");',
  });

  const originalRepair = llm.repair;
  // First repair returns code that also fails, second repair returns working code
  let repairAttempt = 0;
  llm.repair = async function repair() {
    repairAttempt++;
    if (repairAttempt === 1) {
      return 'throw new Error("still broken");';
    }
    return `import { ctx } from "@trama-dev/runtime"; await ctx.done();`;
  };

  try {
    await runProgram({ projectDir, maxRepairAttempts: 3, timeout: 30_000 });
  } finally {
    llm.repair = originalRepair;
  }

  const history = readFileSync(join(projectDir, "history", "index.jsonl"), "utf-8")
    .trim()
    .split("\n")
    .map(line => JSON.parse(line));

  // Only the successful repair should be in history, not the failed one
  const repairEntries = history.filter(e => e.reason === "repair");
  assert.equal(repairEntries.length, 1, "only 1 verified repair should be recorded");
});

// --- Regression tests for consolidated bug fixes ---

test("runProgram restores original program.ts when all repair attempts produce broken code", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  const originalSource = 'throw new Error("original");';
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: originalSource,
  });

  const originalRepair = llm.repair;
  let attempts = 0;
  llm.repair = async function repair() {
    attempts += 1;
    return `throw new Error("still broken, attempt ${attempts}");`;
  };

  try {
    const result = await runProgram({ projectDir, maxRepairAttempts: 2, timeout: 30_000 });
    assert.equal(result.status, "failed");
    assert.match(result.reason, /Failed after 2 repair attempts/);
    assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), originalSource);
  } finally {
    llm.repair = originalRepair;
  }
});

test("runProgram does not run a repair that changes nothing or returns nothing", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  const originalSource = `import { appendFileSync } from "fs";
appendFileSync(${JSON.stringify(join(projectDir, "executions.txt"))}, "ran\\n");
throw new Error("original");`;
  createProjectFixture(projectDir, { scaffold: false, programSource: originalSource });

  const originalRepair = llm.repair;
  try {
    for (const [useless, expected] of [[originalSource, /returned the program unchanged/], ["  \n", /returned an empty program/]]) {
      llm.repair = async function repair() { return useless; };
      const result = await runProgram({ projectDir, maxRepairAttempts: 3, timeout: 30_000 });
      assert.equal(result.status, "failed");
      assert.match(result.reason, /Failed after 1 repair attempt\(s\)/);
      assert.match(result.reason, expected);
    }
    // Two runs of the original program, one per runProgram call — and no reruns of a "fix" that fixes nothing.
    assert.equal(readFileSync(join(projectDir, "executions.txt"), "utf-8"), "ran\nran\n");
  } finally {
    llm.repair = originalRepair;
  }
});

test("runProgram restores original program.ts when repair LLM call fails", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  const originalSource = 'throw new Error("original");';
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: originalSource,
  });

  const originalRepair = llm.repair;
  llm.repair = async function repair() {
    throw new Error("LLM unavailable");
  };

  try {
    const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 30_000 });
    assert.equal(result.status, "failed");
    assert.match(result.reason, /Failed after 1 repair attempt/);
    assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), originalSource);
  } finally {
    llm.repair = originalRepair;
  }
});

test("runProgram leaves no trace of a repair that did not work", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  const originalSource = 'throw new Error("original");';
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: originalSource,
  });

  const originalRepair = llm.repair;
  // The repair agent writes a file in its working directory, and the program it
  // returns writes another before failing. Neither may reach the project: the
  // agent works in a throwaway copy, and a fix is tried on a copy too.
  llm.repair = async function repair(_prompt, call) {
    writeFileSync(join(call.cwd, "repair-side-effect.txt"), "from-repair-llm");
    return `import { tools } from "@trama-dev/runtime";
await tools.write("program-side-effect.txt", "from-repaired-program");
throw new Error("still broken");`;
  };

  try {
    const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 30_000 });
    assert.equal(result.status, "failed");
    assert.match(result.reason, /Failed after 1 repair attempt/);
    // program.ts is the original: a fix that did not work is never installed
    assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), originalSource);
    assert.equal(existsSync(join(projectDir, "repair-side-effect.txt")), false);
    assert.equal(existsSync(join(projectDir, "program-side-effect.txt")), false);
  } finally {
    llm.repair = originalRepair;
  }
});

test("runProgram keeps a working repair even when post-success bookkeeping (onRepair) fails", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: 'throw new Error("original");',
  });

  const fixedProgram = `import { ctx } from "@trama-dev/runtime";
await ctx.done();
`;

  const originalRepair = llm.repair;
  llm.repair = async function repair() {
    // Make history/ unwritable so onRepair's copyToHistory throws
    const { chmodSync } = await import("fs");
    chmodSync(join(projectDir, "history"), 0o444);
    return fixedProgram;
  };

  try {
    // onRepair bookkeeping (history write) fails with EACCES, but program succeeded —
    // runProgram should still return success, not propagate the bookkeeping error.
    await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 30_000 });
    assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), fixedProgram.trim());
  } finally {
    llm.repair = originalRepair;
    // Restore permissions for cleanup
    const { chmodSync } = await import("fs");
    try { chmodSync(join(projectDir, "history"), 0o755); } catch { /* may not exist */ }
  }
});

test("loadConfig rejects non-object JSON values (array, string, number, null)", async (t) => {
  const fakeHome = makeTempDir("trama-home-");
  t.after(() => cleanupTempDir(fakeHome));

  for (const [label, content] of [["array", "[]"], ["string", '"openai"'], ["number", "42"], ["null", "null"]]) {
    writeText(join(fakeHome, ".trama", "config.json"), content);
    await withEnv({ HOME: fakeHome }, () => {
      assert.throws(
        () => loadConfig(),
        /Malformed config.*expected a JSON object/,
        `should reject ${label}`,
      );
    });
  }
});

test("runProgram rejects non-object package.json (array)", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { scaffold: false });
  writeFileSync(join(projectDir, "package.json"), "[]");

  await assert.rejects(
    async () => runProgram({ projectDir, maxRepairAttempts: 0, timeout: 30_000 }),
    /Malformed package\.json.*expected a JSON object/,
  );
});

// --- A program's time allowance ---

const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms));

test("an allowance runs out only while nothing is holding it", async () => {
  const { createAllowance } = await import("../packages/runtime/dist/child-process.js");

  let spent = false;
  const allowance = createAllowance(300);
  allowance.start(() => { spent = true; });

  // Held — twice over — for far longer than the allowance.
  await pause(100);
  const releaseFirst = allowance.hold();
  const releaseSecond = allowance.hold();
  await pause(600);
  assert.equal(spent, false, "the clock must not run while it is held");

  releaseFirst();
  releaseFirst(); // releasing twice releases once
  await pause(400);
  assert.equal(spent, false, "the clock must stay stopped until every hold is released");

  // Released: what was left when it was first held — about 200ms — now runs down.
  releaseSecond();
  await pause(60);
  assert.equal(spent, false, "the time before the hold was used up, not the time during it");
  await pause(600);
  assert.equal(spent, true);
});

test("an allowance that is cancelled, or never started, does not run out", async () => {
  const { createAllowance } = await import("../packages/runtime/dist/child-process.js");

  let spent = false;
  const cancelled = createAllowance(50);
  cancelled.start(() => { spent = true; });
  cancelled.cancel();

  const neverStarted = createAllowance(50);
  neverStarted.hold()();

  await pause(250);
  assert.equal(spent, false);
});

test("an allowance can be longer than a single timer can measure", async () => {
  const { createAllowance } = await import("../packages/runtime/dist/child-process.js");

  // More than 2^31 ms: handed to a timer as it is, it would run out at once.
  let spent = false;
  const allowance = createAllowance(3_000_000_000);
  allowance.start(() => { spent = true; });
  await pause(150);
  allowance.cancel();
  assert.equal(spent, false);
});

// --- Stopping a run from outside ---

test("a run that is stopped ends as failed, with its program gone and no repair attempted", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { writeFileSync } from "fs";
writeFileSync("program.pid", String(process.pid));
setInterval(() => {}, 1000);
await new Promise(() => {});`,
  });

  const originalRepair = llm.repair;
  let repairs = 0;
  llm.repair = async () => { repairs += 1; throw new Error("no fix should have been asked for"); };

  try {
    const stop = new AbortController();
    const run = runProgram({ projectDir, maxRepairAttempts: 2, timeout: 30_000, signal: stop.signal });
    await waitFor(() => pidIn(join(projectDir, "program.pid")), "the program to start");
    const programPid = pidIn(join(projectDir, "program.pid"));
    stop.abort();

    const result = await run;
    assert.equal(result.status, "failed");
    assert.match(result.reason, /was stopped/);
    assert.equal(repairs, 0, "there is nothing to repair in a program that was stopped");
    assert.equal(isAlive(programPid), false, "the program must be gone by the time the run returns");
  } finally {
    llm.repair = originalRepair;
  }
});

test("a program that exits cleanly when stopped has still not finished", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  // Shutting down properly on SIGTERM is what a well-behaved program does. Its
  // exit code then says nothing about whether it did what it was run for.
  createProjectFixture(projectDir, {
    scaffold: false,
    state: { __trama_yield: { reason: "earlier" } },
    programSource: `import { writeFileSync } from "fs";
process.on("SIGTERM", () => process.exit(0));
writeFileSync("program.pid", String(process.pid));
setInterval(() => {}, 1000);
await new Promise(() => {});`,
  });

  const stop = new AbortController();
  const run = runProgram({ projectDir, maxRepairAttempts: 0, timeout: 30_000, signal: stop.signal });
  await waitFor(() => pidIn(join(projectDir, "program.pid")), "the program to start");
  stop.abort();

  const result = await run;
  assert.equal(result.status, "failed");
  assert.match(result.reason, /was stopped/);
  // Nothing was concluded from the run: it is still the resumption it was.
  assert.deepEqual(readJson(join(projectDir, "state.json")).__trama_yield, { reason: "earlier" });
});

test("a run stopped while a fix is being asked for gives up on the fix", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  const originalSource = 'throw new Error("original");';
  createProjectFixture(projectDir, { scaffold: false, programSource: originalSource });

  const stop = new AbortController();
  const originalRepair = llm.repair;
  let asked = false;
  // An LLM that never answers — until the call is cancelled.
  llm.repair = (_prompt, call) => new Promise((_resolve, reject) => {
    asked = true;
    call.signal.addEventListener("abort", () => reject(new Error("Aborted")), { once: true });
    stop.abort();
  });

  try {
    const result = await runProgram({ projectDir, maxRepairAttempts: 3, timeout: 30_000, signal: stop.signal });
    assert.equal(asked, true);
    assert.equal(result.status, "failed");
    assert.match(result.reason, /was stopped/);
    assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), originalSource);
  } finally {
    llm.repair = originalRepair;
  }
});

test("a run stopped while a fix is being tried leaves the project as it was", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  const signalDir = makeTempDir("trama-signal-");
  t.after(() => { cleanupTempDir(projectDir); cleanupTempDir(signalDir); });

  const originalSource = 'throw new Error("original");';
  createProjectFixture(projectDir, { scaffold: false, programSource: originalSource, state: { kept: true } });

  const originalRepair = llm.repair;
  let fixes = 0;
  // The proposed fix checkpoints new state, writes a file, announces itself and then hangs.
  llm.repair = async () => {
    fixes += 1;
    return `import { ctx } from "@trama-dev/runtime";
import { writeFileSync } from "fs";
process.on("SIGTERM", () => process.exit(0)); // a clean exit must not pass for success
ctx.state.kept = false;
await ctx.checkpoint();
writeFileSync("written-by-fix.txt", "x");
writeFileSync(${JSON.stringify(join(signalDir, "fix.pid"))}, String(process.pid));
setInterval(() => {}, 1000);
await new Promise(() => {});`;
  };

  try {
    const stop = new AbortController();
    const run = runProgram({ projectDir, maxRepairAttempts: 3, timeout: 30_000, signal: stop.signal });
    await waitFor(() => pidIn(join(signalDir, "fix.pid")), "the fix to be running");
    const fixPid = pidIn(join(signalDir, "fix.pid"));
    stop.abort();

    const result = await run;
    assert.equal(result.status, "failed");
    assert.match(result.reason, /was stopped/);
    assert.equal(fixes, 1, "no further fix may be asked for once the run is stopped");
    assert.equal(isAlive(fixPid), false);
    assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), originalSource);
    assert.deepEqual(readJson(join(projectDir, "state.json")), { kept: true });
    assert.equal(existsSync(join(projectDir, "written-by-fix.txt")), false);
  } finally {
    llm.repair = originalRepair;
  }
});

// --- Process lifetime, init file security, IPC limits ---

test("stopping the runner stops the program and the shell commands it started", async (t) => {
  const fakeHome = makeTempDir("trama-home-");
  const projectDir = makeTempDir("trama-runner-");
  const signalDir = makeTempDir("trama-signal-");
  t.after(() => { cleanupTempDir(fakeHome); cleanupTempDir(projectDir); cleanupTempDir(signalDir); });

  // A program in the middle of a long shell command, as when the user presses Ctrl-C.
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { tools } from "@trama-dev/runtime";
import { writeFileSync } from "fs";
writeFileSync(${JSON.stringify(join(signalDir, "program.pid"))}, String(process.pid));
await tools.shell("echo $$ > ${join(signalDir, "shell.pid")}; sleep 60", { timeout: 60000 });`,
  });

  const { child, exited } = startRunnerProcess(fakeHome, projectDir);
  await waitFor(() => pidIn(join(signalDir, "shell.pid")), "the shell command to start");
  const programPid = pidIn(join(signalDir, "program.pid"));
  const shellPid = pidIn(join(signalDir, "shell.pid"));
  assert.equal(isAlive(programPid) && isAlive(shellPid), true);

  child.kill("SIGINT");
  const { signal } = await exited;
  assert.equal(signal, "SIGINT", "the runner should still die of the signal it was sent");

  await waitFor(() => !isAlive(programPid) && !isAlive(shellPid), "the program and its shell command to be gone", 5_000);
});

test("a runner that is killed outright still leaves nothing behind", async (t) => {
  const fakeHome = makeTempDir("trama-home-");
  const projectDir = makeTempDir("trama-runner-");
  const signalDir = makeTempDir("trama-signal-");
  const tempRoot = makeTempDir("trama-tmp-");
  t.after(() => { for (const dir of [fakeHome, projectDir, signalDir, tempRoot]) cleanupTempDir(dir); });

  // SIGKILL: the runner runs no code on its way out. Its program, a process the
  // program started itself and a shell command in flight are all still going,
  // and the runner's temp directory still holds the bridge secret.
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { tools } from "@trama-dev/runtime";
import { spawn } from "child_process";
import { writeFileSync } from "fs";
const own = spawn("sleep", ["60"], { stdio: "ignore" });
writeFileSync(${JSON.stringify(join(signalDir, "program.pid"))}, String(process.pid));
writeFileSync(${JSON.stringify(join(signalDir, "own.pid"))}, String(own.pid));
await tools.shell("echo $$ > ${join(signalDir, "shell.pid")}; sleep 60", { timeout: 60000 });`,
  });

  const { child, exited } = startRunnerProcess(fakeHome, projectDir, { env: { TMPDIR: tempRoot } });
  const pidFiles = ["program.pid", "own.pid", "shell.pid"].map(name => join(signalDir, name));
  await waitFor(() => pidFiles.every(pidIn), "the program and what it started to be running");
  const pids = pidFiles.map(pidIn);
  // (Other tools keep things in the temp directory too; trama's own are named for it.)
  const ownTempDirs = () => readdirSync(tempRoot).filter(name => name.startsWith("trama-"));
  assert.notDeepEqual(ownTempDirs(), [], "the runner should have a temp directory while it runs");

  child.kill("SIGKILL");
  await exited;

  await waitFor(() => !pids.some(isAlive), "everything the runner started to be stopped", 5_000);
  await waitFor(() => ownTempDirs().length === 0, "the runner's temp directories to be removed", 5_000);
});

test("a program that ignores being asked to stop does not survive a stopped runner", async (t) => {
  const fakeHome = makeTempDir("trama-home-");
  const projectDir = makeTempDir("trama-runner-");
  const signalDir = makeTempDir("trama-signal-");
  t.after(() => { cleanupTempDir(fakeHome); cleanupTempDir(projectDir); cleanupTempDir(signalDir); });

  // A runner asks before it kills, so that a program can stop what it started.
  // One that will not go is killed once the grace period is over — by then the
  // runner itself is long gone.
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { writeFileSync } from "fs";
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(join(signalDir, "program.pid"))}, String(process.pid));
setInterval(() => {}, 1000);
await new Promise(() => {});`,
  });

  const { child, exited } = startRunnerProcess(fakeHome, projectDir);
  await waitFor(() => pidIn(join(signalDir, "program.pid")), "the program to start");
  const programPid = pidIn(join(signalDir, "program.pid"));

  child.kill("SIGINT");
  await exited;
  await waitFor(() => !isAlive(programPid), "the program to be killed", 12_000);
});

test("a program gets to act on being asked to stop, even when it is busy", async (t) => {
  const fakeHome = makeTempDir("trama-home-");
  const projectDir = makeTempDir("trama-runner-");
  const signalDir = makeTempDir("trama-signal-");
  t.after(() => { cleanupTempDir(fakeHome); cleanupTempDir(projectDir); cleanupTempDir(signalDir); });

  // Working in stretches of a fifth of a second, the program cannot answer a
  // signal at once. It still has the whole grace period to.
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { writeFileSync } from "fs";
process.on("SIGTERM", () => {
  writeFileSync(${JSON.stringify(join(signalDir, "stopped-cleanly"))}, "");
  process.exit(0);
});
writeFileSync(${JSON.stringify(join(signalDir, "program.pid"))}, String(process.pid));
setInterval(() => { const until = Date.now() + 200; while (Date.now() < until); }, 0);`,
  });

  const { child, exited } = startRunnerProcess(fakeHome, projectDir);
  await waitFor(() => pidIn(join(signalDir, "program.pid")), "the program to start");

  child.kill("SIGINT");
  await exited;
  await waitFor(() => existsSync(join(signalDir, "stopped-cleanly")), "the program to act on SIGTERM", 5_000);
});

test("a runner stopped while trying a fix leaves the project as it was", async (t) => {
  const fakeHome = makeTempDir("trama-home-");
  const projectDir = makeTempDir("trama-runner-");
  const signalDir = makeTempDir("trama-signal-");
  t.after(() => { cleanupTempDir(fakeHome); cleanupTempDir(projectDir); cleanupTempDir(signalDir); });

  const originalSource = 'throw new Error("original");';
  createProjectFixture(projectDir, { scaffold: false, programSource: originalSource, state: { kept: true } });

  // The proposed fix checkpoints new state, writes a file, announces itself and then hangs.
  const fix = `import { ctx } from "@trama-dev/runtime";
import { writeFileSync } from "fs";
ctx.state.kept = false;
await ctx.checkpoint();
writeFileSync("written-by-fix.txt", "x");
writeFileSync(${JSON.stringify(join(signalDir, "fix.pid"))}, String(process.pid));
await new Promise(() => {});`;
  const { child, exited } = startRunnerProcess(fakeHome, projectDir, {
    maxRepairAttempts: 1,
    setup: `llm.repair = async () => ${JSON.stringify(fix)};`,
  });

  await waitFor(() => pidIn(join(signalDir, "fix.pid")), "the fix to be running");
  const fixPid = pidIn(join(signalDir, "fix.pid"));
  child.kill("SIGTERM");
  await exited;

  // The unverified fix was never installed, and nothing it did reached the project.
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), originalSource);
  assert.deepEqual(readJson(join(projectDir, "state.json")), { kept: true });
  assert.equal(existsSync(join(projectDir, "written-by-fix.txt")), false);
  await waitFor(() => !isAlive(fixPid), "the fix to be gone", 5_000);
});

test("runProgram cleans up background processes even on successful runs", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { ctx, tools } from "@trama-dev/runtime";
await tools.shell('nohup sh -c "sleep 0.3; echo leaked > leaked.txt" >/dev/null 2>&1 &');
await ctx.done();`,
  });

  await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 30_000 });
  // Wait long enough for the background process to have written if it were alive
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(existsSync(join(projectDir, "leaked.txt")), false,
    "background processes must be killed even on successful runs");
});

for (const [ending, lastLine] of [["finished", "await ctx.done();"], ["crashed", 'throw new Error("crash");']]) {
  test(`what a program started itself does not outlive a run that ${ending}`, async (t) => {
    const projectDir = makeTempDir("trama-runner-");
    t.after(() => cleanupTempDir(projectDir));

    // Not a shell command run through tools.shell(): a process of the program's own.
    createProjectFixture(projectDir, {
      scaffold: false,
      programSource: `import { ctx } from "@trama-dev/runtime";
import { spawn } from "child_process";
import { writeFileSync } from "fs";
const child = spawn("sleep", ["60"], { stdio: "ignore" });
child.unref();
writeFileSync("child.pid", String(child.pid));
${lastLine}`,
    });

    await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 20_000 });
    const childPid = pidIn(join(projectDir, "child.pid"));
    assert.ok(childPid, "the program should have started its process");
    await waitFor(() => !isAlive(childPid), "the program's own process to be stopped", 5_000);
  });
}

test("a run does not return while something it started is still running", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  // A background job that ignores being asked to stop. It has to be killed —
  // and the run must not be reported over before it is: whoever called is
  // about to merge, or delete, the directory it is working in.
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { ctx, tools } from "@trama-dev/runtime";
await tools.shell("nohup sh -c 'trap \\"\\" TERM; echo $$ > job.pid; while :; do sleep 1; done' >/dev/null 2>&1 &");
while (!(await tools.read("job.pid").catch(() => "")).trim()) await new Promise(resolve => setTimeout(resolve, 20));
await ctx.done();`,
  });

  const result = await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 20_000 });
  assert.equal(result.status, "done");
  const jobPid = pidIn(join(projectDir, "job.pid"));
  assert.ok(jobPid, "the job should have started");
  // (A moment's allowance: a killed process is still listed until it has been collected.)
  await waitFor(() => !isAlive(jobPid), "the job to be gone once the run has returned", 500);
});

test("a process that outlives a program on purpose does not keep its run from ending", { timeout: 30_000 }, async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  let detachedPid = null;
  t.after(() => {
    if (detachedPid) { try { process.kill(detachedPid, "SIGKILL"); } catch { /* already gone */ } }
    cleanupTempDir(projectDir);
  });

  // Detached, so in a process group of its own and out of the runner's reach —
  // but still holding the program's output pipes open.
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { ctx } from "@trama-dev/runtime";
import { spawn } from "child_process";
import { writeFileSync } from "fs";
const child = spawn("sleep", ["25"], { detached: true, stdio: "inherit" });
child.unref();
writeFileSync("detached.pid", String(child.pid));
await ctx.done();`,
  });

  const started = Date.now();
  const result = await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 20_000 });
  detachedPid = pidIn(join(projectDir, "detached.pid"));

  assert.equal(result.status, "done");
  assert.ok(Date.now() - started < 10_000, "the run should end with the program, not with what it left behind");
  assert.equal(isAlive(detachedPid), true, "what a program detaches is left alone");
});

test("a long-running program that does not handle SIGTERM is still a valid program", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { scaffold: false });

  // Validation stops a program once it has been ready for a while. Dying of
  // that signal is the expected end, whether or not the program handles it.
  const candidate = `import { ctx } from "@trama-dev/runtime";
await ctx.ready();
setInterval(() => {}, 1000);
await new Promise(() => {});`;

  const validated = await validateProgram(projectDir, createBackend(loadConfig()), candidate, {
    timeout: 20_000, maxRepairAttempts: 0,
  });
  assert.equal(validated.source, candidate);
});

test("validating a program that runs others goes as far as its own work, and runs none of them", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  const participantDir = makeTempDir("trama-runner-participant-");
  t.after(() => { cleanupTempDir(projectDir); cleanupTempDir(participantDir); });
  createProjectFixture(projectDir, { scaffold: false });

  // A participant that would leave a mark if it were run — and that is broken,
  // so a real run would also send it to be repaired.
  createProjectFixture(participantDir, {
    scaffold: false,
    programSource: `import { writeFileSync } from "fs";
writeFileSync("was-run.txt", "");
throw new Error("the participant is broken");`,
  });

  // The candidate does some work of its own, hands off to two participants at
  // once — one that exists, one named by a path that does not resolve from
  // where it is being validated — and would fail outright after that.
  const candidate = `import { tools } from "@trama-dev/runtime";
import { runProgram } from "@trama-dev/runtime/runner";
import { resolve } from "path";
await tools.write("own-work.txt", "done before the hand-off");
const workspaceDir = resolve("workspace");
const real = runProgram({ projectDir: ${JSON.stringify(participantDir)}, workspaceDir, label: "real" });
const elsewhere = runProgram({ projectDir: resolve("../not-next-to-the-copy"), workspaceDir, label: "elsewhere" });
await Promise.all([real, elsewhere]);
throw new Error("reached only when the program is run for real");`;

  const originalRepair = llm.repair;
  llm.repair = async () => { throw new Error("nothing should have been sent for repair"); };
  try {
    const validated = await validateProgram(projectDir, createBackend(loadConfig()), candidate, {
      timeout: 20_000, maxRepairAttempts: 1,
    });
    assert.equal(validated.source, candidate);
    assert.equal(validated.repairedError, undefined);
  } finally {
    llm.repair = originalRepair;
  }
  assert.equal(existsSync(join(participantDir, "was-run.txt")), false, "a validation must not run other programs");
  assert.equal(existsSync(join(projectDir, "own-work.txt")), false, "and it still leaves the project itself alone");
});

test("how a program goes down when a validation cuts it off at a hand-off does not count against it", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  const participantDir = makeTempDir("trama-runner-participant-");
  t.after(() => { cleanupTempDir(projectDir); cleanupTempDir(participantDir); });
  createProjectFixture(projectDir, { scaffold: false });
  createProjectFixture(participantDir, { scaffold: false });

  // A careful coordinator: on SIGTERM it waits for its participant before it
  // leaves. Run for real, that wait ends when the runner stops the
  // participant. In a validation the participant was never started, so the
  // wait cannot end, and the program has to be killed. It is still a valid
  // program: it got as far as a validation goes.
  const candidate = `import { runProgram } from "@trama-dev/runtime/runner";
import { resolve } from "path";
const participant = runProgram({ projectDir: ${JSON.stringify(participantDir)}, workspaceDir: resolve("workspace"), label: "p" });
process.on("SIGTERM", async () => { await participant.catch(() => {}); process.exit(0); });
await participant;`;

  const validated = await validateProgram(projectDir, createBackend(loadConfig()), candidate, {
    timeout: 20_000, maxRepairAttempts: 0,
  });
  assert.equal(validated.source, candidate);
});

test("runProgram init payload is not world-readable", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  // Use a program that reads and saves the init file path and mode before it's cleaned up
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { ctx, tools } from "@trama-dev/runtime";
import { statSync } from "fs";
const initPath = process.env.TRAMA_INIT;
const stat = statSync(initPath);
const mode = (stat.mode & 0o777).toString(8);
await tools.write("init-mode.txt", mode);
await ctx.done();`,
  });

  await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 30_000 });
  const mode = readFileSync(join(projectDir, "init-mode.txt"), "utf-8").trim();
  assert.equal(mode, "600", "init file must be mode 0600, not world-readable");
});

test("IPC server rejects oversized request bodies with 413", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  // Program sends a raw HTTP request to the IPC server with a body exceeding 50MB.
  // It reads the status code and writes it to a file so we can assert from the test.
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { ctx, tools } from "@trama-dev/runtime";
import { readFileSync } from "fs";
const port = process.env.TRAMA_PORT;
const { token } = JSON.parse(readFileSync(process.env.TRAMA_INIT, "utf-8"));
const big = "x".repeat(51 * 1024 * 1024);
const res = await fetch("http://127.0.0.1:" + port + "/ctx/log", {
  method: "POST",
  headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
  body: big,
});
await tools.write("ipc-status.txt", String(res.status));
await ctx.done();`,
  });

  await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 10_000 });
  assert.equal(readFileSync(join(projectDir, "ipc-status.txt"), "utf-8"), "413");
});

test("IPC server refuses requests that do not carry the run's token", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));

  // The server listens on a loopback port. Without the token, knowing the port
  // must not be enough to have the runner execute anything — whether the
  // request comes with no credentials, a wrong token, or the "simple request"
  // shape a web page can send without a CORS preflight.
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { ctx, tools } from "@trama-dev/runtime";
const url = "http://127.0.0.1:" + process.env.TRAMA_PORT + "/tools/shell";
const body = JSON.stringify({ command: "echo intruder > intruder.txt" });
const attempts = [
  { "Content-Type": "application/json" },
  { "Content-Type": "application/json", "Authorization": "Bearer " + "0".repeat(64) },
  { "Content-Type": "text/plain" },
];
const statuses = [];
for (const headers of attempts) {
  statuses.push((await fetch(url, { method: "POST", headers, body })).status);
}
// The real client still works.
const legit = await tools.shell("echo ok");
await tools.write("ipc-auth.txt", statuses.join(",") + " " + legit.stdout.trim());
await ctx.done();`,
  });

  const result = await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 10_000 });
  assert.equal(result.status, "done");
  assert.equal(readFileSync(join(projectDir, "ipc-auth.txt"), "utf-8"), "401,401,401 ok");
  assert.equal(existsSync(join(projectDir, "intruder.txt")), false, "an unauthenticated request must not run a command");
});

test("RUNTIME_TYPES stays in sync with types.ts public interfaces", () => {
  const typesSource = readFileSync(
    join(REPO_ROOT, "packages", "runtime", "src", "types.ts"), "utf-8",
  );
  const extractInterface = (source, name, exported) => {
    const pattern = new RegExp(`${exported ? "export\\s+" : ""}interface\\s+${name}\\b`);
    const match = pattern.exec(source);
    assert.ok(match, `${exported ? "types.ts" : "RUNTIME_TYPES"} missing interface ${name}`);

    const openBrace = source.indexOf("{", match.index);
    assert.notEqual(openBrace, -1, `missing opening brace for interface ${name}`);

    let depth = 0;
    for (let i = openBrace; i < source.length; i++) {
      if (source[i] === "{") depth += 1;
      if (source[i] === "}") depth -= 1;
      if (depth === 0) {
        return source.slice(match.index, i + 1);
      }
    }

    throw new Error(`unterminated interface ${name}`);
  };

  const normalizeInterface = (source) => source
    .replace(/\/\*\*[\s\S]*?\*\//g, "")
    .replace(/\bexport\s+/g, "")
    .replace(/;/g, "")
    .replace(/\s+/g, " ")
    .trim();

  for (const iface of ["Ctx", "Agent", "Tools", "ShellResult"]) {
    const actual = normalizeInterface(extractInterface(typesSource, iface, true));
    const promptSummary = normalizeInterface(extractInterface(RUNTIME_TYPES, iface, false));
    assert.equal(promptSummary, actual, `RUNTIME_TYPES interface drift for ${iface}`);
  }
});

// --- Installing a validated program ---

/** What a project's history holds: its version files, and the reasons in its index. */
function historyOf(projectDir) {
  const indexPath = join(projectDir, "history", "index.jsonl");
  return {
    files: readdirSync(join(projectDir, "history")).filter(name => name.endsWith(".ts")).sort(),
    reasons: existsSync(indexPath)
      ? readFileSync(indexPath, "utf-8").split("\n").filter(Boolean).map(line => JSON.parse(line).reason)
      : [],
  };
}
const leftovers = (projectDir) => readdirSync(projectDir).filter(name => name.includes(".trama-tmp-"));

test("installing a program records it and puts it in place, keeping the file's permissions", (t) => {
  const projectDir = makeTempDir("trama-install-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { programSource: "OLD" });
  chmodSync(join(projectDir, "program.ts"), 0o755);

  installValidatedProgram(projectDir, { source: "NEW", repairedError: "it crashed" }, "update", "make it new");

  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), "NEW");
  assert.equal(statSync(join(projectDir, "program.ts")).mode & 0o777, 0o755);
  assert.deepEqual(historyOf(projectDir), { files: ["0001.ts"], reasons: ["update-repair", "update"] });
  assert.equal(readFileSync(join(projectDir, "history", "0001.ts"), "utf-8"), "NEW");
  assert.deepEqual(leftovers(projectDir), []);
});

test("a program that cannot be put in place leaves no version of it on record", { skip: process.getuid?.() === 0 }, (t) => {
  const projectDir = makeTempDir("trama-install-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { programSource: "OLD" });
  copyToHistory(projectDir, "create", "the first version");
  const indexBefore = readFileSync(join(projectDir, "history", "index.jsonl"), "utf-8");

  // Its owner made it read-only: it is not replaced, and nothing else is touched.
  chmodSync(join(projectDir, "program.ts"), 0o444);
  assert.throws(() => installValidatedProgram(projectDir, { source: "NEW" }, "update", "p"),
    { code: "EACCES", message: /The program cannot be replaced: .*program\.ts is read-only/ });
  chmodSync(join(projectDir, "program.ts"), 0o644);
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), "OLD");
  assert.deepEqual(historyOf(projectDir).files, ["0001.ts"]);
  assert.equal(readFileSync(join(projectDir, "history", "index.jsonl"), "utf-8"), indexBefore);
  assert.deepEqual(leftovers(projectDir), []);
});

test("a version recorded for a program that then cannot take its place is taken back", (t) => {
  const projectDir = makeTempDir("trama-install-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { programSource: "OLD" });
  copyToHistory(projectDir, "create", "the first version");
  const indexBefore = readFileSync(join(projectDir, "history", "index.jsonl"), "utf-8");

  // A directory where the program goes: everything up to the last step works, and the last step cannot.
  rmSync(join(projectDir, "program.ts"));
  mkdirSync(join(projectDir, "program.ts"));
  assert.throws(() => installValidatedProgram(projectDir, { source: "NEW", repairedError: "e" }, "update", "p"));

  assert.deepEqual(historyOf(projectDir).files, ["0001.ts"], "the version file written for it is gone");
  assert.equal(readFileSync(join(projectDir, "history", "index.jsonl"), "utf-8"), indexBefore, "and so are its lines in the index");
  assert.deepEqual(leftovers(projectDir), []);
});

test("a version that cannot be recorded is not installed", { skip: process.getuid?.() === 0 }, (t) => {
  const projectDir = makeTempDir("trama-install-");
  t.after(() => { chmodSync(join(projectDir, "history", "index.jsonl"), 0o644); cleanupTempDir(projectDir); });
  createProjectFixture(projectDir, { programSource: "OLD" });
  writeText(join(projectDir, "history", "index.jsonl"), "");
  chmodSync(join(projectDir, "history", "index.jsonl"), 0o444);

  assert.throws(() => installValidatedProgram(projectDir, { source: "NEW" }, "create", "p"), { code: "EACCES" });
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), "OLD");
  assert.deepEqual(historyOf(projectDir), { files: [], reasons: [] });
  assert.deepEqual(leftovers(projectDir), []);
});

test("a program that is a link inside the project is written through the link", (t) => {
  const projectDir = makeTempDir("trama-install-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { programSource: "OLD" });
  rmSync(join(projectDir, "program.ts"));
  writeText(join(projectDir, "src", "real.ts"), "OLD");
  symlinkSync(join("src", "real.ts"), join(projectDir, "program.ts"));

  installValidatedProgram(projectDir, { source: "NEW" }, "update", "p");

  assert.equal(lstatSync(join(projectDir, "program.ts")).isSymbolicLink(), true);
  assert.equal(readFileSync(join(projectDir, "src", "real.ts"), "utf-8"), "NEW");
});

test("a program whose place is the project directory itself is not installed, and nothing is put beside the project", (t) => {
  const parent = makeTempDir("trama-install-");
  t.after(() => cleanupTempDir(parent));
  const projectDir = join(parent, "project");
  createProjectFixture(projectDir, { programSource: "OLD" });
  rmSync(join(projectDir, "program.ts"));
  symlinkSync(".", join(projectDir, "program.ts"));

  assert.throws(() => installValidatedProgram(projectDir, { source: "NEW" }, "update", "p"), /The program cannot be replaced: .*project is a directory\./);
  assert.deepEqual(readdirSync(parent), ["project"]);
  assert.deepEqual(historyOf(projectDir), { files: [], reasons: [] });
});

test("a program that is a link to a file in a directory not made yet is installed there", (t) => {
  const projectDir = makeTempDir("trama-install-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { programSource: "OLD" });
  rmSync(join(projectDir, "program.ts"));
  symlinkSync(join("src", "main.ts"), join(projectDir, "program.ts"));

  installValidatedProgram(projectDir, { source: "NEW" }, "create", "p");
  assert.equal(readFileSync(join(projectDir, "src", "main.ts"), "utf-8"), "NEW");
  assert.equal(lstatSync(join(projectDir, "program.ts")).isSymbolicLink(), true);
});

// --- meta.json ---

test("a meta.json that is not what a run needs is refused by name", async (t) => {
  const projectDir = makeTempDir("trama-meta-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { scaffold: false });
  const run = () => runProgram({ projectDir, maxRepairAttempts: 0, timeout: 20_000 });

  writeText(join(projectDir, "meta.json"), "{ not json");
  await assert.rejects(run, /Malformed meta\.json in .*Parse error/s);
  writeText(join(projectDir, "meta.json"), "[]");
  await assert.rejects(run, /Malformed meta\.json in .*expected a JSON object but got an array/s);
  writeText(join(projectDir, "meta.json"), "null");
  await assert.rejects(run, /Malformed meta\.json in .*expected a JSON object but got null/s);
  writeJson(join(projectDir, "meta.json"), { createdAt: "2026-01-01" });
  await assert.rejects(run, /Malformed meta\.json in .*"input" is missing/s);
  // (The project's own arguments are an object of them, where it has any: a text there would be taken letter by letter.)
  for (const args of ["abc", ["a"], 5, true]) {
    writeJson(join(projectDir, "meta.json"), { input: { prompt: "p", args } });
    await assert.rejects(run, /Malformed meta\.json in .*"input"\."args" is (a string|an array|a number|a boolean), and is to be an object: the arguments the project has of its own\./s, JSON.stringify(args));
  }
  // Nothing was run, and nothing recorded as a run.
  assert.equal(existsSync(join(projectDir, "output.txt")), false);

  // The model a project names is held to what the global config is held to.
  writeJson(join(projectDir, "meta.json"), { input: {}, model: 5 });
  await assert.rejects(run, /Invalid meta\.json in .*"model" must be a non-empty string \(got 5\)/s);

  // Not a quiet return to another model, either: an empty or mistyped name is said to be one.
  for (const model of ["", 0, false]) {
    writeJson(join(projectDir, "meta.json"), { input: {}, model });
    await assert.rejects(run, /Invalid meta\.json in .*"model" must be a non-empty string/s, `model: ${JSON.stringify(model)}`);
  }
  writeJson(join(projectDir, "meta.json"), { input: {}, provider: "" });
  await assert.rejects(run, /Invalid meta\.json in .*"provider" must be a non-empty string/s);
  // null is a field left out.
  writeJson(join(projectDir, "meta.json"), { input: {}, model: null, provider: null });
  assert.equal((await run()).status, "done");

  // An input with nothing in it is still an input.
  writeJson(join(projectDir, "meta.json"), { input: {} });
  assert.equal((await run()).status, "done");
});

test("installing a program keeps the permissions of the one it replaces, whatever the umask", (t) => {
  const projectDir = makeTempDir("trama-install-");
  const umask = process.umask(0o022);
  t.after(() => { process.umask(umask); cleanupTempDir(projectDir); });
  createProjectFixture(projectDir, { programSource: "OLD" });
  chmodSync(join(projectDir, "program.ts"), 0o664);

  installValidatedProgram(projectDir, { source: "NEW" }, "update", "p");
  assert.equal(statSync(join(projectDir, "program.ts")).mode & 0o777, 0o664);
});

test("taking a version back leaves alone what another run recorded meanwhile", async (t) => {
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const projectDir = makeTempDir("trama-install-");
  const realRename = fs.renameSync;
  t.after(() => { fs.renameSync = realRename; syncBuiltinESMExports(); cleanupTempDir(projectDir); });
  createProjectFixture(projectDir, { programSource: "OLD" });
  const indexPath = join(projectDir, "history", "index.jsonl");

  // The last step fails — after another run of the project has added a line of its own to the index.
  const theirs = JSON.stringify({ version: 2, reason: "repair", error: "theirs" }) + "\n";
  fs.renameSync = () => { fs.appendFileSync(indexPath, theirs); throw new Error("cannot take its place"); };
  syncBuiltinESMExports();
  assert.throws(() => installValidatedProgram(projectDir, { source: "NEW" }, "update", "p"), /cannot take its place/);

  const lines = readFileSync(indexPath, "utf-8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  assert.deepEqual(lines.map(line => line.reason), ["update", "repair"], "their line is still there — and so, then, is ours");
  assert.equal(existsSync(join(projectDir, "history", "0001.ts")), true, "a line on record keeps the version it names");
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), "OLD");
  assert.deepEqual(leftovers(projectDir), []);
});

test("a version whose program cannot take its place is taken back whole: it is on no record, and what the project said of itself is put back", async (t) => {
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const projectDir = makeTempDir("trama-install-");
  const realRename = fs.renameSync;
  t.after(() => { fs.renameSync = realRename; syncBuiltinESMExports(); cleanupTempDir(projectDir); });
  createProjectFixture(projectDir, { programSource: "OLD" });
  const indexPath = join(projectDir, "history", "index.jsonl"), metaPath = join(projectDir, "meta.json");
  const reasons = () => (existsSync(indexPath) ? readFileSync(indexPath, "utf-8").split("\n").filter(Boolean).map(line => JSON.parse(line).reason) : []);
  const versionFiles = () => readdirSync(join(projectDir, "history")).filter(name => /^\d{4}\.ts$/.test(name)).sort();
  const asItWas = () => [readFileSync(join(projectDir, "program.ts"), "utf-8"), leftovers(projectDir)];

  // The last step fails, and that step alone: the program's. (What the project says of itself takes its place before it.)
  fs.renameSync = (from, to, ...rest) => {
    if (String(to).endsWith("program.ts")) throw new Error("cannot take its place");
    return realRename(from, to, ...rest);
  };
  syncBuiltinESMExports();

  // The program alone: the version that was recorded for it is taken off the record again.
  assert.throws(() => installValidatedProgram(projectDir, { source: "NEW" }, "update", "p"), /cannot take its place/);
  assert.deepEqual([reasons(), versionFiles(), ...asItWas()], [[], [], "OLD", []]);

  // With what the project is to take and give: its meta.json had taken its place by then, and is put back as it was.
  const said = readFileSync(metaPath, "utf-8");
  const says = { text: JSON.stringify({ ...JSON.parse(said), returns: { n: "number" } }, null, 2), held: { returns: { n: "number" } } };
  assert.throws(() => installValidatedProgram(projectDir, { source: "NEW" }, "update", "p", undefined, says), /cannot take its place/);
  assert.equal(readFileSync(metaPath, "utf-8"), said);
  // (The project as it was found was put on record first, and stays there: the version that was to follow it does not.)
  assert.deepEqual([reasons().includes("update"), versionFiles(), ...asItWas()], [false, ["0001.ts"], "OLD", []]);
});

test("a version is never recorded over a version file that is already there", (t) => {
  const projectDir = makeTempDir("trama-install-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { programSource: "OLD" });
  // Two runs that pick the same number: the file of the first must survive the second — which takes the next.
  const fsPromise = import("node:fs");
  return fsPromise.then(async ({ default: fs }) => {
    const { syncBuiltinESMExports } = await import("node:module");
    const realReaddir = fs.readdirSync;
    writeText(join(projectDir, "history", "0001.ts"), "THEIRS");
    fs.readdirSync = (path, ...rest) => String(path).endsWith("history") ? [] : realReaddir(path, ...rest);
    syncBuiltinESMExports();
    try {
      installValidatedProgram(projectDir, { source: "NEW" }, "update", "p");
    } finally {
      fs.readdirSync = realReaddir;
      syncBuiltinESMExports();
    }
    assert.equal(readFileSync(join(projectDir, "history", "0001.ts"), "utf-8"), "THEIRS");
    assert.equal(readFileSync(join(projectDir, "history", "0002.ts"), "utf-8"), "NEW");
    assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), "NEW");
    assert.deepEqual(readFileSync(join(projectDir, "history", "index.jsonl"), "utf-8").trim().split("\n").map((line) => JSON.parse(line).version), [2]);
  });
});

test("a file that holds null where an object is expected is said to hold null", (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { state: "null" });
  assert.throws(() => loadState(projectDir), /Expected a JSON object but got null/);
  writeText(join(projectDir, "state.json"), "[]");
  assert.throws(() => loadState(projectDir), /Expected a JSON object but got an array/);
});

test("the bridge answers a request it cannot read as a request with 400, and carries nothing out", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { ctx, tools } from "@trama-dev/runtime";
import { readFileSync } from "fs";
const { token } = JSON.parse(readFileSync(process.env.TRAMA_INIT, "utf-8"));
const post = (endpoint, body) => fetch("http://127.0.0.1:" + process.env.TRAMA_PORT + endpoint, {
  method: "POST", headers: { Authorization: "Bearer " + token }, body,
}).then(async res => res.status + " " + (await res.text()));
const answers = [];
// Not an object, though each of these is JSON; and one that is not JSON at all.
for (const body of ["null", '"text"', "[]", "7", "{ not json"]) answers.push(await post("/ctx/ready", body));
await tools.write("answers.json", JSON.stringify(answers));
await ctx.done();`,
  });

  const result = await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 10_000 });
  assert.equal(result.status, "done");
  const answers = readJson(join(projectDir, "answers.json"));
  for (const answer of answers.slice(0, 4)) assert.equal(answer, "400 The request body must be a JSON object");
  assert.equal(answers[4], "400 The request body is not valid JSON");
  // ready() was never called on the program's behalf.
  assert.equal(readFileSync(join(projectDir, "logs", "latest.jsonl"), "utf-8").includes('"ready"'), false);
});

test("a repair that worked takes the program's place in one move, keeping its permissions", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { scaffold: false, programSource: 'throw new Error("boom");' });
  chmodSync(join(projectDir, "program.ts"), 0o755);
  const fixed = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done();\n`;
  const originalRepair = llm.repair;
  llm.repair = async () => fixed;
  t.after(() => { llm.repair = originalRepair; });

  const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });
  assert.equal(result.status, "done");
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), fixed.trim());
  assert.equal(statSync(join(projectDir, "program.ts")).mode & 0o777, 0o755);
  assert.deepEqual(leftovers(projectDir), []);
});

// --- A repair that worked, and a project that will not take it ---

/** A project whose program fails, and a fix for it that writes state and a file. */
function repairableProject(t) {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { scaffold: false, programSource: 'throw new Error("boom");', state: { n: 1 } });
  const fixed = `import { ctx, tools } from "@trama-dev/runtime";
ctx.state.n = 2;
await tools.write("output.txt", "written by the fix");
await ctx.done();
`;
  const originalRepair = llm.repair;
  llm.repair = async () => fixed;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });
  return { projectDir, fixed };
}

test("a fix that cannot be put in place leaves nothing of its run in the project", async (t) => {
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const { projectDir } = repairableProject(t);
  const realRename = fs.renameSync;
  t.after(() => { fs.renameSync = realRename; syncBuiltinESMExports(); });

  // The one move that puts the program in place fails.
  fs.renameSync = (from, to) => {
    if (String(to) === join(realpathSync(projectDir), "program.ts")) throw new Error("cannot take its place");
    return realRename(from, to);
  };
  syncBuiltinESMExports();
  await assert.rejects(runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }), /cannot take its place/);

  // The fixed program ran to done — on a copy. The project has the old program, and so the old state.
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), 'throw new Error("boom");');
  assert.deepEqual(readJson(join(projectDir, "state.json")), { n: 1 });
  assert.equal(existsSync(join(projectDir, "output.txt")), false);
  assert.deepEqual(leftovers(projectDir), []);
});

test("a fix is put in place by one move only: the merge of what it wrote does not write the program", async (t) => {
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const { projectDir, fixed } = repairableProject(t);
  const realCopy = fs.copyFileSync;
  t.after(() => { fs.copyFileSync = realCopy; syncBuiltinESMExports(); });

  // Files are written where their paths lead, and the temp directory is reached through a link on some systems.
  const realDir = realpathSync(projectDir);
  const copiedOver = [];
  fs.copyFileSync = (from, to, ...rest) => {
    if (String(to).startsWith(realDir)) copiedOver.push(String(to).slice(realDir.length + 1));
    return realCopy(from, to, ...rest);
  };
  syncBuiltinESMExports();
  const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });

  assert.equal(result.status, "done");
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), fixed.trim());
  assert.deepEqual(readJson(join(projectDir, "state.json")).n, 2);
  assert.equal(copiedOver.includes("program.ts"), false, `copied into the project: ${copiedOver}`);
  assert.equal(copiedOver.includes("output.txt"), true);
});

test("a version whose line never reached the index is taken back, though the index cannot be read", { skip: process.getuid?.() === 0 }, (t) => {
  const projectDir = makeTempDir("trama-install-");
  const indexPath = join(projectDir, "history", "index.jsonl");
  t.after(() => { chmodSync(indexPath, 0o644); cleanupTempDir(projectDir); });
  createProjectFixture(projectDir, { programSource: "OLD" });
  writeText(indexPath, "");
  chmodSync(indexPath, 0o000);

  assert.throws(() => installValidatedProgram(projectDir, { source: "NEW" }, "update", "p"), { code: "EACCES" });
  assert.deepEqual(readdirSync(join(projectDir, "history")), ["index.jsonl"], "the version file written for it is gone");
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), "OLD");
});

test("null in the global config is a field left out, as it is in a project's", async (t) => {
  const fakeHome = makeTempDir("trama-home-");
  t.after(() => cleanupTempDir(fakeHome));
  writeJson(join(fakeHome, ".trama", "config.json"), { model: null, journalRuns: 3 });
  await withEnv({ HOME: fakeHome }, async () => {
    const config = loadConfig();
    assert.equal(typeof config.model, "string");
    assert.ok(config.model.length > 0);
    assert.equal(config.journalRuns, 3);
  });
});

// --- A program that may not be replaced ---

test("a program its owner made read-only is run; when it fails, no fix is asked for or tried", { skip: process.getuid?.() === 0 }, async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { scaffold: false, programSource: 'throw new Error("boom");' });
  chmodSync(join(projectDir, "program.ts"), 0o444);
  let asked = 0;
  const originalRepair = llm.repair;
  llm.repair = async () => { asked += 1; return `import { ctx } from "@trama-dev/runtime";\nawait ctx.done();\n`; };
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  // A fix could not become the program, so the model is not paid for one and none is run.
  const result = await runProgram({ projectDir, maxRepairAttempts: 2, timeout: 20_000 });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /no repair was tried\. The program cannot be replaced: .*program\.ts is read-only\.\n[\s\S]*boom/);
  assert.equal(asked, 0);
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), 'throw new Error("boom");');
});

test("a candidate is validated, and repaired, in a copy of a project whose own program is read-only", { skip: process.getuid?.() === 0 }, async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { scaffold: false, programSource: "OLD" });
  chmodSync(join(projectDir, "program.ts"), 0o444);
  const fixed = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done();\n`;
  const originalRepair = llm.repair;
  llm.repair = async () => fixed;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  // What the project's program may have done to it is said of the project. The copy's is the copy's own.
  const validated = await validateProgram(projectDir, createBackend(loadConfig()), 'throw new Error("the candidate fails");', {
    timeout: 20_000, maxRepairAttempts: 1,
  });
  assert.equal(validated.source, fixed.trim());
  assert.match(validated.repairedError, /the candidate fails/);

  // The project was not touched — and still will not take a new program.
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), "OLD");
  assert.equal(statSync(join(projectDir, "program.ts")).mode & 0o777, 0o444);
  assert.throws(() => installValidatedProgram(projectDir, validated, "update", "p"), /The program cannot be replaced: .*program\.ts is read-only/);
  assert.deepEqual(leftovers(projectDir), []);
});

// --- What a repair leaves as the program ---

test("the program a repair leaves is the program as its run left it", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { scaffold: false, programSource: 'throw new Error("boom");' });
  const next = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ generation: 2 });\n`;
  // The fix writes its own successor, as a program that programs itself does.
  const fixed = `import { ctx } from "@trama-dev/runtime";
import { writeFileSync } from "fs";
writeFileSync("program.ts", ${JSON.stringify(next)});
await ctx.done({ generation: 1 });
`;
  const originalRepair = llm.repair;
  llm.repair = async () => fixed;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });
  assert.deepEqual(result.result, { generation: 1 });
  // In an ordinary run the program it wrote would be the project's program. It is here too —
  // and it is what goes on record as the repair.
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), next);
  assert.equal(readFileSync(join(projectDir, "history", "0002.ts"), "utf-8"), next);
  assert.deepEqual(leftovers(projectDir), []);
});

test("a repair of a program that is a link inside the project goes through the link, and nothing else writes it", async (t) => {
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const { projectDir, fixed } = repairableProject(t);
  rmSync(join(projectDir, "program.ts"));
  writeText(join(projectDir, "src", "main.ts"), 'throw new Error("boom");');
  symlinkSync(join("src", "main.ts"), join(projectDir, "program.ts"));
  const realCopy = fs.copyFileSync;
  t.after(() => { fs.copyFileSync = realCopy; syncBuiltinESMExports(); });

  const realDir = realpathSync(projectDir);
  const copiedOver = [];
  fs.copyFileSync = (from, to, ...rest) => {
    if (String(to).startsWith(realDir)) copiedOver.push(String(to).slice(realDir.length + 1));
    return realCopy(from, to, ...rest);
  };
  syncBuiltinESMExports();
  const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });

  assert.equal(result.status, "done");
  assert.equal(lstatSync(join(projectDir, "program.ts")).isSymbolicLink(), true);
  assert.equal(readFileSync(join(projectDir, "src", "main.ts"), "utf-8"), fixed.trim());
  // The program was put in place once, by the one move. The merge carries what the run did, and
  // putting the fix into the copy is not something the run did — under whatever name the file has.
  // (What the merge writes into a file is made ready beside it first, under a name of the merge's own.)
  const madeReady = (path) => /^\.trama-tmp-[0-9a-f]{12}$/.test(path);
  assert.deepEqual(copiedOver.filter(path => path !== "output.txt" && path !== "state.json" && !path.startsWith("logs/") && !madeReady(path)), []);
  assert.deepEqual(copiedOver.filter(path => path.startsWith("src/")), []);
  assert.equal(copiedOver.includes("output.txt"), true);
  assert.deepEqual(readJson(join(projectDir, "state.json")).n, 2);
});

// --- What crosses the bridge ---

test("what a call gives that is of its kind, and still no such thing, is the request's fault — said before anything is done", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { ctx, tools } from "@trama-dev/runtime";
import { readFileSync } from "fs";
const { token } = JSON.parse(readFileSync(process.env.TRAMA_INIT, "utf-8"));
const post = (endpoint, body) => fetch("http://127.0.0.1:" + process.env.TRAMA_PORT + endpoint, {
  method: "POST", headers: { Authorization: "Bearer " + token }, body: JSON.stringify(body),
}).then(async res => res.status + " " + (await res.text()));
const answers = [];
for (const [endpoint, body] of [
  // A number that is no time, and none that is a count of attempts: the run is not looked for.
  ["/run/program", { projectDir: "/nowhere", timeout: 0 }],
  ["/run/program", { projectDir: "/nowhere", timeout: -1 }],
  ["/run/program", { projectDir: "/nowhere", maxRepairAttempts: 1.5 }],
  ["/run/program", { projectDir: "/nowhere", maxRepairAttempts: -1 }],
  // Headers are names and their text: nothing is asked for.
  ["/tools/fetch", { url: "http://127.0.0.1:1/", headers: { "X-Count": 7 } }],
  ["/tools/fetch", { url: "http://127.0.0.1:1/", headers: { Accept: "text/plain", "X-List": ["a"] } }],
]) answers.push(await post(endpoint, body));
await tools.write("answers.json", JSON.stringify(answers));
await ctx.done();`,
  });

  const result = await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 20_000 });
  assert.equal(result.status, "done");
  assert.deepEqual(readJson(join(projectDir, "answers.json")), [
    "400 Invalid timeout: 0. Must be a positive number.",
    "400 Invalid timeout: -1. Must be a positive number.",
    "400 Invalid maxRepairAttempts: 1.5. Must be a non-negative integer.",
    "400 Invalid maxRepairAttempts: -1. Must be a non-negative integer.",
    "400 Invalid field: headers (X-Count: expected string, got number)",
    "400 Invalid field: headers (X-List: expected string, got an array)",
  ]);
});

test("the bridge holds every field of a call to the kind it is declared as", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { ctx, tools } from "@trama-dev/runtime";
import { readFileSync } from "fs";
const { token } = JSON.parse(readFileSync(process.env.TRAMA_INIT, "utf-8"));
const post = (endpoint, body) => fetch("http://127.0.0.1:" + process.env.TRAMA_PORT + endpoint, {
  method: "POST", headers: { Authorization: "Bearer " + token }, body: JSON.stringify(body),
}).then(async res => res.status + " " + (await res.text()));
const answers = [];
for (const [endpoint, body] of [
  ["/tools/shell", { command: "true", cwd: 7 }],
  ["/tools/shell", { command: "true", timeout: "soon" }],
  ["/agent/instruct", { prompt: "p", system: 7 }],
  ["/tools/fetch", { url: "http://127.0.0.1:1/", headers: 7 }],
  ["/workspace/observe", { pattern: "a", dir: "/nowhere", expect: "one" }],
  ["/run/program", { projectDir: "/nowhere", timeout: "soon" }],
  ["/run/program", { projectDir: "/nowhere", maxRepairAttempts: "many" }],
  ["/ctx/done", { state: [] }],
  // An optional field given as null was left out. A field the call does not declare is refused: nothing would come of it.
  ["/tools/shell", { command: "echo carried out", cwd: null, timeout: null }],
  ["/tools/shell", { command: "echo not carried out", stdio: "inherit" }],
  ["/agent/generate", { prompt: "p", schema: {}, tool: [] }],
  ["/agent/generate", { prompt: "p", schema: {}, tools: "read" }],
  // (Also one that every object has by birth, and one given as nothing. Of several, the first is named.)
  ["/tools/shell", { command: "echo not carried out", toString: 1 }],
  ["/tools/shell", { command: "echo not carried out", input: null, detached: true }],
  // Variables are an object of names and their text. (Of a name that is none, what follows a "=" is not said back: it is a value.)
  ["/tools/shell", { command: "true", env: "A=1" }],
  ["/tools/shell", { command: "true", env: { A: 1 } }],
  ["/tools/shell", { command: "true", env: { "A=B": "x" } }],
  ["/run/program", { projectDir: "/nowhere", env: { A: null } }],
]) answers.push(await post(endpoint, body));
await tools.write("answers.json", JSON.stringify(answers));
await ctx.done();`,
  });

  const result = await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 20_000 });
  assert.equal(result.status, "done");
  assert.deepEqual(readJson(join(projectDir, "answers.json")), [
    "400 Invalid field: cwd (expected string or undefined)",
    "400 Invalid field: timeout (expected number or undefined)",
    "400 Invalid field: system (expected string or undefined)",
    "400 Invalid field: headers (expected object or undefined)",
    "400 Invalid field: expect (expected number or undefined)",
    "400 Invalid field: timeout (expected number or undefined)",
    "400 Invalid field: maxRepairAttempts (expected number or undefined)",
    "400 Missing or invalid field: state (expected object)",
    '200 {"result":{"exitCode":0,"stdout":"carried out\\n","stderr":""}}',
    "400 Unknown field: stdio (this call takes: command, cwd, timeout, env)",
    "400 Unknown field: tool (this call takes: prompt, schema, system, model, thinking, tools, skills, extensions, cutOff, workspace)",
    "400 Invalid field: tools (expected strings or tools or undefined)",
    "400 Unknown field: toString (this call takes: command, cwd, timeout, env)",
    "400 Unknown field: input (this call takes: command, cwd, timeout, env)",
    "400 Invalid field: env (expected object or undefined)",
    '400 Invalid field: env gives "A" what is not text a variable can hold',
    '400 Invalid field: env has a name no variable can have: "A=…"',
    '400 Invalid field: env gives "A" what is not text a variable can hold',
  ]);
});

test("a number JSON cannot carry is refused where the call is made, not sent on as a field left out", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  const other = makeTempDir("trama-runner-");
  t.after(() => { cleanupTempDir(projectDir); cleanupTempDir(other); });
  createProjectFixture(other, { scaffold: false, programSource: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done();\n` });
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { ctx, tools } from "@trama-dev/runtime";
import { runProgram } from "@trama-dev/runtime/runner";
const said = (call) => call().then(() => "carried out", err => err.message);
const outcome = {
  shell: await said(() => tools.shell("true", { timeout: Infinity })),
  run: await said(() => runProgram({ projectDir: ${JSON.stringify(other)}, timeout: NaN })),
  args: await said(() => runProgram({ projectDir: ${JSON.stringify(other)}, args: { limit: -Infinity } })),
  list: await said(() => runProgram({ projectDir: ${JSON.stringify(other)}, args: { limits: [1, NaN] } })),
};
// A log line is not a call that does anything: it takes what it is given, as JSON makes of it.
await ctx.log("numbers", { n: NaN });
await ctx.done(outcome);`,
  });

  const result = await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 20_000 });
  assert.deepEqual(result.result, {
    shell: "timeout is Infinity, which cannot be sent to the runner (/tools/shell)",
    run: "timeout is NaN, which cannot be sent to the runner (/run/program)",
    args: "limit is -Infinity, which cannot be sent to the runner (/run/program)",
    list: "item 1 of a list is NaN, which cannot be sent to the runner (/run/program)",
  });
  const logged = readFileSync(join(projectDir, "logs", "latest.jsonl"), "utf-8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(logged.find(line => line.message === "numbers").data, { n: null });
  // Outside a program the same run is refused too, by the runner itself.
  await assert.rejects(runProgram({ projectDir: other, timeout: NaN }), /Invalid timeout: NaN/);
});

test("a project nothing can be created in is run; when its program fails, no fix is asked for", { skip: process.getuid?.() === 0 }, async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { programSource: 'throw new Error("boom");' });
  ensureProjectScaffold(projectDir); // everything a run needs is there already
  chmodSync(projectDir, 0o555);
  let asked = 0;
  const originalRepair = llm.repair;
  llm.repair = async () => { asked += 1; return `import { ctx } from "@trama-dev/runtime";\nawait ctx.done();\n`; };
  t.after(() => { llm.repair = originalRepair; chmodSync(projectDir, 0o755); cleanupTempDir(projectDir); });

  // A new program is a new file beside the old one. Where none can be made, a fix has nowhere to go.
  const result = await runProgram({ projectDir, maxRepairAttempts: 2, timeout: 20_000 });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /no repair was tried\. The program cannot be replaced: nothing can be created in /);
  assert.equal(asked, 0);
});

test("a candidate that removes its own program.ts while it is validated is still the candidate that ran", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { scaffold: false, programSource: "OLD" });
  const candidate = `import { ctx } from "@trama-dev/runtime";
import { rmSync } from "fs";
rmSync("program.ts");
await ctx.done();`;

  const validated = await validateProgram(projectDir, createBackend(loadConfig()), candidate, {
    timeout: 20_000, maxRepairAttempts: 0,
  });
  assert.equal(validated.source, candidate);
});

// --- What a copy of a project is ---

/** The copies of projects there are in the temp directory right now. */
const copiesInTemp = () => readdirSync(tmpdir()).filter(name => /^trama-(repair|staged|validate)-/.test(name));

test("a pipe or a socket left in a project is no part of its copies: the program is repaired and validated all the same", async (t) => {
  const { projectDir, fixed } = repairableProject(t);
  execFileSync("mkfifo", [join(projectDir, "events.pipe")]);
  // A socket's path may be no longer than the system allows; a temp directory's can be.
  const server = createServer();
  const listening = await new Promise(resolve => {
    server.once("error", () => resolve(false));
    server.listen(join(projectDir, "app.sock"), () => resolve(true));
  });
  t.after(() => new Promise(resolve => listening ? server.close(resolve) : resolve()));
  if (!listening) t.diagnostic("no socket could be made here (the path is too long for one): only the pipe is tested");

  const validated = await validateProgram(projectDir, createBackend(loadConfig()), fixed, {
    timeout: 20_000, maxRepairAttempts: 0,
  });
  assert.equal(validated.source, fixed); // as given: a candidate is not a model's reply, and is not trimmed

  const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });
  assert.equal(result.status, "done");
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), fixed.trim());
  assert.equal(readFileSync(join(projectDir, "output.txt"), "utf-8"), "written by the fix");
  // Neither was touched, and neither was taken for something the run removed.
  assert.equal(lstatSync(join(projectDir, "events.pipe")).isFIFO(), true);
  if (listening) assert.equal(lstatSync(join(projectDir, "app.sock")).isSocket(), true);
});

test("a copy of a project is as the project is: links leading where they lead, files and directories with what they allow, no journals", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { scaffold: false, programSource: 'throw new Error("boom");' });
  writeText(join(projectDir, ".hidden"), "a dotfile");
  writeText(join(projectDir, "bin", "tool.sh"), "#!/bin/sh");
  chmodSync(join(projectDir, "bin", "tool.sh"), 0o750);
  mkdirSync(join(projectDir, "empty", "inside"), { recursive: true });
  mkdirSync(join(projectDir, "private"));
  chmodSync(join(projectDir, "private"), 0o700);
  symlinkSync("bin/tool.sh", join(projectDir, "to-file"));
  symlinkSync("bin", join(projectDir, "to-dir"));
  symlinkSync("../nowhere/at-all", join(projectDir, "dangling"));
  symlinkSync("/etc/hosts", join(projectDir, "absolute"));
  // The fix reports what it finds where it runs, which is the copy. What it writes is merged back.
  const fixed = `import { ctx } from "@trama-dev/runtime";
import { lstatSync, readlinkSync, existsSync, readdirSync, writeFileSync } from "fs";
const mode = (path) => (lstatSync(path).mode & 0o777).toString(8);
writeFileSync("found.json", JSON.stringify({
  hidden: existsSync(".hidden"),
  toolMode: mode("bin/tool.sh"),
  privateMode: mode("private"),
  empty: readdirSync("empty"),
  emptyInside: readdirSync("empty/inside"),
  links: ["to-file", "to-dir", "dangling", "absolute"].map(name => lstatSync(name).isSymbolicLink() && readlinkSync(name)),
  logs: readdirSync("logs"),
}));
await ctx.done();
`;
  const originalRepair = llm.repair;
  llm.repair = async () => fixed;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });
  assert.equal(result.status, "done");
  // The run has a journal by now, so the project has logs/journal — and the copy did not.
  assert.equal(existsSync(join(projectDir, "logs", "journal")), true);
  assert.deepEqual(readJson(join(projectDir, "found.json")), {
    hidden: true,
    toolMode: "750",
    privateMode: "700",
    empty: ["inside"],
    emptyInside: [],
    // Kept as written — but for the one that leaves the project by "..": from the copy that would be
    // somewhere else, so it is made to say where it leads from here.
    links: ["bin/tool.sh", "bin", join(realpathSync(projectDir), "..", "nowhere/at-all"), "/etc/hosts"],
    logs: ["latest.jsonl"],
  });
  // What the run did not touch is as it was, in the project.
  assert.equal(readlinkSync(join(projectDir, "dangling")), "../nowhere/at-all");
});

test("a fix cannot do in a copy what it could not do in the project: writing where the project forbids it fails the fix", { skip: process.getuid?.() === 0 }, async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { scaffold: false, programSource: 'throw new Error("boom");' });
  writeText(join(projectDir, "out", "deep", "sample.txt"), "kept");
  chmodSync(join(projectDir, "out", "deep"), 0o555);
  chmodSync(join(projectDir, "out"), 0o555);
  const originalRepair = llm.repair;
  llm.repair = async () => `import { ctx, tools } from "@trama-dev/runtime";
await tools.write("out/result.txt", "a result");
await ctx.done({ wrote: "out/result.txt" });
`;
  const before = new Set(copiesInTemp());
  t.after(() => {
    llm.repair = originalRepair;
    chmodSync(join(projectDir, "out"), 0o755);
    chmodSync(join(projectDir, "out", "deep"), 0o755);
    cleanupTempDir(projectDir);
  });

  // Were the copy more open than the project, the fix would be done there, installed — and its
  // result dropped where the merge could not write it.
  const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /EACCES/);
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), 'throw new Error("boom");');
  // The copies held directories that may not be written to, and are gone all the same.
  assert.deepEqual(copiesInTemp().filter(name => !before.has(name)), []);
});

test("a copy a run has closed against writing is removed all the same", { skip: process.getuid?.() === 0 }, async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { scaffold: false, programSource: 'throw new Error("boom");' });
  const originalRepair = llm.repair;
  llm.repair = async () => `import { ctx } from "@trama-dev/runtime";
import { chmodSync, mkdirSync, writeFileSync } from "fs";
mkdirSync("sealed/deeper", { recursive: true });
writeFileSync("sealed/deeper/file.txt", "sealed in");
chmodSync("sealed/deeper", 0o500);
chmodSync("sealed", 0o500);
await ctx.done();
`;
  const before = new Set(copiesInTemp());
  t.after(() => {
    llm.repair = originalRepair;
    for (const dir of ["sealed", "sealed/deeper"]) if (existsSync(join(projectDir, dir))) chmodSync(join(projectDir, dir), 0o755);
    cleanupTempDir(projectDir);
  });

  const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });
  assert.equal(result.status, "done");
  assert.equal(readFileSync(join(projectDir, "sealed", "deeper", "file.txt"), "utf-8"), "sealed in");
  // The project's directories are closed as the run closed them: what it did to what they allow arrives too.
  for (const dir of ["sealed", "sealed/deeper"]) assert.equal(statSync(join(projectDir, dir)).mode & 0o777, 0o500, dir);
  assert.deepEqual(copiesInTemp().filter(name => !before.has(name)), []);
});

test("a temp directory inside the project is no place for a copy of it: no fix is asked for, and nothing is copied into itself", async (t) => {
  const { projectDir } = repairableProject(t);
  mkdirSync(join(projectDir, "tmp"));
  let asked = 0;
  const fix = llm.repair;
  llm.repair = async (...args) => { asked += 1; return fix(...args); };

  const result = await withEnv({ TMPDIR: join(projectDir, "tmp") }, () => runProgram({ projectDir, maxRepairAttempts: 2, timeout: 20_000 }));
  assert.equal(result.status, "failed");
  assert.match(result.reason, /boom[\s\S]*No fix came back: A copy of .* cannot be made inside it/);
  assert.equal(asked, 0);
  // (The loader that runs program.ts keeps a cache of its own there.)
  assert.deepEqual(readdirSync(join(projectDir, "tmp")).filter(name => name.startsWith("trama-")), []);
});

test("a project that cannot be copied is not repaired: the run fails with the reason, and no fix is asked for", { skip: process.getuid?.() === 0 }, async (t) => {
  const { projectDir } = repairableProject(t);
  writeText(join(projectDir, "secret.txt"), "nobody may read this");
  chmodSync(join(projectDir, "secret.txt"), 0o000);
  let asked = 0;
  const fix = llm.repair;
  llm.repair = async (...args) => { asked += 1; return fix(...args); };
  const before = new Set(copiesInTemp());

  // The agent that writes a fix works in a copy. Where none can be made, that is why no fix came back —
  // a result of the run, not an exception from it.
  const result = await runProgram({ projectDir, maxRepairAttempts: 2, timeout: 20_000 });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /boom[\s\S]*No fix came back: EACCES/);
  assert.equal(asked, 0);
  assert.deepEqual(copiesInTemp().filter(name => !before.has(name)), []);
});

test("a program that is a link into a directory still to be made needs somewhere that directory can be made", { skip: process.getuid?.() === 0 }, (t) => {
  const projectDir = makeTempDir("trama-install-");
  t.after(() => { chmodSync(projectDir, 0o755); cleanupTempDir(projectDir); });
  createProjectFixture(projectDir, { programSource: "OLD" });
  rmSync(join(projectDir, "program.ts"));
  symlinkSync(join("src", "main.ts"), join(projectDir, "program.ts"));
  chmodSync(projectDir, 0o555);

  // Asked of the nearest directory that is there: it is where the first new thing would be made.
  assert.throws(() => installValidatedProgram(projectDir, { source: "NEW" }, "update", "p"),
    { code: "EACCES", message: /The program cannot be replaced: nothing can be created in / });
  assert.deepEqual(historyOf(projectDir), { files: [], reasons: [] });

  chmodSync(projectDir, 0o755);
  installValidatedProgram(projectDir, { source: "NEW" }, "update", "p");
  assert.equal(readFileSync(join(projectDir, "src", "main.ts"), "utf-8"), "NEW");
});

// --- A pipe where the runtime writes ---

test("a program that puts a pipe where its state or its log goes is told so, and its runner is not held up", { skip: process.getuid?.() === 0 }, async (t) => {
  const fakeHome = makeTempDir("trama-home-");
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => { cleanupTempDir(fakeHome); cleanupTempDir(projectDir); });
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { ctx } from "@trama-dev/runtime";
import { execFileSync } from "child_process";
import { rmSync, writeFileSync } from "fs";
const said = (call) => call().then(() => "carried out", err => err.message);
const pipeAt = (path) => { rmSync(path, { force: true }); execFileSync("mkfifo", [path]); };
pipeAt("state.json");
const checkpoint = await said(() => ctx.checkpoint());
rmSync("state.json");
pipeAt("logs/latest.jsonl");
const log = await said(() => ctx.log("into the pipe"));
rmSync("logs/latest.jsonl");
writeFileSync("verdict.json", JSON.stringify({ checkpoint, log }));
await ctx.done();`,
  });

  // In a process of its own: writing to a pipe nobody reads never returns, and takes with it
  // the timeout that would have ended the run.
  const { child, exited } = startRunnerProcess(fakeHome, projectDir);
  const ended = await Promise.race([exited, new Promise(resolve => setTimeout(() => resolve(null), 20_000).unref())]);
  if (ended === null) child.kill("SIGKILL");
  assert.notEqual(ended, null, "the runner was held up");
  const verdict = readJson(join(projectDir, "verdict.json"));
  assert.match(verdict.checkpoint, /Not a file or a directory: state\.json/);
  assert.match(verdict.log, /Not a file or a directory: logs\/latest\.jsonl/);
});

// --- Where the runtime writes, and what counts as the same place ---

test("the links to the runtime are put inside the project: a node_modules that leads elsewhere is refused, not followed", (t) => {
  for (const linked of ["node_modules", join("node_modules", "@trama-dev")]) {
    const projectDir = makeTempDir("trama-runner-");
    const outside = makeTempDir("trama-outside-");
    const theirs = makeTempDir("trama-outside-");
    t.after(() => { cleanupTempDir(projectDir); cleanupTempDir(outside); cleanupTempDir(theirs); });
    createProjectFixture(projectDir, { scaffold: false });
    // Out there, somebody has a link of their own under the very name the runtime would use.
    const there = linked === "node_modules" ? join(outside, "@trama-dev") : outside;
    mkdirSync(there, { recursive: true });
    symlinkSync(theirs, join(there, "runtime"));
    mkdirSync(join(projectDir, linked, ".."), { recursive: true });
    symlinkSync(outside, join(projectDir, linked));

    assert.throws(() => ensureProjectScaffold(projectDir), /Path escapes project directory via symlink: node_modules\/@trama-dev/);
    assert.deepEqual(readdirSync(there), ["runtime"], "nothing was added out there");
    assert.equal(realpathSync(join(there, "runtime")), realpathSync(theirs), "and their link is as it was");
  }
});

test("a project's journals stay out of its copies wherever logs/journal really is", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { scaffold: false, programSource: 'throw new Error("boom");' });
  // logs is a link to a directory elsewhere in the project: the journals are in data/logs/journal.
  mkdirSync(join(projectDir, "data", "logs"), { recursive: true });
  symlinkSync(join("data", "logs"), join(projectDir, "logs"));
  const originalRepair = llm.repair;
  llm.repair = async () => `import { ctx } from "@trama-dev/runtime";
import { existsSync, writeFileSync } from "fs";
writeFileSync("found.json", JSON.stringify(["logs/journal", "data/logs/journal"].map(dir => existsSync(dir))));
await ctx.done();
`;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });
  assert.equal(result.status, "done");
  assert.equal(readdirSync(join(projectDir, "data", "logs", "journal")).length, 1, "the run was recorded, through the link");
  assert.deepEqual(readJson(join(projectDir, "found.json")), [false, false]);
});

test("a temp directory inside the project is known for what it is, however it is spelled", async (t) => {
  const parent = makeTempDir("trama-runner-");
  const projectDir = join(parent, "MyProject");
  const fixed = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done();\n`;
  createProjectFixture(projectDir, { scaffold: false, programSource: 'throw new Error("boom");' });
  mkdirSync(join(projectDir, "tmp"));
  const inOtherLetters = join(parent, "myproject", "tmp");
  let asked = 0;
  const originalRepair = llm.repair;
  llm.repair = async () => { asked += 1; return fixed; };
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(parent); });
  if (!existsSync(inOtherLetters)) return t.skip("this file system tells upper case from lower");

  const result = await withEnv({ TMPDIR: inOtherLetters }, () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.equal(result.status, "failed");
  // Refused where the walk came to it — not after the project had been copied into itself as deep as a path can go.
  assert.match(result.reason, /No fix came back: A copy of .* cannot be made inside it/);
  assert.equal(asked, 0);
});

// --- What a fix's run wrote, and what of it reached the project ---

test("a file a fix put a new one in place of arrives as it did so, though the old one could not be written to", { skip: process.getuid?.() === 0 }, async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { scaffold: false, programSource: 'throw new Error("boom");' });
  for (const name of ["replaced.txt", "renamed-over.txt"]) {
    writeText(join(projectDir, name), "OLD");
    chmodSync(join(projectDir, name), 0o444);
  }
  // The other way round: a file that may be written to, in a directory that may not.
  writeText(join(projectDir, "sealed", "inside.txt"), "OLD");
  chmodSync(join(projectDir, "sealed"), 0o555);
  const originalRepair = llm.repair;
  llm.repair = async () => `import { ctx } from "@trama-dev/runtime";
import { renameSync, rmSync, writeFileSync } from "fs";
rmSync("replaced.txt");
writeFileSync("replaced.txt", "NEW, in a new file", { mode: 0o640 });
writeFileSync("next.txt", "NEW, moved into place");
renameSync("next.txt", "renamed-over.txt");
writeFileSync("sealed/inside.txt", "NEW, written into");
await ctx.done();
`;
  t.after(() => { llm.repair = originalRepair; chmodSync(join(projectDir, "sealed"), 0o755); cleanupTempDir(projectDir); });

  // Each of these the program may do in the project itself. Tried in a copy, they have to arrive too.
  const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.equal(result.status, "done");
  assert.equal(readFileSync(join(projectDir, "replaced.txt"), "utf-8"), "NEW, in a new file");
  assert.equal(statSync(join(projectDir, "replaced.txt")).mode & 0o777, 0o640 & ~process.umask(), "a new file, with the new file's permissions");
  assert.equal(readFileSync(join(projectDir, "renamed-over.txt"), "utf-8"), "NEW, moved into place");
  assert.equal(readFileSync(join(projectDir, "sealed", "inside.txt"), "utf-8"), "NEW, written into");
  assert.deepEqual(messages.filter(line => line.includes("did not reach the project")), []);
  assert.deepEqual(leftovers(projectDir), []);
});

test("what a fix's run wrote that did not reach the project is said, and is on record", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { scaffold: false, programSource: 'throw new Error("boom");' });
  writeText(join(projectDir, "report.txt"), "as it was");
  const real = join(realpathSync(projectDir), "report.txt");
  const originalRepair = llm.repair;
  // While it runs in its copy, the project's own file changes under it — here by its own hand, to be sure of the moment.
  llm.repair = async () => `import { ctx } from "@trama-dev/runtime";
import { writeFileSync } from "fs";
writeFileSync("report.txt", "what the run wrote");
writeFileSync("arrived.txt", "this one arrives");
writeFileSync(${JSON.stringify(real)}, "changed by someone else meanwhile, and longer");
await ctx.done();
`;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  // The run is done, and the other's change is kept — as before. What is new is that it is not kept quiet.
  assert.equal(result.status, "done");
  assert.equal(readFileSync(real, "utf-8"), "changed by someone else meanwhile, and longer");
  assert.equal(readFileSync(join(projectDir, "arrived.txt"), "utf-8"), "this one arrives");
  assert.ok(messages.some(line => /1 change\(s\) the repair made did not reach the project/.test(line)), messages.join("\n"));
  assert.ok(messages.some(line => /report\.txt — it was changed or removed in the project meanwhile/.test(line)), messages.join("\n"));

  const [journal] = readdirSync(join(projectDir, "logs", "journal"));
  const records = readFileSync(join(projectDir, "logs", "journal", journal), "utf-8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(records.find(record => record.kind === "unmerged").files,
    [{ path: "report.txt", why: "it was changed or removed in the project meanwhile" }]);
  // And whoever reads the journal is told.
  const shown = await captureConsole("log", () => printJournals(projectDir, "the-project", {}));
  assert.ok(shown.messages.some(line => /1 change\(s\) it made did not reach the project/.test(line)), shown.messages.join("\n"));
  assert.ok(shown.messages.some(line => /report\.txt — it was changed or removed/.test(line)), shown.messages.join("\n"));
});

test("what a fix did to its own program.ts is not reported as work that did not arrive: the program is installed, not merged", async (t) => {
  const next = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ generation: 2 });\n`;
  const rewrites = `import { ctx } from "@trama-dev/runtime";
import { writeFileSync } from "fs";
writeFileSync("program.ts", ${JSON.stringify(next)});
await ctx.done();
`;
  const removes = `import { ctx } from "@trama-dev/runtime";
import { rmSync } from "fs";
rmSync("program.ts");
await ctx.done();
`;
  const originalRepair = llm.repair;
  t.after(() => { llm.repair = originalRepair; });
  for (const [fixed, left] of [[rewrites, next], [removes, removes.trim()]]) {
    const projectDir = makeTempDir("trama-runner-");
    t.after(() => cleanupTempDir(projectDir));
    createProjectFixture(projectDir, { scaffold: false, programSource: 'throw new Error("boom");' });
    llm.repair = async () => fixed;

    const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
    assert.equal(result.status, "done");
    assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), left);
    assert.deepEqual(messages.filter(line => line.includes("did not reach the project")), []);
  }
});

// --- A copy stands on its own ---

test("a link that names a place in the project by its full path leads, in a copy, to the same place in the copy", async (t) => {
  const projectDir = realpathSync(makeTempDir("trama-runner-"));
  createProjectFixture(projectDir, { scaffold: false, programSource: 'throw new Error("boom");' });
  writeText(join(projectDir, "data", "x.txt"), "AS IT WAS");
  symlinkSync(join(projectDir, "data"), join(projectDir, "by-full-path"));
  // The links to the runtime are made in a directory reached the same way.
  mkdirSync(join(projectDir, "vendor"));
  symlinkSync(join(projectDir, "vendor"), join(projectDir, "node_modules"));
  const originalRepair = llm.repair;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  // A fix that fails after writing through the link. Tried in a copy, it must leave the project alone.
  llm.repair = async () => `import { writeFileSync } from "fs";
writeFileSync("by-full-path/x.txt", "written by a fix that then fails");
throw new Error("still broken");
`;
  const failed = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });
  assert.equal(failed.status, "failed");
  assert.match(failed.reason, /still broken/);
  assert.equal(readFileSync(join(projectDir, "data", "x.txt"), "utf-8"), "AS IT WAS");

  // And one that works runs — its node_modules is inside the copy, as the project's is inside the project —
  // and what it wrote through the link arrives where the link leads.
  llm.repair = async () => `import { ctx } from "@trama-dev/runtime";
import { writeFileSync } from "fs";
writeFileSync("by-full-path/x.txt", "written by the fix");
await ctx.done();
`;
  const done = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });
  assert.equal(done.status, "done");
  assert.equal(readFileSync(join(projectDir, "data", "x.txt"), "utf-8"), "written by the fix");
  assert.equal(lstatSync(join(projectDir, "by-full-path")).isSymbolicLink(), true);
});

test("a project whose journals cannot be kept is still repaired: it has none to leave out of a copy", async (t) => {
  const { projectDir, fixed } = repairableProject(t);
  const outside = makeTempDir("trama-outside-");
  t.after(() => cleanupTempDir(outside));
  mkdirSync(join(projectDir, "logs"));
  symlinkSync(outside, join(projectDir, "logs", "journal"));

  const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.equal(result.status, "done");
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), fixed.trim());
  assert.ok(messages.some(line => line.includes("this run is not being recorded")));
  assert.deepEqual(readdirSync(outside), []);
});

test("a journal this process is writing is known for its own, however the project is named", (t) => {
  const parent = realpathSync(makeTempDir("trama-runner-"));
  t.after(() => cleanupTempDir(parent));
  const projectDir = join(parent, "MyProject");
  createProjectFixture(projectDir);
  const inOtherLetters = join(parent, "myproject");
  if (!existsSync(inOtherLetters)) return t.skip("this file system tells upper case from lower");

  const first = openJournal(projectDir, 1, {});
  // A second run of the same project, named in other letters, makes room for itself — one journal is kept.
  const second = openJournal(inOtherLetters, 1, {});
  t.after(() => { first.close(); second.close(); });
  assert.equal(existsSync(first.path), true, "the journal still being written was removed to make room");
});

// --- What a repaired run did reaches the project — all of it, or it is said ---

const BOOM = 'throw new Error("boom");';
const fixThat = (does) => async () => `import { ctx } from "@trama-dev/runtime";\nimport * as fs from "fs";\n${does}\nawait ctx.done();\n`;

test("what a repaired run did to directories, links and permissions reaches the project like what it did to files", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { scaffold: false, programSource: BOOM });
  writeText(join(projectDir, "becomes-a-link.txt"), "PRECIOUS");
  writeText(join(projectDir, "becomes-a-dir.txt"), "PRECIOUS");
  writeText(join(projectDir, "target.txt"), "T");
  writeText(join(projectDir, "config", "settings.json"), "{}");
  writeText(join(projectDir, "old", "deep", "f.txt"), "f");
  writeText(join(projectDir, "run.sh"), "#!/bin/sh\n");
  writeText(join(projectDir, "count.txt"), "1");
  const originalRepair = llm.repair;
  llm.repair = fixThat(`
fs.rmSync("becomes-a-link.txt"); fs.symlinkSync("target.txt", "becomes-a-link.txt");
fs.rmSync("becomes-a-dir.txt"); fs.mkdirSync("becomes-a-dir.txt");
fs.rmSync("config", { recursive: true }); fs.writeFileSync("config", "v2");
fs.mkdirSync("cache");
fs.rmSync("old", { recursive: true });
fs.chmodSync("run.sh", 0o755);
fs.symlinkSync(process.cwd() + "/target.txt", "latest");
fs.mkdirSync("sealed"); fs.writeFileSync("sealed/inside.txt", "in"); fs.chmodSync("sealed", 0o555);
const { atime, mtime } = fs.statSync("count.txt"); fs.writeFileSync("count.txt", "2"); fs.utimesSync("count.txt", atime, mtime);
`);
  t.after(() => { llm.repair = originalRepair; chmodSync(join(projectDir, "sealed"), 0o755); cleanupTempDir(projectDir); });

  const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.equal(result.status, "done");
  assert.deepEqual(messages.filter(line => line.includes("did not reach the project")), []);
  const at = (name) => join(projectDir, name);
  assert.equal(lstatSync(at("becomes-a-link.txt")).isSymbolicLink(), true);
  assert.equal(readFileSync(at("becomes-a-link.txt"), "utf-8"), "T");
  assert.deepEqual(readdirSync(at("becomes-a-dir.txt")), []);
  assert.equal(readFileSync(at("config"), "utf-8"), "v2");
  assert.deepEqual(readdirSync(at("cache")), []);
  assert.equal(existsSync(at("old")), false);
  assert.equal(statSync(at("run.sh")).mode & 0o777, 0o755);
  // A link the run made by its working directory's full path names the project, not the copy that is gone.
  assert.equal(realpathSync(at("latest")), join(realpathSync(projectDir), "target.txt"));
  assert.equal(statSync(at("sealed")).mode & 0o777, 0o555);
  assert.equal(readFileSync(at("sealed/inside.txt"), "utf-8"), "in");
  assert.equal(readFileSync(at("count.txt"), "utf-8"), "2", "a change that kept the file's size and times");
});

test("a repaired run that closes a directory costs the project nothing that is in it: it is closed there too, with what the run left in it", { skip: process.getuid?.() === 0 }, async (t) => {
  // 0o400: the names in it can be listed, and none of them looked at. 0o300: not listed either.
  for (const mode of ["0o400", "0o300"]) {
    const projectDir = makeTempDir("trama-runner-");
    createProjectFixture(projectDir, { scaffold: false, programSource: BOOM });
    writeText(join(projectDir, "sub", "a.txt"), "A");
    writeText(join(projectDir, "sub", "b.txt"), "B");
    const originalRepair = llm.repair;
    llm.repair = fixThat(`fs.writeFileSync("sub/c.txt", "C"); fs.rmSync("sub/b.txt"); fs.chmodSync("sub", ${mode});`);
    t.after(() => { llm.repair = originalRepair; chmodSync(join(projectDir, "sub"), 0o755); cleanupTempDir(projectDir); });

    const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
    assert.equal(result.status, "done");
    assert.deepEqual(messages.filter(line => line.includes("did not reach the project")), []);
    assert.equal(statSync(join(projectDir, "sub")).mode & 0o777, Number(mode), mode);
    chmodSync(join(projectDir, "sub"), 0o755);
    assert.deepEqual(readdirSync(join(projectDir, "sub")).sort(), ["a.txt", "c.txt"], mode);
    assert.deepEqual(leftovers(projectDir), []);
  }
});

test("no link in a project lets a fix that fails write to the project from its copy", async (t) => {
  // The temp directory is beside the project, so that "../<the project's name>" is the project from a copy too.
  const parent = realpathSync(makeTempDir("trama-runner-"));
  const projectDir = join(parent, "my-proj");
  createProjectFixture(projectDir, { scaffold: false, programSource: BOOM });
  writeText(join(projectDir, "data", "x.txt"), "X");
  symlinkSync("../my-proj/data", join(projectDir, "out-and-back"));
  symlinkSync(join(projectDir, "data"), join(projectDir, "by-full-path"));
  symlinkSync(join(projectDir, "not-yet") + "/", join(projectDir, "to-come")); // cannot be followed until not-yet is made
  const originalRepair = llm.repair;
  llm.repair = async () => `import * as fs from "fs";
for (const link of ["out-and-back", "by-full-path"]) fs.writeFileSync(link + "/leak.txt", "LEAK");
for (const how of [() => fs.mkdirSync("to-come/"), () => fs.mkdirSync("to-come/", { recursive: true }), () => fs.writeFileSync("to-come/leak.txt", "LEAK")]) { try { how(); } catch {} }
throw new Error("still broken");
`;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(parent); });

  const result = await withEnv({ TMPDIR: parent }, () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.equal(result.status, "failed");
  assert.match(result.reason, /still broken/, "the fix got as far as its own failure: the links led somewhere in its copy");
  assert.deepEqual(readdirSync(join(projectDir, "data")), ["x.txt"]);
  assert.equal(existsSync(join(projectDir, "not-yet")), false);
});

test("a program that reads through a link out of its project and back in is the same program in a copy", async (t) => {
  const parent = realpathSync(makeTempDir("trama-runner-"));
  const projectDir = join(parent, "my-proj");
  const viaLink = `import { ctx, tools } from "@trama-dev/runtime";\nawait ctx.done({ read: await tools.read("out-and-back/x.txt") });\n`;
  createProjectFixture(projectDir, { scaffold: false, programSource: viaLink });
  writeText(join(projectDir, "data", "x.txt"), "X");
  symlinkSync("../my-proj/data", join(projectDir, "out-and-back"));
  t.after(() => cleanupTempDir(parent));

  const direct = await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 20_000 });
  assert.deepEqual(direct.result, { read: "X" });
  // The copy is somewhere else, where "../my-proj" is nothing.
  const validated = await validateProgram(projectDir, createBackend(loadConfig()), viaLink, { timeout: 20_000, maxRepairAttempts: 0 });
  assert.equal(validated.source, viaLink);
});

test("a project with a directory that cannot be looked into is not copied without it: the copy is refused", { skip: process.getuid?.() === 0 }, async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { scaffold: false, programSource: BOOM });
  mkdirSync(join(projectDir, "locked", "inner"), { recursive: true });
  chmodSync(join(projectDir, "locked"), 0o444);
  t.after(() => { chmodSync(join(projectDir, "locked"), 0o755); cleanupTempDir(projectDir); });
  const lists = `import { ctx } from "@trama-dev/runtime";\nimport * as fs from "fs";\nawait ctx.done({ held: fs.readdirSync("locked") });\n`;

  // Before any journal has been written for the project, and after: the answer is the same.
  for (let again = 0; again < 2; again++) {
    await assert.rejects(
      validateProgram(projectDir, createBackend(loadConfig()), lists, { timeout: 20_000, maxRepairAttempts: 0, journalRuns: again }),
      { code: "EACCES" });
  }
});

// --- What a repaired run did to its own program reaches the project like the rest of what it did ---

const SELF = `// what the program made of itself\nimport { ctx } from "@trama-dev/runtime";\nawait ctx.done();\n`;
const shapeOf = (projectDir, names) => Object.fromEntries(names.map((name) => {
  const at = join(projectDir, name);
  const stat = lstatSync(at, { throwIfNoEntry: false });
  if (!stat) return [name, "nothing"];
  if (stat.isSymbolicLink()) return [name, `link to ${readlinkSync(at)}`];
  return [name, stat.isDirectory() ? "dir" : `file ${(stat.mode & 0o777).toString(8)} ${JSON.stringify(readFileSync(at, "utf-8"))}`];
}));
/**
 * A project whose program.ts is a file of its own — or a link to src/app.ts,
 * where the program then is; or one that says so in other letters than the
 * directory has, or a file the directory has as Program.ts (which is
 * program.ts only where the file system takes the two for one name).
 */
const foldsNames = existsSync(import.meta.filename.toUpperCase()) && existsSync(import.meta.filename.toLowerCase());
const projectWith = (program, { linked = false, spelled = false } = {}) => {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { scaffold: false, programSource: program });
  if (linked) {
    rmSync(join(projectDir, "program.ts"));
    writeText(join(projectDir, "src", "app.ts"), program);
    symlinkSync(typeof linked === "string" ? linked : spelled ? "SRC/app.ts" : "src/app.ts", join(projectDir, "program.ts"));
  } else if (spelled) {
    renameSync(join(projectDir, "program.ts"), join(projectDir, "Program.ts"));
  }
  chmodSync(join(projectDir, "program.ts"), 0o600); // (of the file the link leads to, where it is one)
  return projectDir;
};

const WHAT_A_PROGRAM_DOES_TO_ITSELF = {
  "allows itself more": { does: `fs.chmodSync("program.ts", 0o755);` },
  "rewrites itself": { does: `fs.writeFileSync("program.ts", ${JSON.stringify(SELF)});` },
  "puts a new file in its own place": { does: `fs.writeFileSync("p.new", ${JSON.stringify(SELF)}); fs.renameSync("p.new", "program.ts");`, names: ["p.new"] },
  "makes itself a link to where it moved": {
    does: `fs.mkdirSync("src"); fs.writeFileSync("src/main.ts", ${JSON.stringify(SELF)}); fs.unlinkSync("program.ts"); fs.symlinkSync("src/main.ts", "program.ts");`,
    names: ["src/main.ts"],
  },
  "was a link, and rewrites itself through it": { linked: true, does: `fs.writeFileSync("program.ts", ${JSON.stringify(SELF)});`, names: ["src/app.ts"] },
  "was a link, and makes itself a file of its own, leaving what it was a link to": {
    linked: true, does: `fs.unlinkSync("program.ts"); fs.writeFileSync("program.ts", ${JSON.stringify(SELF)});`, names: ["src/app.ts"],
  },
  "was a link, and points itself at another file": {
    linked: true, does: `fs.writeFileSync("src/main.ts", ${JSON.stringify(SELF)}); fs.unlinkSync("program.ts"); fs.symlinkSync("src/main.ts", "program.ts");`,
    names: ["src/app.ts", "src/main.ts"],
  },
  "is there as Program.ts, and allows itself more": { spelled: true, onlyWhereNamesFold: true, does: `fs.chmodSync("program.ts", 0o755);`, names: ["Program.ts"] },
  "is linked to in other letters, and allows itself more": { linked: true, spelled: true, onlyWhereNamesFold: true, does: `fs.chmodSync("program.ts", 0o755);`, names: ["src/app.ts"] },
  "was a link, and makes itself a file of its own, with something else where it was": {
    linked: true,
    does: `fs.unlinkSync("program.ts"); fs.writeFileSync("program.ts", ${JSON.stringify(SELF)}); fs.writeFileSync("src/app.ts", "export const HELPER = 42;\\n");`,
    names: ["src/app.ts"],
  },
};

for (const [what, { does, linked, spelled, onlyWhereNamesFold, names = [] }] of Object.entries(WHAT_A_PROGRAM_DOES_TO_ITSELF)) {
  test(`a repaired program that ${what} leaves the project as the same program leaves it when run directly`, { skip: onlyWhereNamesFold && !foldsNames }, async (t) => {
    const fix = (await fixThat(does)()).trimEnd(); // as a fix comes back
    const direct = projectWith(fix, { linked, spelled });
    const repaired = projectWith(BOOM, { linked, spelled });
    const originalRepair = llm.repair;
    llm.repair = async () => fix;
    t.after(() => { llm.repair = originalRepair; cleanupTempDir(direct); cleanupTempDir(repaired); });

    const ran = await runProgram({ projectDir: direct, maxRepairAttempts: 0, timeout: 20_000 });
    assert.equal(ran.status, "done");
    const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir: repaired, maxRepairAttempts: 1, timeout: 20_000 }));
    assert.equal(result.status, "done");
    assert.deepEqual(messages.filter(line => line.includes("did not reach the project")), []);
    assert.deepEqual(shapeOf(repaired, ["program.ts", ...names]), shapeOf(direct, ["program.ts", ...names]));
  });
}

for (const [how, { spelled, linked, onlyWhereNamesFold, does = `fs.unlinkSync("program.ts");`, is }] of Object.entries({
  "": { is: (fix) => ({ "program.ts": `file 600 ${JSON.stringify(fix)}` }) },
  ", in a project that has it as Program.ts": { spelled: true, onlyWhereNamesFold: true, is: (fix) => ({ "Program.ts": `file 600 ${JSON.stringify(fix)}` }) },
  // The link is gone, and a file of its name is put back: the fix. Where the link led is as the run left it.
  ", where it was a link": { linked: true, is: (fix) => ({ "program.ts": `file 600 ${JSON.stringify(fix)}`, "src/app.ts": `file 600 ${JSON.stringify(fix)}` }) },
  ", by removing the directory a link led into, however the link words the way": {
    linked: "./src/../src/app.ts", does: `fs.rmSync("src", { recursive: true });`,
    is: (fix) => ({ "program.ts": `file 600 ${JSON.stringify(fix)}`, "src": "nothing" }),
  },
  ", by removing the directory a link in other letters led into": {
    linked: true, spelled: true, onlyWhereNamesFold: true, does: `fs.rmSync("src", { recursive: true });`,
    is: (fix) => ({ "program.ts": `file 600 ${JSON.stringify(fix)}`, "src": "nothing", "SRC": "nothing" }),
  },
})) {
  test(`a repaired program that removes itself is still the fix that ran: the project has it${how}`, { skip: onlyWhereNamesFold && !foldsNames }, async (t) => {
    const fix = (await fixThat(`${does} fs.writeFileSync("state.txt", "written by the run");`)()).trimEnd();
    const projectDir = projectWith(BOOM, { spelled, linked });
    const originalRepair = llm.repair;
    llm.repair = async () => fix;
    t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

    const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
    assert.equal(result.status, "done");
    assert.deepEqual(messages.filter(line => line.includes("did not reach the project")), []);
    const wanted = { ...is(fix), "state.txt": 'file 644 "written by the run"' };
    assert.deepEqual(shapeOf(projectDir, Object.keys(wanted)), wanted);
    assert.deepEqual(readdirSync(projectDir).filter((name) => /^program\.ts$/i.test(name)), [spelled && !linked ? "Program.ts" : "program.ts"]);
  });
}

for (const [what, does, why] of [
  ["a directory", `fs.unlinkSync("program.ts"); fs.mkdirSync("program.ts");`, /left no program\.ts that can be read: .*program\.ts is a directory, not a program\./],
  ["a link out of the project", `fs.unlinkSync("program.ts"); fs.symlinkSync("/etc/hosts", "program.ts");`, /left no program\.ts that can be read: Path escapes project directory/],
]) {
  test(`a fix whose run leaves ${what} where its program was has not worked: nothing of it reaches the project`, async (t) => {
    const projectDir = projectWith(BOOM);
    const originalRepair = llm.repair;
    llm.repair = fixThat(`fs.writeFileSync("state.txt", "written by the run");\n${does}`);
    t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

    const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });
    assert.equal(result.status, "failed");
    assert.match(result.reason, why);
    assert.deepEqual(shapeOf(projectDir, ["program.ts", "state.txt"]), { "program.ts": `file 600 ${JSON.stringify(BOOM)}`, "state.txt": "nothing" });
  });
}

test("where somebody points program.ts elsewhere while a fix is tried, the fix goes where it leads now — and what the run made of the program it was is not carried there", async (t) => {
  const projectDir = projectWith(BOOM, { linked: true });
  writeText(join(projectDir, "other.ts"), "somebody's");
  const originalRepair = llm.repair;
  // The fix rewrites itself — and, standing in for somebody else, re-points the project's own program.ts.
  const elsewhere = `fs.unlinkSync(${JSON.stringify(join(projectDir, "program.ts"))}); fs.symlinkSync("other.ts", ${JSON.stringify(join(projectDir, "program.ts"))});`;
  const fix = (await fixThat(`${elsewhere}\nfs.writeFileSync("program.ts", ${JSON.stringify(SELF)});`)()).trimEnd();
  llm.repair = async () => fix;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.equal(result.status, "done");
  // The name is theirs now, and is part of what the program is: what the run made of the rest is not carried
  // over without it. The file the name led to is as it was, and the project's program is the fix.
  assert.deepEqual(shapeOf(projectDir, ["program.ts", "other.ts", "src/app.ts"]), {
    "program.ts": "link to other.ts", "other.ts": `file 644 ${JSON.stringify(fix)}`, "src/app.ts": `file 600 ${JSON.stringify(BOOM)}`,
  });
  assert.ok(messages.some(line => /program\.ts — the run left it as it was, but it was changed or removed in the project meanwhile/.test(line)), messages.join("\n"));
  assert.ok(messages.some(line => /src\/app\.ts — it is one thing with program\.ts, which is not as it was in the project/.test(line)), messages.join("\n"));
});

// --- The program is one thing: what a run made of it arrives whole, or the project keeps the fix as it ran ---

/** Something done to a place of the project by somebody else, while a fix is tried: said in the fix's own text, which is what runs meanwhile. */
const meanwhile = (place) => `{
  const place = ${JSON.stringify(place)};
  const there = fs.lstatSync(place, { throwIfNoEntry: false });
  try {
    if (!there) fs.writeFileSync(place, "THEIRS");
    else if (there.isSymbolicLink()) { const says = fs.readlinkSync(place); fs.unlinkSync(place); fs.symlinkSync("./" + says, place); }
    else if (there.isDirectory()) fs.chmodSync(place, 0o700);
    else fs.appendFileSync(place, "\\n// theirs");
  } catch {}
}`;
const REMOVES_ITSELF = {
  "removes itself": { does: `fs.unlinkSync("program.ts");` },
  "was a link, and removes itself": { linked: true, does: `fs.unlinkSync("program.ts");`, names: ["src/app.ts"] },
  "was a link, and removes what it led to": { linked: true, does: `fs.unlinkSync("src/app.ts");`, names: ["src/app.ts"] },
  "was a link, and removes the directory it led into": { linked: true, does: `fs.rmSync("src", { recursive: true });`, names: ["src/app.ts"] },
};
for (const [what, { does, linked, spelled, onlyWhereNamesFold, names = [] }] of Object.entries({ ...WHAT_A_PROGRAM_DOES_TO_ITSELF, ...REMOVES_ITSELF })) {
  const places = new Set(["program.ts", ...names, ...names.map((name) => name.split("/")[0])]);
  for (const place of places) {
    test(`a repaired program that ${what}, while somebody else is at ${place}: the project has a program afterwards — the fix, or what it made of itself`, { skip: onlyWhereNamesFold && !foldsNames }, async (t) => {
      const projectDir = projectWith(BOOM, { linked, spelled });
      const fix = (await fixThat(`${meanwhile(join(projectDir, place))}\n${does}`)()).trimEnd();
      const originalRepair = llm.repair;
      llm.repair = async () => fix;
      t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

      const { result } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
      assert.equal(result.status, "done");
      let program;
      try {
        program = readFileSync(join(projectDir, "program.ts"), "utf-8");
      } catch (err) {
        assert.fail(`program.ts leads to no program (${err.code}): ${JSON.stringify(shapeOf(projectDir, ["program.ts", ...names]))}`);
      }
      assert.ok(program === fix || program === SELF, `program.ts leads to ${JSON.stringify(program)}`);
    });
  }
}

test("a fix that makes its program a link, where what the link leads to does not arrive: the project keeps the fix as it ran, and is told", async (t) => {
  const projectDir = projectWith(BOOM);
  // Somebody puts a file where the run makes a directory. (An ordinary project: nothing in it is closed.)
  const fix = (await fixThat(`fs.writeFileSync(${JSON.stringify(join(projectDir, "sub"))}, "THEIRS");
fs.mkdirSync("sub"); fs.writeFileSync("sub/main.ts", ${JSON.stringify(SELF)}); fs.unlinkSync("program.ts"); fs.symlinkSync("sub/main.ts", "program.ts");
fs.writeFileSync("state.txt", "written by the run");`)()).trimEnd();
  const originalRepair = llm.repair;
  llm.repair = async () => fix;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.equal(result.status, "done");
  assert.deepEqual(shapeOf(projectDir, ["program.ts", "sub", "state.txt"]), {
    "program.ts": `file 600 ${JSON.stringify(fix)}`, "sub": 'file 644 "THEIRS"', "state.txt": 'file 644 "written by the run"',
  });
  assert.ok(messages.some(line => /program\.ts — it is one thing with sub(\/main\.ts)?, which did not arrive/.test(line)), messages.join("\n"));
  assert.deepEqual(messages.filter(line => line.includes("repair bookkeeping failed")), []);
  // And it is a project that can be run again: the fix, which does the same again and fails at it — not a path that leads nowhere.
  const again = await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 20_000 });
  assert.equal(again.status, "failed");
  assert.match(again.reason, /EEXIST|ENOTDIR/);
});

test("what a fix's run made is not taken for the program it removed, where the file system gives the program's number to what is made next: it arrives, though what the run made of the program does not", async (t) => {
  const projectDir = projectWith(BOOM);
  // As the test above, but for the order: the run removes its program and makes state.txt next. Where a file
  // system gives a number again as soon as it is free (ext4, to what is made next in the directory), state.txt
  // has the number the program had; where it never does (APFS, btrfs) this is the test above.
  const fix = (await fixThat(`fs.writeFileSync(${JSON.stringify(join(projectDir, "sub"))}, "THEIRS");
fs.unlinkSync("program.ts"); fs.writeFileSync("state.txt", "written by the run");
fs.mkdirSync("sub"); fs.writeFileSync("sub/main.ts", ${JSON.stringify(SELF)}); fs.symlinkSync("sub/main.ts", "program.ts");`)()).trimEnd();
  const originalRepair = llm.repair;
  llm.repair = async () => fix;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.equal(result.status, "done");
  assert.deepEqual(shapeOf(projectDir, ["program.ts", "sub", "state.txt"]), {
    "program.ts": `file 600 ${JSON.stringify(fix)}`, "sub": 'file 644 "THEIRS"', "state.txt": 'file 644 "written by the run"',
  });
  assert.ok(messages.some(line => /program\.ts — it is one thing with sub(\/main\.ts)?, which did not arrive/.test(line)), messages.join("\n"));
});

test("a fix that removes what its program.ts led to, where the file put in the link's place does not arrive: what the link leads to stays", async (t) => {
  const projectDir = projectWith(BOOM, { linked: true });
  const link = JSON.stringify(join(projectDir, "program.ts"));
  // Somebody words the link otherwise meanwhile: it is theirs, and nothing takes its place.
  const fix = (await fixThat(`fs.unlinkSync(${link}); fs.symlinkSync("./src/app.ts", ${link});\nfs.unlinkSync("src/app.ts");`)()).trimEnd();
  const originalRepair = llm.repair;
  llm.repair = async () => fix;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.equal(result.status, "done");
  assert.deepEqual(shapeOf(projectDir, ["program.ts", "src/app.ts"]), { "program.ts": "link to ./src/app.ts", "src/app.ts": `file 600 ${JSON.stringify(fix)}` });
  assert.ok(messages.some(line => /src\/app\.ts — it is one thing with program\.ts, which did not arrive/.test(line)), messages.join("\n"));
});

const WHAT_THE_PROGRAM_LEANS_ON = {
  "a file that is in the project already, which somebody removes": {
    setUp: (dir) => writeText(join(dir, "alt.ts"), SELF),
    does: `fs.unlinkSync("program.ts"); fs.symlinkSync("alt.ts", "program.ts");`,
    meanwhile: (dir) => `fs.unlinkSync(${JSON.stringify(join(dir, "alt.ts"))});`,
    told: /alt\.ts — the run left it as it was, but it was changed or removed in the project meanwhile/,
  },
  "a file in a directory that is in the project already, which somebody gives another name": {
    setUp: (dir) => writeText(join(dir, "lib", "alt.ts"), SELF),
    does: `fs.unlinkSync("program.ts"); fs.symlinkSync("lib/alt.ts", "program.ts");`,
    meanwhile: (dir) => `fs.renameSync(${JSON.stringify(join(dir, "lib"))}, ${JSON.stringify(join(dir, "lib2"))});`,
    told: /lib — the run left it as it was, but it was changed or removed in the project meanwhile/,
  },
  "a link that is in the project already, which somebody points out of the project": {
    setUp: (dir) => { writeText(join(dir, "v1.ts"), SELF); symlinkSync("v1.ts", join(dir, "cur")); },
    does: `fs.unlinkSync("program.ts"); fs.symlinkSync("cur", "program.ts");`,
    meanwhile: (dir) => `fs.unlinkSync(${JSON.stringify(join(dir, "cur"))}); fs.symlinkSync("/etc/hosts", ${JSON.stringify(join(dir, "cur"))});`,
    told: /cur — the run left it as it was, but it was changed or removed in the project meanwhile/,
  },
  "a directory its way goes into and out of again, where somebody has put a file": {
    setUp: (dir) => mkdirSync(join(dir, "sub")),
    does: `fs.mkdirSync("sub/deep"); fs.writeFileSync("sub/main.ts", ${JSON.stringify(SELF)}); fs.unlinkSync("program.ts"); fs.symlinkSync("sub/deep/../main.ts", "program.ts");`,
    meanwhile: (dir) => `fs.writeFileSync(${JSON.stringify(join(dir, "sub", "deep"))}, "THEIRS");`,
    told: /sub\/deep — something else is at that place in the project/,
  },
  "a file named in other letters, which has a second name beside it — where somebody is at its own": {
    onlyWhereNamesFold: true,
    setUp: (dir) => mkdirSync(join(dir, "sub")),
    does: `fs.writeFileSync("sub/main.ts", ${JSON.stringify(SELF)}); fs.linkSync("sub/main.ts", "sub/amain.ts"); fs.unlinkSync("program.ts"); fs.symlinkSync("sub/MAIN.TS", "program.ts");`,
    meanwhile: (dir) => `fs.writeFileSync(${JSON.stringify(join(dir, "sub", "main.ts"))}, "THEIRS");`,
    told: /sub\/main\.ts — something else is at that place in the project/,
  },
};
for (const [what, { setUp, does, meanwhile, told, onlyWhereNamesFold }] of Object.entries(WHAT_THE_PROGRAM_LEANS_ON)) {
  test(`a fix that makes its program.ts lead through ${what}: the project keeps the fix as it ran, and is told`, { skip: onlyWhereNamesFold && !foldsNames }, async (t) => {
    const projectDir = projectWith(BOOM);
    setUp(projectDir);
    const fix = (await fixThat(`${meanwhile(projectDir)}\n${does}`)()).trimEnd();
    const originalRepair = llm.repair;
    llm.repair = async () => fix;
    t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

    const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
    assert.equal(result.status, "done");
    assert.deepEqual(shapeOf(projectDir, ["program.ts"]), { "program.ts": `file 600 ${JSON.stringify(fix)}` });
    assert.ok(messages.some(line => told.test(line)), messages.join("\n"));
    assert.ok(messages.some(line => /program\.ts — it is one thing with .*: it is left as it was/.test(line)), messages.join("\n"));
    assert.deepEqual(messages.filter(line => line.includes("repair bookkeeping failed")), []);
  });
}

for (const [where, linked] of [["its own directory", false], ["the directory its program.ts leads into", true]]) {
  test(`a fix whose run leaves ${where} passable and not to be listed has its work in the project all the same`, { skip: process.getuid?.() === 0 }, async (t) => {
    const closes = linked ? "src" : ".";
    const fix = (await fixThat(`fs.writeFileSync("out.txt", "made by the run"); fs.chmodSync(${JSON.stringify(closes)}, 0o300);`)()).trimEnd();
    const projectDir = projectWith(BOOM, { linked });
    const originalRepair = llm.repair;
    llm.repair = async () => fix;
    t.after(() => { llm.repair = originalRepair; chmodSync(join(projectDir, closes), 0o755); cleanupTempDir(projectDir); });

    const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
    assert.equal(result.status, "done");
    assert.deepEqual(messages.filter(line => line.includes("did not reach the project")), []);
    assert.equal(statSync(join(projectDir, closes)).mode & 0o777, 0o300);
    assert.equal(readFileSync(join(projectDir, "out.txt"), "utf-8"), "made by the run");
    assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), fix);
  });
}

test("a project whose directory somebody moved away while a fix was tried is not made anew at its path", async (t) => {
  const parent = makeTempDir("trama-runner-");
  const projectDir = join(parent, "proj"), movedTo = join(parent, "proj.moved");
  createProjectFixture(projectDir, { scaffold: false, programSource: BOOM });
  const fix = (await fixThat(`fs.renameSync(${JSON.stringify(projectDir)}, ${JSON.stringify(movedTo)});\nfs.writeFileSync("out.txt", "made by the run");`)()).trimEnd();
  const originalRepair = llm.repair;
  llm.repair = async () => fix;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(parent); });

  await assert.rejects(runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }), /The program cannot be replaced: There is no project at /);
  assert.deepEqual(readdirSync(parent), ["proj.moved"]);
  assert.equal(readFileSync(join(movedTo, "program.ts"), "utf-8"), BOOM);
  assert.equal(existsSync(join(movedTo, "out.txt")), false);
  // Nor is a program installed where no project is.
  assert.throws(() => installValidatedProgram(projectDir, { source: SELF }, "update", "p"), /There is no project at /);
  assert.deepEqual(readdirSync(parent), ["proj.moved"]);
  // Nor is a candidate tried, or its trial written down, where the project was: a journal makes no directory for one.
  await assert.rejects(
    validateProgram(projectDir, createBackend(loadConfig()), SELF, { timeout: 20_000, maxRepairAttempts: 0, journalRuns: 5 }),
    /There is no project at /);
  assert.deepEqual(readdirSync(parent), ["proj.moved"]);
});

test("another directory at the project's path, by the time a fix has run, is not the project: the fix is not put into it", async (t) => {
  const parent = makeTempDir("trama-runner-");
  const projectDir = join(parent, "proj"), movedTo = join(parent, "proj.moved"), other = join(parent, "other");
  createProjectFixture(projectDir, { scaffold: false, programSource: BOOM });
  createProjectFixture(other, { scaffold: false, programSource: "// somebody else's program\n" });
  // Meanwhile: the project is moved away, and another directory put at its path — by name, and as a link to it.
  for (const how of [`fs.renameSync(${JSON.stringify(other)}, ${JSON.stringify(projectDir)});`, `fs.symlinkSync(${JSON.stringify(other)}, ${JSON.stringify(projectDir)});`]) {
    const fix = (await fixThat(`fs.renameSync(${JSON.stringify(projectDir)}, ${JSON.stringify(movedTo)}); ${how}\nfs.writeFileSync("out.txt", "made by the run");`)()).trimEnd();
    const originalRepair = llm.repair;
    llm.repair = async () => fix;
    t.after(() => { llm.repair = originalRepair; cleanupTempDir(parent); });

    await assert.rejects(runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }), /The program cannot be replaced: what is at .* is not the project the fix was tried on\./);
    const theirs = existsSync(other) ? other : projectDir;
    assert.equal(readFileSync(join(theirs, "program.ts"), "utf-8"), "// somebody else's program\n");
    assert.equal(existsSync(join(theirs, "out.txt")), false);
    assert.equal(readFileSync(join(movedTo, "program.ts"), "utf-8"), BOOM);
    llm.repair = originalRepair;
    // (Put back for the next way of doing it.)
    rmSync(projectDir, { recursive: true, force: true });
    if (!existsSync(other)) createProjectFixture(other, { scaffold: false, programSource: "// somebody else's program\n" });
    renameSync(movedTo, projectDir);
  }
});

test("another project put at the path while a fix is asked for is not the project the run was started on: no fix is tried or put there", async (t) => {
  const parent = makeTempDir("trama-runner-");
  const projectDir = join(parent, "proj"), movedTo = join(parent, "proj.moved"), other = join(parent, "other");
  createProjectFixture(projectDir, { scaffold: false, programSource: BOOM });
  createProjectFixture(other, { programSource: "// somebody else's program\n" });
  writeText(join(other, "data.txt"), "THE OTHER'S DATA");
  const fix = (await fixThat(`fs.writeFileSync("data.txt", "D2"); fs.writeFileSync("out.txt", "made by the run");`)()).trimEnd();
  const originalRepair = llm.repair;
  llm.repair = async () => { renameSync(projectDir, movedTo); renameSync(other, projectDir); return fix; };
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(parent); });

  await assert.rejects(runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }), /is not the project this was started on: nothing more is done there\./);
  assert.deepEqual(shapeOf(projectDir, ["program.ts", "data.txt", "out.txt", "state.json", "history/0001.ts"]), {
    "program.ts": 'file 644 "// somebody else\'s program\\n"', "data.txt": 'file 644 "THE OTHER\'S DATA"', "out.txt": "nothing", "state.json": "nothing", "history/0001.ts": "nothing",
  });
  assert.equal(readFileSync(join(movedTo, "program.ts"), "utf-8"), BOOM);
});

test("another directory at the path when a first attempt has failed is not described as the project: the run ends with what it is", async (t) => {
  const parent = makeTempDir("trama-runner-");
  const projectDir = join(parent, "proj"), movedTo = join(parent, "proj.moved"), other = join(parent, "other");
  // The program itself, failing, stands in for somebody who swaps the directories while it runs.
  createProjectFixture(projectDir, { scaffold: false, programSource: `import * as fs from "fs";\nfs.renameSync(${JSON.stringify(projectDir)}, ${JSON.stringify(movedTo)}); fs.renameSync(${JSON.stringify(other)}, ${JSON.stringify(projectDir)});\nthrow new Error("boom");\n` });
  createProjectFixture(other, { programSource: "// somebody else's program\n" });
  chmodSync(join(other, "program.ts"), 0o444); // (of which a run would say: it is read-only, and cannot be replaced)
  const originalRepair = llm.repair;
  let asked = 0;
  llm.repair = async () => { asked++; return SELF; };
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(parent); });

  await assert.rejects(runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }), /is not the project this was started on: nothing more is done there\./);
  assert.equal(asked, 0);
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), "// somebody else's program\n");
});

test("a program that rebuilds its own directory and then fails, with no repair to try, has failed for its own reason: that is what is said", async (t) => {
  const parent = makeTempDir("trama-runner-");
  const projectDir = join(parent, "proj"), old = join(parent, "proj.old");
  createProjectFixture(projectDir, { scaffold: false, programSource: `import * as fs from "fs";
fs.cpSync(${JSON.stringify(projectDir)}, ${JSON.stringify(projectDir + ".new")}, { recursive: true, verbatimSymlinks: true });
fs.renameSync(${JSON.stringify(projectDir)}, ${JSON.stringify(old)}); fs.renameSync(${JSON.stringify(projectDir + ".new")}, ${JSON.stringify(projectDir)});
throw new Error("THE REAL REASON");
` });
  t.after(() => cleanupTempDir(parent));

  const result = await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 20_000 });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /Program failed \(repair disabled\): [^]*THE REAL REASON/);
});

test("a run nobody's program asked for names its workspace: the way to it is made", async (t) => {
  const parent = makeTempDir("trama-runner-");
  const projectDir = join(parent, "proj"), workspaceDir = join(parent, "not", "there", "yet");
  createProjectFixture(projectDir, { scaffold: false, programSource: `import { ctx, workspace } from "@trama-dev/runtime";\nawait workspace.write("a.txt", "1");\nawait ctx.done();\n` });
  t.after(() => cleanupTempDir(parent));

  const result = await runProgram({ projectDir, workspaceDir, maxRepairAttempts: 0, timeout: 20_000 });
  assert.equal(result.status, "done");
  assert.equal(readFileSync(join(workspaceDir, "a.txt"), "utf-8"), "1");
});

test("the way to a run's workspace is made where the workspace is then looked for, when the run begins, and on its record", async (t) => {
  const parent = realpathSync(makeTempDir("trama-runner-"));
  const projectDir = join(parent, "here", "proj");
  createProjectFixture(projectDir, { scaffold: false, programSource: `import { ctx, workspace } from "@trama-dev/runtime";\nawait workspace.write("a.txt", "1");\nawait ctx.done();\n` });
  mkdirSync(join(parent, "elsewhere"));
  symlinkSync(join(parent, "elsewhere"), join(parent, "here", "lnk"));
  t.after(() => cleanupTempDir(parent));

  // A path that says ".." after a link is read as the rest of the run reads it: as text.
  const result = await runProgram({ projectDir, workspaceDir: `${parent}/here/lnk/../shared/ws`, maxRepairAttempts: 0, timeout: 20_000 });
  assert.equal(result.status, "done");
  assert.equal(readFileSync(join(parent, "here", "shared", "ws", "a.txt"), "utf-8"), "1");
  assert.deepEqual(readdirSync(join(parent, "elsewhere")), []);

  // A run that is refused before it begins has made nothing.
  await assert.rejects(runProgram({ projectDir, workspaceDir: join(parent, "deep", "ws"), maxRepairAttempts: 0, timeout: -1 }), /Invalid timeout/);
  assert.equal(existsSync(join(parent, "deep")), false);

  // One that cannot begin for its workspace says so, and its journal has it.
  writeText(join(parent, "a-file"), "x");
  await assert.rejects(runProgram({ projectDir, workspaceDir: join(parent, "a-file"), maxRepairAttempts: 0, timeout: 20_000 }), { code: "EEXIST" });
  const journals = join(projectDir, "logs", "journal");
  const last = readdirSync(journals).sort().at(-1);
  assert.match(readFileSync(join(journals, last), "utf-8").trim().split("\n").at(-1), /"kind":"end".*EEXIST/);
});

test("a file a program writes is written into its project, which is there: one that is gone is not made anew for it", async (t) => {
  const parent = makeTempDir("trama-runner-");
  const projectDir = join(parent, "proj");
  createProjectFixture(projectDir, { scaffold: false, programSource: BOOM });
  const tools = createTools(projectDir);
  t.after(async () => { await tools.stopActiveShells(); cleanupTempDir(parent); });
  await tools.write("a/b/out.txt", "written");
  assert.equal(readFileSync(join(projectDir, "a", "b", "out.txt"), "utf-8"), "written");
  renameSync(projectDir, join(parent, "proj.moved"));
  await assert.rejects(tools.write("c/out.txt", "written"), /There is no directory at /);
  assert.deepEqual(readdirSync(parent), ["proj.moved"]);
});

test("for a project that is not there, no directory is made: what a project needs is made in it", (t) => {
  const parent = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(parent));
  assert.throws(() => ensureProjectScaffold(join(parent, "gone")), /There is no project at /);
  assert.deepEqual(readdirSync(parent), []);
});

test("a project moved away while a fix was asked for: the run ends with that, and nothing is made at its path", async (t) => {
  const parent = makeTempDir("trama-runner-");
  const projectDir = join(parent, "proj"), movedTo = join(parent, "proj.moved");
  createProjectFixture(projectDir, { scaffold: false, programSource: BOOM });
  const originalRepair = llm.repair;
  llm.repair = async () => { renameSync(projectDir, movedTo); return SELF; };
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(parent); });

  await assert.rejects(runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }), /There is no project at /);
  assert.deepEqual(readdirSync(parent), ["proj.moved"]);
});

test("a fix that moves its program and closes the directory it was in, where the new place does not arrive: the directory is left as it was, and the program can be read", { skip: process.getuid?.() === 0 }, async (t) => {
  for (const closedTo of [0o000, 0o600]) {
    const projectDir = projectWith(BOOM, { linked: true });
    const fix = (await fixThat(`fs.writeFileSync(${JSON.stringify(join(projectDir, "sub"))}, "THEIRS");
fs.mkdirSync("sub"); fs.renameSync("src/app.ts", "sub/main.ts"); fs.unlinkSync("program.ts"); fs.symlinkSync("sub/main.ts", "program.ts"); fs.chmodSync("src", ${closedTo});`)()).trimEnd();
    const originalRepair = llm.repair;
    llm.repair = async () => fix;
    t.after(() => { llm.repair = originalRepair; chmodSync(join(projectDir, "src"), 0o755); cleanupTempDir(projectDir); });
    const allowed = statSync(join(projectDir, "src")).mode & 0o777;

    const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
    assert.equal(result.status, "done");
    assert.equal(statSync(join(projectDir, "src")).mode & 0o777, allowed);
    assert.deepEqual(shapeOf(projectDir, ["program.ts", "src/app.ts"]), { "program.ts": "link to src/app.ts", "src/app.ts": `file 600 ${JSON.stringify(fix)}` });
    assert.ok(messages.some(line => /src — what it was to allow \(\d+\) is one thing with .*, which did not arrive: it is left allowing what it allowed/.test(line)), messages.join("\n"));
    assert.deepEqual(messages.filter(line => line.includes("repair bookkeeping failed")), []);
    llm.repair = originalRepair;
  }
});

// --- A project whose own directory may not be written to ---

/** A project that has run once, whose program.ts leads into src — so that it can be replaced where the project's own directory may not be written to. */
const closedProject = async (t, program, files = {}) => {
  const projectDir = projectWith(program, { linked: true });
  writeJson(join(projectDir, "state.json"), { n: 1 });
  for (const [name, text] of Object.entries(files)) writeText(join(projectDir, name), text);
  ensureProjectScaffold(projectDir); // (what a run makes in the directory, while it still can)
  chmodSync(projectDir, 0o555);
  t.after(() => { chmodSync(projectDir, 0o755); cleanupTempDir(projectDir); });
  return projectDir;
};
const WRITES_INTO_WHAT_IS_THERE = `import { ctx } from "@trama-dev/runtime";\nimport * as fs from "fs";\nfs.writeFileSync("notes.txt", "written by the run");\nctx.state.n = 2;\nawait ctx.done();`;
const MAKES_A_FILE = `import { ctx } from "@trama-dev/runtime";\nimport * as fs from "fs";\nfs.writeFileSync("new-file.txt", "made by the run");\nawait ctx.done();`;

test("in a project whose own directory may not be written to, a repaired run's work reaches the files that are there — as the same run's does directly", { skip: process.getuid?.() === 0 }, async (t) => {
  const direct = await closedProject(t, WRITES_INTO_WHAT_IS_THERE, { "notes.txt": "old" });
  const repaired = await closedProject(t, BOOM, { "notes.txt": "old" });
  const originalRepair = llm.repair;
  llm.repair = async () => WRITES_INTO_WHAT_IS_THERE;
  t.after(() => { llm.repair = originalRepair; });

  assert.equal((await runProgram({ projectDir: direct, maxRepairAttempts: 0, timeout: 20_000 })).status, "done");
  const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir: repaired, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.equal(result.status, "done");
  assert.deepEqual(messages.filter(line => line.includes("did not reach the project")), []);
  assert.deepEqual(shapeOf(repaired, ["notes.txt", "state.json"]), shapeOf(direct, ["notes.txt", "state.json"]));
  assert.equal(loadState(repaired).n, 2);
  assert.equal(statSync(repaired).mode & 0o777, 0o555, "and the directory is left allowing what it allowed");
  assert.deepEqual(leftovers(repaired), []);
});

test("in a copy of a project whose own directory may not be written to, a program can do no more than in the project", { skip: process.getuid?.() === 0 }, async (t) => {
  const projectDir = await closedProject(t, BOOM, { "notes.txt": "old" });
  const limits = { timeout: 20_000, maxRepairAttempts: 0 };
  // What the project's directory forbids fails in the copy, as it would in the project.
  await assert.rejects(validateProgram(projectDir, createBackend(loadConfig()), MAKES_A_FILE, limits), /EACCES: permission denied, open 'new-file\.txt'/);
  // And what it allows — writing into a file that is there — passes.
  const validated = await validateProgram(projectDir, createBackend(loadConfig()), WRITES_INTO_WHAT_IS_THERE, limits);
  assert.equal(validated.source, WRITES_INTO_WHAT_IS_THERE);
  assert.deepEqual(shapeOf(projectDir, ["notes.txt", "new-file.txt"]), { "notes.txt": 'file 644 "old"', "new-file.txt": "nothing" });
});

test("a program is tried in a copy whatever the directory it goes in allows; whether it may take the project's place is said of the project", { skip: process.getuid?.() === 0 }, async (t) => {
  // The program is a file of the project's own directory, which may not be written to.
  const projectDir = projectWith(BOOM);
  writeJson(join(projectDir, "state.json"), { n: 1 });
  writeText(join(projectDir, "notes.txt"), "old");
  ensureProjectScaffold(projectDir);
  chmodSync(projectDir, 0o555);
  t.after(() => { chmodSync(projectDir, 0o755); cleanupTempDir(projectDir); });
  const limits = { timeout: 20_000, maxRepairAttempts: 0 };

  const validated = await validateProgram(projectDir, createBackend(loadConfig()), WRITES_INTO_WHAT_IS_THERE, limits);
  assert.equal(validated.source, WRITES_INTO_WHAT_IS_THERE);
  // Putting it there did not open the copy to it: what the directory forbids, it forbids the program tried in it.
  await assert.rejects(validateProgram(projectDir, createBackend(loadConfig()), MAKES_A_FILE, limits), /EACCES: permission denied, open 'new-file\.txt'/);
  assert.throws(() => installValidatedProgram(projectDir, validated, "update", "p"), /The program cannot be replaced: nothing can be created in /);
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), BOOM);
});

test("a program is tried in a copy also where program.ts leads into a directory still to be made, in one that may not be written to", { skip: process.getuid?.() === 0 }, async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { scaffold: false, programSource: BOOM, state: { n: 1 } });
  rmSync(join(projectDir, "program.ts"));
  symlinkSync("not-yet/app.ts", join(projectDir, "program.ts"));
  ensureProjectScaffold(projectDir);
  chmodSync(projectDir, 0o555);
  t.after(() => { chmodSync(projectDir, 0o755); cleanupTempDir(projectDir); });

  const validated = await validateProgram(projectDir, createBackend(loadConfig()), SELF, { timeout: 20_000, maxRepairAttempts: 0 });
  assert.equal(validated.source, SELF);
  assert.equal(existsSync(join(projectDir, "not-yet")), false);
});

test("a fix that removes what its program.ts led to, in a project whose own directory may not be written to, is put back at its name there too", { skip: process.getuid?.() === 0 }, async (t) => {
  const projectDir = await closedProject(t, BOOM);
  const fix = (await fixThat(`fs.unlinkSync("src/app.ts");`)()).trimEnd();
  const originalRepair = llm.repair;
  llm.repair = async () => fix;
  t.after(() => { llm.repair = originalRepair; });

  const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.equal(result.status, "done");
  assert.deepEqual(messages.filter(line => line.includes("did not reach the project")), []);
  assert.deepEqual(shapeOf(projectDir, ["program.ts", "src/app.ts"]), { "program.ts": `file 600 ${JSON.stringify(fix)}`, "src/app.ts": "nothing" });
  assert.equal(statSync(projectDir).mode & 0o777, 0o555);
});

test("a copy a fix is tried in is as the project is — its name, and what it allows — in a directory that is nobody else's", async (t) => {
  const projectDir = projectWith(BOOM);
  chmodSync(projectDir, 0o755);
  const originalRepair = llm.repair;
  llm.repair = async () => `import { ctx } from "@trama-dev/runtime";\nimport * as fs from "fs";\nimport * as path from "path";
await ctx.done({ name: path.basename(process.cwd()), allows: fs.statSync(".").mode & 0o777, isIn: fs.statSync("..").mode & 0o777, inTheProject: fs.realpathSync(".") === ${JSON.stringify(realpathSync(projectDir))} });`;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });
  assert.deepEqual(result.result, { name: basename(projectDir), allows: 0o755, isIn: 0o700, inTheProject: false });
});

test("a directory where a project's program should be is no program, and is said to be none", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { scaffold: false, programSource: BOOM });
  rmSync(join(projectDir, "program.ts"));
  mkdirSync(join(projectDir, "program.ts"));
  const originalRepair = llm.repair;
  let asked = 0;
  llm.repair = async () => { asked++; return SELF; };
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  // Run: it fails as a program that cannot be loaded does, and no fix is asked for — none could take its place.
  const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /no repair was tried\. The program cannot be replaced: .*program\.ts is a directory\./);
  assert.equal(asked, 0);
  // Nor is a candidate tried: there is no place for it in a copy of this, as there is none in the project.
  await assert.rejects(
    validateProgram(projectDir, createBackend(loadConfig()), SELF, { timeout: 20_000, maxRepairAttempts: 0 }),
    /No program can be tried in a copy of .*: its program\.ts is a directory\./);
  assert.throws(() => installValidatedProgram(projectDir, { source: SELF }, "update", "p"), /The program cannot be replaced: .*program\.ts is a directory\./);
  assert.deepEqual(readdirSync(join(projectDir, "program.ts")), []);
});

test("when a failing program replaces program.ts with an escaping symlink or FIFO, runProgram refuses repair cleanly without throwing", async (t) => {
  for (const [label, corrupt] of [
    ["escaping symlink", `fs.unlinkSync("program.ts"); fs.symlinkSync("/etc/hosts", "program.ts");`],
    ["FIFO", `fs.unlinkSync("program.ts"); child_process.execFileSync("mkfifo", ["program.ts"]);`],
  ]) {
    const projectDir = makeTempDir("trama-runner-corrupt-");
    createProjectFixture(projectDir, {
      scaffold: false,
      programSource: `import * as fs from "fs";\nimport * as child_process from "child_process";\n${corrupt}\nconsole.error("boom");\nprocess.exit(1);\n`,
    });
    const originalRepair = llm.repair;
    let asked = 0;
    llm.repair = async () => { asked += 1; return SELF; };
    t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

    const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });
    assert.equal(result.status, "failed", label);
    assert.match(result.reason, /no repair was tried\. The program cannot be replaced:/, label);
    assert.equal(asked, 0, label);
  }
});

// --- What was left unpinned: version numbers, a candidate's failure, what a new program may do, the watchdog's start ---

test("copyToHistory numbers the next version after the versions there are, whatever else bears a number's name", (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir);
  // Numbers too great to count on from: taken for the last version, the next would be no number of its own.
  for (const name of ["99999999999999999999.ts", "9007199254740993.ts", "9007199254740991.ts"]) writeFileSync(join(projectDir, "history", name), "// not a version");
  writeFileSync(join(projectDir, "history", "0007.ts"), "// the last version");

  copyToHistory(projectDir, "update", "prompt");
  assert.equal(readFileSync(join(projectDir, "history", "0008.ts"), "utf-8"), readFileSync(join(projectDir, "program.ts"), "utf-8"));
  assert.equal(JSON.parse(readFileSync(join(projectDir, "history", "index.jsonl"), "utf-8").trim()).version, 8);
});

test("a candidate that fails is refused for how it failed, whatever it left where its program was; one that ran and left no program, for that", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { programSource: `// the program there is\n` });
  const validate = (candidate) => validateProgram(projectDir, createBackend(loadConfig()), candidate, { timeout: 20_000, maxRepairAttempts: 0 });
  const makesItselfADirectory = `import * as fs from "fs";\nfs.rmSync("program.ts");\nfs.mkdirSync("program.ts");\n`;

  await assert.rejects(validate(`${makesItselfADirectory}console.error("no good");\nprocess.exit(3);\n`), (err) => {
    assert.match(err.message, /^Program failed.*exited with code 3/s);
    assert.match(err.message, /no good/);
    assert.doesNotMatch(err.message, /left no program\.ts/);
    return true;
  });
  await assert.rejects(validate(`import { ctx } from "@trama-dev/runtime";\n${makesItselfADirectory}await ctx.done();\n`),
    /Program failed: The program ran, but left no program\.ts that can be read: .*is a directory, not a program\./);
  // Neither touched the project.
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), `// the program there is\n`);
});

test("a repair gives the new program what the old one allowed, and not what let it run as somebody else", { skip: process.getuid?.() === 0 }, async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  createProjectFixture(projectDir, { scaffold: false, programSource: `console.error("boom");\nprocess.exit(1);\n` });
  chmodSync(join(projectDir, "program.ts"), 0o6755);
  const originalRepair = llm.repair;
  llm.repair = async () => SELF;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });
  if ((statSync(join(projectDir, "program.ts")).mode & 0o6000) === 0) return t.skip("this file system keeps no such bits");

  const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });
  assert.equal(result.status, "done");
  assert.equal((statSync(join(projectDir, "program.ts")).mode & 0o7777).toString(8), "755");
});

test("the watchdog is started as itself: not with what NODE_OPTIONS would have every node load first", async (t) => {
  const fakeHome = makeTempDir("trama-runner-home-");
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => { cleanupTempDir(fakeHome); cleanupTempDir(projectDir); });
  createProjectFixture(projectDir, { scaffold: false, programSource: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done();\n` });
  // Loaded first by every node that is given it: each says how it was started.
  const started = join(fakeHome, "started.jsonl"), preload = join(fakeHome, "preload.cjs");
  writeText(preload, `require("fs").appendFileSync(${JSON.stringify(started)}, JSON.stringify(process.execArgv) + "\\n");\n`);

  const { exited } = startRunnerProcess(fakeHome, projectDir, { env: { NODE_OPTIONS: `--require ${preload}` } });
  assert.deepEqual(await exited, { code: 0, signal: null });
  const starts = readFileSync(started, "utf-8").trim().split("\n").map(line => JSON.parse(line).join(" "));
  // The runner and its program were given it — and so would the watchdog have been, whose few lines hold these words.
  assert.ok(starts.length >= 2, `${starts.length} started with it`);
  assert.deepEqual(starts.filter(args => /The pipe has closed: the runner is gone/.test(args)), []);
});

test("a run a program asks for is known by the name it was given: no name is no name, and one name is one run", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  const asked = makeTempDir("trama-runner-asked-");
  t.after(() => { cleanupTempDir(projectDir); cleanupTempDir(asked); });
  createProjectFixture(asked, { scaffold: false, programSource: `import { ctx } from "@trama-dev/runtime";\nawait new Promise(resolve => setTimeout(resolve, 400));\nawait ctx.done({ ran: true });\n` });
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { ctx } from "@trama-dev/runtime";
import { readFileSync } from "fs";
const { token } = JSON.parse(readFileSync(process.env.TRAMA_INIT, "utf-8"));
const post = async (path, body) => {
  const res = await fetch("http://127.0.0.1:" + process.env.TRAMA_PORT + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + token },
    body: JSON.stringify(body),
  });
  return [res.status, (await res.text()).slice(0, 80)];
};
const run = (id) => post("/run/program", { projectDir: ${JSON.stringify(asked)}, maxRepairAttempts: 0, id });
const first = run("one");
await new Promise(resolve => setTimeout(resolve, 100));
const second = await run("one");
const nameless = [await run(""), await post("/run/stop", { id: "" })];
const [status] = await first;
// Once it is over the name is free again.
const [again] = await run("one");
await ctx.done({ status, second, nameless, again });`,
  });

  const result = await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 30_000 });
  assert.equal(result.status, "done", result.reason);
  assert.equal(result.result.status, 200);
  assert.deepEqual([result.result.second[0], /Duplicate run id: one/.test(result.result.second[1])], [400, true]);
  assert.deepEqual(result.result.nameless.map(([status, text]) => [status, /expected a non-empty string/.test(text)]), [[400, true], [400, true]]);
  assert.equal(result.result.again, 200);
});

test("an option is neither what the call is made with nor something that cannot be sent: the call is refused where it is made", async (t) => {
  const projectDir = makeTempDir("trama-runner-");
  const other = makeTempDir("trama-runner-");
  const shared = makeTempDir("trama-runner-");
  t.after(() => { cleanupTempDir(projectDir); cleanupTempDir(other); cleanupTempDir(shared); });
  createProjectFixture(other, { scaffold: false, programSource: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done();\n` });
  createProjectFixture(projectDir, {
    scaffold: false,
    programSource: `import { ctx, agent, tools } from "@trama-dev/runtime";
import { runProgram, createWorkspace } from "@trama-dev/runtime/runner";
const said = (call) => call().then((answer) => answer, (err) => err.message);
const any = (options) => options;
const workspace = createWorkspace(${JSON.stringify(shared)});
await workspace.write("x.txt", "as written");
await ctx.done({
  // An option named for what the call is made with would take its place: the other prompt asked, the other command run.
  prompt: await said(() => agent.instruct("the prompt as written", any({ prompt: "another prompt" }))),
  command: await said(() => tools.shell("echo as-written", any({ command: "echo another" }))),
  url: await said(() => tools.fetch("http://127.0.0.1:1/", any({ url: "http://127.0.0.1:2/" }))),
  pattern: await said(() => workspace.observe("x.txt", any({ pattern: "y.txt" }))),
  dir: await said(() => workspace.observe("x.txt", any({ dir: "/somewhere/else" }))),
  id: await said(() => runProgram(any({ projectDir: ${JSON.stringify(other)}, id: "mine" }))),
  // One that JSON has no word for would be left out on the way, and the call carried out without it.
  callback: await said(() => tools.shell("echo carried-out", any({ onOutput: () => {} }))),
  symbol: await said(() => agent.instruct("p", any({ tools: [Symbol("read")] }))),
  whole: await said(() => agent.generate(any(() => {}))),
  // ...and the calls as they are meant still go through.
  shell: (await tools.shell("echo as-written", { timeout: 30_000 })).stdout,
  none: [(await tools.shell("echo as-written", any(null))).stdout, await agent.instruct("p", any(null)), await agent.instruct("p", undefined)],
  observe: await workspace.observe("x.txt", { timeout: 30_000 }),
  run: (await runProgram({ projectDir: ${JSON.stringify(other)} })).status,
});`,
  });

  const originalAsk = llm.ask;
  llm.ask = async (prompt) => `asked: ${prompt}`;
  t.after(() => { llm.ask = originalAsk; });
  const result = await runProgram({ projectDir, maxRepairAttempts: 0, timeout: 20_000 });
  assert.deepEqual(result.result, {
    prompt: "prompt is what the call is made with, and cannot be given as an option",
    command: "command is what the call is made with, and cannot be given as an option",
    url: "url is what the call is made with, and cannot be given as an option",
    pattern: "pattern is what the call is made with, and cannot be given as an option",
    dir: "dir is what the call is made with, and cannot be given as an option",
    id: "id is what the call is made with, and cannot be given as an option",
    callback: "onOutput is a function, which cannot be sent to the runner (/tools/shell)",
    symbol: "item 0 of a list is a symbol, which cannot be sent to the runner (/agent/instruct)",
    whole: "what the call is made with is a function, which cannot be sent to the runner (/agent/generate)",
    shell: "as-written\n",
    none: ["as-written\n", "asked: p", "asked: p"],
    observe: "as written",
    run: "done",
  });
});

// --- What is beside a project is beside its copies ---

const journalOf = (projectDir) => {
  const dir = join(projectDir, "logs", "journal");
  return readdirSync(dir).sort().map(name => readFileSync(join(dir, name), "utf-8").trim().split("\n").map(line => JSON.parse(line)));
};

test("what is beside a project is beside its copies: a program that reaches it by .. is repaired, and validated, like any other", async (t) => {
  const home = makeTempDir("trama-among-");
  const projectDir = join(home, "the-project");
  createProjectFixture(projectDir, { scaffold: false, programSource: BOOM });
  writeText(join(home, "shared.json"), JSON.stringify({ from: "beside" }));
  writeText(join(home, "notes.txt"), "as it was");
  writeText(join(home, "lib", "helper.mjs"), 'export const helped = "by a module beside the project";\n');
  const reaches = (more = "") => `import { ctx } from "@trama-dev/runtime";
import * as fs from "fs";
import { helped } from "../lib/helper.mjs";
const shared = JSON.parse(fs.readFileSync("../shared.json", "utf-8"));
const beside = fs.readdirSync("..").sort();
${more}
await ctx.done({ shared, helped, beside, inTheProject: fs.realpathSync(".") === ${JSON.stringify(realpathSync(projectDir))} });`;
  const originalRepair = llm.repair;
  let agentRead;
  llm.repair = async (_prompt, call) => {
    agentRead = readFileSync(join(call.cwd, "..", "shared.json"), "utf-8");
    return reaches(`fs.writeFileSync("../lib/written-by-the-run.txt", "it is there");
fs.writeFileSync("../made-beside.txt", "beside the copy");
fs.rmSync("../shared.json");
fs.rmSync("../notes.txt");
fs.writeFileSync("../notes.txt", "another, in its place");`);
  };
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(home); });

  const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.equal(result.status, "done", result.reason);
  assert.deepEqual(result.result, {
    shared: { from: "beside" }, helped: "by a module beside the project", beside: ["lib", "notes.txt", "shared.json", "the-project"], inTheProject: false,
  });
  assert.equal(agentRead, '{"from":"beside"}');
  // What a name beside the project leads to is the thing itself: what is done to it is done.
  assert.equal(readFileSync(join(home, "lib", "written-by-the-run.txt"), "utf-8"), "it is there");
  // A name made or taken away there is one beside the copy, and not beside the project — which is said, and is on record.
  assert.deepEqual(readdirSync(home).sort(), ["lib", "notes.txt", "shared.json", "the-project"]);
  assert.equal(readFileSync(join(home, "notes.txt"), "utf-8"), "as it was");
  const notThere = "it was removed, or something else put there, beside the copy that was worked in: beside the project it is as it was";
  const stranded = [
    { path: "../made-beside.txt", why: "it was made beside the copy that was worked in, and goes with it: beside the project there is no such thing" },
    { path: "../notes.txt", why: notThere },
    { path: "../shared.json", why: notThere },
  ];
  assert.ok(messages.some(line => /3 change\(s\) the repair made did not reach the project/.test(line)), messages.join("\n"));
  for (const { path, why } of stranded) assert.ok(messages.includes(`[trama]   ${path} — ${why}`), messages.join("\n"));
  assert.deepEqual(journalOf(projectDir)[0].find(record => record.kind === "unmerged").files, stranded);

  // And a candidate for such a project can be validated at all — which is what an update needs. Nothing is told of what it does beside its copy: that goes.
  const candidate = reaches(`fs.writeFileSync("../made-in-a-validation.txt", "x");`);
  const quiet = await captureConsole("warn", () =>
    validateProgram(projectDir, createBackend(loadConfig()), candidate, { timeout: 20_000, maxRepairAttempts: 0 }));
  assert.equal(quiet.result.source, candidate);
  assert.deepEqual(quiet.messages, []);
  assert.deepEqual(readdirSync(home).sort(), ["lib", "notes.txt", "shared.json", "the-project"]);
});

test("a copy made in the directory its project is in does not stand beside itself, and stands beside nothing twice", async (t) => {
  // (A project made where the runner makes its own directories: the one the copy is made in is beside the project.)
  const projectDir = projectWith(BOOM);
  writeText(join(projectDir, "..", `${basename(projectDir)}-neighbour.txt`), "beside it");
  const originalRepair = llm.repair;
  llm.repair = async () => `import { ctx } from "@trama-dev/runtime";\nimport * as fs from "fs";\nimport * as path from "path";
const own = path.basename(fs.realpathSync(".."));
const names = fs.readdirSync("..");
await ctx.done({
  own: /^trama-repair-/.test(own), listsItself: names.includes(own), itself: names.filter((name) => name === path.basename(process.cwd())).length,
  neighbour: fs.readFileSync("../" + path.basename(process.cwd()) + "-neighbour.txt", "utf-8"), isIn: fs.statSync("..").mode & 0o777,
});`;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); rmSync(`${projectDir}-neighbour.txt`, { force: true }); });

  const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });
  assert.deepEqual(result.result, { own: true, listsItself: false, itself: 1, neighbour: "beside it", isIn: 0o700 });
});

// --- What the agent asked for a fix does in the project ---

const NEEDS = `import { ctx } from "@trama-dev/runtime";
import * as fs from "fs";
import { greeting } from "./helper.mjs";
await ctx.done({ greeting, config: JSON.parse(fs.readFileSync("config.json", "utf-8")), stale: fs.existsSync("stale.txt") });`;

/** A project whose program is sound and cannot run: what it imports is missing, what it reads is broken. */
const projectThatNeeds = () => {
  const projectDir = projectWith(NEEDS);
  writeText(join(projectDir, "config.json"), "{ not json");
  writeText(join(projectDir, "stale.txt"), "in the way");
  return projectDir;
};
/** An agent that puts the project right, where it works, and answers with a program. */
const mends = (answer, told = {}) => async (prompt, call) => {
  Object.assign(told, {
    kept: /what you change in this directory is kept, with the program you answer with, if that program then runs/.test(prompt),
    discarded: /Nothing you change in this directory is kept/.test(prompt),
    journal: /The record of the run that failed[^\n]* is at (\S+), a line of JSON for each/.exec(prompt)?.[1],
    asked: prompt.split("\n").at(-1),
  });
  writeFileSync(join(call.cwd, "helper.mjs"), 'export const greeting = "from the agent";\n');
  writeFileSync(join(call.cwd, "config.json"), '{"mended":true}');
  rmSync(join(call.cwd, "stale.txt"));
  return answer;
};

test("what the agent asked for a fix puts right in the project arrives with a fix that runs — where the program itself needed none, too", async (t) => {
  const projectDir = projectThatNeeds();
  const originalRepair = llm.repair;
  const told = {};
  llm.repair = async (prompt, call) => {
    const answer = await mends(NEEDS, told)(prompt, call);
    // The record of the failed run is there to be read, where the agent is told it is.
    told.recorded = readFileSync(told.journal, "utf-8").trim().split("\n").map(line => JSON.parse(line)).some(record => record.kind === "exit");
    return answer;
  };
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const { result, messages } = await captureConsole("log", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.deepEqual(result, { status: "done", result: { greeting: "from the agent", config: { mended: true }, stale: false } });
  const [journal] = readdirSync(join(projectDir, "logs", "journal"));
  assert.deepEqual(told, {
    kept: true, discarded: false, journal: join(realpathSync(projectDir), "logs", "journal", journal), recorded: true,
    asked: "Output ONLY the fixed program: the whole of it, also where it is the project that needed fixing. No explanation. (Or, where you fixed program.ts where it is, one line that begins \"IN THE FILE:\" and says what was wrong: the fixed program is then that file as you left it.)",
  });
  // In the project: what the agent made, changed and removed — and the program, as it was and allowing what it allowed.
  assert.equal(readFileSync(join(projectDir, "helper.mjs"), "utf-8"), 'export const greeting = "from the agent";\n');
  assert.equal(readFileSync(join(projectDir, "config.json"), "utf-8"), '{"mended":true}');
  assert.equal(existsSync(join(projectDir, "stale.txt")), false);
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), NEEDS);
  assert.equal(statSync(join(projectDir, "program.ts")).mode & 0o777, 0o600);
  assert.equal(historyOf(projectDir).reasons.at(-1), "repair");
  // Which paths, is said and is on record: the history keeps versions of the program only.
  assert.ok(messages.includes("[trama] the agent asked for the fix changed 3 path(s) beside the program: config.json, helper.mjs, stale.txt"), messages.join("\n"));
  const fix = journalOf(projectDir)[0].find(record => record.kind === "fix");
  assert.deepEqual([fix.ok, fix.changed, fix.source], [true, ["config.json", "helper.mjs", "stale.txt"], NEEDS]);
  assert.deepEqual(Object.keys(fix).filter(name => /^changed|^alone/.test(name)), ["changed"]);
  assert.equal(journalOf(projectDir)[0].some(record => record.kind === "unmerged"), false);
});

test("what an agent did for a fix that does not run is gone with it: the next is asked in the project as it is, and a fix that changes nothing anywhere is none", async (t) => {
  const projectDir = projectThatNeeds();
  const originalRepair = llm.repair;
  const asked = [];
  llm.repair = async (prompt, call) => {
    asked.push({ leftByTheFirst: existsSync(join(call.cwd, "helper.mjs")), program: readFileSync(join(call.cwd, "program.ts"), "utf-8") });
    if (asked.length === 1) return mends('throw new Error("still broken");')(prompt, call);
    return asked.at(-1).program; // as it is, with nothing done
  };
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const result = await runProgram({ projectDir, maxRepairAttempts: 3, timeout: 20_000 });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /Failed after 2 repair attempt\(s\)[\s\S]*still broken[\s\S]*The repair returned the program unchanged, and changed nothing else in the project\./);
  assert.deepEqual(asked, [{ leftByTheFirst: false, program: NEEDS }, { leftByTheFirst: false, program: 'throw new Error("still broken");' }]);
  assert.deepEqual(readdirSync(projectDir).filter(name => !["logs", "history", "node_modules"].includes(name)).sort(),
    [".gitignore", "config.json", "meta.json", "package.json", "program.ts", "stale.txt"]);
  assert.equal(readFileSync(join(projectDir, "config.json"), "utf-8"), "{ not json");
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), NEEDS);
});

test("the program is what the agent answers with, whatever it did to program.ts where it worked", async (t) => {
  const FIX = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ ran: "the answer" });`;
  const projectDir = projectWith(BOOM);
  const originalRepair = llm.repair;
  llm.repair = async (_prompt, { cwd }) => {
    // It tries a version of its own in place, makes it something to run, and puts a note beside it.
    writeFileSync(join(cwd, "program.ts"), `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ ran: "the draft" });`);
    chmodSync(join(cwd, "program.ts"), 0o755);
    writeFileSync(join(cwd, "note.txt"), "tried in place");
    return FIX;
  };
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const result = await runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 });
  assert.deepEqual(result, { status: "done", result: { ran: "the answer" } });
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), FIX);
  assert.equal(statSync(join(projectDir, "program.ts")).mode & 0o777, 0o600);
  assert.equal(readFileSync(join(projectDir, "note.txt"), "utf-8"), "tried in place");
  assert.deepEqual(leftovers(projectDir), []);
  // What it changed beside the program is the note: the program's own place is no part of that.
  assert.deepEqual(journalOf(projectDir)[0].find(record => record.kind === "fix").changed, ["note.txt"]);
});

test("an agent that makes program.ts a link to where it moved the program: its answer is put there, and the project has the link with what it leads to", async (t) => {
  const FIX = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ ran: "the answer" });`;
  const projectDir = projectWith(BOOM);
  const originalRepair = llm.repair;
  llm.repair = async (_prompt, { cwd }) => {
    mkdirSync(join(cwd, "src"));
    renameSync(join(cwd, "program.ts"), join(cwd, "src", "main.ts"));
    symlinkSync("src/main.ts", join(cwd, "program.ts"));
    return FIX;
  };
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.deepEqual(result, { status: "done", result: { ran: "the answer" } });
  assert.deepEqual(messages, []);
  assert.equal(readlinkSync(join(projectDir, "program.ts")), "src/main.ts");
  assert.equal(readFileSync(join(projectDir, "src", "main.ts"), "utf-8"), FIX);
  assert.equal(statSync(join(projectDir, "src", "main.ts")).mode & 0o777, 0o600);
  assert.deepEqual(leftovers(projectDir), []);
});

test("while a candidate is validated a fix is the program alone: nothing else of the validation is kept, so a fix that leaned on what its agent did would be installed without it", async (t) => {
  const projectDir = projectThatNeeds();
  const originalRepair = llm.repair;
  const told = {};
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });
  const before = readdirSync(projectDir).sort();
  const validate = () => captureConsole("warn", () => captureConsole("log", () =>
    validateProgram(projectDir, createBackend(loadConfig()), NEEDS, { timeout: 20_000, maxRepairAttempts: 1 }).then(() => "passed", (err) => err.message)));

  // The agent puts the project right, where it works, and answers with the program as it was: no fix, here.
  llm.repair = async (prompt, call) => {
    writeFileSync(join(call.cwd, "..", "made-beside-the-copy.txt"), "x");
    return mends(NEEDS, told)(prompt, call);
  };
  const unchanged = await validate();
  assert.match(unchanged.result.result, /Program failed: Failed after 1 repair attempt\(s\)[\s\S]*The repair returned the program unchanged\.$/);
  assert.deepEqual([told.kept, told.discarded], [false, true]);
  // One that leans on what the agent did does not find it where it is tried.
  llm.repair = mends(`${NEEDS}\n// (changed)`);
  assert.match((await validate()).result.result, /Program failed: Failed after 1 repair attempts[\s\S]*helper\.mjs/);
  // And one that stands by itself passes. Of what was done beside a copy that goes whole, nothing is told.
  llm.repair = async (prompt, call) => {
    writeFileSync(join(call.cwd, "..", "made-beside-the-copy.txt"), "x");
    return mends(`import { ctx } from "@trama-dev/runtime";\nimport * as fs from "fs";\nfs.writeFileSync("../made-by-the-run.txt", "x");\nawait ctx.done();`)(prompt, call);
  };
  const stands = await validate();
  assert.equal(stands.result.result, "passed");
  assert.deepEqual([stands.messages, stands.result.messages.filter(line => /agent asked for the fix/.test(line))], [[], []]);
  assert.deepEqual(readdirSync(projectDir).sort(), before);
  assert.equal(readFileSync(join(projectDir, "config.json"), "utf-8"), "{ not json");
});

test("where what an agent changes is to be discarded, a fix is the program alone: tried where the agent never was, and no fix if it is the program as it was", async (t) => {
  const fakeHome = makeTempDir("trama-home-");
  writeJson(join(fakeHome, ".trama", "config.json"), { agentChanges: "discard" });
  const projectDir = projectThatNeeds();
  const originalRepair = llm.repair;
  const told = {};
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); cleanupTempDir(fakeHome); });
  const state = () => [readdirSync(projectDir).filter(name => !["logs", "history", "node_modules"].includes(name)).sort(), readFileSync(join(projectDir, "config.json"), "utf-8")];
  const asItWas = [[".gitignore", "config.json", "meta.json", "package.json", "program.ts", "stale.txt"], "{ not json"];

  // The project put right and the program unchanged is, here, no fix: the program is all that would be taken.
  llm.repair = mends(NEEDS, told);
  const unchanged = await withEnv({ HOME: fakeHome }, () => runProgram({ projectDir, maxRepairAttempts: 2, timeout: 20_000 }));
  assert.equal(unchanged.status, "failed");
  assert.match(unchanged.reason, /Failed after 1 repair attempt\(s\)[\s\S]*The repair returned the program unchanged\.$/);
  assert.deepEqual([told.kept, told.discarded, told.asked], [false, true, "Output ONLY the fixed program. No explanation. (Or, where you fixed program.ts where it is, one line that begins \"IN THE FILE:\" and says what was wrong: the fixed program is then that file as you left it.)"]);
  assert.deepEqual(state(), asItWas);

  // A program that leans on what the agent did where it worked does not find it where it is tried.
  llm.repair = mends(`${NEEDS}\n// (changed)`);
  const leaning = await withEnv({ HOME: fakeHome }, () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.equal(leaning.status, "failed");
  assert.match(leaning.reason, /helper\.mjs/);
  assert.deepEqual(state(), asItWas);

  // And one that stands by itself is a fix as it ever was: what its run did arrives, what the agent did does not.
  llm.repair = mends(`import { ctx } from "@trama-dev/runtime";\nimport * as fs from "fs";\nfs.writeFileSync("by-the-run.txt", "x");\nawait ctx.done({ agents: fs.existsSync("helper.mjs") });`);
  const { result, messages } = await captureConsole("log", () => withEnv({ HOME: fakeHome }, () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 })));
  assert.deepEqual(result, { status: "done", result: { agents: false } });
  assert.deepEqual(state(), [[...asItWas[0], "by-the-run.txt", "state.json"].sort(), "{ not json"]);
  assert.equal(messages.some(line => /asked for the fix changed/.test(line)), false, messages.join("\n"));
  assert.equal("changed" in journalOf(projectDir).at(-1).find(record => record.kind === "fix"), false);
});

// --- Variables for a run ---

test("a run is given variables, and has them for its program, the commands it runs and the runs it asks for — its journal has their names, and not what they hold", async (t) => {
  const SECRETS = { outer: "s3cret-of-the-outer-run", inner: "s3cret-of-the-inner-run", once: "s3cret-for-one-command" };
  const inner = projectWith(`import { ctx, tools } from "@trama-dev/runtime";
import * as fs from "fs";
const want = JSON.parse(fs.readFileSync("want.json", "utf-8"));
const said = await tools.shell('[ "$OUTER/$INNER/$ONCE" = "$(cat all.txt)" ] && printf same', { env: { ONCE: want.once } });
await ctx.done({ own: process.env.OUTER === want.outer && process.env.INNER === want.inner, command: said.stdout });`);
  const outer = projectWith(`import { ctx, tools } from "@trama-dev/runtime";
import { runProgram } from "@trama-dev/runtime/runner";
import * as fs from "fs";
const want = JSON.parse(fs.readFileSync("want.json", "utf-8"));
process.env.SET_BY_THE_PROGRAM = "its own";
const plain = await tools.shell('[ "$OUTER/$SET_BY_THE_PROGRAM/$TRAMA_PORT/$TRAMA_INIT" = "$(cat plain.txt)" ] && printf same');
const over = await tools.shell('printf %s "$OUTER"; command -v sh >/dev/null && printf " found"', { env: { OUTER: "for this command" } });
const again = await tools.shell('[ "$OUTER" = "$(cat outer.txt)" ] && printf same');
const refused = [];
for (const env of [{ "": "x" }, { TRAMA_PORT: "1" }, { N: 1 }, { Z: "a\\0b" }, ["A"], "KEY=" + want.once, { ["KEY=" + want.once]: "x" }]) refused.push(await tools.shell("true", { env }).then(() => "carried out", (err) => err.message));
const nested = await runProgram({ projectDir: ctx.input.args.inner, env: { INNER: want.inner }, maxRepairAttempts: 0, timeout: 20000 });
await ctx.done({
  own: process.env.OUTER === want.outer, bridge: Boolean(process.env.TRAMA_PORT && process.env.TRAMA_INIT),
  plain: plain.stdout, over: over.stdout, again: again.stdout, refused, nested: nested.result,
});`);
  for (const dir of [inner, outer]) {
    writeJson(join(dir, "want.json"), SECRETS);
    writeText(join(dir, "all.txt"), [SECRETS.outer, SECRETS.inner, SECRETS.once].join("/"));
    writeText(join(dir, "plain.txt"), `${SECRETS.outer}///`);
    writeText(join(dir, "outer.txt"), SECRETS.outer);
  }
  t.after(() => { cleanupTempDir(inner); cleanupTempDir(outer); });

  const result = await runProgram({ projectDir: outer, env: { OUTER: SECRETS.outer }, args: { inner }, maxRepairAttempts: 0, timeout: 40_000 });
  assert.equal(result.status, "done", result.reason);
  assert.deepEqual(result.result, {
    own: true, bridge: true, plain: "same", over: "for this command found", again: "same",
    refused: [
      'trama runtime error: Invalid field: env has a name no variable can have: ""',
      // (The two names a program finds its runner by are passed over, not refused: see the next test.)
      "carried out",
      'trama runtime error: Invalid field: env gives "N" what is not text a variable can hold',
      'trama runtime error: Invalid field: env gives "Z" what is not text a variable can hold',
      "trama runtime error: Invalid field: env (expected object or undefined)",
      "trama runtime error: Invalid field: env (expected object or undefined)",
      'trama runtime error: Invalid field: env has a name no variable can have: "KEY=…"',
    ],
    nested: { own: true, command: "same" },
  });

  // On record: which variables — of the run, of each call — and nothing of what they hold.
  const [outerJournal] = journalOf(outer), [innerJournal] = journalOf(inner);
  assert.deepEqual(outerJournal[0].env, ["OUTER"]);
  assert.deepEqual(innerJournal[0].env, ["OUTER", "INNER"]);
  const requests = (journal, endpoint) => journal.filter(record => record.kind === "call" && record.endpoint === endpoint).map(record => record.request.env);
  assert.deepEqual(requests(outerJournal, "/tools/shell"), [undefined, ["OUTER"], undefined, [""], ["TRAMA_PORT"], ["N"], ["Z"], "(an array)", "(string)", ["KEY=…"]]);
  assert.deepEqual(requests(outerJournal, "/run/program"), [["INNER"]]);
  assert.deepEqual(requests(innerJournal, "/tools/shell"), [["ONCE"]]);
  for (const dir of [inner, outer]) {
    const text = readdirSync(join(dir, "logs", "journal")).map(name => readFileSync(join(dir, "logs", "journal", name), "utf-8")).join("\n");
    for (const secret of Object.values(SECRETS)) assert.equal(text.includes(secret), false, `${secret} is in a journal of ${dir}`);
  }

  // Asked of a runner directly, what is no variable is refused before anything is run.
  for (const [env, why] of [[{ N: 1 }, /env gives "N" what is not text a variable can hold/], [{ "A=secret": "x" }, /env has a name no variable can have: "A=…"$/], ["A=1", /env is an object of variables/], [["A=1"], /env is an object of variables/]]) {
    await assert.rejects(() => runProgram({ projectDir: inner, env, maxRepairAttempts: 0, timeout: 20_000 }), why);
  }
  assert.equal(journalOf(inner).length, 1, "nothing was run, so nothing was recorded");
});

test("a fix is tried with the variables its run was started with", async (t) => {
  const projectDir = projectWith(BOOM);
  const originalRepair = llm.repair;
  llm.repair = async () => `import { ctx, tools } from "@trama-dev/runtime";
const said = await tools.shell('printf %s "$GIVEN"');
await ctx.done({ own: process.env.GIVEN, command: said.stdout });`;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const { result, messages } = await captureConsole("log", () => runProgram({ projectDir, env: { GIVEN: "to the run" }, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.deepEqual(result, { status: "done", result: { own: "to the run", command: "to the run" } });
  assert.deepEqual(messages.filter(line => /asked for the fix changed/.test(line)), []);
  // (And of a fix that is the program alone, the record says nothing of anything else.)
  assert.deepEqual(Object.keys(journalOf(projectDir)[0].find(record => record.kind === "fix")).filter(name => /^changed|^alone/.test(name)), []);
});

test("an agent that only rewrote program.ts where it worked, and answers with the program as it was, has fixed nothing", async (t) => {
  const projectDir = projectWith(BOOM);
  const originalRepair = llm.repair;
  llm.repair = async (_prompt, { cwd }) => { writeFileSync(join(cwd, "program.ts"), "// its own idea of the program"); return BOOM; };
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const result = await runProgram({ projectDir, maxRepairAttempts: 2, timeout: 20_000 });
  assert.equal(result.status, "failed");
  assert.match(result.reason, /Failed after 1 repair attempt\(s\)[\s\S]*The repair returned the program unchanged, and changed nothing else in the project\./);
  assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), BOOM);
});

test("of the many paths an agent changed for a fix, the journal has two hundred and says how many there were; the run shows ten", async (t) => {
  const projectDir = projectWith(BOOM);
  const originalRepair = llm.repair;
  const name = (i) => `made-${String(i).padStart(3, "0")}.txt`;
  llm.repair = async (_prompt, { cwd }) => {
    for (let i = 0; i < 205; i++) writeFileSync(join(cwd, name(i)), "");
    return `import { ctx } from "@trama-dev/runtime";\nawait ctx.done();`;
  };
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const { result, messages } = await captureConsole("log", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.equal(result.status, "done", result.reason);
  const ten = Array.from({ length: 10 }, (_, i) => name(i)).join(", ");
  assert.ok(messages.includes(`[trama] the agent asked for the fix changed 205 path(s) beside the program: ${ten}, …`), messages.join("\n"));
  const fix = journalOf(projectDir)[0].find(record => record.kind === "fix");
  assert.deepEqual([fix.changed.length, fix.changed[0], fix.changed.at(-1), fix.changedInAll], [200, name(0), name(199), 205]);
  assert.equal(readdirSync(projectDir).filter(entry => entry.startsWith("made-")).length, 205);
});

test("a program hands on its own environment by giving it: the two names it finds its runner by are passed over, and a variable given as undefined is one not given", async (t) => {
  const inner = projectWith(`import { ctx, tools } from "@trama-dev/runtime";
const said = await tools.shell('printf %s "$SET_BY_THE_OUTER/\${TRAMA_PORT:-none}"', { env: { ...process.env, NOT_GIVEN: undefined } });
await ctx.done({ own: process.env.SET_BY_THE_OUTER, command: said.stdout, reached: "its own runner" });`);
  const outer = projectWith(`import { ctx, tools } from "@trama-dev/runtime";
import { runProgram } from "@trama-dev/runtime/runner";
process.env.SET_BY_THE_OUTER = "handed on";
const nested = await runProgram({ projectDir: ctx.input.args.inner, env: process.env, maxRepairAttempts: 0, timeout: 20000 });
const command = await tools.shell('printf %s "$SET_BY_THE_OUTER/\${TRAMA_PORT:-none}/\${TRAMA_INIT:-none}"', { env: process.env });
await ctx.done({ nested: nested.result ?? nested.reason, command: command.stdout });`);
  t.after(() => { cleanupTempDir(inner); cleanupTempDir(outer); });

  const result = await runProgram({ projectDir: outer, args: { inner }, maxRepairAttempts: 0, timeout: 40_000 });
  assert.deepEqual(result, {
    status: "done",
    result: { nested: { own: "handed on", command: "handed on/none", reached: "its own runner" }, command: "handed on/none/none" },
  });
  // Asked of a runner directly, the same: and what was given is as it was when it was given, whatever becomes of the object.
  const env = { GIVEN: "when asked", NOT_GIVEN: undefined, TRAMA_PORT: "1", TRAMA_INIT: "/nowhere" };
  const shows = projectWith(`import { ctx, tools } from "@trama-dev/runtime";
await new Promise((resolve) => setTimeout(resolve, 300));
const said = await tools.shell('printf %s "$GIVEN/\${LATER:-none}"');
await ctx.done({ own: [process.env.GIVEN, process.env.LATER ?? null, "NOT_GIVEN" in process.env], command: said.stdout });`);
  t.after(() => cleanupTempDir(shows));
  const run = runProgram({ projectDir: shows, env, maxRepairAttempts: 0, timeout: 20_000 });
  Object.assign(env, { GIVEN: "changed afterwards", LATER: "put in afterwards" });
  assert.deepEqual(await run, { status: "done", result: { own: ["when asked", null, false], command: "when asked/none" } });
  assert.deepEqual(journalOf(shows)[0][0].env, ["GIVEN"]);
});

test("a program's calls reach its runner whatever proxy its environment names", async (t) => {
  const { createServer: createHttpServer } = await import("node:http");
  let caught = 0;
  const proxy = createHttpServer((req, res) => { caught += 1; res.end(JSON.stringify({ result: null })); });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const projectDir = projectWith(`import { ctx, tools } from "@trama-dev/runtime";\nawait tools.write("written.txt", "by the runner");\nawait ctx.done({ reached: true });`);
  t.after(() => { proxy.close(); cleanupTempDir(projectDir); });

  const env = { NODE_USE_ENV_PROXY: "1", HTTP_PROXY: `http://127.0.0.1:${proxy.address().port}`, http_proxy: `http://127.0.0.1:${proxy.address().port}`, NO_PROXY: "", no_proxy: "" };
  const result = await runProgram({ projectDir, env, maxRepairAttempts: 0, timeout: 20_000 });
  assert.deepEqual(result, { status: "done", result: { reached: true } });
  assert.equal(readFileSync(join(projectDir, "written.txt"), "utf-8"), "by the runner");
  assert.equal(caught, 0);
});

test("an agent that leaves its copy where no program can be put, or moves it away, has its fix tried by itself — which is said — and nothing is done where a link leads", { skip: process.getuid?.() === 0 }, async (t) => {
  const FIX = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ ran: "the answer" });`;
  const victim = makeTempDir("trama-victim-");
  writeText(join(victim, "theirs.txt"), "somebody's own");
  const leaves = {
    "its copy closed to listing": (cwd) => chmodSync(cwd, 0o300),
    "the directory its copy is in closed": (cwd) => chmodSync(join(cwd, ".."), 0o000),
    "a directory where the program was": (cwd) => { rmSync(join(cwd, "program.ts")); mkdirSync(join(cwd, "program.ts")); },
    "a link to somebody's directory where its copy was": (cwd) => { renameSync(cwd, `${cwd}-moved`); symlinkSync(victim, cwd); },
    "nothing where its copy was": (cwd) => renameSync(cwd, `${cwd}-moved`),
    // (A directory with nothing in it: taken for the copy, it would have the project emptied to match.)
    "another directory where its copy was": (cwd) => { renameSync(cwd, `${cwd}-moved`); mkdirSync(cwd); },
  };
  const originalRepair = llm.repair;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(victim); });

  for (const [what, does] of Object.entries(leaves)) {
    const projectDir = projectWith(BOOM);
    t.after(() => cleanupTempDir(projectDir));
    let asked = 0;
    llm.repair = async (_prompt, { cwd }) => {
      asked += 1;
      writeFileSync(join(cwd, "made-by-the-agent.txt"), "x");
      does(cwd);
      return FIX;
    };
    const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 2, timeout: 20_000 }));
    assert.deepEqual(result, { status: "done", result: { ran: "the answer" } }, what);
    assert.equal(asked, 1, what);
    assert.equal(messages.length, 1, `${what}: ${messages.join("\n")}`);
    assert.match(messages[0], /^\[trama\] the fix is tried by itself, and nothing else its agent did is kept: the copy the agent worked in cannot be used \(.+\)$/, what);
    assert.equal(readFileSync(join(projectDir, "program.ts"), "utf-8"), FIX, what);
    assert.equal(existsSync(join(projectDir, "made-by-the-agent.txt")), false, what);
    assert.equal(existsSync(join(projectDir, "meta.json")), true, what);
    assert.equal(typeof journalOf(projectDir)[0].find(record => record.kind === "fix").alone, "string", what);
    assert.deepEqual(readdirSync(victim), ["theirs.txt"], what);
  }

  // And where it left no place for a program and answers with the program as it was, there is nothing to try.
  const projectDir = projectWith(BOOM);
  t.after(() => cleanupTempDir(projectDir));
  llm.repair = async (_prompt, { cwd }) => { writeFileSync(join(cwd, "made-by-the-agent.txt"), "x"); renameSync(cwd, `${cwd}-moved`); return BOOM; };
  const result = await runProgram({ projectDir, maxRepairAttempts: 2, timeout: 20_000 });
  assert.match(result.reason, /Failed after 1 repair attempt\(s\)[\s\S]*The repair returned the program unchanged\.$/);
});

test("what the runner writes for an agent is said with what the agent did: a module the agent made program.ts a link to holds the program, and is named", async (t) => {
  const FIX = `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ ran: "the answer" });`;
  const projectDir = projectWith(BOOM);
  writeText(join(projectDir, "helper.ts"), "export const HELPER = 42;\n");
  mkdirSync(join(projectDir, "data"));
  const originalRepair = llm.repair;
  llm.repair = async (_prompt, { cwd }) => {
    rmSync(join(cwd, "program.ts"));
    symlinkSync("helper.ts", join(cwd, "program.ts"));
    // And it leaves a directory nobody may look into, with something in it.
    writeFileSync(join(cwd, "data", "made.txt"), "by the agent");
    chmodSync(join(cwd, "data"), 0o000);
    return FIX;
  };
  t.after(() => { llm.repair = originalRepair; chmodSync(join(projectDir, "data"), 0o755); cleanupTempDir(projectDir); });

  const { result, messages } = await captureConsole("log", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.deepEqual(result, { status: "done", result: { ran: "the answer" } });
  assert.equal(readlinkSync(join(projectDir, "program.ts")), "helper.ts");
  assert.equal(readFileSync(join(projectDir, "helper.ts"), "utf-8"), FIX);
  const changed = process.getuid?.() === 0 ? ["data", "data/made.txt", "helper.ts"] : ["data", "data/made.txt", "helper.ts"];
  assert.ok(messages.includes(`[trama] the agent asked for the fix changed 3 path(s) beside the program: ${changed.join(", ")}`), messages.join("\n"));
  assert.deepEqual(journalOf(projectDir)[0].find(record => record.kind === "fix").changed, changed);
  assert.equal(statSync(join(projectDir, "data")).mode & 0o777, 0o000);
});

test("a name beside a copy that is made to lead elsewhere is no longer what is beside the project: that is said too", async (t) => {
  const home = makeTempDir("trama-among-");
  const projectDir = join(home, "the-project");
  createProjectFixture(projectDir, { scaffold: false, programSource: BOOM });
  writeText(join(home, "one.json"), '"one"');
  writeText(join(home, "other.json"), '"other"');
  const originalRepair = llm.repair;
  llm.repair = fixThat(`fs.rmSync("../one.json"); fs.symlinkSync(fs.realpathSync("../other.json"), "../one.json");`);
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(home); });

  const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.equal(result.status, "done", result.reason);
  assert.ok(messages.some(line => line.startsWith("[trama]   ../one.json — it was removed, or something else put there")), messages.join("\n"));
  assert.equal(messages.some(line => /other\.json/.test(line)), false, messages.join("\n"));
  assert.equal(readFileSync(join(home, "one.json"), "utf-8"), '"one"');
});

test("a fix that moves its program aside and writes another in its place, where the place it moved it to is taken: the project keeps the fix as it ran", async (t) => {
  const projectDir = projectWith(BOOM);
  // Somebody makes a file of the name the run moves its program to.
  const fix = (await fixThat(`fs.writeFileSync(${JSON.stringify(join(projectDir, "old.ts"))}, "THEIRS");
fs.renameSync("program.ts", "old.ts"); fs.writeFileSync("program.ts", ${JSON.stringify(SELF)});`)()).trimEnd();
  const originalRepair = llm.repair;
  llm.repair = async () => fix;
  t.after(() => { llm.repair = originalRepair; cleanupTempDir(projectDir); });

  const { result, messages } = await captureConsole("warn", () => runProgram({ projectDir, maxRepairAttempts: 1, timeout: 20_000 }));
  assert.equal(result.status, "done");
  // What the program was and what it made of itself are one thing: where the one does not arrive, the other does not.
  assert.deepEqual(shapeOf(projectDir, ["program.ts", "old.ts"]), { "program.ts": `file 600 ${JSON.stringify(fix)}`, "old.ts": 'file 644 "THEIRS"' });
  assert.ok(messages.some(line => /program\.ts — it is one thing with old\.ts, which did not arrive/.test(line)), messages.join("\n"));
});

test("the file a run of a version is started from is taken away though its runner is killed outright", async (t) => {
  const fakeHome = makeTempDir("trama-home-"), projectDir = makeTempDir("trama-runner-"), signalDir = makeTempDir("trama-signal-");
  t.after(() => { for (const dir of [fakeHome, projectDir, signalDir]) cleanupTempDir(dir); });
  const started = join(signalDir, "started.pid");
  createProjectFixture(projectDir, {
    programSource: `import { ctx } from "@trama-dev/runtime";
import { writeFileSync } from "fs";
if (!(ctx.input.args as any).quick) {
  writeFileSync(${JSON.stringify(started)}, String(process.pid));
  await new Promise((resolve) => setTimeout(resolve, 60000));
}
await ctx.done();`,
  });
  // (A first run puts the program on record as version 1; the second is of that version, and does not end.)
  const run = (more) => `await runProgram({ projectDir: ${JSON.stringify(projectDir)}, maxRepairAttempts: 0, timeout: 60000, ${more} });`;
  const { child, exited } = startRunnerProcess(fakeHome, projectDir, { setup: `${run("args: { quick: true }")}\n${run("version: 1")}` });
  const ofTheRun = () => readdirSync(projectDir).filter((name) => name.startsWith(".trama-run-"));
  await waitFor(() => existsSync(started), "the run of the version to start", 30_000);
  assert.equal(ofTheRun().length, 1);
  child.kill("SIGKILL");
  await exited;
  await waitFor(() => ofTheRun().length === 0, "the file the run was started from to be taken away", 15_000);
});

test("a first version of a project nothing was recorded of yet is put on record: where it is kept is made for it", (t) => {
  const projectDir = makeTempDir("trama-runner-");
  t.after(() => cleanupTempDir(projectDir));
  createProjectFixture(projectDir, { scaffold: false });
  assert.equal(existsSync(join(projectDir, "history")), false);
  assert.equal(copyToHistory(projectDir, "found"), 1);
  assert.deepEqual(readdirSync(join(projectDir, "history")).sort(), ["0001.ts", "index.jsonl"]);
});
