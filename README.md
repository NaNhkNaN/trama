# trama

> Agents don't need frameworks. They need a runtime.

**trama** is a TypeScript runtime for **programmable, self-bootstrapping agent systems**.

Instead of locking a model inside a fixed loop or an opaque workflow DSL, trama turns every piece of agent behavior into a plain, versioned TypeScript project (`program.ts` + `meta.json`) backed by a policy-free runtime. The harness a model works in, the companion tools and auditors it delegates to, the writer that authors programs, the fixer that repairs crashes, the judge that grades runs, and the loop that tests and promotes new versions — all of them are ordinary programs that you (and your agents) can read, edit, fork, benchmark, and replace.

```bash
npm install -g @trama-dev/cli
```

Requires Node 22.19+ on macOS or Linux. Models are called through [pi](https://github.com/earendil-works/pi), using your provider API key in the environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.) or `~/.pi/agent/auth.json`.

---

## Why trama

The agent ecosystem has largely converged on **code** as the right medium for orchestration and tool use. The real difference now is **where the code stops**:

- **Code mode** (turn- or session-scoped scripts inside an assistant or coding agent) lets a model write code to call tools — confirming that code is the right medium — but the script usually lives for one turn inside someone else's harness rather than as a versioned artifact with an enforced contract and an independent judge.
- **Scripted subagent workflows** rerun saved orchestration scripts, yet can typically only launch that product's built-in subagents, without owning raw model turns, custom context compaction, npm modules, or direct workspace I/O.
- **Agents as code / managed harnesses** version prompts, tools, and eval configs *around* a vendor's loop. You version what goes into the loop, not the loop itself.
- **Durable execution engines** (Temporal, Restate, Inngest) journal workflows so a single process survives arbitrary host crashes. Trama's IPC journal targets a different problem: **program lineage and trajectory control** — zero-cost dry-run replay (`trama replay`), live prefix-replayed trajectory forking (`trama run --fork`), prefix-replayed crash repair (`--replay-on-repair`), and white-box execution digests across numbered versions of the program itself.
- **Open harnesses** (Codex, pi, OpenCode) let you fork and rebuild the product, whereas trama treats harnesses as runtime-managed projects where candidate versions are staged beside the live program, evaluated in isolated namespaces, and promoted or rolled back atomically.
- **Hand-rolled SDK loops** give full loop control, but zero runtime infrastructure — no call-by-call journals, prefix replay, hierarchical budgets with parent reserves, contract checks, or reach guards during evaluation.

Making harnesses programmable — and letting agents modify them — requires runtime discipline. In practice, naive self-modifying loops easily overfit to training prompts, inflate token spend, leak evaluation notes from shared project directories, or regress when paired with a different worker model. **trama addresses this by strictly separating mechanism from policy:**

- **The runtime manages execution and invariants.** Model, tool, workspace, and nested runner calls made through trama cross a single local IPC bridge (while `program.ts` remains free to use Node and npm directly). That boundary gives every program call-by-call journaling, dry-run and prefix-fork replay, white-box trace digests, hierarchical budgets and parent reserves, versioned I/O contracts, scoped project namespaces, copy-on-trial crash repair, and runner-enforced reach guards around judges and fixers.
- **Programs define strategy.** Harnesses, writers, fixers, auditors, judges, and evolution loops live as `program.ts` projects under `~/.trama/projects/<name>/`. Because a running program can import `@trama-dev/runtime/runner` over the same bridge, an agent system can inspect execution traces, synthesize `$0` deterministic companion tools, fork trajectories from recorded prefixes, test multi-project edits against quarantined holdouts, and roll back cleanly when a candidate fails to hold up.

```
┌────────────────────────────────────────────────────────────────────────────┐
│  Policy Layer — Every role is a versioned TypeScript project (program.ts)  │
│                                                                            │
│  Harnesses:   minimal-harness · coding-harness · branch-harness            │
│               harness-by-agent (external ACP agents)                       │
│  Specialists: code-auditor · program-writer · write-by-harness             │
│               write-by-trial · program-fixer · repair-harness              │
│  Evaluation:  check-by-command · check-by-cases · validate-by-replay       │
│  Evolution:   improve-by-check · improve-system · your own projects        │
└─────────────────────────────────────┬──────────────────────────────────────┘
                                      │
            Single Local IPC Bridge   │   @trama-dev/runtime (ctx · agent ·
                                      │   tools · workspace) + /runner
┌─────────────────────────────────────▼──────────────────────────────────────┐
│  Runtime Layer — Policy-free execution, recording, and safety invariants   │
│                                                                            │
│  • Call-by-call journal & trace digests   • Dry-run & live prefix replay   │
│  • Budgets, parent reserves & ctx.usage   • Scoped project namespaces      │
│  • Versioned I/O contracts & history      • Copy-on-trial crash repair     │
│  • Precondition-guarded atomic rollback   • Independent checks & reach     │
└─────────────────────────────────────┬──────────────────────────────────────┘
                                      │
             External Backends & OS   │   Models via pi · External agents
                                      │   via ACP · Container / OS isolation
```

---

## Quick Start

A project is a directory under `~/.trama/projects/<name>/` containing `program.ts`, `meta.json` (its contract and default arguments), `history/` (every version and run outcome), and `logs/journal/` (call-by-call traces).

```bash
# 1. Generate a program from a prompt (validated before installation)
trama create digest "fetch the top 10 Hacker News stories and write digest.md"

# 2. Run it — crashes are repaired in a temporary copy and installed only if fixed
trama run digest

# 3. Evolve it as real TypeScript code
trama update digest "also include the comment count for each story"

# 4. Inspect versions, call traces, dry-run replay, or roll back
trama history digest --runs
trama journal digest
trama replay digest
trama rollback digest 1
```

You never have to use an LLM to write a program. Author `program.ts` directly and register it with an explicit contract:

```bash
trama create summarise "Summarise text and identify risks" \
  --program summarise.ts --contract summarise.json --arg text="$(cat notes.md)"
```

---

## Programmable Harnesses & System Evolution

One-off task scripts are only the entry point. Trama is designed so the **agent harness and its surrounding system** are programmable, composable, and empirically testable.

### 1. Start minimal (`~130` lines) or batteries-included

Trama ships both ends of the harness spectrum as plain TypeScript projects you copy and own:

- **`minimal-harness`** (`~130` lines) — Zero domain heuristics over `agent.complete()`: four workspace tools (`read`, `write`, `shell`, `finish`), budget-aware turn settlement via `ctx.usage()`, and `branchNote` support for trajectory forking. Ideal when you want a clean loop to customize by hand or an unopinionated starting seed for automated evolution.
- **`coding-harness`** — A full two-tier engineering harness with batch navigation/editing (`read_many`, `grep_files`, `read_symbol`, `find_references`, `apply_edits`), workspace checkpoints (`checkpoint` / `restore`), context compaction, `$0` Tier-1 post-edit structural checks, and optional Tier-2 clean-context auditing via **`code-auditor`**.

```bash
trama examples coding-harness --as my-harness
trama examples code-auditor
trama examples check-by-command

trama run my-harness \
  --workspace ./code \
  --arg task="Fix the failing tests and verify cross-module invariants. Do not edit tests." \
  --arg auditWith=code-auditor \
  --arg auditModel=openai/gpt-5.4 \
  --check check-by-command \
  --budget cost=2
```

Notice the separation of concerns:
- `./code` is passed as `--workspace`, while `my-harness` and `code-auditor` remain independent versioned projects with their own run records and model routing.
- When `my-harness` delegates to `code-auditor`, the auditor starts with a **clean conversation context** (free of the worker's prior assumptions), runs read-only adversarial probes with automatic checksum restoration, and runs under a child budget with a parent `reserve` so the worker always retains budget to apply fixes.

### 2. Fork trajectories and fast-forward repairs from recorded prefixes

Because every model, tool, and workspace write call crosses the IPC bridge, trama can **fast-forward a completed prefix of a recorded run at `$0` model cost** (re-applying recorded `workspace.write` / `tools.write` mutations to a fresh workspace copy) and switch seamlessly to live execution from that point:

```bash
# Branch live from a recorded run after its 2nd model turn at $0 prefix cost
trama run my-harness \
  --workspace ./code-branch \
  --fork latest@m2 \
  --arg task="Fix the failing tests; explore an immutable snapshot approach."

# Fast-forward completed prefix calls at $0 if a long run crashes and triggers auto-repair
trama run my-harness --workspace ./code --replay-on-repair --arg task="..."
```

**`branch-harness`** builds directly on `runProgram({ forkFrom })` in user space: it runs a primary trunk trajectory, replays the trunk's prefix and workspace edits at `$0` to launch post-patch clean-context verification branches (or early parallel exploration branches), and settles diverging passing patches via `$0` disjoint patch composition and differential probe scripts.

### 3. Give agents permission-layered access to use and build programs

Inside `coding-harness`, `--arg programs=...` exposes trama projects as callable tools alongside codebase tools, split into two explicit permission tiers backed by `ctx.making`:

- **`--arg programs=use`** (or any `--no-making` run) — Read-only project discovery and execution (`programs`, `program`, `run_program`), optionally routing sub-runs to specific models while keeping a parent budget `reserve`.
- **`--arg programs=make`** (or `programs=true`) — Adds `program_guide`, `make_program`, `add_version`, and `use_version`, allowing the agent to turn repeatable logic into persistent, validated `$0` TypeScript tools — or stage and switch versions of the harness it is currently running inside (taking effect on the next run).

Every nested call — including any `trama` CLI command executed inside the run's shell via `TRAMA_RUNNER` — routes through the parent runner: metered under the shared `--budget`, recorded in the run's journal, and blocked from tampering with the run's active checker, fixer, or validator.

### 4. Evolve single projects or multi-project systems behind quarantined checks

Variation without disciplined selection quickly regresses. Trama ships two evolutionary orchestrators built entirely on `@trama-dev/runtime/runner`:

#### Single-project improvement rounds (`improve-by-check`)

```bash
trama examples improve-by-check --as improve

trama run improve \
  --arg project=my-project \
  --arg check=my-judge \
  --arg inputs='[{"word":"a"},{"word":"b"}]' \
  --arg heldBack='[{"word":"c"}]' \
  --arg atMost=1.5 \
  --arg ask="Return every word in uppercase."
```

Each round evaluates the live version, feeds **only** `inputs` outcomes and prior failed diffs to the writer (pair with `write-by-trial` so candidates are executed before submission), stages the candidate beside the live program (`install: false` / `--beside`), evaluates it with `--no-making` on fresh workspace copies (`--arg from=/tasks/{task}`), enforces optional cost ceilings (`atMost`) and confirmation repeats (`confirm`), and promotes via `rollbackProject(project, to, { ifCurrent: from })` only if it beats the baseline on `heldBack`.

Because `program-writer` and `program-fixer` are ordinary projects too, the same loop can benchmark and evolve them using **`check-by-cases`** (which ships with nine writer cases and seven fixer cases).

#### Multi-project atomic system co-evolution (`improve-system`)

When an agent system spans a primary harness plus companion projects (auditors, domain analyzers, or `$0` static/probe helpers), **`improve-system`** evolves them together inside an isolated `RunOptions.projectsDir` namespace:

```bash
trama examples improve-system

trama run improve-system \
  --arg project=my-harness \
  --arg companions='["code-auditor"]' \
  --arg check=check-by-command \
  --arg from=./benchmarks/{task} \
  --arg lockEntryModel=true \
  --arg atMostCost=0.35 \
  --arg inputs='[{"task":"t1"},{"task":"t2"}]' \
  --arg heldBack='[{"task":"h1"},{"task":"h2"}]'
```

1. **White-box trace diagnosis:** Evaluates the current system on `inputs` and summarizes call-by-call journals (`summarizeJournal` / `formatRunDigest`), attributing turns, tool errors, edited files, and sub-run usage across the entry harness and each companion.
2. **Scoped sandbox + physically quarantined micro-trials:** Runs one or more architect branches (`architectBranches`, prefix-forked at `$0` via `forkFrom`) inside temporary `--projects-dir` namespaces. Architects can modify existing projects, synthesize new `$0` companion tools, prune unused companions (`deleteProject`), and run quota-governed micro-trials on sampled `inputs` over a quarantined socket — while `heldBack` task directories never enter the architect's sandbox or project history.
3. **Invariant enforcement & two-phase atomic promotion (2PC):** Enforces optional worker model locks (`lockEntryModel`), frozen projects (`frozenProjects`), and cost caps (`atMostCost`, `atMost`), queries `heldBack` at most once on the top `inputs` candidate (`scoreMode: "strict" | "pareto"`), pre-validates every new or modified project, and commits all creations, version promotions, and companion deletions atomically — rolling every project back byte-for-byte if any validation step fails.

### 5. Plug in external coding agents on equal footing

Any external coding agent speaking the [Agent Client Protocol](https://agentclientprotocol.com) (ACP) can be called as a tool (`tools.agent` / `workspace.agent`) or wrapped as a drop-in harness project via **`harness-by-agent`**:

```bash
trama config agents.claude '{"command":"npx","args":["-y","<acp-adapter-package>"]}'
trama examples harness-by-agent --as by-claude
trama config --project by-claude args.agent claude

trama run by-claude --workspace ./code --arg task="Make the failing tests pass." --check check-by-command
```

`by-claude` occupies the exact same project slot as `minimal-harness` or `coding-harness` — letting you benchmark programmable harnesses head-to-head against external coding agents under identical judges, or use `by-claude` inside `write-by-harness` to author candidate programs.

---

## Bundled Policy & Harness Programs

 Trama ships two default role projects inside `@trama-dev/runtime` (`program-writer`, `program-fixer`) and **thirteen** copyable example projects inside `@trama-dev/cli`:

| Role | Runtime Default | Bundled Examples (`trama examples`) | How to Configure / Run |
|---|---|---|---|
| **Workspace Harnesses** | `pi` via `agent.instruct` | `minimal-harness`, `coding-harness`, `branch-harness`, `harness-by-agent` | `trama run <harness> --workspace <dir>` |
| **Clean-Context Auditor** | *(none)* | `code-auditor` | `trama run code-auditor --workspace <dir>`, or `--arg auditWith=code-auditor` on `coding-harness` |
| **Program Writer** (`create` / `update`) | `program-writer` | `write-by-harness`, `write-by-trial` | `create --with`, `update --with`, `trama config createWith` / `updateWith` |
| **Crash Fixer** (auto-repair) | `program-fixer` | `repair-harness` | `run --fix-with`, `trama config repairWith` |
| **Run Evaluator** (independent judge) | *(none)* | `check-by-command`, `check-by-cases` | `run --check`, `trama config --project <name> checkWith` |
| **Version Validator** | *(runtime rule: one non-failing run)* | `validate-by-replay`, `check-by-cases` | `trama config --project <name> validateWith` |
| **Evolution Orchestrators** | *(none)* | `improve-by-check`, `improve-system` | Run the orchestrator project directly |

`program-writer` and `program-fixer` are copied into `~/.trama/projects/` on first use (including budget-aware typings compaction, `.gitignore`- and secret-filtered sibling digests, and `$0` standalone boundary preflights). From that moment on, they belong to you: edit them, inspect `trama history`, or roll back with `trama rollback`. Runtime upgrades update your copy only while it remains unmodified (recorded as a `came` version you can roll back) and never overwrite a copy you customized.

```bash
trama examples                                # list all 13 bundled projects
trama examples minimal-harness --as starter   # copy into ~/.trama/projects/starter
trama examples repair-harness
trama config repairWith repair-harness        # swap your default crash fixer
```

---

## Three Levels of Agency in One Runtime

Inside any `program.ts`, choose the level of model control you want — or mix all three in one program:

| Level | API | What it does | Best for |
|---|---|---|---|
| **1. Raw model turn** | `agent.complete(req)` | Single request & reply (messages, tools, thinking, usage, stop reason; preserves extended-thinking signature integrity across message compaction). Your code owns the entire loop. | Custom harnesses (`minimal-harness`, `coding-harness`, `repair-harness`), custom compaction, deterministic preflights. |
| **2. Managed agent** | `agent.instruct(prompt, opts)`<br>`agent.generate({ prompt, schema, ... })` | Runs `pi`'s multi-step agent with configurable model, thinking level, built-in tools, custom TypeScript functions as tools (`AgentTool`, incl. `ends: true` & image returns), pi skills/templates/extensions, and `workspace: true`. | Structured synthesis, task programs, hybrid deterministic + autonomous workflows. |
| **3. External agent** | `tools.agent(prompt, opts)`<br>`workspace.agent(prompt, opts)` | Delegates a task over ACP to an external coding agent under your own login. | Wrapping existing coding agents, head-to-head benchmarks, delegating sub-tasks. |

---

## Writing & Orchestrating Programs

A program imports `ctx`, `agent`, `tools`, and `workspace` (plus `heldTo` and `stripCodeFences`) from `@trama-dev/runtime`, and is otherwise ordinary ESM TypeScript.

```typescript
// summarise.ts
import { ctx, agent } from "@trama-dev/runtime";

const text = ctx.input.args.text as string;
if (text.trim().split(/\s+/).length < 20) {
  // Expected domain failure: exits cleanly and does NOT trigger auto-repair.
  await ctx.fail("Input is too short to summarise (fewer than 20 words).");
}

const budget = await ctx.usage();
await ctx.log("starting summary", { remainingCalls: budget.remaining.calls });

const { summary, risks } = await agent.generate<{ summary: string; risks: string[] }>({
  prompt: `Summarise this in two sentences and list key risks:\n\n${text}`,
  schema: {
    summary: "string",
    risks: ["string: one concrete risk"],
  },
});

await ctx.done({ summary, risks });
```

Declare its contract in JSON (`summarise.json`, persisted in `meta.json` and snapshotted per version):

```json
{
  "description": "Summarises text and identifies key risks.",
  "parameters": {
    "text": "string: content to summarise"
  },
  "returns": {
    "summary": "string",
    "risks": ["string"]
  }
}
```

### Explicit run lifecycle & runtime context

- **`ctx.done(result?)`** — Normal completion. Persists `ctx.state`, validates `result` against `returns`, and invokes `--check` if configured.
- **`ctx.yield(reason)`** — Cooperative suspension. Persists `ctx.state` and exits; the next run resumes with `ctx.resumed === true` and `ctx.yieldReason === reason`.
- **`ctx.fail(reason)`** — Foreseen domain/operational failure (bad input, exhausted turns, unreachable provider). Ends cleanly without persisting uncheckpointed state and **does not trigger auto-repair**.
- **Uncaught exception / non-zero crash** — Program fault. Triggers copy-on-trial repair (up to `maxRepairAttempts`, restoring pre-attempt `state.json` on from-scratch retries or fast-forwarding completed prefixes when `replayOnRepair` is enabled).
- **`ctx.usage()` & `ctx.making`** — Query effective budget usage/headroom (`{ limit, used, remaining }`, accounting for parent budgets and `reserve`s) and check whether project mutations are permitted in the current run (`ctx.making`).
- **`ctx.ready(data?)`** — Marks startup completion for long-running services during smoke validation.

### Programs that orchestrate programs (`@trama-dev/runtime/runner`)

When a running program imports `@trama-dev/runtime/runner`, sub-runs, trace digests, and project mutations automatically route over the parent runner's IPC bridge:

```typescript
import { ctx } from "@trama-dev/runtime";
import { runProgram, resolveProject, summarizeJournal } from "@trama-dev/runtime/runner";

const projectDir = resolveProject("my-harness");
const ran = await runProgram({
  projectDir,
  workspaceDir: "/path/to/code",
  args: { task: "Fix the failing tests" },
  model: "anthropic/claude-sonnet-4-6",
  budget: { calls: 12, cost: 1.5 },
  reserve: { calls: 2, cost: 0.25 }, // keep closing headroom back for this parent run
  replayOnRepair: true,
  making: false,
  checkWith: "check-by-command",
});

const digest = await summarizeJournal(projectDir);
await ctx.done({ status: ran.status, passed: ran.check?.ok ?? false, turns: digest?.modelCalls ?? 0 });
```

Key `@trama-dev/runtime/runner` exports include:
- **Execution, forking & replay:** `runProgram` (`projectsDir`, `forkFrom`, `replayOnRepair`, `reserve`, `model`, `version`, `making`, `checkWith`, `repairWith`), `replayProgram`, `replayAll`, `createWorkspace`
- **Project & namespace lifecycle:** `createProject`, `updateProject`, `addVersion`, `copyProject`, `deleteProject`, `rollbackProject` (including `{ ifCurrent }` guarded promotion), `resolveProject`, `projectsDir`, `withProjectsDir`
- **History, traces & contracts:** `readHistory`, `summarizeJournal`, `formatRunDigest`, `describeProject`, `describeProjects`, `inputMarkOf`, `programGuide`, `programApi`

Run `trama api` anytime to print the full program-facing TypeScript declarations, schema syntax, and starter patterns.

---

## Runtime Mechanisms

- **Call-by-call journal, dry-run replay & live prefix forking:** Every bridge call is recorded in `logs/journal/` (`trama journal <name>`). `trama replay` re-executes `program.ts` as a `$0` dry run answered purely from the journal. `runProgram({ forkFrom })` (`trama run --fork`) and `replayOnRepair` (`--replay-on-repair`) fast-forward a recorded prefix at `$0` — relocating project/workspace coordinates and re-applying recorded `workspace.write` / `tools.write` calls — before switching seamlessly to live execution.
- **White-box trajectory digests:** `summarizeJournal` (`/project/digest`) extracts structured metrics from recorded journals (model turns, tool-call density, error counts, read/edited files, token/cost usage, child sub-runs, and outcome classification) without exposing raw secret environment values.
- **Hierarchical budgets & parent reserves:** Cap `cost`, `tokens`, or `calls` across a run tree (`--budget` or per-project `budget` in `meta.json`), keep parent headroom back via `reserve`, and inspect live remaining allowance inside `program.ts` via `ctx.usage()`.
- **Scoped project namespaces:** `RunOptions.projectsDir` (`trama run --projects-dir <dir>`) scopes project discovery, mutations, and nested runs to an isolated directory while keeping the runner's `.trama/config.json` and resolving caller-supplied `checkWith` / `repairWith` in the caller's namespace first so staged candidates cannot shadow their own external judge.
- **Versioned contracts & optimistic concurrency:** `parameters` and `returns` are snapshotted with every version so `trama rollback` restores code and contract together. Concurrent updates reject stale candidates if the project changed mid-preparation, and `rollbackProject(name, to, { ifCurrent })` prevents stale evaluation loops from overwriting newer versions.
- **Independent checks & runner reach guards:** Judges (`--check`) and validators (`validateWith`) run against throwaway copies with `making: false`. The runner blocks any run and its descendants from mutating or deleting active projects in their own call stack (`Line`) or any project that checks, fixes, or validates them (`Beyond`).

---

## CLI Reference

| Command | Description |
|---|---|
| `trama create <name> <prompt>` | Generate a project from a prompt, or register your own (`--program <file>`, `--contract <file>`, `--arg`, `--with`, `--model`). |
| `trama run <name>` | Run a project (`--arg`, `--workspace <dir>`, `--projects-dir <dir>`, `--model <provider/model>`, `--budget`, `--check`, `--fix-with`, `--at-version <n>`, `--fork <spec>`, `--fork-loose`, `--replay-on-repair`, `--no-making`, `--timeout <ms>`, `--json`). |
| `trama update <name> <prompt>` | Rewrite a project (`--from <n>`, `--beside`, `--with`, `--contract`). |
| `trama add-version <name> <file>` | Validate and record a hand-written file as a candidate version beside the active program (`--parent`, `--detail`, `--contract`). |
| `trama history <name>` | Show version lineage and per-version run outcomes (`--runs`, `--json`). |
| `trama rollback <name> <version>` | Restore an earlier version (code and contract) as a new active version. |
| `trama copy <project> <name>` | Create a new project from an existing project name or directory path without copying its run records, history, or state. |
| `trama delete <name>` | Remove a project and its history (unlinking symlinked entries without touching their target). |
| `trama describe [name]` | Show project descriptions and I/O contracts (`--json` emits JSON Schema). |
| `trama journal <name> [run]` | Inspect every recorded bridge call, child run, and token/cost total (`--list`). |
| `trama replay <name> [run]` | Dry-run a program answering bridge calls from recorded journals (`--all`, `--loose`). |
| `trama config [key] [value]` | View or edit global `~/.trama/config.json` or per-project settings (`--project <name>`, `--unset`). |
| `trama examples [name]` | List the 13 bundled harness/policy programs or copy one into your projects (`--as <name>`). |
| `trama api` | Print the full program authoring guide, TypeScript API declarations, and schema syntax. |
| `trama list` / `trama logs <name>` | List projects; inspect structured `ctx.log()` entries from the latest run. |

Run `trama <command> --help` for full option details.

---

## Configuration

Inspect and modify `~/.trama/config.json` with `trama config` (`trama config <key> <value>`, `--unset`):

| Key | Default | Purpose |
|---|---|---|
| `provider`, `model` | `anthropic`, `claude-opus-5-5` | Default model for new projects and unspecified agent calls (each project records the model it was created with). |
| `createWith`, `updateWith` | `program-writer` | Project used to write new programs (`create`) and updates (`update`). |
| `repairWith` | `program-fixer` | Project used to repair crashed runs. |
| `maxRepairAttempts` | `3` | Maximum repair attempts on crash (`0` disables auto-repair). |
| `defaultTimeout` | `300000` | Per-phase timeout in milliseconds (applies separately to a run and each repair attempt). |
| `budget` | *(none)* | Default budget cap (`budget.cost`, `budget.tokens`, `budget.calls`) for runs without an explicit `--budget`. |
| `agents` | *(none)* | External ACP agents by name (`agents.<name>` as JSON `{ command, args?, env? }`). |
| `journalRuns` | `20` | Number of recent runs to retain journals for (`0` disables journaling). |
| `agentChanges` | `keep` | Whether auxiliary files modified by a writer/fixer beside `program.ts` are copied back on success (`keep` or `discard`). |

Per-project settings are managed via `trama config --project <name>` (or `setForProject(name, key, text)`): `checkWith`, `validateWith`, `provider`, `model`, `budget` / `budget.<cap>`, and `args.<name>`.

---

## Boundaries & Empirical Findings

### Architectural boundaries (what trama deliberately does not do)

- **No built-in OS sandbox.** Programs, shell commands, and external agents run with the runner's OS user permissions and environment. `TRAMA_RUNNER` routes nested `trama` commands through the active run's budget and reach guards by default, and `--projects-dir` isolates project namespaces, but neither is an OS security boundary. Place hard isolation below trama (containers, VMs, or dedicated OS users).
- **Bridge-boundary replay and prefix forking.** Replay and `--fork` intercept calls that cross the runtime IPC bridge (`agent`, `tools`, `workspace`, runner). During prefix forking (`forkFrom`) and `replayOnRepair`, recorded structured `workspace.write` and `tools.write` calls are mirrored onto the branch directory at `$0`, whereas recorded `shell` commands in the replayed prefix are intentionally **not** re-executed (to avoid non-deterministic external side effects). Direct Node `fs`/network calls outside the bridge still run, clocks/randomness are not frozen, and arbitrary host crashes mid-syscall are not checkpointed like a durable workflow engine.
- **Validation executes the program unless `validateWith` is set.** By default, `create`, `update`, and `add-version` verify a program with one non-failing run on its default arguments (stopping cleanly at `ctx.ready()` for servers or at the first runner-API call for orchestrators). Set `validateWith` (e.g. `validate-by-replay` or `check-by-cases`) to replace live execution with a custom validator.
- **Temporary copies protect project directories only.** Repair trials, validations, and checks run in temporary copies of the project directory, while external `--workspace` paths (unless copied per task via `from` in `improve-by-check` / `improve-system`) and network endpoints hit the real environment.
- **Journals record bridge payloads.** Journals are written owner-readable for the last `journalRuns` runs and omit `RunOptions.env` values, while bundled `program-writer` / `program-fixer` filter `.gitignore`d and secret-named sibling files out of prompts; however, any sensitive text a program sends across a bridge call argument or return value is recorded in its journal.

### Status & empirical findings (`0.13`)

trama ships as [`@trama-dev/runtime`](packages/runtime/README.md) and [`@trama-dev/cli`](packages/cli/README.md) (`0.x`; minor releases may evolve APIs — see [CHANGELOG.md](CHANGELOG.md)).

Across controlled multi-provider evaluations on task programs, meta-programs (`program-writer`, `program-fixer`), single-project harnesses (`minimal-harness`, `coding-harness`, `branch-harness`), and multi-project systems (`improve-system` + `code-auditor` + synthesized companions):

- **Programmable verification and clean-context delegation shift the cost–capability curve.** Moving repeatable structural checks into `$0` TypeScript preflights or companion projects, reserving parent budget (`reserve`), and delegating post-edit verification to a clean-context auditor (`code-auditor`) or post-patch fork (`branch-harness`) catches silent cross-module defects that single-conversation loops miss under tight call budgets.
- **Prefix replay removes redundant exploration spend on branches and crash repairs.** Fast-forwarding completed prefixes (`forkFrom`, `replayOnRepair`) lets post-patch verification branches, multi-branch architects, and mid-run crash repairs reuse completed turns at `$0` model spend instead of paying from turn 1 again.
- **Selection optimizes strictly what the judge measures — and requires physical invariants.** Optimizing pass rate alone inflates spend unless bounded by explicit cost ceilings (`atMost`, `atMostCost`); separating genuine harness/tool improvements from silent model upgrades requires locking the worker entry model (`lockEntryModel`); and preventing history leakage from shell-capable writers requires physical out-of-sandbox holdout quarantine rather than prompt rules alone.
- **Automated evolution is real, empirical, and bounded — not magic.** Given white-box trace digests and quarantined micro-trials, capable architect models can autonomously upgrade an unopinionated `minimal-harness` or synthesize `$0` companion tools inside `improve-system` that generalize to unseen held-back tasks. At the same time, candidate edits near an already strong seed frequently tie or regress, cheap worker models do not automatically make strong architects, and gains remain model- and benchmark-dependent. Trama does not guarantee that self-modification improves a system — it provides the isolation, replay, metering, judging, and atomic rollback primitives required to test and keep only what actually holds up.

**Not yet implemented:** Host-crash recovery mid-syscall outside recorded IPC call prefixes, and Windows support.

## License

MIT
