# improve-system

Evolves a **multi-project** trama system (`project` + optional `companions`) transactionally inside an isolated `RunOptions.projectsDir` namespace:

1. Evaluates the current system on `inputs` (extracting structured white-box execution traces via `summarizeJournal` / `formatRunDigest`) and on physically quarantined `heldBack` tasks.
2. Runs an `architect` harness (`coding-harness` by default) inside the staged `projectsDir` sandbox with `making: true` (optionally providing a disposable sample workspace via `smokeFrom` for end-to-end dry runs, and auto-scaling `architectTurns` from `architectBudget.calls`), allowing it to create new specialized subprograms, upgrade companion programs, tune `meta.json` routing/budgets, and update the entry project without touching live `~/.trama/projects`.
3. Optionally runs an in-sandbox diagnostic trial on `inputs` (`trials=1`) so runtime/wiring errors in newly minted subprograms are fixed before blind `heldBack` gating.
4. Atomically promotes created and updated projects into the live `projectsDir()` only when `heldBack` strictly improves (or holds steady without regression while `inputs` strictly improves and `heldBack` usage drops by `>= 15%`); otherwise discards the staged directory with zero live residue.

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
