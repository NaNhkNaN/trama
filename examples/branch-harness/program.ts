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
  falsifyProbes?: boolean | string;
  subDeltaProbes?: boolean | string;
  partitionPostPatch?: boolean | string;
  falsifyFirst?: boolean | string;
  vetAdditive?: boolean | string;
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
  const useFalsifyProbes = !(given.falsifyProbes === false || given.falsifyProbes === "false");
  const useSubDeltaProbes = !(given.subDeltaProbes === false || given.subDeltaProbes === "false");
  const partitionPostPatch = !(given.partitionPostPatch === false || given.partitionPostPatch === "false");
  const useFalsifyFirst = given.falsifyFirst === true || given.falsifyFirst === "true";
  const vetAdditive = given.vetAdditive === true || given.vetAdditive === "true";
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
    "Review the current draft as a fresh maintainer (Partition Alpha — upstream definitions, registries, ordering/comparators, and state transitions). If the suite is red, repair its root cause first. If green, audit your assigned untouched guarantee-owner modules preloaded below: verify comparator tie-breaks, negative/0/empty boundary handling, epoch/version fences, and producer->index synchronization, apply concrete fixes while preserving working draft edits, re-run tests, and call `finish`.",
    "Independently audit downstream readers, snapshot/savepoint/rollback deep-cloning, compaction/recovery invariants, and large-N asymptotic hot-path bounds (Partition Beta) across your assigned untouched guarantee-owner modules preloaded below. Count nested callee work on hot paths, repair concrete silent defects without breaking existing draft fixes, verify tests pass, and call `finish`.",
    "Perform a cross-boundary end-to-end invariant sweep over multi-step apply/update/savepoint/rollback/delete sequences and error-path atomicity across remaining coupled modules, fix concrete violations, verify tests pass, and call `finish`.",
  ];
  const EARLY_DIRECTIVES = [
    "Branch 2 (Cross-Layer Invariant & Edge-Case Sweep): A passing visible test typically covers only the surface symptom while 2-4 silent defects remain across coupled barrel-linked modules. Systematically read the remaining active barrel-linked modules not yet edited, audit every invariant in ARCHITECTURE.md (state/index sync on update & delete, nested rollback/restore cloning, tie-break & negative-number ordering, boundary conditions, and O(1)/O(log N) complexity bounds without full rescans), write a quick multi-invariant `node --input-type=module -e` verification probe alongside `npm test`, fix all silent deviations, and call finish.",
    "Branch 3 (Adversarial State-Transition & Complexity Audit): Focus on multi-step state machine interleaves (apply -> update group -> savepoint -> mutate -> rollback -> compact) and large-N asymptotic hot paths. Inspect storage, index, and maintenance layers for shallow reference aliasing, un-restored counters/epochs, or hidden O(N^2) loops, verify with `npm test`, and call finish.",
    "Branch 4 (Minimal Root-Cause & Regression Guard): Verify every caller/callee edge of the modified functions, ensure zero unintended side effects or partial-batch mutations on thrown errors, re-run `npm test`, and call finish.",
  ];
  const FALSIFY_FIRST_DIRECTIVES = [
    "Adversarial Specification Falsification & Targeted Repair: Visible tests pass on surface cases while silent cross-module defects may remain in untouched OR draft-edited modules. On Turn 1, call `run_spec_probes` ONCE with a consolidated multi-check ESM script (catching each check into a `failures` array before `process.exit(1)` so all violated ARCHITECTURE.md guarantees surface in one run: multi-step state transitions, savepoint/rollback deep-cloning, update/delete derived-index sync, negative/0/tie-break ordering, epoch/version fences, and O(1)/O(log N) hot-path bounds). If all checks exit 0, call `finish` immediately without speculative edits. If checks reproduce concrete violations, batch root-cause `edit`s across `src/` in Turn 2 and call `finish` once both `npm test` and your spec probes pass.",
    "Secondary Specification Falsification & Cross-Layer Audit: On Turn 1, call `run_spec_probes` with an end-to-end multi-step sequence stress test across downstream readers, rollback/compaction interleaves, and error-path atomicity. Finish immediately if exit 0; otherwise patch the failing modules in `src/` and re-verify.",
  ];
  const defaultDirectives = forkMode === "post-patch"
    ? (useFalsifyFirst ? FALSIFY_FIRST_DIRECTIVES : POST_PATCH_DIRECTIVES)
    : EARLY_DIRECTIVES;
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
    specProbe?: string;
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
      specProbe?: string,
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
            ...(specProbe ? { specProbe } : {}),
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
        ...(specProbe ? { specProbe } : {}),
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

    let probeStats: {
      probesExtracted: number;
      decisiveProbes: number;
      scoreA: number;
      scoreB: number;
      subDeltaRefinements?: number;
    } = { probesExtracted: 0, decisiveProbes: 0, scoreA: 0, scoreB: 0 };

    const extractProbeSnippets = (replyText: string): string[] => {
      const blocks: string[] = [];
      const fenceRe = /```(?:probe|mjs|js|javascript)\s*\n([\s\S]*?)```/gi;
      let m: RegExpExecArray | null;
      while ((m = fenceRe.exec(replyText)) !== null) {
        const body = m[1].trim();
        if (body.length >= 20 && body.length <= 6_000 && /\bimport\b/.test(body)) {
          blocks.push(body);
          if (blocks.length >= 3) break;
        }
      }
      return blocks;
    };

    const buildPublicImportCheatSheet = async (candA: CandidateEval, candB: CandidateEval): Promise<string> => {
      const lines: string[] = [];
      const testFiles = [...initialSums.keys()]
        .filter((p) => /^(?:test|tests)\/.*\.(?:test|spec)\.(?:[cm]?js|[cm]?ts)$/.test(p))
        .sort()
        .slice(0, 3);
      for (const tf of testFiles) {
        const raw = await workspace.read(tf).catch(() => "");
        if (!raw) continue;
        const imps = raw
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => /^import\b/.test(l))
          .map((l) => l.replace(/from\s+(['"])\.\.\/src\//g, "from $1./src/"))
          .slice(0, 12);
        if (imps.length > 0) lines.push(`// From ${tf} (adjusted to repo-root ./src/... specifiers):\n${imps.join("\n")}`);
      }
      const touchedSrc = [...new Set([...candA.changed, ...candA.made, ...candB.changed, ...candB.made])]
        .filter((p) => /^src\/.*\.(?:[cm]?js|[cm]?ts)$/.test(p))
        .slice(0, 12);
      for (const sp of touchedSrc) {
        const raw = await tools.shell(`head -n 160 -- ${qShell(`${candB.dir}/${sp}`)}`, { timeout: 5_000 }).then((r) => r.stdout, () => "");
        if (!raw) continue;
        const exps = raw
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => /^export\s+(?:async\s+)?(?:function|class|const)\b/.test(l))
          .map((l) => l.replace(/\{[\s\S]*$/, "").trim().slice(0, 120))
          .slice(0, 6);
        if (exps.length > 0) lines.push(`// ${sp}: ${exps.join(" | ")}`);
      }
      return lines.join("\n").slice(0, 2_600);
    };

    const prepProbeCopy = async (srcDir: string, dstDir: string) => {
      await tools.shell(
        `mkdir -p -- ${qShell(dstDir)} && tar --exclude=node_modules --exclude=.git -cf - -C ${qShell(srcDir)} . | tar -xf - -C ${qShell(dstDir)}`,
        { timeout: 30_000 },
      );
      await tools.shell(
        `if [ ! -e ${qShell(`${dstDir}/node_modules`)} ] && [ -e ${qShell(`${targetDir}/node_modules`)} ]; then ln -s ${qShell(`${targetDir}/node_modules`)} ${qShell(`${dstDir}/node_modules`)}; fi`,
        { timeout: 10_000 },
      );
    };

    const runSingleProbeDetailed = async (srcDir: string, probeCode: string, tag: string): Promise<{ ok: boolean; output: string }> => {
      const box = `${scratchRoot}/pdet-${tag}-${Date.now().toString(36)}`;
      try {
        await prepProbeCopy(srcDir, box);
        const enc = encodeURIComponent(probeCode);
        const w = await tools.shell(
          `node -e 'require("fs").writeFileSync(process.argv[1], decodeURIComponent(process.argv[2]))' ${qShell(`${box}/.trama-falsify-probe.mjs`)} ${qShell(enc)}`,
          { timeout: 5_000 },
        );
        if (w.exitCode !== 0) return { ok: false, output: "failed to write probe" };
        const r = await tools.shell(`cd ${qShell(box)} && node .trama-falsify-probe.mjs`, { timeout: 8_000 });
        const ok = !r.timedOut && r.exitCode === 0;
        const msg = [r.stdout.trim(), r.stderr.trim()].filter(Boolean).join("\n").slice(0, 900);
        return { ok, output: ok ? "PASS (exit 0)" : `FAIL (exit ${r.timedOut ? 124 : r.exitCode}): ${msg || "(no output)"}` };
      } catch (e) {
        return { ok: false, output: `FAIL: ${String(e).slice(0, 300)}` };
      } finally {
        await tools.shell(`rm -rf -- ${qShell(box)}`).catch(() => {});
      }
    };

    const runProbesOnDir = async (srcDir: string, probes: string[], tag: string): Promise<boolean[]> => {
      if (probes.length === 0) return [];
      const box = `${scratchRoot}/pbox-${tag}-${Date.now().toString(36)}`;
      const vec: boolean[] = [];
      try {
        for (let i = 0; i < probes.length; i++) {
          const d = `${box}/p-${i}`;
          await prepProbeCopy(srcDir, d);
          const enc = encodeURIComponent(probes[i]);
          const w = await tools.shell(
            `node -e 'require("fs").writeFileSync(process.argv[1], decodeURIComponent(process.argv[2]))' ${qShell(`${d}/.trama-falsify-probe.mjs`)} ${qShell(enc)}`,
            { timeout: 5_000 },
          );
          if (w.exitCode !== 0) {
            vec.push(false);
            continue;
          }
          const r = await tools.shell(`cd ${qShell(d)} && node .trama-falsify-probe.mjs`, { timeout: 6_000 });
          vec.push(!r.timedOut && r.exitCode === 0);
        }
      } catch {
        while (vec.length < probes.length) vec.push(false);
      } finally {
        await tools.shell(`rm -rf -- ${qShell(box)}`).catch(() => {});
      }
      return vec;
    };

    const runDifferentialProbes = async (
      candA: CandidateEval,
      candB: CandidateEval,
      probes: string[],
    ): Promise<{ decisive: number; scoreA: number; scoreB: number; vecA: boolean[]; vecB: boolean[] }> => {
      if (probes.length === 0) return { decisive: 0, scoreA: 0, scoreB: 0, vecA: [], vecB: [] };
      const [vecA, vecB] = await Promise.all([
        runProbesOnDir(candA.dir, probes, "A"),
        runProbesOnDir(candB.dir, probes, "B"),
      ]);
      let decisive = 0, scoreA = 0, scoreB = 0;
      for (let i = 0; i < probes.length; i++) {
        if (vecA[i] !== vecB[i]) {
          decisive += 1;
          if (vecA[i]) scoreA += 1;
          else scoreB += 1;
        }
      }
      return { decisive, scoreA, scoreB, vecA, vecB };
    };

    /**
     * Clean-context pairwise diff & executable falsification arbitration when two passing candidates diverge:
     * 1. If `judgeWith` is configured and >= 2 calls remain, run `judgeWith` on each candidate;
     * 2. Otherwise, if `useArbiter` and >= 1 model call + >= 12,000 tokens remain, ask a single clean-context
     *    `agent.complete({ tools: [] })` arbiter to emit 1-3 differential falsification probes (` ```probe ... ``` `)
     *    plus a tie-breaking `VERDICT: A | B`, then execute the probes at $0.00 against isolated copies of A and B!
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
            if (rd) { archDoc = rd.slice(0, 12_000); break; }
          }
        }
        const [diffA, deltaAB, importSheet, branchProbeEvidence] = await Promise.all([
          candidateDiff(candA, targetDir, initialSums, 9_000),
          candidateDiff(candB, candA.dir, candA.sums, 14_000),
          useFalsifyProbes ? buildPublicImportCheatSheet(candA, candB) : Promise.resolve(""),
          useFalsifyProbes && candB.specProbe
            ? Promise.all([
                runSingleProbeDetailed(candA.dir, candB.specProbe, "bpA"),
                runSingleProbeDetailed(candB.dir, candB.specProbe, "bpB"),
              ]).then(([ra, rb]) => ({ ra, rb, code: candB.specProbe! }))
            : Promise.resolve(undefined),
        ]);
        const branchProbeBlock = branchProbeEvidence
          ? `[Branch-synthesized reproducer probe differential ($0 executed — verify against ARCHITECTURE.md that this probe tests only genuine documented guarantees and not invented assumptions)]\n` +
            `- Candidate A (${candA.name}): ${branchProbeEvidence.ra.output}\n` +
            `- Candidate B (${candB.name}): ${branchProbeEvidence.rb.output}\n` +
            `\`\`\`mjs\n${branchProbeEvidence.code.slice(0, 3_200)}\n\`\`\``
          : "";
        const sys = useFalsifyProbes
          ? "You are a clean-context software patch arbiter with differential falsification. Both Candidate A and Candidate B already pass the visible test suite, so you must test silent cross-module invariants, state-machine/rollback deep-cloning, schema/epoch & falsy/negative/0 edge cases, comparator tie-breaking, and asymptotic complexity. First emit 1-2 self-contained ```probe ... ``` ESM Node.js scripts (run from repo root via `node probe.mjs`, importing `./src/...` and `node:assert/strict`, exiting 0 iff the documented specification holds and throwing on any violation where A and B differ), then state brief reasoning and end with `VERDICT: A` or `VERDICT: B`."
          : "You are a clean-context software patch arbiter. Both Candidate A and Candidate B pass the visible test suite, so you must judge silent cross-module invariants, state-machine/rollback completeness, schema/epoch & negative-number edge cases, asymptotic complexity, and absence of regressions. End your response with `VERDICT: A` or `VERDICT: B`.";
        const ask = [
          `[Task]\n${task}`,
          ...(archDoc ? [`[Architecture & Invariants]\n${archDoc}`] : []),
          ...(importSheet ? [`[Repo-root ESM import specifiers & touched exports for \`\`\`probe\`\`\` scripts]\n${importSheet}`] : []),
          `[Candidate A (${candA.name}: ${candA.changed.length} files changed)]\n${diffA}`,
          `[Delta from Candidate A to Candidate B (${candB.name}); apply this diff to A, not to the original]\n${deltaAB}`,
          ...(branchProbeBlock ? [branchProbeBlock] : []),
          useFalsifyProbes
            ? `1. Emit 1-2 concise \`\`\`probe\nimport assert from "node:assert/strict";\n...\n\`\`\` ESM falsification scripts targeting the exact documented invariants where Candidate A and Candidate B diverge (only test guarantees genuinely required by the task/architecture; never assume undocumented behavior).\n2. Briefly compare A vs B (<= 5 lines) and end with \`VERDICT: A\` or \`VERDICT: B\` (prefer A if B's extra changes look speculative or risk regressions).`
            : `Compare Candidate A and Candidate B strictly on correctness across silent invariants and edge cases (prefer the candidate that fixes genuine cross-module defects without introducing regressions or partial hacks; if Candidate B's extra changes look speculative or break an invariant Candidate A preserved, choose A). Reply briefly (<= 6 lines) and end with \`VERDICT: A\` or \`VERDICT: B\`.`,
        ].join("\n\n");
        try {
          const reply = await agent.complete({
            system: sys,
            messages: [{ role: "user", content: ask }],
            tools: [],
            maxTokens: useFalsifyProbes ? 1_500 : 900,
            ...(judgeModelOpt !== undefined && { model: judgeModelOpt }),
          });
          const text = reply.content.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
          const verdictMatch = /VERDICT:\s*([AB])\b/i.exec(text);
          const arbiterPrefersB = verdictMatch?.[1]?.toUpperCase() === "B";
          if (useFalsifyProbes) {
            const probes = extractProbeSnippets(text);
            if (
              arbiterPrefersB &&
              branchProbeEvidence &&
              !branchProbeEvidence.ra.ok &&
              branchProbeEvidence.rb.ok &&
              probes.length < 3
            ) {
              probes.push(branchProbeEvidence.code);
            }
            probeStats.probesExtracted += probes.length;
            if (probes.length > 0) {
              const pr = await runDifferentialProbes(candA, candB, probes);
              probeStats.decisiveProbes += pr.decisive;
              probeStats.scoreA += pr.scoreA;
              probeStats.scoreB += pr.scoreB;

              // $0 Leave-One-Out Sub-Delta Falsification Ablation:
              // If `candB` modified 2..6 `src/` files relative to `candA` and failed at least one falsification probe
              // (e.g. `candB` contains a genuine cross-module fix in file_1 alongside a speculative regression in file_2),
              // test dropping each single delta file at $0. Promote a clean `npm test`-passing sub-delta iff it strictly
              // beats `max(passA, passB)` across all probes without regressing any probe `candA` passed!
              const passA = pr.vecA.filter(Boolean).length;
              const passB = pr.vecB.filter(Boolean).length;
              const deltaFiles = [...new Set([...candA.sums.keys(), ...candB.sums.keys()])]
                .filter((p) => p.startsWith("src/") && candA.sums.get(p) !== candB.sums.get(p))
                .sort();
              if (useSubDeltaProbes && passB < probes.length && deltaFiles.length >= 2 && deltaFiles.length <= 6) {
                let bestSubCount = Math.max(passA, passB);
                let bestDropFile: string | undefined;
                for (let di = 0; di < deltaFiles.length; di++) {
                  const dropRel = deltaFiles[di];
                  const subProbeDir = `${scratchRoot}/subdelta-p-${di}-${Date.now().toString(36)}`;
                  try {
                    await prepProbeCopy(candB.dir, subProbeDir);
                    if (candA.sums.has(dropRel)) {
                      const sl = dropRel.lastIndexOf("/");
                      if (sl > 0) await tools.shell(`mkdir -p -- ${qShell(`${subProbeDir}/${dropRel.slice(0, sl)}`)}`, { timeout: 5_000 });
                      await tools.shell(`cp -f -- ${qShell(`${candA.dir}/${dropRel}`)} ${qShell(`${subProbeDir}/${dropRel}`)}`, { timeout: 5_000 });
                    } else {
                      await tools.shell(`rm -f -- ${qShell(`${subProbeDir}/${dropRel}`)}`, { timeout: 5_000 });
                    }
                    const vecSub = await runProbesOnDir(subProbeDir, probes, `sub${di}`);
                    const passSub = vecSub.filter(Boolean).length;
                    const noRegressOverA = probes.every((_, idx) => !pr.vecA[idx] || vecSub[idx]);
                    if (passSub > bestSubCount && noRegressOverA) {
                      bestSubCount = passSub;
                      bestDropFile = dropRel;
                    }
                  } finally {
                    await tools.shell(`rm -rf -- ${qShell(subProbeDir)}`).catch(() => {});
                  }
                }
                if (bestDropFile !== undefined) {
                  const refinedDir = `${scratchRoot}/branch-refined-${Date.now().toString(36)}`;
                  await prepProbeCopy(candB.dir, refinedDir);
                  if (candA.sums.has(bestDropFile)) {
                    const sl = bestDropFile.lastIndexOf("/");
                    if (sl > 0) await tools.shell(`mkdir -p -- ${qShell(`${refinedDir}/${bestDropFile.slice(0, sl)}`)}`, { timeout: 5_000 });
                    await tools.shell(`cp -f -- ${qShell(`${candA.dir}/${bestDropFile}`)} ${qShell(`${refinedDir}/${bestDropFile}`)}`, { timeout: 5_000 });
                  } else {
                    await tools.shell(`rm -f -- ${qShell(`${refinedDir}/${bestDropFile}`)}`, { timeout: 5_000 });
                  }
                  const refinedEval = await evaluateCandidateDir(
                    `${candB.name}-subdelta`,
                    refinedDir,
                    "done",
                    0,
                    candA.sums,
                    [...candA.changed, ...candA.made, ...candA.gone],
                  );
                  if (refinedEval.testOk && !refinedEval.protectedTouched && !refinedEval.scratchLeft) {
                    probeStats.subDeltaRefinements = (probeStats.subDeltaRefinements ?? 0) + 1;
                    return { chosen: refinedEval, usedArbiter: true };
                  }
                }
              }

              if (pr.scoreA !== pr.scoreB) {
                return { chosen: pr.scoreB > pr.scoreA ? candB : candA, usedArbiter: true };
              }
            }
          }
          const m = /VERDICT:\s*([AB])\b/i.exec(text);
          if (m) {
            return { chosen: m[1].toUpperCase() === "B" ? candB : candA, usedArbiter: true };
          }
        } catch {
          // Budget spent or provider error: fall through to conservative 0-call fallback.
        }
      }

      // Conservative 0-call fallback (only reached when no arbiter call could run):
      // promote pure-additive supersets that kept 100% of trunk's edited files intact, or clean `done` over unfinished trunk.
      if (candA.isTrunk && candB.pureAdditiveOverTrunk) {
        return { chosen: candB, usedArbiter: false };
      }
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
    // Under `falsifyFirst` with < 11 total calls, consolidate to 2 branches (1 deep trunk + 1 >=3-call falsify-then-patch fork + 1 arbiter)
    // so forks never starve into 2-call blind edits without a post-edit verification turn.
    const effectiveBranchCount =
      useFalsifyFirst &&
      forkMode === "post-patch" &&
      explicitBranchCalls === undefined &&
      remTotal !== undefined &&
      Number.isFinite(remTotal) &&
      remTotal < 11
        ? Math.min(branchCount, 2)
        : branchCount;
    // Conditionally preserve 1 live call for conflicting passing patches when >= 6 total calls are available
    // (e.g. 7 calls -> 4 trunk + 2 post-patch branch + 1 arbiter; 9 calls falsifyFirst -> 5 trunk + 3 fork + 1 arbiter).
    const reserveForConflict = useArbiter &&
      forkMode === "post-patch" &&
      effectiveBranchCount >= 2 &&
      remTotal !== undefined &&
      Number.isFinite(remTotal) &&
      remTotal >= 6 &&
      explicitTrunkCalls === undefined &&
      explicitBranchCalls === undefined;
    let trunkCalls = explicitTrunkCalls;
    let perBranchCalls = explicitBranchCalls;
    if (trunkCalls === undefined && remTotal !== undefined && Number.isFinite(remTotal)) {
      if (effectiveBranchCount === 1 || remTotal <= 3) {
        trunkCalls = remTotal;
      } else if (forkMode === "post-patch") {
        if (useFalsifyFirst && effectiveBranchCount === 2) {
          // Adaptive Trunk-First geometry:
          //   remTotal=9 -> 5 trunk + 3 fork (+1 arbiter; or 4 fork if trunk finishes in <=4 calls);
          //   remTotal=8 -> 4 trunk + 3 fork + 1 arbiter;
          //   remTotal=7 -> 4 trunk + 2 fork + 1 arbiter (or 3 fork if trunk finishes in <=3 calls).
          const minForkCalls = remTotal >= 8 ? 3 : 2;
          trunkCalls = Math.max(2, remTotal - minForkCalls - Number(reserveForConflict));
        } else {
          // At 7 calls / 2 branches: 4 trunk + 2 branch-2 + 1 arbiter;
          // At 9 calls / 3 branches: 4 trunk + 2 branch-2 + 2 branch-3 + 1 arbiter.
          const postPatchReserve = effectiveBranchCount >= 3 && remTotal >= 8
            ? Math.min(2 * (effectiveBranchCount - 1), Math.max(2, remTotal - 4 - Number(reserveForConflict)))
            : Math.min(2 * (effectiveBranchCount - 1), Math.max(1, Math.floor(remTotal * 0.32)));
          trunkCalls = Math.max(2, remTotal - postPatchReserve - Number(reserveForConflict));
        }
      } else {
        // Early-fork geometry: split trunk ~ceil((remTotal + 1) / effectiveBranchCount) (e.g. 4 + 3 at remTotal=7, B=2).
        trunkCalls = Math.max(2, Math.ceil((remTotal + 1) / effectiveBranchCount));
        if (perBranchCalls === undefined) {
          perBranchCalls = Math.max(1, Math.floor((remTotal - trunkCalls) / (effectiveBranchCount - 1)));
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
      unseenRepoSrc.length === 0;

    // Determine fork cut point:
    // - "post-patch": replay ALL `trunkModelTurns` (`K`) at $0.00 (including all trunk writes, intercepting any Turn-K `finish` inside `coding-harness` so Turn K+1 continues live on top of the trunk patch!).
    // - "early": replay `explicitForkAfter ?? 1` turns (`modelCalls: 1`) and diverge from Turn 2.
    const forkCut = forkMode === "post-patch"
      ? (explicitForkAfter !== undefined ? Math.min(explicitForkAfter, Math.max(1, trunkModelTurns)) : trunkModelTurns)
      : (explicitForkAfter ?? 1);
    const canFork = !skipAdaptiveFork &&
      effectiveBranchCount > 1 &&
      trunkRunId !== undefined &&
      (forkMode === "post-patch" ? trunkModelTurns >= 1 : trunkModelTurns > forkCut);

    if (canFork) {
      for (let b = 2; b <= effectiveBranchCount; b++) {
        const uNow = await ctx.usage();
        const remNow = uNow.remaining.calls;
        if (remNow !== undefined && remNow < 1) break;
        const remainingBranches = effectiveBranchCount - b + 1;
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
        const useOrthogonalPartition =
          useCleanPostPatchPacket &&
          partitionPostPatch &&
          effectiveBranchCount >= 3 &&
          workerAccepts("partitionCount") &&
          workerAccepts("partitionIndex");
        const passFalsifyFirst = useFalsifyFirst && forkMode === "post-patch" && workerAccepts("falsifyFirst");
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
            ...(useOrthogonalPartition && { partitionIndex: b - 2, partitionCount: effectiveBranchCount - 1 }),
            ...(passFalsifyFirst && { falsifyFirst: true }),
          },
        });
        const forkHist = await runner.readHistory(workerDir, { runs: 1 });
        const forkRunId = forkHist.runs.at(-1)?.run;
        const forkDig = forkRunId ? await runner.summarizeJournal(workerDir, { run: forkRunId }).catch(() => null) : null;
        const repModels = forkDig?.forkedFrom?.modelCallsReplayed ?? 0;
        totalReplayedModelCalls += repModels;
        const forkSpecProbe = typeof (forkRes.result as Record<string, unknown> | undefined)?.specProbe === "string"
          ? String((forkRes.result as Record<string, unknown>).specProbe).trim()
          : undefined;
        candidates.push(
          await evaluateCandidateDir(
            `branch-${b}`,
            bDir,
            forkRes.status,
            repModels,
            trunkEval.sums,
            [...trunkEval.changed, ...trunkEval.made, ...trunkEval.gone],
            forkSpecProbe || undefined,
          ),
        );
      }
    }

    // If every trajectory branch explicitly failed without passing an independent test suite, fail cleanly without touching the caller's workspace.
    if (candidates.every((c) => c.status !== "done" && (!c.testOk || verifyCmd === undefined))) {
      await ctx.fail(trunkRes.reason ?? "All trajectory branches failed without passing verification.");
    }

    // --- Stage A: $0 Patch Composition (`Trunk ⊕ Δ_2 ⊕ Δ_3` for post-patch; Disjoint-File Union for early-fork) ---
    // 1. In `post-patch` mode with >= 2 forked branches that each produced distinct trunk-relative `src/` deltas,
    //    compose all non-conflicting trunk-relative deltas onto `trunkEval` (`Trunk ⊕ Δ_2 ⊕ Δ_3`) at $0.00!
    // 2. When `vetAdditive` is true and arbiter budget remains, place the composed candidate into `validPassing` as
    //    the unified multi-branch challenger against `trunkEval` so 1 arbiter call (+ $0 sub-delta ablation) vets all
    //    branches together instead of burning the sole arbiter call on a partial binary tournament!
    const cleanEdited = candidates
      .filter((c) => !c.protectedTouched && !c.scratchLeft && (c.changed.length + c.made.length + c.gone.length) > 0)
      .sort((a, b) => Number(b.testOk) - Number(a.testOk));
    let validPassing = candidates.filter((c) => c.testOk && !c.protectedTouched && !c.scratchLeft && (c.changed.length + c.made.length + c.gone.length) > 0);
    let mergedCand: CandidateEval | undefined;
    let composedPostPatchCand: CandidateEval | undefined;

    if (forkMode === "post-patch" && candidates.length >= 3) {
      const postBranches = candidates
        .slice(1)
        .filter((c) => !c.protectedTouched && !c.scratchLeft && (c.testOk || !trunkEval.testOk) && !sameEdits(c, trunkEval));
      if (postBranches.length >= 2) {
        // Collect non-conflicting trunk-relative `src/` edits across post-patch branches.
        const chosenSourceByPath = new Map<string, { fromDir: string; sum: string; action: "write" | "delete" }>();
        const conflictedPaths = new Set<string>();
        const contributingBranches = new Set<string>();
        for (const br of postBranches) {
          const allRelPaths = new Set([...trunkEval.sums.keys(), ...br.sums.keys()]);
          for (const p of allRelPaths) {
            if (!p.startsWith("src/")) continue;
            const tSum = trunkEval.sums.get(p);
            const bSum = br.sums.get(p);
            if (tSum === bSum) continue;
            if (conflictedPaths.has(p)) continue;
            const prev = chosenSourceByPath.get(p);
            if (!prev) {
              chosenSourceByPath.set(p, { fromDir: br.dir, sum: bSum ?? "__DELETED__", action: bSum !== undefined ? "write" : "delete" });
              contributingBranches.add(br.name);
            } else if (prev.sum !== (bSum ?? "__DELETED__")) {
              // Conflicting edits to the same file across two post-patch branches: keep non-conflicting union files only
              chosenSourceByPath.delete(p);
              conflictedPaths.add(p);
            }
          }
        }
        if (chosenSourceByPath.size >= 2 && contributingBranches.size >= 2) {
          const compDir = `${scratchRoot}/branch-composed`;
          await tools.shell(
            `mkdir -p -- ${qShell(compDir)} && tar -cf - -C ${qShell(trunkEval.dir)} . | tar -xf - -C ${qShell(compDir)}`,
            { timeout: 120_000 },
          );
          for (const [rel, spec] of chosenSourceByPath.entries()) {
            if (spec.action === "delete") {
              await tools.shell(`rm -f -- ${qShell(`${compDir}/${rel}`)}`, { timeout: 15_000 });
            } else {
              const sl = rel.lastIndexOf("/");
              if (sl > 0) await tools.shell(`mkdir -p -- ${qShell(`${compDir}/${rel.slice(0, sl)}`)}`, { timeout: 15_000 });
              await tools.shell(`cp -f -- ${qShell(`${spec.fromDir}/${rel}`)} ${qShell(`${compDir}/${rel}`)}`, { timeout: 15_000 });
            }
          }
          const compName = [...contributingBranches].sort().join("+");
          const cEval = await evaluateCandidateDir(
            compName,
            compDir,
            "done",
            0,
            trunkEval.sums,
            [...trunkEval.changed, ...trunkEval.made, ...trunkEval.gone],
          );
          if (
            cEval.testOk &&
            !cEval.protectedTouched &&
            !cEval.scratchLeft &&
            candidates.every((c) => !sameEdits(c, cEval))
          ) {
            composedPostPatchCand = cEval;
          }
        }
      }
    }

    const remForUnionCheck = (await ctx.usage()).remaining.calls;
    const arbiterCanVet = useArbiter && (remForUnionCheck === undefined || remForUnionCheck >= 1);

    if (composedPostPatchCand !== undefined) {
      if (vetAdditive && trunkEval.testOk && arbiterCanVet) {
        // Replace individual post-patch forks in the tournament with their unified composed patch so 1 arbiter call
        // (+ $0 sub-delta ablation) evaluates `trunkEval` vs `Trunk ⊕ Δ_2 ⊕ Δ_3` directly!
        validPassing = [trunkEval, composedPostPatchCand];
      } else {
        mergedCand = composedPostPatchCand;
      }
    } else if (cleanEdited.length >= 2) {
      const primary = cleanEdited[0];
      const secondary = cleanEdited[1];
      const arbiterCanVetAdditive = vetAdditive && primary.testOk && secondary.testOk && arbiterCanVet;
      if (!sameEdits(primary, secondary) && !(secondary.testOk && secondary.pureAdditiveOverTrunk) && !arbiterCanVetAdditive) {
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
      if (verifyCmd !== undefined) {
        await ctx.fail(trunkRes.reason ?? `No trajectory branch passed verification command: ${verifyCmd}`);
      }
      const fallbackPool = candidates.filter((c) => c.status === "done" && !c.protectedTouched && !c.scratchLeft && (c.changed.length + c.made.length + c.gone.length) > 0);
      best = fallbackPool[0];
    } else if (validPassing.length === 1) {
      best = validPassing[0];
    } else {
      let current = validPassing[0];
      for (let i = 1; i < validPassing.length; i++) {
        const challenger = validPassing[i];
        if (sameEdits(current, challenger)) continue;
        if (!vetAdditive && current.isTrunk && challenger.pureAdditiveOverTrunk) {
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

    const wasMergedWinner = Boolean(
      (mergedCand !== undefined && best?.name === mergedCand.name) ||
      (composedPostPatchCand !== undefined && best?.name.startsWith(composedPostPatchCand.name)),
    );

    await ctx.done({
      winner: best?.name ?? "branch-1",
      forkMode,
      branchesRun: candidates.length,
      replayedModelCalls: totalReplayedModelCalls,
      merged: wasMergedWinner,
      arbitrated,
      ...(probeStats.probesExtracted > 0 && { probeArbitration: probeStats }),
      filesChanged: best ? [...best.changed, ...best.made].sort() : [],
    });
  } finally {
    await tools.shell(`rm -rf -- ${qShell(scratchRoot)}`).catch(() => {});
  }
}
