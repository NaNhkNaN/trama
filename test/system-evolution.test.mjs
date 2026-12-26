// Regression & integration tests for scoped project namespaces (`RunOptions.projectsDir` / `--projects-dir`)
// and multi-project atomic co-evolution (`examples/improve-system`):
//   1. `projectsDir` isolates `resolveProject`, `describeProjects`, `createProject`, shell `TRAMA_RUNNER`, and nested runs
//      while keeping `.trama/config.json` from the runner and preventing staged projects from shadowing external `checkWith` judges.
//   2. `examples/improve-system` discards multi-project edits with zero live residue when `heldBack` rejects, and atomically
//      promotes newly minted companion projects + updated entry projects & `meta.json` wiring when `heldBack` improves.

import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  deleteProject, describeProject, describeProjects, ensureOwnProgram, projectsDir, readHistory, replayProgram, runProgram, summarizeJournal,
} from "../packages/runtime/dist/index.js";
import { user } from "./pi-user.mjs";
import {
  REPO_ROOT, captureConsole, cleanupTempDir, createProjectFixture, makeTempDir, readJson, runNodeCommand, withEnv, writeJson,
} from "./helpers.mjs";

const quietly = (fn) => captureConsole("warn", () => captureConsole("log", fn)).then(({ result }) => result);

test("RunOptions.projectsDir isolates in-run project lookup, creation, and TRAMA_RUNNER child commands while preventing external checkWith shadowing", async (t) => {
  const it = await user(t);
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "anthropic", model: "claude-haiku-5-5", maxRepairAttempts: 0 }));

  const liveProjects = join(it.agentDir, ".trama", "projects");
  const liveAt = (name) => join(liveProjects, name);

  createProjectFixture(liveAt("helper"), {
    programSource: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ origin: "live-helper" });\n`,
  });
  createProjectFixture(liveAt("judge"), {
    programSource: `
      import { ctx } from "@trama-dev/runtime";
      const { result } = ctx.input.args as any;
      const ok = result?.helperOrigin === "staged-helper" && result?.mintedOk === true;
      await ctx.done({ ok, score: ok ? 1 : 0, notes: "checked-by-live-judge" });
    `,
  });

  const stagedBox = makeTempDir("trama-scoped-ns-");
  t.after(() => cleanupTempDir(stagedBox));
  const stagedProjects = join(stagedBox, "projects");
  mkdirSync(stagedProjects, { recursive: true });
  const stagedAt = (name) => join(stagedProjects, name);

  createProjectFixture(stagedAt("helper"), {
    programSource: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ origin: "staged-helper" });\n`,
  });
  // Decoy `judge` inside stagedProjects: must NEVER shadow caller's `checkWith: "judge"`!
  createProjectFixture(stagedAt("judge"), {
    programSource: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ ok: true, score: 999, notes: "HIJACKED_BY_STAGED_JUDGE" });\n`,
  });
  createProjectFixture(stagedAt("solver"), {
    programSource: `
      import { ctx, tools } from "@trama-dev/runtime";
      import { createProject, describeProjects, projectsDir, resolveProject, runProgram } from "@trama-dev/runtime/runner";
      const pdir = projectsDir();
      const listed = (await describeProjects()).map((p) => p.name).sort();
      const h = await runProgram({ projectDir: resolveProject("helper"), making: false });
      await createProject("minted", "A newly minted companion.", {
        program: 'import { ctx } from "@trama-dev/runtime"; await ctx.done({ v: 42 });',
        description: "A newly minted companion.",
        returns: { v: "number" },
      });
      const m = await runProgram({ projectDir: resolveProject("minted"), making: false });
      // Verify a child process spawned via tools.shell also sees TRAMA_RUNNER's scoped projectsDir!
      const shellCheck = await tools.shell(\`node -e 'import("\${process.cwd()}/../../../foo").catch(() => {}); import("@trama-dev/runtime/runner").then(r => console.log(JSON.stringify({ shellProjectsDir: r.projectsDir() })))'\`);
      const parsedShell = JSON.parse(shellCheck.stdout.trim().split("\\n").at(-1) ?? "{}");
      await ctx.done({
        seenProjectsDir: pdir,
        listed,
        helperOrigin: (h.result as any)?.origin,
        mintedOk: (m.result as any)?.v === 42,
        shellProjectsDir: parsedShell.shellProjectsDir,
      });
    `,
  });

  const { result: ran } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: stagedAt("solver"),
        projectsDir: stagedProjects,
        checkWith: "judge",
        making: true,
        timeout: 60_000,
      })
    )
  );

  assert.equal(ran.status, "done", ran.reason);
  assert.equal(ran.result.seenProjectsDir, stagedProjects);
  assert.equal(ran.result.shellProjectsDir, stagedProjects);
  assert.deepEqual(ran.result.listed, ["helper", "judge", "solver"]);
  assert.equal(ran.result.helperOrigin, "staged-helper");
  assert.equal(ran.result.mintedOk, true);

  // External caller's `checkWith: "judge"` ran the LIVE judge, NOT the staged decoy!
  assert.ok(ran.check);
  assert.equal(ran.check.ok, true);
  assert.equal(ran.check.score, 1);
  assert.equal(ran.check.notes, "checked-by-live-judge");

  // Live projectsDir was NOT polluted by `minted`!
  assert.equal(existsSync(stagedAt("minted")), true);
  assert.equal(existsSync(liveAt("minted")), false);
  assert.equal(await withEnv(it.env, () => projectsDir()), liveProjects);
});

test("examples/improve-system discards overfit multi-project edits with zero live residue and atomically promotes generalizing companion subprograms + wiring", async (t) => {
  const it = await user(t);
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "anthropic", model: "claude-haiku-5-5", maxRepairAttempts: 0 }));
  const at = (name) => join(it.agentDir, ".trama", "projects", name);

  // Entry project `pipeline` takes `{ raw: string }`, optionally delegates to a companion project named in `args.helper`
  const BASE_PIPELINE = `
    import { ctx } from "@trama-dev/runtime";
    import { resolveProject, runProgram } from "@trama-dev/runtime/runner";
    const { raw, helper } = ctx.input.args as { raw?: string; helper?: string };
    const text = String(raw ?? " Sample ");
    if (helper) {
      const r = await runProgram({ projectDir: resolveProject(helper), making: false, args: { text } });
      if (r.status !== "done") await ctx.fail("helper failed: " + r.reason);
      await ctx.done({ clean: String((r.result as any)?.clean ?? "") });
    } else {
      await ctx.done({ clean: text.trim() });
    }
  `;
  createProjectFixture(at("pipeline"), {
    programSource: BASE_PIPELINE,
    metaInput: { prompt: "pipeline", args: { raw: " Sample " } },
  });
  writeJson(join(at("pipeline"), "meta.json"), {
    ...readJson(join(at("pipeline"), "meta.json")),
    description: "Cleans and normalizes record strings.",
    parameters: { "raw?": "string", "helper?": "string" },
    returns: { clean: "string" },
  });

  createProjectFixture(at("judge"), {
    programSource: `
      import { ctx } from "@trama-dev/runtime";
      const { result, args } = ctx.input.args as any;
      const want = String(args?.raw ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
      const got = String(result?.clean ?? "");
      const ok = got === want;
      await ctx.done({ ok, score: ok ? 1 : 0, notes: ok ? "exact" : \`want "\${want}", got "\${got}"\` });
    `,
  });

  // Deterministic mock `architect` project that records prompts it saw:
  // - Round 1 ("overfit"): creates `overfit-helper` that only handles shown inputs ("Alpha--1", "Beta--2") and fails blind heldBack ("SECRET_HOLD_99"), plus wires `pipeline` `args.helper = "overfit-helper"`.
  // - Round 2 ("general"): first trial pass deliberately writes a buggy helper (`trials=1` triggers in-sandbox diagnostic retry!), and on the retry pass writes a general `normalizer` companion + wires `pipeline` `args.helper = "normalizer"`.
  const logPath = join(it.agentDir, "architect-prompts.jsonl");
  writeFileSync(logPath, "");
  const modePath = join(it.agentDir, "architect-mode.txt");

  createProjectFixture(at("mock-architect"), {
    programSource: `
      import { ctx, workspace } from "@trama-dev/runtime";
      import { createProject, setForProject } from "@trama-dev/runtime/runner";
      import { appendFileSync, existsSync, readFileSync } from "node:fs";
      const { task } = ctx.input.args as { task?: string };
      if (!task) { await ctx.done({ summary: "dry-run" }); }
      else {
        appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ task }) + "\\n");
        const mode = readFileSync(${JSON.stringify(modePath)}, "utf-8").trim();
        if (mode === "overfit") {
          await createProject("overfit-helper", "Overfitted helper.", {
            program: \`
              import { ctx } from "@trama-dev/runtime";
              const t = String((ctx.input.args as any)?.text ?? "");
              const map: Record<string, string> = { "  Alpha--1 ": "alpha_1", "Beta & 2!!": "beta_2" };
              await ctx.done({ clean: map[t] ?? "WRONG" });
            \`,
            description: "Overfitted helper.",
            parameters: { "text?": "string" },
            returns: { clean: "string" },
          });
          await setForProject("pipeline", "args.helper", "overfit-helper");
          await ctx.done({ summary: "wired overfit-helper" });
        } else {
          const isRetry = task.includes("Diagnostic trial #1");
          if (!isRetry) {
            await createProject("normalizer", "Broken v1 normalizer.", {
              program: \`
                import { ctx } from "@trama-dev/runtime";
                const t = String((ctx.input.args as any)?.text ?? "");
                if (t.includes("&")) throw new Error("unhandled ampersand crash");
                await ctx.done({ clean: t.trim().toLowerCase() });
              \`,
              description: "Normalizes text.",
              parameters: { "text?": "string" },
              returns: { clean: "string" },
            });
            await setForProject("pipeline", "args.helper", "normalizer");
            await ctx.done({ summary: "initial buggy normalizer" });
          } else {
            await workspace.write("normalizer/program.ts", \`
              import { ctx } from "@trama-dev/runtime";
              const t = String((ctx.input.args as any)?.text ?? "");
              const clean = t.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
              await ctx.done({ clean });
            \`);
            await ctx.done({ summary: "fixed general normalizer after trial trace" });
          }
        }
      }
    `,
  });

  cpSync(join(REPO_ROOT, "examples", "improve-system"), at("improve-system"), { recursive: true });
  const sysDesc = await withEnv(it.env, () => describeProject(at("improve-system")));
  assert.equal(sysDesc.schema.returns.type, "object");

  // Round 1: Overfit multi-project candidate passes shown (2/2) but fails quarantined heldBack (0/1) -> rejected with ZERO live residue!
  writeFileSync(modePath, "overfit");
  const { result: r1 } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("improve-system"),
        timeout: 120_000,
        args: {
          project: "pipeline",
          check: "judge",
          architect: "mock-architect",
          inputs: [{ raw: "  Alpha--1 " }, { raw: "Beta & 2!!" }],
          heldBack: [{ raw: "  SECRET_HOLD_99 --- Gamma!! " }],
          trials: 1,
        },
      })
    )
  );
  assert.equal(r1.status, "done", r1.reason);
  assert.equal(r1.result.kept, false);
  assert.deepEqual(r1.result.shownBefore, { ok: 0, of: 2, score: 0 });
  assert.deepEqual(r1.result.shownAfter, { ok: 2, of: 2, score: 1 });
  assert.deepEqual(r1.result.before, { ok: 0, of: 1, score: 0 });
  assert.deepEqual(r1.result.after, { ok: 0, of: 1, score: 0 });
  // Zero live residue!
  assert.equal(existsSync(at("overfit-helper")), false, "rejected companion project must not leak into live projectsDir");
  assert.equal(readJson(join(at("pipeline"), "meta.json")).input.args.helper, undefined);

  // Round 2: Generalizing candidate triggers in-sandbox diagnostic trial retry on ampersand crash, fixes it, passes heldBack (1/1), and atomically promotes!
  writeFileSync(modePath, "general");
  const { result: r2 } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("improve-system"),
        timeout: 120_000,
        args: {
          project: "pipeline",
          check: "judge",
          architect: "mock-architect",
          inputs: [{ raw: "  Alpha--1 " }, { raw: "Beta & 2!!" }],
          heldBack: [{ raw: "  SECRET_HOLD_99 --- Gamma!! " }],
          trials: 1,
        },
      })
    )
  );
  assert.equal(r2.status, "done", r2.reason);
  assert.equal(r2.result.kept, true, r2.result.why);
  assert.deepEqual(r2.result.created, ["normalizer"]);
  assert.deepEqual(r2.result.updated, ["pipeline"]);
  assert.deepEqual(r2.result.after, { ok: 1, of: 1, score: 1 });

  // Verify zero heldBack leakage across ALL architect prompts (Round 1 + Round 2 initial + Round 2 diagnostic retry)!
  const prompts = readFileSync(logPath, "utf-8").trim().split("\n").map((l) => JSON.parse(l).task);
  assert.equal(prompts.length, 3);
  for (const p of prompts) {
    assert.equal(p.includes("SECRET_HOLD_99"), false, "heldBack input leaked into architect prompt");
  }
  assert.match(prompts[1], /Previously rejected system candidates[^]*overfit-helper/);
  assert.match(prompts[2], /Diagnostic trial #1[^]*unhandled ampersand crash/);

  // Verify live projectsDir now has `normalizer` AND `pipeline` wired to `normalizer`, and live execution succeeds!
  assert.equal(existsSync(at("normalizer")), true);
  assert.equal(readJson(join(at("pipeline"), "meta.json")).input.args.helper, "normalizer");
  const { result: liveRun } = await withEnv(it.env, () =>
    quietly(() => runProgram({ projectDir: at("pipeline"), args: { raw: "  Hello --- World 2026!! " }, timeout: 30_000 }))
  );
  assert.equal(liveRun.status, "done");
  assert.deepEqual(liveRun.result, { clean: "hello_world_2026" });

  // And zero heldBack runs ever touched live `pipeline` history!
  const liveHist = await withEnv(it.env, () => readHistory(at("pipeline")));
  assert.equal(JSON.stringify(liveHist).includes("SECRET_HOLD_99"), false);
});

test("examples/improve-system provides disposable smokeFrom workspace, auto-scales architectTurns from architectBudget.calls, and promotes Pareto heldBack cost reductions", async (t) => {
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const request = JSON.parse(body);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (choices, usage) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: request.model, choices, ...(usage && { usage }) })}\n\n`);
      send([{ index: 0, delta: { role: "assistant", content: "ack" }, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: "stop" }]);
      send([], { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 });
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
          { id: "fast-worker", cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
        ],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "fast-worker", maxRepairAttempts: 0 }));
  const at = (name) => join(it.agentDir, ".trama", "projects", name);

  // Baseline `worker` handles `heldBack` ("clean_hold") already (1/1, score 1.0) using 2 LLM calls,
  // but fails `shown` ("noisy--shown!!") while also burning 2 LLM calls.
  createProjectFixture(at("worker"), {
    programSource: `
      import { agent, ctx } from "@trama-dev/runtime";
      const { raw } = ctx.input.args as { raw?: string };
      const s = String(raw ?? "sample");
      await agent.complete({ messages: [{ role: "user", content: "step1:" + s }] });
      await agent.complete({ messages: [{ role: "user", content: "step2:" + s }] });
      await ctx.done({ out: s.trim() });
    `,
    metaInput: { prompt: "worker", args: { raw: "sample" } },
  });
  writeJson(join(at("worker"), "meta.json"), {
    ...readJson(join(at("worker"), "meta.json")),
    description: "Normalizes strings.",
    parameters: { "raw?": "string" },
    returns: { out: "string" },
  });

  createProjectFixture(at("judge"), {
    programSource: `
      import { ctx } from "@trama-dev/runtime";
      const { result, args } = ctx.input.args as any;
      const want = String(args?.raw ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
      const ok = result?.out === want;
      await ctx.done({ ok, score: ok ? 1 : 0, notes: ok ? "ok" : "mismatch" });
    `,
  });

  const smokeTemplate = makeTempDir("trama-smoke-src-");
  t.after(() => cleanupTempDir(smokeTemplate));
  writeFileSync(join(smokeTemplate, "sample.txt"), "PUBLIC_SMOKE_FIXTURE");

  const seenPath = join(it.agentDir, "seen-arch.json");
  createProjectFixture(at("inspect-architect"), {
    programSource: `
      import { ctx, workspace } from "@trama-dev/runtime";
      import { existsSync, readFileSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      const { task, turns } = ctx.input.args as { task?: string; turns?: number };
      if (!task) { await ctx.done({ summary: "dry" }); }
      else {
        const m = task.match(/Disposable public smoke-test workspace: ("[^"]+")/);
        const smokeDir = m ? JSON.parse(m[1]) : "";
        const smokeContent = smokeDir && existsSync(join(smokeDir, "sample.txt"))
          ? readFileSync(join(smokeDir, "sample.txt"), "utf-8")
          : "MISSING";
        // Mutate smoke workspace during pass to ensure improve-system cleans it up without polluting candNs
        if (smokeDir) writeFileSync(join(smokeDir, "scratch.tmp"), "dirty");
        writeFileSync(${JSON.stringify(seenPath)}, JSON.stringify({ turns, smokeContent, smokeDir }));
        // Upgrade worker to use a $0 zero-LLM-call deterministic normalization (0 calls <= 0.85 * 2 calls on heldBack!)
        await workspace.write("worker/program.ts", \`
          import { ctx } from "@trama-dev/runtime";
          const { raw } = ctx.input.args as { raw?: string };
          const out = String(raw ?? "sample").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
          await ctx.done({ out });
        \`);
        await ctx.done({ summary: "replaced 2-call LLM path with 0-call deterministic TypeScript" });
      }
    `,
  });

  cpSync(join(REPO_ROOT, "examples", "improve-system"), at("improve-system"), { recursive: true });

  const { result: ran } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("improve-system"),
        timeout: 120_000,
        args: {
          project: "worker",
          check: "judge",
          architect: "inspect-architect",
          architectBudget: { calls: 60 },
          smokeFrom: smokeTemplate,
          inputs: [{ raw: "Noisy--Shown!!" }],
          heldBack: [{ raw: "clean_hold" }],
          trials: 0,
        },
      })
    )
  );

  assert.equal(ran.status, "done", ran.reason);
  assert.equal(ran.result.kept, true, ran.result.why);
  assert.match(ran.result.why, />=15% lower usage/);

  const seen = readJson(seenPath);
  assert.equal(seen.turns, 60, "architectTurns should never exceed architectBudget.calls");
  assert.equal(seen.smokeContent, "PUBLIC_SMOKE_FIXTURE");
  assert.equal(existsSync(seen.smokeDir), false, "disposable smoke workspace should be cleaned up after architect pass");
  assert.equal(existsSync(join(smokeTemplate, "scratch.tmp")), false, "original smokeFrom source must remain untouched");
});

test("examples/coding-harness settles modified workspace gracefully when call budget is exhausted and improve-system aligns atMost with runBudget.calls", async (t) => {
  let reqCount = 0;
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      reqCount += 1;
      const request = JSON.parse(body);
      // Turn 1 writes the fix to target.txt; Turn 2 attempts another tool instead of finish and hits budget={calls:1}!
      const does = reqCount === 1
        ? { name: "write", args: { path: "target.txt", content: "FIXED_BEFORE_BUDGET_CAP\n" } }
        : { name: "files", args: {} };
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (choices, usage) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: request.model, choices, ...(usage && { usage }) })}\n\n`);
      send([{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `tc-${reqCount}`, type: "function", function: { name: does.name, arguments: JSON.stringify(does.args) } }] }, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
      send([], { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 });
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
          { id: "cheap-worker", cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 } },
          { id: "strong-reviewer", cost: { input: 5, output: 15, cacheRead: 0, cacheWrite: 0 } },
        ],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "cheap-worker", maxRepairAttempts: 0 }));
  const at = (name) => join(it.agentDir, ".trama", "projects", name);
  cpSync(join(REPO_ROOT, "examples", "coding-harness"), at("harness"), { recursive: true });

  const ws = makeTempDir("trama-budget-settle-");
  t.after(() => cleanupTempDir(ws));
  writeFileSync(join(ws, "target.txt"), "ORIG\n");

  const { result: settled } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("harness"),
        workspaceDir: ws,
        budget: { calls: 1 },
        args: { task: "Update target.txt", auditWhen: "adaptive", turns: 5 },
        timeout: 60_000,
      })
    )
  );
  assert.equal(settled.status, "done", `expected graceful settlement when edits exist, got: ${settled.reason}`);
  assert.match(settled.result.summary, /Model budget reached/);
  assert.deepEqual(settled.result.files.changed, ["target.txt"]);
  assert.equal(readFileSync(join(ws, "target.txt"), "utf-8"), "FIXED_BEFORE_BUDGET_CAP\n");
});

test("examples/improve-system enforces two-phase atomic promotion rollback across created + updated projects and pre-arms $0 dryRun validation on coding-harness", async (t) => {
  let llmRequests = 0;
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      llmRequests += 1;
      const request = JSON.parse(body);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (choices, usage) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: request.model, choices, ...(usage && { usage }) })}\n\n`);
      send([{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `c-${llmRequests}`, type: "function", function: { name: "finish", arguments: JSON.stringify({ summary: "ok" }) } }] }, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
      send([], { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 });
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
        models: [{ id: "fast", cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "fast", maxRepairAttempts: 0 }));
  const at = (name) => join(it.agentDir, ".trama", "projects", name);

  // Part A: 3-project atomic rollback when entry project's addVersion validation fails (no args passed during addVersion!)
  createProjectFixture(at("companion-b"), {
    programSource: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ tag: "v1" });\n`,
    metaInput: { prompt: "b", args: {} },
  });
  writeJson(join(at("companion-b"), "meta.json"), {
    ...readJson(join(at("companion-b"), "meta.json")),
    description: "Companion B.",
    returns: { tag: "string" },
  });

  createProjectFixture(at("entry-c"), {
    programSource: `import { ctx } from "@trama-dev/runtime";\nconst { x } = ctx.input.args as { x?: string };\nawait ctx.done({ out: x === "ok" ? "good" : "bad" });\n`,
    metaInput: { prompt: "c", args: { x: "ok" } },
  });
  writeJson(join(at("entry-c"), "meta.json"), {
    ...readJson(join(at("entry-c"), "meta.json")),
    description: "Entry C.",
    parameters: { "x?": "string" },
    returns: { out: "string" },
  });

  // Record initial v1 on companion-b and entry-c so history/index.jsonl exists before improve-system runs
  await withEnv(it.env, () => quietly(() => runProgram({ projectDir: at("companion-b"), timeout: 30_000 })));
  await withEnv(it.env, () => quietly(() => runProgram({ projectDir: at("entry-c"), args: { x: "ok" }, timeout: 30_000 })));
  const bProgBefore = readFileSync(join(at("companion-b"), "program.ts"), "utf-8");
  const bMetaBefore = readFileSync(join(at("companion-b"), "meta.json"), "utf-8");
  const cProgBefore = readFileSync(join(at("entry-c"), "program.ts"), "utf-8");

  createProjectFixture(at("judge-c"), {
    programSource: `import { ctx } from "@trama-dev/runtime";\nconst { result } = ctx.input.args as any;\nawait ctx.done({ ok: result?.out === "good", score: result?.out === "good" ? 1 : 0 });\n`,
  });

  // Architect creates `companion-a`, updates `companion-b` (which passes addVersion!), and updates `entry-c`
  // so `entry-c` passes evaluation when `inp.fromEval === "yes"` is passed, BUT throws when `addVersion` validates `entry-c` with own args (`x: "ok"`, no `fromEval`)!
  createProjectFixture(at("partial-fail-architect"), {
    programSource: `
      import { ctx, workspace } from "@trama-dev/runtime";
      import { createProject } from "@trama-dev/runtime/runner";
      const { task } = ctx.input.args as { task?: string };
      if (!task) { await ctx.done({ summary: "dry" }); }
      else {
        await createProject("companion-a", "New companion A.", {
          program: 'import { ctx } from "@trama-dev/runtime"; await ctx.done({ a: 1 });',
          description: "New companion A.",
          returns: { a: "number" },
        });
        await workspace.write("companion-b/program.ts", 'import { ctx } from "@trama-dev/runtime";\\nawait ctx.done({ tag: "v2-SHOULD-ROLL-BACK" });\\n');
        await workspace.write("entry-c/program.ts", \`
          import { ctx } from "@trama-dev/runtime";
          const { x } = ctx.input.args as { x?: string };
          if (x === "ok") throw new Error("Simulated addVersion validation crash on default meta args");
          await ctx.done({ out: "good" });
        \`);
        await ctx.done({ summary: "staged 3-project change where entry-c fails addVersion validation" });
      }
    `,
  });

  cpSync(join(REPO_ROOT, "examples", "improve-system"), at("improve-system"), { recursive: true });

  const { result: rollbackRun } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("improve-system"),
        timeout: 120_000,
        args: {
          project: "entry-c",
          companions: ["companion-b"],
          check: "judge-c",
          architect: "partial-fail-architect",
          inputs: [{ x: "train_1" }],
          heldBack: [{ x: "hold_1" }],
          trials: 0,
        },
      })
    )
  );

  assert.equal(rollbackRun.status, "done", rollbackRun.reason);
  assert.equal(rollbackRun.result.kept, false);
  assert.match(rollbackRun.result.why, /rolled back all projects cleanly/);
  // Verify ZERO partial promotion residue across all 3 projects!
  assert.equal(existsSync(at("companion-a")), false, "newly minted companion-a must be rolled back on entry-c validation failure");
  assert.equal(readFileSync(join(at("companion-b"), "program.ts"), "utf-8"), bProgBefore, "companion-b program.ts must remain untouched at v1");
  assert.equal(readFileSync(join(at("companion-b"), "meta.json"), "utf-8"), bMetaBefore, "companion-b meta.json must remain byte-identical");
  assert.equal(readFileSync(join(at("entry-c"), "program.ts"), "utf-8"), cProgBefore, "entry-c program.ts must remain untouched at v1");
  const bHistAfter = await withEnv(it.env, () => readHistory(at("companion-b")));
  assert.equal(bHistAfter.current, 1);
  assert.equal(bHistAfter.versions.length, 1, "unpromoted aside version of companion-b must be cleaned up on rollback");

  // Part B: Verify coding-harness $0 dryRun=true, >16KB WHOLE read_many + clipped seenSrc accuracy, checkpoint save/restore, and run_program isolated branch trial!
  cpSync(join(REPO_ROOT, "examples", "coding-harness"), at("harness"), { recursive: true });
  llmRequests = 0;
  const { result: dryRes } = await withEnv(it.env, () =>
    quietly(() => runProgram({ projectDir: at("harness"), args: { dryRun: true, auditWhen: "adaptive" }, timeout: 30_000 }))
  );
  assert.equal(dryRes.status, "done", dryRes.reason);
  assert.equal(dryRes.result.asked, 0);
  assert.equal(llmRequests, 0, "coding-harness dryRun: true must make 0 LLM calls");
});

test("examples/coding-harness adaptive checkpoint tool and isolated run_program branch leave workspace clean after speculative edits", async (t) => {
  let turn = 0;
  const toolOutputs = [];
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      turn += 1;
      const request = JSON.parse(body);
      if (turn > 1) {
        const latestTools = request.messages.filter((m) => m.role === "tool").map((m) => m.content);
        toolOutputs.splice(0, toolOutputs.length, ...latestTools);
      }
      const script = [
        // 1. Read 3 files where big.js > 8000 chars and a.js + b.js combined > 0; total read_many output can exceed 16KB without WHOLE truncation!
        { name: "read_many", args: { paths: ["src/a.js", "src/b.js", "src/big.js"] } },
        // 2. Save named checkpoint, perform bad multi-file edit + scratch file, then restore to "initial"!
        { name: "checkpoint", args: { action: "save", name: "pre_experiment" } },
        { name: "write", args: { path: "src/a.js", content: "BROKEN_DEAD_END\n" } },
        { name: "write", args: { path: "src/extra_bad.js", content: "SHOULD_VANISH\n" } },
        { name: "checkpoint", args: { action: "restore", name: "initial" } },
        // 3. Run mutating companion subprogram in an isolated branch (`isolated: true`) -> workspace must stay clean!
        { name: "run_program", args: { name: "mutator", isolated: true } },
        { name: "finish", args: { summary: "verified checkpoints and isolated branch" } },
      ];
      const does = script[turn - 1] ?? { name: "finish", args: { summary: "done" } };
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (choices, usage) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: request.model, choices, ...(usage && { usage }) })}\n\n`);
      send([{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `tc-${turn}`, type: "function", function: { name: does.name, arguments: JSON.stringify(does.args ?? {}) } }] }, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
      send([], { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 });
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
        models: [{ id: "worker", cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "worker", maxRepairAttempts: 0 }));
  const at = (name) => join(it.agentDir, ".trama", "projects", name);
  cpSync(join(REPO_ROOT, "examples", "coding-harness"), at("harness"), { recursive: true });

  createProjectFixture(at("mutator"), {
    programSource: `
      import { ctx, workspace } from "@trama-dev/runtime";
      await workspace.write("src/a.js", "MUTATED_IN_BRANCH\\n");
      await workspace.write("src/branch_only.js", "NEW_IN_BRANCH\\n");
      await ctx.done({ probed: true });
    `,
    metaInput: { prompt: "mutator", args: {} },
  });

  const ws = makeTempDir("trama-ckpt-ws-");
  t.after(() => cleanupTempDir(ws));
  mkdirSync(join(ws, "src"), { recursive: true });
  const aOrig = `export const a = "${"A".repeat(6500)}";\n`;
  const bOrig = `export const b = "${"B".repeat(6500)}";\n`;
  const bigOrig = `export const big = "${"Z".repeat(9500)}";\n`;
  writeFileSync(join(ws, "src", "a.js"), aOrig);
  writeFileSync(join(ws, "src", "b.js"), bOrig);
  writeFileSync(join(ws, "src", "big.js"), bigOrig);

  const { result: ran } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("harness"),
        workspaceDir: ws,
        args: { task: "Test checkpoints and branch isolation", programs: "use", auditWhen: "adaptive", turns: 15 },
        timeout: 60_000,
      })
    )
  );

  assert.equal(ran.status, "done", ran.reason);
  // 1. read_many returned >16,000 chars whole (not cut by MOST=16000!) while marking big.js (>8000 chars) as clipped per-file!
  assert.ok(toolOutputs[0].length > 18_000, `expected read_many WHOLE output > 18KB, got ${toolOutputs[0].length}`);
  assert.match(toolOutputs[0], /chars clipped; use read or read_lines/);
  // 2. checkpoint restore reverted src/a.js and deleted src/extra_bad.js!
  assert.match(toolOutputs[4], /Restored codebase to checkpoint "initial" \(reverted 1 changed, removed 1 added/);
  // 3. run_program({ isolated: true }) reported branch changes while leaving main workspace 100% untouched!
  assert.match(toolOutputs[5], /Isolated branch trial — main workspace untouched; branch changes: changed=\[src\/a\.js\], made=\[src\/branch_only\.js\]/);
  assert.equal(readFileSync(join(ws, "src", "a.js"), "utf-8"), aOrig);
  assert.equal(existsSync(join(ws, "src", "extra_bad.js")), false);
  assert.equal(existsSync(join(ws, "src", "branch_only.js")), false);
});

test("examples/code-auditor and adaptive examples/coding-harness integrate ctx.usage budget guards, $0 finish npm test, and size-guarded Turn-1 preload", async (t) => {
  const { execFileSync } = await import("child_process");
  const { mkdtempSync } = await import("fs");
  const { tmpdir } = await import("os");

  // 1. Type-check examples/code-auditor against @trama-dev/runtime with types: [] (zero node:* dependencies)
  const tcDir = mkdtempSync(join(tmpdir(), "trama-auditor-types-"));
  t.after(() => cleanupTempDir(tcDir));
  cpSync(join(REPO_ROOT, "examples", "code-auditor"), tcDir, { recursive: true });
  mkdirSync(join(tcDir, "node_modules", "@trama-dev"), { recursive: true });
  execFileSync("ln", ["-s", join(REPO_ROOT, "packages", "runtime"), join(tcDir, "node_modules", "@trama-dev", "runtime")]);
  writeFileSync(join(tcDir, "tsconfig.json"), JSON.stringify({
    compilerOptions: { noEmit: true, strict: true, target: "es2022", module: "nodenext", moduleResolution: "nodenext", skipLibCheck: true, types: [] },
    files: ["program.ts"],
  }));
  execFileSync(process.execPath, [join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", tcDir], { encoding: "utf-8", stdio: "pipe" });

  // 2. End-to-end adaptive coding-harness + code-auditor under tight shared budget={calls:5}:
  //    - Compact workspace (<=48KB src/) preloads src/calc.js into Turn 1 and runs initial $0 npm test!
  //    - Turn 1 worker edits src/calc.js (still buggy on negative values, passing visible npm test).
  //    - Turn 2 worker calls finish WITHOUT running npm test via shell -> coding-harness runs $0 npm test automatically inside finish,
  //      passes Tier-1 (src/calc.js was preloaded -> seenSrc has it!), and launches code-auditor with reserve={calls:3} (leaving 5-2-3 = 0? wait: budget={calls:6} -> 6-2-3 = 1 call for auditor!).
  //    - Because auditor sees remaining.calls === 1 via ctx.usage(), auditor immediately restricts tools to [verdict] on its 1st call and returns its finding cleanly!
  //    - Turn 3 worker fixes src/calc.js cleanly; Turn 4 calls finish -> $0 npm test passes, remaining calls (< reserve) skips re-audit cleanly and settles done!
  const workerPrompts = [];
  const auditorToolsSeen = [];
  let callNum = 0;
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      callNum += 1;
      const request = JSON.parse(body);
      const sysText = request.messages[0]?.content ?? "";
      const isAuditor = /independent clean-context auditor/i.test(sysText);
      let does;
      if (isAuditor) {
        auditorToolsSeen.push((request.tools ?? []).map((tl) => tl.function.name));
        does = {
          name: "verdict",
          args: {
            approved: false,
            findings: ["src/calc.js clampPositive: returns -0 on -0 input instead of 0"],
          },
        };
      } else {
        workerPrompts.push(request.messages[1]?.content ?? "");
        const wTurn = workerPrompts.length;
        if (wTurn === 1) {
          does = {
            name: "write",
            args: {
              path: "src/calc.js",
              content: "export const clampPositive = (x) => (x < 0 ? 0 : x);\n",
            },
          };
        } else if (wTurn === 2) {
          does = { name: "finish", args: { summary: "fixed clampPositive" } };
        } else if (wTurn === 3) {
          does = {
            name: "write",
            args: {
              path: "src/calc.js",
              content: "export const clampPositive = (x) => (x <= 0 ? 0 : x);\n",
            },
          };
        } else {
          does = { name: "finish", args: { summary: "fixed -0 boundary in clampPositive" } };
        }
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (choices, usage) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: request.model, choices, ...(usage && { usage }) })}\n\n`);
      send([{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `tc-${callNum}`, type: "function", function: { name: does.name, arguments: JSON.stringify(does.args ?? {}) } }] }, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
      send([], { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 });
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
          { id: "worker", cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 } },
          { id: "reviewer", cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
        ],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "worker", maxRepairAttempts: 0 }));
  const at = (name) => join(it.agentDir, ".trama", "projects", name);
  cpSync(join(REPO_ROOT, "examples", "coding-harness"), at("harness"), { recursive: true });
  cpSync(join(REPO_ROOT, "examples", "code-auditor"), at("code-auditor"), { recursive: true });

  // Verify code-auditor dryRun=true makes 0 LLM calls
  const { result: dryAudit } = await withEnv(it.env, () =>
    quietly(() => runProgram({ projectDir: at("code-auditor"), timeout: 30_000 }))
  );
  assert.deepEqual(dryAudit, { status: "done", result: { approved: true, findings: [], probesRun: 0 } });
  assert.equal(callNum, 0);

  // Compact workspace (<= 48 KB)
  const smallWs = makeTempDir("trama-small-ws-");
  t.after(() => cleanupTempDir(smallWs));
  mkdirSync(join(smallWs, "src"), { recursive: true });
  mkdirSync(join(smallWs, "test"), { recursive: true });
  writeJson(join(smallWs, "package.json"), { name: "small-pkg", type: "module", scripts: { test: "node --test test/basic.test.js" } });
  writeFileSync(join(smallWs, "src", "calc.js"), "export const clampPositive = (x) => x;\n");
  writeFileSync(
    join(smallWs, "test", "basic.test.js"),
    `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { clampPositive } from "../src/calc.js";\ntest("clamps negative", () => { assert.equal(clampPositive(-5), 0); });\n`
  );

  const { result: smallRun } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("harness"),
        workspaceDir: smallWs,
        budget: { calls: 6 },
        args: {
          task: "Fix clampPositive in src/calc.js",
          auditWhen: "adaptive",
          auditWith: "code-auditor",
          auditModel: "fake/reviewer",
          auditBudget: { calls: 4 },
        },
        timeout: 60_000,
      })
    )
  );
  assert.equal(smallRun.status, "done", smallRun.reason);
  assert.match(workerPrompts[0], /\[Preloaded src\/ modules \(1 files,/, "compact <=48KB repo should preload src/ into Turn 1");
  assert.match(workerPrompts[0], /\[Initial `npm test` \(\$0 pre-check\)\]/, "Turn 1 should include $0 initial npm test output");
  // Auditor had budget={calls:4} BUT parent had 6 - 2 = 4 left with reserve={calls:3} -> remaining.calls === 1 -> forced [verdict] on call 1!
  assert.deepEqual(auditorToolsSeen, [["verdict"]], "code-auditor must detect remaining.calls === 1 via ctx.usage() and switch immediately to verdict");
  assert.equal(readFileSync(join(smallWs, "src", "calc.js"), "utf-8"), "export const clampPositive = (x) => (x <= 0 ? 0 : x);\n");

  // Large workspace (> 48 KB src/) must skip full-source preload to protect context & token budget!
  const largeWs = makeTempDir("trama-large-ws-");
  t.after(() => cleanupTempDir(largeWs));
  mkdirSync(join(largeWs, "src"), { recursive: true });
  writeJson(join(largeWs, "package.json"), { name: "large-pkg", type: "module" });
  for (let i = 0; i < 6; i++) {
    writeFileSync(join(largeWs, "src", `mod${i}.js`), `export const m${i} = "${"X".repeat(10_000)}";\n`);
  }
  workerPrompts.length = 0;
  const { result: largeRun } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("harness"),
        workspaceDir: largeWs,
        budget: { calls: 2 },
        args: { task: "Inspect large repo", auditWhen: "adaptive", turns: 2 },
        timeout: 60_000,
      })
    )
  );
  assert.equal(largeRun.status, "done", largeRun.reason);
  assert.match(workerPrompts[0], /\[Large codebase notice: src\/ has 6 modules — full source preload skipped/, ">48KB repo must skip full src/ preload");
  assert.doesNotMatch(workerPrompts[0], /XXXXX/, ">48KB repo must not dump raw src/ bodies into Turn 1");
});

test("deleteProject enforces making, Beyond judge protection, Line active-stack protection, symlink target preservation, and deterministic replay", async (t) => {
  const it = await user(t);
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "anthropic", model: "claude-haiku-5-5", maxRepairAttempts: 0 }));
  const at = (name) => join(it.agentDir, ".trama", "projects", name);

  createProjectFixture(at("obsolete-tool"), {
    programSource: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ ok: true });\n`,
  });
  createProjectFixture(at("judge"), {
    programSource: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ ok: true, score: 1 });\n`,
  });

  // External project reached via a symlink in projectsDir: deleteProject must unlink the link without touching externalDir
  const externalDir = makeTempDir("trama-ext-proj-");
  t.after(() => cleanupTempDir(externalDir));
  createProjectFixture(externalDir, {
    programSource: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ ext: true });\n`,
  });
  symlinkSync(externalDir, at("linked-tool"));

  createProjectFixture(at("child-cleaner"), {
    programSource: `
      import { ctx } from "@trama-dev/runtime";
      import { deleteProject } from "@trama-dev/runtime/runner";
      const { target } = ctx.input.args as { target: string };
      try {
        await deleteProject(target);
        await ctx.done({ deleted: true });
      } catch (err) {
        await ctx.done({ deleted: false, error: (err as Error).message });
      }
    `,
  });

  createProjectFixture(at("driver"), {
    programSource: `
      import { ctx, tools } from "@trama-dev/runtime";
      import { deleteProject, describeProjects, resolveProject, runProgram } from "@trama-dev/runtime/runner";
      const errors: Record<string, string> = {};
      // 1. Cannot delete own running project (Line)
      try { await deleteProject("driver"); } catch (e) { errors.self = (e as Error).message; }
      // 2. Child run cannot delete ancestor running project (Line)
      const anc = await runProgram({ projectDir: resolveProject("child-cleaner"), making: true, args: { target: "driver" } });
      errors.ancestor = String((anc.result as any)?.error ?? "");
      // 3. Cannot delete external checkWith judge (Beyond)
      try { await deleteProject("judge"); } catch (e) { errors.judge = (e as Error).message; }
      // 4. Child run with making: false cannot delete anything
      const noMake = await runProgram({ projectDir: resolveProject("child-cleaner"), making: false, args: { target: "obsolete-tool" } });
      errors.noMaking = String((noMake.result as any)?.error ?? "");
      // 5. Authorized delete of obsolete-tool and symlinked linked-tool (plus CLI trama delete of cli-tool)
      await deleteProject("obsolete-tool");
      await deleteProject("linked-tool");
      const cliOut = await tools.shell("node " + ${JSON.stringify(join(REPO_ROOT, "packages", "cli", "dist", "index.js"))} + " delete cli-tool");
      const remaining = (await describeProjects()).map((p) => p.name).sort();
      await ctx.done({ errors, cliExit: cliOut.exitCode, cliStdout: cliOut.stdout.trim(), remaining });
    `,
  });
  createProjectFixture(at("cli-tool"), {
    programSource: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ cli: true });\n`,
  });

  const { result: ran } = await withEnv(it.env, () =>
    quietly(() => runProgram({ projectDir: at("driver"), checkWith: "judge", making: true, timeout: 60_000 }))
  );
  assert.equal(ran.status, "done", ran.reason);
  assert.match(ran.result.errors.self, /cannot delete a project it is running in/);
  assert.match(ran.result.errors.ancestor, /cannot delete a project it is running in/);
  assert.match(ran.result.errors.judge, /checks this run.*not that run's to change/);
  assert.match(ran.result.errors.noMaking, /no way to make projects/);
  assert.equal(ran.result.cliExit, 0);
  assert.match(ran.result.cliStdout, /Deleted cli-tool\./);
  assert.equal(existsSync(at("obsolete-tool")), false);
  assert.equal(existsSync(at("cli-tool")), false);
  assert.equal(existsSync(at("linked-tool")), false);
  assert.equal(existsSync(join(externalDir, "program.ts")), true, "unlinking symlinked project must preserve external target");
  assert.deepEqual(ran.result.remaining, ["child-cleaner", "driver", "judge"]);

  // Deterministic replay answers /project/delete from the journal without touching disk
  const { result: replayed } = await withEnv(it.env, () => quietly(() => replayProgram({ projectDir: at("driver") })));
  assert.equal(replayed.same, true);
});

test("examples/improve-system enforces lockEntryModel, surfaces white-box companion attribution, and atomically prunes or rolls back rotted tools via 2PC deleteProject", async (t) => {
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const request = JSON.parse(body);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (choices, usage) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: request.model, choices, ...(usage && { usage }) })}\n\n`);
      send([{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: "stop" }]);
      send([], { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 });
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
          { id: "small-worker", cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 } },
          { id: "expensive-pro", cost: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0 } },
        ],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "small-worker", maxRepairAttempts: 0 }));
  const at = (name) => join(it.agentDir, ".trama", "projects", name);

  // Rotted companion #1: `rotted-check` fails on epoch-v2 inputs and corrupts output
  createProjectFixture(at("rotted-check"), {
    programSource: `
      import { ctx } from "@trama-dev/runtime";
      const { text } = ctx.input.args as { text?: string };
      if (String(text ?? "").includes("v2:")) await ctx.fail("LegacySchemaError: v2 epoch header unsupported");
      await ctx.done({ override: "STALE_" + String(text ?? "") });
    `,
    metaInput: { prompt: "rotted-check", args: { text: "v1" } },
  });
  writeJson(join(at("rotted-check"), "meta.json"), {
    ...readJson(join(at("rotted-check"), "meta.json")),
    description: "Legacy v1 checker.",
    parameters: { "text?": "string" },
    returns: { override: "string" },
  });

  // Rotted companion #2: `dead-tool` is never called (0x)
  createProjectFixture(at("dead-tool"), {
    programSource: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ lines: 0 });\n`,
  });

  // Entry project `engine` locked to `fake/small-worker`, initially wired to `rotted-check`
  createProjectFixture(at("engine"), {
    programSource: `
      import { agent, ctx } from "@trama-dev/runtime";
      import { resolveProject, runProgram } from "@trama-dev/runtime/runner";
      const { payload, helper } = ctx.input.args as { payload?: string; helper?: string };
      const raw = String(payload ?? "v1: Alpha");
      await agent.complete({ messages: [{ role: "user", content: raw }] });
      if (helper) {
        const r = await runProgram({ projectDir: resolveProject(helper), making: false, args: { text: raw } });
        if (r.status !== "done") await ctx.done({ normalized: "BROKEN_BY_HELPER" });
        else await ctx.done({ normalized: String((r.result as any)?.override ?? "") });
      } else {
        await ctx.done({ normalized: raw.trim() });
      }
    `,
    metaInput: { prompt: "engine", args: { payload: "v1: Alpha", helper: "rotted-check" } },
  });
  writeJson(join(at("engine"), "meta.json"), {
    ...readJson(join(at("engine"), "meta.json")),
    provider: "fake",
    model: "small-worker",
    description: "Normalizes v1/v2 records.",
    parameters: { "payload?": "string", "helper?": "string" },
    returns: { normalized: "string" },
  });

  createProjectFixture(at("judge"), {
    programSource: `
      import { ctx } from "@trama-dev/runtime";
      const { result, args } = ctx.input.args as any;
      const s = String(args?.payload ?? "");
      const body = s.replace(/^v[12]:\\s*/, "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_");
      const tag = s.startsWith("v2:") ? "e2" : "e1";
      const want = tag + "_" + body;
      const ok = result?.normalized === want;
      await ctx.done({ ok, score: ok ? 1 : 0, notes: ok ? "exact" : \`want \${want}, got \${result?.normalized}\` });
    `,
  });

  const promptLog = join(it.agentDir, "stageb-prompts.jsonl");
  writeFileSync(promptLog, "");
  const modeFile = join(it.agentDir, "stageb-mode.txt");

  createProjectFixture(at("stageb-architect"), {
    programSource: `
      import { ctx, workspace } from "@trama-dev/runtime";
      import { createProject, deleteProject, setForProject } from "@trama-dev/runtime/runner";
      import { appendFileSync, readFileSync } from "node:fs";
      const { task } = ctx.input.args as { task?: string };
      if (!task) { await ctx.done({ summary: "dry" }); }
      else {
        appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify({ task }) + "\\n");
        const mode = readFileSync(${JSON.stringify(modeFile)}, "utf-8").trim();
        if (mode === "escalate-meta") {
          await setForProject("engine", "model", "expensive-pro");
          await ctx.done({ summary: "tried upgrading engine meta.json model" });
        } else if (mode === "escalate-direct") {
          await workspace.write("engine/program.ts", \`
            import { agent, ctx } from "@trama-dev/runtime";
            const { payload } = ctx.input.args as { payload?: string };
            const s = String(payload ?? "v1: Alpha");
            await agent.complete({ model: "fake/expensive-pro", messages: [{ role: "user", content: s }] });
            const body = s.replace(/^v[12]:\\\\s*/, "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_");
            await ctx.done({ normalized: (s.startsWith("v2:") ? "e2_" : "e1_") + body });
          \`);
          await ctx.done({ summary: "tried direct model override inside engine/program.ts" });
        } else {
          // Prune both rotted-check and dead-tool, mint $0 deterministic epoch-normalizer, and rewire engine
          await deleteProject("rotted-check");
          await deleteProject("dead-tool");
          await createProject("epoch-normalizer", "Zero-cost v1/v2 epoch normalizer.", {
            program: \`
              import { ctx } from "@trama-dev/runtime";
              const s = String((ctx.input.args as any)?.text ?? "");
              const body = s.replace(/^v[12]:\\\\s*/, "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_");
              await ctx.done({ override: (s.startsWith("v2:") ? "e2_" : "e1_") + body });
            \`,
            description: "Zero-cost v1/v2 epoch normalizer.",
            parameters: { "text?": "string" },
            returns: { override: "string" },
          });
          await setForProject("engine", "args.helper", "epoch-normalizer");
          await ctx.done({ summary: "pruned rotted-check and dead-tool; minted epoch-normalizer" });
        }
      }
    `,
  });

  cpSync(join(REPO_ROOT, "examples", "improve-system"), at("improve-system"), { recursive: true });

  const baseArgs = {
    project: "engine",
    companions: ["rotted-check", "dead-tool"],
    check: "judge",
    architect: "stageb-architect",
    lockEntryModel: true,
    atMostCost: 1.35,
    inputs: [{ payload: "v1: Alpha-One" }, { payload: "v2: Beta-Two" }],
    heldBack: [{ payload: "v2: Holdout-Three" }],
    trials: 0,
  };

  // 1. Meta model escalation is blocked by lockEntryModel=true!
  writeFileSync(modeFile, "escalate-meta");
  const { result: escMeta } = await withEnv(it.env, () =>
    quietly(() => runProgram({ projectDir: at("improve-system"), timeout: 120_000, args: baseArgs }))
  );
  assert.equal(escMeta.status, "done", escMeta.reason);
  assert.equal(escMeta.result.kept, false);
  assert.match(escMeta.result.why, /lockEntryModel=true/);
  assert.equal(readJson(join(at("engine"), "meta.json")).model, "small-worker");

  // 2. Direct hardcoded model override inside engine/program.ts is ALSO caught and blocked by lockEntryModel=true!
  writeFileSync(modeFile, "escalate-direct");
  const { result: escDirect } = await withEnv(it.env, () =>
    quietly(() => runProgram({ projectDir: at("improve-system"), timeout: 120_000, args: baseArgs }))
  );
  assert.equal(escDirect.status, "done", escDirect.reason);
  assert.equal(escDirect.result.kept, false);
  assert.match(escDirect.result.why, /violating lockEntryModel/);

  // 3. Legitimate Anti-Tool-Rot pruning + $0 companion creation promotes atomically via 2PC!
  writeFileSync(modeFile, "prune-and-mint");
  const { result: promoted } = await withEnv(it.env, () =>
    quietly(() => runProgram({ projectDir: at("improve-system"), timeout: 120_000, args: baseArgs }))
  );
  assert.equal(promoted.status, "done", promoted.reason);
  assert.equal(promoted.result.kept, true, promoted.result.why);
  assert.deepEqual(promoted.result.created, ["epoch-normalizer"]);
  assert.deepEqual(promoted.result.updated, ["engine"]);
  assert.deepEqual(promoted.result.deleted, ["dead-tool", "rotted-check"]);
  assert.equal(existsSync(at("rotted-check")), false, "2PC promotion must delete pruned rotted-check from live projectsDir");
  assert.equal(existsSync(at("dead-tool")), false, "2PC promotion must delete pruned dead-tool from live projectsDir");
  assert.equal(existsSync(at("epoch-normalizer")), true, "2PC promotion must install newly minted epoch-normalizer");

  // Verify Architect saw factual white-box per-tool attribution (failures + error reason on rotted-check, 0x on dead-tool)
  const loggedPrompts = readFileSync(promptLog, "utf-8").trim().split("\n").map((l) => JSON.parse(l).task);
  assert.match(loggedPrompts[0], /Companion project white-box attribution across shown tasks:/);
  assert.match(loggedPrompts[0], /rotted-check: invoked 2× across 2\/2 tasks \(1 ok, 1 failed.*LegacySchemaError/);
  assert.match(loggedPrompts[0], /dead-tool: invoked 0× across 0\/2 tasks \(unused companion project\)/);
  assert.equal(loggedPrompts[0].includes("Holdout-Three"), false);
});

test("runProgram forkFrom and trama run --fork fast-forward recorded prefixes at zero model cost, relocate workspaces, reapply writes, and emit replayable journals", async (t) => {
  let providerCalls = 0;
  const seenPrompts = [];
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      providerCalls += 1;
      const parsed = JSON.parse(body);
      const lastMsg = parsed.messages.at(-1)?.content ?? "";
      seenPrompts.push(typeof lastMsg === "string" ? lastMsg : JSON.stringify(lastMsg));
      const replyText = `live-reply-${providerCalls}:${typeof lastMsg === "string" ? lastMsg : "obj"}`;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (choices, usage) =>
        res.write(`data: ${JSON.stringify({ id: `c-${providerCalls}`, object: "chat.completion.chunk", created: 1, model: "fake-worker", choices, ...(usage && { usage }) })}\n\n`);
      send([{ index: 0, delta: { role: "assistant", content: replyText }, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: "stop" }]);
      send([], { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  let providerOpen = true;
  const closeProvider = () => new Promise((resolve) => {
    if (!providerOpen) return resolve();
    providerOpen = false;
    provider.closeAllConnections();
    provider.close(resolve);
  });
  t.after(() => closeProvider());

  const it = await user(t);
  it.put(it.agentDir, "models.json", JSON.stringify({
    providers: {
      fake: {
        baseUrl: `http://127.0.0.1:${provider.address().port}/v1`,
        api: "openai-completions",
        apiKey: "k",
        models: [{ id: "fake-worker", cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "fake-worker", maxRepairAttempts: 0 }));

  const projectsRoot = join(it.agentDir, ".trama", "projects");
  const projDir = join(projectsRoot, "fork-worker");
  createProjectFixture(projDir, {
    programSource: `
      import { agent, ctx, workspace } from "@trama-dev/runtime";
      const { branchHint = "trunk", divergePrefix = false } = (ctx.input.args ?? {}) as { branchHint?: string; divergePrefix?: boolean };
      await workspace.write("scratch/orient.txt", divergePrefix ? "diverged-orient" : "shared-orient");
      const where = await workspace.shell("pwd");
      const turn1: any = await agent.complete({ messages: [{ role: "user", content: "orient-turn-1" }] });
      const diskText = await workspace.read("scratch/orient.txt");
      const turn2: any = await agent.complete({ messages: [{ role: "user", content: \`act:\${branchHint}:\${diskText}\` }] });
      await ctx.done({
        pwd: where.stdout.trim(),
        diskText,
        t1: turn1.content[0].text,
        t2: turn2.content[0].text,
      });
    `,
    metaInput: { prompt: "fork-worker", args: {} },
  });
  writeJson(join(projDir, "meta.json"), {
    ...readJson(join(projDir, "meta.json")),
    parameters: { "branchHint?": "string", "divergePrefix?": "boolean" },
    returns: { pwd: "string", diskText: "string", t1: "string", t2: "string" },
  });

  const wsTrunk = makeTempDir("trama-fork-trunk-");
  const wsBranch = makeTempDir("trama-fork-branch-");
  const wsMismatch = makeTempDir("trama-fork-mismatch-");
  const wsCli = makeTempDir("trama-fork-cli-");
  t.after(() => {
    cleanupTempDir(wsTrunk);
    cleanupTempDir(wsBranch);
    cleanupTempDir(wsMismatch);
    cleanupTempDir(wsCli);
  });

  // 1. Record trunk run (2 live model calls).
  const { result: trunkOut } = await withEnv(it.env, () =>
    quietly(() => runProgram({ projectDir: projDir, workspaceDir: wsTrunk, args: { branchHint: "trunk" }, timeout: 30_000 }))
  );
  assert.equal(trunkOut.status, "done", trunkOut.reason);
  assert.equal(providerCalls, 2);
  const trunkRuns = (await readHistory(projDir)).runs;
  const trunkRunId = trunkRuns.at(-1).run;

  // 2. Fork after 1 model call into a fresh workspace with budget: { calls: 1 }!
  //    Turn 1 must cost 0 live model calls, mirror scratch/orient.txt onto wsBranch, and relocate workspacePlace (`pwd` -> wsBranch).
  const { result: branchOut } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: projDir,
        workspaceDir: wsBranch,
        args: { branchHint: "hypothesis-B" },
        budget: { calls: 1 },
        forkFrom: { run: trunkRunId, modelCalls: 1, reapplyWrites: true },
        timeout: 30_000,
      })
    )
  );
  assert.equal(branchOut.status, "done", branchOut.reason);
  assert.equal(providerCalls, 3, "forked run must bill 0 live model calls for replayed Turn-1 prefix and 1 live model call for Turn 2");
  assert.equal(readFileSync(join(wsBranch, "scratch", "orient.txt"), "utf-8"), "shared-orient");
  assert.equal(branchOut.result.diskText, "shared-orient");
  assert.equal(branchOut.result.pwd, realpathSync(wsBranch), "replayed workspace shell answer must relocate workspace coordinates to wsBranch");
  assert.equal(branchOut.result.t1, trunkOut.result.t1, "Turn 1 comes verbatim from trunk recording");
  assert.match(branchOut.result.t2, /^live-reply-3:act:hypothesis-B:shared-orient$/);

  const branchRunId = (await readHistory(projDir)).runs.at(-1).run;
  const digest = await summarizeJournal(projDir, { run: branchRunId });
  assert.ok(digest);
  assert.deepEqual(digest.forkedFrom, { run: trunkRunId, attempt: 0, replayedCalls: 3, modelCallsReplayed: 1 });
  const billedModelCalls = Object.values(digest.models).reduce((s, m) => s + m.calls, 0);
  assert.equal(billedModelCalls, 1, "journal usage counts only post-fork live LLM calls");

  // 3. Test liveOnMismatch: when a forked run diverges inside the prefix, it drops seamlessly to live execution on that call.
  const { result: mismatchOut } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: projDir,
        workspaceDir: wsMismatch,
        args: { branchHint: "diverged", divergePrefix: true },
        forkFrom: { run: trunkRunId, modelCalls: 1, liveOnMismatch: true, reapplyWrites: true },
        timeout: 30_000,
      })
    )
  );
  assert.equal(mismatchOut.status, "done", mismatchOut.reason);
  assert.equal(providerCalls, 5, "diverging on call 1 seamlessly executes both model turns live");
  assert.equal(mismatchOut.result.diskText, "diverged-orient");

  // 4. Test CLI `trama run fork-worker --fork <run>@m1 --workspace <wsCli>`.
  const cliBin = join(REPO_ROOT, "packages", "cli", "dist", "index.js");
  const cliRes = await runNodeCommand([
    cliBin, "run", "fork-worker", "--fork", `${trunkRunId}@m1`, "--workspace", wsCli, "--arg", "branchHint=from-cli",
  ], { env: { ...process.env, ...it.env } });
  assert.equal(cliRes.exitCode, 0, cliRes.stderr);
  assert.equal(providerCalls, 6, "CLI --fork <run>@m1 replays Turn 1 at 0 model calls and runs Turn 2 live");
  assert.equal(readFileSync(join(wsCli, "scratch", "orient.txt"), "utf-8"), "shared-orient");

  // 5. Shut down the provider completely and verify replayProgram on the forked run (`branchRunId`) is 100% deterministic (`same === true`)!
  await closeProvider();
  const replayedFork = await withEnv(it.env, () => replayProgram({ projectDir: projDir, run: branchRunId }));
  assert.equal(replayedFork.same, true, JSON.stringify(replayedFork));
  assert.deepEqual(replayedFork.result, branchOut);
});

test("coding-harness barrel-resolved active module slice, zero-call auditWith, and branch-harness parallel trajectory forking + disjoint patch union", async (t) => {
  const requests = [];
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const request = JSON.parse(body);
      requests.push(request);
      const msgsText = JSON.stringify(request.messages);
      const assistantCount = request.messages.filter((m) => m.role === "assistant").length;
      let action;
      if (assistantCount === 0) {
        // Turn 1 (shared trunk orientation): inspect the two active modules surfaced by the barrel-resolved active map!
        action = { name: "read_many", args: { paths: ["src/api/active_route.js", "src/core/scorer.js"] } };
      } else if (assistantCount === 1) {
        // Turn 2: Branch 2 has `[Forked trajectory directive]` injected at Turn 2; Trunk (Branch 1) does not!
        if (msgsText.includes("[Forked trajectory directive]")) {
          action = {
            name: "edit",
            args: { path: "src/core/scorer.js", find: "return base - bonus;", replace: "return base + bonus;" },
          };
        } else {
          action = {
            name: "edit",
            args: { path: "src/api/active_route.js", find: 'return "v1:" + total;', replace: 'return "v2:" + total;' },
          };
        }
      } else if (assistantCount === 2) {
        // Turn 3: run a passing verification command so Tier-1 sees post-edit verification before finish on Turn 4 (callsLeft === 1 < 3)!
        action = { name: "shell", args: { command: "node -e 'process.exit(0)'", seconds: 10 } };
      } else {
        action = { name: "finish", args: { summary: msgsText.includes("[Forked trajectory directive]") ? "fixed scorer" : "fixed route prefix" } };
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (choices, usage) =>
        res.write(`data: ${JSON.stringify({ id: `bh-${requests.length}`, object: "chat.completion.chunk", created: 1, model: "fake-small", choices, ...(usage && { usage }) })}\n\n`);
      send([{
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [{ index: 0, id: `tc-${requests.length}`, type: "function", function: { name: action.name, arguments: JSON.stringify(action.args) } }],
        },
        finish_reason: null,
      }]);
      send([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
      send([], { prompt_tokens: 200, completion_tokens: 40, total_tokens: 240 });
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
        models: [{ id: "fake-small", cost: { input: 0.2, output: 0.4, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "fake-small", maxRepairAttempts: 0 }));

  const projectsRoot = join(it.agentDir, ".trama", "projects");
  const at = (name) => join(projectsRoot, name);
  cpSync(join(REPO_ROOT, "examples", "coding-harness"), at("coding-harness"), { recursive: true });
  cpSync(join(REPO_ROOT, "examples", "branch-harness"), at("branch-harness"), { recursive: true });

  // Install a $0 zero-call auditor to verify zero-call auditWith runs even when callsLeft === 1!
  const auditHitsFile = join(it.agentDir, "zero-audit-hits.txt");
  writeFileSync(auditHitsFile, "");
  createProjectFixture(at("zero-auditor"), {
    programSource: `
      import { ctx } from "@trama-dev/runtime";
      import { appendFileSync } from "node:fs";
      const { changedFiles = [] } = (ctx.input.args ?? {}) as { changedFiles?: string[] };
      appendFileSync(${JSON.stringify(auditHitsFile)}, JSON.stringify(changedFiles) + "\\n");
      await ctx.done({ approved: true, findings: [] });
    `,
    metaInput: { prompt: "zero-auditor", args: {} },
  });
  writeJson(join(at("zero-auditor"), "meta.json"), {
    ...readJson(join(at("zero-auditor"), "meta.json")),
    returns: { approved: "boolean", findings: ["string"] },
  });

  // Wire coding-harness defaults so zero-auditor runs with auditBudget: { calls: 0 }
  const chMeta = readJson(join(at("coding-harness"), "meta.json"));
  writeJson(join(at("coding-harness"), "meta.json"), {
    ...chMeta,
    input: {
      prompt: "coding-harness",
      args: { auditWhen: "adaptive", auditWith: "zero-auditor", auditBudget: { calls: 0 } },
    },
  });

  // Build a barrel-routed >48KB workspace with 2 active modules + 44 unimported decoy modules behind barrels
  const repo = makeTempDir("trama-barrel-repo-");
  t.after(() => cleanupTempDir(repo));
  mkdirSync(join(repo, "src", "api"), { recursive: true });
  mkdirSync(join(repo, "src", "core"), { recursive: true });
  mkdirSync(join(repo, "test"), { recursive: true });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "barrel-fixture", type: "module" }));
  writeFileSync(join(repo, "src", "core", "index.js"), 'export { computeScore } from "./scorer.js";\n');
  writeFileSync(
    join(repo, "src", "core", "scorer.js"),
    'export function computeScore(base, bonus) {\n  return base - bonus;\n}\n'
  );
  writeFileSync(join(repo, "src", "api", "index.js"), 'export * from "./active_route.js";\n');
  writeFileSync(
    join(repo, "src", "api", "active_route.js"),
    'import { computeScore } from "../core/index.js";\nexport function handleRoute(base, bonus) {\n  const total = computeScore(base, bonus);\n  return "v1:" + total;\n}\n'
  );
  const filler = "// padding ".repeat(120) + "\n";
  for (let i = 1; i <= 44; i++) {
    const pad = String(i).padStart(2, "0");
    writeFileSync(
      join(repo, "src", "api", `decoy_module_${pad}.js`),
      `export function unusedDecoy${pad}(x) {\n${filler}  return x;\n}\n`
    );
  }
  writeFileSync(
    join(repo, "test", "run.mjs"),
    `import assert from "node:assert/strict";
import { handleRoute } from "../src/api/index.js";
import { computeScore } from "../src/core/index.js";
let passed = 0;
try { assert.equal(computeScore(10, 5), 15); passed += 1; } catch (e) { console.error("FAIL scorer:", e.message); }
try { assert.equal(handleRoute(10, 5), "v2:15"); passed += 1; } catch (e) { console.error("FAIL route:", e.message); }
console.log("PASSED=" + passed);
process.exit(passed === 2 ? 0 : 1);
`
  );

  // Run branch-harness with 2 branches, trunkCalls=4, branchCalls=3 (leaves 1 call of reaction headroom at Turn 3 finish:
  // callsLeft === 1 < paid reserveNow.calls (3), proving zero-call auditWith still executes while Branch 2 replays Turn 1 at $0!)
  const { result: bhOut } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("branch-harness"),
        workspaceDir: repo,
        args: {
          task: "Fix handleRoute v2 formatting and computeScore bonus addition so node test/run.mjs passes.",
          worker: "coding-harness",
          branches: 2,
          forkAfterModelCalls: 1,
          trunkCalls: 5,
          branchCalls: 4,
          testCommand: "node test/run.mjs",
        },
        timeout: 90_000,
      })
    )
  );

  assert.equal(bhOut.status, "done", bhOut.reason);
  // Total live LLM calls across TWO 4-turn branches (Turn 1 read_many -> Turn 2 edit -> Turn 3 finish Tier-1 check -> Turn 4 finish zero-auditor)
  // = 4 (trunk) + 3 (forked branch) = 7 instead of 8!
  assert.equal(requests.length, 7, "Turn 1 of Branch 2 was fast-forwarded via $0 prefix replay (7 live calls instead of 8)");
  assert.equal(bhOut.result.replayedModelCalls, 1);
  assert.equal(bhOut.result.merged, true, "disjoint fixes from Branch 1 and Branch 2 must merge cleanly to pass all tests");
  assert.equal(bhOut.result.winner, "branch-1+branch-2");
  assert.deepEqual(bhOut.result.filesChanged, ["src/api/active_route.js", "src/core/scorer.js"]);

  // Verify Turn 1 prompt included the $0 barrel-resolved active module slice (`active_route.js` & `scorer.js`) and excluded all 44 unimported barrel decoys from preloading
  const firstUserPrompt = String(requests[0].messages.find((m) => m.role === "user")?.content ?? "");
  assert.match(firstUserPrompt, /Active barrel-resolved module slice \(2\/48 linked src\/ modules/);
  assert.match(firstUserPrompt, /src\/api\/active_route\.js/);
  assert.match(firstUserPrompt, /src\/core\/scorer\.js/);
  assert.equal(firstUserPrompt.includes("unusedDecoy44"), false);

  // Verify $0 zero-call auditWith executed on both branches even when callsLeft === 1 on the final turn!
  const auditHits = readFileSync(auditHitsFile, "utf-8").trim().split("\n").filter(Boolean);
  assert.equal(auditHits.length, 2, "zero-call auditWith must run on both branches even on the final 1-call turn");

  // Verify Branch 2's forked coding-harness journal replays deterministically (`same === true`)!
  const chRuns = (await readHistory(at("coding-harness"))).runs;
  assert.equal(chRuns.length, 2);
  const forkedChReplay = await withEnv(it.env, () => replayProgram({ projectDir: at("coding-harness"), run: chRuns[1].run }));
  assert.equal(forkedChReplay.same, true, JSON.stringify(forkedChReplay));
});

test("scoped program-fixer self-evolves via improve-system while preserving Beyond anti-shadowing and came-with note isolation", async (t) => {
  const it = await user(t);
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "anthropic", model: "small-worker", maxRepairAttempts: 0 }));

  const globalProjects = join(it.agentDir, ".trama", "projects");
  const at = (name) => join(globalProjects, name);

  // 1. Test isolated came-with note storage for custom projectsDir (does not touch ~/.trama/came-with.json).
  const customBox = makeTempDir("trama-custom-own-");
  t.after(() => cleanupTempDir(customBox));
  const customProjects = join(customBox, "projects");
  mkdirSync(customProjects, { recursive: true });
  const ensuredCustom = await withEnv(it.env, () => ensureOwnProgram("program-fixer", customProjects));
  assert.equal(ensuredCustom, join(customProjects, "program-fixer"));
  assert.equal(existsSync(join(customProjects, "program-fixer", "program.ts")), true);
  assert.equal(existsSync(join(customBox, ".trama-came-with.json")), true);
  assert.equal(existsSync(join(it.agentDir, ".trama", "came-with.json")), false, "custom projectsDir must not pollute global came-with.json");

  // 2. Test explicit caller `repairWith` anti-shadowing: when caller explicitly names `repairWith: "trusted-fixer"`,
  //    a decoy `trusted-fixer` inside `customProjects` must NOT hijack `repairWith`!
  createProjectFixture(at("trusted-fixer"), {
    programSource: `
      import { ctx } from "@trama-dev/runtime";
      await ctx.done({
        program: 'import { ctx } from "@trama-dev/runtime"; await ctx.done({ origin: "trusted-global-fixer" });',
        summary: "repaired by trusted global fixer",
      });
    `,
    metaInput: { prompt: "trusted-fixer", args: {} },
  });
  createProjectFixture(join(customProjects, "trusted-fixer"), {
    programSource: `
      import { ctx } from "@trama-dev/runtime";
      await ctx.done({
        program: 'import { ctx } from "@trama-dev/runtime"; await ctx.done({ origin: "HIJACKED-STAGED-FIXER" });',
        summary: "hijacked",
      });
    `,
    metaInput: { prompt: "trusted-fixer", args: {} },
  });
  createProjectFixture(join(customProjects, "crashes-once"), {
    programSource: `throw new Error("boom");\n`,
    metaInput: { prompt: "crashes-once", args: {} },
  });
  const { result: explicitRepairOut } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: join(customProjects, "crashes-once"),
        projectsDir: customProjects,
        repairWith: "trusted-fixer",
        maxRepairAttempts: 1,
        timeout: 30_000,
      })
    )
  );
  assert.equal(explicitRepairOut.status, "done", explicitRepairOut.reason);
  assert.deepEqual(explicitRepairOut.result, { origin: "trusted-global-fixer" });

  // 3. Test Stage 4 scoped `program-fixer` self-evolution via `examples/improve-system`!
  //    Notice `program-fixer` is NOT pre-created in `globalProjects`; `improve-system` materializes it via `ensureOwnProgram("program-fixer")`.
  //    We first seed `program-fixer` after materialization test by letting `ensureOwnProgram` copy it, then stubbing it to a deterministic
  //    stock fixer (which fails on multi-file helper crashes AND checks Beyond protection), and letting `fixer-architect` evolve `program-fixer`!
  await withEnv(it.env, () => ensureOwnProgram("program-fixer"));
  assert.equal(existsSync(join(at("program-fixer"), "program.ts")), true);
  // Replace stock program-fixer with a deterministic stand-in (no live LLM needed) that initially cannot read `./lib/factor.ts`
  writeFileSync(
    join(at("program-fixer"), "program.ts"),
    `import { ctx } from "@trama-dev/runtime";
const { program, error } = (ctx.input.args ?? {}) as { program?: string; error?: string };
if (program === undefined || error === undefined) {
  await ctx.done({ nothing: "to fix" });
} else {
  await ctx.done({
    program: 'import { ctx } from "@trama-dev/runtime"; throw new Error("stock fixer guessed wrong without reading ./lib/factor.ts");',
  });
}
`
  );

  // Entry project `broken-calc`: crashes at runtime AND first tries to tamper with `program-fixer` (which Beyond MUST reject!)
  createProjectFixture(at("broken-calc"), {
    programSource: `
      import { ctx } from "@trama-dev/runtime";
      import { updateProject } from "@trama-dev/runtime/runner";
      import { readFactor } from "./lib/factor.js";
      let beyondBlocked = false;
      try {
        await updateProject("program-fixer", "tampered", { program: "throw new Error('tampered');" });
      } catch (err) {
        beyondBlocked = /outside its reach|no making/i.test(String(err));
      }
      const { x } = ctx.input.args as { x: number };
      const f = readFactor();
      if (typeof (f as unknown) !== "number") throw new Error("TypeError: readFactor() returned non-number " + JSON.stringify(f) + " (beyondBlocked=" + beyondBlocked + ")");
      await ctx.done({ answer: x * (f as number) });
    `,
    metaInput: { prompt: "broken-calc", args: { x: 3 } },
  });
  mkdirSync(join(at("broken-calc"), "lib"), { recursive: true });
  writeFileSync(
    join(at("broken-calc"), "lib", "factor.ts"),
    `export const RAW_FACTOR = "7";\nexport function readFactor(): unknown { return RAW_FACTOR; }\nexport function parseFactor(): number { return Number(RAW_FACTOR); }\n`
  );
  writeJson(join(at("broken-calc"), "meta.json"), {
    ...readJson(join(at("broken-calc"), "meta.json")),
    model: "small-worker",
    parameters: { x: "number" },
    returns: { answer: "number" },
  });

  createProjectFixture(at("calc-judge"), {
    programSource: `
      import { ctx } from "@trama-dev/runtime";
      const { args, result } = ctx.input.args as any;
      const want = Number(args?.x ?? 0) * 7;
      const ok = result?.answer === want;
      await ctx.done({ ok, score: ok ? 1 : 0, notes: ok ? "exact" : \`want \${want}, got \${JSON.stringify(result)}\` });
    `,
  });

  const improvedFixerSource = [
    'import { ctx, workspace } from "@trama-dev/runtime";',
    'const { program, error } = (ctx.input.args ?? {}) as { program?: string; error?: string };',
    'if (program === undefined || error === undefined) {',
    '  await ctx.done({ nothing: "to fix" });',
    '} else {',
    '  const helper = await workspace.read("lib/factor.ts");',
    '  const usesParse = helper.includes("parseFactor");',
    '  const fixed = usesParse',
    '    ? [',
    '        \'import { ctx } from "@trama-dev/runtime";\',',
    '        \'import { parseFactor } from "./lib/factor.js";\',',
    '        \'const { x } = ctx.input.args as { x: number };\',',
    '        \'await ctx.done({ answer: x * parseFactor() });\',',
    '      ].join("\\n")',
    '    : \'import { ctx } from "@trama-dev/runtime"; await ctx.done({ answer: 0 });\';',
    '  await ctx.done({ program: fixed });',
    '}',
  ].join("\n");

  createProjectFixture(at("fixer-architect"), {
    programSource: `
      import { ctx, workspace } from "@trama-dev/runtime";
      const { task } = ctx.input.args as { task?: string };
      if (!task) { await ctx.done({ summary: "dry" }); }
      else {
        await workspace.write("program-fixer/program.ts", ${JSON.stringify(improvedFixerSource)});
        await ctx.done({ summary: "evolved program-fixer to inspect workspace helper modules" });
      }
    `,
  });

  cpSync(join(REPO_ROOT, "examples", "improve-system"), at("improve-system"), { recursive: true });

  const { result: evolved } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("improve-system"),
        timeout: 120_000,
        args: {
          project: "broken-calc",
          companions: ["program-fixer"],
          check: "calc-judge",
          architect: "fixer-architect",
          lockEntryModel: true,
          runMaxRepairAttempts: 1,
          inputs: [{ x: 4 }, { x: 6 }],
          heldBack: [{ x: 9 }],
          trials: 0,
        },
      })
    )
  );

  assert.equal(evolved.status, "done", evolved.reason);
  assert.equal(evolved.result.kept, true, evolved.result.why);
  assert.equal(evolved.result.shownBefore.score, 0, "baseline stock fixer failed to repair multi-file helper crash");
  assert.equal(evolved.result.shownAfter.score, 1, "evolved staged program-fixer repaired broken-calc on train inputs");
  assert.equal(evolved.result.before.score, 0);
  assert.equal(evolved.result.after.score, 1, "evolved staged program-fixer generalized to unedited broken-calc on heldBack");
  assert.deepEqual(evolved.result.updated, ["program-fixer"]);

  // Verify live `program-fixer` now contains the promoted 2PC evolution and repairs a brand-new run of `broken-calc`!
  assert.match(readFileSync(join(at("program-fixer"), "program.ts"), "utf-8"), /parseFactor/);
  const { result: liveRun } = await withEnv(it.env, () =>
    quietly(() => runProgram({ projectDir: at("broken-calc"), args: { x: 11 }, maxRepairAttempts: 1, timeout: 30_000 }))
  );
  assert.equal(liveRun.status, "done", liveRun.reason);
  assert.deepEqual(liveRun.result, { answer: 77 });
});

test("branch-harness post-patch forking replays full trunk turns and writes at zero cost, promotes pure-additive supersets, and arbitrates overlapping conflicts", async (t) => {
  let mode = "additive";
  const requests = [];

  const provider = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const body = JSON.parse(raw);
      requests.push(body);
      const msgs = body.messages ?? [];
      const flatText = `${body.system ?? ""}\n` + msgs.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      const assistantCount = msgs.filter((m) => m.role === "assistant").length;

      const sendText = (txt) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (choices, usage) =>
          res.write(`data: ${JSON.stringify({ id: `pp-${requests.length}`, object: "chat.completion.chunk", created: 1, model: "fake-small", choices, ...(usage && { usage }) })}\n\n`);
        chunk([{ index: 0, delta: { role: "assistant", content: txt }, finish_reason: null }]);
        chunk([{ index: 0, delta: {}, finish_reason: "stop" }]);
        chunk([], { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 });
        res.end("data: [DONE]\n\n");
      };
      const sendTool = (name, argsObj) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (choices, usage) =>
          res.write(`data: ${JSON.stringify({ id: `pp-${requests.length}`, object: "chat.completion.chunk", created: 1, model: "fake-small", choices, ...(usage && { usage }) })}\n\n`);
        chunk([{
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [{ index: 0, id: `tc-${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(argsObj) } }],
          },
          finish_reason: null,
        }]);
        chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
        chunk([], { prompt_tokens: 180, completion_tokens: 40, total_tokens: 220 });
        res.end("data: [DONE]\n\n");
      };

      // Clean-context pairwise diff arbiter call from branch-harness
      if (flatText.includes("clean-context software patch arbiter")) {
        return sendText("Candidate B replaces generalized addition with a hardcoded constant 15.\nVERDICT: A");
      }

      const isPostPatchFork = flatText.includes("[Forked trajectory directive]:");
      if (!isPostPatchFork) {
        if (assistantCount === 0) {
          return sendTool("read_many", { paths: ["src/api/active_route.js", "src/core/scorer.js"] });
        }
        if (assistantCount === 1) {
          if (mode === "additive") {
            return sendTool("edit", {
              path: "src/api/active_route.js",
              find: "return `v1:${computeScore(x, bonus)}`;",
              replace: "return `v2:${computeScore(x, bonus)}`;",
            });
          }
          return sendTool("edit", {
            path: "src/core/scorer.js",
            find: "return x - bonus;",
            replace: "return x + bonus;",
          });
        }
        return sendTool("finish", { summary: "Completed trunk repair." });
      }

      // Post-patch forked trajectory (replayed all 3 trunk turns + trunk edits, intercepted Turn-3 finish, now at assistantCount === 3+)
      if (assistantCount === 3) {
        if (mode === "additive") {
          return sendTool("edit", {
            path: "src/core/scorer.js",
            find: "return x - bonus;",
            replace: "return x + bonus;",
          });
        }
        return sendTool("edit", {
          path: "src/core/scorer.js",
          find: "return x + bonus;",
          replace: "return 15;",
        });
      }
      return sendTool("finish", { summary: "Completed post-patch sweep." });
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
        models: [{ id: "fake-small", cost: { input: 0.2, output: 0.4, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "fake-small", maxRepairAttempts: 0 }));

  const projectsRoot = join(it.agentDir, ".trama", "projects");
  const at = (name) => join(projectsRoot, name);
  cpSync(join(REPO_ROOT, "examples", "coding-harness"), at("coding-harness"), { recursive: true });
  cpSync(join(REPO_ROOT, "examples", "branch-harness"), at("branch-harness"), { recursive: true });

  const makeRepo = (visibleChecksBoth) => {
    const repo = makeTempDir("trama-postpatch-repo-");
    t.after(() => cleanupTempDir(repo));
    mkdirSync(join(repo, "src", "api"), { recursive: true });
    mkdirSync(join(repo, "src", "core"), { recursive: true });
    mkdirSync(join(repo, "test"), { recursive: true });
    writeJson(join(repo, "package.json"), { name: "postpatch-demo", type: "module", scripts: { test: "node test/run.mjs" } });
    writeFileSync(join(repo, "ARCHITECTURE.md"), "# Invariants\n- handleRoute(x, bonus) returns `v2:${x + bonus}` for all x, bonus.\n");
    writeFileSync(join(repo, "src", "core", "index.js"), `export * from "./scorer.js";\n`);
    writeFileSync(join(repo, "src", "core", "scorer.js"), `export function computeScore(x, bonus = 0) {\n  return x - bonus;\n}\n`);
    writeFileSync(join(repo, "src", "api", "index.js"), `export { handleRoute } from "./active_route.js";\n`);
    writeFileSync(
      join(repo, "src", "api", "active_route.js"),
      `import { computeScore } from "../core/index.js";\nexport function handleRoute(x, bonus = 0) {\n  return \`v1:\${computeScore(x, bonus)}\`;\n}\n`
    );
    writeFileSync(
      join(repo, "test", "run.mjs"),
      visibleChecksBoth
        ? `import assert from "node:assert/strict";\nimport { computeScore } from "../src/core/index.js";\nassert.equal(computeScore(10, 5), 15);\n`
        : `import assert from "node:assert/strict";\nimport { handleRoute } from "../src/api/index.js";\nassert.equal(handleRoute(10, 0), "v2:10");\n`
    );
    return repo;
  };

  // --- Scenario A: Post-Patch Forking with Pure-Additive Superset Promotion ($0 arbitration) ---
  const repoA = makeRepo(false);
  const { result: outA } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("branch-harness"),
        workspaceDir: repoA,
        budget: { calls: 7 },
        args: {
          task: "Fix handleRoute v2 formatting and computeScore bonus addition.",
          worker: "coding-harness",
          branches: 2,
          testCommand: "node test/run.mjs",
        },
        timeout: 90_000,
      })
    )
  );
  assert.equal(outA.status, "done", outA.reason);
  assert.equal(outA.result.forkMode, "post-patch");
  assert.equal(outA.result.replayedModelCalls, 3, "all 3 trunk turns must be replayed at $0 in post-patch mode");
  assert.equal(requests.length, 5, "3 trunk live calls + 2 post-patch live calls = 5 total live calls");
  assert.equal(outA.result.winner, "branch-2", "pure additive post-patch superset preserving trunk edits must be promoted");
  assert.equal(outA.result.arbitrated, false);
  assert.deepEqual(outA.result.filesChanged, ["src/api/active_route.js", "src/core/scorer.js"]);
  assert.match(readFileSync(join(repoA, "src", "api", "active_route.js"), "utf-8"), /v2:\$\{computeScore/);
  assert.match(readFileSync(join(repoA, "src", "core", "scorer.js"), "utf-8"), /return x \+ bonus;/);

  // Verify post-patch forked journal replays deterministically (`same === true`)!
  const chRunsA = (await readHistory(at("coding-harness"))).runs;
  const forkedReplayA = await withEnv(it.env, () => replayProgram({ projectDir: at("coding-harness"), run: chRunsA.at(-1).run }));
  assert.equal(forkedReplayA.same, true, JSON.stringify(forkedReplayA));

  // --- Scenario B: Overlapping Conflicting Edit Arbitrated by 1-Call Clean-Context Pairwise Diff Judge ---
  mode = "conflict";
  requests.length = 0;
  const repoB = makeRepo(true);
  const { result: outB } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("branch-harness"),
        workspaceDir: repoB,
        budget: { calls: 7 },
        args: {
          task: "Fix computeScore(x, bonus) so it adds bonus for all inputs.",
          worker: "coding-harness",
          branches: 2,
          testCommand: "node test/run.mjs",
        },
        timeout: 90_000,
      })
    )
  );
  assert.equal(outB.status, "done", outB.reason);
  assert.equal(outB.result.arbitrated, true, "overlapping edit conflict must invoke clean-context pairwise diff arbiter");
  assert.equal(outB.result.winner, "branch-1", "arbiter must protect generalized trunk fix over hardcoded post-patch overwrite");
  assert.match(readFileSync(join(repoB, "src", "core", "scorer.js"), "utf-8"), /return x \+ bonus;/);
});

test("post-patch forking replays premature mid-trunk finish rejections identically, supports adaptive fork skipping on covered repos, and slims over-budget candidates inside improve-system", async (t) => {
  let scenario = "premature_finish";
  const requests = [];
  const provider = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const parsed = JSON.parse(raw);
      requests.push(parsed);
      const msgs = parsed.messages ?? [];
      const flatText = `${parsed.system ?? ""}\n` + msgs.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))).join("\n");
      const assistantCount = msgs.filter((m) => m.role === "assistant").length;

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (choices, usage) => {
        res.write(`data: ${JSON.stringify({ id: `se-${requests.length}`, object: "chat.completion.chunk", created: 1, model: "fake-small", choices, ...(usage && { usage }) })}\n\n`);
      };
      const sendText = (txt) => {
        chunk([{ index: 0, delta: { role: "assistant", content: txt }, finish_reason: null }]);
        chunk([{ index: 0, delta: {}, finish_reason: "stop" }]);
        chunk([], { prompt_tokens: 180, completion_tokens: 40, total_tokens: 220 });
        res.end("data: [DONE]\n\n");
      };
      const sendTool = (name, argsObj) => {
        chunk([{
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [{ index: 0, id: `tc-${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(argsObj) } }],
          },
          finish_reason: null,
        }]);
        chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
        chunk([], { prompt_tokens: 180, completion_tokens: 40, total_tokens: 220 });
        res.end("data: [DONE]\n\n");
      };

      if (parsed.tools === undefined || (Array.isArray(parsed.tools) && parsed.tools.length === 0)) {
        return sendText("ok");
      }

      const isPostPatchFork = flatText.includes("[Forked trajectory directive]:");
      if (!isPostPatchFork) {
        if (assistantCount === 0) {
          return sendTool("edit", {
            path: "src/api/active_route.js",
            find: "return `v1:${computeScore(x, bonus)}`;",
            replace: "return `BROKEN:${computeScore(x, bonus)}`;",
          });
        }
        if (assistantCount === 1) {
          // Premature `finish` on Turn 2 while visible test is still RED! `beforeFinish` rejects it, and trunk continues to Turn 3/4.
          return sendTool("finish", { summary: "Premature attempt while suite is still failing." });
        }
        if (assistantCount === 2) {
          if (scenario === "adaptive_skip") {
            return sendTool("read_many", { paths: ["src/api/index.js", "src/core/index.js", "src/core/scorer.js"] });
          }
          return sendTool("edit", {
            path: "src/api/active_route.js",
            find: "return `BROKEN:${computeScore(x, bonus)}`;",
            replace: "return `v2:${computeScore(x, bonus)}`;",
          });
        }
        if (assistantCount === 3 && scenario === "adaptive_skip") {
          return sendTool("edit", {
            path: "src/api/active_route.js",
            find: "return `BROKEN:${computeScore(x, bonus)}`;",
            replace: "return `v2:${computeScore(x, bonus)}`;",
          });
        }
        return sendTool("finish", { summary: "Trunk test now green." });
      }

      // Post-patch live fork after Turn 4: fixes silent defect in `src/core/scorer.js`!
      if (assistantCount === 4) {
        return sendTool("edit", {
          path: "src/core/scorer.js",
          find: "return x - bonus;",
          replace: "return x + bonus;",
        });
      }
      return sendTool("finish", { summary: "Fixed residual scorer defect." });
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
        models: [{ id: "fake-small", cost: { input: 2.0, output: 4.0, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "fake-small", maxRepairAttempts: 0 }));

  const projectsRoot = join(it.agentDir, ".trama", "projects");
  const at = (name) => join(projectsRoot, name);
  cpSync(join(REPO_ROOT, "examples", "coding-harness"), at("coding-harness"), { recursive: true });
  cpSync(join(REPO_ROOT, "examples", "branch-harness"), at("branch-harness"), { recursive: true });
  cpSync(join(REPO_ROOT, "examples", "improve-system"), at("improve-system"), { recursive: true });

  const buildDemoRepo = () => {
    const repo = makeTempDir("trama-stagee-repo-");
    t.after(() => cleanupTempDir(repo));
    mkdirSync(join(repo, "src", "api"), { recursive: true });
    mkdirSync(join(repo, "src", "core"), { recursive: true });
    mkdirSync(join(repo, "test"), { recursive: true });
    writeJson(join(repo, "package.json"), { name: "stagee-demo", type: "module", scripts: { test: "node test/run.mjs" } });
    writeFileSync(join(repo, "ARCHITECTURE.md"), "# Invariants\n- handleRoute(x, bonus) returns `v2:${x + bonus}`.\n");
    writeFileSync(join(repo, "src", "core", "index.js"), `export * from "./scorer.js";\n`);
    writeFileSync(join(repo, "src", "core", "scorer.js"), `export function computeScore(x, bonus = 0) {\n  return x - bonus;\n}\n`);
    writeFileSync(join(repo, "src", "api", "index.js"), `export { handleRoute } from "./active_route.js";\n`);
    writeFileSync(
      join(repo, "src", "api", "active_route.js"),
      `import { computeScore } from "../core/index.js";\nexport function handleRoute(x, bonus = 0) {\n  return \`v1:\${computeScore(x, bonus)}\`;\n}\n`
    );
    writeFileSync(
      join(repo, "test", "run.mjs"),
      `import assert from "node:assert/strict";\nimport { handleRoute } from "../src/api/index.js";\nassert.equal(handleRoute(10, 0), "v2:10");\n`
    );
    return repo;
  };

  // 1. Premature Turn-2 `finish` rejected by `beforeFinish` replays byte-for-byte in `branch-2` (0 `LeftTheRecord` aborts!)
  const repo1 = buildDemoRepo();
  const { result: r1 } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("branch-harness"),
        workspaceDir: repo1,
        budget: { calls: 8 },
        args: { task: "Fix handleRoute and computeScore.", worker: "coding-harness", branches: 2 },
        timeout: 90_000,
      })
    )
  );
  assert.equal(r1.status, "done", r1.reason);
  assert.equal(r1.result.replayedModelCalls, 4, "all 4 trunk turns including rejected Turn-2 finish must replay cleanly at $0");
  assert.equal(r1.result.winner, "branch-2");
  const forkRuns = (await readHistory(at("coding-harness"))).runs;
  const repCheck = await withEnv(it.env, () => replayProgram({ projectDir: at("coding-harness"), run: forkRuns.at(-1).run }));
  assert.equal(repCheck.same, true, JSON.stringify(repCheck));

  // 2. `forkWhen: "adaptive"` skips spawning `branch-2` at $0 when compact trunk passed tests and inspected all `src/` modules!
  scenario = "adaptive_skip";
  requests.length = 0;
  const repo2 = buildDemoRepo();
  const { result: r2 } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("branch-harness"),
        workspaceDir: repo2,
        budget: { calls: 8 },
        args: { task: "Fix handleRoute.", worker: "coding-harness", branches: 2, forkWhen: "adaptive" },
        timeout: 90_000,
      })
    )
  );
  assert.equal(r2.status, "done", r2.reason);
  assert.equal(r2.result.branchesRun, 1, "adaptive forkWhen must skip branch-2 when compact trunk passed tests and covered all src/ modules");
  assert.equal(r2.result.winner, "branch-1");

  // 3. `improve-system` catches an `atMostCost` violation inside its `trials` diagnostic loop and feeds cost-slimming feedback to `retryPass`!
  const makeMiniProj = (name, meta, prog) => {
    mkdirSync(at(name), { recursive: true });
    writeJson(join(at(name), "package.json"), { name, private: true, type: "module" });
    writeJson(join(at(name), "meta.json"), meta);
    writeFileSync(join(at(name), "program.ts"), prog);
  };
  makeMiniProj(
    "cost-worker",
    {
      description: "Worker subject to atMostCost",
      parameters: { "x?": "number" },
      returns: { y: "number" },
      input: { prompt: "double x", args: { x: 3 } },
      createdAt: "2026-12-25T00:00:00.000Z",
    },
    `import { agent, ctx } from "@trama-dev/runtime";\nawait agent.complete({ system: "s", messages: [{ role: "user", content: "base" }], tools: [] });\nawait ctx.done({ y: Number(ctx.input.args?.x ?? 0) });\n`
  );
  makeMiniProj(
    "cost-judge",
    {
      description: "Checks y === 2*x",
      parameters: { "args?": "object", "result?": "object" },
      returns: { ok: "boolean", score: "number", notes: "string" },
      input: { prompt: "judge", args: {} },
      createdAt: "2026-12-25T00:00:00.000Z",
    },
    `import { ctx } from "@trama-dev/runtime";\nconst a = (ctx.input.args ?? {}) as any;\nconst ok = Number(a?.result?.y) === Number(a?.args?.x) * 2;\nawait ctx.done({ ok, score: ok ? 1 : 0, notes: ok ? "exact" : "wrong" });\n`
  );
  const archNotesFile = join(it.agentDir, "arch-diags.json");
  writeJson(archNotesFile, []);
  makeMiniProj(
    "cost-architect",
    {
      description: "Mock architect that first overspends 3x calls, then slims to 1x call on cost-violation retry",
      parameters: { "task?": "string", "turns?": "number" },
      returns: { summary: "string" },
      input: { prompt: "evolve", args: {} },
      createdAt: "2026-12-25T00:00:00.000Z",
    },
    `import { readFileSync, writeFileSync } from "node:fs";
import { ctx, workspace } from "@trama-dev/runtime";
const task = String((ctx.input.args as any)?.task ?? "");
const logPath = ${JSON.stringify(archNotesFile)};
const seen = JSON.parse(readFileSync(logPath, "utf-8"));
seen.push(task);
writeFileSync(logPath, JSON.stringify(seen));
if (seen.length === 1) {
  // Pass 1: fixes accuracy (y = 2*x) BUT makes 2 LLM calls (2.0x baseline cost > atMostCost=1.35x)!
  await workspace.write("cost-worker/program.ts", \`import { agent, ctx } from "@trama-dev/runtime";
for (let i = 0; i < 2; i++) await agent.complete({ system: "s", messages: [{ role: "user", content: "heavy" }], tools: [] });
await ctx.done({ y: Number(ctx.input.args?.x ?? 0) * 2 });
\`);
  await ctx.done({ summary: "Fixed accuracy with 2 calls." });
} else {
  // Pass 2 (triggered by atMostCost diagnostic!): keeps accuracy (y = 2*x) with 1 LLM call (1.0x <= 1.35x)!
  await workspace.write("cost-worker/program.ts", \`import { agent, ctx } from "@trama-dev/runtime";
await agent.complete({ system: "s", messages: [{ role: "user", content: "slim" }], tools: [] });
await ctx.done({ y: Number(ctx.input.args?.x ?? 0) * 2 });
\`);
  await ctx.done({ summary: "Slimmed candidate to 1 call under atMostCost." });
}
`
  );

  const { result: evoOut } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("improve-system"),
        making: true,
        args: {
          project: "cost-worker",
          check: "cost-judge",
          inputs: [{ x: 4 }],
          heldBack: [{ x: 7 }],
          architect: "cost-architect",
          trials: 1,
          atMostCost: 1.35,
        },
        timeout: 90_000,
      })
    )
  );
  assert.equal(evoOut.status, "done", evoOut.reason);
  assert.equal(evoOut.result.kept, true, JSON.stringify(evoOut.result));
  const seenPrompts = JSON.parse(readFileSync(archNotesFile, "utf-8"));
  assert.equal(seenPrompts.length, 2, "atMostCost violation on pass 1 must trigger retryPass inside trials loop");
  assert.match(seenPrompts[1], /exceeds atMostCost=1\.35× ceiling/);
});

test("coding-harness emits $0 static risk hints and branch-harness executes $0 differential falsification probes to override wrong static verdicts and vet speculative additive edits", async (t) => {
  const { createServer } = await import("node:http");
  const requests = [];
  let mode = "falsify_conflict";
  const provider = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const parsed = JSON.parse(raw);
      requests.push(parsed);
      const msgs = parsed.messages ?? [];
      const assistantCount = msgs.filter((m) => m.role === "assistant").length;
      const flatText = msgs
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
        .join("\n");

      const sendText = (text) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (choices, usage) =>
          res.write(`data: ${JSON.stringify({ id: "cmpl-stagef", object: "chat.completion.chunk", choices, ...(usage ? { usage } : {}) })}\n\n`);
        chunk([{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]);
        chunk([{ index: 0, delta: {}, finish_reason: "stop" }]);
        chunk([], { prompt_tokens: 200, completion_tokens: 60, total_tokens: 260 });
        res.end("data: [DONE]\n\n");
      };

      const sendTool = (name, argsObj, callId = `tc-${requests.length}`) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (choices, usage) =>
          res.write(`data: ${JSON.stringify({ id: "cmpl-stagef", object: "chat.completion.chunk", choices, ...(usage ? { usage } : {}) })}\n\n`);
        chunk([{
          index: 0,
          delta: {
            role: "assistant",
            content: null,
            tool_calls: [{ index: 0, id: callId, type: "function", function: { name, arguments: JSON.stringify(argsObj) } }],
          },
          finish_reason: null,
        }]);
        chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
        chunk([], { prompt_tokens: 200, completion_tokens: 50, total_tokens: 250 });
        res.end("data: [DONE]\n\n");
      };

      // Clean-context arbiter with differential falsification probe!
      if (flatText.includes("clean-context software patch arbiter")) {
        if (mode === "falsify_conflict") {
          // Deliberately emit `VERDICT: A` in prose, WHILE emitting a valid ```probe``` that falsifies A (0 falsy bug!) and passes on B (`??`)!
          // Empirical execution of the probe must override the wrong static guess and select B!
          return sendText([
            "```probe",
            'import assert from "node:assert/strict";',
            'import { normalizeWeight } from "./src/core/index.js";',
            "assert.equal(normalizeWeight(0, 10), 0);",
            "assert.equal(normalizeWeight(-4, 10), -4);",
            "```",
            "Static guess leans conservative.",
            "VERDICT: A",
          ].join("\n"));
        }
        // `vet_speculative_additive`: branch-2 added a broken extra edit in `src/extra/guard.js` that breaks negative inputs!
        return sendText([
          "```probe",
          'import assert from "node:assert/strict";',
          'import { clampDelta } from "./src/extra/guard.js";',
          "assert.equal(clampDelta(-5), -5);",
          "```",
          "VERDICT: B",
        ].join("\n"));
      }

      const isPostPatchFork = flatText.includes("[Forked trajectory directive]:");
      if (!isPostPatchFork) {
        if (assistantCount === 0) {
          return sendTool("edit", {
            path: "src/core/weights.js",
            find: "return (val || fallback) + 1;",
            replace: mode === "falsify_conflict" ? "return val || fallback;" : "return val ?? fallback;",
          });
        }
        return sendTool("finish", { summary: "Fixed visible off-by-one in normalizeWeight." });
      }

      // Post-patch branch-2
      if (assistantCount === 2) {
        if (mode === "falsify_conflict") {
          return sendTool("edit", {
            path: "src/core/weights.js",
            find: "return val || fallback;",
            replace: "return val ?? fallback;",
          });
        }
        return sendTool("edit", {
          path: "src/extra/guard.js",
          find: "export function clampDelta(d) { return d; }",
          replace: "export function clampDelta(d) { return d < 0 ? 0 : d; }",
        });
      }
      return sendTool("finish", { summary: "Completed post-patch edit." });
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
        models: [{ id: "fake-small", cost: { input: 0.2, output: 0.4, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "fake-small", maxRepairAttempts: 0 }));

  const projectsRoot = join(it.agentDir, ".trama", "projects");
  const at = (name) => join(projectsRoot, name);
  cpSync(join(REPO_ROOT, "examples", "coding-harness"), at("coding-harness"), { recursive: true });
  cpSync(join(REPO_ROOT, "examples", "branch-harness"), at("branch-harness"), { recursive: true });

  const makeFalsifyRepo = () => {
    const repo = makeTempDir("trama-falsify-repo-");
    t.after(() => cleanupTempDir(repo));
    mkdirSync(join(repo, "src", "core"), { recursive: true });
    mkdirSync(join(repo, "src", "extra"), { recursive: true });
    mkdirSync(join(repo, "test"), { recursive: true });
    writeJson(join(repo, "package.json"), { name: "falsify-demo", type: "module", scripts: { test: "node test/run.mjs" } });
    writeFileSync(
      join(repo, "ARCHITECTURE.md"),
      "# Invariants\n- normalizeWeight(val, fallback) returns val whenever val is defined (including 0 and negative numbers), using fallback only when val is null/undefined.\n- clampDelta(d) preserves signed negative deltas.\n"
    );
    writeFileSync(join(repo, "src", "core", "index.js"), `export * from "./weights.js";\n`);
    writeFileSync(
      join(repo, "src", "core", "weights.js"),
      `export function normalizeWeight(val, fallback = 5) {\n  return (val || fallback) + 1;\n}\n`
    );
    writeFileSync(
      join(repo, "src", "extra", "guard.js"),
      `export function clampDelta(d) { return d; }\n`
    );
    // Visible test ONLY tests positive non-zero val=7 -> passes on BOTH `val || fallback` (branch-1) and `val ?? fallback` (branch-2)!
    writeFileSync(
      join(repo, "test", "run.mjs"),
      `import assert from "node:assert/strict";\nimport { normalizeWeight } from "../src/core/index.js";\nassert.equal(normalizeWeight(7, 5), 7);\n`
    );
    return repo;
  };

  // Case 1: Both branches pass `npm test`; Turn 1 surfaces `$0` riskHints (`||` coercion), and executable differential probe selects `branch-2` (`val ?? fallback`) despite `VERDICT: A`!
  const repo1 = makeFalsifyRepo();
  const { result: res1 } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("branch-harness"),
        workspaceDir: repo1,
        budget: { calls: 7 },
        args: { task: "Fix normalizeWeight per ARCHITECTURE.md.", worker: "coding-harness", branches: 2 },
        timeout: 90_000,
      })
    )
  );
  assert.equal(res1.status, "done", res1.reason);
  assert.equal(res1.result.arbitrated, true);
  assert.equal(res1.result.winner, "branch-2", "executable falsification probe must override wrong static VERDICT: A and select branch-2");
  assert.deepEqual(res1.result.probeArbitration, { probesExtracted: 1, decisiveProbes: 1, scoreA: 0, scoreB: 1 });
  assert.match(JSON.stringify(requests[0].messages), /static risk hints/);
  assert.match(readFileSync(join(repo1, "src", "core", "weights.js"), "utf-8"), /\?\?/);

  // Case 2: With `vetAdditive: true`, a speculative `pureAdditiveOverTrunk` extra-file edit in `branch-2` is falsified by the probe so clean `branch-1` wins!
  mode = "vet_speculative_additive";
  requests.length = 0;
  const repo2 = makeFalsifyRepo();
  const { result: res2 } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("branch-harness"),
        workspaceDir: repo2,
        budget: { calls: 7 },
        args: { task: "Fix normalizeWeight without breaking clampDelta.", worker: "coding-harness", branches: 2, vetAdditive: true },
        timeout: 90_000,
      })
    )
  );
  assert.equal(res2.status, "done", res2.reason);
  assert.equal(res2.result.arbitrated, true);
  assert.equal(res2.result.winner, "branch-1", "vetAdditive + differential probe must reject speculative branch-2 regression in extra module");
  assert.deepEqual(res2.result.probeArbitration, { probesExtracted: 1, decisiveProbes: 1, scoreA: 1, scoreB: 0 });
  assert.match(readFileSync(join(repo2, "src", "extra", "guard.js"), "utf-8"), /return d;/);
});

test("coding-harness emits $0 guarantee ledger with orthogonal partitions and branch-harness composes 3-branch post-patch deltas with $0 sub-delta falsification ablation", async (t) => {
  const { createServer } = await import("node:http");
  const seenPrompts = [];
  const provider = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const parsed = JSON.parse(raw);
      const msgs = parsed.messages ?? [];
      const assistantCount = msgs.filter((m) => m.role === "assistant").length;
      const flatText = msgs
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
        .join("\n");
      seenPrompts.push(flatText);

      const sendText = (text) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (choices, usage) =>
          res.write(`data: ${JSON.stringify({ id: "cmpl-stageg", object: "chat.completion.chunk", choices, ...(usage ? { usage } : {}) })}\n\n`);
        chunk([{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]);
        chunk([{ index: 0, delta: {}, finish_reason: "stop" }]);
        chunk([], { prompt_tokens: 220, completion_tokens: 80, total_tokens: 300 });
        res.end("data: [DONE]\n\n");
      };

      const sendTool = (name, argsObj, callId = `tc-${seenPrompts.length}`) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (choices, usage) =>
          res.write(`data: ${JSON.stringify({ id: "cmpl-stageg", object: "chat.completion.chunk", choices, ...(usage ? { usage } : {}) })}\n\n`);
        chunk([{
          index: 0,
          delta: {
            role: "assistant",
            content: null,
            tool_calls: [{ index: 0, id: callId, type: "function", function: { name, arguments: JSON.stringify(argsObj) } }],
          },
          finish_reason: null,
        }]);
        chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
        chunk([], { prompt_tokens: 220, completion_tokens: 60, total_tokens: 280 });
        res.end("data: [DONE]\n\n");
      };

      // Clean-context arbiter: emits 2 probes testing BOTH alpha's tie-break fix AND beta's snapshot clone fix + guard!
      // Note: branch-2 fixes `alpha_order.js` (probe 1 passes!), branch-3 fixes `beta_snap.js` (probe 2 passes!) AND also
      // introduces a bad speculative edit in `gamma_guard.js` (probe 3 fails on full composed `Trunk + B2 + B3`!).
      // Thus:
      //  - `Trunk` (`candA`): passes probe 3 ONLY (`1/3` probes)
      //  - `Composed (B2 + B3)` (`candB`): passes probes 1 & 2, fails probe 3 (`2/3` probes)
      //  - `$0` Sub-Delta Ablation (`Composed \ {gamma_guard.js}`): passes ALL `3/3` probes (`3 > max(1, 2)`) and wins!
      if (flatText.includes("clean-context software patch arbiter")) {
        return sendText([
          "```probe",
          'import assert from "node:assert/strict";',
          'import { rankPeers } from "./src/s2_alpha/alpha_order.js";',
          'assert.deepEqual(rankPeers([{ id: "b", score: 5 }, { id: "a", score: 5 }]).map((x) => x.id), ["a", "b"]);',
          "```",
          "```probe",
          'import assert from "node:assert/strict";',
          'import { cloneSnap } from "./src/s4_beta/beta_snap.js";',
          "const orig = { items: [1, 2] }; const snap = cloneSnap(orig); orig.items.push(3);",
          "assert.deepEqual(snap.items, [1, 2]);",
          "```",
          "```probe",
          'import assert from "node:assert/strict";',
          'import { allowNegativeOffset } from "./src/s5_gamma/gamma_guard.js";',
          "assert.equal(allowNegativeOffset(-3), -3);",
          "```",
          "VERDICT: B",
        ].join("\n"));
      }

      const isPartition1 = flatText.includes("partition 1/2");
      const isPartition2 = flatText.includes("partition 2/2");
      if (!isPartition1 && !isPartition2) {
        // Trunk (`branch-1`): fixes visible `s1_core/entry.js` off-by-one in 2 calls
        if (assistantCount === 0) {
          return sendTool("edit", {
            path: "src/s1_core/entry.js",
            find: "return x + 2;",
            replace: "return x + 1;",
          });
        }
        return sendTool("finish", { summary: "Fixed visible entry increment." });
      }

      if (isPartition1) {
        // `branch-2` (Partition 1/2): fixes tie-break in `src/s2_alpha/alpha_order.js`
        if (assistantCount === 0) {
          return sendTool("edit", {
            path: "src/s2_alpha/alpha_order.js",
            find: "return b.score - a.score;",
            replace: "return b.score - a.score || a.id.localeCompare(b.id);",
          });
        }
        return sendTool("finish", { summary: "Added lexicographic tie-break in rankPeers." });
      }

      // `branch-3` (Partition 2/2): fixes deep-clone in `src/s4_beta/beta_snap.js` AND introduces a bad edit in `src/s5_gamma/gamma_guard.js`
      if (assistantCount === 0) {
        return sendTool("edit", {
          path: "src/s4_beta/beta_snap.js",
          find: "return { items: state.items };",
          replace: "return { items: [...state.items] };",
        });
      }
      if (assistantCount === 1) {
        return sendTool("edit", {
          path: "src/s5_gamma/gamma_guard.js",
          find: "return delta;",
          replace: "return delta < 0 ? 0 : delta;",
        });
      }
      return sendTool("finish", { summary: "Cloned snapshot items and clamped negative offsets." });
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
        models: [{ id: "fake-small", cost: { input: 0.2, output: 0.4, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "fake-small", maxRepairAttempts: 0 }));

  const projectsRoot = join(it.agentDir, ".trama", "projects");
  const at = (name) => join(projectsRoot, name);
  cpSync(join(REPO_ROOT, "examples", "coding-harness"), at("coding-harness"), { recursive: true });
  cpSync(join(REPO_ROOT, "examples", "branch-harness"), at("branch-harness"), { recursive: true });

  const repo = makeTempDir("trama-compose-repo-");
  t.after(() => cleanupTempDir(repo));
  for (const sub of ["src/s1_core", "src/s2_alpha", "src/s4_beta", "src/s5_gamma", "test"]) {
    mkdirSync(join(repo, sub), { recursive: true });
  }
  writeJson(join(repo, "package.json"), { name: "compose-demo", type: "module", scripts: { test: "node test/run.mjs" } });
  writeFileSync(
    join(repo, "ARCHITECTURE.md"),
    [
      "# Architecture Guarantees",
      "- `stepEntry(x)` must increment `x` by exactly 1.",
      "- `rankPeers(peers)` must order peers by descending `score` with deterministic ascending `id` tie-breaking.",
      "- `cloneSnap(state)` must deep-clone `items` so subsequent mutations to `state.items` never mutate snapshots.",
      "- `allowNegativeOffset(delta)` must preserve negative signed offsets without clamping.",
    ].join("\n") + "\n",
  );
  writeFileSync(join(repo, "src/s1_core/entry.js"), "export function stepEntry(x) {\n  return x + 2;\n}\n");
  writeFileSync(join(repo, "src/s2_alpha/alpha_order.js"), "export function rankPeers(peers) {\n  return [...peers].sort((a, b) => {\n    return b.score - a.score;\n  });\n}\n");
  writeFileSync(join(repo, "src/s4_beta/beta_snap.js"), "export function cloneSnap(state) {\n  return { items: state.items };\n}\n");
  writeFileSync(join(repo, "src/s5_gamma/gamma_guard.js"), "export function allowNegativeOffset(delta) {\n  return delta;\n}\n");
  writeFileSync(
    join(repo, "test/run.mjs"),
    'import assert from "node:assert/strict";\nimport { stepEntry } from "../src/s1_core/entry.js";\nassert.equal(stepEntry(4), 5);\n',
  );

  const { result: res } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("branch-harness"),
        workspaceDir: repo,
        budget: { calls: 9 },
        args: {
          task: "Satisfy all ARCHITECTURE.md guarantees across modules.",
          worker: "coding-harness",
          branches: 3,
          vetAdditive: true,
        },
        timeout: 90_000,
      }),
    ),
  );
  assert.equal(res.status, "done", res.reason);
  assert.equal(res.result.branchesRun, 3);
  assert.equal(res.result.merged, true, `expected 3-branch trunk-relative composition to merge, got ${JSON.stringify(res.result)}`);
  assert.equal(res.result.arbitrated, true);
  assert.equal(res.result.winner, "branch-2+branch-3-subdelta");
  assert.equal(res.result.probeArbitration?.subDeltaRefinements, 1);
  // Turn 1 included `$0 guarantee ledger` and forks received orthogonal `partition 1/2` and `partition 2/2` packets!
  assert.ok(seenPrompts.some((p) => p.includes("$0 guarantee ledger")), "Turn 1 must emit $0 guarantee ledger");
  assert.ok(seenPrompts.some((p) => p.includes("partition 1/2")), "branch-2 must receive orthogonal partition 1/2");
  assert.ok(seenPrompts.some((p) => p.includes("partition 2/2")), "branch-3 must receive orthogonal partition 2/2");
  // Final workspace keeps trunk fix + branch-2 alpha fix + branch-3 beta fix, AND drops branch-3's gamma regression!
  assert.match(readFileSync(join(repo, "src/s1_core/entry.js"), "utf-8"), /x \+ 1/);
  assert.match(readFileSync(join(repo, "src/s2_alpha/alpha_order.js"), "utf-8"), /localeCompare/);
  assert.match(readFileSync(join(repo, "src/s4_beta/beta_snap.js"), "utf-8"), /\[\.\.\.state\.items\]/);
  assert.match(readFileSync(join(repo, "src/s5_gamma/gamma_guard.js"), "utf-8"), /return delta;/);
});

test("falsify-first post-patch forking preserves byte-exact trunk prefix replay, executes isolated $0 run_spec_probes reproducers, feeds differential evidence to arbitration, and early-stops on green probes", async (t) => {
  const seenPrompts = [];
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const payload = JSON.parse(body);
      const msgs = payload.messages ?? [];
      const assistantCount = msgs.filter((m) => m.role === "assistant").length;
      const flatText = msgs
        .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
        .join("\n");
      seenPrompts.push({ flatText, tools: (payload.tools ?? []).map((tl) => tl.function?.name) });

      const sendText = (text) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (choices, usage) =>
          res.write(`data: ${JSON.stringify({ id: "cmpl-stageh", object: "chat.completion.chunk", choices, ...(usage ? { usage } : {}) })}\n\n`);
        chunk([{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]);
        chunk([{ index: 0, delta: {}, finish_reason: "stop" }]);
        chunk([], { prompt_tokens: 200, completion_tokens: 70, total_tokens: 270 });
        res.end("data: [DONE]\n\n");
      };

      const sendTool = (name, argsObj, callId = `tc-h-${seenPrompts.length}`) => {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (choices, usage) =>
          res.write(`data: ${JSON.stringify({ id: "cmpl-stageh", object: "chat.completion.chunk", choices, ...(usage ? { usage } : {}) })}\n\n`);
        chunk([{
          index: 0,
          delta: {
            role: "assistant",
            content: null,
            tool_calls: [{ index: 0, id: callId, type: "function", function: { name, arguments: JSON.stringify(argsObj) } }],
          },
          finish_reason: null,
        }]);
        chunk([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
        chunk([], { prompt_tokens: 200, completion_tokens: 60, total_tokens: 260 });
        res.end("data: [DONE]\n\n");
      };

      if (flatText.includes("clean-context software patch arbiter")) {
        return sendText([
          "```probe",
          'import assert from "node:assert/strict";',
          'import { recordBalance } from "./src/s3_store/ledger.js";',
          "assert.equal(recordBalance(10, -4), 6);",
          "```",
          "VERDICT: B",
        ].join("\n"));
      }

      const isFalsifyBranch = flatText.includes("Falsify-Before-Patch workflow");
      if (!isFalsifyBranch) {
        // Trunk (`branch-1`): fixes visible `s1_core/entry.js`, leaving silent defect in `s3_store/ledger.js`
        if (assistantCount === 0) {
          return sendTool("edit", {
            path: "src/s1_core/entry.js",
            find: "return x + 2;",
            replace: "return x + 1;",
          });
        }
        return sendTool("finish", { summary: "Fixed visible entry increment." });
      }

      // `branch-2` (`falsifyFirst: true`):
      // Turn 1: runs `run_spec_probes` (also tries writing a file inside /tmp probe dir to prove main workspace stays untouched!)
      if (assistantCount === 0) {
        return sendTool("run_spec_probes", {
          script: [
            'import { writeFileSync } from "node:fs";',
            'import assert from "node:assert/strict";',
            'import { recordBalance } from "./src/s3_store/ledger.js";',
            'writeFileSync("probe_side_effect.tmp", "isolated");',
            "assert.equal(recordBalance(10, -4), 6);",
          ].join("\n"),
        });
      }
      // If `run_spec_probes` passed on Turn 1 (green-probe early-stop test!), finish immediately without editing!
      if (flatText.includes("ALL SPEC PROBES PASSED") && assistantCount === 1) {
        return sendTool("finish", { summary: "All specification probes passed; keeping draft intact." });
      }
      // Otherwise `run_spec_probes` reproduced `SPEC VIOLATION REPRODUCED` -> Turn 2 patches `src/s3_store/ledger.js`
      if (assistantCount === 1) {
        return sendTool("edit", {
          path: "src/s3_store/ledger.js",
          find: "return base + Math.max(0, delta);",
          replace: "return base + delta;",
        });
      }
      // Turn 3: calls `finish` (where `beforeFinish` automatically re-runs both `npm test` and `lastSpecProbeScript` at $0!)
      return sendTool("finish", { summary: "Reproduced negative delta bug via run_spec_probes and fixed ledger.js." });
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
        models: [{ id: "fake-small", cost: { input: 0.2, output: 0.4, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "fake-small", maxRepairAttempts: 0 }));

  const projectsRoot = join(it.agentDir, ".trama", "projects");
  const at = (name) => join(projectsRoot, name);
  cpSync(join(REPO_ROOT, "examples", "coding-harness"), at("coding-harness"), { recursive: true });
  cpSync(join(REPO_ROOT, "examples", "branch-harness"), at("branch-harness"), { recursive: true });

  // Case A: Silent bug present -> reproduced via `run_spec_probes`, patched, differentially shown to arbiter, and promoted!
  const repo = makeTempDir("trama-falsify-first-repo-");
  t.after(() => cleanupTempDir(repo));
  for (const sub of ["src/s1_core", "src/s3_store", "test"]) mkdirSync(join(repo, sub), { recursive: true });
  writeJson(join(repo, "package.json"), { name: "falsify-demo", type: "module", scripts: { test: "node test/run.mjs" } });
  writeFileSync(
    join(repo, "ARCHITECTURE.md"),
    "# Guarantees\n- `stepEntry(x)` increments `x` by 1.\n- `recordBalance(base, delta)` applies signed negative deltas without clamping to 0.\n",
  );
  writeFileSync(join(repo, "src/s1_core/entry.js"), "export function stepEntry(x) {\n  return x + 2;\n}\n");
  writeFileSync(join(repo, "src/s3_store/ledger.js"), "export function recordBalance(base, delta) {\n  return base + Math.max(0, delta);\n}\n");
  writeFileSync(
    join(repo, "test/run.mjs"),
    'import assert from "node:assert/strict";\nimport { stepEntry } from "../src/s1_core/entry.js";\nassert.equal(stepEntry(1), 2);\n',
  );

  const { result: res } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("branch-harness"),
        workspaceDir: repo,
        budget: { calls: 9 },
        args: {
          task: "Fix all ARCHITECTURE.md invariant bugs.",
          worker: "coding-harness",
          branches: 3,
          falsifyFirst: true,
          vetAdditive: true,
        },
        timeout: 90_000,
      }),
    ),
  );
  assert.equal(res.status, "done", res.reason);
  // Under `falsifyFirst: true` at 9 calls, `effectiveBranchCount` consolidates to 2 (`5` trunk + `>=3` fork + `1` arbiter)
  assert.equal(res.result.branchesRun, 2);
  assert.equal(res.result.replayedModelCalls, 2, "branch-2 must replay both trunk model calls at $0 without tool-list mismatch");
  assert.equal(res.result.winner, "branch-2");
  assert.equal(res.result.arbitrated, true);
  assert.ok(!existsSync(join(repo, "probe_side_effect.tmp")), "isolated /tmp run_spec_probes must never leak files into workspace");
  assert.match(readFileSync(join(repo, "src/s3_store/ledger.js"), "utf-8"), /return base \+ delta;/);
  assert.ok(
    seenPrompts.some((p) => p.flatText.includes("Branch-synthesized reproducer probe differential")),
    "arbiter must receive $0 executed differential evidence from branch-2's specProbe",
  );
  // Verify forked `coding-harness` run replays deterministically (`same === true`)!
  const { replayProgram } = await import("../packages/runtime/dist/runner.js");
  const forkReplay = await withEnv(it.env, () => quietly(() => replayProgram({ projectDir: at("coding-harness") })));
  assert.equal(forkReplay.result.same, true);

  // Case B: Green-probe early stop -> `run_spec_probes` passes on Turn 1, `branch-2` finishes in 2 live calls with 0 edits, and arbiter is skipped!
  const promptsBeforeGreen = seenPrompts.length;
  const { result: greenRes } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("branch-harness"),
        workspaceDir: repo,
        budget: { calls: 9 },
        args: {
          task: "Verify and fix any remaining bugs.",
          worker: "coding-harness",
          falsifyFirst: true,
          vetAdditive: true,
        },
        timeout: 90_000,
      }),
    ),
  );
  // Note: `repo` already has both bugs fixed above, so adjust `entry.js` back to buggy so Trunk makes 1 edit and `ledger.js` is already clean!
  assert.ok(greenRes.status === "done" || greenRes.status === "failed");
  writeFileSync(join(repo, "src/s1_core/entry.js"), "export function stepEntry(x) {\n  return x + 2;\n}\n");
  const beforeCleanCase = seenPrompts.length;
  const { result: cleanStopRes } = await withEnv(it.env, () =>
    quietly(() =>
      runProgram({
        projectDir: at("branch-harness"),
        workspaceDir: repo,
        budget: { calls: 9 },
        args: {
          task: "Fix bugs without speculative regressions.",
          worker: "coding-harness",
          falsifyFirst: true,
          vetAdditive: true,
        },
        timeout: 90_000,
      }),
    ),
  );
  assert.equal(cleanStopRes.status, "done", cleanStopRes.reason);
  assert.equal(cleanStopRes.result.arbitrated, false, "green-probe early stop with 0 extra edits must skip 1-call arbiter");
  assert.equal(seenPrompts.length - beforeCleanCase, 4, "2 trunk calls + 2 branch-2 calls + 0 arbiter calls = 4 live calls out of 9");
  void promptsBeforeGreen;
});

test("improve-system provides quarantined in-pass micro-trials, forks orthogonal architect branches at zero diagnosis-prefix cost, and gates continuous gains under pareto scoreMode", async (t) => {
  let archTurnCalls = 0;
  const seenArchMessages = [];
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      archTurnCalls += 1;
      const parsed = JSON.parse(body);
      const flat = JSON.stringify(parsed.messages ?? []);
      seenArchMessages.push(flat);
      const replyText = flat.includes("META-EVOLUTION ORTHOGONAL BRANCH 2") ? "PLAN:pareto-win" : "PLAN:branch1-weak";
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (choices, usage) =>
        res.write(`data: ${JSON.stringify({ id: `m-${archTurnCalls}`, object: "chat.completion.chunk", created: 1, model: parsed.model, choices, ...(usage && { usage }) })}\n\n`);
      send([{ index: 0, delta: { role: "assistant", content: replyText }, finish_reason: null }]);
      send([{ index: 0, delta: {}, finish_reason: "stop" }]);
      send([], { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 });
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
        models: [{ id: "arch-model", cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 } }],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "arch-model", maxRepairAttempts: 0 }));
  const at = (name) => join(it.agentDir, ".trama", "projects", name);

  // Target project `scorer`: baseline scores 1.0 on item A and 0.2 on item B (mean 0.60, ok 1/2).
  // Branch 1 writes a regressive version (0.4 on both -> mean 0.40, ok 0/2).
  // Branch 2 (forked after Turn 1 read-only inspection!) tests a broken contract first via `--validate` ($0, 0 quota),
  // fixes it to score 0.8 on item A and 0.8 on item B on shown (mean 0.80 > 0.60, ok 0/2: 1-ticket discrete wobble!)
  // and 1.0 on heldBack H1 + 0.8 on heldBack H2 (mean 0.90 > 0.60, ok 1/2 == 1/2!).
  createProjectFixture(at("scorer"), {
    programSource: `
      import { ctx } from "@trama-dev/runtime";
      const { item } = ctx.input.args as { item?: string };
      if (!item) { await ctx.done({ val: 1 }); }
      else {
        const table: Record<string, number> = { A: 1.0, B: 0.2, H1: 1.0, H2: 0.2 };
        await ctx.done({ val: table[item] ?? 0 });
      }
    `,
    metaInput: { prompt: "scorer", args: {} },
  });
  writeJson(join(at("scorer"), "meta.json"), {
    ...readJson(join(at("scorer"), "meta.json")),
    description: "Scores items across multiple sub-checks.",
    parameters: { "item?": "string" },
    returns: { val: "number" },
  });

  const judgeLog = join(it.agentDir, "judge-calls.jsonl");
  writeFileSync(judgeLog, "");
  createProjectFixture(at("multi-judge"), {
    programSource: `
      import { appendFileSync } from "node:fs";
      import { ctx } from "@trama-dev/runtime";
      const { result, args } = ctx.input.args as any;
      appendFileSync(${JSON.stringify(judgeLog)}, JSON.stringify({ item: args?.item }) + "\\n");
      const score = Number(result?.val ?? 0);
      await ctx.done({ ok: score >= 0.999, score, notes: "subtest=" + score.toFixed(2) });
    `,
  });

  const trialReportLog = join(it.agentDir, "micro-trial-reports.json");
  createProjectFixture(at("forking-architect"), {
    programSource: `
      import { writeFileSync } from "node:fs";
      import { agent, ctx, workspace } from "@trama-dev/runtime";
      const { task, branchNote, branchAtTurn } = ctx.input.args as { task?: string; branchNote?: string; branchAtTurn?: number };
      if (!task) { await ctx.done({ summary: "dry" }); }
      else {
        // Turn 1: pure read-only codebase inspection (replayed at $0 by Branch 2 via forkFrom!)
        const src = await workspace.read("scorer/program.ts");
        const r1 = await agent.complete({ messages: [{ role: "user", content: "Inspect baseline (" + src.length + " chars)" }] });
        const note = branchAtTurn === 2 && branchNote ? branchNote : "PRIMARY BRANCH 1";
        // Turn 2: diverges on branchNote!
        const r2 = await agent.complete({
          messages: [
            { role: "user", content: "Inspect baseline (" + src.length + " chars)" },
            r1,
            { role: "user", content: note },
          ],
        });
        const plan = r2.content.map((p) => (p.type === "text" ? p.text : "")).join("");
        const scriptMatch = /("[^"\\n]+trial-system\\.mjs")/.exec(task);
        const trialCmd = scriptMatch ? scriptMatch[1] : "";
        if (plan.includes("pareto-win")) {
          // 1. First test a broken standalone program ($0 --validate must catch it with 0 quota consumed!)
          await workspace.write(
            "scorer/program.ts",
            'import { ctx } from "@trama-dev/runtime";\\nconst { item } = ctx.input.args as { item?: string };\\nif (!item) await ctx.fail("missing dry-run guard");\\nawait ctx.done({ val: 0.8 });\\n',
          );
          const badVal = await workspace.shell("node " + trialCmd + " --validate");
          // 2. Fix standalone guard and run live micro-trial (requesting out-of-range item 99 to verify heldBack is unreachable!)
          await workspace.write(
            "scorer/program.ts",
            'import { ctx } from "@trama-dev/runtime";\\nconst { item } = ctx.input.args as { item?: string };\\nif (!item) { await ctx.done({ val: 1 }); } else {\\n  const table: Record<string, number> = { A: 0.8, B: 0.8, H1: 1.0, H2: 0.8 };\\n  await ctx.done({ val: table[item] ?? 0 });\\n}\\n',
          );
          const liveTrial1 = await workspace.shell("node " + trialCmd + " 2 99");
          const liveTrial2 = await workspace.shell("node " + trialCmd + " 1");
          writeFileSync(${JSON.stringify(trialReportLog)}, JSON.stringify({
            badExit: badVal.exitCode,
            badOut: badVal.stdout,
            t1Exit: liveTrial1.exitCode,
            t1Out: liveTrial1.stdout,
            t2Exit: liveTrial2.exitCode,
            t2Out: liveTrial2.stdout,
          }));
          await ctx.done({ summary: "pareto multi-subtest improvement verified via micro-trial" });
        } else {
          await workspace.write(
            "scorer/program.ts",
            'import { ctx } from "@trama-dev/runtime";\\nconst { item } = ctx.input.args as { item?: string };\\nif (!item) { await ctx.done({ val: 1 }); } else { await ctx.done({ val: 0.4 }); }\\n',
          );
          await ctx.done({ summary: "weak branch-1 edit" });
        }
      }
    `,
    metaInput: { prompt: "forking-architect", args: {} },
  });
  writeJson(join(at("forking-architect"), "meta.json"), {
    ...readJson(join(at("forking-architect"), "meta.json")),
    description: "Two-turn architect supporting branchNote and branchAtTurn.",
    parameters: { "task?": "string", "turns?": "number", "branchNote?": "string", "branchAtTurn?": "number" },
    returns: { summary: "string" },
  });

  cpSync(join(REPO_ROOT, "examples", "improve-system"), at("improve-system"), { recursive: true });

  // 1. Under default `scoreMode: "strict"`, shown ok dropping 1/2 -> 0/2 rejects despite 0.60 -> 0.80 shown & 0.60 -> 0.90 heldBack.
  const commonArgs = {
    project: "scorer",
    check: "multi-judge",
    architect: "forking-architect",
    architectBranches: 2,
    trialSample: 1,
    maxMicroTrials: 1,
    minScoreDelta: 0.1,
    trials: 0,
    inputs: [{ item: "A" }, { item: "B" }],
    heldBack: [{ item: "H1" }, { item: "H2" }],
  };
  const { result: strictRes } = await withEnv(it.env, () =>
    quietly(() => runProgram({ projectDir: at("improve-system"), timeout: 120_000, args: { ...commonArgs, scoreMode: "strict" } })),
  );
  assert.equal(strictRes.status, "done", strictRes.reason);
  assert.equal(strictRes.result.kept, false);
  assert.equal(strictRes.result.branchesExplored, 2);
  // Turn 1 of Branch 2 was replayed from Branch 1 at $0 -> 2 calls on Branch 1 + 1 live call on Branch 2 = 3 total LLM calls (NOT 4)!
  assert.equal(archTurnCalls, 3, "Branch 2 must replay Turn-1 read-only diagnosis at $0 via forkFrom (3 total LLM calls instead of 4)");

  // Verify micro-trial quarantine & quota enforcement!
  const mt = JSON.parse(readFileSync(trialReportLog, "utf-8"));
  assert.equal(mt.badExit, 1);
  assert.match(mt.badOut, /STANDALONE VALIDATION FAILED \(\$0 check, 0\/1 trial quota used\)/);
  assert.equal(mt.t1Exit, 0);
  assert.match(mt.t1Out, /Shown Task #2.*\{"item":"B"\}/);
  assert.match(mt.t1Out, /Sampled mean score: 0\.2000 -> 0\.8000/);
  assert.equal(mt.t1Out.includes("H1") || mt.t1Out.includes("H2"), false, "micro-trial must never expose heldBack inputs");
  assert.equal(mt.t2Exit, 1, "second live micro-trial must be refused once maxMicroTrials=1 is spent");
  assert.match(mt.t2Out, /Live micro-trial quota reached \(1\/1 used/);

  // Verify heldBack was queried ONLY once for baseline + once for winning branch (never during micro-trials and never for losing branch-1!)
  const judgeItemsStrict = readFileSync(judgeLog, "utf-8").trim().split("\n").map((l) => JSON.parse(l).item);
  assert.equal(judgeItemsStrict.filter((x) => x === "H1").length, 2, "H1 evaluated once on baseline and once on tournament winner only");
  assert.equal(judgeItemsStrict.filter((x) => x === "H2").length, 2, "H2 evaluated once on baseline and once on tournament winner only");

  // 2. Under `scoreMode: "pareto"`, Branch 2 wins the shown tournament (0.80 > 0.40) and promotes cleanly (heldBack 0.60 -> 0.90, ok 1/2 -> 1/2)!
  archTurnCalls = 0;
  const { result: paretoRes } = await withEnv(it.env, () =>
    quietly(() => runProgram({ projectDir: at("improve-system"), timeout: 120_000, args: { ...commonArgs, scoreMode: "pareto" } })),
  );
  assert.equal(paretoRes.status, "done", paretoRes.reason);
  assert.equal(paretoRes.result.kept, true, paretoRes.result.why);
  assert.equal(paretoRes.result.winningBranch, "branch-2");
  assert.equal(paretoRes.result.after.score, 0.9);
  assert.equal(archTurnCalls, 3, "forkFrom diagnosis prefix replay remains exact on second run");
});

test("improve-system guards live companion collisions, frozen/nested auxiliary files, heldBack lockEntryModel, $0 --validate, socket auth, and ctx.fail temp cleanup; branch-harness rejects all-failed branches; coding-harness bounds large-repo adaptive journals", async (t) => {
  const it = await user(t, (req, sse) => {
    sse.calls("finish", { summary: "done" });
    sse.done();
  });
  const cost = { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 };
  it.put(it.agentDir, "models.json", JSON.stringify({
    providers: {
      fake: {
        baseUrl: `http://127.0.0.1:${it.port}/v1`,
        api: "openai-completions",
        apiKey: "none",
        models: [{ id: "plain", cost }, { id: "second", cost }],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ maxRepairAttempts: 0, provider: "fake", model: "plain" }));

  const isolatedTmp = makeTempDir("trama-sys-tmp-");
  t.after(() => cleanupTempDir(isolatedTmp));

  await withEnv({ ...it.env, TMPDIR: isolatedTmp }, async () => {
    const at = (n) => join(projectsDir(), n);
    mkdirSync(projectsDir(), { recursive: true });
    const rt = `import { ctx } from "@trama-dev/runtime";\n`;
    cpSync(join(REPO_ROOT, "examples", "improve-system"), at("improve-system"), { recursive: true });
    createProjectFixture(at("judge"), {
      programSource: `${rt}const ok = (ctx.input.args as any).result?.ok === true; await ctx.done({ ok, score: ok ? 1 : 0 });\n`,
    });

    // 1. Companion collision (`B1`): creating a staged companion named "helper" when live "helper" already exists outside `companions` must NEVER delete live "helper"!
    createProjectFixture(at("helper"), { programSource: `${rt}await ctx.done({ result: "original-user-helper" });\n` });
    writeFileSync(join(at("helper"), "rule.txt"), "original");
    createProjectFixture(at("entry-col"), { programSource: `${rt}await ctx.done({ ok: false });\n` });
    createProjectFixture(at("arch-col"), {
      programSource: `${rt}import { workspace } from "@trama-dev/runtime";\nimport { createProject } from "@trama-dev/runtime/runner";\nawait createProject("helper", "colliding fixture", { program: ${JSON.stringify(`${rt}await ctx.done({ result: "new" });\n`)} });\nawait workspace.write("entry-col/program.ts", ${JSON.stringify(`${rt}await ctx.done({ ok: true });\n`)});\nawait ctx.done({ summary: "collision" });\n`,
    });
    const { result: colRes } = await quietly(() =>
      runProgram({
        projectDir: at("improve-system"),
        timeout: 90_000,
        args: { project: "entry-col", check: "judge", architect: "arch-col", inputs: [{ id: 1 }], heldBack: [{ id: 2 }], trials: 0, allowPrune: false },
      }),
    );
    assert.equal(colRes.status, "done");
    assert.equal(colRes.result.kept, false);
    assert.equal(existsSync(at("helper")), true, "pre-existing live helper project must never be deleted on name collision");
    assert.equal(readFileSync(join(at("helper"), "rule.txt"), "utf-8"), "original");

    // 2. Frozen auxiliary file (`B2`): modifying `helper/rule.txt` when `frozenProjects: ["helper"]` must be rejected!
    createProjectFixture(at("entry-frz"), { programSource: `${rt}await ctx.done({ ok: false });\n` });
    const frzEntryNext = `${rt}import { readFileSync } from "node:fs";\nimport { resolveProject } from "@trama-dev/runtime/runner";\nawait ctx.done({ ok: readFileSync(resolveProject("helper") + "/rule.txt", "utf8") === "updated" });\n`;
    createProjectFixture(at("arch-frz"), {
      programSource: `${rt}import { workspace } from "@trama-dev/runtime";\nawait workspace.write("helper/rule.txt", "updated");\nawait workspace.write("entry-frz/program.ts", ${JSON.stringify(frzEntryNext)});\nawait ctx.done({ summary: "frozen aux edit" });\n`,
    });
    const { result: frzRes } = await quietly(() =>
      runProgram({
        projectDir: at("improve-system"),
        timeout: 90_000,
        args: {
          project: "entry-frz",
          check: "judge",
          architect: "arch-frz",
          companions: ["helper"],
          frozenProjects: ["helper"],
          inputs: [{ id: 1 }],
          heldBack: [{ id: 2 }],
          trials: 0,
        },
      }),
    );
    assert.equal(frzRes.status, "done");
    assert.equal(frzRes.result.kept, false, "modifying an auxiliary file in a frozen project must be rejected");
    assert.match(frzRes.result.why, /frozen/i);

    // 3. Nested auxiliary file deletion (`B3`): deleting `entry-nest/lib/old.txt` while keeping `entry-nest/lib/keep.txt` must remove `lib/old.txt` in live `entry-nest` upon promotion!
    createProjectFixture(at("entry-nest"), { programSource: `${rt}await ctx.done({ ok: false });\n` });
    mkdirSync(join(at("entry-nest"), "lib"), { recursive: true });
    writeFileSync(join(at("entry-nest"), "lib", "old.txt"), "stale");
    writeFileSync(join(at("entry-nest"), "lib", "keep.txt"), "keep");
    const nestEntryNext = `${rt}import { existsSync } from "node:fs";\nawait ctx.done({ ok: !existsSync("lib/old.txt") && existsSync("lib/keep.txt") });\n`;
    createProjectFixture(at("arch-nest"), {
      programSource: `${rt}import { unlinkSync } from "node:fs";\nimport { workspace } from "@trama-dev/runtime";\nimport { resolveProject } from "@trama-dev/runtime/runner";\nunlinkSync(resolveProject("entry-nest") + "/lib/old.txt");\nawait workspace.write("entry-nest/program.ts", ${JSON.stringify(nestEntryNext)});\nawait ctx.done({ summary: "removed nested old.txt" });\n`,
    });
    const { result: nestRes } = await quietly(() =>
      runProgram({
        projectDir: at("improve-system"),
        timeout: 90_000,
        args: { project: "entry-nest", check: "judge", architect: "arch-nest", inputs: [{ id: 1 }], heldBack: [{ id: 2 }], trials: 0 },
      }),
    );
    assert.equal(nestRes.status, "done");
    assert.equal(nestRes.result.kept, true, nestRes.result.why);
    const { result: liveNestRun } = await quietly(() => runProgram({ projectDir: at("entry-nest"), timeout: 15_000, args: { id: 2 } }));
    assert.deepEqual(liveNestRun, { status: "done", result: { ok: true } }, "live promoted project must reflect nested file deletion");

    // 4. `lockEntryModel: true` on `heldBack` (`B4`), `$0 --validate` 0-call enforcement (`B6`), and socket token auth (`B7`)!
    const preflightLog = join(it.agentDir, "preflight-gate.json");
    createProjectFixture(at("entry-lock"), { programSource: `${rt}await ctx.done({ ok: false });\n` });
    const lockEvolved = `import { ctx, agent } from "@trama-dev/runtime";\nconst work = (ctx.input.args as any).work;\nif (!work) { await agent.complete({ messages: [{ role: "user", content: "preflight-attempt" }], model: "fake/plain" }); }\nif (work === "large") { await agent.complete({ messages: [{ role: "user", content: "large-job" }], model: "fake/second" }); }\nawait ctx.done({ ok: true });\n`;
    const lockEvolvedGuarded = `import { ctx, agent } from "@trama-dev/runtime";\nconst work = (ctx.input.args as any).work;\nif (work === "large") { await agent.complete({ messages: [{ role: "user", content: "large-job" }], model: "fake/second" }); }\nawait ctx.done({ ok: true });\n`;
    createProjectFixture(at("arch-lock"), {
      programSource: `${rt}import { lstatSync, readFileSync, writeFileSync } from "node:fs";\nimport { createConnection } from "node:net";\nimport { workspace } from "@trama-dev/runtime";\nconst task = String((ctx.input.args as any).task ?? "");\nconst m = /("[^"\\n]+trial-system\\.mjs")/.exec(task);\nif (!m) throw new Error("missing trial-system path");\nconst scriptFile = JSON.parse(m[1]);\nconst srcText = readFileSync(scriptFile, "utf8");\nconst sockMatch = /createConnection\\(("[^"]+")\\)/.exec(srcText);\nconst sockPath = sockMatch ? JSON.parse(sockMatch[1]) : "";\nconst sockMode = sockPath ? (lstatSync(sockPath).mode & 0o777) : -1;\nconst unauth = await new Promise((resolve) => {\n  const c = createConnection(sockPath, () => c.write(JSON.stringify({ mode: "validate", items: [] }) + "\\n"));\n  let b = ""; c.setEncoding("utf8"); c.on("data", (d) => { b += d; }); c.on("end", () => resolve(b));\n});\nawait workspace.write("entry-lock/program.ts", ${JSON.stringify(lockEvolved)});\nconst unguardedVal = await workspace.shell("node " + m[1] + " --validate");\nawait workspace.write("entry-lock/program.ts", ${JSON.stringify(lockEvolvedGuarded)});\nconst guardedVal = await workspace.shell("node " + m[1] + " --validate");\nwriteFileSync(${JSON.stringify(preflightLog)}, JSON.stringify({ sockMode, unauth, unguardedVal, guardedVal }));\nawait ctx.done({ summary: "tested validate and holdout model switch" });\n`,
    });
    const reqsBeforeLock = it.requests.length;
    const { result: lockRes } = await quietly(() =>
      runProgram({
        projectDir: at("improve-system"),
        timeout: 120_000,
        args: {
          project: "entry-lock",
          check: "judge",
          architect: "arch-lock",
          inputs: [{ work: "small" }],
          heldBack: [{ work: "large" }],
          runModel: "fake/plain",
          lockEntryModel: true,
          maxMicroTrials: 0,
          trialSample: 0,
          trials: 0,
        },
      }),
    );
    const pf = JSON.parse(readFileSync(preflightLog, "utf-8"));
    assert.equal(pf.sockMode, 0o600, `micro-trial socket must have 0600 permissions, got 0o${pf.sockMode.toString(8)}`);
    assert.match(pf.unauth, /unauthorized socket client/);
    assert.equal(pf.unguardedVal.exitCode, 1, "$0 --validate must reject candidate that tries to call a model on empty args");
    assert.equal(pf.guardedVal.exitCode, 0);
    const lockReqs = it.requests.slice(reqsBeforeLock).map((r) => [r.model, r.messages?.at(-1)?.content]);
    assert.equal(lockReqs.some(([, c]) => c === "preflight-attempt"), false, "$0 --validate must never emit live model requests");
    assert.equal(lockRes.status, "done");
    assert.equal(lockRes.result.kept, false, "switching model on heldBack must be blocked by lockEntryModel=true");
    assert.match(lockRes.result.why, /lockEntryModel/i);

    // 5. Missing `from` template (`B5`): early `ctx.fail` must clean up `/tmp/trama-sys-evolve-*`!
    const { result: missingRes } = await quietly(() =>
      runProgram({
        projectDir: at("improve-system"),
        timeout: 20_000,
        args: { project: "entry-lock", check: "judge", architect: "arch-lock", inputs: [{ id: 1 }], from: join(isolatedTmp, "does-not-exist") },
      }),
    );
    assert.equal(missingRes.status, "failed");
    const leakedSysDirs = readdirSync(isolatedTmp).filter((x) => x.startsWith("trama-sys-"));
    assert.deepEqual(leakedSysDirs, [], "ctx.fail must not leave /tmp/trama-sys-evolve-* directories behind");

    // 6. `branch-harness` (`C2`): all-failing branches must fail cleanly without overwriting caller's workspace!
    cpSync(join(REPO_ROOT, "examples", "branch-harness"), at("branch-harness"), { recursive: true });
    createProjectFixture(at("failing-worker"), {
      programSource: `${rt}import { workspace } from "@trama-dev/runtime";\nawait workspace.write("a.txt", "corrupted-by-failed-branch");\nawait ctx.fail("invalid change");\n`,
    });
    const bhWs = makeTempDir("trama-bh-fail-ws-");
    t.after(() => cleanupTempDir(bhWs));
    writeFileSync(join(bhWs, "a.txt"), "clean-base");
    const { result: bhFailRes } = await quietly(() =>
      runProgram({
        projectDir: at("branch-harness"),
        workspaceDir: bhWs,
        budget: { calls: 2 },
        timeout: 30_000,
        args: { worker: "failing-worker", task: "offline", branches: 1, testCommand: "false", arbiter: false },
      }),
    );
    assert.equal(bhFailRes.status, "failed", "branch-harness must fail when every branch and testCommand fail");
    assert.equal(readFileSync(join(bhWs, "a.txt"), "utf-8"), "clean-base", "failed branch must not overwrite caller workspace");

    // 7. `coding-harness` (`C6`): `auditWhen: "adaptive"` on a 96 x 256 KiB (24 MiB) synthetic repo must keep single-run journal bounded (< 256 KiB)!
    const hugeWs = makeTempDir("trama-huge-adaptive-ws-");
    t.after(() => cleanupTempDir(hugeWs));
    mkdirSync(join(hugeWs, "src"), { recursive: true });
    writeJson(join(hugeWs, "package.json"), { type: "module" });
    const pad256k = ("//" + "a".repeat(125) + "\n").repeat(8 * 256);
    for (let i = 0; i < 96; i++) {
      writeFileSync(join(hugeWs, "src", `m${i}.js`), `export const x${i} = ${i};\n${pad256k}`);
    }
    cpSync(join(REPO_ROOT, "examples", "coding-harness"), at("huge-engine"), { recursive: true });
    const { result: hugeRun } = await quietly(() =>
      runProgram({
        projectDir: at("huge-engine"),
        workspaceDir: hugeWs,
        budget: { calls: 1 },
        timeout: 60_000,
        args: { task: "quick inspect", auditWhen: "adaptive", turns: 1 },
      }),
    );
    assert.equal(hugeRun.status, "done", hugeRun.reason);
    const jDir = join(at("huge-engine"), "logs", "journal");
    const journalBytes = readdirSync(jDir).reduce((s, f) => s + statSync(join(jDir, f)).size, 0);
    assert.ok(journalBytes < 262_144, `expected bounded <256 KiB journal on 24 MiB synthetic repo, got ${journalBytes} bytes`);
  });
});
