// Prefix-replayed trajectory forking harness (`examples/branch-harness`).
//
// Supports two trajectory-forking geometries over Runtime Stage 3 (`forkFrom`):
//   1. "post-patch" (default): allocates deep sequential budget to the trunk
//      (`branch-1`) so incremental models complete multi-fault repairs first,
//      then replays the trunk's entire prefix + workspace writes at $0.00
//      (`reapplyWrites: true`) to fork an adversarial post-patch sweep (`branch-2`)
//      that hunts residual cross-layer silent invariants on top of the trunk patch.
//   2. "early": forks after Turn 1 (`forkAfterModelCalls = 1`) to explore divergent
//      hypotheses in parallel from the shared orientation prefix.
//
// Settles candidates via a three-stage arbiter:
//   (a) $0 test & protected-file gate + $0 non-conflicting disjoint-file patch union;
//   (b) pure additive post-patch superset promotion when branch-2 preserves 100% of
//       branch-1's edited files byte-for-byte and patches additional coupled modules;
//   (c) 1-call clean-context pairwise diff arbitration (`judgeWith` subprogram or
//       direct clean-context `agent.complete` diff review) when two passing branches
//       modify overlapping files and >= 1 model call remains (falling back safely to
//       the deeper trunk when 0 calls remain so shallow forks cannot regress trunk fixes).

import { agent, ctx, tools, workspace } from "@trama-dev/runtime";

const given = ctx.input.args as {
  task?: string;
  worker?: string;
  workerArgs?: Record<string, unknown>;
  model?: string;
  turns?: number | string;
  branches?: number | string;
  forkMode?: string;
  forkWhen?: string;
  forkAfterModelCalls?: number | string;
  trunkCalls?: number | string;
  branchCalls?: number | string;
  judgeWith?: string;
  judgeModel?: string;
  arbiter?: boolean | string;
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

const JUDGE_NAME = typeof given.judgeWith === "string" && given.judgeWith.trim() !== "" ? given.judgeWith.trim() : undefined;
let judgeDir: string | undefined;
if (JUDGE_NAME !== undefined) {
  try {
    judgeDir = runner.resolveProject(JUDGE_NAME);
  } catch {
    judgeDir = await ctx.fail(`Judge project not found among your projects: ${JSON.stringify(JUDGE_NAME)}.`);
  }
}

const hasWs = await workspace.shell("true").then(() => true, () => false);

if (DRY_RUN || (!hasWs && given.task === undefined)) {
  await ctx.done({
    winner: "dry-run",
    forkMode: "post-patch",
    branchesRun: 0,
    replayedModelCalls: 0,
    merged: false,
    arbitrated: false,
    filesChanged: [],
  });
} else {
  if (!hasWs) await ctx.fail("branch-harness requires a workspace (--workspace <dir> or workspaceDir).");

  const task = typeof given.task === "string" && given.task.trim() !== "" ? given.task : ctx.input.prompt;
  const branchCount = Math.min(4, Math.max(1, Math.floor(Number(given.branches ?? 2) || 2)));
  const explicitForkAfter = given.forkAfterModelCalls !== undefined && given.forkAfterModelCalls !== ""
    ? Math.max(1, Math.floor(Number(given.forkAfterModelCalls) || 1))
    : undefined;
  const rawMode = typeof given.forkMode === "string" ? given.forkMode.trim().toLowerCase() : "";
  const forkMode: "post-patch" | "early" = rawMode === "early"
    ? "early"
    : rawMode === "post-patch"
      ? "post-patch"
      : explicitForkAfter !== undefined
        ? "early"
        : "post-patch";
  const rawForkWhen = typeof given.forkWhen === "string" ? given.forkWhen.trim().toLowerCase() : "";
  const forkWhen: "always" | "adaptive" = rawForkWhen === "adaptive" ? "adaptive" : "always";
  const useArbiter = !(given.arbiter === false || given.arbiter === "false");
  const modelOpt = typeof given.model === "string" && given.model.trim() !== "" ? given.model.trim() : undefined;
  const judgeModelOpt = typeof given.judgeModel === "string" && given.judgeModel.trim() !== "" ? given.judgeModel.trim() : modelOpt;
  const baseTurns = given.turns !== undefined ? Math.max(2, Math.floor(Number(given.turns) || 10)) : undefined;
  const workerDesc = await runner.describeProject(WORKER_NAME).catch(() => null);
  const workerParamKeys = new Set(
    workerDesc?.parameters && typeof workerDesc.parameters === "object"
      ? Object.keys(workerDesc.parameters).map((k) => k.replace(/\?$/, ""))
      : [],
  );
  const workerAccepts = (param: string): boolean => workerParamKeys.size === 0 || workerParamKeys.has(param);
  const baseWorkerArgs: Record<string, unknown> = {
    auditWhen: "adaptive",
    ...(given.workerArgs && typeof given.workerArgs === "object" && !Array.isArray(given.workerArgs) ? given.workerArgs : {}),
    ...(baseTurns !== undefined && { turns: baseTurns }),
    task,
  };

  const POST_PATCH_DIRECTIVES = [
    "Review the current draft as a fresh maintainer. If the suite is red, repair its root cause first. If green, hunt for documented guarantees the visible suite does not exercise: trace state changes through producers, readers, rollback/restore & error paths, epoch/schema fences, negative/boundary values, and derived indexes, and count nested callee work on hot paths. Read missing coupled implementations or run a focused `node --input-type=module -e` probe where needed, batch concrete fixes, keep working draft edits intact, and call `finish`.",
    "Independently stress-test documented multi-step state transitions (20+ mixed apply/update/savepoint/mutate/rollback/compact operations) and asymptotic large-N bounds not exercised by visible tests. Fix concrete violations, including in already-edited files if needed, verify tests pass, and call `finish`.",
  ];
  const EARLY_DIRECTIVES = [
    "Branch 2 (Cross-Layer Invariant & Edge-Case Sweep): A passing visible test typically covers only the surface symptom while 2-4 silent defects remain across coupled barrel-linked modules. Systematically read the remaining active barrel-linked modules not yet edited, audit every invariant in ARCHITECTURE.md (state/index sync on update & delete, nested rollback/restore cloning, tie-break & negative-number ordering, boundary conditions, and O(1)/O(log N) complexity bounds without full rescans), write a quick multi-invariant `node --input-type=module -e` verification probe alongside `npm test`, fix all silent deviations, and call finish.",
    "Branch 3 (Adversarial State-Transition & Complexity Audit): Focus on multi-step state machine interleaves (apply -> update group -> savepoint -> mutate -> rollback -> compact) and large-N asymptotic hot paths. Inspect storage, index, and maintenance layers for shallow reference aliasing, un-restored counters/epochs, or hidden O(N^2) loops, verify with `npm test`, and call finish.",
    "Branch 4 (Minimal Root-Cause & Regression Guard): Verify every caller/callee edge of the modified functions, ensure zero unintended side effects or partial-batch mutations on thrown errors, re-run `npm test`, and call finish.",
  ];
  const defaultDirectives = forkMode === "post-patch" ? POST_PATCH_DIRECTIVES : EARLY_DIRECTIVES;
  const directives = Array.isArray(given.directives) && given.directives.length > 0
    ? given.directives.map((d) => String(d))
    : defaultDirectives;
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
    scratchLeft: boolean;
    sums: Map<string, string>;
    changed: string[];
    made: string[];
    gone: string[];
    replayedModelCalls: number;
    isTrunk: boolean;
    pureAdditiveOverTrunk: boolean;
  }

  try {
    const initialSums = await sumsAt(targetDir);
    const verifyCmd = await resolveTestCmd(targetDir);

    const evaluateCandidateDir = async (
      name: string,
      dir: string,
      status: string,
      replayedModelCalls: number,
      trunkSums?: Map<string, string>,
      trunkChanged?: string[],
    ): Promise<CandidateEval> => {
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
        const afterTest = await sumsAt(dir);
        if (afterTest.size !== now.size || [...now].some(([p, sum]) => afterTest.get(p) !== sum)) {
          return {
            name, dir, status, testOk: false, protectedTouched: true, scratchLeft, sums: now,
            changed, made, gone, replayedModelCalls, isTrunk: name === "branch-1", pureAdditiveOverTrunk: false,
          };
        }
        testOk = !ran.timedOut && ran.exitCode === 0;
      } else if (allTouched.length === 0) {
        testOk = false;
      }
      let pureAdditiveOverTrunk = false;
      if (trunkSums && trunkChanged && trunkChanged.length > 0 && gone.length === 0 && !scratchLeft) {
        const keepsAllTrunkEdits = trunkChanged.every((p) => now.get(p) === trunkSums.get(p));
        const extraSrc = changed.filter((p) => p.startsWith("src/") && !trunkChanged.includes(p));
        pureAdditiveOverTrunk = keepsAllTrunkEdits && extraSrc.length > 0;
      }
      return {
        name,
        dir,
        status,
        testOk,
        protectedTouched,
        scratchLeft,
        sums: now,
        changed,
        made,
        gone,
        replayedModelCalls,
        isTrunk: name === "branch-1",
        pureAdditiveOverTrunk,
      };
    };

    const sameEdits = (a: CandidateEval, b: CandidateEval): boolean => {
      const aPaths = [...a.changed, ...a.made, ...a.gone];
      const bPaths = [...b.changed, ...b.made, ...b.gone];
      if (aPaths.length !== bPaths.length) return false;
      return aPaths.every((p, i) => p === bPaths[i] && a.sums.get(p) === b.sums.get(p));
    };

    const candidateDiff = async (
      cand: CandidateEval,
      fromDir: string,
      fromSums: Map<string, string>,
      maxChars = 14_000,
    ): Promise<string> => {
      const paths = [...new Set([...fromSums.keys(), ...cand.sums.keys()])]
        .filter((p) => fromSums.get(p) !== cand.sums.get(p))
        .sort();
      if (paths.length === 0) return "(no file changes)";
      const touched = paths.slice(0, 14);
      const parts: string[] = [];
      let total = 0;
      for (const rel of touched) {
        const r = await tools.shell(
          `diff -u --label ${qShell(`before/${rel}`)} --label ${qShell(`after/${rel}`)} -- ${qShell(fromSums.has(rel) ? `${fromDir}/${rel}` : "/dev/null")} ${qShell(cand.sums.has(rel) ? `${cand.dir}/${rel}` : "/dev/null")}`,
          { timeout: 15_000 },
        );
        const chunk = r.stdout.trim();
        if (!chunk) continue;
        const clipped = chunk.length > 3_200 ? `${chunk.slice(0, 3_200)}\n...[diff clipped]` : chunk;
        if (total + clipped.length > maxChars) break;
        parts.push(clipped);
        total += clipped.length;
      }
      if (parts.length < paths.length) parts.push(`[Changed paths; some diffs omitted] ${paths.slice(0, 35).join(", ")}`);
      return parts.join("\n\n") || "(binary or empty diff)";
    };

    /**
     * Clean-context pairwise diff arbitration when two passing candidates have conflicting edits:
     * 1. If `judgeWith` is configured and >= 2 calls remain (or 1 call/cand), run `judgeWith` on each candidate;
     * 2. Otherwise, if `useArbiter` and >= 1 model call + >= 12,000 tokens remain, ask a single clean-context
     *    `agent.complete({ tools: [] })` arbiter to compare `diff(initial -> A)` + `diff(A -> B)` against ARCHITECTURE.md & task.
     */
    const arbitrateConflict = async (candA: CandidateEval, candB: CandidateEval): Promise<{ chosen: CandidateEval; usedArbiter: boolean }> => {
      const u = await ctx.usage();
      const callsLeft = u.remaining.calls;
      const tokensLeft = u.remaining.tokens;

      if (useArbiter && judgeDir !== undefined && (callsLeft === undefined || callsLeft >= 2)) {
        const runJudgeOn = async (c: CandidateEval) => {
          const perJudgeCalls = callsLeft !== undefined ? Math.max(1, Math.floor(callsLeft / 2)) : 2;
          const res = await runner.runProgram({
            projectDir: judgeDir!,
            workspaceDir: c.dir,
            making: false,
            maxRepairAttempts: 0,
            ...(judgeModelOpt !== undefined && { model: judgeModelOpt }),
            budget: { calls: perJudgeCalls },
            args: {
              focus: `Task: ${task}\nFiles changed: ${[...c.changed, ...c.made].join(", ") || "none"}`,
              maxChars: 24_000,
            },
          });
          const rObj = (res.result && typeof res.result === "object" ? res.result : {}) as { approved?: boolean; ok?: boolean; findings?: unknown[]; score?: number };
          const approved = rObj.approved !== undefined ? Boolean(rObj.approved) : rObj.ok !== undefined ? Boolean(rObj.ok) : res.status === "done";
          const findingsCount = Array.isArray(rObj.findings) ? rObj.findings.length : 0;
          const numericScore = typeof rObj.score === "number" ? rObj.score : (approved ? 1 : 0) - findingsCount * 0.25;
          return { approved, findingsCount, numericScore };
        };
        const jA = await runJudgeOn(candA);
        const jB = await runJudgeOn(candB);
        if (jA.approved !== jB.approved) return { chosen: jB.approved ? candB : candA, usedArbiter: true };
        if (jA.numericScore !== jB.numericScore) return { chosen: jB.numericScore > jA.numericScore ? candB : candA, usedArbiter: true };
        return { chosen: candA, usedArbiter: true };
      }

      if (useArbiter && (callsLeft === undefined || callsLeft >= 1) && (tokensLeft === undefined || tokensLeft >= 12_000)) {
        let archDoc = "";
        for (const doc of ["ARCHITECTURE.md", "README.md"]) {
          if (initialSums.has(doc)) {
            const rd = await workspace.read(doc).catch(() => "");
            if (rd) { archDoc = rd.slice(0, 6_000); break; }
          }
        }
        const [diffA, deltaAB] = await Promise.all([
          candidateDiff(candA, targetDir, initialSums, 9_000),
          candidateDiff(candB, candA.dir, candA.sums, 14_000),
        ]);
        const sys = "You are a clean-context software patch arbiter. Both Candidate A and Candidate B pass the visible test suite, so you must judge silent cross-module invariants, state-machine/rollback completeness, schema/epoch & negative-number edge cases, asymptotic complexity, and absence of regressions. End your response with `VERDICT: A` or `VERDICT: B`.";
        const ask = [
          `[Task]\n${task}`,
          ...(archDoc ? [`[Architecture & Invariants]\n${archDoc}`] : []),
          `[Candidate A (${candA.name}: ${candA.changed.length} files changed)]\n${diffA}`,
          `[Delta from Candidate A to Candidate B (${candB.name}); apply this diff to A, not to the original]\n${deltaAB}`,
          `Compare Candidate A and Candidate B strictly on correctness across silent invariants and edge cases (prefer the candidate that fixes genuine cross-module defects without introducing regressions or partial hacks; if Candidate B's extra changes look speculative or break an invariant Candidate A preserved, choose A). Reply briefly (<= 6 lines) and end with \`VERDICT: A\` or \`VERDICT: B\`.`,
        ].join("\n\n");
        try {
          const reply = await agent.complete({
            system: sys,
            messages: [{ role: "user", content: ask }],
            tools: [],
            maxTokens: 900,
            ...(judgeModelOpt !== undefined && { model: judgeModelOpt }),
          });
          const text = reply.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
          const m = /VERDICT:\s*([AB])\b/i.exec(text);
          if (m) {
            return { chosen: m[1].toUpperCase() === "B" ? candB : candA, usedArbiter: true };
          }
        } catch {
          // Budget spent or provider error: fall through to conservative trunk preference.
        }
      }

      // Conservative 0-call fallback: when conflicting edits cannot be arbitrated, prefer pure-additive/clean `done` or the deeper trunk (`candA`) so unverified shallow edits never clobber a completed trunk patch.
      if (candB.status === "done" && candA.status !== "done" && !candB.scratchLeft) {
        return { chosen: candB, usedArbiter: false };
      }
      return { chosen: candA, usedArbiter: false };
    };

    // --- Budget Allocation ---
    const usage0 = await ctx.usage();
    const remTotal = usage0.remaining.calls;
    const explicitTrunkCalls = given.trunkCalls !== undefined ? Math.max(1, Math.floor(Number(given.trunkCalls))) : undefined;
    const explicitBranchCalls = given.branchCalls !== undefined ? Math.max(1, Math.floor(Number(given.branchCalls))) : undefined;
    // Conditionally preserve 1 live call for conflicting passing patches when >= 6 total calls are available
    // (e.g. 7 calls -> 4 trunk + 2 post-patch branch + 1 arbiter; if trunk fails its test gate, release that call to the repair fork).
    const reserveForConflict = useArbiter &&
      forkMode === "post-patch" &&
      branchCount >= 2 &&
      remTotal !== undefined &&
      Number.isFinite(remTotal) &&
      remTotal >= 6 &&
      explicitTrunkCalls === undefined &&
      explicitBranchCalls === undefined;
    let trunkCalls = explicitTrunkCalls;
    let perBranchCalls = explicitBranchCalls;
    if (trunkCalls === undefined && remTotal !== undefined && Number.isFinite(remTotal)) {
      if (branchCount === 1 || remTotal <= 3) {
        trunkCalls = remTotal;
      } else if (forkMode === "post-patch") {
        const postPatchReserve = Math.min(2 * (branchCount - 1), Math.max(1, Math.floor(remTotal * 0.32)));
        trunkCalls = Math.max(2, remTotal - postPatchReserve - Number(reserveForConflict));
      } else {
        // Early-fork geometry: split trunk ~ceil((remTotal + 1) / branchCount) (e.g. 4 + 3 at remTotal=7, B=2).
        trunkCalls = Math.max(2, Math.ceil((remTotal + 1) / branchCount));
        if (perBranchCalls === undefined) {
          perBranchCalls = Math.max(1, Math.floor((remTotal - trunkCalls) / (branchCount - 1)));
        }
      }
    }

    // --- Branch 1: Trunk Trajectory ---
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

    const trunkEval = await evaluateCandidateDir("branch-1", branch1Dir, trunkRes.status, 0);
    const candidates: CandidateEval[] = [trunkEval];
    let totalReplayedModelCalls = 0;

    // Adaptive $0 compute-routing check: when `forkWhen === "adaptive"`, skip spawning `branch-2` if a compact codebase's
    // trunk finished cleanly (`done`, no budget exhaustion), passed its test suite without protected/scratch violations,
    // and already read or edited every `src/` module in the repository (zero uninspected coupled modules left to sweep).
    const allRepoSrc = [...initialSums.keys()].filter((p) => /^src\/.*\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/.test(p));
    const seenByTrunk = new Set<string>([
      ...(trunkDigest?.filesRead ?? []),
      ...(trunkDigest?.filesWritten ?? []),
      ...trunkEval.changed,
    ].map((p) => p.replace(/^\.\//, "")));
    const unseenRepoSrc = allRepoSrc.filter((p) => !seenByTrunk.has(p));
    const trunkSummary = typeof (trunkRes.result as Record<string, unknown> | undefined)?.summary === "string"
      ? String((trunkRes.result as Record<string, unknown>).summary)
      : "";
    const trunkForcedCutoff = /^(?:Model budget reached|Turn limit)\b/i.test(trunkSummary);
    const skipAdaptiveFork = forkMode === "post-patch" &&
      forkWhen === "adaptive" &&
      trunkRes.status === "done" &&
      !trunkForcedCutoff &&
      trunkEval.testOk &&
      !trunkEval.protectedTouched &&
      !trunkEval.scratchLeft &&
      trunkEval.changed.length > 0 &&
      allRepoSrc.length <= 12 &&
      unseenRepoSrc.length === 0;

    // Determine fork cut point:
    // - "post-patch": replay ALL `trunkModelTurns` (`K`) at $0.00 (including all trunk writes, intercepting any Turn-K `finish` inside `coding-harness` so Turn K+1 continues live on top of the trunk patch!).
    // - "early": replay `explicitForkAfter ?? 1` turns (`modelCalls: 1`) and diverge from Turn 2.
    const forkCut = forkMode === "post-patch"
      ? (explicitForkAfter !== undefined ? Math.min(explicitForkAfter, Math.max(1, trunkModelTurns)) : trunkModelTurns)
      : (explicitForkAfter ?? 1);
    const canFork = !skipAdaptiveFork &&
      branchCount > 1 &&
      trunkRunId !== undefined &&
      (forkMode === "post-patch" ? trunkModelTurns >= 1 : trunkModelTurns > forkCut);

    if (canFork) {
      for (let b = 2; b <= branchCount; b++) {
        const uNow = await ctx.usage();
        const remNow = uNow.remaining.calls;
        if (remNow !== undefined && remNow < 1) break;
        const remainingBranches = branchCount - b + 1;
        const judgeReserve = reserveForConflict &&
          trunkEval.testOk &&
          !trunkEval.protectedTouched &&
          !trunkEval.scratchLeft &&
          remNow !== undefined &&
          remNow >= 3
          ? 1
          : 0;
        const autoBranchCap = remNow !== undefined ? Math.max(1, Math.floor((remNow - judgeReserve) / remainingBranches)) : undefined;
        const bCalls = perBranchCalls !== undefined
          ? (remNow !== undefined ? Math.min(perBranchCalls, remNow) : perBranchCalls)
          : autoBranchCap;
        const bDir = `${scratchRoot}/branch-${b}`;
        await copyCleanWorkspace(bDir);
        const directive = directives[(b - 2) % directives.length];
        const forkTurnsArg = baseTurns !== undefined ? Math.max(baseTurns, forkCut + (bCalls ?? 4) + 2) : forkCut + (bCalls ?? 4) + 2;
        const useCleanPostPatchPacket = forkMode === "post-patch" && forkCut === trunkModelTurns && workerAccepts("reviewPatchedTree");
        const forkRes = await runner.runProgram({
          projectDir: workerDir,
          workspaceDir: bDir,
          making: false,
          maxRepairAttempts: 0,
          ...(modelOpt !== undefined && { model: modelOpt }),
          ...(bCalls !== undefined && { budget: { calls: bCalls } }),
          forkFrom: {
            run: trunkRunId,
            modelCalls: forkCut,
            reapplyWrites: true,
          },
          args: {
            ...baseWorkerArgs,
            turns: forkTurnsArg,
            branchNote: directive,
            branchAtTurn: forkCut + 1,
            ...(useCleanPostPatchPacket && { reviewPatchedTree: true }),
          },
        });
        const forkHist = await runner.readHistory(workerDir, { runs: 1 });
        const forkRunId = forkHist.runs.at(-1)?.run;
        const forkDig = forkRunId ? await runner.summarizeJournal(workerDir, { run: forkRunId }).catch(() => null) : null;
        const repModels = forkDig?.forkedFrom?.modelCallsReplayed ?? 0;
        totalReplayedModelCalls += repModels;
        candidates.push(
          await evaluateCandidateDir(
            `branch-${b}`,
            bDir,
            forkRes.status,
            repModels,
            trunkEval.sums,
            [...trunkEval.changed, ...trunkEval.made, ...trunkEval.gone],
          ),
        );
      }
    }

    if (candidates.every((c) => c.status === "failed" && c.changed.length + c.made.length + c.gone.length === 0)) {
      await ctx.fail(trunkRes.reason ?? "All trajectory branches failed without producing workspace edits.");
    }

    // --- Stage A: $0 Non-Conflicting Disjoint-File Patch Union Candidate (`merged`) ---
    // Note: form `cleanEdited` WITHOUT requiring single-branch `testOk`, because two branches may each fix
    // complementary halves of a multi-fault test suite such that ONLY their disjoint union passes `npm test`!
    const cleanEdited = candidates
      .filter((c) => !c.protectedTouched && !c.scratchLeft && (c.changed.length + c.made.length + c.gone.length) > 0)
      .sort((a, b) => Number(b.testOk) - Number(a.testOk));
    const validPassing = candidates.filter((c) => c.testOk && !c.protectedTouched && !c.scratchLeft && (c.changed.length + c.made.length + c.gone.length) > 0);
    let mergedCand: CandidateEval | undefined;
    if (cleanEdited.length >= 2) {
      const primary = cleanEdited[0];
      const secondary = cleanEdited[1];
      if (!sameEdits(primary, secondary) && !(secondary.testOk && secondary.pureAdditiveOverTrunk)) {
        const primarySet = new Set([...primary.changed, ...primary.made, ...primary.gone]);
        const conflicting = [...secondary.changed, ...secondary.made, ...secondary.gone].some((p) => primarySet.has(p) && primary.sums.get(p) !== secondary.sums.get(p));
        const extraCleanFiles = secondary.changed.filter((p) => p.startsWith("src/") && !primarySet.has(p));
        if (!conflicting && extraCleanFiles.length > 0) {
          const mergeDir = `${scratchRoot}/branch-merged`;
          await tools.shell(
            `mkdir -p -- ${qShell(mergeDir)} && tar -cf - -C ${qShell(primary.dir)} . | tar -xf - -C ${qShell(mergeDir)}`,
            { timeout: 120_000 },
          );
          for (const rel of extraCleanFiles) {
            await tools.shell(`cp -f -- ${qShell(`${secondary.dir}/${rel}`)} ${qShell(`${mergeDir}/${rel}`)}`, { timeout: 15_000 });
          }
          const mEval = await evaluateCandidateDir(
            [primary.name, secondary.name].sort().join("+"),
            mergeDir,
            "done",
            0,
            trunkEval.sums,
            trunkEval.changed,
          );
          if (mEval.testOk && !mEval.protectedTouched && !mEval.scratchLeft) {
            mergedCand = mEval;
          }
        }
      }
    }

    // --- Stage B: Select Winner (Disjoint Union -> Pure Additive Post-Patch Superset -> Clean-Context Conflict Arbitration -> Safe Trunk Fallback) ---
    let best: CandidateEval | undefined;
    let arbitrated = false;

    if (mergedCand !== undefined) {
      best = mergedCand;
    } else if (validPassing.length === 0) {
      const fallbackPool = candidates.filter((c) => !c.protectedTouched && (c.changed.length + c.made.length + c.gone.length) > 0);
      best = fallbackPool[0] ?? trunkEval;
    } else if (validPassing.length === 1) {
      best = validPassing[0];
    } else {
      let current = validPassing[0];
      for (let i = 1; i < validPassing.length; i++) {
        const challenger = validPassing[i];
        if (sameEdits(current, challenger)) continue;
        if (current.isTrunk && challenger.pureAdditiveOverTrunk) {
          // Challenger preserved 100% of trunk's edited files byte-for-byte and cleanly patched extra coupled src/ module(s) while passing tests.
          current = challenger;
          continue;
        }
        const arb = await arbitrateConflict(current, challenger);
        if (arb.usedArbiter) arbitrated = true;
        current = arb.chosen;
      }
      best = current;
    }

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
      forkMode,
      branchesRun: candidates.length,
      replayedModelCalls: totalReplayedModelCalls,
      merged: Boolean(mergedCand !== undefined && best?.name === mergedCand.name),
      arbitrated,
      filesChanged: best ? [...best.changed, ...best.made].sort() : [],
    });
  } finally {
    await tools.shell(`rm -rf -- ${qShell(scratchRoot)}`).catch(() => {});
  }
}
