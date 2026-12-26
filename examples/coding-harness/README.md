# coding-harness

An adaptive two-tier coding harness written as an ordinary trama program (`program.ts`), built directly on `agent.complete()`.

Instead of delegating the loop to an opaque framework, `coding-harness` manages the conversation, tools, context compaction, verification preflights, and optional clean-context review in plain TypeScript you can read and modify:

- **Workspace & symbol navigation:** `read`, `read_lines`, `read_many`, `list`, `grep_files`, `read_symbol`, `find_references`, `write`, `edit`, `apply_edits`, `shell`, and `checkpoint` / `restore`.
- **Two-tier verification:** runs `$0` post-edit structural and symbol/reference checks in TypeScript (Tier 1) and can invoke an independent clean-context auditor project such as [`code-auditor`](../code-auditor) under a child budget with a parent `reserve` (Tier 2: `--arg auditWith=code-auditor`).
- **Budget & trajectory-fork aware:** inspects `ctx.usage()` so runs under tight `--budget` caps settle cleanly before exhausting calls, and accepts `branchNote` / `branchAtTurn` for zero-cost prefix forking (`trama run --fork` and [`branch-harness`](../branch-harness)).
- **Long-context compaction:** trims older tool outputs first (`forgotten`, preserving provider prompt caches until `--arg forgetAt=...` tokens is crossed) and summarizes earlier turns (`summed`) only when trimming is no longer enough, while tracking actual workspace file diffs (`files: { changed, made, gone }`).

*(Looking for a ~130-line starter loop with zero heuristics? See [`minimal-harness`](../minimal-harness).)*

## Usage

Copy `coding-harness` into your projects and point it at any target codebase via `--workspace`:

```sh
trama examples coding-harness --as my-harness
trama run my-harness --workspace /path/to/a/codebase --arg task="Make the failing tests pass. Do not change the tests."
```

Or invoke it programmatically through `@trama-dev/runtime/runner`:

```ts
await runProgram({
  projectDir: resolveProject("my-harness"),
  workspaceDir: "/path/to/a/codebase",
  args: { task: "Make the failing tests pass." },
});
```

Pass `--arg model=provider/model` (or `trama run --model provider/model`) to serve the run with a specific worker model while keeping `my-harness` a single versioned project whose runs can be graded and compared across tasks (`examples/improve-by-check` or `examples/improve-system`).

### Pairing with a clean-context auditor

```sh
trama examples code-auditor
trama run my-harness --workspace /path/to/a/codebase \
  --arg auditWith=code-auditor \
  --arg auditWhen=adaptive \
  --arg auditModel=openai/gpt-5.4 \
  --arg task="Fix the defect and verify cross-module invariants."
```

### Giving the agent access to trama programs

```sh
# Read and run existing trama projects as tools (no project mutations)
trama run my-harness --workspace /path/to/a/codebase --arg programs=use --arg task="…"

# Full self-bootstrapping: also create projects and stage/promote versions
trama run my-harness --workspace /path/to/a/codebase --arg programs=make --arg task="…"
```

With `programs=use`, the model can list projects (`programs`), inspect contracts and run history (`program`), and invoke any project in the current workspace (`run_program`, with optional model overrides and parent budget reserves). With `programs=make` (or `programs=true`, whenever the run was not started with `--no-making`), it also gets `program_guide`, `make_program`, `add_version`, and `use_version` — allowing it to build persistent reusable tools and stage or switch versions of any project (including `my-harness` itself, effective on the next run). Every call routes through the run's runner, metered under its budget, recorded in `trama journal`, and held to the runner's reach guards.
