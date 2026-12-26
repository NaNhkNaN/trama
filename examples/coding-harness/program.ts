// A harness for work on a codebase — and a program itself.
//
// The project it is in is the codebase: the model reads, edits and runs
// things there by the tools below, until it says it is done. What it is to
// do is the run's argument `task` (trama run <project> --arg task="…"), or
// else the project's own prompt.
//
// Or the codebase is somewhere else, and the harness a project of its own:
// where its run has a workspace (`workspaceDir`), the work is done there.
// Then one harness does many pieces of work, each run is a run of *it* — on
// its record, of one of its versions — and it can be held against another
// version of itself (see examples/improve-by-check).
//
// Everything that makes it a harness is in this file, to be read and changed:
// what the model is told, the tools it has (and how long a command of its
// may take), how often it is asked again, what is made of a reply that
// failed or was cut off — and what is forgotten, and what summed up, when the
// conversation grows long. Each request to the model, and each thing a tool does, goes through
// the runtime: the run's journal has all of it, one line after the other,
// and its budget counts it.
//
// And, where the run asks for it (`programs`): the user's programs as tools.
// A trama project is a program that is kept — with a name, what it is for,
// what a run of it takes and gives, and every version it has had. The model
// then lists them, looks at one, runs one, makes one of a program it wrote,
// and changes one by a version more — this harness among them. So what an
// agent works out while it works is a program that is there the next time.
// (Not unless asked: with it, the reach of a run is no longer the codebase it
// was pointed at, but every program the user has.)
import { ctx, agent, tools, workspace, heldTo } from "@trama-dev/runtime";
import type { AgentTool, ModelMessage, ShellResult, ToolCallPart } from "@trama-dev/runtime";

/** Where the codebase is, and what is done to it: read, written, and commands run in it. */
interface Codebase {
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<unknown>;
  shell(command: string, options?: { timeout?: number }): Promise<ShellResult>;
}
// The run's workspace, where it has one; else the project this is the program of. (A run that has none is told so
// when it asks for it — and only that is taken for having none.)
const codebase: Codebase = await workspace.shell("true").then(() => workspace, (err: unknown) => {
  if (/This run has no workspace/.test(String((err as Error)?.message))) return tools;
  throw err;
});

const given = ctx.input.args as {
  task?: string;
  turns?: string | number;
  forgetAt?: string | number;
  model?: string;
  programs?: boolean | string;
  auditWith?: string;
  auditModel?: string;
  auditBudget?: { calls?: number; cost?: number; tokens?: number };
  auditWhen?: string;
  branchNote?: string;
  branchAtTurn?: string | number;
  reviewPatchedTree?: boolean | string;
  partitionIndex?: string | number;
  partitionCount?: string | number;
  falsifyFirst?: boolean | string;
  verifyCommand?: string;
  dryRun?: boolean | string;
};
/**
 * Which of the user's program tools the model is given:
 *  - "off"  (false / omitted): none
 *  - "use"  ("use"): list, inspect and run existing programs only
 *  - "make" ("make"): read/run plus creating and versioning projects (requires ctx.making)
 *  - "all"  (true / "true"): all program tools (backward-compatible)
 */
const PROGRAMS_MODE: "off" | "use" | "make" | "all" = await (async () => {
  const p = given.programs;
  if (p === undefined || p === false || p === "false" || p === "") return "off";
  if (p === "use") return "use";
  if (p === "make") {
    if (!ctx.making) await ctx.fail(`programs="make" requires a run that can make or change projects (making: true). Use programs="use" to run existing programs when making is false.`);
    return "make";
  }
  if (p === true || p === "true") return "all";
  return ctx.fail(`Invalid "programs" argument ${JSON.stringify(p)}: expected boolean, "use", or "make".`);
})();
const PROGRAMS = PROGRAMS_MODE !== "off";
const CAN_MAKE_TOOLS = PROGRAMS_MODE === "make" || PROGRAMS_MODE === "all";
const AUDIT_WITH = typeof given.auditWith === "string" && given.auditWith.trim() !== "" ? given.auditWith.trim() : undefined;
const AUDIT_MODEL = typeof given.auditModel === "string" && given.auditModel.trim() !== "" ? given.auditModel.trim() : undefined;
const BRANCH_NOTE = typeof given.branchNote === "string" && given.branchNote.trim() !== "" ? given.branchNote.trim() : undefined;
const BRANCH_AT_TURN = Math.max(1, Math.floor(Number(given.branchAtTurn ?? 2) || 2));
const REVIEW_PATCHED_TREE = given.reviewPatchedTree === true || given.reviewPatchedTree === "true";
const PARTITION_COUNT = given.partitionCount !== undefined && given.partitionCount !== ""
  ? Math.min(4, Math.max(1, Math.floor(Number(given.partitionCount) || 1)))
  : 1;
const PARTITION_INDEX = given.partitionIndex !== undefined && given.partitionIndex !== ""
  ? Math.min(PARTITION_COUNT - 1, Math.max(0, Math.floor(Number(given.partitionIndex) || 0)))
  : 0;
const FALSIFY_FIRST = given.falsifyFirst === true || given.falsifyFirst === "true";
const GIVEN_VERIFY_CMD = typeof given.verifyCommand === "string" && given.verifyCommand.trim() !== "" ? given.verifyCommand.trim() : undefined;
const AUDIT_WHEN: "always" | "adaptive" = await (async () => {
  const w = given.auditWhen;
  if (w === undefined || w === "" || w === "always") return "always";
  if (w === "adaptive") return "adaptive";
  return ctx.fail(`Invalid "auditWhen" argument ${JSON.stringify(w)}: expected "always" or "adaptive".`);
})();
const ADAPTIVE = AUDIT_WHEN === "adaptive";
const DRY_RUN = given.dryRun === true || given.dryRun === "true";
if (DRY_RUN) {
  if (AUDIT_WITH !== undefined) {
    const runner = await import("@trama-dev/runtime/runner");
    try {
      runner.resolveProject(AUDIT_WITH);
    } catch {
      await ctx.fail(`The auditWith project is not among your projects: ${JSON.stringify(AUDIT_WITH)}.`);
    }
  }
  await ctx.done({ summary: "dry-run", asked: 0, forgotten: 0, summed: 0, files: { changed: [], made: [], gone: [] } });
} else {
let asked = 0, totalToolCalls = 0;
/**
 * Dynamic parent call reserve based on observed tool-call batching:
 * multi-tool batch models (>= 1.6 tools/turn, e.g. Haiku/Sonnet) need 3 calls;
 * 1-tool-per-turn models (< 1.6 tools/turn, e.g. Terra) need 6 calls for read -> edit -> test -> finish.
 */
const dynamicReserve = (): { calls: number } => {
  if (!ADAPTIVE || asked < 3 || totalToolCalls === 0) return { calls: 3 };
  const avg = totalToolCalls / asked;
  return { calls: avg >= 1.6 ? 3 : Math.min(8, Math.max(6, Math.ceil(6 / Math.max(0.75, avg)))) };
};
/** The model that does the work, where the run names one ("provider/model"): else the project's own. */
const MODEL = typeof given.model === "string" && given.model !== "" ? { model: given.model } : {};
const task = given.task ?? ctx.input.prompt;

/**
 * How often the model is asked at most; how often in a row a request that
 * failed is made again; how much of what a tool said the model is handed;
 * and how many tokens a request may come to read before the conversation is
 * made shorter (see `shorten`).
 */
const TURNS = Number(given.turns ?? 200), TRIES = 4, MOST = 16_000, FORGET_AT = Number(given.forgetAt ?? 120_000);

const system = `You work on the codebase in the current directory, with the tools you are given, until the task is done.

Look before you change anything: read what matters, run what tells you something. Make changes with edit where a file is long — it replaces one passage and leaves the rest — and with write where a file is new or short. Check your work by running it. When the task is done, call finish and say in a few words what you did. That ends your work.${ADAPTIVE ? `

Prefer batching: use search to locate definitions and callers across modules, and read_many to read several source files in one call rather than reading one file per turn. Before risky multi-file edits, use checkpoint to save a restore point so dead-end hypotheses can be reverted cleanly without manual undo turns. Before finishing, inspect sibling modules that interact with what you changed and run targeted boundary probes.` : ""}

What tools said long ago is cut short as the conversation grows, and marked so; and where it outgrows that too, what came before its latest steps is summed up. Either way you are told which of the codebase's files are by then not as they were when you began: go by that, and not by memory, for what you have changed.${PROGRAMS_MODE === "use" ? `

You also have existing programs: trama projects — each a program that is kept, with a name, what it is for, and what a run of it takes and gives. programs lists them, program shows one, and run_program runs one where you work. Use one only when it directly helps your task; this run cannot create or modify projects.` : CAN_MAKE_TOOLS ? `

You also have programs: trama projects — each a program that is kept, with a name, what it is for, and what a run of it takes and gives. programs lists them, program shows one, run_program runs one, where you work. Use one where it does what you need. And make one: where you work out something that will be wanted again, write it as a program (program_guide says how), try it, and make it a project with make_program — it is there from then on, for the next piece of work, yours or anybody's. A program that is there is changed by a version more: add_version puts one on record beside the program, validated; it is run by its number; and use_version makes it the program — as it makes any earlier version the program again; remove_program removes a program that is obsolete or no longer wanted. One of them is the harness you are at work in: it is changed in the same way, and a change of it is in force from the next run.` : ""}${AUDIT_WITH ? `

When you call finish with codebase changes, an independent clean-context reviewer (${AUDIT_WITH}) audits your changes automatically. If it reports defects, finish returns them so you can verify, fix the root cause, re-run tests, and call finish again.` : ""}`;

type Tool = Pick<AgentTool, "name" | "description" | "parameters"> & { run(given: any): unknown };
/** The tools whose answer is handed over whole, however long. (By name: a tool has no field for it that a model's request takes.) */
const WHOLE = new Set<string>(ADAPTIVE ? ["read_many"] : []);
const READ_MANY_FILE_CAP = 8_000;
const READ_MANY_TOTAL_CAP = 42_000;
const SOURCE_COVERAGE_LIMIT = 40;
const PRELOAD_SRC_CHAR_CAP = 48_000;
const BARREL_GRAPH_LIMIT = 240;

let finished: string | undefined;
let beforeFinish: ((summary: string) => Promise<string | undefined>) | undefined;
/** The longest a command may be given, in seconds; and how the runtime ends the stderr of one it stopped at its time. */
const LONGEST = 1800, TIMED_OUT = "\ntimeout";
const shown = (ran: { exitCode: number; stdout: string; stderr: string }) =>
  `exit code ${ran.exitCode}\n${ran.stdout}${ran.stderr ? `\n[stderr]\n${ran.stderr}` : ""}`;

/** The codebase's files: not what is in a node_modules or a .git, wherever it is, nor the run's own logs, history and state. */
const FILES = `find . -type f -not -path '*/node_modules/*' -not -path '*/.git/*'${codebase === workspace ? "" : " -not -path './logs/*' -not -path './history/*' -not -path './state.json'"}`;

/**
 * What has been done, kept by the harness and not by the model: the files
 * that are not as they were when the work began, told by a sum of what is in
 * each — so whichever tool changed them, a command of the shell's as much as
 * an edit. A model whose reading has been forgotten has nothing else to tell
 * what it read from what it changed; and whoever asked for the work has it
 * beside what the model says it did.
 *
 * What the codebase's .gitignore leaves out is left out of it: what is
 * built, fetched or logged is no part of the work, and would be most of a
 * record of it. (Asked of git, by an empty repository made beside the work
 * for the asking — so the codebase need be none itself, and may have others
 * within it. Where git is not to be had, nothing is left out.)
 */
const LEFT_OUT = `g=$(mktemp -d) && git init -q --bare "$g" >/dev/null 2>&1 && ${FILES} -print0 | git --git-dir="$g" --work-tree=. check-ignore --no-index -z --stdin 2>/dev/null | tr '\\0' '\\n'; rm -rf "$g"`;
const qShell = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
async function sumsIn(dir?: string): Promise<Map<string, string>> {
  const prefix = dir ? `cd ${qShell(dir)} && ` : "";
  const { stdout } = await codebase.shell(`${prefix}${FILES} -exec cksum {} +`, { timeout: 300_000 });
  const leftOut = new Set((await codebase.shell(`${prefix}${LEFT_OUT}`, { timeout: 300_000 })).stdout.split("\n"));
  return new Map(stdout.split("\n").filter(Boolean).map((line): [string, string] => {
    const [sum, size, ...path] = line.split(" ");
    return [path.join(" "), `${sum} ${size}`];
  }).filter(([path]) => !leftOut.has(path)).map(([path, sum]) => [path.replace(/^\.\//, ""), sum]));
}
const sums = () => sumsIn();
const began = await sums();
const seenSrc = new Set<string>();
let opSeq = 0, lastEditSeq = 0, lastPassVerifySeq = 0, lastTurnTokens = 0;
let falsifyFirstActive = FALSIFY_FIRST && BRANCH_NOTE === undefined;
let branchActivatedSeq = 0;
let specProbesRun = 0, lastSpecProbeSeq = 0, lastSpecProbePassed = false, specProbePrompted = false, specProbeRechecks = 0;
let lastSpecProbeScript = "";
let cachedCodebaseDir: string | undefined;

async function executeSpecProbeInSandbox(script: string): Promise<{ ok: boolean; exitCode: number; output: string }> {
  const trimmed = String(script ?? "").trim();
  if (!trimmed) throw new Error("script must be a non-empty Node.js ESM specification probe.");
  cachedCodebaseDir ??= (await codebase.shell("pwd")).stdout.trim();
  const enc = encodeURIComponent(trimmed);
  const cmd = [
    `d=$(mktemp -d /tmp/trama-sprobe.XXXXXX)`,
    `trap 'rm -rf "$d"' EXIT`,
    `tar --exclude=node_modules --exclude=.git --exclude=logs --exclude=history --exclude=state.json -cf - -C ${qShell(cachedCodebaseDir)} . | tar -xf - -C "$d"`,
    `if [ ! -e "$d/node_modules" ] && [ -e ${qShell(`${cachedCodebaseDir}/node_modules`)} ]; then ln -s ${qShell(`${cachedCodebaseDir}/node_modules`)} "$d/node_modules"; fi`,
    `node -e 'require("fs").writeFileSync(process.argv[1], decodeURIComponent(process.argv[2]))' "$d/__trama_spec_probe__.mjs" ${qShell(enc)}`,
    `cd "$d" && node __trama_spec_probe__.mjs`,
  ].join(" && ");
  const ran = await tools.shell(cmd, { timeout: 20_000 });
  const ok = !ran.timedOut && ran.exitCode === 0;
  const raw = [ran.stdout.trim(), ran.stderr.trim()].filter(Boolean).join("\n");
  const clipped = raw.length > 6_000 ? `${raw.slice(0, 3_200)}\n[… ${raw.length - 5_800} chars omitted …]\n${raw.slice(-2_600)}` : raw;
  const statusTag = ran.timedOut ? "TIMED OUT" : ok ? "ALL SPEC PROBES PASSED" : `SPEC VIOLATION REPRODUCED (exit code ${ran.exitCode})`;
  return {
    ok,
    exitCode: ran.timedOut ? 124 : ran.exitCode,
    output: `exit code ${ran.timedOut ? 124 : ran.exitCode}\n[${statusTag} — isolated /tmp copy; workspace untouched]\n${clipped || "(no output)"}`,
  };
}

const runSpecProbesTool: Tool = {
  name: "run_spec_probes",
  description: "Execute a standalone Node.js ESM specification-falsification test script against an isolated /tmp copy of the current codebase (leaving the workspace completely untouched). Import `./src/...` modules relative to the repo root, test every ARCHITECTURE.md guarantee (collecting multiple check failures before `process.exit(1)` so all silent violations surface in one call), and exit 0 iff all guarantees hold.",
  parameters: {
    script: "string: standalone Node.js ESM script (`import ... from \"./src/...\"`) exiting 0 when all checked specification guarantees hold and non-zero when any guarantee fails",
  },
  run: async ({ script }) => {
    const clean = String(script ?? "").trim();
    const res = await executeSpecProbeInSandbox(clean);
    specProbesRun += 1;
    lastSpecProbeScript = clean;
    lastSpecProbePassed = res.ok;
    lastSpecProbeSeq = ++opSeq;
    return res.output;
  },
};
const normPath = (p: string) => p.replace(/^\.\//, "").replace(/\/+/g, "/").trim();
let snapRoot: string | undefined;
let initialTarSaved = false;
const snapSums = new Map<string, Map<string, string>>();
if (ADAPTIVE) snapSums.set("initial", new Map(began));
const ensureSnapRoot = async (): Promise<string> => {
  if (!snapRoot) {
    snapRoot = (await codebase.shell("mktemp -d /tmp/trama-ckpt.XXXXXX")).stdout.trim();
  } else {
    await codebase.shell(`mkdir -p -- ${qShell(snapRoot)}`);
  }
  return snapRoot;
};
const ensureInitialTar = async (): Promise<void> => {
  if (!ADAPTIVE || initialTarSaved) return;
  const root = await ensureSnapRoot();
  await codebase.shell(
    `tar --exclude=node_modules --exclude=.git --exclude=logs --exclude=history --exclude=state.json -cf ${qShell(`${root}/initial.tar`)} . 2>/dev/null; true`,
    { timeout: 300_000 },
  );
  initialTarSaved = true;
};
const saveSnapshot = async (name: string): Promise<number> => {
  if (!ADAPTIVE) return 0;
  const root = await ensureSnapRoot();
  const cur = await sums();
  snapSums.set(name, cur);
  await codebase.shell(
    `tar --exclude=node_modules --exclude=.git --exclude=logs --exclude=history --exclude=state.json -cf ${qShell(`${root}/${name}.tar`)} . 2>/dev/null; true`,
    { timeout: 300_000 },
  );
  if (name === "initial") initialTarSaved = true;
  return cur.size;
};
async function done(snapshot?: Map<string, string>): Promise<{ changed: string[]; made: string[]; gone: string[] }> {
  const now = snapshot ?? await sums();
  return {
    changed: [...now].filter(([path, sum]) => began.has(path) && began.get(path) !== sum).map(([path]) => path).sort(),
    made: [...now.keys()].filter((path) => !began.has(path)).sort(),
    gone: [...began.keys()].filter((path) => !now.has(path)).sort(),
  };
}
/** The same, as the model is told it where something has been forgotten. */
async function record(): Promise<string> {
  const { changed, made, gone } = await done();
  const listed = (paths: string[]) => (paths.length > 50 ? `${paths.slice(0, 50).join(", ")}, and ${paths.length - 50} more` : paths.join(", "));
  const said = [changed.length > 0 && `changed: ${listed(changed)}`, made.length > 0 && `new: ${listed(made)}`, gone.length > 0 && `gone: ${listed(gone)}`].filter(Boolean).join("; ");
  return `[Kept by the harness, which forgets nothing — the codebase's files that are not as they were when you began: ${said || "none"}.]`;
}

const mine: Tool[] = [
  {
    name: "files", description: "List the codebase's files (not what is in a node_modules or a .git, wherever it is, nor the run's own logs and history).",
    run: async () => (await codebase.shell(`${FILES} | sed 's|^\\./||' | sort`)).stdout || "(none)",
  },
  {
    name: "read", description: "Read a file, whole.",
    parameters: { path: "string: relative to the codebase" },
    run: ({ path }) => codebase.read(path),
  },
  {
    name: "read_lines", description: "Read some lines of a file, with their numbers: for a file too long to read whole.",
    parameters: { path: "string: relative to the codebase", from: "number: the first line, counted from 1", to: "number: the last line" },
    run: async ({ path, from, to }) => {
      // (Counted from 1: a 0, taken as it came, would be read from the file's end.)
      if (!(from >= 1)) throw new Error(`from is the first line to read, counted from 1: there is no line ${from}.`);
      // (And a last line before the first: taken as it came, it would be counted from the file's end.)
      if (!(to >= from)) throw new Error(`to is the last line to read, and is not before the first: there are no lines from ${from} to ${to}.`);
      return (await codebase.read(path)).split("\n").slice(from - 1, to).map((line, at) => `${from + at}\t${line}`).join("\n");
    },
  },
  ...(ADAPTIVE ? [
    {
      name: "read_many",
      description: `Read multiple files in priority order (up to 16 paths, up to ${READ_MANY_FILE_CAP} chars per file and ${READ_MANY_TOTAL_CAP} chars total; use read or read_lines for clipped files): much faster than reading one file per turn.`,
      parameters: { paths: ["string: relative to the codebase"] },
      run: async ({ paths }: { paths: string[] }) => {
        if (!Array.isArray(paths) || paths.length === 0) throw new Error("paths must be a non-empty list of file paths.");
        const unique = [...new Set(paths)];
        const selected = unique.slice(0, 16);
        const texts = await Promise.all(selected.map(async (p) => {
          try { return { text: await codebase.read(p) }; }
          catch (err) { return { error: (err as Error).message }; }
        }));
        let remaining = READ_MANY_TOTAL_CAP;
        const out = texts.map(({ text, error }, idx) => {
          const p = selected[idx];
          if (text === undefined) return `===== ${p}\n[error: ${error}]`;
          const n = Math.min(remaining, READ_MANY_FILE_CAP, text.length);
          remaining -= n;
          if (n === text.length) seenSrc.add(normPath(p));
          return `===== ${p}\n${text.slice(0, n)}${n < text.length ? `\n[… ${text.length - n} chars clipped; use read or read_lines for the full file]` : ""}`;
        });
        if (unique.length > selected.length) out.push(`[… ${unique.length - selected.length} additional path(s) omitted; call read_many again if needed]`);
        return out.join("\n\n");
      },
    } satisfies Tool,
    {
      name: "search",
      description: "Search the codebase for an extended regular expression (grep -rnE), skipping node_modules and .git.",
      parameters: { pattern: "string: extended regular expression", "path?": "string: directory or file to search (default .)" },
      run: async ({ pattern, path }: { pattern: string; path?: string }) => {
        const ran = await codebase.shell(`grep -rnE --exclude-dir=node_modules --exclude-dir=.git -e ${qShell(pattern)} -- ${qShell(path || ".")} | head -200`, { timeout: 60_000 });
        return ran.stdout || "(no matches)";
      },
    } satisfies Tool,
    {
      name: "checkpoint",
      description: "Save, restore, diff, or list named codebase checkpoints (\"initial\" is always saved automatically before any edits) to test competing hypotheses and roll back dead-end refactors cleanly.",
      parameters: {
        action: "string: \"save\", \"restore\", \"diff\", or \"list\"",
        "name?": "string: checkpoint name (letters/digits/_/-, default \"initial\" for restore/diff)",
      },
      run: async ({ action, name }: { action: string; name?: string }) => {
        if (!ADAPTIVE) throw new Error("checkpoints require adaptive mode.");
        if (action === "list") return `Checkpoints: ${[...snapSums.keys()].join(", ")}`;
        const target = (name ?? (action === "save" ? "" : "initial")).trim();
        if (!/^[a-zA-Z0-9_-]{1,40}$/.test(target)) throw new Error("checkpoint name must be 1..40 characters of letters, digits, _ or -.");
        if (action === "save") {
          if (target === "initial") throw new Error("\"initial\" is reserved for the starting codebase state; choose another checkpoint name.");
          await ensureInitialTar();
          const count = await saveSnapshot(target);
          return `Saved checkpoint "${target}" (${count} files).`;
        }
        const saved = snapSums.get(target);
        if (!saved) throw new Error(`Unknown checkpoint "${target}". Available: ${[...snapSums.keys()].join(", ")}.`);
        const cur = await sums();
        const changed = [...cur].filter(([p, s]) => saved.has(p) && saved.get(p) !== s).map(([p]) => p).sort();
        const added = [...cur.keys()].filter((p) => !saved.has(p)).sort();
        const deleted = [...saved.keys()].filter((p) => !cur.has(p)).sort();
        if (action === "diff") {
          return `Against checkpoint "${target}" — changed: [${changed.join(", ") || "none"}], added: [${added.join(", ") || "none"}], deleted: [${deleted.length > 0 ? deleted.join(", ") : "none"}].`;
        }
        if (action === "restore") {
          if (!snapRoot || (target === "initial" && !initialTarSaved)) {
            return `Codebase is already at checkpoint "${target}" (0 changes to revert).`;
          }
          for (const p of added) await codebase.shell(`rm -f -- ${qShell(p)}`);
          await codebase.shell(`tar -xf ${qShell(`${snapRoot}/${target}.tar`)} 2>/dev/null; true`, { timeout: 300_000 });
          lastEditSeq = ++opSeq;
          return `Restored codebase to checkpoint "${target}" (reverted ${changed.length} changed, removed ${added.length} added, restored ${deleted.length} deleted).`;
        }
        throw new Error(`Invalid checkpoint action ${JSON.stringify(action)}: expected "save", "restore", "diff", or "list".`);
      },
    } satisfies Tool,
  ] : []),
  {
    name: "write", description: "Write a file: the whole of it. For a new file, or a short one.",
    parameters: { path: "string: relative to the codebase", content: "string" },
    run: async ({ path, content }) => { await ensureInitialTar(); await codebase.write(path, content); return "written"; },
  },
  {
    name: "edit", description: "Replace one passage of a file by another. The passage is to be in the file exactly once, as it is written there.",
    parameters: { path: "string: relative to the codebase", find: "string: the passage as the file has it", replace: "string: what is to stand in its place" },
    run: async ({ path, find, replace }) => {
      const text = await codebase.read(path), times = find === "" ? 0 : text.split(find).length - 1;
      if (times !== 1) throw new Error(times === 0 ? "The passage is not in the file as you wrote it: read the file again, and copy it exactly." : `The passage is in the file ${times} times: give more of what is round it, so that it is there once.`);
      await ensureInitialTar();
      await codebase.write(path, text.replace(find, () => replace));
      return "edited";
    },
  },
  {
    // A command has the time the model gives it. (With a time the model is not told of, a command that ran into it
    // was only a command that failed, and was made again as it was.)
    name: "shell",
    description: `Run a shell command in the codebase's directory, and see what it printed. It has the seconds you give it, and is stopped when they are up: give it what it needs and some to spare, ${LONGEST} at most. What takes longer than that, start in the background, writing to a file (… > out.log 2>&1 &), and look in on it.`,
    parameters: { command: "string", seconds: "number: how long it may take before it is stopped" },
    run: async ({ command, seconds }) => {
      if (!(seconds >= 1 && seconds <= LONGEST)) throw new Error(`seconds is to be from 1 to ${LONGEST}: how long the command may take.`);
      const ran = await codebase.shell(command, { timeout: seconds * 1000 });
      // (A command stopped at its time says so of itself; the runtime ends what it wrote to stderr with the word, which is taken off.)
      if (!ran.timedOut) return shown(ran);
      const stderr = ran.stderr.slice(0, -TIMED_OUT.length);
      return `It was stopped: it was not done after the ${seconds}s it was given. Give it longer (${LONGEST}s at most), run less at a time, or start it in the background and look in on it. What it had printed:\n${ran.stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}`;
    },
  },
  {
    name: "finish", description: "Say that the task is done, and in a few words what was done. This ends your work.",
    parameters: { summary: "string" },
    run: async ({ summary }) => {
      const objection = beforeFinish === undefined ? undefined : await beforeFinish(summary);
      if (objection !== undefined) throw new Error(objection);
      if (BRANCH_NOTE !== undefined && !branchNoteSent && asked < BRANCH_AT_TURN) {
        return `Draft settlement verified (${summary}); continuing into post-patch verification branch.`;
      }
      finished = summary;
      return "noted";
    },
  },
];

/**
 * The user's programs, as tools — where the run asks for them (`programs`).
 * Each is one call of the runner's (@trama-dev/runtime/runner) and no more:
 * what it does is done by this run's runner — under the run's budget, on its
 * record — and what the runner refuses (a run that was given no way to make
 * projects; a change to the project that checks this run) is said to the
 * model as the runner says it. What a tool takes that is an object is
 * declared as one ("object"): a model is then told its kind — where, told
 * no kind, it wrote the text of an object in the object's place. (A program
 * made here gives an object, as `ctx.done` hands one over: what else a
 * project may say it gives, a list or a word, is not for these tools.) A run
 * started from here works where the harness works, and is not mended where
 * it fails: the model is told how it failed, and is the one to mend it.
 */
async function programsAsTools(): Promise<Tool[]> {
  const runner = await import("@trama-dev/runtime/runner");
  const quoted = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;
  /**
   * Which of the user's projects this is the program of: the one of its
   * directory's name, where that is this directory. (Tried in a copy — a
   * candidate validated, a fix — it is none of them.)
   */
  const here = (await tools.shell("pwd -P")).stdout.trim(), named = here.split("/").at(-1) ?? "";
  let own: string | undefined;
  try { if ((await tools.shell(`cd ${quoted(runner.resolveProject(named))} && pwd -P`)).stdout.trim() === here) own = named; } catch { /* (None of that name.) */ }
  const itself = (name: string) => name === own;
  /** Where the work is done: a run that is started from here works there too. */
  const where = codebase === workspace ? (await workspace.shell("pwd")).stdout.trim() : undefined;
  /** A file the model wrote, by its path as its shell has it. */
  const textIn = async (file: string) => {
    const got = await codebase.shell(`cat -- ${quoted(file)}`, { timeout: 60_000 });
    if (got.exitCode !== 0) throw new Error(`The file could not be read: ${got.stderr.trim() || file}`);
    return got.stdout;
  };
  const shape = (said: unknown) => (said === undefined ? "(it does not say)" : JSON.stringify(said));
  /** What was said, of some things that may not have been. */
  const said = (given: Record<string, unknown>) => Object.fromEntries(Object.entries(given).filter(([, value]) => value !== undefined));
  const useTools: Tool[] = [
    {
      name: "programs", description: "List the programs there are: the name of each, and what it is for.",
      run: async () => {
        const all = (await runner.describeProjects()).sort((a, b) => (a.name < b.name ? -1 : 1));
        return all.map((one) => `${one.name}${itself(one.name) ? " (the harness you are at work in)" : AUDIT_WITH === one.name ? " (runs automatically when you call finish)" : ""} — ${one.description ?? "(it does not say what it is for)"}`).join("\n") || "(none yet)";
      },
    },
    {
      name: "program", description: "Look at one program: what a run of it takes and gives, the versions it has had and how the runs of each went, and where its files are — to be read with the tools you have.",
      parameters: { name: "string" },
      run: async ({ name }) => {
        const dir = runner.resolveProject(name), says = await runner.describeProject(name), history = await runner.readHistory(dir);
        let its: unknown;
        try { its = JSON.parse((await tools.shell(`cat -- ${quoted(`${dir}/meta.json`)}`)).stdout).input?.args; } catch { /* (Said as not said.) */ }
        const runsOf = (version: number) => {
          const of = history.runs.filter((run) => run.version === version), checked = of.filter((run) => run.check && run.check.error === undefined);
          const ended = ["done", "yielded", "failed"].map((status) => [status, of.filter((run) => run.status === status).length] as const).filter(([, n]) => n > 0);
          return of.length === 0 ? "no runs" : `${of.length} run${of.length === 1 ? "" : "s"}: ${ended.map(([status, n]) => `${n} ${status}`).join(", ")}${checked.length > 0 ? `; ${checked.filter((run) => run.check!.ok).length} of ${checked.length} that were checked found good` : ""}`;
        };
        const versions = history.versions.map((one) => `  v${one.version} ${one.reason}${one.parent !== undefined ? ` of v${one.parent}` : ""}${one.from !== undefined ? ` from v${one.from}` : ""}${one.aside ? ", beside the program" : ""}`
          + `${one.detail ? `, ${JSON.stringify(one.detail.length > 80 ? `${one.detail.slice(0, 80)}…` : one.detail)}` : ""}${one.version === history.current ? " ← the program" : ""} — ${runsOf(one.version)}`);
        return [
          `${name}${itself(name) ? " (the harness you are at work in)" : ""} — ${says.description ?? "(it does not say what it is for)"}`,
          `It takes: ${shape(says.parameters)}`, `It gives: ${shape(says.returns)}`, `Its own arguments, which a run has where it gives none: ${shape(its)}`,
          `Its files are in ${dir}: program.ts is the program, and history/ has the text of each version (0001.ts, and so on).`,
          versions.length === 0 ? "No version of it is on record yet: it has not been run." : `Its versions:\n${versions.join("\n")}`,
        ].join("\n");
      },
    },
    ...(CAN_MAKE_TOOLS ? [{
      name: "program_guide",
      description: "How a program is written: what it imports, how what it takes and gives is said, the whole of the runtime's API, and programs to go by. It is long: read it once, before you write one.",
      run: () => { WHOLE.add("program_guide"); return runner.programGuide(); },
    } satisfies Tool] : []),
    {
      name: "run_program", description: "Run a program, where you work, and see what the run gave. A run that fails is not mended for you: you are told how it failed.",
      parameters: {
        name: "string", "args?": "object: what the run is given, by the names of what the program takes",
        "version?": "number: a version of it, by its number — where it is not the program as it is that is to run",
        "model?": "string: the model to serve the run, as provider/model — where omitted, the program's own",
        "budget?": "object: { calls?, cost?, tokens? } cap for this sub-run",
        "check?": "string: a program that judges the run once it is done; its verdict comes with what the run gave",
        "isolated?": "boolean: run in a throwaway branch copy of the codebase so speculative trials or adversarial probes leave your workspace untouched",
        "seconds?": "number: how long its program may take, where that is more than a few minutes",
      },
      run: async ({ name, args, version, model, budget, check, isolated, seconds }) => {
        if (AUDIT_WITH !== undefined && name === AUDIT_WITH) {
          throw new Error(`${name} runs automatically when you call finish: do not invoke it manually with run_program; finish your changes and tests, then call finish.`);
        }
        const dir = runner.resolveProject(name), { parameters } = await runner.describeProject(name);
        const takes = parameters === undefined ? undefined : Object.keys(parameters).map((key) => key.replace(/\?$/, ""));
        const leftOut = takes === undefined || args === undefined ? [] : Object.keys(args).filter((key) => !takes.includes(key));
        const useBranch = Boolean(isolated) && where !== undefined;
        const branchRoot = useBranch ? (await codebase.shell("mktemp -d /tmp/trama-branch.XXXXXX")).stdout.trim() : undefined;
        let targetWhere = where;
        let branchNote = "";
        try {
          let beforeBranch: Map<string, string> | undefined;
          if (useBranch && branchRoot && where !== undefined) {
            const branchWork = `${branchRoot}/work`;
            targetWhere = branchWork;
            await codebase.shell(
              `mkdir -p ${qShell(branchWork)} && tar --exclude=node_modules --exclude=.git -cf - -C ${qShell(where)} . | tar -xf - -C ${qShell(branchWork)} && ( [ -e ${qShell(`${where}/node_modules`)} ] && ln -s ${qShell(`${where}/node_modules`)} ${qShell(`${branchWork}/node_modules`)} || true )`,
              { timeout: 300_000 },
            );
            beforeBranch = await sumsIn(branchWork);
          }
          const ran = await runner.runProgram({
            projectDir: dir,
            maxRepairAttempts: 0,
            making: CAN_MAKE_TOOLS,
            reserve: dynamicReserve(),
            ...said({ args, version, model, budget, checkWith: check, workspaceDir: targetWhere, timeout: seconds === undefined ? undefined : seconds * 1000 }),
          });
          if (useBranch && targetWhere !== undefined && beforeBranch) {
            const afterBranch = await sumsIn(targetWhere);
            const bChanged = [...afterBranch].filter(([p, s]) => beforeBranch!.has(p) && beforeBranch!.get(p) !== s).map(([p]) => p).sort();
            const bMade = [...afterBranch.keys()].filter((p) => !beforeBranch!.has(p)).sort();
            const bGone = [...beforeBranch.keys()].filter((p) => !afterBranch.has(p)).sort();
            branchNote = `\n(Isolated branch trial — main workspace untouched; branch changes: changed=[${bChanged.join(", ") || "none"}], made=[${bMade.join(", ") || "none"}], gone=[${bGone.join(", ") || "none"}].)`;
          }
          if (ran.status === "failed") throw new Error(`The run failed: ${ran.reason}${branchNote}`);
          const { check: verdict } = ran;
          return (ran.status === "yielded" ? `The run yielded, to be run again: ${ran.reason}` : `The run is done. It gave: ${JSON.stringify(ran.result ?? null)}`)
            + (verdict === undefined ? "" : `\nIts check: ${verdict.error !== undefined ? `could not be made — ${verdict.error}` : `${verdict.ok ? "found good" : "found wanting"}${verdict.score !== undefined ? `, score ${verdict.score}` : ""}${verdict.notes ? ` — ${verdict.notes}` : ""}`}`)
            + branchNote
            + (leftOut.length > 0 ? `\n(Left out of what it was given, since ${name} does not take it: ${leftOut.join(", ")}. It takes: ${takes!.join(", ") || "nothing"}.)` : "");
        } finally {
          if (branchRoot) await codebase.shell(`rm -rf -- ${qShell(branchRoot)}`).catch(() => {});
        }
      },
    },
  ];
  const makeTools: Tool[] = [
    {
      name: "make_program", description: "Make a project of a program you wrote: it is run once to be validated, as it is, and is among the programs from then on — or, where it does not run, is not made, and you are told why.",
      parameters: {
        name: "string: a name as a directory has one", description: "string: what it is for, in a sentence — whoever chooses among programs goes by it",
        file: "string: the program, in a file you wrote — its path, as your shell has it",
        "parameters?": "object: what a run of it takes, written as program_guide says", "returns?": "object: what a run of it gives, written the same way",
        "args?": "object: arguments of the project's own — what a run has where it gives none, and what the program is validated with: so whatever it requires",
      },
      run: async ({ name, description, file, parameters, returns, args }) => {
        await runner.createProject(name, description, { program: await textIn(file), description, ...said({ parameters, returns, args }) });
        return `${name} is made, and is among the programs from here on: it is its version 1, and ran once to be validated, with the arguments it was made with.`;
      },
    },
    {
      name: "add_version", description: "Put a program you wrote on record as a version more of a program that is there: it is run once to be validated, and kept beside the program — which stays what it is until you make the version the program (use_version).",
      parameters: {
        name: "string", file: "string: the program's text, in a file you wrote — its path, as your shell has it", "detail?": "string: what it was made for, in a few words",
        "parameters?": "object: what this version takes, where that is to be other than the project says", "returns?": "object: what it gives, where that is to be other than the project says",
      },
      run: async ({ name, file, detail, parameters, returns }) => {
        const { version } = await runner.addVersion(name, await textIn(file), said({ detail, parameters, returns }));
        return `Version ${version} of ${name} is on record, beside its program: validated — it ran once, with the project's own arguments. Run it by its number (run_program with version ${version}); make it the program with use_version.`;
      },
    },
    {
      name: "use_version", description: "Make a version of a program its program: one you put on record, or any it has had — which is how a change is gone back from.",
      parameters: { name: "string", version: "number" },
      run: async ({ name, version }) => {
        const went = await runner.rollbackProject(name, version);
        if ("unchanged" in went) return `Version ${version} is what ${name}'s program is already.`;
        return `${name} is at version ${version} again, as its version ${went.version}: that is its program from here on.${itself(name) ? " (It is the harness you are at work in: this run goes on as it began, and the next is of the new program.)" : ""}`;
      },
    },
    {
      name: "remove_program", description: "Remove an obsolete, broken, or unused program project from the active projects directory.",
      parameters: { name: "string" },
      run: async ({ name }) => {
        if (itself(name)) throw new Error(`Cannot remove ${name}: it is the harness you are at work in.`);
        if (AUDIT_WITH !== undefined && name === AUDIT_WITH) {
          throw new Error(`Cannot remove ${name} while it is configured as auditWith for this run.`);
        }
        await runner.deleteProject(name);
        return `${name} is removed from the programs.`;
      },
    },
  ];
  return CAN_MAKE_TOOLS ? [...useTools, ...makeTools] : useTools;
}
// (Before `finish`, which stays the last of the tools. On forked runs with `BRANCH_NOTE`, `run_spec_probes` is spliced
// in at `branchAtTurn` so all replayed trunk turns keep `tools` byte-for-byte identical to the recorded trunk journal.)
if (PROGRAMS) mine.splice(mine.length - 1, 0, ...(await programsAsTools()));
if (falsifyFirstActive) mine.splice(mine.length - 1, 0, runSpecProbesTool);

// --- Adaptive telemetry, $0 barrel-resolving module graph, & two-tier pre-finish verification ---
const srcFiles = [...began.keys()].filter((p) => /^src\/.*\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/.test(p)).sort();
const testGraphFiles = [...began.keys()].filter((p) => /^(?:test|tests)\/.*\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/.test(p)).sort().slice(0, 8);
const srcMarks = new Map<string, string[]>();
const srcNeighbors = new Map<string, Set<string>>();
const compactSrcContents = new Map<string, string>();
let totalCompactSrcChars = 0;

interface ParsedMod {
  text: string;
  exports: Set<string>;
  stars: string[];
  aliases: Map<string, { target: string; name: string }>;
  imports: Array<{ target: string; names: string[] }>;
}
const parsedMods = new Map<string, ParsedMod>();

const resolveRel = (fromFile: string, spec: string): string | undefined => {
  if (!spec.startsWith(".")) return undefined;
  const parts = fromFile.split("/").slice(0, -1);
  for (const seg of spec.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  const base = parts.join("/");
  const typed = /\.[cm]?js$/.test(base) ? base.replace(/\.([cm]?)js$/, ".$1ts") : undefined;
  for (const cand of [base, ...(typed ? [typed] : []), `${base}.js`, `${base}.mjs`, `${base}.ts`, `${base}.tsx`, `${base}/index.js`, `${base}/index.mjs`, `${base}/index.ts`]) {
    if (began.has(cand)) return cand;
  }
  return undefined;
};

const parseNamePairs = (clause: string): Array<[string, string]> =>
  clause.split(",")
    .map((s) => s.trim().replace(/^type\s+/, ""))
    .filter(Boolean)
    .map((s) => {
      const segs = s.split(/\s+as\s+/);
      return [segs[0].trim(), (segs[1] ?? segs[0]).trim()] as [string, string];
    })
    .filter(([n]) => /^[\w$]+$/.test(n));

if (ADAPTIVE && srcFiles.length > 0 && srcFiles.length <= BARREL_GRAPH_LIMIT) {
  const byteSizeOf = (p: string): number => Number(began.get(p)?.split(" ")[1] ?? 0);
  const totalSrcBytes = srcFiles.reduce((sum, p) => sum + byteSizeOf(p), 0);
  // Cap full-text IPC reads at <= 384 KiB across src/ so large multi-megabyte repositories do not bloat the JSONL journal
  // or V8 heap with full file contents; above 384 KiB, extract only import/export header lines in a single compact shell pass.
  const INLINE_GRAPH_BYTE_CAP = 384_000;
  const isCompactCount = srcFiles.length <= SOURCE_COVERAGE_LIMIT && totalSrcBytes <= INLINE_GRAPH_BYTE_CAP;
  const lineOwners = new Map<string, string | null>();
  const toScan = [...srcFiles, ...testGraphFiles];

  const parseModDeclarations = (path: string, text: string, retainFullText: boolean) => {
    const mod: ParsedMod = { text: retainFullText ? text : "", exports: new Set(), stars: [], aliases: new Map(), imports: [] };
    for (const m of text.matchAll(/^\s*export\s+(?:declare\s+)?(?:async\s+)?(?:function\s*\*?|class|const|let|var|interface|type|enum)\s+([\w$]+)/gm)) {
      mod.exports.add(m[1]);
    }
    if (/^\s*export\s+default\b/m.test(text)) mod.exports.add("default");
    for (const m of text.matchAll(/^\s*export\s+(?:type\s+)?(\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)(?:\s*from\s*["']([^"']+)["'])?/gm)) {
      const target = m[2] ? resolveRel(path, m[2]) : undefined;
      if (m[1] === "*" && target) mod.stars.push(target);
      else if (m[1].startsWith("* as ")) mod.exports.add(m[1].replace(/^\*\s+as\s+/, "").trim());
      else if (m[1].startsWith("{")) {
        for (const [origName, alias] of parseNamePairs(m[1].slice(1, -1))) {
          if (target) mod.aliases.set(alias, { target, name: origName });
          else mod.exports.add(alias);
        }
      }
    }
    for (const m of text.matchAll(/^\s*import\s+(?:type\s+)?((?:[\w$]+\s*,?\s*)?(?:\{[^}]*\}|\*\s+as\s+[\w$]+)?)\s*from\s*["']([^"']+)["']/gm)) {
      const target = resolveRel(path, m[2]);
      if (!target) continue;
      const clause = m[1].trim();
      const braces = clause.match(/\{([^}]*)\}/);
      const names = braces ? parseNamePairs(braces[1]).map(([n]) => n) : [];
      if (/^[\w$]/.test(clause)) names.unshift("default");
      mod.imports.push({ target, names });
    }
    for (const m of text.matchAll(/\b(?:require|import)\(\s*["'](\.[^"']+)["']\s*\)|^\s*import\s*["'](\.[^"']+)["']/gm)) {
      const target = resolveRel(path, m[1] ?? m[2]);
      if (target) mod.imports.push({ target, names: [] });
    }
    parsedMods.set(path, mod);
  };

  if (totalSrcBytes <= INLINE_GRAPH_BYTE_CAP) {
    for (let i = 0; i < toScan.length; i += 16) {
      const batch = toScan.slice(i, i + 16);
      const loaded = await Promise.all(batch.map(async (p) => {
        try { return { path: p, text: await codebase.read(p) }; }
        catch { return undefined; }
      }));
      for (const item of loaded) {
        if (!item) continue;
        const { path, text } = item;
        const isSrc = path.startsWith("src/");
        if (isSrc && isCompactCount) {
          compactSrcContents.set(path, text);
          totalCompactSrcChars += text.length;
          for (const raw of text.split("\n")) {
            const line = raw.trim();
            if (line.length < 22 || line.startsWith("//") || line.startsWith("*") || line.startsWith("import ")) continue;
            lineOwners.set(line, lineOwners.has(line) ? null : path);
          }
        }
        parseModDeclarations(path, text, true);
      }
    }
  } else {
    // Large-repo lightweight declaration scan: extract only import/export lines in one shell call (bounded stdout, no full-file journal bloat).
    const scanScript = `const fs=require("fs"),out={};for(const p of process.argv.slice(1)){try{const fd=fs.openSync(p,"r"),b=Buffer.alloc(32768),n=fs.readSync(fd,b,0,b.length,0);fs.closeSync(fd);const lines=b.subarray(0,n).toString("utf8").split(/\\r?\\n/).filter(l=>/^\\s*(?:import|export)\\b|\\b(?:require|import)\\s*\\(\\s*["']\\./.test(l)).slice(0,80);if(lines.length)out[p]=lines.join("\\n");}catch{}}process.stdout.write(JSON.stringify(out));`;
    const scanned = await codebase.shell(
      `node -e ${qShell(scanScript)} ${toScan.map(qShell).join(" ")}`,
      { timeout: 15_000 },
    );
    if (scanned.exitCode === 0 && scanned.stdout.trim()) {
      try {
        const declMap = JSON.parse(scanned.stdout) as Record<string, string>;
        for (const [path, snippet] of Object.entries(declMap)) {
          parseModDeclarations(path, snippet, false);
        }
      } catch { /* fallback to empty graph */ }
    }
  }

  for (const [path, text] of compactSrcContents) {
    const uniq: string[] = [];
    for (const raw of text.split("\n")) {
      const line = raw.trim();
      if (lineOwners.get(line) === path) {
        uniq.push(line);
        if (uniq.length >= 5) break;
      }
    }
    if (uniq.length > 0) srcMarks.set(path, uniq);
  }
}

/** Resolve a named symbol recursively through `export *` and aliased barrel files without pulling in unimported barrel siblings. */
function barrelOrigins(file: string, sym: string, seen = new Set<string>(), depth = 0): string[] {
  const mod = parsedMods.get(file);
  const key = `${file}\0${sym}`;
  if (!mod || depth >= 14 || seen.has(key)) return [];
  if (mod.exports.has(sym)) return [file];
  seen.add(key);
  const alias = mod.aliases.get(sym);
  if (alias) return barrelOrigins(alias.target, alias.name, seen, depth + 1);
  if (sym === "default") return [];
  const out: string[] = [];
  for (const starTarget of mod.stars) {
    for (const hit of barrelOrigins(starTarget, sym, seen, depth + 1)) {
      if (!out.includes(hit)) out.push(hit);
    }
  }
  return out;
}

const isPureBarrel = (file: string): boolean => {
  const mod = parsedMods.get(file);
  return Boolean(mod && mod.exports.size === 0 && (mod.stars.length > 0 || mod.aliases.size > 0) && mod.imports.length === 0);
};

// Connect `srcNeighbors` across barrel-resolved edges so sibling/caller coupling sees actual defining modules.
for (const [path, mod] of parsedMods) {
  if (!path.startsWith("src/")) continue;
  for (const { target, names } of mod.imports) {
    const resolvedTargets: string[] = [];
    if (names.length > 0 && isPureBarrel(target)) {
      for (const n of names) {
        for (const orig of barrelOrigins(target, n)) resolvedTargets.push(orig);
      }
    }
    if (resolvedTargets.length === 0 && target.startsWith("src/") && !isPureBarrel(target)) {
      resolvedTargets.push(target);
    }
    for (const dest of resolvedTargets) {
      if (dest !== path && dest.startsWith("src/")) {
        if (!srcNeighbors.has(path)) srcNeighbors.set(path, new Set());
        if (!srcNeighbors.has(dest)) srcNeighbors.set(dest, new Set());
        srcNeighbors.get(path)!.add(dest);
        srcNeighbors.get(dest)!.add(path);
      }
    }
  }
}

let linkedSrcFiles: string[] = [];
function rankActiveBarrelSlice(hintText: string, docText: string): string[] {
  if (parsedMods.size === 0) return [];
  const hintWords = new Set(hintText.match(/[\w$]{4,}/g) ?? []);
  const docWords = new Set(docText.match(/[\w$]{5,}/g) ?? []);
  const priority = new Map<string, number>();
  const put = (f: string, w: number) => {
    if (f.startsWith("src/") && !isPureBarrel(f)) {
      priority.set(f, Math.max(w, priority.get(f) ?? 0));
    }
  };
  for (const [file, mod] of parsedMods) {
    if (!file.startsWith("src/") || isPureBarrel(file)) continue;
    if (hintText.includes(file)) put(file, 120);
    else if (docText.includes(file)) put(file, 76);
    else if ([...mod.exports].some((n) => n !== "default" && n.length >= 4 && hintWords.has(n))) put(file, 68);
    else if ([...mod.exports].some((n) => n !== "default" && n.length >= 5 && docWords.has(n))) put(file, 54);
  }
  const queue = new Set<string>([...priority.keys(), ...testGraphFiles.filter((t) => parsedMods.has(t))]);
  const visited = new Set<string>();
  const weightOf = (f: string) => (f.startsWith("src/") ? (priority.get(f) ?? 0) : 105);
  while (queue.size > 0 && visited.size < 64) {
    let best = "";
    let bestW = -1;
    for (const cand of queue) {
      const w = weightOf(cand);
      if (w > bestW) { bestW = w; best = cand; }
    }
    if (!best) break;
    queue.delete(best);
    visited.add(best);
    const nextW = bestW - 9;
    if (nextW < 34) break;
    const mod = parsedMods.get(best);
    if (!mod) continue;
    for (const { target, names } of mod.imports) {
      if (names.length > 0) {
        for (const n of names.slice(0, 24)) {
          for (const orig of barrelOrigins(target, n)) {
            put(orig, nextW);
            if (!visited.has(orig)) queue.add(orig);
          }
        }
      }
      if (!isPureBarrel(target) && target.startsWith("src/")) {
        put(target, nextW - 3);
        if (!visited.has(target)) queue.add(target);
      }
    }
  }
  return [...priority.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([f]) => f);
}

function observeToolForAdaptive(call: ToolCallPart, output: string, failed: boolean): void {
  if (!ADAPTIVE) return;
  const seq = ++opSeq;
  const args = (call.arguments && typeof call.arguments === "object" ? call.arguments : {}) as Record<string, unknown>;
  if (!failed && (call.name === "read" || call.name === "read_lines") && typeof args.path === "string") {
    seenSrc.add(normPath(args.path));
  } else if (!failed && (call.name === "write" || call.name === "edit") && typeof args.path === "string") {
    const p = normPath(args.path);
    seenSrc.add(p);
    lastEditSeq = seq;
  } else if (call.name === "shell" && typeof args.command === "string") {
    const cmd = args.command;
    const exitOk = !failed && /^exit code 0\b/.test(output);
    if (exitOk && /\b(npm\s+test| npm\s+run\s+test|node\s+--test|node\s+-e|node\s+--eval|node\s+--input-type|pytest|vitest|jest)\b/.test(cmd)) {
      lastPassVerifySeq = seq;
    }
  }
  if (srcMarks.size > 0 && output.length > 20) {
    for (const [path, marks] of srcMarks) {
      if (!seenSrc.has(path) && marks.some((mark) => output.includes(mark))) seenSrc.add(path);
    }
  }
}

const TEMP_SCRATCH = /(^|\/)(tmp|temp|debug|scratch|probe)[-_a-z0-9]*\.(m?js|cjs|ts|log|txt)$|\.(bak|tmp|orig)$/i;

async function readRealNpmTestScript(): Promise<string | undefined> {
  try {
    const pkg = JSON.parse(await codebase.read("package.json")) as { scripts?: { test?: unknown } };
    const t = typeof pkg?.scripts?.test === "string" ? pkg.scripts.test.trim() : "";
    return t && !/no test specified/i.test(t) ? t : undefined;
  } catch {
    return undefined;
  }
}

async function adaptiveHeadroom(): Promise<{ callsLeft: number; tokensLeft?: number; costLeft?: number }> {
  const u = await ctx.usage();
  const byTurns = Math.max(0, TURNS - asked);
  const byCalls = u.remaining.calls ?? Infinity;
  const byTokens = u.remaining.tokens !== undefined && lastTurnTokens > 0
    ? Math.max(0, Math.floor(u.remaining.tokens / lastTurnTokens))
    : Infinity;
  return {
    callsLeft: Math.min(byTurns, byCalls, byTokens),
    tokensLeft: u.remaining.tokens,
    costLeft: u.remaining.cost,
  };
}

const verifyCommand = ADAPTIVE && codebase === workspace
  ? GIVEN_VERIFY_CMD || (await readRealNpmTestScript() !== undefined ? "npm test" : undefined)
  : undefined;
let verifiedSnapshot: Map<string, string> | undefined;
let verificationPassed = false;
let verificationText = "";

const snapshotEquals = (a: Map<string, string>, b: Map<string, string>): boolean =>
  a.size === b.size && [...a].every(([p, sum]) => b.get(p) === sum);

async function verifySnapshot(snapshot: Map<string, string>): Promise<string> {
  if (!verifyCommand) return "";
  if (verifiedSnapshot && snapshotEquals(snapshot, verifiedSnapshot)) return "";
  const ran = await codebase.shell(verifyCommand, { timeout: 60_000 });
  verificationPassed = !ran.timedOut && ran.exitCode === 0;
  const output = shown(ran);
  const detail = output.length <= 3_500
    ? output
    : `${output.slice(0, 1_750)}\n[… middle of test output omitted (${output.length - 3_400} chars) …]\n${output.slice(-1_650)}`;
  verificationText = `[Configured suite: ${verifyCommand} — ${ran.timedOut ? "timed out" : verificationPassed ? "passed" : "failed"}]\n${detail}`;
  verifiedSnapshot = snapshot;
  if (verificationPassed) lastPassVerifySeq = ++opSeq;
  return verificationText;
}

if (AUDIT_WITH !== undefined || ADAPTIVE) {
  const runner = AUDIT_WITH !== undefined ? await import("@trama-dev/runtime/runner") : undefined;
  let auditDir: string | undefined;
  if (AUDIT_WITH !== undefined && runner !== undefined) {
    try {
      auditDir = runner.resolveProject(AUDIT_WITH);
    } catch {
      auditDir = await ctx.fail(`The auditWith project is not among your projects: ${JSON.stringify(AUDIT_WITH)}.`);
    }
  }
  const where = codebase === workspace ? (await workspace.shell("pwd")).stdout.trim() : (await tools.shell("pwd")).stdout.trim();
  const AUDITS = 2;
  const auditCap = given.auditBudget ?? { calls: 10 };
  const markNow = async () => JSON.stringify([...(await sums())]);
  let rejections = 0, tier1Count = 0, coverageWarned = false;
  let approvedAt: string | undefined, rejectedAt: string | undefined, lastFindings: string[] = [];

  beforeFinish = async (summaryText) => {
    const snapshot = await sums();
    const { changed, made, gone } = await done(snapshot);
    const reserveNow = dynamicReserve();
    const headroom = ADAPTIVE ? await adaptiveHeadroom() : undefined;
    const zeroCallAudit = (auditCap.calls ?? 10) === 0;
    const canReact = !ADAPTIVE || headroom === undefined || headroom.callsLeft >= 1;
    const canAudit = zeroCallAudit ? canReact : (!ADAPTIVE || headroom === undefined || headroom.callsLeft >= reserveNow.calls);

    if (falsifyFirstActive && specProbesRun === 0 && !specProbePrompted && (headroom === undefined || headroom.callsLeft >= 2)) {
      specProbePrompted = true;
      return `Not finished yet (falsify-first gate — 0 model calls spent): call \`run_spec_probes\` once before finishing to execute a consolidated multi-check ESM specification probe testing ARCHITECTURE.md guarantees (multi-step state transitions, savepoint/rollback deep-cloning, update/delete derived-index sync, negative/0/tie-break ordering, epoch/version fences, and hot-path complexity bounds). If all checks exit 0, call finish immediately without speculative edits; if any check fails, fix the root cause in src/ and call finish.`;
    }

    if (changed.length === 0 && made.length === 0 && gone.length === 0) return undefined;
    if (!canReact) return undefined;

    // Tier-1 ($0.00 pure TypeScript structural, test, & module-coverage pre-check in adaptive mode; never consumes AUDITS):
    if (ADAPTIVE && tier1Count < 2) {
      const roomForCoverage = headroom === undefined || headroom.callsLeft >= 2;
      const scratch = made.filter((p) => TEMP_SCRATCH.test(p));
      if (scratch.length > 0) {
        tier1Count += 1;
        return `Not finished yet (local pre-check): remove temporary/debug file(s) from the workspace before finishing (${scratch.join(", ")}), re-verify tests, and call finish again.`;
      }
      if (verifyCommand !== undefined) {
        await verifySnapshot(snapshot);
        if (!verificationPassed) {
          tier1Count += 1;
          return `Not finished yet (local test check — 0 model calls spent): the configured suite failed after your latest edits:\n\n${verificationText}\n\nFix the failing behavior and call finish again.`;
        }
      } else if (lastEditSeq > lastPassVerifySeq) {
        const testScript = await readRealNpmTestScript();
        if (testScript !== undefined) {
          const ran = await codebase.shell("npm test", { timeout: 60_000 });
          if (!ran.timedOut && ran.exitCode === 0) {
            lastPassVerifySeq = ++opSeq;
          } else {
            tier1Count += 1;
            const detail = shown(ran);
            return `Not finished yet (local test check — 0 model calls spent): \`npm test\` failed after your latest edits:\n\n${detail.length > 3500 ? `${detail.slice(0, 3500)}\n[… ${detail.length - 3500} chars more]` : detail}\n\nFix the failing behavior and call finish again.`;
          }
        } else {
          tier1Count += 1;
          return `Not finished yet (local pre-check): you modified files since your last passing test/verification command. Run the test suite via shell to verify your latest edits, then call finish again.`;
        }
      }
      if (falsifyFirstActive && lastSpecProbeScript !== "") {
        if (lastSpecProbePassed && lastEditSeq <= branchActivatedSeq) {
          // Green-probe early stop: all specification probes passed on the draft and zero speculative edits were made!
          return undefined;
        }
        if ((!lastSpecProbePassed || lastEditSeq > lastSpecProbeSeq) && specProbeRechecks < 1) {
          const recheck = await executeSpecProbeInSandbox(lastSpecProbeScript);
          lastSpecProbePassed = recheck.ok;
          lastSpecProbeSeq = ++opSeq;
          if (!recheck.ok) {
            specProbeRechecks += 1;
            return `Not finished yet ($0 spec-probe re-check — 0 model calls spent): \`npm test\` passed, but your \`run_spec_probes\` suite still fails:\n\n${recheck.output}\n\nFix the remaining violation in src/ (or mend an inaccurate probe assertion if it contradicts ARCHITECTURE.md) and call finish again.`;
          }
        }
      }
      const skipCoverageAfterGreenProbes = falsifyFirstActive && lastSpecProbePassed;
      if (!skipCoverageAfterGreenProbes && !coverageWarned && roomForCoverage && srcFiles.length > 0) {
        const coupled = new Set<string>();
        for (const c of changed) {
          for (const nb of srcNeighbors.get(c) ?? []) if (!seenSrc.has(nb)) coupled.add(nb);
        }
        const candidatePool = srcFiles.length <= SOURCE_COVERAGE_LIMIT ? srcFiles : linkedSrcFiles;
        const unseen = candidatePool.filter((p) => !seenSrc.has(p) && !coupled.has(p));
        const toInspect = [...coupled, ...unseen].slice(0, 12);
        if (toInspect.length > 0) {
          coverageWarned = true;
          tier1Count += 1;
          return `Not finished yet (local coverage pre-check — 0 auditor calls spent): ${toInspect.length} coupled/active source module(s) have not been inspected yet (${toInspect.join(", ")}). Silent cross-module defects often live in uninspected barrel-linked modules or callers. Read them with batched read_many calls, check cross-module invariants against ARCHITECTURE.md, run tests if you make fixes, and call finish again.`;
        }
      }
    }

    if (AUDIT_WITH === undefined || runner === undefined || auditDir === undefined || !canAudit) return undefined;
    if (rejections >= AUDITS) return undefined;
    const mark = await markNow();
    if (mark === approvedAt) return undefined;
    if (mark === rejectedAt && lastFindings.length > 0) {
      rejections += 1;
      return `Not finished yet: none of the audited files changed since the last audit (${AUDIT_WITH}):\n\n${lastFindings.map((f, i) => `${i + 1}. ${f}`).join("\n\n")}`;
    }

    // Clean-Context Audit #1 (rejections === 0) always runs once Tier-1 passes — tainted-context worker self-probes
    // share the worker's own blind spots and cannot replace an independent clean-context audit. For Audit #2
    // (rejections >= 1), skip when effective remaining calls/token-turns (from ctx.usage()) are too tight for a
    // second post-audit fix cycle, and reserve +3 extra closing calls so Audit #2 never starves the parent worker.
    if (!zeroCallAudit && ADAPTIVE && rejections >= 1 && headroom !== undefined && headroom.callsLeft < (reserveNow.calls ?? 3) + 4) return undefined;
    const auditReserve = zeroCallAudit
      ? { calls: 0 }
      : ADAPTIVE && rejections >= 1
        ? { ...reserveNow, calls: (reserveNow.calls ?? 3) + 3 }
        : reserveNow;

    const focus = `${summaryText}\n\nFiles changed: ${changed.join(", ") || "none"}; made: ${made.join(", ") || "none"}; gone: ${gone.join(", ") || "none"}.`;
    // Pass dryRun: false so an auditor validated via make_program (whose own meta.json input.args has dryRun: true)
    // runs a live audit here; projects that do not declare dryRun? have it left out automatically by contract fitting.
    const ran = await runner.runProgram({
      projectDir: auditDir,
      workspaceDir: where,
      maxRepairAttempts: 0,
      making: false,
      ...(AUDIT_MODEL !== undefined && { model: AUDIT_MODEL }),
      budget: auditCap,
      reserve: auditReserve,
      args: { focus, dryRun: false },
    });
    if (ran.status !== "done") {
      // Degrade gracefully when the child audit runs out of its isolated budget or time: never deadlock finish.
      return undefined;
    }
    const verdict = (ran.result ?? {}) as { approved?: boolean; ok?: boolean; findings?: unknown; notes?: unknown };
    const findings = Array.isArray(verdict.findings)
      ? verdict.findings.filter((f): f is string => typeof f === "string" && f.trim() !== "")
      : typeof verdict.notes === "string" && verdict.notes.trim() !== "" ? [verdict.notes.trim()] : [];
    const ok = verdict.approved !== undefined ? Boolean(verdict.approved) : verdict.ok !== undefined ? Boolean(verdict.ok) : true;
    const onlyIncomplete = !ok && findings.length > 0 && findings.every((f) => /^Audit incomplete:/i.test(f));
    if (onlyIncomplete) {
      // Sub-auditor ran out of its isolated call/turn budget without identifying a concrete defect: degrade gracefully without deadlocking finish.
      return undefined;
    }
    if (ok || findings.length === 0) {
      approvedAt = mark;
      return undefined;
    }
    rejections += 1;
    rejectedAt = mark;
    lastFindings = findings;
    return `Not finished yet: an independent clean-context audit (${AUDIT_WITH}) found ${findings.length === 1 ? "a defect" : `${findings.length} defects`}:\n\n${findings.map((f, i) => `${i + 1}. ${f}`).join("\n\n")}\n\nVerify each finding, fix the root cause across affected modules, re-run the test suite, and call finish again.${rejections >= AUDITS ? " (The next finish will be accepted.)" : ""}`;
  };
}

/** A tool, run as the model called it: what it said — or how it failed, which the model reads as well, and may mend. */
async function use(call: ToolCallPart): Promise<{ said: string; failed: boolean }> {
  try {
    const tool = mine.find((one) => one.name === call.name);
    if (!tool) throw new Error(`There is no tool "${call.name}". The tools: ${mine.map((one) => one.name).join(", ")}.`);
    if (call.argumentsError) throw new Error(`What ${call.name} was called with is not JSON: ${call.argumentsError}`);
    const raw = String(await tool.run(heldTo(tool.parameters, call.arguments)));
    observeToolForAdaptive(call, raw, false);
    return { said: raw.length > MOST && !WHOLE.has(tool.name) ? `${raw.slice(0, MOST)}\n[… and ${raw.length - MOST} characters more: ask for less at a time]` : raw, failed: false };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    observeToolForAdaptive(call, msg, true);
    return { said: msg, failed: true };
  }
}

/**
 * What old tools said, forgotten: their answers are cut to their beginnings,
 * the oldest first, until so many characters are gone — all but the latest
 * two, which are what the model is at work on. Nothing is asked of a model
 * for it, and what the model itself said is left as it was. It is the
 * plainest way there is to keep a long conversation within what a model
 * reads, and the first that is tried (see `shorten`).
 *
 * How much goes is a matter of size, and not of how many answers there are:
 * a dozen long ones are more than some models read. And a conversation is
 * cut well back when it is cut (to ROOM of what it may come to), not a
 * little at every turn: each cut costs the provider's cache of the
 * conversation, from the first answer it changes.
 */
const KEPT = 2, STUB = 200, ROOM = 0.6;
type Answer = Extract<ModelMessage, { role: "toolResult" }> & { content: string };
/** What has been cut short already: it is not cut again. */
const cutShort = new Set<ModelMessage>();
/** The answers that can be cut: old enough, long enough to be worth it, and not cut before. */
function forgettable(): Answer[] {
  const answers = messages.filter((message) => message.role === "toolResult");
  return answers.slice(0, Math.max(0, answers.length - KEPT))
    .filter((answer): answer is Answer => typeof answer.content === "string" && answer.content.length > STUB + 60 && !cutShort.has(answer));
}
const stubOf = (content: string) => `${content.slice(0, STUB)}\n[… forgotten: ${content.length - STUB} characters more. Ask again if it is wanted.]`;
/** Cut so many characters, and say after the latest answer cut — where the conversation is other than it was from — what has been done by now. */
async function forget(characters: number): Promise<void> {
  let latest: Answer | undefined;
  for (const answer of forgettable()) {
    if (characters <= 0) break;
    const was = answer.content.length;
    answer.content = stubOf(answer.content);
    characters -= was - answer.content.length;
    cutShort.add(answer);
    latest = answer;
  }
  if (latest) latest.content += `\n${await record()}`;
}

/**
 * The conversation summed up, where forgetting is not enough. What the model
 * itself said — every command it ran, every edit, as it wrote them — is
 * never forgotten, and in a long piece of work comes to more than may be
 * read by itself. Then the model is asked once, with no tools, for what was
 * found and done and what is left; and all but the latest of the work gives
 * way to its answer, and to the harness's record of the files.
 *
 * (Left to forgetting alone, such a conversation is over what it may be at
 * every turn, has one more answer cut at every turn — which is the
 * provider's cache of all of it lost at every turn — and leaves the model at
 * work with what its latest two tools said and nothing else whole.)
 */
const SUMMING = `You sum up the work a model has done so far on a codebase, from the record of it, for the same model to go on from. You do not go on with the work and you call no tools: you answer with the summary, and with nothing else.`;
const TO_SUM_UP = `The above is the record of the work so far. Whoever goes on with it will have the task, your summary, a list of the files that are not as they were, and the latest step or two — and nothing else of the above. Sum it up for them, under these three heads:

## Done
What was found, and what was changed: file by file, and why.

## Left to do
What remains of the task, in the order to do it — and what was being done when this was written.

## To know
What it cost effort to learn: how to build and how to run the tests, and how long that takes; what fails for reasons that are none of the task's; paths, names and messages, exactly.

Be exact and brief, and leave out what is of no use for going on.`;
/** How much of what may be read the latest of the work may be, kept as it is; and how much of one call or one answer goes into the record that is summed up. */
const LATEST = 0.25, OF_EACH = 2000;
/** What the work was summed up as, the last time it was. */
let summary: string | undefined;
const cutTo = (text: string, most: number) => (text.length > most ? `${text.slice(0, most)} [… ${text.length - most} characters more]` : text);
const wordsOf = (content: Extract<ModelMessage, { role: "user" }>["content"]) =>
  (typeof content === "string" ? content : content.map((part) => (part.type === "text" ? part.text : "[an image]")).join(""));
/** Messages as a record to be read: what was said, what was called and what came back. */
const written = (said: ModelMessage[]) => said.flatMap((message) => {
  if (message.role === "user") return [`[Told]: ${wordsOf(message.content)}`];
  if (message.role === "toolResult") return [`[${message.toolName} said${message.isError ? ", failing" : ""}]: ${cutTo(wordsOf(message.content), OF_EACH)}`];
  return message.content.flatMap((part) => (part.type === "text" && part.text.trim() ? [`[Model]: ${part.text}`]
    : part.type === "toolCall" ? [`[Model called]: ${part.name}(${cutTo(JSON.stringify(part.arguments), OF_EACH)})`] : []));
}).join("\n\n");
/** What the conversation begins with: the task — and, once the work has been summed up, that and the record of the files. */
const opening = async (): Promise<ModelMessage> => ({
  role: "user",
  content: summary === undefined ? task
    : `${task}\n\n[You have been at this task for a while, in this same run. The conversation grew too long to be carried whole, so what came before the latest of it was summed up — by you yourself, a moment ago: what follows is your own account of your own work, and no one else's notes. Go on from there.]\n\n${summary}\n\n${await record()}`,
});
/** How many tokens some messages come to, and a request that has them for its conversation: going by what the model's last request came to. */
const tokens = (said: ModelMessage[]) => Math.round(JSON.stringify(said).length / perToken);
const whole = (conversation: ModelMessage[]) => Math.round((FIXED + JSON.stringify(conversation).length) / perToken);
async function sumUp(): Promise<void> {
  // The latest of the work is kept as it is: whole turns — a reply of the model's, and what was said to it —
  // from the end, as many as come to LATEST of what may be read; the last, whatever it comes to.
  const turns = messages.map((message, at) => (message.role === "assistant" ? at : -1)).filter((at) => at > 0);
  let from = turns.at(-1) ?? messages.length;
  for (const at of turns.slice(0, -1).reverse()) {
    if (tokens(messages.slice(at)) > LATEST * FORGET_AT) break;
    from = at;
  }
  const before = messages.slice(1, from), latest = messages.slice(from);
  // Where there is nothing before it, or it is too much by itself, no summing-up will do: said now, and not at every turn from here on.
  const least = whole([{ role: "user", content: task }, ...latest]);
  if (before.length === 0 || least > FORGET_AT) await ctx.fail(`The conversation cannot be kept within ${FORGET_AT} tokens: the task and the latest of the work alone come to some ${least}.`);
  const soFar = [`[The task]: ${task}`, ...(summary === undefined ? [] : [`[Summed up before]: ${summary}`]), written(before)].join("\n\n");
  for (let tries = 1; ; tries += 1) {
    const reply = await agent.complete({ system: SUMMING, messages: [{ role: "user", content: `${soFar}\n\n---\n\n${TO_SUM_UP}` }], ...MODEL });
    const said = reply.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("").trim();
    if (reply.stopReason !== "error" && said) { summary = said; break; }
    if (tries >= TRIES) await ctx.fail(`The conversation outgrew what may be read, and could not be summed up: ${reply.stopReason === "error" ? reply.errorMessage : "the model answered with nothing"}`);
    await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** tries));
  }
  const goesOn = [await opening(), ...latest];
  // (A summing-up that is itself too long would be made again at every turn: that is said, too.)
  if (whole(goesOn) > FORGET_AT) await ctx.fail(`The conversation cannot be kept within ${FORGET_AT} tokens: summed up, with the latest of the work, it still comes to some ${whole(goesOn)}.`);
  messages.splice(0, messages.length, ...goesOn);
}

/**
 * Make the conversation shorter by so many characters: by forgetting, where
 * what can be forgotten comes to that; by summing up, where it does not.
 * Nothing is forgotten that does not bring the conversation back.
 */
async function shorten(characters: number): Promise<void> {
  const can = forgettable().reduce((sum, answer) => sum + answer.content.length - stubOf(answer.content).length, 0);
  if (can >= characters) { await forget(characters); forgotten += 1; } else { await sumUp(); summed += 1; }
}

let architectureContext = "", visibleContext = "";
const fullSrcPreloaded = compactSrcContents.size > 0 && compactSrcContents.size === srcFiles.length && totalCompactSrcChars <= PRELOAD_SRC_CHAR_CAP;

/**
 * $0 deterministic static risk-hint scanner over src/ (harvested from Trial 31 zero-hint evolution):
 * flags structural code patterns that frequently harbor silent, documented-but-untested defects
 * (falsy `||` coercion on numeric/string values, comparators without full tie-breaks, shallow copies
 * in snapshot/restore/clone paths, nested scans on hot paths, swallowed errors, and epoch/version fences).
 */
function riskHints(
  maxChars = 3_600,
  textOverrides?: ReadonlyMap<string, string>,
): { text: string; totalSites: number } {
  const LOOP = /\b(?:for|while)\s*\(|\.(?:forEach|map|reduce|filter|some|every|flatMap)\s*\(/;
  const SCAN = /\.(?:indexOf|lastIndexOf|includes|find|findIndex|findLast|filter|some|every|sort|reduce|splice|slice)\s*\(|Object\.(?:keys|values|entries)\s*\(|\[\s*\.\.\.|Math\.(?:min|max)\s*\(\s*\.\.\.|Array\.from\s*\(/;
  const COPYCTX = /snapshot|savepoint|rollback|restore|clone|checkpoint|copy|fork|undo|revert/i;
  const FENCE = /\b(?:epoch|generation|schemaVersion|version|fence|term)\b/i;
  const cats: Array<[string, string[]]> = [
    ["falsy/default coercion (0, '', negative or NaN values swallowed by `||` / `!x`; prefer `??` / explicit undefined checks)", []],
    ["comparator without full tie-break (equal keys, negative numbers, stable/deterministic order)", []],
    ["shallow copy in snapshot/restore/clone path (nested objects/Maps/arrays may stay aliased; counters/epochs may not be restored)", []],
    ["scan/copy inside a loop or hot path (possible O(N) or O(N^2) vs documented complexity)", []],
    ["swallowed error / partial mutation before a possible throw (atomicity & rollback on failure)", []],
    ["version/epoch/generation fence sites (check every producer and reader applies the fence)", []],
  ];
  const perFileCat = 3;
  let totalSites = 0;
  const candidatePaths = new Set<string>([
    ...parsedMods.keys(),
    ...compactSrcContents.keys(),
    ...(textOverrides?.keys() ?? []),
  ]);
  for (const path of [...candidatePaths].sort()) {
    if (!path.startsWith("src/")) continue;
    const srcText = textOverrides?.get(path) ?? parsedMods.get(path)?.text ?? compactSrcContents.get(path);
    if (!srcText) continue;
    const lines = srcText.split("\n");
    const counts = cats.map(() => 0);
    const loopDepths: number[] = [];
    let depth = 0, copyUntil = -1;
    const add = (c: number, i: number, raw: string) => {
      totalSites += 1;
      if (counts[c] >= perFileCat) return;
      counts[c] += 1;
      cats[c][1].push(`${path}:${i + 1}: ${raw.trim().slice(0, 110)}`);
    };
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      const t = raw.trim();
      const code = t.replace(/\/\/.*$/, "");
      if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*") || t === "") continue;
      while (loopDepths.length > 0 && depth < loopDepths[loopDepths.length - 1]) loopDepths.pop();
      const inLoop = loopDepths.length > 0;
      if (
        /(?:^|[^|])\|\|\s*(?:-?\d|\[\]|\{\}|""|''|fallback\w*|default\w*|def\b)/i.test(code) ||
        /(?:return|=|\()\s*[\w$.]*\b(?:val|value|weight|score|delta|offset|limit|count|amount|qty|size|index|idx|seq|price|ts|time|epoch|version|priority|rank|bonus)\b\s*\|\|\s*[\w$.]+/i.test(code) ||
        (/\b(?:if|while)\s*\(\s*!\s*[\w$.]+\s*\)/.test(code) &&
          !/\b(?:Map|Set)\b/.test(code) &&
          /\b(?:id|count|n|num|value|amount|qty|size|index|idx|seq|offset|limit|price|ts|time|epoch|version|priority|rank|score|delta|weight)\b/i.test(code))
      ) {
        add(0, i, raw);
      }
      if (/\.sort\s*\(/.test(code) && /=>/.test(code) && !/\|\||\?|localeCompare|\bcompare\w*\(|\)\s*=>\s*\{/.test(code)) add(1, i, raw);
      if (/\.sort\s*\(\s*\)/.test(code)) add(1, i, raw);
      if (COPYCTX.test(code) && /(?:function\b|=>\s*\{?\s*$|^\s*(?:async\s+)?[\w$]+\s*\([^)]*\)\s*\{|\bconst\s+[\w$]+\s*=)/.test(code)) copyUntil = i + 8;
      if (
        i <= copyUntil &&
        /\{\s*\.\.\.[\w$.]+|Object\.assign\s*\(\s*\{\}|\.slice\s*\(\s*\)|\[\s*\.\.\.[\w$.]+\s*\]|new\s+(?:Map|Set)\s*\(\s*[\w$.]+\s*\)|\.entries\s*\(\)\s*\)/.test(code) &&
        !/structuredClone|JSON\.parse/.test(code)
      ) {
        add(2, i, raw);
      }
      if ((inLoop && SCAN.test(code) && !LOOP.test(code.replace(SCAN, ""))) || (inLoop && LOOP.test(code) && SCAN.test(code))) add(3, i, raw);
      else if (/Math\.(?:min|max)\s*\(\s*\.\.\./.test(code)) add(3, i, raw);
      if (/catch\s*(?:\([^)]*\))?\s*\{\s*(?:\}|\/\/|return\b[^;]*;?\s*\})/.test(code)) add(4, i, raw);
      if (FENCE.test(code) && /(?:===|!==|==|!=|<|>|\+\+|\+=|=\s)/.test(code) && !/^\s*(?:import|export\s+\{)/.test(code)) add(5, i, raw);
      for (const ch of code) {
        if (ch === "{") depth += 1;
        else if (ch === "}") depth -= 1;
      }
      if (LOOP.test(code) && /[{(]\s*$|=>\s*$|\(\s*$/.test(code)) loopDepths.push(depth);
      else if (LOOP.test(code) && /\{/.test(code) && !/\}\s*\)?;?\s*$/.test(code)) loopDepths.push(depth);
    }
  }
  const out: string[] = [];
  let used = 0;
  for (const [title, items] of cats) {
    if (items.length === 0) continue;
    const head = `- ${title}:`;
    const budgetLeft = maxChars - used - head.length;
    if (budgetLeft < 120) break;
    const keep: string[] = [];
    let n = 0;
    for (const it of items.slice(0, 7)) {
      if (n + it.length + 6 > budgetLeft) break;
      keep.push(`    ${it}`);
      n += it.length + 5;
    }
    if (keep.length === 0) continue;
    out.push(`${head}\n${keep.join("\n")}`);
    used += head.length + n;
  }
  return { text: out.length === 0 ? "" : out.join("\n"), totalSites };
}

/**
 * $0 deterministic guarantee ledger (harvested from Trial 32 zero-hint evolution):
 * maps each mandatory/invariant clause of ARCHITECTURE.md / README.md to its likely owning `src/` modules
 * via IDF-weighted camelCase/snake_case sub-word overlap across both `parsedMods` and `compactSrcContents`.
 */
function guaranteeLedger(
  docText: string,
  liveText?: ReadonlyMap<string, string>,
  maxChars = 4_600,
): { text: string; rankedOwners: string[]; entries: Array<{ clause: string; owners: string[] }> } {
  if (!docText) return { text: "", rankedOwners: [], entries: [] };
  const subWords = (s: string): string[] => {
    const out: string[] = [];
    for (const id of s.match(/[A-Za-z_$][\w$]{2,}/g) ?? []) {
      for (const w of id.replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[\s_$]+/)) {
        const lw = w.toLowerCase();
        if (lw.length >= 4) out.push(lw.length > 6 ? lw.slice(0, 6) : lw.replace(/(?:ing|ed|es|s)$/, ""));
      }
    }
    return out;
  };
  const allCandidatePaths = [...new Set([
    ...parsedMods.keys(),
    ...compactSrcContents.keys(),
    ...(liveText ? [...liveText.keys()] : []),
  ])].filter((p) => p.startsWith("src/") && !isPureBarrelMod(p)).sort();
  if (allCandidatePaths.length === 0) return { text: "", rankedOwners: [], entries: [] };

  const sets = new Map<string, Set<string>>();
  const df = new Map<string, number>();
  for (const f of allCandidatePaths) {
    const raw = liveText?.get(f) ?? parsedMods.get(f)?.text ?? compactSrcContents.get(f);
    if (!raw) continue;
    const set = new Set(subWords(raw));
    sets.set(f, set);
    for (const w of set) df.set(w, (df.get(w) ?? 0) + 1);
  }
  const files = [...sets.keys()];
  if (files.length === 0) return { text: "", rankedOwners: [], entries: [] };
  const N = files.length;
  const maxDf = Math.max(3, Math.ceil(N * 0.25));
  const GUAR = /\b(?:must|never|always|exactly|only|at most|at least|should|invariant|guarantee|stable|monotonic|atomic|O\(|unique|ordered|sorted|restore|rollback|reject|throw|epoch|every|each|no more|without)\b/i;

  const lines = docText.split("\n");
  const outLines: string[] = [];
  const entries: Array<{ clause: string; owners: string[] }> = [];
  const ownerWeights = new Map<string, number>();
  let used = 0, heading = "";

  for (const raw of lines) {
    const line = raw.trim();
    if (/^#{1,6}\s/.test(line)) {
      heading = line.replace(/^#+\s*/, "");
      continue;
    }
    const bullet = /^(?:[-*]|\d+[.)])\s+\S/.test(line);
    if (line.length < 20 || !(bullet || GUAR.test(line))) continue;
    const words = new Set(subWords(`${line} ${bullet ? heading : ""}`));
    const scored: Array<[number, string]> = [];
    for (const f of files) {
      const base = f.split("/").pop()!;
      let sc = line.includes(f) || line.includes(base) ? 8 : 0;
      const fSet = sets.get(f)!;
      for (const w of words) {
        if (!fSet.has(w)) continue;
        const d = df.get(w) ?? N;
        if (d <= maxDf) sc += Math.log((N + 1) / d);
      }
      if (sc >= 2.8) scored.push([sc, f]);
    }
    if (scored.length === 0) continue;
    scored.sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1]));
    const owners = scored.slice(0, 3).map(([, f]) => f);
    const clause = line.replace(/\s+/g, " ").slice(0, 150);
    const entryLine = `G${outLines.length + 1}. ${clause} -> ${owners.join(", ")}`;
    if (used + entryLine.length + 1 > maxChars) break;
    outLines.push(entryLine);
    entries.push({ clause, owners });
    owners.forEach((f, idx) => ownerWeights.set(f, (ownerWeights.get(f) ?? 0) + (3 - idx)));
    used += entryLine.length + 1;
    if (outLines.length >= 40) break;
  }

  if (outLines.length === 0) return { text: "", rankedOwners: [], entries: [] };
  const rankedOwners = [...ownerWeights.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([f]) => f);
  const text =
    `[$0 guarantee ledger — documented guarantees mapped to likely owner modules]\n` +
    `${outLines.join("\n")}\n` +
    `Audit every ledger guarantee against its owner modules (visible tests typically exercise only 1-2 clauses while silent defects live in coupled owners: comparator tie-breaks, falsy 0/empty handling, derived index sync on update/delete, deep clone on snapshot/restore, epoch/version fences, and hot-path rescan bounds).`;
  return { text, rankedOwners, entries };
}

async function buildInitialTurnContent(): Promise<string> {
  if (!ADAPTIVE || codebase !== workspace || !began.has("package.json")) return task;
  const sections: string[] = [task];
  const allPaths = [...began.keys()].sort();
  if (allPaths.length <= 120) {
    sections.push(`[Workspace files (${allPaths.length})]\n${allPaths.join("\n")}`);
  } else {
    const dirCounts = new Map<string, number>();
    for (const p of allPaths) {
      const top = p.includes("/") ? p.split("/").slice(0, 2).join("/") : "(root)";
      dirCounts.set(top, (dirCounts.get(top) ?? 0) + 1);
    }
    const summaryLines = [...dirCounts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([d, n]) => `  ${d}: ${n} file(s)`);
    sections.push(`[Workspace overview (${allPaths.length} files, ${srcFiles.length} src/ modules)]\n${summaryLines.join("\n")}`);
  }
  let archDocText = "";
  for (const docName of ["ARCHITECTURE.md", "README.md"]) {
    if (began.has(docName)) {
      try {
        const docText = await codebase.read(docName);
        archDocText = docText;
        seenSrc.add(docName);
        architectureContext = `[${docName}]\n${cutTo(docText, 14_000)}`;
        sections.push(`[${docName}]\n${cutTo(docText, 12_000)}`);
        break;
      } catch { /* unreadable doc */ }
    }
  }
  let initialTestOutput = "";
  if (verifyCommand !== undefined) {
    const ran = await codebase.shell(verifyCommand, { timeout: 30_000 });
    verificationPassed = !ran.timedOut && ran.exitCode === 0;
    initialTestOutput = shown(ran);
    verificationText = `[Configured suite: ${verifyCommand} — ${ran.timedOut ? "timed out" : verificationPassed ? "passed" : "failed"}]\n${cutTo(initialTestOutput, 3_500)}`;
    verifiedSnapshot = began;
    if (verificationPassed) lastPassVerifySeq = ++opSeq;
    sections.push(`[Initial \`${verifyCommand}\` ($0 pre-check)]\n${cutTo(initialTestOutput, 3_500)}`);
  }
  let visibleTestText = "";
  const testFiles = allPaths.filter((p) => /^(?:test|tests)\/.*\.(?:test|spec)\.(?:[cm]?js|[cm]?ts)$/.test(p)).slice(0, 3);
  if (testFiles.length > 0) {
    const testChunks: string[] = [];
    let testBytes = 0;
    for (const tf of testFiles) {
      try {
        const text = await codebase.read(tf);
        if (testBytes + text.length > 12_000) break;
        seenSrc.add(tf);
        testChunks.push(`===== ${tf}\n${text}`);
        testBytes += text.length;
      } catch { /* skip */ }
    }
    if (testChunks.length > 0) {
      visibleTestText = testChunks.join("\n\n");
      visibleContext = `[Visible tests]\n${visibleTestText}`;
      sections.push(visibleContext);
    }
  }
  if (parsedMods.size > 0 || compactSrcContents.size > 0) {
    linkedSrcFiles = rankActiveBarrelSlice(`${task}\n${initialTestOutput}\n${visibleTestText}`, archDocText);
  }
  // Size-guarded src/ preload: preload full src/ when compact (<= 40 files and <= 48,000 chars total);
  // on larger barrel-routed codebases, inject the $0 barrel-resolved active dependency map + top directory-diverse active modules.
  if (fullSrcPreloaded) {
    const chunks: string[] = [];
    for (const [p, text] of compactSrcContents) {
      seenSrc.add(p);
      chunks.push(`===== ${p}\n${text}`);
    }
    sections.push(`[Preloaded src/ modules (${compactSrcContents.size} files, ${totalCompactSrcChars} chars)]\n${chunks.join("\n\n")}`);
  } else if (srcFiles.length > 0 && linkedSrcFiles.length > 0) {
    const mapLines: string[] = [];
    let mapChars = 0;
    for (const f of linkedSrcFiles) {
      const mod = parsedMods.get(f);
      if (!mod) continue;
      const exps = [...mod.exports, ...mod.aliases.keys()].slice(0, 10).join(", ");
      const deps = [...(srcNeighbors.get(f) ?? [])].filter((d) => linkedSrcFiles.includes(d)).slice(0, 6);
      const line = `  ${f}${exps ? `: ${exps}` : ""}${deps.length > 0 ? ` <-> ${deps.join(", ")}` : ""}`;
      if (mapChars + line.length + 1 > 5_500) break;
      mapLines.push(line);
      mapChars += line.length + 1;
    }
    sections.push(`[Active barrel-resolved module slice (${linkedSrcFiles.length}/${srcFiles.length} linked src/ modules; unimported barrel siblings filtered out)]\n${mapLines.join("\n")}`);
    const usedDirs = new Set<string>();
    const firstPass: string[] = [];
    const secondPass: string[] = [];
    for (const f of linkedSrcFiles) {
      const d = f.slice(0, Math.max(0, f.lastIndexOf("/")));
      if (!usedDirs.has(d)) {
        usedDirs.add(d);
        firstPass.push(f);
      } else {
        secondPass.push(f);
      }
    }
    const snippets: string[] = [];
    let snippetChars = 0;
    for (const f of [...firstPass, ...secondPass]) {
      if (snippets.length >= 10) break;
      const mod = parsedMods.get(f);
      if (!mod || mod.text === "" || mod.text.length > 5_500 || snippetChars + mod.text.length + 40 > 15_000) continue;
      seenSrc.add(f);
      snippets.push(`===== ${f}\n${mod.text}`);
      snippetChars += mod.text.length + 40;
    }
    if (snippets.length > 0) {
      sections.push(`[Preloaded barrel-linked core modules (${snippets.length} files, ${snippetChars} chars — use batched read_many on remaining active slice modules above)]\n${snippets.join("\n\n")}`);
    }
  } else if (srcFiles.length > 0) {
    sections.push(`[Large codebase notice: src/ has ${srcFiles.length} modules — full source preload skipped to preserve context and token budget. Use \`search\` and batched \`read_many\` (or helper programs) to inspect only the relevant call-graph slice and interacting modules.]`);
  }
  if (archDocText && (parsedMods.size > 0 || compactSrcContents.size > 0)) {
    try {
      const ledger = guaranteeLedger(archDocText);
      if (ledger.text) sections.push(ledger.text);
    } catch { /* ignore ledger error */ }
  }
  if (parsedMods.size > 0 || compactSrcContents.size > 0) {
    try {
      const hints = riskHints(3_600).text;
      if (hints) {
        sections.push(
          `[$0 static risk hints — heuristic leads, not verdicts; verify against specification]\n` +
          `Visible tests often expose only 1-2 surface symptoms while 2-4 independent silent defects remain across coupled modules (state transitions, rollback/restore deep cloning, tie-break & negative ordering, 0/empty falsy coercion, derived index sync, epoch/version fences, and complexity bounds). Audit each specification invariant against its owning module and check these sites:\n${hints}`,
        );
      }
    } catch { /* ignore heuristic scan error */ }
  }
  return sections.join("\n\n");
}

const isPureBarrelMod = (p: string): boolean => {
  const mod = parsedMods.get(p);
  if (!mod) return false;
  return mod.exports.size === 0 && (mod.stars.length > 0 || mod.aliases.size > 0);
};

async function buildPatchedReviewContent(directive: string): Promise<string> {
  const cur = await sums();
  const { changed, made, gone } = await done(cur);
  await verifySnapshot(cur);
  const touched = [...changed, ...made, ...gone];
  const edits = new Set(touched);
  const eligible = (p: string) => cur.has(p) && /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/.test(p) && (edits.has(p) || !isPureBarrelMod(p));
  const neighbors = new Set(touched.flatMap((p) => [...(srcNeighbors.get(p) ?? [])]).filter((p) => !edits.has(p)));
  const active = [...new Set([...linkedSrcFiles, ...srcFiles])].filter((p) => eligible(p) && !edits.has(p));
  // Select a representative untouched owner module for each documented invariant section so disconnected cross-layer invariants are surfaced cleanly.
  const owners = new Set<string>();
  for (const section of architectureContext.split(/\n(?=\s*#{1,6}\s|\s*[-*]\s)/).slice(0, 100)) {
    const words = new Set(section.match(/[\w$]{4,}/g) ?? []);
    const cited = active.filter(
      (p) => section.includes(p) || [...(parsedMods.get(p)?.exports ?? [])].some((n) => n !== "default" && words.has(n)),
    );
    const owner = cited.find((p) => !owners.has(p));
    if (owner) owners.add(owner);
  }
  const residual = [...new Set([...owners, ...neighbors, ...active])].filter(eligible);
  const snippets: string[] = [];
  const included = new Set<string>();
  async function takeSnippets(paths: string[], budget: number, label: string): Promise<number> {
    for (const p of paths.slice(0, 80)) {
      if (included.has(p)) continue;
      const text = cur.get(p) === began.get(p)
        ? (parsedMods.get(p)?.text ?? await codebase.read(p).catch(() => undefined))
        : await codebase.read(p).catch(() => undefined);
      if (text === undefined || text.length > 12_000) continue;
      const chunk = `===== ${p} [${label}]\n${text}`;
      if (chunk.length + 2 > budget) continue;
      budget -= chunk.length + 2;
      snippets.push(chunk);
      included.add(p);
      seenSrc.add(p);
      if (budget < 200) break;
    }
    return budget;
  }
  const draft = touched.filter(eligible);
  const liveOverrides = new Map<string, string>();
  for (const p of draft) {
    const liveText = await codebase.read(p).catch(() => undefined);
    if (liveText !== undefined) liveOverrides.set(p, liveText);
  }
  let residualHints = "";
  if (parsedMods.size > 0 || compactSrcContents.size > 0 || liveOverrides.size > 0) {
    try { residualHints = riskHints(2_800, liveOverrides).text; } catch { residualHints = ""; }
  }
  const rawArchText = architectureContext.replace(/^\[[^\]]*\]\n/, "");
  let ledgerInfo: ReturnType<typeof guaranteeLedger> = { text: "", rankedOwners: [], entries: [] };
  if (rawArchText) {
    try { ledgerInfo = guaranteeLedger(rawArchText, liveOverrides, 4_200); } catch { /* ignore */ }
  }
  // Extract files flagged in residualHints so untouched static-risk owners are prioritized alongside guarantee owners.
  const riskFlagged = [...new Set((residualHints.match(/\bsrc\/[\w./-]+\.(?:[cm]?js|[cm]?ts|jsx|tsx)\b/g) ?? []))].filter(
    (p) => eligible(p) && !edits.has(p),
  );
  // Group untouched priority owners in subsystem order (`src/s1_...` .. `src/s6_...`) so orthogonal partitions cover disjoint subsystems/owners cleanly.
  const untouchedPriority = [...new Set([...ledgerInfo.rankedOwners, ...riskFlagged, ...owners, ...neighbors])]
    .filter((p) => eligible(p) && !edits.has(p))
    .sort((a, b) => a.localeCompare(b));

  let assignedOwners: string[] = [];
  let partitionNotice = "";
  let orderedResidual = [...new Set([...untouchedPriority, ...residual])].filter(eligible);
  if (PARTITION_COUNT >= 2 && untouchedPriority.length >= 2) {
    // Contiguous subsystem-aligned block split (`Slice k of K`) so coupled files inside the same subsystem directory stay together in one branch while branches stay 100% file-disjoint!
    const totalP = untouchedPriority.length;
    const startIdx = Math.floor((PARTITION_INDEX * totalP) / PARTITION_COUNT);
    const endIdx = Math.max(startIdx + 1, Math.floor(((PARTITION_INDEX + 1) * totalP) / PARTITION_COUNT));
    assignedOwners = untouchedPriority.slice(startIdx, Math.min(totalP, endIdx));
    const assignedSet = new Set(assignedOwners);
    const otherUntouched = orderedResidual.filter((p) => !assignedSet.has(p));
    orderedResidual = [...assignedOwners, ...otherUntouched];
    const assignedClauses = ledgerInfo.entries
      .filter((e) => e.owners.some((o) => assignedSet.has(o)))
      .slice(0, 14)
      .map((e, i) => `  P${i + 1}. ${e.clause} -> ${e.owners.filter((o) => assignedSet.has(o)).join(", ")}`);
    partitionNotice =
      `[Assigned orthogonal guarantee-owner partition ${PARTITION_INDEX + 1}/${PARTITION_COUNT} — preloaded below for immediate Turn-1 audit & fix]\n` +
      `Primary assigned untouched owner modules (${assignedOwners.length}): ${assignedOwners.join(", ")}\n` +
      (assignedClauses.length > 0 ? `Assigned specification guarantees:\n${assignedClauses.join("\n")}\n` : "") +
      `Focus your audit and edits on your assigned untouched owner modules above (and their direct helpers) while keeping working draft edits intact so sibling partition branches can be composed cleanly at $0; if your assigned modules already satisfy every guarantee, check remaining risk sites before calling \`finish\`.`;
  }

  const spare = await takeSnippets(draft, 18_000, "draft edit");
  const assignedSetForLabel = new Set(assignedOwners);
  if (assignedOwners.length > 0) {
    const remAfterAssigned = await takeSnippets(assignedOwners, 22_000 + Math.floor(spare * 0.6), "assigned partition owner");
    await takeSnippets(orderedResidual.filter((p) => !assignedSetForLabel.has(p)), 10_000 + Math.ceil(spare * 0.4) + remAfterAssigned, "unchanged");
  } else {
    await takeSnippets(orderedResidual, 32_000 + spare, "unchanged");
  }

  let importCheatSheet = "";
  if (FALSIFY_FIRST) {
    const sheetLines: string[] = [];
    for (const tf of testGraphFiles.slice(0, 3)) {
      const raw = parsedMods.get(tf)?.text ?? await codebase.read(tf).catch(() => "");
      if (!raw) continue;
      const imps = raw
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => /^import\b/.test(l))
        .map((l) => l.replace(/from\s+(['"])\.\.\/src\//g, "from $1./src/"))
        .slice(0, 12);
      if (imps.length > 0) sheetLines.push(`// From ${tf} (repo-root specifiers for run_spec_probes):\n${imps.join("\n")}`);
    }
    const topBarrels = [...began.keys()]
      .filter((p) => /^src\/(?:index\.js|s\d+[^/]*\/index\.js)$/.test(p))
      .sort()
      .slice(0, 8);
    for (const bp of topBarrels) {
      const bText = parsedMods.get(bp)?.text ?? "";
      if (!bText) continue;
      const oneLine = bText.split("\n").map((l) => l.trim()).filter((l) => /^export\b/.test(l)).slice(0, 4).join(" ; ");
      if (oneLine) sheetLines.push(`// ${bp}: ${oneLine.slice(0, 220)}`);
    }
    if (sheetLines.length > 0) {
      importCheatSheet = `[Repo-root ESM import cheat-sheet for \`run_spec_probes\`]\n${sheetLines.join("\n").slice(0, 2_400)}`;
    }
  }

  const workflowInstruction = FALSIFY_FIRST
    ? "Falsify-Before-Patch workflow (mandatory):\n" +
      "1. On Turn 1, call `run_spec_probes` ONCE with a consolidated standalone ESM script (`import ... from \"./src/...\"`) testing EVERY documented guarantee in ARCHITECTURE.md — including edge cases in ALREADY draft-edited modules as well as untouched guarantee-owner modules! Wrap each independent invariant check in `try { ... } catch (e) { failures.push(\"G_i: \" + e.message); }` and `if (failures.length) { console.error(failures.join(\"\\n\")); process.exit(1); }` so ALL silent defects surface in a single probe execution (test multi-step state transitions, savepoint/rollback deep-cloning, update/delete derived-index sync, negative/0/tie-break ordering, epoch/version fences, and large-N hot-path complexity).\n" +
      "2. If `run_spec_probes` exits 0 (all genuine specification guarantees hold) and the test suite is green, call `finish` IMMEDIATELY without making speculative edits.\n" +
      "3. If `run_spec_probes` reproduces 1+ concrete specification failures, batch all root-cause `edit`s across `src/` (plus `read_many` only if an unpreloaded helper is implicated) in Turn 2, then call `finish` (which automatically re-runs both `npm test` and your spec probe script at $0)."
    : "Check what the visible examples omit: tie each suspected defect to a specific documented guarantee and trace one failing sequence end-to-end (including repeated operations, rollback/restore, negative/boundary values, downstream readers, and nested callee complexity on hot paths). Apply concrete supported fixes directly (you already have preloaded source above, so you can batch `edit` + `read_many` immediately without wasting turns), verify tests pass, and call `finish`.";

  return [
    task,
    `[Forked trajectory directive]: ${directive}`,
    ...(partitionNotice ? [partitionNotice] : []),
    ...(importCheatSheet ? [importCheatSheet] : []),
    architectureContext,
    visibleContext,
    verificationText,
    `[Draft already applied] changed: ${changed.join(", ") || "none"}; added: ${made.join(", ") || "none"}; deleted: ${gone.join(", ") || "none"}`,
    ...(ledgerInfo.text ? [ledgerInfo.text] : []),
    ...(residualHints ? [`[Residual $0 static risk sites on patched tree — inspect untouched coupled modules & draft edits]\n${residualHints}`] : []),
    workflowInstruction,
    `[Remaining active modules not preloaded; read only as needed] ${[...draft, ...orderedResidual].filter((p) => !included.has(p)).slice(0, 35).join(", ") || "none"}`,
    `[Current source]\n${snippets.join("\n\n")}`,
  ].filter(Boolean).join("\n\n");
}

const messages: ModelMessage[] = [{ role: "user", content: await buildInitialTurnContent() }];
// (`FIXED`: how many characters every request has beside its conversation — what the model is told to be, and its
// tools; `sent`: how many a request was in all when the model was last asked; `perToken`: how many of them a token
// of the model's came to then — four, until it has said.)
const FIXED = system.length + JSON.stringify(mine).length;
const isBudgetSpentError = (err: unknown): boolean =>
  /The budget is spent:/i.test(err instanceof Error ? err.message : String(err));

const settleOrFailOnBudgetSpent = async (err: unknown): Promise<boolean> => {
  const msg = (err instanceof Error ? err.message : String(err)).replace(/^trama runtime error:\s*Error:\s*/i, "");
  if (ADAPTIVE) {
    const cur = await done();
    if (cur.changed.length + cur.made.length + cur.gone.length > 0) {
      finished = `Model budget reached (${msg}); settling current workspace modifications.`;
      return true;
    }
  }
  await ctx.fail(msg);
  return true;
};

let failures = 0, forgotten = 0, summed = 0, sent = 0, perToken = 4, branchNoteSent = false;
try {
while (finished === undefined) {
  if (asked >= TURNS) {
    if (ADAPTIVE) {
      const cur = await done();
      if (cur.changed.length + cur.made.length + cur.gone.length > 0) {
        finished = `Turn limit (${TURNS}) reached after workspace modifications; settling current workspace changes.`;
        break;
      }
    }
    await ctx.fail(`The model was asked ${TURNS} times and did not say it was done.`);
  }
  asked += 1;
  if (BRANCH_NOTE !== undefined && !branchNoteSent && asked >= BRANCH_AT_TURN) {
    branchNoteSent = true;
    branchActivatedSeq = opSeq;
    if (FALSIFY_FIRST && !falsifyFirstActive) {
      falsifyFirstActive = true;
      if (!mine.some((t) => t.name === runSpecProbesTool.name)) {
        mine.splice(mine.length - 1, 0, runSpecProbesTool);
      }
    }
    if (REVIEW_PATCHED_TREE && ADAPTIVE && codebase === workspace && (!fullSrcPreloaded || PARTITION_COUNT >= 2 || FALSIFY_FIRST)) {
      const cleanPacket = await buildPatchedReviewContent(BRANCH_NOTE);
      messages.splice(0, messages.length, { role: "user", content: cleanPacket });
    } else {
      const noteText = `[Forked trajectory directive]: ${BRANCH_NOTE}`;
      const lastMsg = messages.at(-1);
      if (lastMsg && lastMsg.role === "toolResult" && typeof lastMsg.content === "string") {
        lastMsg.content += `\n\n${noteText}`;
      } else if (lastMsg && lastMsg.role === "user" && typeof lastMsg.content === "string") {
        lastMsg.content += `\n\n${noteText}`;
      } else {
        messages.push({ role: "user", content: noteText });
      }
    }
  }
  sent = FIXED + JSON.stringify(messages).length;
  let reply: Awaited<ReturnType<typeof agent.complete>>;
  try {
    reply = await agent.complete({ system, messages, tools: mine, ...MODEL });
  } catch (err) {
    if (isBudgetSpentError(err)) {
      await settleOrFailOnBudgetSpent(err);
      break;
    }
    throw err;
  }

  // The provider failed: asked again, a little later each time — and given up on where it goes on failing.
  if (reply.stopReason === "error") {
    failures += 1;
    if (failures >= TRIES) await ctx.fail(`The model could not be asked, ${TRIES} times in a row: ${reply.errorMessage}`);
    // (Too long for the model, by the provider's word for it — which does not say by how much: it is made shorter by half, and asked again.)
    if (/context|too long|too large|maximum.*tokens/i.test(reply.errorMessage ?? "")) { await shorten(sent / 2); continue; }
    // (A legitimate probe command or output — e.g. path-traversal test strings — can trip a provider's classifier:
    // Stage 1 scrubs the latest turn's tool arguments & toolResults in place; Stage 2 collapses the turn if still blocked.)
    if (/blocked|usage policy|content.?filter/i.test(reply.errorMessage ?? "")) {
      const marker = "[tool output redacted after provider filter block";
      const argMarker = "[redacted after provider filter block]";
      const lastAsst = messages.map((m, idx) => (m.role === "assistant" ? idx : -1)).filter((idx) => idx >= 0).at(-1);
      let changed = false;
      if (failures === 1 && lastAsst !== undefined) {
        const asst = messages[lastAsst];
        if (asst.role === "assistant") {
          for (const part of asst.content) {
            if (part.type === "text" && part.text && !part.text.includes(argMarker)) {
              part.text = argMarker;
              changed = true;
            } else if (part.type === "toolCall" && part.arguments && typeof part.arguments === "object") {
              for (const [k, v] of Object.entries(part.arguments as Record<string, unknown>)) {
                if (typeof v === "string" && v !== argMarker && (k === "command" || k === "content" || k === "find" || k === "replace" || v.length > 24)) {
                  (part.arguments as Record<string, unknown>)[k] = argMarker;
                  changed = true;
                }
              }
            }
          }
        }
        for (let i = lastAsst + 1; i < messages.length; i++) {
          const m = messages[i];
          if (m.role === "toolResult" && typeof m.content === "string" && !m.content.includes(marker)) {
            const exitMatch = /^exit code \d+/.exec(m.content);
            m.content = `${exitMatch ? `${exitMatch[0]}\n` : ""}${marker} (${m.content.length} chars).\n${await record()}]`;
            changed = true;
          }
        }
      }
      if (!changed && lastAsst !== undefined) {
        const exits = messages.slice(lastAsst + 1)
          .filter((m): m is Extract<ModelMessage, { role: "toolResult" }> => m.role === "toolResult")
          .map((m) => `${m.toolName}: ${/^exit code \d+/.exec(typeof m.content === "string" ? m.content : "")?.[0] ?? (m.isError ? "error" : "ok")}`);
        messages.splice(lastAsst);
        for (const m of messages) {
          if (m.role === "toolResult" && typeof m.content === "string" && !m.content.includes(marker)) {
            const exitMatch = /^exit code \d+/.exec(m.content);
            m.content = `${exitMatch ? `${exitMatch[0]}\n` : ""}${marker} (${m.content.length} chars).]`;
          }
        }
        const note = `[Your previous tool turn completed (${exits.join(", ") || "ran"}), and its raw text was omitted from conversation history because it triggered a provider content filter.\n${await record()}\nProceed without repeating raw exploit/traversal payloads.]`;
        const prev = messages.at(-1);
        if (prev && prev.role === "user" && typeof prev.content === "string") prev.content = `${prev.content}\n\n${note}`;
        else messages.push({ role: "user", content: note });
      }
      continue;
    }
    await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** failures));
    continue;
  }
  failures = 0;
  lastTurnTokens = reply.usage.input + reply.usage.output + reply.usage.cacheRead + reply.usage.cacheWrite;
  messages.push(reply);

  const calls = reply.content.filter((part): part is ToolCallPart => part.type === "toolCall");
  totalToolCalls += calls.length;
  if (calls.length === 0) {
    messages.push({ role: "user", content: reply.stopReason === "length"
      ? "Your reply was cut off at its limit. Go on, in smaller steps."
      : "Work with the tools; when the task is done, call finish." });
    continue;
  }
  for (const call of calls) {
    // (A reply cut off at its limit may have ended in the middle of a call: none of its calls is run.)
    const { said, failed } = reply.stopReason === "length"
      ? { said: "Your reply was cut off at its limit before this call was whole: it was not run. Make it again — in smaller pieces, if it was long.", failed: true }
      : await use(call);
    messages.push({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: said, isError: failed });
  }
  if (ADAPTIVE && finished === undefined) {
    if (verifyCommand !== undefined && calls.some((c) => c.name === "write" || c.name === "edit" || c.name === "checkpoint")) {
      const snapOut = await verifySnapshot(await sums());
      const last = messages.at(-1);
      if (snapOut && last && last.role === "toolResult" && typeof last.content === "string") {
        last.content += `\n\n${snapOut}`;
      }
    }
    const headroom = await adaptiveHeadroom();
    if (headroom.callsLeft >= 0 && headroom.callsLeft <= 4) {
      const last = messages.at(-1);
      const tokenNote = headroom.tokensLeft !== undefined ? `, ${headroom.tokensLeft} tokens remaining` : "";
      const costNote = headroom.costLeft !== undefined ? `, $${headroom.costLeft.toFixed(4)} remaining` : "";
      const closing = headroom.callsLeft <= 1
        ? " Apply any ready fixes in the next tool batch and call finish; do not spend your final call only reporting."
        : ` Wrap up edits and call finish (${AUDIT_WITH ? `${AUDIT_WITH} and ` : ""}test verification run automatically on finish).`;
      const notice = `\n\n[Harness notice: ~${Math.max(1, headroom.callsLeft)} effective turn${Math.max(1, headroom.callsLeft) === 1 ? "" : "s"} remaining across run & budget caps${tokenNote}${costNote}.${closing}]`;
      if (last && last.role === "toolResult" && typeof last.content === "string") last.content += notice;
    }
  }
  // The conversation has grown long: before the next request it is made shorter — by as much as brings what was
  // read back to ROOM of what it may be, going by the tokens that so many characters came to.
  const read = reply.usage.input + reply.usage.cacheRead + reply.usage.cacheWrite;
  if (read > 0) perToken = sent / read;
  if (finished === undefined && read > FORGET_AT) {
    try {
      await shorten((1 - (ROOM * FORGET_AT) / read) * sent);
    } catch (err) {
      if (isBudgetSpentError(err)) {
        await settleOrFailOnBudgetSpent(err);
        break;
      }
      throw err;
    }
  }
}

// What the model says it did — and what was done.
await ctx.done({
  summary: finished,
  asked,
  forgotten,
  summed,
  ...(lastSpecProbeScript !== "" && { specProbe: lastSpecProbeScript.slice(0, 24_000) }),
  files: await done(),
});
} finally {
  if (snapRoot) await codebase.shell(`rm -rf -- ${qShell(snapRoot)}`).catch(() => {});
}
}
