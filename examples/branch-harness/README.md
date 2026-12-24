# branch-harness

An official Runtime Stage 3 (`RunOptions.forkFrom`) coordinator that eliminates single-trajectory lock-in under tight model budgets:

1. **Trunk Run (`branch-1`)**: Runs `worker` (default `coding-harness`) on an isolated copy of the workspace, recording the initial repository orientation, barrel-resolved module slice, and Turn-1 tool exploration in its journal.
2. **Zero-Cost Prefix-Replayed Forks (`branch-2..B`)**: Forks additional branches via `runProgram({ ..., forkFrom: { projectDir: workerDir, run: trunkRunId, modelCalls: 1, reapplyWrites: true } })`. Turn 1 is replayed from the trunk's journal in milliseconds at **$0.00 and 0 model calls**, and Turn 2 diverges live under an orthogonal verification directive (`branchNote`).
3. **`$0` Tournament & Disjoint-Patch Union Arbitration**: Verifies all completed branch workspaces against `npm test` and protected-path invariants, checks whether complementary passing branches merge cleanly across disjoint `src/` modules, and syncs the winning workspace back to the target directory.
