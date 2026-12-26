# minimal-harness

A minimal (`~125`-line), `types: []` programmable agent harness built directly on `agent.complete`.

Unlike [`coding-harness`](../coding-harness) (which bundles batch file tools, static defect hints, workspace checkpoints, and multi-tier clean-context auditing), `minimal-harness` contains zero domain-specific heuristics:

- **Four workspace tools**: `read`, `write`, `shell`, and `finish` (operating on the run's `workspaceDir` when given, or on the project directory otherwise).
- **Budget-aware settlement**: checks `await ctx.usage()` before each model request so runs under tight `--budget calls=N` caps settle cleanly rather than failing mid-turn.
- **Replay & trajectory-fork ready**: supports `branchNote` and `branchAtTurn` out of the box so `trama run --fork` and [`branch-harness`](../branch-harness) can replay prefixes at `$0` and inject orthogonal branch instructions.
- **Clean evolution seed**: serves both as a concise starting point to customize by hand and as an unopinionated seed for [`improve-system`](../improve-system) on new task domains.

## Usage

```sh
cp -r examples/minimal-harness ~/.trama/projects/minimal-harness
trama run minimal-harness --workspace /path/to/work --arg task="Implement and verify the specification"
```
