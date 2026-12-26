# improve-system

Evolves a **multi-project** trama system (`project` + optional `companions`) transactionally inside an isolated `RunOptions.projectsDir` namespace:

1. Evaluates the current system on `inputs` (extracting structured white-box execution traces and per-companion white-box attribution digests via `summarizeJournal` / `formatRunDigest`) while keeping `heldBack` tasks physically quarantined.
2. Runs one or more `architect` trajectory branches (`architectBranches = 1..3`, replaying the shared initial diagnosis prefix at `$0` via `forkFrom` when `architectBranches >= 2`) inside isolated staged `projectsDir` sandboxes with `making: true`:
   - Exposes a socket-quarantined in-pass micro-trial script (`trialSample`, `maxMicroTrials`) that preflights contract/standalone validity at `$0` and runs sampled `shown` training tasks (`heldBack` is physically unreachable) to return side-by-side baseline-vs-candidate white-box trace diffs before the architect commits its pass.
   - Enforces optional worker model locks (`lockEntryModel`), frozen project guards (`frozenProjects`), dollar/usage ceilings (`atMostCost`, `atMost`), and carries multi-generation `lineage` + rejected `tried` notes in `state.json`.
3. Selects the top candidate branch on `inputs`, optionally runs an in-sandbox diagnostic/cost-slimming retry pass (`trials`, `slimCalls`), and queries `heldBack` **at most once per generation** on the single `shown` winner under either `"strict"` (full-pass count first) or `"pareto"` (`scoreMode: "pareto"`, continuous score primary with a non-regressing `heldBack` full-pass floor).
4. Executes **two-phase atomic promotion (2PC)** into the live `projectsDir()` — pre-validating all newly minted companions and `addVersion` updates before flipping active version pointers or executing `deleteProject` prunes, and restoring every created, updated, or deleted project byte-for-byte via a LIFO undo stack on any validation error.

```bash
trama examples improve-system
trama run improve-system \
  --arg project=my-harness \
  --arg companions='["auditor"]' \
  --arg check=my-judge \
  --arg from=/tasks/{task} \
  --arg architectBranches=2 \
  --arg scoreMode=pareto \
  --arg inputs='[{"task":"a"},{"task":"b"}]' \
  --arg heldBack='[{"task":"c"},{"task":"d"}]'
```
