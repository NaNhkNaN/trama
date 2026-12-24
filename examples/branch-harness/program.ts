// Prefix-replayed parallel trajectory forking harness (`examples/branch-harness`).
//
// Runs a primary trunk trajectory of `worker` (default: `coding-harness`) on an
// isolated copy of the workspace, then uses Runtime Stage 3 (`forkFrom`) to
// replay the trunk's initial orientation & exploration prefix (`modelCalls: 1`)
// at $0.00 and 0 model calls across divergent hypothesis branches (`branchNote`),
// evaluates every finished branch with $0 local test & protected-file checks
// (plus a $0 non-conflicting per-file patch union candidate when branches repair
// complementary modules across subsystems), and commits the winning workspace.

import { ctx, tools, workspace } from "@trama-dev/runtime";

const given = ctx.input.args as {
  task?: string;
  worker?: string;
  workerArgs?: Record<string, unknown>;
  model?: string;
  turns?: number | string;
  branches?: number | string;
  forkAfterModelCalls?: number | string;
  trunkCalls?: number | string;
  branchCalls?: number | string;
  testCommand?: string;
  directives?: string[];
  protectedPaths?: string[];
  dryRun?: boolean | string;
};

const WORKER_NAME = typeof given.worker === "string" && given.worker.trim() !== "" ? given.worker.trim() : "coding-harness";
const DRY_RUN = given.dryRun === true || given.dryRun === "true";

const runner = await import("@trama-dev/runtime/runner");
let workerDir: string;
try {
  workerDir = runner.resolveProject(WORKER_NAME);
} catch {
  workerDir = await ctx.fail(`Worker project not found among your projects: ${JSON.stringify(WORKER_NAME)}.`);
}

const hasWs = await workspace.shell("true").then(() => true, () => false);

if (DRY_RUN || (!hasWs && given.task === undefined)) {
  await ctx.done({
    winner: "dry-run",
    branchesRun: 0,
    replayedModelCalls: 0,
    merged: false,
    filesChanged: [],
  });
} else {
  if (!hasWs) await ctx.fail("branch-harness requires a workspace (--workspace <dir> or workspaceDir).");

  const task = typeof given.task === "string" && given.task.trim() !== "" ? given.task : ctx.input.prompt;
  const branchCount = Math.min(4, Math.max(1, Math.floor(Number(given.branches ?? 2) || 2)));
  const forkAfter = Math.max(1, Math.floor(Number(given.forkAfterModelCalls ?? 1) || 1));
  const modelOpt = typeof given.model === "string" && given.model.trim() !== "" ? given.model.trim() : undefined;
  const baseTurns = given.turns !== undefined ? Math.max(2, Math.floor(Number(given.turns) || 8)) : undefined;
  const baseWorkerArgs: Record<string, unknown> = {
    auditWhen: "adaptive",
    ...(given.workerArgs && typeof given.workerArgs === "object" && !Array.isArray(given.workerArgs) ? given.workerArgs : {}),
    ...(baseTurns !== undefined && { turns: baseTurns }),
    task,
  };

  const DEFAULT_DIRECTIVES = [
    "Branch 2 (Cross-Layer Invariant & Edge-Case Sweep): A passing visible test typically covers only the surface symptom while 2-4 silent defects remain across coupled barrel-linked modules. Systematically read the remaining active barrel-linked modules not yet edited, audit every invariant in ARCHITECTURE.md (state/index sync on update & delete, nested rollback/restore cloning, tie-break & negative-number ordering, boundary conditions, and O(1)/O(log N) complexity bounds without full rescans), write a quick multi-invariant `node --input-type=module -e` verification probe alongside `npm test`, fix all silent deviations, and call finish.",
    "Branch 3 (Adversarial State-Transition & Complexity Audit): Focus on multi-step state machine interleaves (apply -> update group -> savepoint -> mutate -> rollback -> compact) and large-N asymptotic hot paths. Inspect storage, index, and maintenance layers for shallow reference aliasing, un-restored counters/epochs, or hidden O(N^2) loops, verify with `npm test`, and call finish.",
    "Branch 4 (Minimal Root-Cause & Regression Guard): Verify every caller/callee edge of the modified functions, ensure zero unintended side effects or partial-batch mutations on thrown errors, re-run `npm test`, and call finish.",
  ];
  const directives = Array.isArray(given.directives) && given.directives.length > 0
    ? given.directives.map((d) => String(d))
    : DEFAULT_DIRECTIVES;
  const protectedPrefixes = Array.isArray(given.protectedPaths) && given.protectedPaths.length > 0
    ? given.protectedPaths.map((p) => String(p))
    : ["test/", "tests/", "ARCHITECTURE.md", "package.json"];

  const qShell = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const targetDir = (await workspace.shell("pwd")).stdout.trim();
  const scratchRoot = (await tools.shell("mktemp -d /tmp/trama-forks.XXXXXX")).stdout.trim();

  const FILES_CMD = "find . -type f -not -path '*/node_modules/*' -not -path '*/.git/*' -not -path './logs/*' -not -path './history/*' -not -path './state.json'";
  const sumsAt = async (dir: string): Promise<Map<string, string>> => {
    const out = (await tools.shell(`cd ${qShell(dir)} && ${FILES_CMD} -exec cksum {} +`, { timeout: 120_000 })).stdout;
    return new Map(
      out.split("\n").filter(Boolean).map((line): [string, string] => {
        const [sum, size, ...rest] = line.split(" ");
        return [rest.join(" ").replace(/^\.\//, ""), `${sum} ${size}`];
      }),
    );
  };
  const copyCleanWorkspace = async (dst: string): Promise<void> => {
    await tools.shell(
      `mkdir -p -- ${qShell(dst)} && tar --exclude=.git -cf - -C ${qShell(targetDir)} . | tar -xf - -C ${qShell(dst)}`,
      { timeout: 180_000 },
    );
    // Symlink node_modules if present in targetDir or its parent so `npm test` works instantly without copying heavy node_modules.
    await tools.shell(
      `if [ ! -e ${qShell(`${dst}/node_modules`)} ] && [ -e ${qShell(`${targetDir}/node_modules`)} ]; then ln -s ${qShell(`${targetDir}/node_modules`)} ${qShell(`${dst}/node_modules`)}; fi`,
      { timeout: 15_000 },
    );
  };
  const customTestCmd = typeof given.testCommand === "string" && given.testCommand.trim() !== ""
    ? given.testCommand.trim()
    : undefined;
  const resolveTestCmd = async (dir: string): Promise<string | undefined> => {
    if (customTestCmd !== undefined) return customTestCmd;
    const r = await tools.shell(
      `cd ${qShell(dir)} && test -f package.json && node -e 'const p=JSON.parse(require("fs").readFileSync("package.json","utf8")); process.exit(p?.scripts?.test && !/no test specified/i.test(p.scripts.test) ? 0 : 1)'`,
      { timeout: 10_000 },
    );
    return r.exitCode === 0 ? "npm test" : undefined;
  };

  interface CandidateEval {
    name: string;
    dir: string;
    status: string;
    testOk: boolean;
    protectedTouched: boolean;
    changed: string[];
    made: string[];
    gone: string[];
    srcLayersEdited: number;
    replayedModelCalls: number;
    score: number;
  }

  try {
    const initialSums = await sumsAt(targetDir);
    const verifyCmd = await resolveTestCmd(targetDir);

    const evaluateCandidateDir = async (name: string, dir: string, status: string, replayedModelCalls: number): Promise<CandidateEval> => {
      const now = await sumsAt(dir);
      const changed = [...now].filter(([p, s]) => initialSums.has(p) && initialSums.get(p) !== s).map(([p]) => p).sort();
      const made = [...now.keys()].filter((p) => !initialSums.has(p)).sort();
      const gone = [...initialSums.keys()].filter((p) => !now.has(p)).sort();
      const allTouched = [...changed, ...made, ...gone];
      const protectedTouched = allTouched.some((p) => protectedPrefixes.some((pref) => p === pref || p.startsWith(pref)));
      const scratchLeft = made.some((p) => /(^|\/)(tmp|temp|debug|scratch|probe)[-_a-z0-9]*\./i.test(p));
      let testOk = verifyCmd === undefined;
      if (verifyCmd !== undefined && allTouched.length > 0 && !protectedTouched) {
        const ran = await tools.shell(`cd ${qShell(dir)} && ${verifyCmd}`, { timeout: 60_000 });
        testOk = !ran.timedOut && ran.exitCode === 0;
      } else if (allTouched.length === 0) {
        testOk = false;
      }
      const srcChanged = changed.filter((p) => p.startsWith("src/"));
      const layers = new Set(srcChanged.map((p) => p.split("/").slice(0, 2).join("/")));
      // Score: valid passing test without protected/scratch violations dominates (+1000),
      // followed by clean sub-subsystem layer repair breadth (+25/layer, +8/src file) and clean `done` status (+10).
      const score =
        (protectedTouched ? -2000 : 0) +
        (scratchLeft ? -200 : 0) +
        (testOk ? 1000 : 0) +
        (allTouched.length > 0 ? 50 : 0) +
        layers.size * 25 +
        Math.min(10, srcChanged.length) * 8 +
        (status === "done" ? 10 : 0);
      return {
        name,
        dir,
        status,
        testOk,
        protectedTouched,
        changed,
        made,
        gone,
        srcLayersEdited: layers.size,
        replayedModelCalls,
        score,
      };
    };

    // Compute per-branch call budgets from explicit args or current remaining budget via ctx.usage().
    const usage0 = await ctx.usage();
    const remTotal = usage0.remaining.calls;
    const explicitTrunkCalls = given.trunkCalls !== undefined ? Math.max(1, Math.floor(Number(given.trunkCalls))) : undefined;
    const explicitBranchCalls = given.branchCalls !== undefined ? Math.max(1, Math.floor(Number(given.branchCalls))) : undefined;
    let trunkCalls = explicitTrunkCalls;
    let perBranchCalls = explicitBranchCalls;
    if (trunkCalls === undefined && remTotal !== undefined && Number.isFinite(remTotal)) {
      if (branchCount === 1) {
        trunkCalls = remTotal;
      } else {
        // Allocate trunk ~ceil((remTotal + branchCount - 1) / branchCount) so trunk + (B-1)*fork fits cleanly inside remTotal.
        // Example: remTotal=7, B=2 -> trunkCalls=4, perBranchCalls=3 (giving Branch 2 1 replayed + 3 live = 4 effective turns!).
        trunkCalls = Math.max(2, Math.ceil((remTotal + 1) / branchCount));
        if (perBranchCalls === undefined) {
          perBranchCalls = Math.max(1, Math.floor((remTotal - trunkCalls) / (branchCount - 1)));
        }
      }
    }

    // --- Branch 1: Trunk Trajectory (records the shared orientation & Turn-1 tool exploration journal) ---
    const branch1Dir = `${scratchRoot}/branch-1`;
    await copyCleanWorkspace(branch1Dir);
    const trunkRes = await runner.runProgram({
      projectDir: workerDir,
      workspaceDir: branch1Dir,
      making: false,
      maxRepairAttempts: 0,
      ...(modelOpt !== undefined && { model: modelOpt }),
      ...(trunkCalls !== undefined && { budget: { calls: trunkCalls } }),
      args: baseWorkerArgs,
    });
    const histAfterTrunk = await runner.readHistory(workerDir, { runs: 1 });
    const trunkRunId = histAfterTrunk.runs.at(-1)?.run;
    const trunkDigest = trunkRunId ? await runner.summarizeJournal(workerDir, { run: trunkRunId }).catch(() => null) : null;
    const trunkModelTurns = trunkDigest ? Object.values(trunkDigest.models).reduce((s, v) => s + v.calls, 0) : 0;

    const candidates: CandidateEval[] = [
      await evaluateCandidateDir("branch-1", branch1Dir, trunkRes.status, 0),
    ];
    let totalReplayedModelCalls = 0;

    // --- Branches 2..B: Stage 3 Zero-Cost Prefix-Replayed Forked Trajectories (`forkFrom`) ---
    const canFork = branchCount > 1 && trunkRunId !== undefined && trunkModelTurns > forkAfter;
    if (canFork) {
      for (let b = 2; b <= branchCount; b++) {
        const uNow = await ctx.usage();
        const remNow = uNow.remaining.calls;
        if (remNow !== undefined && remNow < 1) break;
        const bCalls = perBranchCalls !== undefined
          ? (remNow !== undefined ? Math.min(perBranchCalls, remNow) : perBranchCalls)
          : remNow;
        const bDir = `${scratchRoot}/branch-${b}`;
        await copyCleanWorkspace(bDir);
        const directive = directives[(b - 2) % directives.length];
        const forkRes = await runner.runProgram({
          projectDir: workerDir,
          workspaceDir: bDir,
          making: false,
          maxRepairAttempts: 0,
          ...(modelOpt !== undefined && { model: modelOpt }),
          ...(bCalls !== undefined && { budget: { calls: bCalls } }),
          forkFrom: {
            run: trunkRunId,
            modelCalls: forkAfter,
            reapplyWrites: true,
          },
          args: {
            ...baseWorkerArgs,
            branchNote: directive,
            branchAtTurn: forkAfter + 1,
          },
        });
        const forkHist = await runner.readHistory(workerDir, { runs: 1 });
        const forkRunId = forkHist.runs.at(-1)?.run;
        const forkDig = forkRunId ? await runner.summarizeJournal(workerDir, { run: forkRunId }).catch(() => null) : null;
        const repModels = forkDig?.forkedFrom?.modelCallsReplayed ?? 0;
        totalReplayedModelCalls += repModels;
        candidates.push(await evaluateCandidateDir(`branch-${b}`, bDir, forkRes.status, repModels));
      }
    }

    if (candidates.every((c) => c.status === "failed" && c.changed.length + c.made.length + c.gone.length === 0)) {
      await ctx.fail(trunkRes.reason ?? "All trajectory branches failed without producing workspace edits.");
    }

    // --- $0 Non-Conflicting Disjoint-File Patch Union Candidate (`merged`) ---
    const cleanEdited = candidates.filter((c) => !c.protectedTouched && (c.changed.length + c.made.length) > 0);
    let mergedAdded = false;
    if (cleanEdited.length >= 2) {
      const sortedClean = [...cleanEdited].sort((a, b) => b.score - a.score);
      const primary = sortedClean[0];
      const secondary = sortedClean[1];
      const primarySet = new Set([...primary.changed, ...primary.made, ...primary.gone]);
      const extraCleanFiles = secondary.changed.filter((p) => p.startsWith("src/") && !primarySet.has(p));
      if (extraCleanFiles.length > 0) {
        const mergeDir = `${scratchRoot}/branch-merged`;
        await tools.shell(
          `mkdir -p -- ${qShell(mergeDir)} && tar -cf - -C ${qShell(primary.dir)} . | tar -xf - -C ${qShell(mergeDir)}`,
          { timeout: 120_000 },
        );
        for (const rel of extraCleanFiles) {
          await tools.shell(`cp -f -- ${qShell(`${secondary.dir}/${rel}`)} ${qShell(`${mergeDir}/${rel}`)}`, { timeout: 15_000 });
        }
        const mergedEval = await evaluateCandidateDir(`${primary.name}+${secondary.name}`, mergeDir, "done", 0);
        if (mergedEval.testOk && !mergedEval.protectedTouched) {
          candidates.push(mergedEval);
          mergedAdded = true;
        }
      }
    }

    // Pick highest-scoring candidate and commit its workspace modifications cleanly to `targetDir`.
    candidates.sort((a, b) => b.score - a.score);
    const best = candidates[0];
    if (best && (best.changed.length + best.made.length + best.gone.length > 0) && !best.protectedTouched) {
      for (const rel of best.gone) {
        await tools.shell(`rm -f -- ${qShell(`${targetDir}/${rel}`)}`, { timeout: 15_000 });
      }
      for (const rel of [...best.changed, ...best.made]) {
        const slashIdx = rel.lastIndexOf("/");
        if (slashIdx > 0) {
          await tools.shell(`mkdir -p -- ${qShell(`${targetDir}/${rel.slice(0, slashIdx)}`)}`, { timeout: 15_000 });
        }
        await tools.shell(`cp -f -- ${qShell(`${best.dir}/${rel}`)} ${qShell(`${targetDir}/${rel}`)}`, { timeout: 15_000 });
      }
    }

    await ctx.done({
      winner: best?.name ?? "branch-1",
      branchesRun: candidates.filter((c) => !c.name.includes("+")).length,
      replayedModelCalls: totalReplayedModelCalls,
      merged: Boolean(mergedAdded && best?.name.includes("+")),
      filesChanged: best ? [...best.changed, ...best.made].sort() : [],
    });
  } finally {
    await tools.shell(`rm -rf -- ${qShell(scratchRoot)}`).catch(() => {});
  }
}
