// Regression & integration tests for scoped project namespaces (`RunOptions.projectsDir` / `--projects-dir`)
// and multi-project atomic co-evolution (`examples/improve-system`):
//   1. `projectsDir` isolates `resolveProject`, `describeProjects`, `createProject`, shell `TRAMA_RUNNER`, and nested runs
//      while keeping `.trama/config.json` from the runner and preventing staged projects from shadowing external `checkWith` judges.
//   2. `examples/improve-system` discards multi-project edits with zero live residue when `heldBack` rejects, and atomically
//      promotes newly minted companion projects + updated entry projects & `meta.json` wiring when `heldBack` improves.

import assert from "node:assert/strict";
import test from "node:test";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describeProject, projectsDir, readHistory, runProgram } from "../packages/runtime/dist/index.js";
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
