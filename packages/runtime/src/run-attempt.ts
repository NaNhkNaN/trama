// One program process, its IPC server and the lifetime of all work it starts.
import { spawn } from "child_process";
import { readFileSync, writeFileSync, openSync, closeSync } from "fs";
import { join, resolve } from "path";
import { createHash, randomBytes } from "crypto";
import type { OutsideAgent, ShellResult } from "./types.js";
import type { Beyond, Line, ProgramResult, ReplayAllResult, ReplayResult } from "./runner-types.js";
import { describeProject, describeProjects, type Held } from "./contract.js";
import type { Replay } from "./replay.js";
import { onAbort, rejectOnAbort } from "./abort.js";
import { uncappedStatus, type Meter } from "./budget.js";
import { LATEST_LOG_PATH, createContext } from "./context.js";
import { createAgent } from "./agent.js";
import { createTools } from "./tools.js";
import { createWorkspace, type WorkspaceWithAgents } from "./workspace.js";
import { guardPath } from "./path-guard.js";
import { createAllowance, superviseChild, type ChildExit } from "./child-process.js";
import { requireWatchdog, stopGroups, stopWithThisProcess } from "./stopping.js";
import { createIPCServer, listen, closeServer } from "./ipc-server.js";
import { RUNNER_FILE_VERSION } from "./bridge-client.js";
import type { Journal } from "./journal.js";
import { messageOf } from "./errors.js";
import { ensureProjectScaffold, loadState, saveState, tramaDir, withProjectsDir } from "./project.js";
import type { Backend } from "./runner-backend.js";
import { readHistory } from "./history.js";
import { summarizeJournalIn } from "./journal-view.js";
import { withTempDir } from "./staging.js";
import type { Making } from "./runner.js";
import type { ProjectMeta } from "./meta.js";

/**
 * tsx lets node run program.ts. Resolved through the module system, so any
 * install layout works. It is loaded into the program's own node process
 * rather than run as the `tsx` command, which puts a process of its own in
 * front of the program: one that kills the program some 60 ms after a SIGTERM
 * it has not acted on, and reports its death by signal as an exit code.
 */
const TSX_LOADER = import.meta.resolve("tsx");

// --- Single program execution ---

export interface RunOnceOptions {
  /** The project to run. It is also where the program's agent calls work. */
  projectDir: string;
  /** Optional scoped projects directory inherited by this run and everything it starts. */
  projectsDir?: string;
  /** The program that is started, from the project: program.ts — or, of a run of another version, that version's file. */
  entry?: string;
  /** What the run is held to, in the place of what the project's meta.json says it takes and gives: of a run of a version made under something else. */
  says?: Held;
  backend: Backend;
  timeout: number;
  argsOverride?: Record<string, unknown>;
  /** Frozen at admission for the original attempt and any repair attempts. */
  meta?: ProjectMeta;
  /**
   * The run is a validation: it only has to show that the program works, and
   * goes no further than the program's own work. The program is stopped
   *  - once it has called ctx.ready() and stayed up for readyGraceMs (a
   *    program that runs until it is stopped). It passes if it then shuts
   *    down properly: stopping cleanly is part of what such a program is for.
   *  - the moment it asks for another program to be run. That run is not
   *    started — what happens between programs is not what is being
   *    validated, and would be a real run with real effects — and the program
   *    has passed there and then. How it goes down, cut off in mid-flow, says
   *    nothing about it.
   */
  validating?: { readyGraceMs: number };
  /** Shared workspace directory. When set, the workspace.* API is enabled. */
  workspaceDir?: string;
  /** How many runs deep this one is: 0 for a run nobody's program asked for. */
  depth: number;
  /** Shown in front of each line of the program's output. */
  label?: string;
  /** Variables the run was started with, over the runner's own (see RunOptions). */
  env?: Record<string, string>;
  /** The agents from outside its program may name (the configuration's: see TramaConfig). */
  agents?: Record<string, OutsideAgent>;
  /** The count of what the run uses of a model: what the runs it asks for use is counted there too. */
  meter?: Meter;
  /** How a project is made or changed where the run's program asks for that (see Making). Without it, nothing is. */
  making?: Making;
  /** Explicit `ctx.making` capability flag seen by the program (e.g. preserving recorded `ctx.making` during dry-run replay while keeping live `making` disabled). */
  makingCapable?: boolean;
  /** What no making of the run's reaches (see Beyond). */
  beyond?: Beyond;
  /** The run's own project, and those of the runs it is part of (see Line). */
  line?: Line;
  /** Stops the run. */
  signal?: AbortSignal;
  /** Where the run is written down. One journal covers every attempt of a run. */
  journal: Journal;
  /** Which attempt of the run this is: 0 for the program as it was, 1 and up for fixes. */
  attempt?: number;
  /** Optional explicit initial state (used when forking from a recorded run's starting state without overwriting state.json first). */
  initialState?: Record<string, unknown>;
  /**
   * The run is a replay (or begins with a replayed prefix when `replaying.liveAfter` is true):
   * the program's calls to the world are answered from a record while `replaying.active()` holds.
   */
  replaying?: Replay;
}

export interface RunOnceResult {
  timedOut?: boolean;
  /** How the run ended, or null if it failed (non-zero exit with no terminal signal). */
  outcome: ProgramResult | null;
  /** A description of the failure, for the repair prompt and for the user. */
  failure: string;
  /** Of a fix that was tried: what its program ended the run as failed with, in its own words (see tryFix). */
  said?: string;
}

/** The end of a long output — where the error is — with a note of how much was dropped. */
function tail(text: string, max = 20_000): string {
  return text.length <= max ? text : `[… ${text.length - max} earlier characters omitted]\n${text.slice(-max)}`;
}

/** A line as it is shown for a run: under the run's name, if it has one. */
export const tagged = (label: string | undefined, line: string) => label ? `[${label}] ${line}` : line;

/** The longest stretch of output held back while waiting for its line to end. */
const MAX_HELD_LINE = 64 * 1024;

/** Put a label in front of each line written to a stream. `flush` writes out a last line that had no newline. */
function labelled(label: string, write: (text: string) => void) {
  let held = "";
  const flush = () => {
    if (held) write(tagged(label, held) + "\n");
    held = "";
  };
  return {
    sink(chunk: string) {
      const end = chunk.lastIndexOf("\n");
      if (end === -1) {
        held += chunk;
        if (held.length > MAX_HELD_LINE) flush(); // a line with no end in sight is shown in pieces
        return;
      }
      const lines = (held + chunk.slice(0, end)).split("\n");
      held = chunk.slice(end + 1);
      write(lines.map(line => tagged(label, line) + "\n").join(""));
    },
    flush,
  };
}

/** How much of each of a program's output streams goes into the journal. */
const MAX_JOURNALLED_OUTPUT = 64 * 1024;

/** What identifies a program text without quoting it. */
export function fingerprint(programPath: string): { sha256: string; bytes: number } | null {
  try {
    const source = readFileSync(programPath);
    return { sha256: createHash("sha256").update(source).digest("hex"), bytes: source.length };
  } catch {
    return null; // no program to speak of; the attempt will say so itself
  }
}

const describeFailure = (r: ShellResult) =>
  `program.ts exited with code ${r.exitCode}\nstdout: ${tail(r.stdout)}\nstderr: ${tail(r.stderr)}`;

/**
 * Hand the program its starting state through a private temp file rather than
 * env vars — no OS size limit, and mode 0600 in an unpredictable directory
 * keeps it (and the bridge secret in it) from other local users.
 */
function writeInitFile(dir: string, payload: unknown, name = "init.json"): string {
  const file = join(dir, name);
  const fd = openSync(file, "w", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(payload));
  } finally {
    closeSync(fd);
  }
  return file;
}

/** How what a program stopped at its time had written to stderr is ended: the last of what is said of how it failed. */
const KILLED_AT_ITS_TIME = "[trama] program killed: timeout";

function toChildResult(exit: ChildExit): ShellResult {
  const { stdout, stderr } = exit;
  if (exit.timedOut) return { exitCode: 1, stdout, stderr: `${stderr}\n${KILLED_AT_ITS_TIME}` };
  // Stopped by us at the end of a validation — going down on SIGTERM is the expected outcome.
  if (exit.stopped && (exit.code === 0 || exit.signal === "SIGTERM")) return { exitCode: 0, stdout, stderr };
  return { exitCode: exit.code ?? 1, stdout, stderr };
}

/**
 * Decide how a finished run ended. A terminal signal the program completed
 * takes precedence over its exit code: a program that called ctx.done() and
 * then crashed is done. So of a run its program ended as failed (ctx.fail):
 * that is how it ended, in the program's words — an outcome, and no fault
 * of the program's to be fixed. Returns null for a failure nobody said
 * (non-zero exit, no signal): the program broke.
 */
function settle(projectDir: string, child: ShellResult, ended: ProgramResult | null): ProgramResult | null {
  // Read state first: if the program left state.json corrupt, say so now
  // rather than report an outcome (or start a repair) on top of it.
  const state = loadState(projectDir);
  if (ended) return ended;
  if (child.exitCode !== 0) return null;

  // Natural success without done() or yield(): if this run was the resumption
  // of an earlier yield, that yield is now over — don't let its marker make
  // the next run look resumed.
  if (state.__trama_yield != null) {
    delete state.__trama_yield;
    saveState(projectDir, state);
  }
  return { status: "done" };
}

type RunnerOperations = Pick<typeof import("./runner.js"), "runProgram" | "replayProgram" | "replayAll" | "inputMarkOf">;

/**
 * Run program.ts once in the given directory: scaffold, start the IPC server,
 * spawn the program, wait for it, tear everything down, and say how it ended.
 * The program's output is echoed as it runs. A program that fails is a result,
 * not an exception — this throws only when the run could not happen at all
 * (bad project, server or spawn failure) or left state.json unreadable.
 */
export async function runAttempt(
  options: RunOnceOptions,
  { runProgram, replayProgram, replayAll, inputMarkOf }: RunnerOperations,
): Promise<RunOnceResult> {
  const { projectDir, backend, timeout, argsOverride, validating, workspaceDir, label, signal, journal } = options;
  const attempt = options.attempt ?? 0;

  requireWatchdog();
  ensureProjectScaffold(projectDir);

  // Cancels in-flight LLM calls, fetches and observes once the run is over.
  const runEnded = new AbortController();
  // Ends a validation: the program has shown what it had to, and is asked to stop.
  const validated = new AbortController();
  let readyTimer: ReturnType<typeof setTimeout> | null = null;

  // The state the program starts from. From here on it is the program's: the
  // runner sees it again only as the program hands it over to be persisted.
  const state = options.initialState !== undefined ? structuredClone(options.initialState) : loadState(projectDir);
  const ctx = createContext(projectDir, state, {
    argsOverride,
    meta: options.meta,
    onReady: validating && (() => {
      readyTimer ??= setTimeout(() => validated.abort(), validating.readyGraceMs).unref();
    }),
    print: line => console.log(tagged(label, line)),
    ...(options.says && { says: options.says }),
    // What the result had and the project does not say it gives: on the run's record — and aloud where nobody's
    // program asked for the run, as of an argument that is not taken. (There is someone there who asked for the
    // field, or wrote its name wrongly.)
    leftOut: (names, gives) => {
      journal.note("left-out", { result: names });
      if (options.depth === 0) console.warn(tagged(label, `[trama] the result has ${names.map((name) => JSON.stringify(name)).join(", ")}, which the project does not say it gives: left out of what the run gave. It gives: ${gives}.`));
    },
  });
  journal.note("attempt", {
    attempt,
    // Where it runs — a copy of the project, when a fix is being tried or a candidate validated.
    dir: projectDir,
    program: fingerprint(guardPath(projectDir, options.entry ?? "program.ts")),
    resumed: ctx.resumed,
    // What it began from: a replay of the attempt begins there. (Last: it is the one field of no known size.)
    state,
  });
  // Truncate logs only after preflight succeeds — preserves the prior run's
  // diagnostics if scaffolding, state loading, or context creation fails.
  writeFileSync(guardPath(projectDir, LATEST_LOG_PATH), "");

  // The program's own time. It stops while a run the program asked for is in flight.
  const allowance = createAllowance(timeout);
  // Set when a validation ended because the program asked for another to be run, or for a project to be made or changed.
  let handedOff: false | "starts another program" | "has a project made or changed" = false;
  // Runs the program has asked for and that are still going. They belong to this run.
  const nestedRuns = new Set<Promise<unknown>>();
  /** What the program asked for is waited for as the run ends: the run is not over before it is. */
  const notOverBefore = <T>(asked: Promise<T>): Promise<T> => {
    const going = asked.finally(() => { nestedRuns.delete(going); });
    nestedRuns.add(going);
    return going;
  };
  /**
   * What a program asks its runner for — a run, a project made — is this
   * run's own: stopped when this run ends, or when the program no longer
   * wants it (`stop`); counted in this run's budget; and on record both
   * ways — this run's journal says what the call `seq` started, and what
   * was started says which call started it.
   */
  const itsOwn = (seq: number, stop: AbortSignal, purpose?: string) => ({
    signal: AbortSignal.any([runEnded.signal, stop]),
    above: options.meter,
    parent: { run: journal.run, journal: journal.path, seq },
    started: (run: string, path: string) => { if (run) journal.note("child", { seq, run, journal: path, ...(purpose && { purpose }) }); },
  });
  const workspaces = new Map<string, WorkspaceWithAgents>();
  const workspaceAt = (dir: string): WorkspaceWithAgents => {
    let workspace = workspaces.get(dir);
    // (Its shell and its agents from outside are this run's: what is started there is stopped with the run, has the
    // run's variables, and an agent named there is one the run's configuration names.)
    if (!workspace) workspaces.set(dir, workspace = createWorkspace(dir, runEnded.signal, () => tools));
    return workspace;
  };
  const isDryReplay = Boolean(options.replaying && !options.replaying.liveAfter);
  // The workspace this run was given, if any.
  // (In a pure dry-run replay it is not come to: nothing of a workspace is carried out, and none is made where there was none.)
  const runWorkspace = workspaceDir && !isDryReplay ? workspaceAt(workspaceDir) : null;
  // Where the file is that tells what the run starts of this runner, and holds the run's other key: there once the bridge listens.
  let runnerFile: string | undefined;
  const tools = createTools(projectDir, runEnded.signal, options.env, options.agents, () => runnerFile);
  // As far as a validation goes: the program asks its runner for what would be real — a run, a project
  // made. The call is left unanswered — an answer would only send the program on to do more — until
  // the program, which is being stopped, lets go of it.
  const handOff = (what: Exclude<typeof handedOff, false>, stop: AbortSignal): Promise<never> => {
    handedOff = what;
    validated.abort();
    return rejectOnAbort(new Promise<never>(() => {}), stop);
  };
  // A replay goes as far as its record: where the program leaves that, it is asked to stop.
  options.replaying?.whenLeft(() => validated.abort());
  // Known only to this run's program, through its init file.
  const token = randomBytes(32).toString("hex");
  // And the run's other key, for what the run starts: it opens the runner's moves, and nothing of the program's own.
  const key = randomBytes(32).toString("hex");
  // Whether the program's process has ended. (Nothing is an answer to it after that, and it is no longer there to stop.)
  let programOver = false;
  const inScope = <T>(fn: () => T): T => withProjectsDir(options.projectsDir, fn);
  const server = createIPCServer({
    token,
    key,
    ctx,
    // (Its agent works in the project — or, where a call says so, in the workspace the run was given.)
    agent: createAgent(backend, projectDir, runEnded.signal, workspaceDir ? resolve(workspaceDir) : undefined, () => runnerFile),
    tools,
    workspace: runWorkspace,
    workspaceAt,
    journal,
    replaying: options.replaying,
    programOver: () => programOver,
    make: (request, stop, seq) => inScope(() => {
      if (validating) return handOff("has a project made or changed", stop);
      if (!options.making) {
        throw new Error("This run has no way to make projects, or change them: it was started without one — as a run that checks, fixes or writes is, and any run whose asker says so (making: false), or whose runner has none to give.");
      }
      // The run's own, as a run it asks for is: under its budget, with its variables, stopped when it
      // ends or when the program no longer wants it, and not over before this is. And the program is
      // waiting, not working, as for a run it asked for: its clock stops — who writes the program, and
      // the run that validates it, have each a time of their own.
      // (What it starts is a validation: of the program the project is made with.)
      const release = allowance.hold();
      return notOverBefore(options.making(request, {
        ...itsOwn(seq, stop, "validate"), label, env: options.env, depth: options.depth, beyond: options.beyond, line: options.line,
        writing: (run, path) => { if (run) journal.note("child", { seq, run, journal: path, purpose: request.kind === "create" ? "create" : "update" }); },
      }).finally(release));
    }),
    run: (request, stop, seq) => inScope(() => {
      if (validating) return handOff("starts another program", stop);
      // The program is waiting, not working: its clock stops for as long as
      // the run it asked for lasts, which has a timeout of its own. That run
      // is stopped when this one ends, or when the program no longer wants it.
      const release = allowance.hold();
      // What this run was started with, the run it asks for has too — and what it is given besides.
      const env = options.env || request.env ? { ...options.env, ...request.env } : undefined;
      const { signal, ...asked } = itsOwn(seq, stop);
      return notOverBefore(runProgram({ ...request, env, signal }, { depth: options.depth + 1, ...asked, beyond: options.beyond, line: options.line }, options.making).finally(release));
    }),
    // What is read of this run's budget usage or a project's history is read here — in a validation too: it changes nothing.
    usage: () => (options.meter ? options.meter.status() : uncappedStatus()),
    history: (dir, runs) => inScope(() => readHistory(dir, runs === undefined ? {} : { runs })),
    digest: (dir, run) => inScope(() => summarizeJournalIn(dir, run === undefined ? {} : { run })),
    mark: (dir, args) => inScope(() => inputMarkOf(dir, args)),
    // And what a project says of itself — or every project of the user's: read here, and on the run's record.
    describe: (named) => inScope(() => (named === undefined ? describeProjects() : describeProject(named))),
    // A replay the program asks for is made here, as a run it asks for is — and in a validation too: it
    // carries nothing out and uses nothing, so there is nothing of it to be kept from. It is the run's
    // own: stopped when the run ends or the program no longer wants it, and not over before it is; the
    // program is waiting meanwhile, and its clock stops. (It leaves no journal: nothing points to it.)
    replay: ({ all, ...request }, stop) => inScope(() => {
      const release = allowance.hold();
      const asked = {
        ...request,
        env: options.env || request.env ? { ...options.env, ...request.env } : undefined,
        signal: AbortSignal.any([runEnded.signal, stop]),
      };
      const made: Promise<ReplayResult | ReplayAllResult> = all ? replayAll(asked) : replayProgram(asked);
      return notOverBefore(made.finally(release));
    }),
  });

  // The output of a run that has a name is shown under it. It is not its parent's
  // output: the runner writes it out itself, wherever in the tree it runs.
  const out = label ? labelled(label, text => process.stdout.write(text)) : null;
  const err = label ? labelled(label, text => process.stderr.write(text)) : null;

  // The program leads a process group of its own, so that everything it starts is in it.
  let programGroup: number | undefined;
  // If this process ends while the program is running, the watchdog stops the program.
  let programSettled = () => {};
  // Asked to stop while its program had not ended. Everything it has in flight
  // goes at once — the runs it asked for among them, so that a tree of runs is
  // stopped together rather than one level after another.
  let stopped = false;
  const stopProgram = () => {
    if (programOver) return;
    stopped = true;
    runEnded.abort();
    if (programGroup) void stopGroups([programGroup]);
  };
  const offStop = onAbort(signal, stopProgram);
  try {
    const { child, exited } = await withTempDir("trama-init-", async (initDir) => {
      const port = await listen(server);
      const makingFlag = options.makingCapable ?? Boolean(options.making);
      const initFile = writeInitFile(initDir, {
        token,
        ...(isDryReplay && { replaying: true }),
        input: ctx.input,
        state,
        hasWorkspace: Boolean(workspaceDir),
        making: makingFlag,
        resumed: ctx.resumed,
        yieldReason: ctx.yieldReason,
      });
      // Beside it, and as private: where the runner is and the run's other key, for what the run starts — and where
      // this runner's own directory is: what the run starts looks there, and not in whatever home it was given.
      runnerFile = writeInitFile(initDir, {
        v: RUNNER_FILE_VERSION,
        port,
        key,
        dir: tramaDir(),
        ...(!makingFlag && { making: false }),
        ...(options.projectsDir !== undefined && { projects: options.projectsDir }),
        ...(isDryReplay && { replaying: true }),
      }, "runner.json");

      const program = spawn(process.execPath, ["--import", TSX_LOADER, guardPath(projectDir, options.entry ?? "program.ts")], {
        cwd: projectDir,
        env: { ...process.env, ...options.env, TRAMA_PORT: String(port), TRAMA_INIT: initFile, TRAMA_RUNNER: runnerFile },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      programGroup = program.pid;
      if (programGroup) programSettled = stopWithThisProcess(programGroup);
      if (signal?.aborted) stopProgram(); // asked to stop while the program was being started

      const exit = await superviseChild(program, {
        timeout: allowance,
        stopSignal: validating || options.replaying ? validated.signal : undefined,
        sinks: {
          stdout: out ? out.sink : chunk => { process.stdout.write(chunk); },
          stderr: err ? err.sink : chunk => { process.stderr.write(chunk); },
        },
      });
      programOver = true;
      // A validation that reached a hand-off in time was decided there: how the
      // program goes down, cut off in mid-flow, says nothing about it.
      const passedAtHandOff = handedOff && !exit.timedOut;
      if (passedAtHandOff) console.log(tagged(label, `[trama] validated up to where it ${handedOff}`));
      return {
        child: passedAtHandOff ? { exitCode: 0, stdout: exit.stdout, stderr: exit.stderr } : toChildResult(exit),
        // How the program's process ended, for the record.
        exited: {
          code: exit.code,
          signal: exit.signal,
          ...(exit.timedOut ? { timedOut: true } : {}),
          // Stopped by the runner at the end of a validation: at a hand-off, or once it had been ready a while.
          ...(exit.stopped ? { validated: handedOff ? "hand-off" : "ready" } : {}),
        },
      };
    });
    // How the attempt ended goes on record whatever comes of it — also when
    // what the program left behind cannot be made sense of.
    const noteExit = (verdict: Record<string, unknown>) => journal.note("exit", {
      attempt,
      ...exited,
      ...(stopped ? { stopped: true } : {}),
      // What the program printed is part of what it did. The end of it, where a failure shows.
      stdout: tail(child.stdout, MAX_JOURNALLED_OUTPUT),
      stderr: tail(child.stderr, MAX_JOURNALLED_OUTPUT),
      ...verdict,
    });
    // A replay whose program left the record ended there: the program was stopped in mid-flow, and has no outcome.
    const left = options.replaying?.state.left;
    if (left) {
      noteExit({ left });
      return { outcome: null, failure: `The program left the record at its call ${left.call} (${left.endpoint}): ${left.why}` };
    }
    let outcome: ProgramResult | null;
    // A smoke check stopped at ready or hand-off has no final output yet.
    // An ordinary clean exit must meet the same contract as ctx.done().
    if (!stopped && !ctx.ended && child.exitCode === 0 && !exited.validated && !handedOff) {
      try {
        ctx.checkImplicitResult();
      } catch (err) {
        const failure = messageOf(err);
        noteExit({ outcome: null, failure });
        return { outcome: null, failure };
      }
    }
    try {
      // A program that was stopped did not finish, whatever its exit code
      // says — unless it had already said it was done.
      outcome = stopped && !ctx.ended ? null : settle(projectDir, child, ctx.ended);
    } catch (err) {
      noteExit({ error: messageOf(err) });
      throw err;
    }
    noteExit({ outcome });
    return { outcome, failure: describeFailure(child), timedOut: exited.timedOut };
  } finally {
    // The program is gone (or never started). Nothing it started outlives its
    // run: cancel the calls it left in flight — the runs it asked for among
    // them — and stop what is left of its process group and of its shell
    // commands. Only once they are gone is the run over: whoever called will
    // merge or delete what they were writing to.
    offStop();
    out?.flush();
    err?.flush();
    if (readyTimer) clearTimeout(readyTimer);
    runEnded.abort();
    await Promise.all([
      stopGroups(programGroup ? [programGroup] : []),
      tools.stopActiveShells(),
      Promise.allSettled([...nestedRuns]),
    ]);
    programSettled();
    server.closeAllConnections();
    await closeServer(server);
  }
}
