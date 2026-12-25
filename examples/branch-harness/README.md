# branch-harness

Prefix-replayed trajectory forking harness built on Runtime Stage 3 (`RunOptions.forkFrom`), supporting two geometries:

1. **`forkMode: "post-patch"` (default)** — Allocates sequential headroom to the trunk (`branch-1`, e.g. `5` of `9` calls under `falsifyFirst: true` or `4` of `7` calls, with `1` conditional call reserved for pairwise conflict arbitration) so incremental models complete multi-fault repairs without depth starvation, then replays **all `K` trunk turns + workspace edits at `$0.00` and `0` metered calls** (`reapplyWrites: true`) and assembles a clean-context post-patch review packet (`reviewPatchedTree: true`) so `branch-2` hunts residual cross-layer invariants without inheriting trunk confirmation bias. Supports `falsifyFirst: true` (`run_spec_probes` Turn-1 executable specification-falsification reproducer synthesis, `$0` green-probe early stop without speculative blind edits, and `$0` differential reproducer evidence in arbitration) and `forkWhen: "adaptive"` to skip post-patch forking at `$0` when a compact trunk already passed tests and inspected all `src/` modules.
2. **`forkMode: "early"`** — Replays the trunk's Turn-1 orientation & exploration prefix (`forkAfterModelCalls: 1`) at `$0.00` across parallel hypothesis branches (`branch-2..N`).

Settlement uses a three-stage compositional arbiter:
- `$0` test & protected-file gate + `$0` trunk-relative multi-branch patch composition (`Trunk ⊕ Δ_2 ⊕ Δ_3` across orthogonal post-patch guarantee-owner partitions, or disjoint-file union on early forks);
- Pure additive post-patch superset promotion when a post-patch fork preserves 100% of `branch-1`'s edited files byte-for-byte and cleanly patches additional coupled `src/` modules;
- Clean-context incremental delta-diff, `$0` executable differential-falsification probes (`1–3` ` ```probe ... ``` ` ESM invariant scripts), and `$0` leave-one-out sub-delta falsification ablation (`subDeltaProbes: true`, keeping valid cross-module fixes while dropping any single regressing file edit) whenever passing candidates diverge and `>= 1` call remains.

```bash
trama examples coding-harness
trama examples branch-harness
trama run branch-harness --workspace /path/to/repo --arg task="Fix all cross-module defects"
```
