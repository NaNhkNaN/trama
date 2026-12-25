# branch-harness

Prefix-replayed trajectory forking harness built on Runtime Stage 3 (`RunOptions.forkFrom`), supporting two geometries:

1. **`forkMode: "post-patch"` (default)** — Allocates sequential headroom to the trunk (`branch-1`, e.g. `4` of `7` calls with `1` conditional call reserved for pairwise conflict arbitration) so incremental models complete multi-fault repairs without depth starvation, then replays **all `K` trunk turns + workspace edits at `$0.00` and `0` metered calls** (`reapplyWrites: true`) and assembles a clean-context post-patch review packet (`reviewPatchedTree: true`) so `branch-2` hunts residual cross-layer invariants without inheriting trunk confirmation bias. Supports `forkWhen: "adaptive"` to skip post-patch forking at `$0` when a compact trunk already passed tests and inspected all `src/` modules.
2. **`forkMode: "early"`** — Replays the trunk's Turn-1 orientation & exploration prefix (`forkAfterModelCalls: 1`) at `$0.00` across parallel hypothesis branches (`branch-2..N`).

Settlement uses a three-stage arbiter:
- `$0` test & protected-file gate + `$0` non-conflicting disjoint-file patch union (`branch-1+branch-2`);
- Pure additive post-patch superset promotion when `branch-2` preserves 100% of `branch-1`'s edited files byte-for-byte and cleanly patches additional coupled `src/` modules;
- Clean-context incremental delta-diff & executable differential-falsification arbitration (`judgeWith` subprogram or `1`-call `agent.complete` comparing `diff(initial -> A)` + `diff(A -> B)` and executing `1–2` generated ` ```probe ... ``` ` ESM invariant scripts at `$0.00` on isolated copies of A and B) whenever two passing branches diverge and `>= 1` call remains (releasing the reserved arbiter call to the repair fork if the trunk failed its test gate, and falling back to `$0` pure-additive superset or trunk when `0` calls remain).

```bash
trama examples coding-harness
trama examples branch-harness
trama run branch-harness --workspace /path/to/repo --arg task="Fix all cross-module defects"
```
