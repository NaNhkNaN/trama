// System-level multi-project co-evolution loop (`examples/improve-system`).
//
// Stages an entry project together with its companion subprojects inside an
// isolated `RunOptions.projectsDir` namespace, evaluates the baseline with
// white-box journal trace digests (`summarizeJournal` / `formatRunDigest`),
// runs an architect harness inside the staged namespace (where it can create
// new helper/verifier subprograms, update companion programs, tune meta.json
// routing/budgets, and update the entry program), optionally runs an in-sandbox
// diagnostic trial on shown inputs, and promotes atomically to the live
// `projectsDir()` only if physically quarantined `heldBack` evaluation improves.

import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ctx } from "@trama-dev/runtime";
import {
  addVersion,
  createProject,
  describeProject,
  formatRunDigest,
  programApi,
  projectsDir,
  readHistory,
  resolveProject,
  rollbackProject,
  runProgram,
  setForProject,
  summarizeJournal,
  validateProjectName,
  withProjectsDir,
} from "@trama-dev/runtime/runner";
import type { Budget } from "@trama-dev/runtime/runner";

type InputObj = Record<string, unknown>;
interface Tally { ok: number; of: number; score: number }
interface EvalItem {
  input: InputObj;
  ok: boolean;
  score: number;
  notes?: string;
  trace?: string;
  cost: number;
  tokens: number;
  calls: number;
  failedRun?: string;
}
interface TriedNote {
  at: string;
  summary: string;
  shown: Tally;
  outcome?: string;
}
interface LineageNote {
  gen: number;
  at: string;
  summary: string;
  shownBefore: Tally;
  shownAfter: Tally;
}

const given = ctx.input.args as {
  project?: unknown;
  check?: unknown;
  inputs?: unknown;
  heldBack?: unknown;
  companions?: unknown;
  from?: unknown;
  smokeFrom?: unknown;
  architect?: unknown;
  architectArgs?: unknown;
  architectModel?: unknown;
  architectTurns?: unknown;
  architectBudget?: unknown;
  runs?: unknown;
  trials?: unknown;
  atMost?: unknown;
  ask?: unknown;
  runArgs?: unknown;
  runModel?: unknown;
  runBudget?: unknown;
};

if (given.project === undefined && given.check === undefined) {
  await ctx.done({
    kept: false,
    before: { ok: 0, of: 0, score: 0 },
    shownBefore: { ok: 0, of: 0, score: 0 },
    why: "Validation dry run: no project or check specified.",
    nothing: "no project or check given",
  });
} else {
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const parseList = async <T>(raw: unknown, field: string, okItem: (x: unknown) => x is T): Promise<T[]> => {
    let val: unknown = raw ?? [];
    if (typeof raw === "string") {
      try { val = JSON.parse(raw); } catch { return ctx.fail(`"${field}" must be valid JSON.`); }
    }
    if (!Array.isArray(val) || !val.every(okItem)) return ctx.fail(`"${field}" is malformed.`);
    return val;
  };

  if (typeof given.project !== "string" || typeof given.check !== "string") {
    await ctx.fail('"project" and "check" are both required strings.');
  }
  const project = given.project as string;
  const check = given.check as string;
  const inputs = await parseList<InputObj>(given.inputs, "inputs", isObj);
  const heldBack = await parseList<InputObj>(given.heldBack, "heldBack", isObj);
  const companions = await parseList<string>(given.companions, "companions", (x): x is string => typeof x === "string" && x.trim() !== "");
  if (inputs.length + heldBack.length === 0) await ctx.fail('"inputs" (or "heldBack") must contain at least one item.');

  const runs = Number(given.runs ?? 1);
  const trials = Number(given.trials ?? 1);
  const architectName = typeof given.architect === "string" && given.architect.trim() !== "" ? given.architect.trim() : "coding-harness";
  const architectArgs = isObj(given.architectArgs) ? given.architectArgs : {};
  const architectModel = typeof given.architectModel === "string" && given.architectModel.trim() !== "" ? given.architectModel.trim() : undefined;
  const architectBudget = isObj(given.architectBudget) ? (given.architectBudget as Budget) : undefined;
  const budgetCalls = typeof architectBudget?.calls === "number" && Number.isFinite(architectBudget.calls) ? architectBudget.calls : undefined;
  const auditReserveCalls = isObj(architectArgs.auditBudget) && typeof (architectArgs.auditBudget as Budget).calls === "number" && Number.isFinite((architectArgs.auditBudget as Budget).calls)
    ? Math.max(0, Math.floor(Number((architectArgs.auditBudget as Budget).calls)))
    : 0;
  const architectTurns = given.architectTurns !== undefined && given.architectTurns !== ""
    ? Number(given.architectTurns)
    : budgetCalls !== undefined ? Math.max(6, Math.floor(budgetCalls - auditReserveCalls)) : 45;
  const atMost = given.atMost === undefined || given.atMost === "" ? undefined : Number(given.atMost);
  const ask = typeof given.ask === "string" && given.ask.trim() !== "" ? given.ask.trim() : undefined;
  const fromTemplate = typeof given.from === "string" && given.from.trim() !== "" ? given.from.trim() : undefined;
  const smokeFromRaw = typeof given.smokeFrom === "string" && given.smokeFrom.trim() !== "" ? given.smokeFrom.trim() : undefined;
  const smokeSourceDir = smokeFromRaw !== undefined ? resolve(smokeFromRaw) : undefined;
  if (smokeSourceDir !== undefined && !existsSync(smokeSourceDir)) {
    await ctx.fail(`smokeFrom directory does not exist: ${smokeSourceDir}`);
  }
  const runArgs = isObj(given.runArgs) ? given.runArgs : {};
  const runModel = typeof given.runModel === "string" && given.runModel.trim() !== "" ? given.runModel.trim() : undefined;
  const runBudget = isObj(given.runBudget) ? (given.runBudget as Budget) : undefined;

  if (!Number.isInteger(runs) || runs < 1) await ctx.fail('"runs" must be an integer >= 1.');
  if (!Number.isInteger(trials) || trials < 0 || trials > 3) await ctx.fail('"trials" must be an integer in 0..3.');
  if (atMost !== undefined && !(Number.isFinite(atMost) && atMost > 0)) await ctx.fail('"atMost" must be > 0.');

  const liveRoot = projectsDir();
  const resolveLiveOrPath = async (label: string, spec: string): Promise<string> => {
    try {
      if (spec.includes("/") || isAbsolute(spec)) return resolve(spec);
      return resolveProject(spec);
    } catch (err) {
      return ctx.fail(`"${label}" not found: ${(err as Error).message}`);
    }
  };

  const liveTargetDir = await resolveLiveOrPath("project", project);
  const judgeDir = await resolveLiveOrPath("check", check);
  const architectDir = await resolveLiveOrPath("architect", architectName);
  const liveCompanionDirs = new Map<string, string>();
  for (const cname of companions) {
    if (cname !== project) liveCompanionDirs.set(cname, await resolveLiveOrPath("companions", cname));
  }

  // Record current versions of live projects before evaluation so atomic promotion guards against concurrent edits.
  const baseVersions = new Map<string, number | undefined>();
  baseVersions.set(project, (await readHistory(liveTargetDir)).current);
  for (const [cname, cdir] of liveCompanionDirs) {
    baseVersions.set(cname, (await readHistory(cdir)).current);
  }
  const origTargetDesc = await describeProject(liveTargetDir);

  // Locate an ancestor node_modules directory so newly minted projects inside temp sandboxes resolve @trama-dev/runtime.
  const findNodeModules = (startDir: string): string | undefined => {
    let cur = startDir;
    for (let i = 0; i < 6; i++) {
      const cand = join(cur, "node_modules");
      if (lstatSync(cand, { throwIfNoEntry: false })) return cand;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return undefined;
  };
  const sharedNodeModules = findNodeModules(liveTargetDir) ?? findNodeModules(liveRoot);

  /** Copy a project cleanly into a sandbox namespace without run history, journals, or state residue. */
  const copyCleanProject = (srcDir: string, dstDir: string) => {
    mkdirSync(dstDir, { recursive: true });
    for (const entry of readdirSync(srcDir)) {
      if (entry === "history" || entry === "logs" || entry === "state.json" || entry.startsWith(".trama-")) continue;
      cpSync(join(srcDir, entry), join(dstDir, entry), { recursive: true, verbatimSymlinks: true });
    }
  };

  /** Populate a clean projectsDir namespace with `project` + `companions` (and optional architect helper projects). */
  const populateNamespace = (rootSandbox: string, includeArchitectHelpers = false): string => {
    if (sharedNodeModules && !lstatSync(join(rootSandbox, "node_modules"), { throwIfNoEntry: false })) {
      try { symlinkSync(sharedNodeModules, join(rootSandbox, "node_modules")); } catch { /* ignore */ }
    }
    const ns = join(rootSandbox, "projects");
    mkdirSync(ns, { recursive: true });
    copyCleanProject(liveTargetDir, join(ns, project));
    for (const [cname, cdir] of liveCompanionDirs) copyCleanProject(cdir, join(ns, cname));
    if (includeArchitectHelpers && typeof architectArgs.auditWith === "string") {
      const helperName = architectArgs.auditWith;
      if (!existsSync(join(ns, helperName)) && existsSync(join(liveRoot, helperName))) {
        copyCleanProject(join(liveRoot, helperName), join(ns, helperName));
      }
    }
    return ns;
  };

  const resolveFromDir = async (inp: InputObj): Promise<string | undefined> => {
    if (!fromTemplate) return undefined;
    let expanded = fromTemplate;
    for (const m of fromTemplate.matchAll(/\{([^}]+)\}/g)) {
      const k = m[1];
      const v = inp[k];
      if (typeof v !== "string" && typeof v !== "number") {
        return ctx.fail(`Input ${JSON.stringify(inp)} is missing "${k}" required by from=${JSON.stringify(fromTemplate)}.`);
      }
      const s = String(v);
      if (s === "" || s === "." || s === ".." || s.includes("/") || s.includes("\\")) {
        return ctx.fail(`Unsafe path segment "${k}"=${JSON.stringify(s)} in input.`);
      }
      expanded = expanded.replaceAll(`{${k}}`, s);
    }
    const abs = resolve(expanded);
    if (!existsSync(abs)) return ctx.fail(`Workspace template directory does not exist: ${abs}`);
    return abs;
  };

  const scratchRoot = mkdtempSync(join(tmpdir(), "trama-sys-evolve-"));
  const cleanupAll = () => { rmSync(scratchRoot, { recursive: true, force: true }); };

  try {
    const baseBox = join(scratchRoot, "base");
    const candBox = join(scratchRoot, "cand");
    mkdirSync(baseBox, { recursive: true });
    mkdirSync(candBox, { recursive: true });
    const baseNs = populateNamespace(baseBox, false);
    const candNs = populateNamespace(candBox, false);

    const briefFailure = (reason: string | undefined): string => {
      const lines = String(reason ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
      const errLine = lines.slice(1).find((l) => /^[A-Za-z]*Error: |^\[trama\] /.test(l));
      return [lines[0], errLine].filter(Boolean).join(" — ").slice(0, 320);
    };

    /** Evaluate a staged namespace on a list of inputs, isolating every run in its own throwaway namespace & workspace copy. */
    const evaluateSet = async (sourceNs: string, list: InputObj[], captureTraces: boolean): Promise<{ items: EvalItem[]; tally: Tally }> => {
      const items: EvalItem[] = [];
      for (let idx = 0; idx < list.length; idx++) {
        const inp = list[idx];
        const templateDir = await resolveFromDir(inp);
        for (let r = 0; r < runs; r++) {
          const runBox = mkdtempSync(join(scratchRoot, "eval-"));
          try {
            if (sharedNodeModules) {
              try { symlinkSync(sharedNodeModules, join(runBox, "node_modules")); } catch { /* ignore */ }
            }
            const evalNs = join(runBox, "projects");
            cpSync(sourceNs, evalNs, { recursive: true, verbatimSymlinks: true });
            let workDir: string | undefined;
            if (templateDir) {
              workDir = join(runBox, "work");
              cpSync(templateDir, workDir, { recursive: true });
            }
            const evalProjDir = join(evalNs, project);
            const evalMeta = JSON.parse(readFileSync(join(evalProjDir, "meta.json"), "utf-8"));
            const declaresDryRun = isObj(evalMeta.parameters) && ("dryRun" in evalMeta.parameters || "dryRun?" in evalMeta.parameters);
            const res = await runProgram({
              projectDir: evalProjDir,
              projectsDir: evalNs,
              ...(workDir !== undefined && { workspaceDir: workDir }),
              ...(runModel !== undefined && { model: runModel }),
              ...(runBudget !== undefined && { budget: runBudget }),
              checkWith: judgeDir,
              making: false,
              maxRepairAttempts: 0,
              args: { ...(declaresDryRun && { dryRun: false }), ...runArgs, ...inp },
            });
            const hist = await readHistory(evalProjDir, { runs: 1 });
            const lastRun = hist.runs.at(-1);
            const used = lastRun?.used ?? { calls: 0, tokens: 0, cost: 0 };
            let trace: string | undefined;
            if (captureTraces) {
              const dig = await summarizeJournal(evalProjDir);
              if (dig) {
                const subLines: string[] = [];
                const seenChildren = new Set<string>();
                for (const ch of dig.children) {
                  if (ch.purpose === "check" || seenChildren.has(ch.project)) continue;
                  seenChildren.add(ch.project);
                  const childDir = join(evalNs, ch.project);
                  if (!existsSync(childDir)) continue;
                  const cDig = await summarizeJournal(childDir).catch(() => null);
                  if (cDig) {
                    subLines.push(
                      `    subtrace[${ch.project}/${cDig.outcomeKind}]: turns=${cDig.assistantTurns}, tools=${cDig.totalToolCalls}, read=${cDig.filesRead.length}, edited=${cDig.filesWritten.length}, cmds=${cDig.commandsRun.length}`
                    );
                  }
                }
                trace = [formatRunDigest(dig), ...subLines].join("\n");
              }
            }
            if (res.status !== "done") {
              items.push({
                input: inp,
                ok: false,
                score: 0,
                notes: `Run failed: ${briefFailure(res.reason ?? res.status)}`,
                trace,
                cost: used.cost,
                tokens: used.tokens,
                calls: used.calls,
                failedRun: res.reason ?? res.status,
              });
            } else if (!res.check || res.check.error !== undefined) {
              return ctx.fail(`Judge "${check}" could not check run on ${JSON.stringify(inp)}: ${res.check?.error ?? "no verdict"}`);
            } else {
              items.push({
                input: inp,
                ok: Boolean(res.check.ok),
                score: Number(res.check.score ?? (res.check.ok ? 1 : 0)),
                notes: res.check.notes,
                trace,
                cost: used.cost,
                tokens: used.tokens,
                calls: used.calls,
              });
            }
          } finally {
            rmSync(runBox, { recursive: true, force: true });
          }
        }
      }
      const ok = items.filter((x) => x.ok).length;
      const of = items.length;
      const score = of === 0 ? 0 : items.reduce((s, x) => s + x.score, 0) / of;
      return { items, tally: { ok, of, score: Number(score.toFixed(4)) } };
    };

    const formatManifest = (nsDir: string): string => {
      const names = readdirSync(nsDir).filter((n) => !n.startsWith(".") && existsSync(join(nsDir, n, "meta.json"))).sort();
      return names.map((n) => {
        const pdir = join(nsDir, n);
        const meta = JSON.parse(readFileSync(join(pdir, "meta.json"), "utf-8"));
        const lines = existsSync(join(pdir, "program.ts")) ? readFileSync(join(pdir, "program.ts"), "utf-8").split("\n").length : 0;
        return `- ${n}/ (${lines} lines in program.ts): description=${JSON.stringify(meta.description ?? "")}, model=${JSON.stringify(meta.provider && meta.model ? `${meta.provider}/${meta.model}` : meta.model ?? "default")}, budget=${JSON.stringify(meta.budget ?? null)}, defaultArgs=${JSON.stringify(meta.input?.args ?? {})}`;
      }).join("\n");
    };

    const formatItems = (items: EvalItem[]): string =>
      items.map((it, i) => {
        const head = `${i + 1}. input=${JSON.stringify(it.input)} -> ${it.ok ? "GOOD" : "WANTING"} (score=${it.score}, calls=${it.calls}, tokens=${it.tokens}, cost=$${it.cost.toFixed(4)})${it.notes ? `\n   judge: ${it.notes}` : ""}`;
        return it.trace ? `${head}\n   ${it.trace}` : head;
      }).join("\n");

    const shownBase = await evaluateSet(baseNs, inputs, true);
    if (shownBase.tally.ok === shownBase.tally.of && !ask) {
      await ctx.done({
        kept: false,
        before: shownBase.tally,
        shownBefore: shownBase.tally,
        why: `All ${shownBase.tally.of} shown training runs already pass and no "ask" goal was given.`,
      });
    } else {
      const keptState = ctx.state as { tried?: TriedNote[]; lineage?: LineageNote[] };
      const priorTried = Array.isArray(keptState.tried) ? keptState.tried.slice(-4) : [];
      const priorLineage = Array.isArray(keptState.lineage) ? keptState.lineage.slice(-4) : [];

      const smokeWorkDir = smokeSourceDir !== undefined ? join(scratchRoot, "smoke-work") : undefined;
      const refreshSmokeWork = () => {
        if (smokeSourceDir !== undefined && smokeWorkDir !== undefined) {
          rmSync(smokeWorkDir, { recursive: true, force: true });
          cpSync(smokeSourceDir, smokeWorkDir, { recursive: true });
        }
      };

      const buildArchitectPrompt = (extraDiagnostic?: string): string => [
        `You are evolving a multi-project Trama agent system inside an isolated staged projects directory (your current workspace AND your active Trama projectsDir).`,
        `Entry project being evaluated: "${project}" (external contract parameters=${JSON.stringify(origTargetDesc.parameters ?? null)}, returns=${JSON.stringify(origTargetDesc.returns ?? null)} — DO NOT break "${project}"'s external parameters/returns contract, and NEVER set checkWith or validateWith on "${project}").`,
        ...(ask ? [`Goal / architectural focus:\n${ask}`] : []),
        `Current projects in this staged system:\n${formatManifest(candNs)}`,
        ...(runBudget !== undefined ? [`Per-task evaluation budget cap enforced on every run of "${project}": ${JSON.stringify(runBudget)} (shared across "${project}" and any child subprograms it invokes).`] : []),
        ...(smokeWorkDir !== undefined
          ? [`Disposable public smoke-test workspace: ${JSON.stringify(smokeWorkDir)} (reset automatically after your pass — use it to dry-run any new companion subprograms or "${project}" end-to-end instead of hand-building dummy repositories or searching outside your workspace).`]
          : []),
        `Architect pass budget: at most ${architectTurns} turns${budgetCalls !== undefined ? ` (${budgetCalls} total model calls shared across your turns, any subprogram smoke runs, and any pre-finish audit)` : ""} — prefer dryRun: true or $0 deterministic checks when smoke-testing, place any temporary scratch files in /tmp (or delete them before finishing), and call finish before turns run out.`,
        `Baseline evaluation of "${project}" on shown training tasks (${shownBase.tally.ok}/${shownBase.tally.of} good, mean score ${shownBase.tally.score}):\n${formatItems(shownBase.items)}`,
        ...(priorLineage.length > 0
          ? [`Previously promoted generations already active in this staged system (preserve and build upon their gains rather than reverting them):\n${priorLineage.map((g) => `- Gen ${g.gen} [${g.at}]: shown ${g.shownBefore.ok}/${g.shownBefore.of} (${g.shownBefore.score}) -> ${g.shownAfter.ok}/${g.shownAfter.of} (${g.shownAfter.score}) — ${g.summary}`).join("\n")}`]
          : []),
        ...(priorTried.length > 0
          ? [`Previously rejected system candidates from the current baseline (do NOT repeat these unsuccessful approaches):\n${priorTried.map((t, idx) => `${idx + 1}. [${t.at}] shown=${t.shown.ok}/${t.shown.of} (score ${t.shown.score})${t.outcome ? ` [${t.outcome}]` : ""} — ${t.summary}`).join("\n")}`]
          : []),
        ...(extraDiagnostic ? [extraDiagnostic] : []),
        `What you can evolve in this staged directory:`,
        `1. Create new specialized companion subprograms (<new-name>/program.ts + <new-name>/meta.json, or via make_program) — e.g. zero-cost deterministic TypeScript static analyzers / call-graph impact slicers / stateful invariant fuzzers, or budgeted clean-context reviewers.`,
        `2. Upgrade existing companion subprograms (e.g. "${companions.join('", "')}") or "${project}/program.ts" and wire them via default arguments in "${project}/meta.json" ("input.args") or program logic.`,
        `3. Generalize strictly across unseen repositories and domains: NEVER hardcode task names, fixture file paths, or benchmark answers (promotion is decided solely on unseen held-back repositories!).`,
        `4. Validate every new or modified project (check TypeScript syntax / run a quick dry-run test, and delete any temporary files you create inside the staged projects directory) before calling finish.`,
        `Trama Runtime API reference for programs:\n${programApi()}`,
      ].join("\n\n");

      const runArchitectPass = async (promptText: string) => {
        refreshSmokeWork();
        // If architect uses an external auditWith project from liveRoot that is not part of the evolved system,
        // execute architect with projectsDir scoped to candNs only when architect doesn't depend on uncopied live helpers.
        const res = await runProgram({
          projectDir: architectDir,
          projectsDir: candNs,
          workspaceDir: candNs,
          making: true,
          maxRepairAttempts: 0,
          ...(architectModel !== undefined && { model: architectModel }),
          ...(architectBudget !== undefined && { budget: architectBudget }),
          args: {
            ...architectArgs,
            task: promptText,
            turns: architectTurns,
          },
        });
        if (smokeWorkDir !== undefined) rmSync(smokeWorkDir, { recursive: true, force: true });
        return res;
      };

      // Copy architect's auditWith helper into a reserved tracking set only if architectArgs.auditWith isn't already in candNs
      const reservedHelpers = new Set<string>();
      if (typeof architectArgs.auditWith === "string" && !existsSync(join(candNs, architectArgs.auditWith)) && existsSync(join(liveRoot, architectArgs.auditWith))) {
        reservedHelpers.add(architectArgs.auditWith);
        copyCleanProject(join(liveRoot, architectArgs.auditWith), join(candNs, architectArgs.auditWith));
      }
      const removeReserved = () => {
        for (const h of reservedHelpers) rmSync(join(candNs, h), { recursive: true, force: true });
      };

      // Verify candidate system integrity and diff against baseline
      const validateCandidateTree = async (): Promise<{ valid: boolean; error?: string; created: string[]; updated: string[] }> => {
        const created: string[] = [];
        const updated: string[] = [];
        const entries = readdirSync(candNs).filter((n) => {
          if (n.startsWith(".") || reservedHelpers.has(n)) return false;
          try { return lstatSync(join(candNs, n)).isDirectory(); } catch { return false; }
        });
        if (!entries.includes(project)) return { valid: false, error: `Entry project "${project}" was removed.`, created, updated };

        for (const name of entries.sort()) {
          try { validateProjectName(name); } catch (e) { return { valid: false, error: (e as Error).message, created, updated }; }
          const cdir = join(candNs, name);
          if (!existsSync(join(cdir, "meta.json")) || !existsSync(join(cdir, "program.ts"))) {
            return { valid: false, error: `Project "${name}" in staged namespace is missing meta.json or program.ts.`, created, updated };
          }
          let desc;
          try {
            desc = await withProjectsDir(candNs, () => describeProject(cdir));
          } catch (e) {
            return { valid: false, error: `Project "${name}" has invalid meta.json: ${(e as Error).message}`, created, updated };
          }
          const cmeta = JSON.parse(readFileSync(join(cdir, "meta.json"), "utf-8"));
          if (name === project) {
            if (!isDeepStrictEqual(desc.returns ?? null, origTargetDesc.returns ?? null)) {
              return { valid: false, error: `Entry project "${project}" changed its declared returns contract.`, created, updated };
            }
            const origParams = origTargetDesc.parameters ?? {};
            const nextParams = desc.parameters ?? {};
            for (const [k, v] of Object.entries(origParams)) {
              if (!isDeepStrictEqual(nextParams[k], v)) {
                return { valid: false, error: `Entry project "${project}" altered or removed existing parameter "${k}".`, created, updated };
              }
            }
            if (cmeta.checkWith !== undefined || cmeta.validateWith !== undefined) {
              return { valid: false, error: `Entry project "${project}" must not set checkWith or validateWith.`, created, updated };
            }
          }
          const bdir = join(baseNs, name);
          if (!existsSync(bdir)) {
            created.push(name);
          } else {
            const progChanged = readFileSync(join(cdir, "program.ts"), "utf-8") !== readFileSync(join(bdir, "program.ts"), "utf-8");
            const bmeta = JSON.parse(readFileSync(join(bdir, "meta.json"), "utf-8"));
            const metaChanged = !isDeepStrictEqual(
              { provider: cmeta.provider, model: cmeta.model, budget: cmeta.budget, args: cmeta.input?.args ?? {}, parameters: cmeta.parameters },
              { provider: bmeta.provider, model: bmeta.model, budget: bmeta.budget, args: bmeta.input?.args ?? {}, parameters: bmeta.parameters },
            );
            if (progChanged || metaChanged) updated.push(name);
          }
        }
        return { valid: true, created, updated };
      };

      const pass1 = await runArchitectPass(buildArchitectPrompt());
      removeReserved();
      const budgetStopOnPass1 = pass1.status !== "done" && /The budget is spent:|asked \d+ times and did not say it was done/i.test(pass1.reason ?? "");
      const salvagedTree = budgetStopOnPass1 ? await validateCandidateTree() : undefined;
      if (pass1.status !== "done" && !(salvagedTree?.valid && salvagedTree.created.length + salvagedTree.updated.length > 0)) {
        keptState.tried = [
          ...priorTried,
          {
            at: new Date().toISOString().slice(0, 19),
            summary: `architect pass aborted before valid changes (${briefFailure(pass1.reason ?? pass1.status)})`,
            shown: shownBase.tally,
            outcome: budgetStopOnPass1 ? "architect_budget_exhausted" : "architect_pass_failed",
          },
        ];
        await ctx.done({
          kept: false,
          before: shownBase.tally,
          shownBefore: shownBase.tally,
          why: `Architect pass did not complete: ${pass1.reason ?? pass1.status}`,
        });
      } else {
        let checkTree = salvagedTree ?? (await validateCandidateTree());
        let shownCand: { items: EvalItem[]; tally: Tally } | undefined;

        for (let t = 0; t < trials; t++) {
          let diag: string | undefined;
          if (!checkTree.valid) {
            diag = `Diagnostic trial #${t + 1} failed structural validation: ${checkTree.error}\nFix the project structure/contract and call finish.`;
          } else if (checkTree.created.length + checkTree.updated.length === 0) {
            break;
          } else {
            shownCand = await evaluateSet(candNs, inputs, true);
            const crashed = shownCand.items.some((x) => x.failedRun !== undefined);
            const improvedShown = shownCand.tally.ok > shownBase.tally.ok || (shownCand.tally.ok === shownBase.tally.ok && shownCand.tally.score > shownBase.tally.score);
            if (!crashed && improvedShown) break;
            diag = `Diagnostic trial #${t + 1} of your staged system on the shown training tasks scored ${shownCand.tally.ok}/${shownCand.tally.of} good (mean score ${shownCand.tally.score}) vs baseline ${shownBase.tally.ok}/${shownBase.tally.of} (${shownBase.tally.score}):\n${formatItems(shownCand.items)}\n\nInspect the failure traces above, mend any runtime/wiring bug or missed cross-module/stateful check, verify cleanly, and call finish.`;
          }
          for (const h of reservedHelpers) copyCleanProject(join(liveRoot, h), join(candNs, h));
          const retryPass = await runArchitectPass(buildArchitectPrompt(diag));
          removeReserved();
          if (retryPass.status !== "done" && !/The budget is spent:|asked \d+ times and did not say it was done/i.test(retryPass.reason ?? "")) break;
          checkTree = await validateCandidateTree();
          shownCand = undefined;
        }

        if (!checkTree.valid) {
          keptState.tried = [
            ...priorTried,
            {
              at: new Date().toISOString().slice(0, 19),
              summary: `invalid staged tree (${checkTree.error ?? "validation error"})`,
              shown: shownBase.tally,
              outcome: "validation_failed",
            },
          ];
          await ctx.done({
            kept: false,
            before: shownBase.tally,
            shownBefore: shownBase.tally,
            why: `Staged system failed validation: ${checkTree.error}`,
          });
        } else if (checkTree.created.length + checkTree.updated.length === 0) {
          await ctx.done({
            kept: false,
            before: shownBase.tally,
            shownBefore: shownBase.tally,
            why: "Architect left the staged system unchanged.",
          });
        } else {
          shownCand ??= await evaluateSet(candNs, inputs, false);
          const holdBase = heldBack.length > 0 ? await evaluateSet(baseNs, heldBack, false) : shownBase;
          const holdCand = heldBack.length > 0 ? await evaluateSet(candNs, heldBack, false) : shownCand;

          const baseAll = [...shownBase.items, ...(heldBack.length > 0 ? holdBase.items : [])];
          const candAll = [...shownCand.items, ...(heldBack.length > 0 ? holdCand.items : [])];
          const meanMetric = (arr: EvalItem[]) => {
            const denom = Math.max(1, arr.length);
            if (runBudget?.cost !== undefined) return arr.reduce((s, x) => s + x.cost, 0) / denom;
            if (runBudget?.calls !== undefined) return arr.reduce((s, x) => s + x.calls, 0) / denom;
            if (runBudget?.tokens !== undefined) return arr.reduce((s, x) => s + x.tokens, 0) / denom;
            const c = arr.reduce((s, x) => s + x.cost, 0) / denom;
            if (c > 0) return c;
            const t = arr.reduce((s, x) => s + x.tokens, 0) / denom;
            if (t > 0) return t;
            return arr.reduce((s, x) => s + x.calls, 0) / denom;
          };
          const baseUse = meanMetric(baseAll);
          const candUse = meanMetric(candAll);
          const holdBaseUse = meanMetric(holdBase.items);
          const holdCandUse = meanMetric(holdCand.items);
          const overPrice = atMost !== undefined && baseUse > 0 && candUse > atMost * baseUse;

          const strictlyBetterDeciding =
            holdCand.tally.ok * holdBase.tally.of > holdBase.tally.ok * holdCand.tally.of ||
            (holdCand.tally.ok * holdBase.tally.of === holdBase.tally.ok * holdCand.tally.of && holdCand.tally.score > holdBase.tally.score + 1e-6);
          const sameDeciding =
            heldBack.length > 0 &&
            holdCand.tally.ok * holdBase.tally.of === holdBase.tally.ok * holdCand.tally.of &&
            holdCand.tally.score >= holdBase.tally.score - 1e-6;
          const strictlyBetterShown =
            shownCand.tally.ok * shownBase.tally.of > shownBase.tally.ok * shownCand.tally.of ||
            (shownCand.tally.ok * shownBase.tally.of === shownBase.tally.ok * shownCand.tally.of && shownCand.tally.score > shownBase.tally.score + 1e-6);
          const paretoHeldBackEfficiency =
            sameDeciding && strictlyBetterShown && holdBaseUse > 0 && holdCandUse <= 0.85 * holdBaseUse;
          const betterDeciding = strictlyBetterDeciding || paretoHeldBackEfficiency;
          const noShownRegression = shownCand.tally.ok >= shownBase.tally.ok;

          const changeSummary = `created=[${checkTree.created.join(", ")}], updated=[${checkTree.updated.join(", ")}]`;

          if (!betterDeciding || !noShownRegression || overPrice) {
            const outcomeTag = overPrice
              ? "exceeded_usage_cap"
              : !noShownRegression
                ? "regressed_on_shown"
                : "did_not_generalize_on_heldBack";
            keptState.tried = [
              ...priorTried,
              {
                at: new Date().toISOString().slice(0, 19),
                summary: `${changeSummary}${typeof (pass1.result as any)?.summary === "string" ? ` (${String((pass1.result as any).summary).slice(0, 180)})` : ""}`,
                shown: shownCand.tally,
                outcome: outcomeTag,
              },
            ];
            const reason = overPrice
              ? `Candidate exceeded atMost=${atMost}× usage limit (${candUse.toFixed(4)} vs baseline ${baseUse.toFixed(4)}).`
              : !noShownRegression
                ? `Candidate regressed on shown inputs (${shownCand.tally.ok}/${shownCand.tally.of} vs ${shownBase.tally.ok}/${shownBase.tally.of}).`
                : `Candidate did not beat baseline on deciding ${heldBack.length > 0 ? "heldBack" : "shown"} set (${holdCand.tally.ok}/${holdCand.tally.of} score ${holdCand.tally.score} vs ${holdBase.tally.ok}/${holdBase.tally.of} score ${holdBase.tally.score}).`;
            await ctx.done({
              kept: false,
              before: holdBase.tally,
              after: holdCand.tally,
              shownBefore: shownBase.tally,
              shownAfter: shownCand.tally,
              created: checkTree.created,
              updated: checkTree.updated,
              why: `System stays unchanged (${changeSummary}): ${reason}`,
            });
          } else {
            // Strict Two-Phase Atomic Multi-Project Promotion (2PC):
            //   Phase 0: Verify optimistic concurrency on all live projects before mutating anything.
            //   Phase 1: Create new companions and pre-validate (`addVersion` aside, pre-arming `args.dryRun=true` when
            //            supported so harness validation never loops on empty prompts) WITHOUT switching live active versions yet.
            //   Phase 2: Commit `rollbackProject` pointer switches and `meta.json` settings across all updated projects.
            //   Rollback: If ANY step in Phase 1 or Phase 2 fails, run LIFO undo stack so zero partial residue remains in liveRoot.
            const liveDirOf = (name: string) => (name === project ? liveTargetDir : liveCompanionDirs.get(name)!);
            let concurrentDrift: { name: string; expected: number | undefined; cur: number | undefined } | undefined;
            for (const [trackedName, expectedVer] of baseVersions.entries()) {
              const curVer = (await readHistory(liveDirOf(trackedName))).current;
              if (curVer !== expectedVer) {
                concurrentDrift = { name: trackedName, expected: expectedVer, cur: curVer };
                break;
              }
            }

            if (concurrentDrift !== undefined) {
              await ctx.done({
                kept: false,
                before: holdBase.tally,
                after: holdCand.tally,
                shownBefore: shownBase.tally,
                shownAfter: shownCand.tally,
                created: checkTree.created,
                updated: checkTree.updated,
                why: `Promotion aborted cleanly before mutation: live project "${concurrentDrift.name}" changed concurrently (version ${String(concurrentDrift.expected)} -> ${String(concurrentDrift.cur)}).`,
              });
            } else {
              const syncMetaSettings = async (name: string, cmeta: Record<string, any>, bmeta?: Record<string, any>) => {
                for (const field of ["provider", "model"] as const) {
                  if ((cmeta[field] ?? undefined) !== (bmeta?.[field] ?? undefined)) {
                    await setForProject(name, field, cmeta[field] === undefined ? undefined : String(cmeta[field]));
                  }
                }
                if (!isDeepStrictEqual(cmeta.budget ?? undefined, bmeta?.budget ?? undefined)) {
                  await setForProject(name, "budget", cmeta.budget === undefined ? undefined : JSON.stringify(cmeta.budget));
                }
                const nextArgs = isObj(cmeta.input?.args) ? cmeta.input.args : {};
                const prevArgs = isObj(bmeta?.input?.args) ? bmeta!.input.args : {};
                const allKeys = new Set([...Object.keys(prevArgs), ...Object.keys(nextArgs)]);
                for (const k of allKeys) {
                  if (!isDeepStrictEqual(nextArgs[k], prevArgs[k])) {
                    const v = nextArgs[k];
                    const asText = v === undefined ? undefined : typeof v === "string" ? v : JSON.stringify(v);
                    await setForProject(name, `args.${k}`, asText);
                  }
                }
              };

              const orderedUpdates = [...checkTree.updated.filter((n) => n !== project), ...(checkTree.updated.includes(project) ? [project] : [])];
              const undoStack: Array<() => Promise<void> | void> = [];

              // Snapshot exact pre-promotion state of every updated live project for deterministic byte-exact rollback
              for (const uname of orderedUpdates) {
                const ldir = liveDirOf(uname);
                const origMetaBytes = readFileSync(join(ldir, "meta.json"));
                const origProgBytes = readFileSync(join(ldir, "program.ts"));
                const histDir = join(ldir, "history");
                const indexPath = join(histDir, "index.jsonl");
                const origIndexSize = existsSync(indexPath) ? lstatSync(indexPath).size : undefined;
                const origHistFiles = existsSync(histDir) ? new Set(readdirSync(histDir)) : undefined;
                undoStack.push(() => {
                  writeFileSync(join(ldir, "meta.json"), origMetaBytes);
                  writeFileSync(join(ldir, "program.ts"), origProgBytes);
                  if (origHistFiles === undefined) {
                    rmSync(histDir, { recursive: true, force: true });
                  } else {
                    for (const f of readdirSync(histDir)) {
                      if (!origHistFiles.has(f)) rmSync(join(histDir, f), { force: true });
                    }
                    if (origIndexSize === undefined) rmSync(indexPath, { force: true });
                    else if (existsSync(indexPath)) truncateSync(indexPath, origIndexSize);
                  }
                });
              }

              let promoFailedReason: string | undefined;
              try {
                // Phase 1a: Create & validate newly minted companion projects
                for (const cname of checkTree.created) {
                  const cdir = join(candNs, cname);
                  const prog = readFileSync(join(cdir, "program.ts"), "utf-8");
                  const cmeta = JSON.parse(readFileSync(join(cdir, "meta.json"), "utf-8"));
                  const cAcceptsDry = isObj(cmeta.parameters) && ("dryRun" in cmeta.parameters || "dryRun?" in cmeta.parameters);
                  const rawArgs = isObj(cmeta.input?.args) ? cmeta.input.args : undefined;
                  const createArgs = cAcceptsDry && rawArgs?.dryRun === undefined ? { ...(rawArgs ?? {}), dryRun: true } : rawArgs;
                  const targetCreatedDir = join(liveRoot, cname);
                  undoStack.push(() => {
                    rmSync(targetCreatedDir, { recursive: true, force: true });
                  });
                  await createProject(cname, String(cmeta.description ?? cmeta.input?.prompt ?? `Companion project ${cname}`), {
                    program: prog,
                    ...(typeof cmeta.description === "string" && { description: cmeta.description }),
                    ...(isObj(cmeta.parameters) && { parameters: cmeta.parameters }),
                    ...(cmeta.returns !== undefined && { returns: cmeta.returns }),
                    ...(createArgs !== undefined && { args: createArgs }),
                  });
                  if (cAcceptsDry && rawArgs?.dryRun === undefined) {
                    await setForProject(cname, "args.dryRun", undefined);
                  }
                  await syncMetaSettings(cname, cmeta);
                }

                // Phase 1b: Pre-validate (`addVersion` aside) ALL updated projects before flipping ANY live version pointer
                const stagedRollbacks: Array<{
                  uname: string;
                  version?: number;
                  expectedCur: number | undefined;
                  cmeta: Record<string, any>;
                  bmeta: Record<string, any>;
                }> = [];

                for (const uname of orderedUpdates) {
                  const cdir = join(candNs, uname);
                  const bdir = join(baseNs, uname);
                  const cprog = readFileSync(join(cdir, "program.ts"), "utf-8");
                  const bprog = readFileSync(join(bdir, "program.ts"), "utf-8");
                  const cmeta = JSON.parse(readFileSync(join(cdir, "meta.json"), "utf-8"));
                  const bmeta = JSON.parse(readFileSync(join(bdir, "meta.json"), "utf-8"));
                  const expectedCur = baseVersions.get(uname);

                  if (cprog !== bprog || !isDeepStrictEqual(cmeta.parameters, bmeta.parameters)) {
                    const baseAcceptsDry = isObj(bmeta.parameters) && ("dryRun" in bmeta.parameters || "dryRun?" in bmeta.parameters);
                    const candAcceptsDry = isObj(cmeta.parameters) && ("dryRun" in cmeta.parameters || "dryRun?" in cmeta.parameters);
                    const preArmDryRun = baseAcceptsDry && candAcceptsDry && bmeta.input?.args?.dryRun === undefined;
                    if (preArmDryRun) await setForProject(uname, "args.dryRun", "true");
                    try {
                      const { version } = await addVersion(uname, cprog, {
                        detail: "improve-system promotion",
                        ...(typeof cmeta.description === "string" && { description: cmeta.description }),
                        ...(isObj(cmeta.parameters) && { parameters: cmeta.parameters }),
                        ...(cmeta.returns !== undefined && { returns: cmeta.returns }),
                      });
                      stagedRollbacks.push({ uname, version, expectedCur, cmeta, bmeta });
                    } finally {
                      if (preArmDryRun) await setForProject(uname, "args.dryRun", undefined);
                    }
                  } else {
                    stagedRollbacks.push({ uname, expectedCur, cmeta, bmeta });
                  }
                }

                // Phase 2: All validations succeeded -> switch active version pointers and apply meta settings
                for (const item of stagedRollbacks) {
                  if (item.version !== undefined) {
                    await rollbackProject(item.uname, item.version, item.expectedCur !== undefined ? { ifCurrent: item.expectedCur } : undefined);
                  }
                  await syncMetaSettings(item.uname, item.cmeta, item.bmeta);
                }
              } catch (promoErr) {
                for (const undo of undoStack.reverse()) {
                  try { await undo(); } catch { /* best-effort rollback */ }
                }
                promoFailedReason = briefFailure((promoErr as Error)?.message ?? String(promoErr));
              }

              if (promoFailedReason !== undefined) {
                await ctx.done({
                  kept: false,
                  before: holdBase.tally,
                  after: holdCand.tally,
                  shownBefore: shownBase.tally,
                  shownAfter: shownCand.tally,
                  created: checkTree.created,
                  updated: checkTree.updated,
                  why: `Promotion failed validation and rolled back all projects cleanly (${changeSummary}): ${promoFailedReason}`,
                });
              } else {
                const nextGen = (priorLineage.at(-1)?.gen ?? 0) + 1;
                keptState.tried = [];
                keptState.lineage = [
                  ...priorLineage,
                  {
                    gen: nextGen,
                    at: new Date().toISOString().slice(0, 19),
                    summary: `${changeSummary}${typeof (pass1.result as any)?.summary === "string" ? ` (${String((pass1.result as any).summary).slice(0, 160)})` : ""}`,
                    shownBefore: shownBase.tally,
                    shownAfter: shownCand.tally,
                  },
                ];
                const promoteNote = strictlyBetterDeciding
                  ? `deciding ${heldBack.length > 0 ? "heldBack" : "shown"} improved from ${holdBase.tally.ok}/${holdBase.tally.of} (${holdBase.tally.score}) to ${holdCand.tally.ok}/${holdCand.tally.of} (${holdCand.tally.score})`
                  : `shown improved from ${shownBase.tally.ok}/${shownBase.tally.of} (${shownBase.tally.score}) to ${shownCand.tally.ok}/${shownCand.tally.of} (${shownCand.tally.score}) while heldBack held at ${holdCand.tally.ok}/${holdCand.tally.of} (${holdCand.tally.score}) with >=15% lower usage (${holdCandUse.toFixed(4)} vs ${holdBaseUse.toFixed(4)})`;
                await ctx.done({
                  kept: true,
                  before: holdBase.tally,
                  after: holdCand.tally,
                  shownBefore: shownBase.tally,
                  shownAfter: shownCand.tally,
                  created: checkTree.created,
                  updated: checkTree.updated,
                  why: `Promoted staged system (${changeSummary}): ${promoteNote}.`,
                });
              }
            }
          }
        }
      }
    }
  } finally {
    cleanupAll();
  }
}
