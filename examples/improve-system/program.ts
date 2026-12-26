// System-level multi-project co-evolution loop (`examples/improve-system`).
//
// Stages an entry project together with its companion subprojects inside an
// isolated `RunOptions.projectsDir` namespace, evaluates the baseline with
// white-box journal trace digests (`summarizeJournal` / `formatRunDigest`),
// runs one or more architect trajectory branches (`architectBranches`, sharing
// initial diagnosis at $0 via `forkFrom`) equipped with a socket-quarantined
// in-pass micro-trial bridge (`trialSample` / `maxMicroTrials`, where `heldBack`
// is physically unreachable), optionally runs a diagnostic/cost-slimming pass on
// the top `shown` candidate, and promotes atomically to the live `projectsDir()`
// only if a single physically quarantined `heldBack` evaluation improves.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ctx } from "@trama-dev/runtime";
import {
  addVersion,
  createProject,
  deleteProject,
  describeProject,
  ensureOwnProgram,
  formatRunDigest,
  OWN_FIXER,
  OWN_WRITER,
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
import type { Budget, ChildRunDigest, ProgramResult } from "@trama-dev/runtime/runner";

type InputObj = Record<string, unknown>;
interface Tally { ok: number; of: number; score: number }
interface EvalItem {
  input: InputObj;
  ok: boolean;
  score: number;
  notes?: string;
  trace?: string;
  directModels?: string[];
  childRuns?: ChildRunDigest[];
  cost: number;
  tokens: number;
  calls: number;
  failedRun?: string;
}
interface TreeDiff {
  valid: boolean;
  error?: string;
  created: string[];
  updated: string[];
  deleted: string[];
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

const MICRO_TRIAL_CLIENT_SOURCE = (sockPath: string, token: string) => `#!/usr/bin/env node
import { createConnection } from "node:net";

const argv = process.argv.slice(2);
let mode = "trial";
const items = [];
for (const raw of argv) {
  if (raw === "--validate" || raw === "--check" || raw === "-v") {
    mode = "validate";
  } else if (raw.startsWith("--items=")) {
    for (const part of raw.slice(8).split(",")) {
      const n = Number(part.trim());
      if (Number.isInteger(n) && n >= 1) items.push(n);
    }
  } else {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1) items.push(n);
  }
}

const payload = JSON.stringify({ token: ${JSON.stringify(token)}, mode, items }) + "\\n";
const replyRaw = await new Promise((resolve, reject) => {
  const sock = createConnection(${JSON.stringify(sockPath)});
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("connect", () => sock.write(payload));
  sock.on("data", (chunk) => { buf += chunk; });
  sock.on("end", () => resolve(buf));
  sock.on("error", reject);
});
const parsed = JSON.parse(replyRaw.trim());
process.stdout.write(String(parsed.report ?? "") + "\\n");
process.exit(parsed.ok ? 0 : 1);
`;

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
  architectBranches?: unknown;
  slimCalls?: unknown;
  trialSample?: unknown;
  maxMicroTrials?: unknown;
  scoreMode?: unknown;
  runs?: unknown;
  trials?: unknown;
  atMost?: unknown;
  atMostCost?: unknown;
  minScoreDelta?: unknown;
  lockEntryModel?: unknown;
  frozenProjects?: unknown;
  allowPrune?: unknown;
  ask?: unknown;
  runArgs?: unknown;
  runModel?: unknown;
  runBudget?: unknown;
  runMaxRepairAttempts?: unknown;
  runMaking?: unknown;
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
  const frozenList = await parseList<string>(given.frozenProjects, "frozenProjects", (x): x is string => typeof x === "string" && x.trim() !== "");
  const frozenSet = new Set(frozenList.map((s) => s.trim()));
  if (inputs.length + heldBack.length === 0) await ctx.fail('"inputs" (or "heldBack") must contain at least one item.');

  const runs = Number(given.runs ?? 1);
  const trials = Number(given.trials ?? 1);
  const architectBranches = given.architectBranches === undefined || given.architectBranches === ""
    ? 1
    : Number(given.architectBranches);
  const trialSample = given.trialSample === undefined || given.trialSample === ""
    ? 2
    : Number(given.trialSample);
  const maxMicroTrials = given.maxMicroTrials === undefined || given.maxMicroTrials === ""
    ? 2
    : Number(given.maxMicroTrials);
  const scoreModeRaw = given.scoreMode === undefined || given.scoreMode === ""
    ? "strict"
    : String(given.scoreMode).trim();
  if (scoreModeRaw !== "strict" && scoreModeRaw !== "pareto") {
    await ctx.fail(`Invalid "scoreMode" ${JSON.stringify(given.scoreMode)}: expected "strict" or "pareto".`);
  }
  const scoreMode: "strict" | "pareto" = scoreModeRaw === "pareto" ? "pareto" : "strict";

  if (!Number.isInteger(architectBranches) || architectBranches < 1 || architectBranches > 3) {
    await ctx.fail('"architectBranches" must be an integer in 1..3.');
  }
  if (!Number.isInteger(trialSample) || trialSample < 0 || trialSample > 6) {
    await ctx.fail('"trialSample" must be an integer in 0..6.');
  }
  if (!Number.isInteger(maxMicroTrials) || maxMicroTrials < 0 || maxMicroTrials > 4) {
    await ctx.fail('"maxMicroTrials" must be an integer in 0..4.');
  }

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
  const slimCallsOpt = given.slimCalls !== undefined && given.slimCalls !== ""
    ? Math.max(6, Math.floor(Number(given.slimCalls)))
    : undefined;
  const atMost = given.atMost === undefined || given.atMost === "" ? undefined : Number(given.atMost);
  const atMostCost = given.atMostCost === undefined || given.atMostCost === "" ? undefined : Number(given.atMostCost);
  const minScoreDelta = given.minScoreDelta === undefined || given.minScoreDelta === "" ? 0 : Math.max(0, Number(given.minScoreDelta) || 0);
  const parseBool = (raw: unknown, dflt: boolean): boolean => {
    if (raw === undefined || raw === "") return dflt;
    if (typeof raw === "boolean") return raw;
    if (raw === "true") return true;
    if (raw === "false") return false;
    return Boolean(raw);
  };
  const lockEntryModel = parseBool(given.lockEntryModel, false);
  const allowPrune = parseBool(given.allowPrune, true);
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
  const runMaxRepairAttempts = given.runMaxRepairAttempts === undefined || given.runMaxRepairAttempts === ""
    ? 0
    : Number(given.runMaxRepairAttempts);
  if (!Number.isInteger(runMaxRepairAttempts) || runMaxRepairAttempts < 0 || runMaxRepairAttempts > 5) {
    await ctx.fail('"runMaxRepairAttempts" must be an integer in 0..5.');
  }
  const runMaking = parseBool(given.runMaking, false);

  if (!Number.isInteger(runs) || runs < 1) await ctx.fail('"runs" must be an integer >= 1.');
  if (!Number.isInteger(trials) || trials < 0 || trials > 3) await ctx.fail('"trials" must be an integer in 0..3.');
  if (atMost !== undefined && !(Number.isFinite(atMost) && atMost > 0)) await ctx.fail('"atMost" must be > 0.');
  if (atMostCost !== undefined && !(Number.isFinite(atMostCost) && atMostCost > 0)) await ctx.fail('"atMostCost" must be > 0.');

  const liveRoot = projectsDir();
  const resolveLiveOrPath = async (label: string, spec: string): Promise<string> => {
    try {
      if (spec.includes("/") || isAbsolute(spec)) return resolve(spec);
      if (spec === OWN_FIXER || spec === OWN_WRITER) {
        return ensureOwnProgram(spec);
      }
      return resolveProject(spec);
    } catch (err) {
      return ctx.fail(`"${label}" not found: ${(err as Error).message}`);
    }
  };

  const liveTargetDir = await resolveLiveOrPath("project", project);
  const judgeDir = await resolveLiveOrPath("check", check);
  const architectDir = await resolveLiveOrPath("architect", architectName);
  const architectDesc = await describeProject(architectDir).catch(() => null);
  const architectParamKeys = new Set(Object.keys(architectDesc?.parameters ?? {}));
  const architectAccepts = (param: string): boolean =>
    architectParamKeys.size === 0 || architectParamKeys.has(param) || architectParamKeys.has(`${param}?`);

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

  const RESERVED_PROJ_ENTRIES = new Set(["program.ts", "meta.json", "history", "logs", "state.json", "node_modules"]);

  /** Compute a deterministic fingerprint of all non-reserved auxiliary files/subdirectories inside a project directory. */
  const auxTreeDigest = (projDir: string): string => {
    const hash = createHash("sha256");
    const walk = (relDir: string) => {
      const absDir = relDir === "" ? projDir : join(projDir, relDir);
      const entries = readdirSync(absDir).sort();
      for (const ent of entries) {
        if (relDir === "" && (RESERVED_PROJ_ENTRIES.has(ent) || ent.startsWith(".trama-"))) continue;
        const rel = relDir === "" ? ent : `${relDir}/${ent}`;
        const abs = join(projDir, rel);
        const st = lstatSync(abs);
        if (st.isSymbolicLink()) {
          hash.update(`L:${rel}:${readlinkSync(abs)}\0`);
        } else if (st.isDirectory()) {
          hash.update(`D:${rel}\0`);
          walk(rel);
        } else if (st.isFile()) {
          hash.update(`F:${rel}:${st.mode & 0o111}:${st.size}:`);
          hash.update(readFileSync(abs));
          hash.update("\0");
        }
      }
    };
    if (existsSync(projDir)) walk("");
    return hash.digest("hex");
  };

  /** Copy a project cleanly into a sandbox namespace without run history, journals, or state residue. */
  const copyCleanProject = (srcDir: string, dstDir: string) => {
    mkdirSync(dstDir, { recursive: true });
    for (const entry of readdirSync(srcDir)) {
      if (entry === "history" || entry === "logs" || entry === "state.json" || entry === "node_modules" || entry.startsWith(".trama-")) continue;
      cpSync(join(srcDir, entry), join(dstDir, entry), { recursive: true, verbatimSymlinks: true });
    }
  };

  /** Populate a clean projectsDir namespace with `project` + `companions` (and optional architect helper projects). */
  const populateNamespace = (rootSandbox: string, includeArchitectHelpers = false): string => {
    mkdirSync(rootSandbox, { recursive: true });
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
  // Short /tmp socket directory (<= 18 bytes) avoids the 104-byte macOS/BSD Unix domain socket sun_path limit.
  const shortSockDir = mkdtempSync("/tmp/ts-");
  try { chmodSync(shortSockDir, 0o700); } catch { /* ignore */ }
  const trialSockPath = join(shortSockDir, "s");
  const trialToken = randomBytes(24).toString("hex");
  let trialServer: ReturnType<typeof createServer> | undefined;
  const trialConns = new Set<Socket>();
  let cleanedUp = false;
  const cleanupAll = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    process.removeListener("exit", cleanupAll);
    for (const c of trialConns) {
      try { c.destroy(); } catch { /* ignore */ }
    }
    trialConns.clear();
    if (trialServer) {
      try { trialServer.close(); } catch { /* ignore */ }
      trialServer = undefined;
    }
    rmSync(shortSockDir, { recursive: true, force: true });
    rmSync(scratchRoot, { recursive: true, force: true });
  };
  // Ensure synchronous process.exit() inside ctx.fail() / ctx.done() never leaks /tmp staging directories.
  process.once("exit", cleanupAll);

  try {
    const baseBox = join(scratchRoot, "base");
    const candBox = join(scratchRoot, "cand");
    const baseNs = populateNamespace(baseBox, false);
    const candNs = populateNamespace(candBox, false);

    const briefFailure = (reason: string | undefined): string => {
      const lines = String(reason ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
      const errLine = lines.slice(1).find((l) => /^[A-Za-z]*Error: |^\[trama\] /.test(l)) ?? lines[1];
      const thirdLine = lines[2] && lines[2] !== errLine ? lines[2] : undefined;
      return [lines[0], errLine, thirdLine].filter(Boolean).join(" — ").slice(0, 360);
    };

    const reservedHelpers = new Set<string>();
    if (typeof architectArgs.auditWith === "string" && !existsSync(join(baseNs, architectArgs.auditWith)) && existsSync(join(liveRoot, architectArgs.auditWith))) {
      reservedHelpers.add(architectArgs.auditWith);
    }
    const installReservedIn = (nsDir: string) => {
      for (const h of reservedHelpers) {
        if (!existsSync(join(nsDir, h)) && existsSync(join(liveRoot, h))) {
          copyCleanProject(join(liveRoot, h), join(nsDir, h));
        }
      }
    };
    const removeReservedIn = (nsDir: string) => {
      for (const h of reservedHelpers) rmSync(join(nsDir, h), { recursive: true, force: true });
    };

    /** Copy a staged namespace cleanly while excluding reserved architect helpers and transient logs/history. */
    const snapshotCleanNamespace = (srcNs: string, dstBox: string): string => {
      mkdirSync(dstBox, { recursive: true });
      if (sharedNodeModules && !lstatSync(join(dstBox, "node_modules"), { throwIfNoEntry: false })) {
        try { symlinkSync(sharedNodeModules, join(dstBox, "node_modules")); } catch { /* ignore */ }
      }
      const dstNs = join(dstBox, "projects");
      mkdirSync(dstNs, { recursive: true });
      for (const ent of readdirSync(srcNs)) {
        if (ent.startsWith(".") || reservedHelpers.has(ent)) continue;
        const p = join(srcNs, ent);
        try {
          if (!lstatSync(p).isDirectory()) continue;
        } catch {
          continue;
        }
        copyCleanProject(p, join(dstNs, ent));
      }
      return dstNs;
    };

    const baseEntryMeta = JSON.parse(readFileSync(join(baseNs, project, "meta.json"), "utf-8"));
    const unlockedOrigCompanions = new Set<string>();
    for (const cname of companions) {
      if (cname === project || !existsSync(join(baseNs, cname, "meta.json"))) continue;
      try {
        const bcm = JSON.parse(readFileSync(join(baseNs, cname, "meta.json"), "utf-8"));
        if (bcm.model !== undefined && bcm.model !== baseEntryMeta.model) {
          unlockedOrigCompanions.add(cname);
        }
      } catch { /* ignore */ }
    }

    /** Evaluate a staged namespace on a list of inputs, isolating every run in its own throwaway namespace & workspace copy. */
    const evaluateSet = async (sourceNs: string, list: InputObj[], captureTraces: boolean): Promise<{ items: EvalItem[]; tally: Tally }> => {
      const items: EvalItem[] = [];
      for (let idx = 0; idx < list.length; idx++) {
        const inp = list[idx];
        const templateDir = await resolveFromDir(inp);
        for (let r = 0; r < runs; r++) {
          const runBox = mkdtempSync(join(scratchRoot, "eval-"));
          try {
            const evalNs = snapshotCleanNamespace(sourceNs, runBox);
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
              making: runMaking,
              maxRepairAttempts: runMaxRepairAttempts,
              args: { ...(declaresDryRun && { dryRun: false }), ...runArgs, ...inp },
            });
            const hist = await readHistory(evalProjDir, { runs: 1 });
            const lastRun = hist.runs.at(-1);
            const used = lastRun?.used ?? { calls: 0, tokens: 0, cost: 0 };
            let trace: string | undefined;
            let directModels: string[] | undefined;
            let childRuns: ChildRunDigest[] | undefined;
            const dig = (captureTraces || lockEntryModel) ? await summarizeJournal(evalProjDir) : null;
            if (dig) {
              const observedModels = new Set(Object.keys(dig.models).filter((m) => m !== "unknown"));
              const nonCheckChildren = dig.children.filter((ch) => ch.purpose !== "check");
              if (lockEntryModel) {
                const checkedChildDirs = new Set<string>();
                for (const ch of nonCheckChildren) {
                  if (unlockedOrigCompanions.has(ch.project)) continue;
                  const childDir = join(evalNs, ch.project);
                  if (checkedChildDirs.has(childDir) || !existsSync(childDir)) continue;
                  checkedChildDirs.add(childDir);
                  const cDig = await summarizeJournal(childDir).catch(() => null);
                  if (cDig) {
                    for (const cm of Object.keys(cDig.models)) {
                      if (cm !== "unknown") observedModels.add(cm);
                    }
                  }
                }
              }
              directModels = [...observedModels];
              if (captureTraces) {
                childRuns = nonCheckChildren;
                const subLines: string[] = [];
                const seenChildren = new Set<string>();
                for (const ch of childRuns) {
                  if (seenChildren.has(ch.project)) continue;
                  seenChildren.add(ch.project);
                  const childDir = join(evalNs, ch.project);
                  if (!existsSync(childDir)) continue;
                  const cDig = await summarizeJournal(childDir).catch(() => null);
                  if (cDig) {
                    subLines.push(
                      `    subtrace[${ch.project}/${cDig.outcomeKind}]: turns=${cDig.assistantTurns}, tools=${cDig.totalToolCalls}, read=${cDig.filesRead.length}, edited=${cDig.filesWritten.length}, cmds=${cDig.commandsRun.length}`,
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
                directModels,
                childRuns,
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
                directModels,
                childRuns,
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
      const names = readdirSync(nsDir)
        .filter((n) => !n.startsWith(".") && !reservedHelpers.has(n) && existsSync(join(nsDir, n, "meta.json")))
        .sort();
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

    const formatToolAttribution = (nsDir: string, items: EvalItem[], exclude = new Set<string>()): string | undefined => {
      const companionNames = readdirSync(nsDir)
        .filter((n) => !n.startsWith(".") && n !== project && !exclude.has(n) && existsSync(join(nsDir, n, "meta.json")))
        .sort();
      const observedNames = new Set<string>(companionNames);
      for (const it of items) {
        for (const ch of it.childRuns ?? []) {
          if (ch.project !== project && !exclude.has(ch.project)) observedNames.add(ch.project);
        }
      }
      if (observedNames.size === 0 || items.length === 0) return undefined;
      const lines: string[] = [];
      for (const cname of [...observedNames].sort()) {
        let invocations = 0, okRuns = 0, failRuns = 0, calls = 0, tokens = 0, cost = 0, charsSum = 0, charsCount = 0;
        let lastErr: string | undefined;
        const usedScores: number[] = [], unusedScores: number[] = [];
        for (const it of items) {
          const hits = (it.childRuns ?? []).filter((ch) => ch.project === cname);
          if (hits.length > 0) usedScores.push(it.score);
          else unusedScores.push(it.score);
          for (const h of hits) {
            invocations += 1;
            if (h.status === "done") okRuns += 1;
            else {
              failRuns += 1;
              if (h.reason) lastErr = h.reason;
            }
            calls += h.calls;
            tokens += h.tokens;
            cost += h.cost;
            if (typeof h.resultChars === "number") {
              charsSum += h.resultChars;
              charsCount += 1;
            }
          }
        }
        if (invocations === 0) {
          lines.push(`- ${cname}: invoked 0× across 0/${items.length} tasks (unused companion project)`);
          continue;
        }
        const avg = (arr: number[]) => (arr.length === 0 ? "n/a" : (arr.reduce((s, v) => s + v, 0) / arr.length).toFixed(3));
        const meanChars = charsCount > 0 ? `, meanOutput=${Math.round(charsSum / charsCount)} chars` : "";
        const failDetail = failRuns > 0 && lastErr ? ` (last error: ${JSON.stringify(lastErr.slice(0, 120))})` : "";
        lines.push(
          `- ${cname}: invoked ${invocations}× across ${usedScores.length}/${items.length} tasks (${okRuns} ok, ${failRuns} failed${failDetail}), ` +
          `sub-usage=${calls} calls / ${tokens} tokens / $${cost.toFixed(4)}${meanChars}; ` +
          `task mean score when used=${avg(usedScores)} vs unused=${avg(unusedScores)}`,
        );
      }
      return lines.join("\n");
    };

    const lockedEntrySpec = (() => {
      if (typeof runModel === "string" && runModel.trim() !== "") return runModel.trim();
      if (baseEntryMeta.provider && baseEntryMeta.model) return `${baseEntryMeta.provider}/${baseEntryMeta.model}`;
      if (baseEntryMeta.model) return String(baseEntryMeta.model);
      return undefined;
    })();
    const matchesLockedEntryModel = (usedModel: string): boolean => {
      if (!lockedEntrySpec) return true;
      const tail = lockedEntrySpec.includes("/") ? lockedEntrySpec.split("/").slice(1).join("/") : lockedEntrySpec;
      return usedModel === lockedEntrySpec || usedModel === tail || usedModel.endsWith(`/${tail}`);
    };

    const baseProjectNames = readdirSync(baseNs).filter((n) => {
      if (n.startsWith(".")) return false;
      try { return lstatSync(join(baseNs, n)).isDirectory() && existsSync(join(baseNs, n, "meta.json")); } catch { return false; }
    }).sort();

    /** Verify candidate system integrity and diff against baseline (created, updated, and pruned/deleted companions). */
    const validateCandidateTreeIn = async (targetNs: string): Promise<TreeDiff> => {
      const created: string[] = [];
      const updated: string[] = [];
      const deleted: string[] = [];
      const entries = readdirSync(targetNs).filter((n) => {
        if (n.startsWith(".") || reservedHelpers.has(n)) return false;
        try { return lstatSync(join(targetNs, n)).isDirectory(); } catch { return false; }
      });
      if (!entries.includes(project)) return { valid: false, error: `Entry project "${project}" was removed.`, created, updated, deleted };

      const entrySet = new Set(entries);
      for (const bname of baseProjectNames) {
        if (bname !== project && !entrySet.has(bname)) {
          if (frozenSet.has(bname)) {
            return { valid: false, error: `Project "${bname}" is frozen and cannot be deleted.`, created, updated, deleted };
          }
          if (!allowPrune) {
            return { valid: false, error: `Companion project "${bname}" was removed, and allowPrune is false.`, created, updated, deleted };
          }
          deleted.push(bname);
        }
      }

      for (const name of entries.sort()) {
        try { validateProjectName(name); } catch (e) { return { valid: false, error: (e as Error).message, created, updated, deleted }; }
        const cdir = join(targetNs, name);
        if (!existsSync(join(cdir, "meta.json")) || !existsSync(join(cdir, "program.ts"))) {
          return { valid: false, error: `Project "${name}" in staged namespace is missing meta.json or program.ts.`, created, updated, deleted };
        }
        let desc;
        try {
          desc = await withProjectsDir(targetNs, () => describeProject(cdir));
        } catch (e) {
          return { valid: false, error: `Project "${name}" has invalid meta.json: ${(e as Error).message}`, created, updated, deleted };
        }
        const cmeta = JSON.parse(readFileSync(join(cdir, "meta.json"), "utf-8"));
        const refAudit = cmeta.input?.args?.auditWith;
        if (typeof refAudit === "string" && refAudit.trim() !== "" && !entrySet.has(refAudit.trim())) {
          return {
            valid: false,
            error: `Project "${name}" has input.args.auditWith=${JSON.stringify(refAudit)}, which does not exist in the staged projects directory (remove or update the dangling reference).`,
            created,
            updated,
            deleted,
          };
        }
        if (name === project) {
          if (!isDeepStrictEqual(desc.returns ?? null, origTargetDesc.returns ?? null)) {
            return { valid: false, error: `Entry project "${project}" changed its declared returns contract.`, created, updated, deleted };
          }
          const origParams = origTargetDesc.parameters ?? {};
          const nextParams = desc.parameters ?? {};
          for (const [k, v] of Object.entries(origParams)) {
            if (!isDeepStrictEqual(nextParams[k], v)) {
              return { valid: false, error: `Entry project "${project}" altered or removed existing parameter "${k}".`, created, updated, deleted };
            }
          }
          if (cmeta.checkWith !== undefined || cmeta.validateWith !== undefined) {
            return { valid: false, error: `Entry project "${project}" must not set checkWith or validateWith.`, created, updated, deleted };
          }
          if (lockEntryModel && ((cmeta.provider ?? undefined) !== (baseEntryMeta.provider ?? undefined) || (cmeta.model ?? undefined) !== (baseEntryMeta.model ?? undefined))) {
            return {
              valid: false,
              error: `Entry project "${project}" changed provider/model in meta.json (${JSON.stringify(cmeta.provider)}/${JSON.stringify(cmeta.model)} vs locked ${JSON.stringify(baseEntryMeta.provider)}/${JSON.stringify(baseEntryMeta.model)}) while lockEntryModel=true.`,
              created,
              updated,
              deleted,
            };
          }
        }
        const bdir = join(baseNs, name);
        if (!existsSync(bdir)) {
          if (existsSync(join(liveRoot, name))) {
            return {
              valid: false,
              error: `Created companion project "${name}" collides with an existing project in live projectsDir outside this system's companions (choose a different companion name or include "${name}" in companions).`,
              created,
              updated,
              deleted,
            };
          }
          if (lockEntryModel && baseEntryMeta.model !== undefined && cmeta.model !== undefined && cmeta.model !== baseEntryMeta.model) {
            return {
              valid: false,
              error: `Created companion project "${name}" set model=${JSON.stringify(cmeta.model)} instead of locked worker model ${JSON.stringify(baseEntryMeta.model)} while lockEntryModel=true.`,
              created,
              updated,
              deleted,
            };
          }
          created.push(name);
        } else {
          const progChanged = readFileSync(join(cdir, "program.ts"), "utf-8") !== readFileSync(join(bdir, "program.ts"), "utf-8");
          const auxChanged = auxTreeDigest(cdir) !== auxTreeDigest(bdir);
          const bmeta = JSON.parse(readFileSync(join(bdir, "meta.json"), "utf-8"));
          if (
            lockEntryModel &&
            name !== project &&
            bmeta.model === baseEntryMeta.model &&
            ((cmeta.provider ?? undefined) !== (bmeta.provider ?? undefined) || (cmeta.model ?? undefined) !== (bmeta.model ?? undefined))
          ) {
            return {
              valid: false,
              error: `Companion project "${name}" changed provider/model in meta.json (${JSON.stringify(cmeta.provider)}/${JSON.stringify(cmeta.model)} vs locked ${JSON.stringify(bmeta.provider)}/${JSON.stringify(bmeta.model)}) while lockEntryModel=true.`,
              created,
              updated,
              deleted,
            };
          }
          const metaChanged = !isDeepStrictEqual(
            { provider: cmeta.provider, model: cmeta.model, budget: cmeta.budget, args: cmeta.input?.args ?? {}, parameters: cmeta.parameters },
            { provider: bmeta.provider, model: bmeta.model, budget: bmeta.budget, args: bmeta.input?.args ?? {}, parameters: bmeta.parameters },
          );
          if (progChanged || metaChanged || auxChanged) {
            if (frozenSet.has(name)) {
              return {
                valid: false,
                error: `Project "${name}" is frozen and must remain unchanged (revert "${name}" to its baseline files and put your changes in the mutable companion/project).`,
                created,
                updated,
                deleted,
              };
            }
            updated.push(name);
          }
        }
      }
      return { valid: true, created, updated, deleted };
    };

    /**
     * Pre-check whether created/updated projects can pass standalone Trama validation (`createProject` / `addVersion`
     * runs each project with its `meta.json` `input.args` and NO `workspaceDir`, requiring `status === "done"` and a
     * valid `returns` payload unless validation hands off on a child `runProgram` / project-making call).
     */
    const checkStandaloneValidationIn = async (
      targetNs: string,
      tree: { created: string[]; updated: string[] },
      zeroCallOnly = false,
    ): Promise<string | undefined> => {
      const targets = [...tree.created, ...tree.updated];
      for (const tname of targets) {
        const valBox = mkdtempSync(join(scratchRoot, "preval-"));
        try {
          const valNs = snapshotCleanNamespace(targetNs, valBox);
          const tdir = join(valNs, tname);
          const cmeta = JSON.parse(readFileSync(join(tdir, "meta.json"), "utf-8"));
          const acceptsDry = isObj(cmeta.parameters) && ("dryRun" in cmeta.parameters || "dryRun?" in cmeta.parameters);
          const rawArgs = isObj(cmeta.input?.args) ? cmeta.input.args : {};
          const valArgs = acceptsDry && rawArgs.dryRun === undefined ? { ...rawArgs, dryRun: true } : rawArgs;
          const res = await runProgram({
            projectDir: tdir,
            projectsDir: valNs,
            budget: { calls: zeroCallOnly ? 0 : 2 },
            making: false,
            maxRepairAttempts: 0,
            args: valArgs,
            timeout: 30_000,
          });
          if (res.status !== "done") {
            const vDig = await summarizeJournal(tdir).catch(() => null);
            const handedOffToChild = (vDig?.children?.length ?? 0) > 0;
            if (!handedOffToChild) {
              if (zeroCallOnly && /0 of 0 calls to a model made/i.test(res.reason ?? "")) {
                return `Project "${tname}" attempted a live model call during $0 --validate (with default meta.json input.args=${JSON.stringify(valArgs)} and NO workspace). Add a dryRun or empty-args guard so standalone validation exits cleanly via ctx.done(...) at $0 without calling a model.`;
              }
              return `Project "${tname}" failed standalone validation (when run with default meta.json input.args=${JSON.stringify(valArgs)} and NO workspace, as Trama's addVersion/createProject requires during promotion): ${briefFailure(res.reason ?? res.status)}. Ensure "${tname}" returns cleanly via ctx.done(...) matching its declared returns contract (e.g. a no-arg / dry-run guard) before accessing workspace or calling ctx.fail when required runtime arguments are absent.`;
            }
          }
        } finally {
          rmSync(valBox, { recursive: true, force: true });
        }
      }
      return undefined;
    };

    const hasTreeChanges = (tree: { created: string[]; updated: string[]; deleted: string[] }) =>
      tree.created.length + tree.updated.length + tree.deleted.length > 0;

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

      const detectDirectModelViolation = (items: EvalItem[]): string | undefined => {
        if (!lockEntryModel || !lockedEntrySpec) return undefined;
        for (const it of items) {
          for (const m of it.directModels ?? []) {
            if (!matchesLockedEntryModel(m)) {
              return `Entry project "${project}" invoked direct model ${JSON.stringify(m)} inside program.ts, violating lockEntryModel (${JSON.stringify(lockedEntrySpec)}).`;
            }
          }
        }
        return undefined;
      };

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
      const meanDollarCost = (arr: EvalItem[]) => arr.reduce((s, x) => s + x.cost, 0) / Math.max(1, arr.length);
      const shownBaseUse = meanMetric(shownBase.items);
      const shownBaseDollar = meanDollarCost(shownBase.items);
      const shownPriceViolation = (candItems: EvalItem[]): string | undefined => {
        const candDollar = meanDollarCost(candItems);
        if (atMostCost !== undefined && shownBaseDollar > 0 && candDollar > atMostCost * shownBaseDollar) {
          return `Candidate mean cost $${candDollar.toFixed(4)}/task on shown tasks exceeds atMostCost=${atMostCost}× ceiling ($${(shownBaseDollar * atMostCost).toFixed(4)}/task; baseline $${shownBaseDollar.toFixed(4)}/task).`;
        }
        const candUse = meanMetric(candItems);
        if (atMost !== undefined && shownBaseUse > 0 && candUse > atMost * shownBaseUse) {
          return `Candidate mean usage ${candUse.toFixed(4)}/task on shown tasks exceeds atMost=${atMost}× ceiling (${(shownBaseUse * atMost).toFixed(4)}/task; baseline ${shownBaseUse.toFixed(4)}/task).`;
        }
        return undefined;
      };

      const isImprovedOnShown = (candTally: Tally): boolean => {
        if (scoreMode === "pareto") {
          return (
            (candTally.score > shownBase.tally.score + 1e-6 && candTally.ok >= Math.max(0, shownBase.tally.ok - 1)) ||
            (candTally.ok > shownBase.tally.ok && candTally.score >= shownBase.tally.score - 1e-6)
          );
        }
        return (
          candTally.ok > shownBase.tally.ok ||
          (candTally.ok === shownBase.tally.ok && candTally.score > shownBase.tally.score + 1e-6)
        );
      };

      const smokeWorkDir = smokeSourceDir !== undefined ? join(scratchRoot, "smoke-work") : undefined;
      const refreshSmokeWork = () => {
        if (smokeSourceDir !== undefined && smokeWorkDir !== undefined) {
          rmSync(smokeWorkDir, { recursive: true, force: true });
          cpSync(smokeSourceDir, smokeWorkDir, { recursive: true });
        }
      };

      // --- Socket-Quarantined In-Pass Micro-Trial Bridge (`inputs` ONLY; `heldBack` is physically absent!) ---
      const trialScriptPath = join(scratchRoot, "trial-system.mjs");
      writeFileSync(trialScriptPath, MICRO_TRIAL_CLIENT_SOURCE(trialSockPath, trialToken), { mode: 0o700 });

      const activeBranchCtx = { ns: candNs, label: "branch-1", trialsUsed: 0 };
      const microTrialTotals = { runs: 0, validations: 0, evaluatedTasks: 0 };
      let trialQueue: Promise<void> = Promise.resolve();

      // Pre-sort 1-based `shown` task indices from lowest baseline score (`WANTING` first) to highest so default micro-trials target real failures.
      const priorityShownIndices = inputs
        .map((_, idx) => {
          const slice = shownBase.items.slice(idx * runs, (idx + 1) * runs);
          const meanS = slice.reduce((s, x) => s + x.score, 0) / Math.max(1, slice.length);
          const allOk = slice.every((x) => x.ok);
          return { oneBased: idx + 1, allOk, meanS };
        })
        .sort((a, b) => Number(a.allOk) - Number(b.allOk) || a.meanS - b.meanS || a.oneBased - b.oneBased)
        .map((x) => x.oneBased);

      const handleMicroTrialRequest = async (req: { mode?: unknown; items?: unknown }): Promise<{ ok: boolean; report: string }> => {
        const snapBox = mkdtempSync(join(scratchRoot, "mtrial-"));
        try {
          const snapNs = snapshotCleanNamespace(activeBranchCtx.ns, snapBox);
          const tree = await validateCandidateTreeIn(snapNs);
          if (!tree.valid) {
            microTrialTotals.validations += 1;
            return {
              ok: false,
              report: `[trial-system] STRUCTURAL VALIDATION FAILED ($0 check, 0/${maxMicroTrials} trial quota used):\n${tree.error}`,
            };
          }
          const deltaLabel = `created=[${tree.created.join(", ")}], updated=[${tree.updated.join(", ")}]${tree.deleted.length > 0 ? `, deleted=[${tree.deleted.join(", ")}]` : ""}`;
          if (!hasTreeChanges(tree)) {
            microTrialTotals.validations += 1;
            return {
              ok: true,
              report: `[trial-system] NO CHANGES DETECTED ($0 check, ${activeBranchCtx.trialsUsed}/${maxMicroTrials} trial quota used): staged projects are identical to baseline.`,
            };
          }
          const isValidateOnly = req.mode === "validate" || trialSample === 0 || maxMicroTrials === 0 || inputs.length === 0;
          const standaloneErr = await checkStandaloneValidationIn(snapNs, tree, isValidateOnly);
          if (standaloneErr !== undefined) {
            microTrialTotals.validations += 1;
            return {
              ok: false,
              report: `[trial-system] STANDALONE VALIDATION FAILED ($0 check, 0/${maxMicroTrials} trial quota used):\n${standaloneErr}`,
            };
          }
          if (isValidateOnly) {
            microTrialTotals.validations += 1;
            return {
              ok: true,
              report: `[trial-system] STRUCTURAL & STANDALONE VALIDATION PASSED ($0, ${deltaLabel}).`,
            };
          }
          if (activeBranchCtx.trialsUsed >= maxMicroTrials) {
            return {
              ok: false,
              report: `[trial-system] Live micro-trial quota reached (${activeBranchCtx.trialsUsed}/${maxMicroTrials} used on ${activeBranchCtx.label}); structural & standalone checks PASSED (${deltaLabel}). Finalize your changes and call finish.`,
            };
          }

          // Parent budget safety guard: ensure improve-system retains enough top-level calls for full shown + heldBack evaluation.
          const u = await ctx.usage().catch(() => null);
          const remTopCalls = u?.remaining?.calls;
          const perEvalCalls = Math.max(1, Number(runBudget?.calls ?? 2));
          const neededForFullGate = (inputs.length + heldBack.length) * runs * perEvalCalls + 4;
          if (remTopCalls !== undefined && remTopCalls < neededForFullGate + trialSample * perEvalCalls) {
            return {
              ok: true,
              report: `[trial-system] STRUCTURAL & STANDALONE VALIDATION PASSED (${deltaLabel}); skipping live micro-trial to preserve remaining evaluation call budget (${remTopCalls} calls left). Call finish when ready.`,
            };
          }

          const requested = Array.isArray(req.items)
            ? req.items.map((x) => Number(x)).filter((n) => Number.isInteger(n) && n >= 1 && n <= inputs.length)
            : [];
          const chosenOneBased: number[] = [];
          for (const idx of [...requested, ...priorityShownIndices]) {
            if (chosenOneBased.length >= Math.min(trialSample, inputs.length)) break;
            if (!chosenOneBased.includes(idx)) chosenOneBased.push(idx);
          }

          activeBranchCtx.trialsUsed += 1;
          microTrialTotals.runs += 1;
          microTrialTotals.evaluatedTasks += chosenOneBased.length;

          const subInputs = chosenOneBased.map((i) => inputs[i - 1]);
          const subEval = await evaluateSet(snapNs, subInputs, true);
          const modelErr = detectDirectModelViolation(subEval.items);
          if (modelErr) {
            return {
              ok: false,
              report: `[trial-system] MODEL LOCK VIOLATION (${activeBranchCtx.trialsUsed}/${maxMicroTrials} quota used):\n${modelErr}`,
            };
          }

          const reportLines: string[] = [
            `[trial-system] Micro-trial ${activeBranchCtx.trialsUsed}/${maxMicroTrials} on ${chosenOneBased.length} shown training task(s) (${deltaLabel}):`,
          ];
          let baseScoreSum = 0, candScoreSum = 0, baseCostSum = 0, candCostSum = 0;
          for (let k = 0; k < chosenOneBased.length; k++) {
            const oneBased = chosenOneBased[k];
            const bSlice = shownBase.items.slice((oneBased - 1) * runs, oneBased * runs);
            const cSlice = subEval.items.slice(k * runs, (k + 1) * runs);
            const bIt = bSlice[0];
            const cIt = cSlice[0];
            if (!bIt || !cIt) continue;
            baseScoreSum += bIt.score;
            candScoreSum += cIt.score;
            baseCostSum += bIt.cost;
            candCostSum += cIt.cost;
            reportLines.push(
              `\n--- Shown Task #${oneBased} (${JSON.stringify(bIt.input)}) ---`,
              `  Baseline : ${bIt.ok ? "GOOD" : "WANTING"} (score=${bIt.score}, calls=${bIt.calls}, cost=$${bIt.cost.toFixed(4)})${bIt.notes ? ` | ${bIt.notes}` : ""}`,
              `  Candidate: ${cIt.ok ? "GOOD" : "WANTING"} (score=${cIt.score}, calls=${cIt.calls}, cost=$${cIt.cost.toFixed(4)})${cIt.notes ? ` | ${cIt.notes}` : ""}`,
              ...(cIt.trace ? [`  Candidate trace:\n   ${cIt.trace}`] : []),
            );
          }
          const denom = Math.max(1, chosenOneBased.length);
          const costRatioStr = baseCostSum > 0 ? `${(candCostSum / baseCostSum).toFixed(2)}× baseline` : `$${(candCostSum / denom).toFixed(4)}/task`;
          const costWarn = atMostCost !== undefined && baseCostSum > 0 && candCostSum > atMostCost * baseCostSum
            ? ` [WARNING: exceeds atMostCost=${atMostCost}× ceiling!]`
            : "";
          reportLines.push(
            `\n[trial-system summary] Sampled mean score: ${(baseScoreSum / denom).toFixed(4)} -> ${(candScoreSum / denom).toFixed(4)} (delta ${((candScoreSum - baseScoreSum) / denom >= 0 ? "+" : "") + ((candScoreSum - baseScoreSum) / denom).toFixed(4)}); sampled cost: ${costRatioStr}${costWarn}.`,
          );
          return { ok: true, report: reportLines.join("\n").slice(0, 12_000) };
        } finally {
          rmSync(snapBox, { recursive: true, force: true });
        }
      };

      trialServer = createServer({ allowHalfOpen: true }, (conn) => {
        trialConns.add(conn);
        conn.on("close", () => trialConns.delete(conn));
        let buf = "";
        conn.setEncoding("utf8");
        conn.on("data", (chunk) => {
          buf += chunk;
          if (buf.length > 65_536) {
            conn.destroy();
            return;
          }
          const nl = buf.indexOf("\n");
          if (nl < 0) return;
          const line = buf.slice(0, nl).trim();
          buf = "";
          trialQueue = trialQueue.then(async () => {
            let resp: { ok: boolean; report: string };
            try {
              const parsed = line ? JSON.parse(line) : {};
              const givenToken = isObj(parsed) && typeof parsed.token === "string" ? parsed.token : "";
              const tokenOk = givenToken.length === trialToken.length &&
                timingSafeEqual(Buffer.from(givenToken, "utf8"), Buffer.from(trialToken, "utf8"));
              if (!tokenOk) {
                resp = { ok: false, report: "[trial-system] error: unauthorized socket client." };
              } else {
                resp = await handleMicroTrialRequest(isObj(parsed) ? parsed : {});
              }
            } catch (err) {
              resp = { ok: false, report: `[trial-system] error: ${(err as Error)?.message ?? String(err)}` };
            }
            try {
              conn.end(JSON.stringify(resp) + "\n");
            } catch {
              /* client disconnected */
            }
          });
        });
        conn.on("error", () => { /* ignore */ });
      });
      await new Promise<void>((res, rej) => {
        trialServer!.once("error", rej);
        trialServer!.listen(trialSockPath, () => res());
      });
      trialServer.unref();
      try { chmodSync(trialSockPath, 0o600); } catch { /* ignore */ }

      const buildArchitectPrompt = (manifestNs: string, extraDiagnostic?: string): string => {
        const toolAttr = formatToolAttribution(manifestNs, shownBase.items, reservedHelpers);
        const microTrialDoc = trialSample > 0 && maxMicroTrials > 0 && inputs.length > 0
          ? `In-pass verification & micro-trial tool (strongly recommended before calling finish):\n` +
            `- $0 structural + standalone contract validation (unlimited): \`node ${JSON.stringify(trialScriptPath)} --validate\`\n` +
            `- Live white-box micro-trial on up to ${Math.min(trialSample, inputs.length)} shown training task(s) (at most ${maxMicroTrials}× per pass; defaults to lowest-scoring WANTING shown tasks, or pass 1-based task numbers e.g. \`1 2\`): \`node ${JSON.stringify(trialScriptPath)}\` or \`node ${JSON.stringify(trialScriptPath)} 1 2\`\n` +
            `  Returns side-by-side Baseline vs Candidate scores, judge feedback, white-box execution traces, and cost ratio so you can verify your hypothesis actually improves shown failures (and revert or mend regressions) before calling finish!`
          : `$0 structural + standalone contract validation tool: \`node ${JSON.stringify(trialScriptPath)} --validate\``;

        return [
          `You are evolving a multi-project Trama agent system inside an isolated staged projects directory (your current workspace AND your active Trama projectsDir).`,
          `Entry project being evaluated: "${project}" (external contract parameters=${JSON.stringify(origTargetDesc.parameters ?? null)}, returns=${JSON.stringify(origTargetDesc.returns ?? null)} — DO NOT break "${project}"'s external parameters/returns contract, and NEVER set checkWith or validateWith on "${project}").`,
          ...(lockEntryModel
            ? [`Model lock constraint (lockEntryModel=true): DO NOT change "${project}"'s provider or model in "${project}/meta.json" (locked to ${JSON.stringify(lockedEntrySpec ?? "baseline")}) and DO NOT override "${project}"'s direct agent calls to use a different model. Achieve improvements through companion subprograms, pruning bad/obsolete tools, and harness scheduling.`]
            : []),
          ...(frozenSet.size > 0
            ? [`Frozen project constraint: DO NOT modify or delete ${[...frozenSet].map((s) => JSON.stringify(s)).join(", ")} — put all improvements in the mutable project(s).`]
            : []),
          ...(atMostCost !== undefined
            ? [`Cost ceiling (atMostCost=${atMostCost}×): candidate mean dollar cost per task must stay <= ${atMostCost}× baseline ($${((shownBase.items.reduce((s, x) => s + x.cost, 0) / Math.max(1, shownBase.items.length)) * atMostCost).toFixed(4)}/task).`]
            : []),
          ...(ask ? [`Goal / architectural focus:\n${ask}`] : []),
          `Current projects in this staged system:\n${formatManifest(manifestNs)}`,
          ...(toolAttr !== undefined ? [`Companion project white-box attribution across shown tasks:\n${toolAttr}`] : []),
          ...(runBudget !== undefined ? [`Per-task evaluation budget cap enforced on every run of "${project}": ${JSON.stringify(runBudget)} (shared across "${project}" and any child subprograms it invokes).`] : []),
          ...(smokeWorkDir !== undefined
            ? [`Disposable public smoke-test workspace: ${JSON.stringify(smokeWorkDir)} (reset automatically after your pass — use it to dry-run any new companion subprograms or "${project}" end-to-end instead of hand-building dummy repositories or searching outside your workspace).`]
            : []),
          microTrialDoc,
          `Architect pass budget: at most ${architectTurns} turns${budgetCalls !== undefined ? ` (${budgetCalls} total model calls shared across your turns, any subprogram smoke runs, and any pre-finish audit)` : ""} — place any temporary scratch files in /tmp (or delete them before finishing), run \`node ${JSON.stringify(trialScriptPath)}\` to test your candidate on shown failures once your edits compile, and call finish before turns run out.`,
          `Baseline evaluation of "${project}" on shown training tasks (${shownBase.tally.ok}/${shownBase.tally.of} good, mean score ${shownBase.tally.score}):\n${formatItems(shownBase.items)}`,
          ...(priorLineage.length > 0
            ? [`Previously promoted generations already active in this staged system (preserve and build upon their gains rather than reverting them):\n${priorLineage.map((g) => `- Gen ${g.gen} [${g.at}]: shown ${g.shownBefore.ok}/${g.shownBefore.of} (${g.shownBefore.score}) -> ${g.shownAfter.ok}/${g.shownAfter.of} (${g.shownAfter.score}) — ${g.summary}`).join("\n")}`]
            : []),
          ...(priorTried.length > 0
            ? [`Previously rejected system candidates from the current baseline (do NOT repeat these unsuccessful approaches):\n${priorTried.map((t, idx) => `${idx + 1}. [${t.at}] shown=${t.shown.ok}/${t.shown.of} (score ${t.shown.score})${t.outcome ? ` [${t.outcome}]` : ""} — ${t.summary}`).join("\n")}`]
            : []),
          ...(extraDiagnostic ? [extraDiagnostic] : []),
          `What you can evolve in this staged directory:`,
          `1. Create new specialized companion subprograms (<new-name>/program.ts + <new-name>/meta.json, or via make_program) — e.g. zero-cost deterministic TypeScript static analyzers / call-graph impact slicers / stateful invariant verifiers, or budgeted clean-context reviewers.`,
          `2. Upgrade existing companion subprograms or "${project}/program.ts" and wire them via default arguments in "${project}/meta.json" ("input.args") or program logic.`,
          ...(allowPrune
            ? [`3. Prune unused, broken, bloated, or stale companion subprograms (via remove_program or trama delete <name>, and remove any references to them from "${project}") so obsolete tools do not waste calls, context, or mislead "${project}".`]
            : []),
          `${allowPrune ? "4" : "3"}. Generalize strictly across unseen repositories and domains: NEVER hardcode task names, fixture file paths, or benchmark answers (promotion is decided solely on unseen held-back tasks!).`,
          `${allowPrune ? "5" : "4"}. Validate every new or modified project (run \`node ${JSON.stringify(trialScriptPath)} --validate\` or a live micro-trial, ensure every project finishes cleanly via ctx.done(...) when run standalone with its meta.json input.args and no workspace, and delete any temporary files you create inside the staged projects directory) before calling finish.`,
          `Trama Runtime API reference for programs:\n${programApi()}`,
        ].join("\n\n");
      };

      /** Inspect an architect run's journal to find how many initial read-only diagnosis model turns can be replayed at $0 via `forkFrom`. */
      const findSafeDiagnosisForkCut = (runId: string | undefined): number => {
        if (!runId) return 0;
        const jPath = join(architectDir, "logs", "journal", `${runId}.jsonl`);
        if (!existsSync(jPath)) return 0;
        try {
          const lines = readFileSync(jPath, "utf-8").split("\n").filter(Boolean);
          const records = lines.map((l) => JSON.parse(l));
          const okResults = new Set<number>();
          for (const rec of records) {
            if (rec.kind === "result" && rec.ok === true && typeof rec.seq === "number") {
              okResults.add(rec.seq);
            }
          }
          let confirmedReadOnlyTurns = 0;
          let pendingTurnCount = 0;
          let endedCleanlyWithoutMutation = true;
          for (const rec of records) {
            if (rec.kind !== "call" || typeof rec.endpoint !== "string") continue;
            const ep = rec.endpoint;
            if (
              ep === "/workspace/write" ||
              ep === "/tools/write" ||
              ep.startsWith("/project/create") ||
              ep.startsWith("/project/update") ||
              ep.startsWith("/project/delete") ||
              ep.startsWith("/project/version") ||
              ep.startsWith("/project/rollback") ||
              ep.startsWith("/project/set")
            ) {
              endedCleanlyWithoutMutation = false;
              break;
            }
            if (ep === "/workspace/shell" || ep === "/tools/shell") {
              const cmd = String(rec.request?.command ?? "");
              const isTurn1Preload = cmd.includes("git init -q --bare") || cmd.includes("-exec cksum");
              if (
                !isTurn1Preload &&
                (cmd.includes("trial-system.mjs") ||
                  /\b(python3?\b|node\s+-e|sed\s+-i|tee\s+|rm\s+|mv\s+|cp\s+|tar\s+|mktemp\b|trama\s+(create|update|delete|set|rollback))\b/.test(cmd) ||
                  /(?:^|[^0-9>&])>>?\s*\S/.test(cmd))
              ) {
                endedCleanlyWithoutMutation = false;
                break;
              }
            }
            if ((ep === "/agent/complete" || ep === "/agent/instruct" || ep === "/agent/generate") && okResults.has(rec.seq)) {
              confirmedReadOnlyTurns = pendingTurnCount;
              if (confirmedReadOnlyTurns >= 3) break;
              pendingTurnCount = confirmedReadOnlyTurns + 1;
            }
          }
          if (endedCleanlyWithoutMutation) confirmedReadOnlyTurns = Math.min(3, pendingTurnCount);
          return Math.min(3, confirmedReadOnlyTurns);
        } catch {
          return 0;
        }
      };

      const runArchitectOnNamespace = async (
        targetNs: string,
        branchLabel: string,
        promptText: string,
        opts?: {
          budgetOverride?: Budget;
          turnsOverride?: number;
          forkFromRun?: string;
          forkModelCalls?: number;
          branchNote?: string;
        },
      ): Promise<{ res: ProgramResult; runId?: string }> => {
        refreshSmokeWork();
        installReservedIn(targetNs);
        activeBranchCtx.ns = targetNs;
        activeBranchCtx.label = branchLabel;
        activeBranchCtx.trialsUsed = 0;
        const effBudget = opts?.budgetOverride ?? architectBudget;
        const effTurns = opts?.turnsOverride ?? architectTurns;
        const useFork =
          opts?.forkFromRun !== undefined &&
          opts.forkModelCalls !== undefined &&
          opts.forkModelCalls >= 1 &&
          opts.branchNote !== undefined &&
          architectAccepts("branchNote") &&
          architectAccepts("branchAtTurn");
        try {
          const res = await runProgram({
            projectDir: architectDir,
            projectsDir: targetNs,
            workspaceDir: targetNs,
            making: true,
            maxRepairAttempts: 0,
            ...(architectModel !== undefined && { model: architectModel }),
            ...(effBudget !== undefined && { budget: effBudget }),
            ...(useFork && {
              forkFrom: {
                run: opts!.forkFromRun!,
                modelCalls: opts!.forkModelCalls!,
                reapplyWrites: true,
                liveOnMismatch: true,
              },
            }),
            args: {
              ...architectArgs,
              task: useFork || !opts?.branchNote ? promptText : `${promptText}\n\n${opts.branchNote}`,
              ...(architectAccepts("turns") && {
                turns: useFork ? Math.max(effTurns, opts!.forkModelCalls! + effTurns - 1) : effTurns,
              }),
              ...(useFork && {
                branchNote: opts!.branchNote!,
                branchAtTurn: opts!.forkModelCalls! + 1,
              }),
            },
          });
          const hist = await readHistory(architectDir, { runs: 1 }).catch(() => ({ runs: [] }));
          return { res, runId: hist.runs.at(-1)?.run };
        } finally {
          removeReservedIn(targetNs);
          if (smokeWorkDir !== undefined) rmSync(smokeWorkDir, { recursive: true, force: true });
        }
      };

      const retryCallsCap = slimCallsOpt !== undefined && Number.isFinite(slimCallsOpt)
        ? slimCallsOpt
        : budgetCalls !== undefined
          ? Math.max(10, Math.min(14, Math.ceil(budgetCalls * 0.65)))
          : undefined;
      const retryBudget: Budget | undefined = architectBudget !== undefined && retryCallsCap !== undefined
        ? { ...architectBudget, calls: retryCallsCap }
        : retryCallsCap !== undefined
          ? { calls: retryCallsCap }
          : architectBudget;
      const retryTurns = retryCallsCap !== undefined
        ? Math.max(4, retryCallsCap - auditReserveCalls)
        : Math.min(architectTurns, 12);

      // --- Stage I Meta-Level Trajectory Exploration (`1..architectBranches` via Stage 3 `forkFrom`) ---
      interface BranchOutcome {
        label: string;
        ns: string;
        passRes: ProgramResult;
        budgetStopped: boolean;
        tree: TreeDiff;
        shown?: { items: EvalItem[]; tally: Tally };
        crashed?: boolean;
        improvedShown?: boolean;
        standaloneErr?: string;
        priceErr?: string;
        cleanReady?: boolean;
      }

      const basePrompt = buildArchitectPrompt(candNs);
      const branchOutcomes: BranchOutcome[] = [];
      let branch1RunId: string | undefined;
      let sharedForkCut = 0;

      for (let b = 1; b <= architectBranches; b++) {
        // Check top-level budget before spawning additional architect branches
        if (b >= 2) {
          const uNow = await ctx.usage().catch(() => null);
          const remCalls = uNow?.remaining?.calls;
          const perEvalCalls = Math.max(1, Number(runBudget?.calls ?? 2));
          const minNeeded = (inputs.length * 2 + heldBack.length) * runs * perEvalCalls + (budgetCalls ?? 8);
          if (remCalls !== undefined && remCalls < minNeeded) break;
        }

        const branchLabel = `branch-${b}`;
        const bNs = b === 1 && architectBranches === 1
          ? candNs
          : populateNamespace(join(scratchRoot, `cand-b${b}`), false);

        let branchNote: string | undefined;
        if (b >= 2) {
          const prevDescriptions = branchOutcomes.map((bo) => {
            const delta = hasTreeChanges(bo.tree)
              ? `created=[${bo.tree.created.join(", ")}], updated=[${bo.tree.updated.join(", ")}]${bo.tree.deleted.length > 0 ? `, deleted=[${bo.tree.deleted.join(", ")}]` : ""}`
              : "no valid edits";
            const sum = typeof (bo.passRes.result as Record<string, unknown> | undefined)?.summary === "string"
              ? ` — ${String((bo.passRes.result as Record<string, unknown>).summary).slice(0, 180)}`
              : "";
            return `${bo.label} (${delta}${sum})`;
          }).join("; ");
          branchNote =
            `[META-EVOLUTION ORTHOGONAL BRANCH ${b}/${architectBranches}] Earlier branch(es) already explored: ${prevDescriptions}. ` +
            `Take a genuinely ORTHOGONAL architectural direction on this clean baseline copy — for example, if Branch 1 modified prompt/gate rules in one project, ` +
            `have this branch target multi-branch budget/cascade scheduling, arbitration logic, or synthesize a focused $0 deterministic companion subprogram. ` +
            `Verify your candidate on shown failures with \`node ${JSON.stringify(trialScriptPath)}\` before calling finish.`;
        }

        const { res: passRes, runId } = await runArchitectOnNamespace(
          bNs,
          branchLabel,
          basePrompt,
          b >= 2
            ? {
                forkFromRun: branch1RunId,
                forkModelCalls: sharedForkCut,
                branchNote,
              }
            : undefined,
        );

        if (b === 1) {
          branch1RunId = runId;
          if (architectBranches >= 2) {
            sharedForkCut = findSafeDiagnosisForkCut(branch1RunId);
          }
        }

        const budgetStopped = passRes.status !== "done" && /The budget is spent:|asked \d+ times and did not say it was done/i.test(passRes.reason ?? "");
        const tree = await validateCandidateTreeIn(bNs);
        branchOutcomes.push({ label: branchLabel, ns: bNs, passRes, budgetStopped, tree });
      }

      // Evaluate valid changed branches in a `shown` tournament (before ever touching `heldBack`!)
      for (const bo of branchOutcomes) {
        if (bo.passRes.status !== "done" && !(bo.budgetStopped && bo.tree.valid && hasTreeChanges(bo.tree))) {
          continue;
        }
        if (!bo.tree.valid || !hasTreeChanges(bo.tree)) continue;
        const sh = await evaluateSet(bo.ns, inputs, true);
        const modelViolation = detectDirectModelViolation(sh.items);
        if (modelViolation) {
          bo.tree = { ...bo.tree, valid: false, error: modelViolation };
          bo.shown = sh;
          continue;
        }
        bo.shown = sh;
        bo.crashed = sh.items.some((x) => x.failedRun !== undefined);
        bo.improvedShown = isImprovedOnShown(sh.tally);
        bo.standaloneErr = (!bo.crashed && bo.improvedShown) ? await checkStandaloneValidationIn(bo.ns, bo.tree) : undefined;
        bo.priceErr = (!bo.crashed && bo.improvedShown && bo.standaloneErr === undefined) ? shownPriceViolation(sh.items) : undefined;
        bo.cleanReady = !bo.crashed && Boolean(bo.improvedShown) && bo.standaloneErr === undefined && bo.priceErr === undefined;
      }

      const rankBranch = (a: BranchOutcome, b: BranchOutcome): number => {
        const tierOf = (x: BranchOutcome): number => {
          if (x.cleanReady) return 5;
          if (x.shown !== undefined && x.tree.valid && !x.crashed && x.improvedShown) return 4;
          if (x.shown !== undefined && x.tree.valid) return 3;
          if (hasTreeChanges(x.tree) || !x.tree.valid) return 2;
          if (x.passRes.status === "done") return 1;
          return 0;
        };
        const ta = tierOf(a), tb = tierOf(b);
        if (ta !== tb) return tb - ta;
        if (a.shown && b.shown) {
          if (scoreMode === "pareto") {
            if (Math.abs(a.shown.tally.score - b.shown.tally.score) > 1e-6) return b.shown.tally.score - a.shown.tally.score;
            if (a.shown.tally.ok !== b.shown.tally.ok) return b.shown.tally.ok - a.shown.tally.ok;
          } else {
            if (a.shown.tally.ok !== b.shown.tally.ok) return b.shown.tally.ok - a.shown.tally.ok;
            if (Math.abs(a.shown.tally.score - b.shown.tally.score) > 1e-6) return b.shown.tally.score - a.shown.tally.score;
          }
          const ca = meanDollarCost(a.shown.items), cb = meanDollarCost(b.shown.items);
          if (Math.abs(ca - cb) > 1e-7) return ca - cb;
        }
        return 0;
      };

      const chosenBranch = [...branchOutcomes].sort(rankBranch)[0]!;
      const winningBranchLabel = chosenBranch.label;
      if (chosenBranch.ns !== candNs) {
        rmSync(candNs, { recursive: true, force: true });
        cpSync(chosenBranch.ns, candNs, { recursive: true, verbatimSymlinks: true });
      }

      const pass1 = chosenBranch.passRes;
      const budgetStopOnPass1 = chosenBranch.budgetStopped;
      if (pass1.status !== "done" && !(budgetStopOnPass1 && chosenBranch.tree.valid && hasTreeChanges(chosenBranch.tree))) {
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
          branchesExplored: branchOutcomes.length,
          winningBranch: winningBranchLabel,
          microTrials: microTrialTotals,
          why: `Architect pass did not complete: ${pass1.reason ?? pass1.status}`,
        });
      } else {
        let checkTree = chosenBranch.tree;
        let shownCand = chosenBranch.shown;

        for (let t = 0; t < trials; t++) {
          let diag: string | undefined;
          let priceSnapshotDir: string | undefined;
          if (!checkTree.valid) {
            diag = `Diagnostic trial #${t + 1} failed structural validation: ${checkTree.error}\nFix the project structure/contract, verify with \`node ${JSON.stringify(trialScriptPath)} --validate\`, and call finish.`;
          } else if (!hasTreeChanges(checkTree)) {
            break;
          } else {
            shownCand ??= await evaluateSet(candNs, inputs, true);
            const modelViolation = detectDirectModelViolation(shownCand.items);
            if (modelViolation) {
              checkTree = { ...checkTree, valid: false, error: modelViolation };
              diag = `Diagnostic trial #${t + 1} violated lockEntryModel: ${modelViolation}\nRevert the direct model override in "${project}/program.ts" and call finish.`;
            } else {
              const crashed = shownCand.items.some((x) => x.failedRun !== undefined);
              const improvedShown = isImprovedOnShown(shownCand.tally);
              const standaloneErr = (!crashed && improvedShown) ? await checkStandaloneValidationIn(candNs, checkTree) : undefined;
              const priceErr = (!crashed && improvedShown && standaloneErr === undefined) ? shownPriceViolation(shownCand.items) : undefined;
              const stagedTouched = [...checkTree.created, ...checkTree.updated];
              const focusedNote = stagedTouched.length > 0
                ? `\n\nNote: Your staged changes from Pass 1 are ALREADY in place in [${stagedTouched.join(", ")}]. Apply targeted edits directly to those files and call finish within ${retryTurns} turns without re-exploring unchanged files.`
                : "";
              if (!crashed && improvedShown && standaloneErr === undefined && priceErr === undefined) break;
              if (standaloneErr !== undefined) {
                diag = `Diagnostic trial #${t + 1} improved shown training tasks to ${shownCand.tally.ok}/${shownCand.tally.of} (mean score ${shownCand.tally.score}), BUT cannot be promoted yet:\n${standaloneErr}${focusedNote}\n\nPreserve your working task logic, add the standalone validation guard, verify with \`node ${JSON.stringify(trialScriptPath)} --validate\`, and call finish.`;
              } else if (priceErr !== undefined) {
                priceSnapshotDir = mkdtempSync(join(scratchRoot, "overprice-cand-"));
                cpSync(candNs, priceSnapshotDir, { recursive: true, verbatimSymlinks: true });
                const candAttr = formatToolAttribution(candNs, shownCand.items, reservedHelpers);
                diag = `Diagnostic trial #${t + 1} improved shown training tasks from ${shownBase.tally.ok}/${shownBase.tally.of} (${shownBase.tally.score}) to ${shownCand.tally.ok}/${shownCand.tally.of} (${shownCand.tally.score}), BUT violated the cost/usage budget ceiling:\n${priceErr}\n\nPer-task shown evaluation:\n${formatItems(shownCand.items)}${candAttr ? `\n\nCandidate companion attribution:\n${candAttr}` : ""}${focusedNote}\n\nPreserve your accuracy improvements while slimming per-task cost below the ceiling (e.g. skip unnecessary extra branches/sub-runs when the draft already passes and covered active modules, trim large prompt payloads, or replace paid helper calls with $0 deterministic TypeScript checks), verify cleanly, and call finish.`;
              } else {
                const candAttr = formatToolAttribution(candNs, shownCand.items, reservedHelpers);
                diag = `Diagnostic trial #${t + 1} of your staged system on the shown training tasks scored ${shownCand.tally.ok}/${shownCand.tally.of} good (mean score ${shownCand.tally.score}) vs baseline ${shownBase.tally.ok}/${shownBase.tally.of} (${shownBase.tally.score}):\n${formatItems(shownCand.items)}${candAttr ? `\n\nCandidate companion attribution:\n${candAttr}` : ""}${focusedNote}\n\nInspect the failure traces above, mend any runtime/wiring bug or missed cross-module/stateful check, verify cleanly, and call finish.`;
              }
            }
          }
          const { res: retryPass } = await runArchitectOnNamespace(
            candNs,
            `${winningBranchLabel}-retry-${t + 1}`,
            buildArchitectPrompt(candNs, diag),
            { budgetOverride: retryBudget, turnsOverride: retryTurns },
          );
          if (retryPass.status !== "done" && !/The budget is spent:|asked \d+ times and did not say it was done/i.test(retryPass.reason ?? "")) {
            if (priceSnapshotDir !== undefined) {
              rmSync(candNs, { recursive: true, force: true });
              cpSync(priceSnapshotDir, candNs, { recursive: true, verbatimSymlinks: true });
              rmSync(priceSnapshotDir, { recursive: true, force: true });
            }
            break;
          }
          const nextTree = await validateCandidateTreeIn(candNs);
          if (!nextTree.valid && priceSnapshotDir !== undefined) {
            rmSync(candNs, { recursive: true, force: true });
            cpSync(priceSnapshotDir, candNs, { recursive: true, verbatimSymlinks: true });
            rmSync(priceSnapshotDir, { recursive: true, force: true });
            checkTree = await validateCandidateTreeIn(candNs);
            break;
          }
          if (priceSnapshotDir !== undefined) rmSync(priceSnapshotDir, { recursive: true, force: true });
          checkTree = nextTree;
          shownCand = undefined;
        }

        if (checkTree.valid && hasTreeChanges(checkTree) && shownCand === undefined) {
          shownCand = await evaluateSet(candNs, inputs, lockEntryModel);
        }
        const finalModelViolation = shownCand ? detectDirectModelViolation(shownCand.items) : undefined;
        if (finalModelViolation) {
          checkTree = { ...checkTree, valid: false, error: finalModelViolation };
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
            branchesExplored: branchOutcomes.length,
            winningBranch: winningBranchLabel,
            microTrials: microTrialTotals,
            why: `Staged system failed validation: ${checkTree.error}`,
          });
        } else if (!hasTreeChanges(checkTree)) {
          await ctx.done({
            kept: false,
            before: shownBase.tally,
            shownBefore: shownBase.tally,
            branchesExplored: branchOutcomes.length,
            winningBranch: winningBranchLabel,
            microTrials: microTrialTotals,
            why: "Architect left the staged system unchanged.",
          });
        } else {
          shownCand ??= await evaluateSet(candNs, inputs, false);
          const holdBase = heldBack.length > 0 ? await evaluateSet(baseNs, heldBack, false) : shownBase;
          const holdCand = heldBack.length > 0 ? await evaluateSet(candNs, heldBack, false) : shownCand;
          const holdModelViolation = detectDirectModelViolation(holdCand.items);

          const baseAll = [...shownBase.items, ...(heldBack.length > 0 ? holdBase.items : [])];
          const candAll = [...shownCand.items, ...(heldBack.length > 0 ? holdCand.items : [])];
          const baseUse = meanMetric(baseAll);
          const candUse = meanMetric(candAll);
          const baseDollar = meanDollarCost(baseAll);
          const candDollar = meanDollarCost(candAll);
          const holdBaseUse = meanMetric(holdBase.items);
          const holdCandUse = meanMetric(holdCand.items);
          const holdBaseDollar = meanDollarCost(holdBase.items);
          const holdCandDollar = meanDollarCost(holdCand.items);
          const overUsageCap = atMost !== undefined && baseUse > 0 && candUse > atMost * baseUse;
          const overDollarCap = atMostCost !== undefined && baseDollar > 0 && candDollar > atMostCost * baseDollar;
          const overPrice = overUsageCap || overDollarCap;

          const requiredScoreMargin = Math.max(1e-6, minScoreDelta - 1e-9);
          const strictlyBetterDeciding = scoreMode === "pareto"
            ? (
                (holdCand.tally.ok * holdBase.tally.of >= holdBase.tally.ok * holdCand.tally.of &&
                  holdCand.tally.score >= holdBase.tally.score + requiredScoreMargin) ||
                (holdCand.tally.ok * holdBase.tally.of > holdBase.tally.ok * holdCand.tally.of &&
                  holdCand.tally.score >= holdBase.tally.score - 1e-6)
              )
            : (
                holdCand.tally.ok * holdBase.tally.of > holdBase.tally.ok * holdCand.tally.of ||
                (holdCand.tally.ok * holdBase.tally.of === holdBase.tally.ok * holdCand.tally.of &&
                  holdCand.tally.score >= holdBase.tally.score + requiredScoreMargin)
              );
          const sameDeciding =
            heldBack.length > 0 &&
            holdCand.tally.ok * holdBase.tally.of === holdBase.tally.ok * holdCand.tally.of &&
            holdCand.tally.score >= holdBase.tally.score - 1e-6;
          const strictlyBetterShown = isImprovedOnShown(shownCand.tally);
          const paretoHeldBackEfficiency =
            sameDeciding && strictlyBetterShown && (
              (holdBaseUse > 0 && holdCandUse <= 0.85 * holdBaseUse) ||
              (holdBaseDollar > 0 && holdCandDollar <= 0.85 * holdBaseDollar)
            );
          const betterDeciding = strictlyBetterDeciding || paretoHeldBackEfficiency;
          const noShownRegression = scoreMode === "pareto"
            ? (
                (shownCand.tally.ok >= shownBase.tally.ok && shownCand.tally.score >= shownBase.tally.score - 1e-6) ||
                (shownCand.tally.ok >= Math.max(0, shownBase.tally.ok - 1) && shownCand.tally.score > shownBase.tally.score + 1e-6)
              )
            : shownCand.tally.ok >= shownBase.tally.ok;

          const changeSummary = `created=[${checkTree.created.join(", ")}], updated=[${checkTree.updated.join(", ")}]${checkTree.deleted.length > 0 ? `, deleted=[${checkTree.deleted.join(", ")}]` : ""}`;

          if (holdModelViolation !== undefined || !betterDeciding || !noShownRegression || overPrice) {
            const outcomeTag = holdModelViolation !== undefined
              ? "model_lock_violation"
              : overPrice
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
            const reason = holdModelViolation !== undefined
              ? holdModelViolation
              : overDollarCap
                ? `Candidate exceeded atMostCost=${atMostCost}× cost limit ($${candDollar.toFixed(4)} vs baseline $${baseDollar.toFixed(4)}).`
                : overUsageCap
                  ? `Candidate exceeded atMost=${atMost}× usage limit (${candUse.toFixed(4)} vs baseline ${baseUse.toFixed(4)}).`
                  : !noShownRegression
                    ? `Candidate regressed on shown inputs (${shownCand.tally.ok}/${shownCand.tally.of} score ${shownCand.tally.score} vs ${shownBase.tally.ok}/${shownBase.tally.of} score ${shownBase.tally.score}).`
                    : `Candidate did not beat baseline on deciding ${heldBack.length > 0 ? "heldBack" : "shown"} set (${holdCand.tally.ok}/${holdCand.tally.of} score ${holdCand.tally.score} vs ${holdBase.tally.ok}/${holdBase.tally.of} score ${holdBase.tally.score}).`;
            await ctx.done({
              kept: false,
              before: holdBase.tally,
              after: holdCand.tally,
              shownBefore: shownBase.tally,
              shownAfter: shownCand.tally,
              created: checkTree.created,
              updated: checkTree.updated,
              ...(checkTree.deleted.length > 0 && { deleted: checkTree.deleted }),
              branchesExplored: branchOutcomes.length,
              winningBranch: winningBranchLabel,
              microTrials: microTrialTotals,
              why: `System stays unchanged (${changeSummary}): ${reason}`,
            });
          } else {
            // Strict Two-Phase Atomic Multi-Project Promotion (2PC):
            //   Phase 0: Verify optimistic concurrency on all live projects (including projects slated for deletion).
            //   Phase 1: Create new companions and pre-validate (`addVersion` aside, pre-arming `args.dryRun=true` when
            //            supported) WITHOUT switching live active versions or deleting pruned companions yet.
            //   Phase 2: Commit `rollbackProject` pointer switches, `meta.json` settings, and `deleteProject` prunes.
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
                ...(checkTree.deleted.length > 0 && { deleted: checkTree.deleted }),
                branchesExplored: branchOutcomes.length,
                winningBranch: winningBranchLabel,
                microTrials: microTrialTotals,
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
              const updatedBackupRoot = join(scratchRoot, "updated-backups");
              const syncAuxEntries = (srcProjDir: string, dstProjDir: string) => {
                for (const ent of readdirSync(dstProjDir)) {
                  if (RESERVED_PROJ_ENTRIES.has(ent) || ent.startsWith(".trama-")) continue;
                  rmSync(join(dstProjDir, ent), { recursive: true, force: true });
                }
                for (const ent of readdirSync(srcProjDir)) {
                  if (RESERVED_PROJ_ENTRIES.has(ent) || ent.startsWith(".trama-")) continue;
                  cpSync(join(srcProjDir, ent), join(dstProjDir, ent), { recursive: true, verbatimSymlinks: true });
                }
              };
              for (const uname of orderedUpdates) {
                const ldir = liveDirOf(uname);
                const bkpAuxDir = join(updatedBackupRoot, uname);
                mkdirSync(bkpAuxDir, { recursive: true });
                for (const ent of readdirSync(ldir)) {
                  if (RESERVED_PROJ_ENTRIES.has(ent) || ent.startsWith(".trama-")) continue;
                  cpSync(join(ldir, ent), join(bkpAuxDir, ent), { recursive: true, verbatimSymlinks: true });
                }
                const origMetaBytes = readFileSync(join(ldir, "meta.json"));
                const origProgBytes = readFileSync(join(ldir, "program.ts"));
                const histDir = join(ldir, "history");
                const indexPath = join(histDir, "index.jsonl");
                const origIndexSize = existsSync(indexPath) ? lstatSync(indexPath).size : undefined;
                const origHistFiles = existsSync(histDir) ? new Set(readdirSync(histDir)) : undefined;
                undoStack.push(() => {
                  writeFileSync(join(ldir, "meta.json"), origMetaBytes);
                  writeFileSync(join(ldir, "program.ts"), origProgBytes);
                  syncAuxEntries(bkpAuxDir, ldir);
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

              // Backup full live directories of any companions slated for pruning so LIFO rollback restores them byte-for-byte
              const deletedBackupRoot = join(scratchRoot, "deleted-backups");
              for (const dname of checkTree.deleted) {
                const ldir = liveDirOf(dname);
                const bkpDir = join(deletedBackupRoot, dname);
                mkdirSync(deletedBackupRoot, { recursive: true });
                cpSync(ldir, bkpDir, { recursive: true, verbatimSymlinks: true });
                undoStack.push(() => {
                  if (!existsSync(ldir) && existsSync(bkpDir)) {
                    cpSync(bkpDir, ldir, { recursive: true, verbatimSymlinks: true });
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
                  if (existsSync(targetCreatedDir)) {
                    throw new Error(`Project "${cname}" already exists.`);
                  }
                  await createProject(cname, String(cmeta.description ?? cmeta.input?.prompt ?? `Companion project ${cname}`), {
                    program: prog,
                    ...(typeof cmeta.description === "string" && { description: cmeta.description }),
                    ...(isObj(cmeta.parameters) && { parameters: cmeta.parameters }),
                    ...(cmeta.returns !== undefined && { returns: cmeta.returns }),
                    ...(createArgs !== undefined && { args: createArgs }),
                  });
                  undoStack.push(async () => {
                    if (existsSync(targetCreatedDir)) {
                      try { await deleteProject(cname); } catch { rmSync(targetCreatedDir, { recursive: true, force: true }); }
                    }
                  });
                  if (cAcceptsDry && rawArgs?.dryRun === undefined) {
                    await setForProject(cname, "args.dryRun", undefined);
                  }
                  await syncMetaSettings(cname, cmeta);
                }

                // Phase 1b: Pre-validate (`addVersion` aside) ALL updated projects before flipping ANY live version pointer or deleting pruned projects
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
                  syncAuxEntries(cdir, liveDirOf(uname));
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

                // Phase 2: All validations succeeded -> switch active version pointers, apply meta settings, and delete pruned companions
                for (const item of stagedRollbacks) {
                  if (item.version !== undefined) {
                    await rollbackProject(item.uname, item.version, item.expectedCur !== undefined ? { ifCurrent: item.expectedCur } : undefined);
                  }
                  await syncMetaSettings(item.uname, item.cmeta, item.bmeta);
                }
                for (const dname of checkTree.deleted) {
                  await deleteProject(dname);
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
                  ...(checkTree.deleted.length > 0 && { deleted: checkTree.deleted }),
                  branchesExplored: branchOutcomes.length,
                  winningBranch: winningBranchLabel,
                  microTrials: microTrialTotals,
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
                const usedLowerDollar = holdBaseDollar > 0 && holdCandDollar <= 0.85 * holdBaseDollar && !(holdBaseUse > 0 && holdCandUse <= 0.85 * holdBaseUse);
                const promoteNote = strictlyBetterDeciding
                  ? `deciding ${heldBack.length > 0 ? "heldBack" : "shown"} improved from ${holdBase.tally.ok}/${holdBase.tally.of} (${holdBase.tally.score}) to ${holdCand.tally.ok}/${holdCand.tally.of} (${holdCand.tally.score})`
                  : `shown improved from ${shownBase.tally.ok}/${shownBase.tally.of} (${shownBase.tally.score}) to ${shownCand.tally.ok}/${shownCand.tally.of} (${shownCand.tally.score}) while heldBack held at ${holdCand.tally.ok}/${holdCand.tally.of} (${holdCand.tally.score}) with >=15% lower ${usedLowerDollar ? `cost ($${holdCandDollar.toFixed(4)} vs $${holdBaseDollar.toFixed(4)})` : `usage (${holdCandUse.toFixed(4)} vs ${holdBaseUse.toFixed(4)})`}`;
                await ctx.done({
                  kept: true,
                  before: holdBase.tally,
                  after: holdCand.tally,
                  shownBefore: shownBase.tally,
                  shownAfter: shownCand.tally,
                  created: checkTree.created,
                  updated: checkTree.updated,
                  ...(checkTree.deleted.length > 0 && { deleted: checkTree.deleted }),
                  branchesExplored: branchOutcomes.length,
                  winningBranch: winningBranchLabel,
                  microTrials: microTrialTotals,
                  why: `Promoted staged system (${changeSummary}) via ${winningBranchLabel}: ${promoteNote}.`,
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
