# branch-harness

Prefix-replayed trajectory forking harness built on Runtime Stage 3 (`RunOptions.forkFrom`), supporting two geometries:

1. **`forkMode: "post-patch"` (default)** — Allocates deep sequential headroom to the trunk (`branch-1`, e.g. `5` of `7` calls) so incremental models complete multi-fault repairs without depth starvation, then replays **all `K` trunk turns + workspace edits at `$0.00` and `0` metered calls** (`reapplyWrites: true`) to fork an adversarial post-patch sweep (`branch-2`) that hunts residual cross-layer invariants on top of the trunk patch.
2. **`forkMode: "early"`** — Replays the trunk's Turn-1 orientation & exploration prefix (`forkAfterModelCalls: 1`) at `$0.00` across parallel hypothesis branches (`branch-2..N`).

Settlement uses a three-stage arbiter:
- `$0` test & protected-file gate + `$0` non-conflicting disjoint-file patch union (`branch-1+branch-2`);
- Pure additive post-patch superset promotion when `branch-2` preserves 100% of `branch-1`'s edited files byte-for-byte and cleanly patches additional coupled `src/` modules;
- Clean-context pairwise diff arbitration (`judgeWith` subprogram or `1`-call `agent.complete` diff review) when two passing branches have conflicting edits and `>= 1` call remains (falling back safely to the deeper trunk when `0` calls remain).

```bash
trama examples coding-harness
trama examples branch-harness
trama run branch-harness --workspace /path/to/repo --arg task="Fix all cross-module defects"
```
