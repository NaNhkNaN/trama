# improve-system

Evolves a **multi-project** trama system (`project` + optional `companions`) transactionally inside an isolated `RunOptions.projectsDir` namespace:

1. Evaluates the current system on `inputs` (extracting structured white-box execution traces and per-companion white-box attribution digests via `summarizeJournal` / `formatRunDigest`) and on physically quarantined `heldBack` tasks.
2. Runs an `architect` harness (`coding-harness` by default) inside the staged `projectsDir` sandbox with `making: true` (optionally locking the entry project's worker model via `lockEntryModel: true`, capping dollar spend via `atMostCost`, providing a disposable sample workspace via `smokeFrom` for end-to-end dry runs, bounding `architectTurns` within `architectBudget.calls` minus any audit reserve, salvaging valid staged trees if the architect exhausts its budget mid-pass, and carrying multi-generation `lineage` + rejected `tried` notes in `state.json`), allowing it to create new specialized subprograms, upgrade companion programs, prune obsolete or harmful companions (`allowPrune: true`), tune `meta.json` routing/budgets, and update the entry project without touching live `~/.trama/projects`.
3. Optionally runs an in-sandbox diagnostic trial on `inputs` (`trials=1`) so runtime/wiring errors in newly minted subprograms or dangling references to pruned subprograms are fixed before blind `heldBack` gating.
4. Executes **two-phase atomic promotion (2PC)** into the live `projectsDir()` — pre-validating all newly minted companions and `addVersion` updates (with `$0` `dryRun` pre-arming when supported) before flipping active version pointers or executing `deleteProject` prunes, aligning `atMost` / `atMostCost` checks, and restoring every created, updated, or deleted project byte-for-byte via a LIFO undo stack on any validation error — only when `heldBack` strictly improves (or holds steady without regression while `inputs` strictly improves and `heldBack` usage or cost drops by `>= 15%`).

```bash
trama examples improve-system
trama run improve-system \
  --arg project=my-harness \
  --arg companions='["auditor"]' \
  --arg check=my-judge \
  --arg from=/tasks/{task} \
  --arg inputs='[{"task":"a"},{"task":"b"}]' \
  --arg heldBack='[{"task":"c"},{"task":"d"}]'
```
