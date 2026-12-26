# @trama-dev/runtime

> Agents don't need frameworks. They need a runtime.

The TypeScript runtime for [trama](https://github.com/NaNhkNaN/trama) — an execution engine where agent behavior (harnesses, companion tools, auditors, writers, crash fixers, judges, and evolution loops) lives as plain, versioned TypeScript projects (`program.ts` + `meta.json`).

For the command-line interface and the thirteen bundled harness, evaluation, and evolution examples, see [`@trama-dev/cli`](https://www.npmjs.com/package/@trama-dev/cli).

Requires Node 22.19+ on macOS or Linux. Models are called through [pi](https://github.com/earendil-works/pi).

---

## Two Package Surfaces

### 1. Program API — `@trama-dev/runtime`

What every `program.ts` imports. Calls cross a local IPC bridge to the runner process, giving the runtime a single boundary for journaling, dry-run and prefix-fork replay, hierarchical budgets, cancellation, and I/O contracts.

```typescript
import { ctx, agent, tools, workspace } from "@trama-dev/runtime";

const data = await tools.read("input.csv");
if (!data.trim()) await ctx.fail("input.csv is empty.");

const budget = await ctx.usage();
await ctx.log("analyzing input", { remainingCost: budget.remaining.cost });

const report = await agent.instruct(`Analyze this dataset:\n${data}`);
await tools.write("report.md", report);
await ctx.done({ words: report.split(/\s+/).length });
```

- **`ctx`** — Run context, capability introspection, and lifecycle:
  - `ctx.input` (`{ prompt, args }`), `ctx.state`, `ctx.making` (`boolean`), `ctx.resumed`, `ctx.yieldReason`
  - `ctx.usage()` — Live read-only budget snapshot (`{ limit, used, remaining }`, accounting for parent budgets and `reserve`s; recorded in the journal for deterministic replay)
  - `ctx.log(message, data?)`, `ctx.ready(data?)`, `ctx.checkpoint()`
  - Terminal signals: `ctx.done(result?)` (validated against `returns`), `ctx.yield(reason)` (cooperative suspend), `ctx.fail(reason)` (foreseen domain failure — does **not** trigger auto-repair; uncaught errors do)
- **`agent`** — Three ways to drive models (mix freely in one program):
  - `agent.complete(request)` — Single raw model request/reply. Your code owns the loop, tools, retries, and context compaction (with automatic extended-thinking signature integrity protection when prior assistant messages are compacted).
  - `agent.instruct(prompt, opts?)` — Autonomous multi-step agent via `pi`, supporting custom `model`, `thinking`, built-in tools, custom TypeScript functions as tools (`AgentTool`, including `ends: true` and binary image returns), pi `skills` / `templates` / `extensions`, and `workspace: true`.
  - `agent.generate<T>({ prompt, schema, ...opts })` — Same managed agent, returning a schema-validated typed object.
- **`tools`** — Project-scoped I/O and external agent delegation:
  - `tools.read(path)`, `tools.write(path, content)`, `tools.shell(cmd, opts?)`, `tools.fetch(url, opts?)`
  - `tools.agent(prompt, opts)` — Delegate a task to an external coding agent over the [Agent Client Protocol](https://agentclientprotocol.com) (ACP).
- **`workspace`** — Operates on an external working directory passed to the run (`workspaceDir` / `--workspace`):
  - `workspace.read`, `workspace.write`, `workspace.list`, `workspace.observe`, `workspace.shell`, `workspace.agent`
- **Helpers** — `heldTo(schema, value)` (validate values against trama schema notation) and `stripCodeFences(text)`.

Run `trama api` (via `@trama-dev/cli`) or call `programGuide()` / `programApi()` to inspect the complete program-facing TypeScript definitions and schema notation.

### 2. Runner API — `@trama-dev/runtime/runner`

Programmatic control over projects, scoped namespaces, runs, trajectory forks, versions, trace digests, checks, and replays. Inside a running program, calls automatically route over the parent runner's IPC bridge — inheriting budgets, reserves, cancellation, journal lineage, and reach protections.

```typescript
import { runProgram, resolveProject, summarizeJournal } from "@trama-dev/runtime/runner";

const projectDir = resolveProject("my-harness");
const result = await runProgram({
  projectDir,
  workspaceDir: "/path/to/code",
  args: { task: "Make the failing tests pass" },
  model: "anthropic/claude-sonnet-4-6",
  budget: { cost: 2, calls: 15 },
  reserve: { cost: 0.25, calls: 2 },
  replayOnRepair: true,
  checkWith: "check-by-command",
});

const digest = await summarizeJournal(projectDir);
```

Key exports:
- **Execution, trajectory forking & evaluation:** `runProgram` (`projectsDir`, `forkFrom`, `replayOnRepair`, `reserve`, `model`, `budget`, `version`, `making`, `checkWith`, `repairWith`), `replayProgram`, `replayAll`, `createWorkspace`
- **Project & namespace lifecycle:** `createProject`, `updateProject`, `addVersion`, `copyProject`, `deleteProject`, `rollbackProject` (including `{ ifCurrent }` precondition-guarded promotion), `projectsDir`, `resolveProject`, `withProjectsDir`
- **History, white-box traces & contracts:** `readHistory`, `summarizeJournal`, `formatRunDigest`, `describeProject`, `describeProjects`, `inputMarkOf`
- **Configuration & helpers:** `configuration`, `setConfig`, `projectSettings`, `setForProject`, `programGuide`, `programApi`, `ensureOwnProgram`, `withinARun`, `notInARun`, `failureOf`, `saidOfCheck`, `saidOfRollback`

---

## Runtime Mechanisms

- **Call-by-call journal, dry-run replay & live prefix continuation:** Every IPC call is recorded in `logs/journal/`. `replayProgram` / `replayAll` perform `$0` dry-run verification from recorded journals. `RunOptions.forkFrom` and `RunOptions.replayOnRepair` fast-forward completed recorded prefixes at `$0` (relocating project/workspace paths and mirroring structured `workspace.write` / `tools.write` calls without re-running `shell` commands) before switching seamlessly to live execution.
- **White-box trace introspection:** `summarizeJournal` (`/project/digest`) summarizes recorded call journals into structured turn, tool, error, file-touch, cost, and sub-run attribution digests.
- **Hierarchical budgets & parent reserves:** Cap `cost`, `tokens`, or `calls` across a run, its repairs, its checks, and all nested sub-runs, while `RunOptions.reserve` protects parent closing headroom and `ctx.usage()` exposes live remaining allowance.
- **Scoped project namespaces:** `RunOptions.projectsDir` and `withProjectsDir` isolate multi-project staging and evolution in a separate directory while retaining the runner's configuration and resolving caller-supplied `checkWith` / `repairWith` in the caller's namespace first.
- **Versioned contracts & optimistic concurrency:** Each version records `parameters` and `returns` from `meta.json`; rollback restores code and contract together. Concurrent updates reject stale candidates, and `rollbackProject(name, candidate, { ifCurrent })` guards promotions under the project change lock.
- **Copy-on-trial repair & pre-attempt state isolation:** Crashes are repaired in a temporary project copy (with pre-attempt `state.json` restored before from-scratch repair retries) and installed only if validation succeeds.
- **Independent checks, custom validators & reach guards:** `checkWith` and `validateWith` run in isolated copies with `making: false`. The runner blocks any run (and its sub-runs) from mutating or deleting active projects in its own call stack (`Line`) or any project that checks, fixes, or validates it (`Beyond`). *(trama does not provide OS-level sandboxing.)*

### Bundled self-hosted policy programs

`@trama-dev/runtime` ships two default policy projects — `program-writer` (for `create` / `update`) and `program-fixer` (for crash repair). They are copied into `~/.trama/projects/` on first use and become user-owned projects you can edit, version, roll back, or replace via config (`createWith`, `updateWith`, `repairWith`). Runtime upgrades bring up an unmodified copy as a recorded `came` version while leaving customized copies untouched.

## License

MIT
