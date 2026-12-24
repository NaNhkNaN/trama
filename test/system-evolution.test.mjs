// Regression & integration tests for scoped project namespaces (`RunOptions.projectsDir` / `--projects-dir`)
// and multi-project atomic co-evolution (`examples/improve-system`):
//   1. `projectsDir` isolates `resolveProject`, `describeProjects`, `createProject`, shell `TRAMA_RUNNER`, and nested runs
//      while keeping `.trama/config.json` from the runner and preventing staged projects from shadowing external `checkWith` judges.
//   2. `examples/improve-system` discards multi-project edits with zero live residue when `heldBack` rejects, and atomically
//      promotes newly minted companion projects + updated entry projects & `meta.json` wiring when `heldBack` improves.

import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deleteProject, describeProject, describeProjects, projectsDir, readHistory, replayProgram, runProgram } from "../packages/runtime/dist/index.js";
import { user } from "./pi-user.mjs";
import {
  REPO_ROOT, captureConsole, cleanupTempDir, createProjectFixture, makeTempDir, readJson, withEnv, writeJson,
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
