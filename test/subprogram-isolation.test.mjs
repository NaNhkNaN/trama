// Regression & integration tests for subprogram isolation, model overrides, and parent budget reserves:
//   1. Permission-layered `ctx.making` & `programs: "use" | "make"` + lifecycle `auditWith` hook isolation
//   2. Asymmetric sub-program model routing (`RunOptions.model` & child `meta.json` model precedence)
//   3. Parent-child run budget decoupling (`ProjectMeta.budget`, `tighterBudget`, `RunOptions.reserve`, `setForProject` budget.*)
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createMeter, tighterBudget } from "../packages/runtime/dist/budget.js";
import { projectsDir, readHistory, runProgram, setForProject } from "../packages/runtime/dist/index.js";
import { user } from "./pi-user.mjs";
import {
  REPO_ROOT, captureConsole, cleanupTempDir, createProjectFixture, makeTempDir, readJson, withEnv, writeJson,
} from "./helpers.mjs";

const EXAMPLE = join(REPO_ROOT, "examples", "coding-harness");

test("tighterBudget and createMeter(..., reserve) stop a child run before dipping into the parent's reserved closing allowance", () => {
  assert.deepEqual(tighterBudget({ calls: 10, cost: 0.5 }, { calls: 6, tokens: 5000 }), { calls: 6, cost: 0.5, tokens: 5000 });
  assert.equal(tighterBudget(undefined, undefined), undefined);

  // Parent has 6 calls total; child reserves 2 calls for parent -> child can make at most 4 calls!
  const parent = createMeter({ calls: 6, cost: 1.0 });
  parent.admit().close(); // parent uses call 1
  const child = createMeter({ calls: 10 }, parent, { calls: 2, cost: 0.25 });

  // Child uses calls 2, 3, 4 -> total parent calls = 4 (still 2 left for parent!)
  for (let i = 0; i < 3; i++) {
    const c = child.admit();
    c.sofar({ input: 100, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.1 });
    c.close();
  }
  assert.equal(parent.counted().calls, 4);

  // Child's 4th attempt would take parent to 5/6 (leaving only 1 < 2 reserved!) -> refused for child!
  assert.match(child.spent() ?? "", /2 reserved for the run that asked for this one/);
  assert.throws(() => child.admit(), /2 reserved for the run that asked for this one/);

  // Meanwhile, parent itself STILL has its 2 reserved calls available!
  assert.equal(parent.spent(), undefined);
  parent.admit().close(); // call 5
  parent.admit().close(); // call 6
  assert.throws(() => parent.admit(), /6 of 6 calls/);
});

test("ctx.making reflects run capability, ProjectMeta.budget & setForProject enforce standing child caps, and RunOptions.reserve protects the parent run", async (t) => {
  const seenModels = [];
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const request = JSON.parse(body);
      seenModels.push(request.model);
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (choices, usage) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: request.model, choices, ...(usage && { usage }) })}\n\n`);
      send([{ index: 0, delta: { role: "assistant", content: `served-by:${request.model}` }, finish_reason: null }]);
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
          { id: "fast-worker", cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 } },
          { id: "strong-reviewer", cost: { input: 2, output: 4, cacheRead: 0, cacheWrite: 0 } },
          { id: "override-model", cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } },
        ],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "fast-worker", maxRepairAttempts: 0 }));

  const at = (name) => join(it.agentDir, ".trama", "projects", name);

  // Child sub-program pinned in meta.json to `strong-reviewer` and a standing budget of 2 calls via setForProject
  createProjectFixture(at("reviewer"), {
    programSource: `
      import { ctx, agent } from "@trama-dev/runtime";
      const replies = [];
      for (let i = 0; i < 5; i++) {
        try {
          replies.push(await agent.complete({ messages: [{ role: "user", content: "check " + i }] }).then(r => r.content[0]?.type === "text" ? r.content[0].text : ""));
        } catch (err) {
          replies.push("STOP:" + (err as Error).message);
          break;
        }
      }
      await ctx.done({ making: ctx.making, replies });
    `,
  });
  writeJson(join(at("reviewer"), "meta.json"), {
    ...readJson(join(at("reviewer"), "meta.json")),
    provider: "fake",
    model: "strong-reviewer",
  });
  await withEnv(it.env, async () => {
    setForProject("reviewer", "budget.calls", "2");
  });
  assert.deepEqual(readJson(join(at("reviewer"), "meta.json")).budget, { calls: 2 });

  // Coordinator runs on default `fast-worker`, checks its own ctx.making, calls `reviewer` (uses meta.json `strong-reviewer` & 2-call cap),
  // then calls `reviewer` with explicit `model: "fake/override-model"` and `reserve: { calls: 1 }` under a 5-call parent budget,
  // and still has its final reserved 1 call to finish!
  createProjectFixture(at("coord"), {
    programSource: `
      import { ctx, agent } from "@trama-dev/runtime";
      import { resolveProject, runProgram } from "@trama-dev/runtime/runner";
      const own1 = await agent.complete({ messages: [{ role: "user", content: "step 1" }] });
      const rev1 = await runProgram({ projectDir: resolveProject("reviewer"), making: false });
      const rev2 = await runProgram({ projectDir: resolveProject("reviewer"), model: "fake/override-model", budget: { calls: 5 }, reserve: { calls: 1 } });
      const closing = await agent.complete({ messages: [{ role: "user", content: "final synthesis" }] });
      await ctx.done({
        coordMaking: ctx.making,
        own1: own1.content[0]?.type === "text" ? own1.content[0].text : "",
        rev1: rev1.result,
        rev2: rev2.result,
        closing: closing.content[0]?.type === "text" ? closing.content[0].text : "",
      });
    `,
  });

  // Parent budget = 5 calls:
  // 1 (own1 on fast-worker) + 2 (rev1 capped at 2 by reviewer/meta.json on strong-reviewer -> total 3)
  // + 1 (rev2 stopped after 1 call on override-model because reserve: { calls: 1 } keeps call #5 for coord!)
  // + 1 (closing on fast-worker -> call #5!) = 5 calls!
  const out = await withEnv(it.env, () =>
    runProgram({ projectDir: at("coord"), budget: { calls: 5 }, timeout: 60_000 })
  );
  assert.equal(out.status, "done", out.reason);
  assert.equal(out.result.coordMaking, true);
  assert.equal(out.result.own1, "served-by:fast-worker");
  assert.equal(out.result.rev1.making, false);
  assert.deepEqual(out.result.rev1.replies.slice(0, 2), ["served-by:strong-reviewer", "served-by:strong-reviewer"]);
  assert.match(out.result.rev1.replies[2], /^STOP:.*The budget is spent: 2 of 2 calls/);
  assert.equal(out.result.rev2.replies[0], "served-by:override-model");
  assert.match(out.result.rev2.replies[1], /^STOP:.*The budget of a run this one is part of is spent: 4 of 5 calls.*1 reserved/);
  assert.equal(out.result.closing, "served-by:fast-worker");
  assert.deepEqual(seenModels, ["fast-worker", "strong-reviewer", "strong-reviewer", "override-model", "fast-worker"]);

  // Also verify ctx.making is false when top-level run is started with making: false
  const lockedOut = await withEnv(it.env, () =>
    runProgram({ projectDir: at("reviewer"), budget: { calls: 1 }, making: false, timeout: 60_000 })
  );
  assert.equal(lockedOut.status, "done");
  assert.equal(lockedOut.result.making, false);
});

test("coding-harness separates programs='use' from 'make', runs asymmetric auditWith on finish, and blocks manual duplicate audit calls", async (t) => {
  const requests = [];
  let workerStep = 0;
  let auditCalls = 0;

  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const request = JSON.parse(body);
      requests.push(request);
      let does;
      if (request.model === "sonnet-reviewer") {
        auditCalls += 1;
        // First audit rejects with a concrete defect; second audit approves!
        does = JSON.stringify(
          auditCalls === 1
            ? { approved: false, findings: ["src/calc.js: missing negative check"] }
            : { approved: true, findings: [] }
        );
      } else {
        workerStep += 1;
        const script = [
          { name: "programs" },
          // Try calling auditor manually via run_program -> blocked so worker doesn't double-audit!
          { name: "run_program", args: { name: "auditor" } },
          { name: "edit", args: { path: "src/calc.js", find: "return a + b;", replace: "return a + b; // v1" } },
          // First finish triggers asymmetric sonnet-reviewer audit -> rejected with finding!
          { name: "finish", args: { summary: "patched v1" } },
          // Worker fixes the finding and calls finish again -> approved by sonnet-reviewer!
          { name: "edit", args: { path: "src/calc.js", find: "return a + b; // v1", replace: "if (a < 0) throw new Error('neg'); return a + b;" } },
          { name: "finish", args: { summary: "patched v2 with negative check" } },
        ];
        does = script[workerStep - 1] ?? { name: "finish", args: { summary: "fallback" } };
      }

      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (choices, usage) => res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: request.model, choices, ...(usage && { usage }) })}\n\n`);
      if (typeof does === "string") {
        send([{ index: 0, delta: { role: "assistant", content: does }, finish_reason: null }]);
        send([{ index: 0, delta: {}, finish_reason: "stop" }]);
      } else {
        send([{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: `call-${requests.length}`, type: "function", function: { name: does.name, arguments: JSON.stringify(does.args ?? {}) } }] }, finish_reason: null }]);
        send([{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
      }
      send([], { prompt_tokens: 400, completion_tokens: 60, total_tokens: 460 });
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
          { id: "haiku-worker", cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0 } },
          { id: "sonnet-reviewer", cost: { input: 2.0, output: 4.0, cacheRead: 0, cacheWrite: 0 } },
        ],
      },
    },
  }));
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ provider: "fake", model: "haiku-worker", maxRepairAttempts: 0 }));

  const at = (name) => join(it.agentDir, ".trama", "projects", name);
  createProjectFixture(at("harness"), { programSource: readFileSync(join(EXAMPLE, "program.ts"), "utf-8") });
  const { description, parameters, returns } = readJson(join(EXAMPLE, "meta.json"));
  writeJson(join(at("harness"), "meta.json"), { ...readJson(join(at("harness"), "meta.json")), description, parameters, returns });

  // Auditor pinned to `fake/sonnet-reviewer` in its own meta.json, with `input.args.dryRun = true`
  // (as make_program validation sets it) to ensure beforeFinish overrides `dryRun` to `false`!
  createProjectFixture(at("auditor"), {
    programSource: `
      import { ctx, agent } from "@trama-dev/runtime";
      if (ctx.input.args.dryRun === true) {
        await ctx.done({ approved: true, findings: [], dry: true });
      } else {
        const reply = await agent.complete({ messages: [{ role: "user", content: String(ctx.input.args.focus ?? "") }] });
        const txt = reply.content[0]?.type === "text" ? reply.content[0].text : "{}";
        await ctx.done(JSON.parse(txt));
      }
    `,
    metaInput: { prompt: "audit", args: { dryRun: true } },
  });
  writeJson(join(at("auditor"), "meta.json"), {
    ...readJson(join(at("auditor"), "meta.json")),
    description: "Asymmetric reviewer.",
    parameters: { "focus?": "string", "dryRun?": "boolean" },
    provider: "fake",
    model: "sonnet-reviewer",
    budget: { calls: 4 },
  });

  const codebase = makeTempDir("trama-subprogram-work-");
  t.after(() => cleanupTempDir(codebase));
  createProjectFixture(codebase, { programSource: "" });
  writeFileSync(join(codebase, "src-placeholder"), "");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(codebase, "src"), { recursive: true });
  writeFileSync(join(codebase, "src", "calc.js"), "export function add(a, b) { return a + b; }\n");

  // 1. Verify programs="make" fails fast when making: false
  const badMake = await withEnv(it.env, () =>
    runProgram({
      projectDir: at("harness"),
      workspaceDir: codebase,
      making: false,
      args: { task: "Fix calc", programs: "make" },
      timeout: 60_000,
    })
  );
  assert.equal(badMake.status, "failed");
  assert.match(badMake.reason ?? "", /programs="make" requires a run that can make or change projects/);

  // 2. Verify programs="use" + auditWith="auditor" hides mutation tools, blocks manual auditor calls, and routes auditor to sonnet-reviewer!
  const goodRun = await withEnv(it.env, () =>
    captureConsole("warn", () =>
      runProgram({
        projectDir: at("harness"),
        workspaceDir: codebase,
        making: false,
        args: { task: "Fix calc", programs: "use", auditWith: "auditor" },
        timeout: 60_000,
      })
    )
  );
  assert.equal(goodRun.result.status, "done", goodRun.result.reason);
  assert.equal(goodRun.result.result.summary, "patched v2 with negative check");

  // Tool list in programs="use" has ONLY the 3 read/run program tools (no program_guide, make_program, add_version, use_version!)
  const workerReqs = requests.filter((r) => r.model === "haiku-worker");
  const toolNames = workerReqs[0].tools.map((tool) => tool.function.name);
  assert.deepEqual(toolNames, ["files", "read", "read_lines", "write", "edit", "shell", "programs", "program", "run_program", "finish"]);

  // Manual run_program("auditor") was blocked, while beforeFinish invoked auditor twice on `sonnet-reviewer`!
  const toolOutputs = workerReqs.at(-1).messages.filter((m) => m.role === "tool").map((m) => m.content);
  assert.match(toolOutputs[0], /auditor \(runs automatically when you call finish\)/);
  assert.match(toolOutputs[1], /auditor runs automatically when you call finish: do not invoke it manually/);
  assert.match(toolOutputs[3], /Not finished yet: an independent clean-context audit \(auditor\) found a defect[^]*missing negative check/);
  assert.equal(auditCalls, 2);
  assert.equal(requests.filter((r) => r.model === "sonnet-reviewer").length, 2);
});

test("programs='use' enforces making: false on run_program children, ensureOwnProgram refuses making: false runs, and built-in roles exclude .gitignored/sensitive files", async (t) => {
  let step = 0;
  const it = await user(t, (req, sse) => {
    step += 1;
    const flat = JSON.stringify(req.messages ?? []);
    if (flat.includes("Update the program") || flat.includes("Fix the broken program")) {
      sse.says({ role: "assistant", content: "NO PROGRAM: test dry stop" }, "stop");
      sse.done();
      return;
    }
    if (step === 1) sse.calls("run_program", { name: "sub-check" });
    else sse.calls("finish", { summary: "checked subprogram capability" });
    sse.done();
  });
  it.put(it.agentDir, ".trama/config.json", JSON.stringify({ maxRepairAttempts: 0, provider: "fake", model: "plain" }));

  await withEnv(it.env, async () => {
    const { cpSync, existsSync, mkdirSync } = await import("node:fs");
    const { ensureOwnProgram } = await import("../packages/runtime/dist/index.js");
    const at = (n) => join(projectsDir(), n);
    mkdirSync(projectsDir(), { recursive: true });

    // 1. Even when coding-harness itself starts with default `making: true`, `programs: "use"` must pass `making: false` to `run_program` children!
    cpSync(EXAMPLE, at("harness-use"), { recursive: true });
    createProjectFixture(at("sub-check"), {
      programSource: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done({ nestedCanMake: ctx.making });\n`,
    });
    const useRes = await captureConsole("log", () =>
      runProgram({
        projectDir: at("harness-use"),
        workspaceDir: it.cwd,
        budget: { calls: 6 },
        timeout: 45_000,
        args: { task: "Check subprogram", turns: 3, programs: "use" },
      }),
    );
    assert.equal(useRes.result.status, "done", useRes.result.reason);
    const subToolReply = it.requests[1]?.messages?.filter((m) => m.role === "tool").map((m) => m.content).join("\n") ?? "";
    assert.match(subToolReply, /"nestedCanMake":false/, `expected nestedCanMake:false under programs="use", got ${subToolReply}`);

    // 2. `ensureOwnProgram` must fail inside a `making: false` run without materializing `program-writer`!
    createProjectFixture(at("cap-probe"), {
      programSource: `import { ctx } from "@trama-dev/runtime";\nimport { ensureOwnProgram } from "@trama-dev/runtime/runner";\nlet blocked = false;\ntry { ensureOwnProgram("program-writer"); } catch { blocked = true; }\nawait ctx.done({ making: ctx.making, blocked });\n`,
    });
    assert.equal(existsSync(at("program-writer")), false);
    const capRes = await captureConsole("log", () =>
      runProgram({ projectDir: at("cap-probe"), making: false, maxRepairAttempts: 0 }),
    );
    assert.deepEqual(capRes.result, { status: "done", result: { making: false, blocked: true } });
    assert.equal(existsSync(at("program-writer")), false, "making: false run must not materialize own programs");

    // 3. Built-in `program-writer` and `program-fixer` must exclude `.gitignore`d files (`auth.json`, `custom-ignored.txt`) and sensitive files (`api_token.json`), while keeping legitimate data files (`rates.json`)!
    const writerDir = ensureOwnProgram("program-writer");
    const fixerDir = ensureOwnProgram("program-fixer");
    const sampleWs = makeTempDir("trama-writer-ignore-");
    t.after(() => cleanupTempDir(sampleWs));
    createProjectFixture(sampleWs, { programSource: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done();\n` });
    writeFileSync(join(sampleWs, ".gitignore"), "auth.json\ncustom-ignored.txt\n");
    writeFileSync(join(sampleWs, "auth.json"), JSON.stringify({ marker: "SECRET_GITIGNORED_AUTH_1" }));
    writeFileSync(join(sampleWs, "custom-ignored.txt"), "SECRET_GITIGNORED_CUSTOM_2");
    writeFileSync(join(sampleWs, "api_token.json"), JSON.stringify({ token: "SECRET_SENSITIVE_NAME_3" }));
    writeFileSync(join(sampleWs, "rates.json"), JSON.stringify({ tier: "PUBLIC_RATES_OK_4" }));

    const beforeWriter = it.requests.length;
    await captureConsole("log", () =>
      runProgram({
        projectDir: writerDir,
        workspaceDir: sampleWs,
        budget: { calls: 1, tokens: 35_000 },
        args: { prompt: "Update the program", program: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done();\n` },
      }),
    );
    const writerPrompt = JSON.stringify(it.requests[beforeWriter] ?? {});
    assert.equal(writerPrompt.includes("SECRET_GITIGNORED_AUTH_1"), false, "program-writer must not inline .gitignored auth.json");
    assert.equal(writerPrompt.includes("SECRET_GITIGNORED_CUSTOM_2"), false, "program-writer must not inline .gitignored custom-ignored.txt");
    assert.equal(writerPrompt.includes("SECRET_SENSITIVE_NAME_3"), false, "program-writer must not inline sensitive api_token.json");
    assert.equal(writerPrompt.includes("PUBLIC_RATES_OK_4"), true, "program-writer should still inline non-ignored rates.json");

    const beforeFixer = it.requests.length;
    await captureConsole("log", () =>
      runProgram({
        projectDir: fixerDir,
        workspaceDir: sampleWs,
        budget: { calls: 1, tokens: 35_000 },
        args: { error: "Fix the broken program", program: `import { ctx } from "@trama-dev/runtime";\nawait ctx.done();\n` },
      }),
    );
    const fixerPrompt = JSON.stringify(it.requests[beforeFixer] ?? {});
    assert.equal(fixerPrompt.includes("SECRET_GITIGNORED_AUTH_1"), false, "program-fixer must not inline .gitignored auth.json");
    assert.equal(fixerPrompt.includes("SECRET_GITIGNORED_CUSTOM_2"), false, "program-fixer must not inline .gitignored custom-ignored.txt");
    assert.equal(fixerPrompt.includes("SECRET_SENSITIVE_NAME_3"), false, "program-fixer must not inline sensitive api_token.json");
    assert.equal(fixerPrompt.includes("PUBLIC_RATES_OK_4"), true, "program-fixer should still inline non-ignored rates.json");
  });
});
