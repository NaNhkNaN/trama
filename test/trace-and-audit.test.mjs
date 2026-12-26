// Regression & integration tests for journal trace digests, holdout quarantine, and adaptive two-tier coding-harness:
//   - /project/digest (summarizeJournal, formatRunDigest), improve-by-check tell="traces" physical heldBack quarantine, and write-by-trial traces=true feedback.
//   - coding-harness auditWhen="adaptive" (read_many, search, local pre-checks, mandatory clean-context audit, dynamic reserve, turn notice, and filter-block scrubbing).
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatRunDigest, readHistory, runProgram, summarizeJournal } from "../packages/runtime/dist/index.js";
import { user } from "./pi-user.mjs";
import {
  REPO_ROOT, captureConsole, cleanupTempDir, createProjectFixture, makeTempDir, readJson, withEnv, writeJson,
} from "./helpers.mjs";

const quietly = (fn) => captureConsole("warn", () => captureConsole("log", fn)).then(({ result }) => result);

test("summarizeJournal extracts white-box trace digests over IPC, improve-by-check tell='traces' physically quarantines heldBack from project history/journals, and write-by-trial traces=true injects trial digests", async (t) => {
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const request = JSON.parse(body);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (choices, usage) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: request.model, choices, ...(usage && { usage }) })}\n\n`);
      send([{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: "stop" }]);
      send([], { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });

  const it = await user(t);
  it.put(it.agentDir, "models.json", JSON.stringify({
    providers: {
      fake: {
        baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
        api: "openai-completions",
        apiKey: "k",
        models: [{ id: "worker-m", cost: { input: 0.2, output: 0.4, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "worker-m", maxRepairAttempts: 0 }));

  const at = (name) => join(it.agentDir, ".trama", "projects", name);

  // Target project `words`: initially only uppercases "shown_a", fails on "shown_b" and held-back "secret_holdout_z"
  const INIT_PROG = `
    import { ctx, agent, tools } from "@trama-dev/runtime";
    const { word } = ctx.input.args as { word?: string };
    await tools.write("last.txt", String(word ?? "own"));
    await agent.complete({ messages: [{ role: "user", content: "step" }] });
    const w = String(word ?? "own");
    await ctx.done({ said: w === "shown_a" ? w.toUpperCase() : w });
  `;
  const FIXED_PROG = INIT_PROG.replace('w === "shown_a" ? w.toUpperCase() : w', "w.toUpperCase()");

  createProjectFixture(at("words"), { programSource: INIT_PROG, metaInput: { prompt: "words", args: { word: "shown_a" } } });
  createProjectFixture(at("judge"), {
    programSource: `
      import { ctx } from "@trama-dev/runtime";
      const { result, args } = ctx.input.args as any;
      const ok = result?.said === String(args.word).toUpperCase();
      await ctx.done({ ok, score: ok ? 1 : 0, notes: ok ? "good:" + args.word : "bad:" + args.word });
    `,
  });

  // Scribe writer inspects the prompt AND checks `words` history/journals to ensure zero heldBack leakage!
  const seenFile = join(it.agentDir, "scribe-seen.jsonl");
  writeFileSync(seenFile, "");
  createProjectFixture(at("scribe"), {
    programSource: `
      import { ctx } from "@trama-dev/runtime";
      import { readHistory, resolveProject, summarizeJournal } from "@trama-dev/runtime/runner";
      import { appendFileSync, readdirSync, readFileSync } from "node:fs";
      import { join } from "node:path";
      const { prompt, program } = ctx.input.args as any;
      if (prompt === undefined) { await ctx.done({ nothing: "validation" }); }
      else {
        const wdir = resolveProject("words");
        const hist = await readHistory(wdir);
        const dig = await summarizeJournal(wdir);
        const jdir = join(wdir, "logs", "journal");
        const rawJournals = readdirSync(jdir).map((f) => readFileSync(join(jdir, f), "utf-8")).join("\\n");
        appendFileSync(${JSON.stringify(seenFile)}, JSON.stringify({
          prompt,
          runsInHistory: hist.runs.length,
          leakedInHistory: JSON.stringify(hist).includes("secret_holdout_z"),
          leakedInJournals: rawJournals.includes("secret_holdout_z"),
          digestTurns: dig?.assistantTurns ?? null,
        }) + "\\n");
        const callNum = (prompt.match(/ — kept at /g) ?? []).length;
        await ctx.done({ program: callNum === 0 ? ${JSON.stringify(FIXED_PROG)} : program, said: "upgraded" });
      }
    `,
  });

  cpSync(join(REPO_ROOT, "examples", "write-by-trial"), at("write-by-trial"), { recursive: true });
  const wbtMeta = readJson(join(at("write-by-trial"), "meta.json"));
  writeJson(join(at("write-by-trial"), "meta.json"), {
    ...wbtMeta,
    input: {
      ...wbtMeta.input,
      args: {
        writer: "scribe",
        inputs: [{ word: "shown_a" }, { word: "shown_b" }],
        check: "judge",
        tries: 1,
        traces: true,
      },
    },
  });

  cpSync(join(REPO_ROOT, "examples", "improve-by-check"), at("improve"), { recursive: true });

  const { result: out } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("improve"),
        timeout: 120_000,
        args: {
          project: "words",
          check: "judge",
          inputs: [{ word: "shown_a" }, { word: "shown_b" }],
          heldBack: [{ word: "secret_holdout_z" }],
          tell: "traces",
          write: "write-by-trial",
        },
      })
    )
  );

  assert.equal(out.status, "done", out.reason);
  assert.equal(out.result.kept, true);
  assert.deepEqual(out.result.before, { ok: 0, of: 1, score: 0 });
  assert.deepEqual(out.result.after, { ok: 1, of: 1, score: 1 });

  const seen = readFileSync(seenFile, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(seen.length, 2);
  // 1. ZERO heldBack leakage in prompt, history/runs.jsonl, or logs/journal/*.jsonl!
  for (const s of seen) {
    assert.equal(s.leakedInHistory, false, "heldBack leaked into target history");
    assert.equal(s.leakedInJournals, false, "heldBack leaked into target journals");
    assert.equal(s.prompt.includes("secret_holdout_z"), false, "heldBack leaked into writer prompt");
    assert.equal(s.runsInHistory, 2, "only the 2 shown inputs should be recorded on target project");
    assert.equal(s.digestTurns, 1);
  }
  // 2. Both improve-by-check (seen[0]) and write-by-trial (seen[1]) injected structured white-box trace digests!
  assert.match(seen[0].prompt, /trace\[done\]: turns=1, tools=0/);
  assert.match(seen[0].prompt, /edited\(1\)=\[last\.txt\]/);
  assert.match(seen[1].prompt, /What you wrote — kept at [^]*trace\[done\]: turns=1/);

  // And even AFTER candidate evaluation, target project history has ONLY the 4 shown runs (2 before + 2 after), ZERO heldBack!
  const finalHist = await withEnv(it.env, () => readHistory(at("words")));
  assert.equal(finalHist.runs.length, 4);
  assert.equal(JSON.stringify(finalHist).includes("secret_holdout_z"), false);

  const topDigest = await withEnv(it.env, () => summarizeJournal(at("words")));
  assert.ok(topDigest);
  assert.match(formatRunDigest(topDigest), /trace\[done\]: turns=1/);
});

test("coding-harness auditWhen='adaptive' enforces local coverage/test pre-checks, scrubs provider filter blocks, runs clean-context audit, and scales dynamic reserve & turn guards", async (t) => {
  let mode = "cascade";
  let step = 0;
  let auditCalls = 0;
  let blockedOnce = false;
  const workerRequests = [];

  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const request = JSON.parse(body);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (choices, usage) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: request.model, choices, ...(usage && { usage }) })}\n\n`);

      if (request.model === "sol-reviewer") {
        auditCalls += 1;
        // Consume 3 calls if allowed, or emit approval/rejection
        const txt = JSON.stringify({ approved: true, findings: [] });
        send([{ index: 0, delta: { role: "assistant", content: txt }, finish_reason: null }]);
        send([{ index: 0, delta: {}, finish_reason: "stop" }]);
        send([], { prompt_tokens: 200, completion_tokens: 30, total_tokens: 230 });
        res.end("data: [DONE]\n\n");
        return;
      }

      workerRequests.push(request);
      // Simulate provider content-filter block if raw POISON_TRAVERSAL_PAYLOAD is still unredacted in messages!
      const rawText = JSON.stringify(request.messages);
      if (rawText.includes("POISON_TRAVERSAL_PAYLOAD")) {
        blockedOnce = true;
        res.write(`data: ${JSON.stringify({ error: { message: "This request was blocked as it seems to violate usage policy." } })}\n\n`);
        res.end("data: [DONE]\n\n");
        return;
      }

      step += 1;
      let does;
      if (mode === "cascade") {
        const script = [
          { name: "search", args: { pattern: "computeTotal", path: "src" } },
          { name: "read", args: { path: "src/a.js" } },
          { name: "edit", args: { path: "src/a.js", find: "return x + 1;", replace: "return x + 2;" } },
          // Finish #1: rejected by Tier-1 because no verification shell command ran after edit! ($0, 0 auditCalls)
          { name: "finish", args: { summary: "edited a.js without running tests" } },
          // Run shell that outputs POISON_TRAVERSAL_PAYLOAD -> triggers provider filter block on next turn, which gets scrubbed!
          { name: "shell", args: { command: "node --test && echo POISON_TRAVERSAL_PAYLOAD", seconds: 30 } },
          // Finish #2: rejected by Tier-1 coverage pre-check because sibling `src/b.js` (imported by `src/a.js`) was never read! ($0, 0 auditCalls)
          { name: "finish", args: { summary: "tested a.js but skipped b.js" } },
          // Batch read remaining src modules in 1 call via read_many!
          { name: "read_many", args: { paths: ["src/b.js", "src/c.js"] } },
          // Finish #3: Tier-1 passes; tier1Count > 0 triggers Tier-2 `sol-reviewer` once -> approved!
          { name: "finish", args: { summary: "inspected all modules and verified" } },
        ];
        does = script[step - 1] ?? { name: "finish", args: { summary: "done" } };
      } else if (mode === "closing_turn_guard") {
        // Low remaining turns (turns: 7, 4 steps -> asked=4, turnsLeft=3 < dynamicReserve 6): emits countdown notice and skips impossible late audit!
        const script = [
          { name: "read_many", args: { paths: ["src/a.js", "src/b.js", "src/c.js"] } },
          { name: "edit", args: { path: "src/b.js", find: "export const offset = 2;", replace: "export const offset = 3;" } },
          { name: "shell", args: { command: "node -e 'import(\"./src/b.js\").then(m => { if (m.offset !== 3) process.exit(1); })'", seconds: 30 } },
          { name: "finish", args: { summary: "cleanly closed under turn guard" } },
        ];
        does = script[step - 1] ?? { name: "finish", args: { summary: "done" } };
      } else {
        // Ample turns & budget (turns: 25, budget: 50): even when worker runs read_many + self-written node -e probe,
        // Clean-Context Audit #1 (rejections === 0) MUST run (never bypassed by tainted-context self-probes!).
        const script = [
          { name: "read_many", args: { paths: ["src/a.js", "src/b.js", "src/c.js"] } },
          { name: "edit", args: { path: "src/b.js", find: "export const offset = 3;", replace: "export const offset = 4;" } },
          { name: "shell", args: { command: "node -e 'import(\"./src/b.js\").then(m => { if (m.offset !== 4) process.exit(1); })'", seconds: 30 } },
          { name: "finish", args: { summary: "cleanly probed and audited" } },
        ];
        does = script[step - 1] ?? { name: "finish", args: { summary: "done" } };
      }

      send([{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `c-${step}`, type: "function", function: { name: does.name, arguments: JSON.stringify(does.args ?? {}) } }] }, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
      send([], { prompt_tokens: 300, completion_tokens: 40, total_tokens: 340 });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });

  const it = await user(t);
  it.put(it.agentDir, "models.json", JSON.stringify({
    providers: {
      fake: {
        baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
        api: "openai-completions",
        apiKey: "k",
        models: [
          { id: "terra-worker", cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 } },
          { id: "sol-reviewer", cost: { input: 2.0, output: 4.0, cacheRead: 0, cacheWrite: 0 } },
        ],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "terra-worker", maxRepairAttempts: 0 }));

  const at = (name) => join(it.agentDir, ".trama", "projects", name);
  const EXAMPLE = join(REPO_ROOT, "examples", "coding-harness");
  createProjectFixture(at("harness"), { programSource: readFileSync(join(EXAMPLE, "program.ts"), "utf-8") });
  const { description, parameters, returns } = readJson(join(EXAMPLE, "meta.json"));
  writeJson(join(at("harness"), "meta.json"), { ...readJson(join(at("harness"), "meta.json")), description, parameters, returns });

  // Auditor tries to make 4 calls so we can also verify 1-tool-per-turn dynamic reserve = { calls: 6 } under a tight 15-call budget!
  createProjectFixture(at("auditor"), {
    programSource: `
      import { ctx, agent } from "@trama-dev/runtime";
      if (ctx.input.args.dryRun === true) { await ctx.done({ approved: true, findings: [] }); }
      else {
        let failed = false;
        for (let i = 0; i < 4; i++) {
          try {
            await agent.complete({ messages: [{ role: "user", content: "audit " + i }] });
          } catch (e) {
            failed = true;
            await ctx.fail(String((e as Error).message));
            break;
          }
        }
        if (!failed) await ctx.done({ approved: true, findings: [] });
      }
    `,
    metaInput: { prompt: "audit", args: { dryRun: true } },
  });
  writeJson(join(at("auditor"), "meta.json"), {
    ...readJson(join(at("auditor"), "meta.json")),
    parameters: { "focus?": "string", "dryRun?": "boolean" },
    provider: "fake",
    model: "sol-reviewer",
    budget: { calls: 8 },
  });

  const codebase = makeTempDir("trama-adaptive-work-");
  t.after(() => cleanupTempDir(codebase));
  mkdirSync(join(codebase, "src"), { recursive: true });
  mkdirSync(join(codebase, "test"), { recursive: true });
  writeFileSync(join(codebase, "src", "a.js"), 'import { offset } from "./b.js";\nexport function computeTotal(x) {\n  const baseValueUniqueLine = x + offset;\n  return x + 1;\n}\n');
  writeFileSync(join(codebase, "src", "b.js"), 'export const offset = 2;\nexport const uniqueLineInModuleB = "module-b-invariant-marker";\n');
  writeFileSync(join(codebase, "src", "c.js"), 'export const helperFlagUniqueLine = "module-c-helper-marker";\n');
  writeFileSync(join(codebase, "test", "basic.test.js"), 'import test from "node:test";\ntest("ok", () => {});\n');

  // Run 1 ("cascade"): 1-tool-per-turn worker under tight 13-call budget!
  // Worker uses 9 requests (including 1 blocked + 8 tool steps) -> at Finish #3 (after 8 successful turns), 13 - 9 = 4 calls left < dynamicReserve (6 calls for 1-tool-per-turn!),
  // so auditor stops after 0 or 1 call via dynamicReserve={calls:6}, degrades gracefully, and worker finishes cleanly!
  const { result: run1 } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("harness"),
        workspaceDir: codebase,
        making: false,
        budget: { calls: 13 },
        args: { task: "Fix computeTotal", programs: "use", auditWith: "auditor", auditWhen: "adaptive", turns: 25 },
        timeout: 60_000,
      })
    )
  );
  assert.equal(run1.status, "done", run1.reason);
  assert.equal(blockedOnce, true, "simulated provider filter block must have fired and recovered");
  // Check tool outputs in final worker request: Tier-1 caught untested edit, scrubbed blocked output, and Tier-1 caught unread src/b.js + src/c.js!
  const lastToolMsgs = workerRequests.at(-1).messages.filter((m) => m.role === "tool").map((m) => m.content);
  assert.match(lastToolMsgs[3], /local pre-check.*modified files since your last passing test/);
  assert.match(lastToolMsgs[4], /exit code 0\n\[tool output redacted after provider filter block/);
  assert.match(lastToolMsgs[5], /local coverage pre-check — 0 auditor calls spent.*src\/b\.js/);
  // Because worker used 9 calls out of 13 (leaving 4 < 6 reserved for 1-tool-per-turn!), dynamicReserve({calls:6}) stopped auditor immediately (0 calls) so parent never starved!
  assert.equal(auditCalls, 0);

  // Run 2 ("closing_turn_guard"): tight 7-turn ceiling -> injects [Harness notice: 4 turns remaining of 7...] and skips impossible late audit when turnsLeft (3) < dynamicReserve (6)!
  mode = "closing_turn_guard";
  step = 0;
  auditCalls = 0;
  workerRequests.length = 0;
  const { result: run2 } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("harness"),
        workspaceDir: codebase,
        making: false,
        budget: { calls: 50 },
        args: { task: "Update offset", programs: "use", auditWith: "auditor", auditWhen: "adaptive", turns: 7 },
        timeout: 60_000,
      })
    )
  );
  assert.equal(run2.status, "done", run2.reason);
  assert.equal(run2.result.summary, "cleanly closed under turn guard");
  assert.match(JSON.stringify(workerRequests.at(-1).messages), /Harness notice: ~?4 (?:effective )?turns remaining/);
  assert.equal(auditCalls, 0, "remaining-turn guard must skip late audit when turnsLeft < dynamicReserve");

  // Run 3 ("mandatory_audit1"): ample turns & budget -> worker self-probe never bypasses Clean-Context Audit #1!
  mode = "mandatory_audit1";
  step = 0;
  auditCalls = 0;
  workerRequests.length = 0;
  const { result: run3 } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("harness"),
        workspaceDir: codebase,
        making: false,
        budget: { calls: 50 },
        args: { task: "Update offset to 4", programs: "use", auditWith: "auditor", auditWhen: "adaptive", turns: 25 },
        timeout: 60_000,
      })
    )
  );
  assert.equal(run3.status, "done", run3.reason);
  assert.equal(run3.result.summary, "cleanly probed and audited");
  assert.equal(auditCalls, 4, "Clean-Context Audit #1 must always execute when budget and turns permit");
});

test("code-auditor preserves concurrent external edits on 0 probes and fails closed without a verdict; improve-by-check quarantines holdout-only baselines and counts quarantined heldBack usage under atMost", async (t) => {
  let concurrentFile = "";
  const it = await user(t, (req, sse) => {
    const flat = JSON.stringify(req.messages ?? []);
    if (flat.includes("worker's account of its change") && concurrentFile) {
      writeFileSync(concurrentFile, "changed-by-external-editor");
      writeFileSync(`${concurrentFile}.new`, "new-external-editor-file");
      sse.says({ role: "assistant", content: "I ran out of turns without calling verdict." }, "stop");
      sse.done();
      return;
    }
    sse.says({ role: "assistant", content: "ok" }, "stop");
    sse.done();
  });
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ maxRepairAttempts: 0, provider: "fake", model: "plain" }));

  await withEnv(it.env, async () => {
    const { projectsDir } = await import("../packages/runtime/dist/index.js");
    const at = (n) => join(projectsDir(), n);
    mkdirSync(projectsDir(), { recursive: true });

    // 1. `code-auditor`: 0-probe runs (budget 0 and budget 1 without `probe_shell`) must NEVER clobber concurrent external files, and must fail closed (`approved: false`) when no `verdict` tool call occurred!
    cpSync(join(REPO_ROOT, "examples", "code-auditor"), at("code-auditor"), { recursive: true });
    concurrentFile = join(it.cwd, "editor-work.txt");
    writeFileSync(concurrentFile, "initial");
    const { result: aud0 } = await quietly(() =>
      runProgram({ projectDir: at("code-auditor"), workspaceDir: it.cwd, budget: { calls: 0 }, timeout: 30_000, args: { dryRun: false } }),
    );
    assert.equal(aud0.status, "done");
    assert.equal(aud0.result.approved, false, "non-dryRun audit with 0 calls and no verdict must fail closed");
    assert.equal(readFileSync(concurrentFile, "utf-8"), "initial");

    const { result: aud1 } = await quietly(() =>
      runProgram({ projectDir: at("code-auditor"), workspaceDir: it.cwd, budget: { calls: 1 }, timeout: 30_000, args: { dryRun: false } }),
    );
    assert.equal(aud1.status, "done");
    assert.equal(aud1.result.approved, false, "audit ending without structured verdict tool call must fail closed");
    assert.equal(aud1.result.probesRun, 0);
    assert.equal(readFileSync(concurrentFile, "utf-8"), "changed-by-external-editor", "0-probe audit must not overwrite concurrent external edit");
    assert.equal(existsSync(`${concurrentFile}.new`), true, "0-probe audit must not delete concurrent external file");

    // 2. `improve-by-check` with `inputs: []` (`holdout-only`) and `tell: "traces"` must not leak `heldBack` payloads into the target project's `logs/journal`!
    const prolog = `import { ctx, agent } from "@trama-dev/runtime";\n`;
    createProjectFixture(at("judge"), {
      programSource: `${prolog}const ok = (ctx.input.args as any).result?.ok === true; await ctx.done({ ok, score: ok ? 1 : 0 });\n`,
    });
    createProjectFixture(at("holder"), {
      programSource: `${prolog}await ctx.done({ ok: true });\n`,
    });
    createProjectFixture(at("noop-writer"), {
      programSource: `${prolog}await ctx.done({ unwritable: "skip" });\n`,
    });
    cpSync(join(REPO_ROOT, "examples", "improve-by-check"), at("loop-holdout-only"), { recursive: true });
    const { result: holdOnlyRes } = await quietly(() =>
      runProgram({
        projectDir: at("loop-holdout-only"),
        timeout: 60_000,
        args: { project: "holder", check: "judge", inputs: [], heldBack: [{ kind: "secret-holdout-token-77" }], tell: "traces", write: "noop-writer" },
      }),
    );
    assert.equal(holdOnlyRes.status, "done", holdOnlyRes.reason);
    assert.deepEqual(holdOnlyRes.result.before, { ok: 1, of: 1, score: 1 });
    const holderJournalDir = join(at("holder"), "logs", "journal");
    const leakedInJournal = existsSync(holderJournalDir) &&
      readdirSync(holderJournalDir).some((f) => readFileSync(join(holderJournalDir, f), "utf-8").includes("secret-holdout-token-77"));
    assert.equal(leakedInJournal, false, "holdout-only baseline under tell='traces' must never write heldBack arguments to target logs/journal");

    // 3. `improve-by-check` `atMost` must include quarantined `heldBack` usage under `tell: "traces"`!
    const makeProg = (largeCalls) =>
      `${prolog}const kind = (ctx.input.args as any).kind; if (kind) { for (let i = 0; i < (kind === "large" ? ${largeCalls} : 1); i++) { await agent.complete({ messages: [{ role: "user", content: String(kind) }] }); } } await ctx.done({ ok: kind !== "large" || ${largeCalls === 3} });\n`;
    createProjectFixture(at("priced-target"), { programSource: makeProg(1) });
    createProjectFixture(at("dear-author"), { programSource: `${prolog}await ctx.done({ program: ${JSON.stringify(makeProg(3))} });\n` });
    cpSync(join(REPO_ROOT, "examples", "improve-by-check"), at("loop-atmost"), { recursive: true });
    const { result: atMostRes } = await quietly(() =>
      runProgram({
        projectDir: at("loop-atmost"),
        timeout: 90_000,
        args: {
          project: "priced-target",
          check: "judge",
          inputs: [{ kind: "small" }],
          heldBack: [{ kind: "large" }],
          tell: "traces",
          atMost: 1.1,
          write: "dear-author",
        },
      }),
    );
    assert.equal(atMostRes.status, "done", atMostRes.reason);
    assert.equal(atMostRes.result.kept, false, `candidate using 2.0x mean usage across shown+heldBack must fail atMost=1.1, got ${JSON.stringify(atMostRes.result)}`);
    assert.ok(atMostRes.result.uses > 1.1, `expected uses > 1.1, got ${atMostRes.result.uses}`);
  });
});
