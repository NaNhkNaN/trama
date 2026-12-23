# code-auditor

An independent, clean-context auditor for work on a codebase, written as a program.

A model that has spent many turns diagnosing and editing a codebase carries its own assumptions in its conversation. `code-auditor` starts with none of that conversation: pointed at the same workspace (`--workspace <dir>`, or `auditWith` on `coding-harness`), it sees the files as they stand now, reads the architecture notes and source modules — above all the sibling modules the worker did *not* touch — and runs adversarial probes (`node --input-type=module -e '…'`, scripts under `/tmp`, and the test suite) to test cross-module contracts, rollback/state invariants, boundary conditions, defensive copies, and asymptotic behavior.

It is strictly read-only on the workspace: before running any probe it snapshots the workspace, and after every `probe_shell` call (and on exit) it verifies checksums and restores anything a probe touched.

And it watches its own effective budget via `ctx.usage()`: whether constrained by its own `budget` or by a parent harness's shared budget and `reserve`, when one model call remains it switches directly to `verdict` so its findings are returned cleanly instead of being lost to budget exhaustion.

To copy it among your projects and pair it with `coding-harness`:

```sh
trama examples code-auditor
trama examples coding-harness --as harness
trama run harness --workspace /path/to/a/codebase \
  --arg auditWith=code-auditor \
  --arg auditWhen=adaptive \
  --arg task="Fix the defect and verify cross-module invariants."
```

Because `code-auditor` is a separate project, you can give it a stronger reviewer model than the worker harness uses (`trama config --project code-auditor model <model>`, or `--arg auditModel=provider/model`), or evolve both projects together with `improve-system`.

Run by itself with `--arg dryRun=true` (its own default `input.args`), or with no workspace, it settles at once with `{ approved: true, findings: [], probesRun: 0 }` without asking a model — which is how new versions of it validate deterministically.
