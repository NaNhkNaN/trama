# @trama-dev/cli

> Agents don't need frameworks. They need a runtime.

The command-line interface for [trama](https://github.com/NaNhkNaN/trama) — a TypeScript runtime for programmable, self-bootstrapping agent systems. Every piece of agent behavior (task scripts, coding harnesses, companion tools, auditors, writers, crash fixers, judges, and evolution loops) lives as a versioned `program.ts` project backed by [`@trama-dev/runtime`](https://www.npmjs.com/package/@trama-dev/runtime).

```bash
npm install -g @trama-dev/cli
```

Requires Node 22.19+ on macOS or Linux. Models are called through [pi](https://github.com/earendil-works/pi) using your provider API key in the environment (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.) or `~/.pi/agent/auth.json`.

---

## Quick Start

Projects live in `~/.trama/projects/<name>/` with `program.ts`, `meta.json` (contract and default args), `history/`, and `logs/journal/`.

```bash
# Generate a program from a prompt (validated before installation)
trama create digest "fetch the top 10 Hacker News stories and write digest.md"

# Run it (crashes are repaired in a temporary copy and installed only if fixed)
trama run digest

# Evolve it as real TypeScript, inspect history/journal, dry-run replay, or roll back
trama update digest "also include the comment count for each story"
trama history digest --runs
trama journal digest
trama replay digest
trama rollback digest 1
```

Or register a `program.ts` you wrote by hand:

```bash
trama create summarise "Summarise text and list risks" \
  --program summarise.ts --contract summarise.json --arg text="$(cat notes.md)"
```

---

## Programmable Harnesses & System Evolution

The CLI ships **thirteen** projects you can copy, inspect, customize, benchmark, and replace (`trama examples`):

- **Workspace harnesses:**
  - **`minimal-harness`** — A ~130-line, zero-heuristic programmable harness over `agent.complete()` (`read`, `write`, `shell`, `finish`, `ctx.usage()` budget awareness, and `--fork` branch notes).
  - **`coding-harness`** — A two-tier engineering harness with batch navigation/edits, workspace checkpoints, `$0` Tier-1 post-edit structural checks, permission-layered subprogram tools (`programs="use" | "make"`), and optional Tier-2 clean-context auditing (`auditWith`).
  - **`branch-harness`** — Prefix-replayed trajectory forking harness built on `forkFrom` (post-patch adversarial sweeps or early parallel exploration, settled via `$0` disjoint patch composition and differential probes).
  - **`harness-by-agent`** — Wraps an external ACP coding agent (e.g. Claude Code) in the exact same harness slot.
- **Auditing, writing & repair:**
  - **`code-auditor`** — Independent clean-context codebase auditor that runs read-only adversarial probes with automatic workspace checksum restoration.
  - **`write-by-harness`** / **`repair-harness`** — Harness-driven alternatives to the bundled `program-writer` and `program-fixer`.
  - **`write-by-trial`** — Wraps another writer, executes candidate updates on trial inputs under the update's budget, feeds results back, and returns only a version that has actually been run.
- **Judges, validators & evolution loops:**
  - **`check-by-command`** — Grades a run by executing a shell command (e.g. `npm test`) in an isolated copy of what the run left behind.
  - **`check-by-cases`** — Judges (or validates via `validateWith`) a writer or fixer by running the program it handed over against structured test cases; ships with writer and fixer benchmark cases.
  - **`validate-by-replay`** — Validates candidate versions at `$0` by replaying recorded run journals against them (`validateWith`).
  - **`improve-by-check`** — Runs disciplined single-project evolutionary rounds with held-back evaluation, cost ceilings (`atMost`), and precondition-guarded promotion.
  - **`improve-system`** — Evolves a multi-project system (`project` + `companions`) transactionally inside an isolated `--projects-dir` sandbox using white-box journal digests, quarantined micro-trials, optional `forkFrom` architect branching, and two-phase atomic promotion (2PC).

```bash
trama examples                                  # list all 13 bundled programs
trama examples coding-harness --as my-harness   # copy into ~/.trama/projects/my-harness
trama examples code-auditor
trama examples check-by-command

# Run your programmable harness with clean-context auditing and an independent judge
trama run my-harness \
  --workspace ./code \
  --arg task="Make the failing tests pass. Do not change the tests." \
  --arg auditWith=code-auditor \
  --check check-by-command \
  --budget cost=2

# Fork a new live branch from a recorded run after its 2nd model turn at $0 prefix cost
trama run my-harness \
  --workspace ./code-alt \
  --fork latest@m2 \
  --arg task="Make the failing tests pass using an immutable state transition."
```

Pass `--arg programs=use` inside `coding-harness` to let the model discover and invoke your trama projects as tools, or `--arg programs=make` (`true`) to let it create new reusable projects and stage/switch versions.

---

## Commands

| Command | Purpose |
|---|---|
| `trama create <name> <prompt>` | Generate a project from a prompt or register your own (`--program <file>`, `--contract <file>`, `--arg`, `--with`, `--model`). |
| `trama run <name>` | Execute a project (`--arg`, `--workspace <dir>`, `--projects-dir <dir>`, `--model <provider/model>`, `--budget cost=\|tokens=\|calls=`, `--check <project>`, `--fix-with <project>`, `--at-version <n>`, `--fork <spec>`, `--fork-loose`, `--replay-on-repair`, `--no-making`, `--timeout <ms>`, `--json`). |
| `trama update <name> <prompt>` | Rewrite a project (`--from <n>`, `--beside` to record without installing, `--with`, `--contract`). |
| `trama add-version <name> <file>` | Validate and archive a hand-written program file as a candidate version (`--parent`, `--detail`, `--contract`). |
| `trama history <name>` | View version history and per-version run outcomes (`--runs`, `--json`). |
| `trama rollback <name> <version>` | Restore an earlier version (code and contract) as the active program. |
| `trama copy <project> <name>` | Make a new project as a copy of another (by name or directory path) without its run records, history, or state. |
| `trama delete <name>` | Remove a project and its history (unlinking symlinked entries without touching their target). |
| `trama describe [name]` | Inspect project descriptions and I/O contracts (`--json` includes JSON Schema). |
| `trama journal <name> [run]` | View every recorded call, response, child sub-run, and token/cost total of a run (`--list`). |
| `trama replay <name> [run]` | Dry-run a program answering bridge calls from recorded journals without model spend (`--all`, `--loose`). |
| *(inside a run)* | A `trama` started inside a run finds `TRAMA_RUNNER` and routes `run`, `create`, `update`, `add-version`, `copy`, `delete`, `examples <name>`, `rollback`, `replay`, `describe`, `history`, and `config --project` through that run's runner — metered under its budget, recorded in its journal, and bound by `--no-making` and reach guards. Global `config <key> <value>` is refused inside a run. Unset `TRAMA_RUNNER` to start an independent runner. |
| `trama config [key] [value]` | View or edit global `~/.trama/config.json` (`createWith`, `updateWith`, `repairWith`, `provider`, `model`, `budget.*`, `agents.*`, etc.) or per-project settings (`--project <name>` for `checkWith`, `validateWith`, `provider`, `model`, `budget.*`, `args.<name>`). Use `--unset` to remove a key. |
| `trama examples [name]` | List bundled examples or copy one into `~/.trama/projects/` (`--as <name>`). |
| `trama api` | Print the full program authoring guide, TypeScript API, and schema syntax. |
| `trama list` / `trama logs <name>` | List all projects; print structured `ctx.log()` output from the latest run. |

Run `trama <command> --help` for full details on any command.

---

## Script & Agent Integration

Every core inspection and execution command supports structured JSON output:

- `trama describe --json` — Lists all projects with their contracts as JSON Schema.
- `trama run <name> --json` — Emits a single JSON result document (`status`, `result`, `check`) on `stdout` while streaming live run logs to `stderr`.
- `trama history <name> --json` — Returns full version lineage and run records as JSON.
- `trama api` — Outputs everything a human or agent needs to author a valid `program.ts` and contract from scratch.

## License

MIT
