// @trama-dev/runtime/runner — public entry point and transport selection.
import { isLasting, type Operation, type Reply, type RequestBody } from "./ipc-protocol.js";
import { randomUUID } from "crypto";
import { readFileSync, readdirSync, existsSync, statSync } from "fs";
import { join, resolve } from "path";
import { onAbort } from "./abort.js";
import { LATEST_LOG_PATH } from "./context.js";
import { readProjectMeta } from "./meta.js";
import { isDirectory, loadConfig, namesAPath, projectNamed, projectsDir, resolveProject } from "./project.js";
import { OWN_PROGRAMS } from "./own-programs.js";
import { RUNTIME_TYPES, runProgram as runHere, replayProgram as replayHere, replayAll as replayAllHere, inputMarkOf as markHere, failureOf } from "./runner.js";
import { createWorkspace as workspaceHere, ensureWorkspaceDir } from "./workspace.js";
import { parentBridge, remoteWorkspace, withOptions } from "./bridge-client.js";
import { guardPath } from "./path-guard.js";
import { printJournals, summarizeJournalIn, whoChecked } from "./journal-view.js";
import type { RunDigest } from "./journal-view.js";
import type { ProjectCopied, ProjectHistory, RolledBack, VersionMade } from "./runner-types.js";
import { readHistory as historyHere, textIsOf } from "./history.js";
import { describeProject as describeHere, describeProjects as describeAllHere } from "./contract.js";
import type { ProjectDescription } from "./contract.js";
import type { ProgramResult, RunOptions, ReplayAllResult, ReplayOptions, ReplayResult, TramaConfig } from "./runner-types.js";
import type { Workspace } from "./types.js";
import { making, saidOfRollback as formatRollback, createHere, updateHere, addVersionHere, setHere, rollbackHere, copyHere, deleteHere } from "./project-mutations.js";

export { projectsDir, resolveProject, setConfig, validateProjectName, withProjectsDir } from "./project.js";
export { checkedBudget, tighterBudget } from "./budget.js";
export { notInARun, withinARun } from "./bridge-client.js";
export type { HistoryRun, HistoryVersion, ProjectCopied, ProjectHistory, RolledBack, VersionMade } from "./runner-types.js";
export type { ProjectDescription } from "./contract.js";
export type { Budget, Check, ForkOptions, ProgramResult, RunOptions, ReplayOptions, ReplayResult, ReplayAllResult } from "./runner-types.js";
export { OWN_FIXER, OWN_WRITER, ensureOwnProgram } from "./own-programs.js";
export { failureOf, saidOfCheck } from "./runner.js";
export { formatRunDigest, requestsWhole, summarizeJournalRecords } from "./journal-view.js";
export type { ChildRunDigest, ForkDigest, RunDigest, RunOutcomeKind } from "./journal-view.js";
export type { Workspace, ObserveResult } from "./types.js";

// --- Running a project, making one, and reaching a workspace ---
//
// A program never runs another program, nor makes or changes a project: it
// asks its runner to. So these do their work in this process only when this
// process is not itself a program. Inside one they are calls on the bridge,
// carried out by the one runner that owns every run in the tree — which is
// how it can time them, stop them, count what they use, and see them.

/**
 * Select the transport per call. Paths belong to the caller, so normalize
 * them only for IPC. A long-running request is cancelled by id and still
 * awaited until the runner has finished cleaning up.
 */
async function dispatch<K extends Operation, const B extends RequestBody<K>>(
  endpoint: K,
  local: () => NoInfer<Reply<K, B>> | Promise<NoInfer<Reply<K, B>>>,
  remote: () => { body: B; signal?: AbortSignal },
): Promise<Reply<K, B>> {
  const bridge = parentBridge();
  if (!bridge) return local();
  const { body, signal } = remote();
  if (!isLasting(endpoint)) return bridge.call(endpoint, body);

  const id = randomUUID();
  const offStop = onAbort(signal, () => {
    bridge.call("/run/stop", { id }).catch(() => { /* no runner left to tell */ });
  });
  try {
    return await bridge.call<K, B>(endpoint, withOptions({ id }, body));
  } finally {
    offStop();
  }
}

/** Resolve a role project path relative to this process's cwd before sending it across the bridge (names stay names). */
function resolvedNamed(name: string): string;
function resolvedNamed(name: string | undefined): string | undefined;
function resolvedNamed(name: string | undefined): string | undefined {
  return typeof name === "string" && namesAPath(name) ? projectNamed(name) : name;
}

/** Run a project to an outcome: done, yielded, or failed. */
export async function runProgram(options: RunOptions): Promise<ProgramResult> {
  return dispatch("/run/program", () => runHere(options, undefined, making), () => {
    const { signal, ...request } = options;
    return { signal, body: {
      ...request,
      projectDir: resolve(request.projectDir),
      ...(request.projectsDir !== undefined && { projectsDir: resolve(request.projectsDir) }),
      ...(request.forkFrom !== undefined && {
        forkFrom: {
          ...request.forkFrom,
          ...(request.forkFrom.projectDir !== undefined && { projectDir: resolve(request.forkFrom.projectDir) }),
        },
      }),
      workspaceDir: request.workspaceDir && resolve(request.workspaceDir),
      repairWith: resolvedNamed(request.repairWith),
      checkWith: resolvedNamed(request.checkWith),
    } };
  });
}

/**
 * Replay a recorded run of a project: its program run again with each call
 * answered from the record, and none carried out — nothing asked of a model,
 * nothing written to the project, nothing spent. What comes back is how far
 * the program went the way it had gone, and where it left the record (see
 * `ReplayResult`).
 *
 * A program asks its runner for it, as it does for a run: it is made
 * there, is stopped with the program's run, and is a call on that run's
 * record.
 */
export async function replayProgram(options: ReplayOptions): Promise<ReplayResult> {
  return dispatch("/project/replay", () => replayHere(options), () => {
    const { signal, ...request } = options;
    return { signal, body: { ...request, projectDir: resolve(request.projectDir) } };
  });
}

/**
 * Hold a project's program to every run of it that is on record and over:
 * each replayed by itself (see `replayProgram`), and one answer for all —
 * `same`, where every run that could be replayed went as recorded. A record
 * is a test of the way its run went: this is the check for a change that is
 * meant to change nothing.
 */
export async function replayAll(options: Omit<ReplayOptions, "run">): Promise<ReplayAllResult> {
  return dispatch("/project/replay", () => replayAllHere(options), () => {
    const { signal, ...request } = options;
    return { signal, body: { ...request, projectDir: resolve(request.projectDir), all: true } };
  });
}

/**
 * Replay a run of a project by its name — or, with `all`, every run on
 * record — and say how it went. Returns whether it went as recorded.
 */
export async function showReplay(name: string, options: { run?: string; all?: boolean; loose?: boolean; signal?: AbortSignal } = {}): Promise<boolean> {
  const status = (result: ProgramResult) => (result.status === "failed" ? `failed — ${failureOf(result.reason).split("\n")[0]}` : result.status);
  const { all, ...asked } = options;
  if (all) {
    if (asked.run !== undefined) throw new Error("--all replays every run: name one, or give --all.");
    const went = await replayAll({ projectDir: resolveProject(name), loose: asked.loose, signal: asked.signal });
    const calls = (n: number) => `${n} call${n === 1 ? "" : "s"}`;
    for (const { run, replay, notReplayed } of went.runs) {
      console.log(`${run}: ${!replay ? `not replayed — ${notReplayed}`
        : replay.same ? `as recorded (${calls(replay.recorded)}, ${replay.result!.status})`
        : replay.left ? `left the record at its call ${replay.left.call} (${replay.left.endpoint}): ${replay.left.why}`
        : !replay.sameEnd ? `ended otherwise than was recorded: ${status(replay.result!)} (recorded: ${replay.recordedResult ? status(replay.recordedResult) : "not said"})`
        : replay.other.length > 0 ? `${replay.other.length} of its ${calls(replay.recorded)} asked otherwise than was recorded; the first, call ${replay.other[0].call} (${replay.other[0].endpoint}): ${replay.other[0].difference}`
        : `ended as recorded, without ${calls(replay.unasked)} the record has`}`);
    }
    const as = went.runs.filter(({ replay }) => replay?.same).length;
    console.log(`${as} of ${went.replayed} run${went.replayed === 1 ? "" : "s"} replayed went as recorded${went.replayed < went.runs.length ? `; ${went.runs.length - went.replayed} could not be replayed` : ""}`);
    return went.same;
  }
  const went = await replayProgram({ projectDir: resolveProject(name), ...asked });
  console.log(`replay of run ${went.run}, attempt ${went.attempt}: the program is ${went.sameProgram ? "" : "not "}the one that was recorded`);
  console.log(`${went.answered} of its ${went.recorded} calls were answered from the record; none was carried out`);
  if (went.other.length > 0) {
    console.log(`${went.other.length} of them asked otherwise than was recorded:`);
    for (const { call, endpoint, difference } of went.other) console.log(`    call ${call} (${endpoint}): ${difference}`);
  }
  if (went.left) console.log(`it left the record at its call ${went.left.call} (${went.left.endpoint}): ${went.left.why}`);
  else if (went.result) {
    console.log(went.sameEnd ? `it ended as recorded: ${went.result.status}`
      : `it ended otherwise than was recorded: ${status(went.result)} (recorded: ${went.recordedResult ? status(went.recordedResult) : "not said"})`);
    if (went.unasked > 0) console.log(`${went.unasked} of the record's calls it did not come to make`);
  }
  return went.same;
}

/**
 * A project's history, as it is on record: its versions, its runs — all
 * that are there, or the latest so many (`runs`) — and which version the
 * program is now (see `ProjectHistory`). Facts, in the order they came.
 *
 * A program asks its runner for it. They are files, and it could read them:
 * asked for so, what it read is on its run's record, and a replay of the run
 * is told what the run was told, not what the history has come to since.
 */
export async function readHistory(projectDir: string, options: { runs?: number } = {}): Promise<ProjectHistory> {
  return dispatch("/project/history", () => historyHere(projectDir, options),
    () => ({ body: withOptions({ projectDir: resolve(projectDir) }, options) }));
}

/**
 * Structured white-box execution digest of a project's recorded run journal
 * (latest run, or `options.run`): turns, tool-calls-per-turn, tool/error counts,
 * read/edited workspace files, model usage, child sub-runs, and outcome classification.
 */
export async function summarizeJournal(projectDir: string, options: { run?: string } = {}): Promise<RunDigest | null> {
  return dispatch("/project/digest", () => summarizeJournalIn(projectDir, options),
    () => ({ body: withOptions({ projectDir: resolve(projectDir) }, options) }));
}

/**
 * What a project says of itself: what it is for (`description`), what a run
 * of it is given (`parameters`) and gives (`returns`) — as its meta.json
 * writes them, and as JSON Schema. Its program is not run. The project is
 * named by its name among the user's projects, or by a path.
 *
 * A program asks its runner, as for a history: what it was told is on its
 * run's record.
 */
export async function describeProject(name: string): Promise<ProjectDescription> {
  return dispatch("/project/describe", () => describeHere(name), () => ({ body: { name: resolvedNamed(name) } }));
}

/** The user's projects, by name, and what each says of itself (see `describeProject`): for a program that is to choose among them. */
export async function describeProjects(): Promise<ProjectDescription[]> {
  return dispatch("/project/describe", describeAllHere, () => ({ body: {} }));
}

/**
 * The mark of what a run of a project is started with, where it is asked
 * for with these arguments: the `input` of its line in the project's
 * history. By it a program finds the runs on record that were started with
 * the same — and does not pay for what is there. A program asks its runner
 * for it, as for the history it is held against.
 */
export async function inputMarkOf(projectDir: string, args?: Record<string, unknown>): Promise<string> {
  return dispatch("/project/mark", () => markHere(projectDir, args),
    () => ({ body: { projectDir: resolve(projectDir), ...(args !== undefined && { args }) } }));
}

/**
 * Go back to a version of a project's program, by the project's name: the
 * version's text becomes the program again, as a new version. Nothing is
 * run or validated. The recorded contract is restored with the program.
 * Supply `ifCurrent` when promoting a judged candidate: the comparison
 * and the installation share the project change lock. Omit it for an
 * unconditional manual rollback.
 *
 * A program asks its runner for it, as it does for an update: the project
 * is changed there, and that it was is on the run's record.
 */
export async function rollbackProject(name: string, version: number, options?: { ifCurrent: number }): Promise<RolledBack> {
  const ifCurrent = options?.ifCurrent;
  // An unrecorded head (history.current === undefined) must never turn
  // an explicitly guarded promotion into an unconditional rollback.
  if (options !== undefined && (ifCurrent === undefined || !Number.isSafeInteger(ifCurrent) || ifCurrent < 1)) {
    throw new Error("ifCurrent must be a positive version number.");
  }
  return dispatch("/project/rollback", () => rollbackHere(name, version, ifCurrent),
    () => ({ body: { name, version, ifCurrent } }));
}

/** What is said of a going back: what the project is at now, and what of it was put back with the program. */
export const saidOfRollback: (name: string, went: RolledBack) => string = formatRollback;

/**
 * Show a project's history: each version — why it came, when, the hash of
 * its text — and how the runs of it went: how they ended, what each checker
 * said of them, what they took and used on the mean. With `runs`, each run.
 * It counts and takes means, and says of no version that it is the better.
 */
export async function showHistory(name: string, options: { runs?: boolean } = {}): Promise<void> {
  const projectDir = resolveProject(name);
  // (Asked as a program asks for it — of its runner, where this is in a run: shown one way or as JSON, what was read is on the run's record.)
  const { versions, runs, current } = await readHistory(projectDir);
  if (versions.length === 0 && runs.length === 0) {
    console.log(`No version of ${name} is on record: its program has not been made by trama, or run, since history was kept.`);
    return;
  }
  const when = (at: string) => at.slice(0, 16).replace("T", " ");
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
  const mean = (numbers: number[]) => numbers.reduce((sum, n) => sum + n, 0) / numbers.length;
  const rounded = (n: number) => String(Number(n.toFixed(3)));
  const oneLine = (text: string, most: number) => { const line = text.replace(/\s+/g, " ").trim(); return line.length > most ? `${line.slice(0, most)}…` : line; };
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
  const said = (check: NonNullable<(typeof runs)[number]["check"]>) =>
    (check.error !== undefined ? "not checked" : `${check.ok ? "ok" : "not ok"}${check.score !== undefined ? ` (score ${rounded(check.score)})` : ""}`);

  /** How some runs went: how many, how they ended, what they took and used on the mean — and what each checker said of them, by itself. */
  const told = (of: typeof runs) => {
    if (of.length === 0) return console.log("    no runs on record");
    const ended = (["done", "yielded", "failed"] as const).map((status) => [status, of.filter((run) => run.status === status).length] as const).filter(([, n]) => n > 0);
    const asked = of.filter((run) => run.used?.calls > 0);
    console.log(`    ${count(of.length, "run")}: ${ended.map(([status, n]) => `${n} ${status}`).join(", ")}; ${seconds(mean(of.map((run) => run.ms ?? 0)))} on the mean`
      + (asked.length > 0 ? `, ${Math.round(mean(of.map((run) => run.used?.tokens ?? 0)))} tokens and $${mean(of.map((run) => run.used?.cost ?? 0)).toFixed(4)} a run` : ""));
    // A verdict is its checker's: those of one checker — the same project, the same program, started with the same of its own — are said together, and never with another's.
    const checkers = new Map<string, NonNullable<(typeof runs)[number]["check"]>[]>();
    for (const { check } of of) {
      if (!check) continue;
      const who = whoChecked(check);
      const group = checkers.get(who);
      if (group) group.push(check);
      else checkers.set(who, [check]);
    }
    for (const [who, checks] of checkers) {
      const made = checks.filter((check) => check.error === undefined), scores = made.flatMap((check) => (check.score !== undefined ? [check.score] : []));
      console.log(`    checked by ${who}: ${made.filter((check) => check.ok).length} of ${made.length} ok`
        + (made.length < checks.length ? `, ${checks.length - made.length} not made` : "")
        + (scores.length > 0 ? `; score ${rounded(mean(scores))} on the mean` : ""));
    }
    if (!options.runs) return;
    for (const run of of) {
      // (A run whose program was another when it ended: a fix was installed — or it was changed while it ran, by itself through its runner, or by somebody.)
      console.log(`      ${[run.run ?? when(run.at), run.status, run.check && said(run.check), seconds(run.ms ?? 0),
        run.used?.calls > 0 && `${run.used.tokens} tokens $${run.used.cost.toFixed(4)}`, run.ended !== undefined && (run.repaired !== undefined ? `fixed: v${run.ended} since` : `the program was changed while it ran: v${run.ended} since`), run.reason && oneLine(run.reason, 100)].filter(Boolean).join("  ")}`);
    }
  };

  // Preserve both version order and run order, including runs without a known version.
  const byVersion = new Map<number, typeof runs>(versions.map(({ version }) => [version, []]));
  const others: typeof runs = [];
  for (const run of runs) {
    const group = run.version === undefined ? undefined : byVersion.get(run.version);
    (group ?? others).push(run);
  }
  for (const [at, version] of versions.entries()) {
    console.log([`v${version.version}`, version.reason, when(version.at), version.sha256?.slice(0, 8) ?? "(its file is gone)", version.from !== undefined && `from v${version.from}`,
      version.parent !== undefined && `of v${version.parent}`, version.aside && "(beside the program)",
      // (A version is a program and what the project took and gave when it was made: said where that is not what the one before it was made under.)
      at > 0 && versions[at - 1].contract !== version.contract && `takes and gives otherwise than v${versions[at - 1].version}`,
      version.detail && JSON.stringify(oneLine(version.detail, 60)), version.version === current && "← the program now"].filter(Boolean).join("  "));
    told(byVersion.get(version.version)!);
  }
  // Runs of a program that could not be put on record, or whose version is on record no longer.
  if (others.length > 0) {
    console.log("of no version on record");
    told(others);
  }
  if (runs.length > 0) console.log(`${count(runs.length, "run")} ${runs.length === 1 ? "is" : "are"} on record, the first of ${when(runs[0].at)}.`);
  if (current === undefined && versions.length > 0) {
    // (After the latest version it was made: one kept beside the program was never the program.)
    const was = versions.filter((version) => !version.aside).at(-1);
    console.log(textIsOf(projectDir) !== undefined
      ? `What ${name} takes and gives was changed by hand after version ${was?.version}: the project as it is now is on no record, and is recorded when it is next run.`
      : `The program as it is now is on no record: it was changed${was ? ` after version ${was.version}` : ""}, and is recorded when it is next run.`);
  }
}

/** The shared workspace in a directory, created if it does not exist: read, write, list, observe — and a shell, and agents from outside, at work in it. */
export function createWorkspace(dir: string): Workspace {
  const bridge = parentBridge();
  if (!bridge) {
    // (An agent it is asked for by name is one the configuration names — read when one is named. What a runner asks
    // of a workspace beside is no part of what a host is handed.)
    const { agentAsked: _asked, askAgent: _ask, ...workspace } = workspaceHere(dir, undefined, undefined, () => loadConfig().agents);
    return workspace;
  }
  // Replay still needs the original path to match calls, but must not create it.
  const absolute = bridge.replaying ? resolve(dir) : ensureWorkspaceDir(dir);
  return remoteWorkspace(bridge.call, absolute);
}

// --- Example programs (shared with the bundled program-writer) ---

/**
 * What whoever writes a program themselves is to know, and a writer that is
 * a model is told as it is asked: where a project is and what is in it, what
 * a program has and how it takes and gives, how what a project takes and
 * gives is written, the runtime's API, and programs to go by. (`trama api`.)
 */
export function programGuide(): string {
  const examples = readFileSync(join(OWN_PROGRAMS, "program-writer", "example-programs.txt"), "utf-8").trimEnd();
  return (
    `A project is a directory — ${projectsDir()}/<name> — with its program (program.ts) and what it says of itself (meta.json).\n\n` +
    `A program is TypeScript, run as it is. What it has of the runtime it imports from "@trama-dev/runtime" (ctx, agent, tools, workspace): what a run was started with is ctx.input.args, and what the run gives is what the program hands to ctx.done(result). This records the result and state. Execution continues, so return naturally after it. Where what was asked cannot be done — an argument that is no good, a model that could not be asked — the program ends the run with ctx.fail(reason): the run has failed with those words, and no fix of the program is asked for, as one is where a program throws.\n\n` +
    `What a project takes and gives is said in its meta.json — "description", "parameters", "returns" — and a run of it is held to that: arguments that do not fit are a run that is not begun, a result that does not fit is a done that failed, and what either has beside what was said is left out, and said. ` +
    `From a command line every argument is text (--arg name=value): where a number, a boolean, an object or a list is declared, text that writes one is read as it (--arg 'opts={"deep": true}'). ` +
    `What a run is given is laid over the project's own arguments — those it was made with (trama create --arg; "input"."args" in its meta.json), which it is also validated with where it names nobody to validate its versions ("validateWith"): a parameter the project has an argument of its own for is never missing from a run of it, required or not. ` +
    `It is written as a Schema is: a field by its kind — "string", "number", "boolean", "object" for an object whatever its fields, "json" for any value (and, where that is the whole of what a project gives, for none) — with what it is after a colon, an object by its fields, a list by the shape of its items in brackets, and a field that may be absent with a "?" at the end of its name:\n` +
    `  { "description": "Counts the words of a text.", "parameters": { "text": "string: the text", "loud?": "boolean" }, "returns": { "words": "number", "lines": [{ "n": "number" }] } }\n` +
    `It is the project's, and not its program's: an update of the program does not change it — unless whoever asks for the update says what it is to be from then on (trama update --contract). A version is a program and what the project took and gave when it was made: trama rollback goes back to both, and a version is run by its number (--at-version) under its own.\n\n` +
    `A program you wrote yourself is made a project by trama create <name> "<what it is for>" --program <file> (with --contract and --arg, as it needs them): it is validated as it is, and is the project's first version — and one that is there is given a version more by trama add-version <name> <file>. A program does the same of its runner: createProject(name, prompt, { program }), addVersion(name, source).\n\n` +
    `Whole programs to start from — a harness, the loop that improves a project, a judge of a run — come with the command line: trama examples.\n\n` +
    `A project is made as a copy of another — one of yours by its name, or a directory that is a project by its path — by trama copy <project> <name>: all that is in it, but the record of its runs. A program does the same of its runner: copyProject(from, name). A project that is no longer wanted is removed by trama delete <name>, or deleteProject(name).\n\n` +
    `What stands for a project beside its program — who checks its runs ("checkWith"), who validates its versions ("validateWith"), its model, and its own arguments — is set by trama config --project <name> <key> <value> (an argument of its own by args.<name>). A program does the same of its runner: setForProject(name, key, text). In a run it is the runner that sets it: nothing of what judges the run, and not who checks or validates the run's own project.\n\n` +
    `Import runProgram, readHistory, createProject, updateProject, addVersion, rollbackProject, copyProject, deleteProject and setForProject from "@trama-dev/runtime/runner". Nested runs and project changes go through the parent runner.\n\n` +
    `The runtime's API:\n${RUNTIME_TYPES}\n\n` +
    `Programs, for what one looks like:\n${examples}`
  );
}

/**
 * The API a program has, as its author is shown it: what a program imports
 * from "@trama-dev/runtime", declared, with what is said of each thing. It
 * is what the runner hands whoever it asks to write a program, or to fix one
 * (`types`) — and what such a program has by this where it is not handed it:
 * run in its seat by somebody else, as a loop that holds one version of a
 * writer against another runs it.
 */
export function programApi(): string {
  return RUNTIME_TYPES;
}

// --- What stands where a command says nothing: the user's configuration, and a project's own (`trama config`) ---

/** The user's configuration as it holds: what its file says, over what holds where it says nothing. */
export const configuration = (): TramaConfig => loadConfig();

/** What stands for a project beside its program and what it says it takes and gives: who checks its runs, its model, its own arguments. */
export function projectSettings(name: string): Record<string, unknown> {
  const meta = readProjectMeta(resolveProject(name));
  return {
    ...(meta.checkWith != null && { checkWith: meta.checkWith }),
    ...(meta.validateWith != null && { validateWith: meta.validateWith }),
    ...(meta.provider != null && { provider: meta.provider }),
    ...(meta.model != null && { model: meta.model }),
    args: meta.input.args ?? {},
  };
}

/**
 * Set one of those for a project, or take it out (no `text`) — said as a
 * command line says it: `checkWith`, `model`, `provider`, or an argument of
 * its own by its name (args.<name>), as text. An argument is held to what
 * the project says it takes, and kept as what it is read as there; who
 * checks is to be a project that is there, and another than this one.
 * Written only where the project, with it, is one that can be run.
 *
 * Called from inside a running program — or by a command a run started —
 * it is carried out by that run's runner, as a making is: on the run's
 * record, and not where the run has no way to make projects or change them.
 * And held there to what is the run's to set. Nothing of a project that is
 * out of its reach: who checks a project's runs, and what a run of it has
 * where none is given, is read when the run is made — a checker's, when it
 * checks — and a run that set them would have a way round its judge (see
 * `Beyond`). Nor who checks, or who validates, a project of its own line
 * (see `Line`): what else stands for its own project is its to set, as its
 * program is its to change.
 */
export async function setForProject(name: string, key: string, text?: string): Promise<void> {
  await dispatch("/project/set", () => setHere(name, key, text), () => ({ body: { name, key, ...(text !== undefined && { text }) } }));
}

// --- Public API ---

/**
 * Generate a program for a new project from a prompt, validate it, and make
 * it the project's.
 *
 * `description`, `parameters`, `returns`: what the project is for, and what
 * a run of it is to take and give — its contract (see `describeProject`),
 * said by whoever asks for the project. It is in the project's meta.json
 * before anything is written; whoever writes the program is told it and
 * cannot change it; and the program is validated under it. What of the
 * three is not said here, whoever writes the program says — in the
 * meta.json of the copy it works in — once: from then on what the project
 * says of itself is the project's, and no writer's or fixer's to change.
 *
 * `createWith`: the project that writes the program — by its name among the
 * user's projects, or a path; without one, the configuration's; and with
 * neither, the runtime's own writer, a project among the user's (see
 * `ownProgram`). It is run with a copy of the new project as its
 * workspace — its meta.json, and no program — handed `{ prompt, kept,
 * types, copy }`, and answers `{ program }` (see examples/write-by-harness).
 *
 * The project is validated by a run of it with the arguments it is made
 * with (`args`): what its contract requires is to be among them.
 */
export async function createProject(
  name: string,
  prompt: string,
  options?: {
    model?: string; args?: Record<string, unknown>; createWith?: string; program?: string;
    description?: string; parameters?: Record<string, unknown>; returns?: unknown; signal?: AbortSignal;
  },
): Promise<void> {
  await dispatch("/project/create", () => createHere(name, prompt, options), () => {
    const { signal, ...asked } = options ?? {};
    if (asked.createWith !== undefined) asked.createWith = resolvedNamed(asked.createWith);
    return { signal, body: withOptions({ name, prompt }, asked) };
  });
}

/**
 * Generate a new program for a project from a prompt and its current one,
 * validate it, and put it in the other's place. Returns the version it is.
 *
 * `from`: written from that version of the project's program, by its number
 * in the project's history, and not from the program as it is.
 *
 * `install: false`: kept beside the program — on record as a version, which
 * can be run by its number (`runProgram({ version })`) and gone to
 * (`rollbackProject`) — and not made the program: the project is as it was.
 * So a version is tried before anything is put in the program's place.
 *
 * `updateWith`: the project that writes the program — by its name among the
 * user's projects, or a path. Without one, the configuration's
 * `updateWith`; without that, the runtime's own writer, a project among
 * the user's (see `ownProgram`). It is run
 * with a copy of the project as its workspace, handed `{ prompt, program,
 * kept, types, copy }`, and answers `{ program }` (see
 * examples/write-by-harness). What is done round the writing — the copy,
 * the validation, the record, what is installed — is the runner's whoever
 * writes.
 */
export async function updateProject(
  name: string,
  prompt: string,
  options?: { from?: number; install?: boolean; updateWith?: string; description?: string; parameters?: Record<string, unknown>; returns?: unknown; signal?: AbortSignal },
): Promise<VersionMade> {
  return dispatch("/project/update", () => updateHere(name, prompt, options), () => {
    const { signal, ...asked } = options ?? {};
    if (asked.updateWith !== undefined) asked.updateWith = resolvedNamed(asked.updateWith);
    return { signal, body: withOptions({ name, prompt }, asked) };
  });
}

/**
 * Put a program's text on record as a version of a project, beside the
 * project's program: for whoever writes programs by a way of its own — a
 * program that is itself the writer. It is validated as an update's is (a
 * text that does not run is no version, and nothing is mended: it is on
 * record as it was handed over, or not at all), and the program is not
 * touched. `parent`: the version it was written from — the program as it
 * is, where none is named. `detail`: what it was made for, in words.
 * `parameters`, `returns`: what it is made to take and give, where that is
 * not what the project says: it is validated and kept under that, and is run
 * under it by its number — the project's own is not touched until the
 * version is gone to (see `updateProject`).
 */
export async function addVersion(
  name: string,
  source: string,
  options?: { parent?: number; detail?: string; description?: string; parameters?: Record<string, unknown>; returns?: unknown; signal?: AbortSignal },
): Promise<VersionMade> {
  return dispatch("/project/version", () => addVersionHere(name, source, options), () => {
    const { signal, ...asked } = options ?? {};
    return { signal, body: withOptions({ name, source }, asked) };
  });
}

/**
 * Make a project that is a copy of a directory that is a project: one of
 * the user's by its name, or any by its path — an example, a judge to be
 * changed for one use. All that is in it is in the copy, as it is; but what
 * the runtime made there of its runs — their record, the history of its
 * program, what its program kept from run to run — is that project's, and
 * the copy begins with none. Nothing is run for it, and nothing validated:
 * its program is on record from its first run, as one found.
 *
 * Never over what bears the name already. Resolves with where the copy is.
 *
 * Called from inside a running program it is carried out by that program's
 * runner, as a making is: on the run's record, and not where the run has no
 * way to make projects.
 */
export async function copyProject(from: string, name: string, options?: { signal?: AbortSignal }): Promise<ProjectCopied> {
  return dispatch("/project/copy", () => copyHere(from, name, options),
    () => ({ body: { name, from: resolvedNamed(from) }, signal: options?.signal }));
}

/**
 * Remove a project by its name in the active `projectsDir()` (unlinking a
 * symlinked project entry without touching its target, or removing a real
 * project directory and its history).
 *
 * Called from inside a running program it is carried out by that program's
 * runner, as a making is: on the run's record, refused when `making` is false,
 * and never reaching what judges or fixes the run (`Beyond`) or any project
 * currently running in the asking run's call stack (`Line`).
 */
export async function deleteProject(name: string, options?: { signal?: AbortSignal }): Promise<void> {
  await dispatch("/project/delete", () => deleteHere(name, { signal: options?.signal }),
    () => ({ body: { name }, signal: options?.signal }));
}

export async function listProjects(): Promise<void> {
  const dir = projectsDir();
  if (!existsSync(dir)) {
    console.log("No projects found.");
    return;
  }

  // (What can be run by its name is listed by it: a project reached through a link among them.)
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter(e => !e.name.startsWith(".trama-") && isDirectory(join(dir, e.name)));

  if (entries.length === 0) {
    console.log("No projects found.");
    return;
  }

  for (const entry of entries) {
    const projectDir = join(dir, entry.name);
    let prompt = "";
    let modified = "";

    try {
      const meta = readProjectMeta(projectDir);
      // (What it is for, where it says so: and what it was made with, where it does not.)
      prompt = typeof meta.description === "string" ? meta.description : typeof meta.input?.prompt === "string" ? meta.input.prompt : "";
      if (prompt.length > 60) prompt = prompt.slice(0, 57) + "...";
    } catch { /* no meta or symlink escape */ }

    try {
      const stat = statSync(guardPath(projectDir, "program.ts"));
      modified = stat.mtime.toISOString().slice(0, 19).replace("T", " ");
    } catch { /* no program.ts or symlink escape */ }

    console.log(`  ${entry.name}  ${prompt}  ${modified}`);
  }
}

export async function showLogs(name: string): Promise<void> {
  const projectDir = resolveProject(name);
  const logsPath = guardPath(projectDir, LATEST_LOG_PATH);

  let raw: string;
  try {
    raw = readFileSync(logsPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      console.log("No logs found.");
      return;
    }
    throw err;
  }

  const content = raw.trim();
  if (!content) {
    console.log("No log entries.");
    return;
  }

  for (const line of content.split("\n")) {
    try {
      const entry = JSON.parse(line);
      const time = new Date(entry.ts).toISOString().slice(11, 19);
      const data = entry.data ? `  ${JSON.stringify(entry.data)}` : "";
      console.log(`[${time}] ${entry.message}${data}`);
    } catch {
      console.log(line);
    }
  }
}

/**
 * Show what a run of a project did, from its journal: the latest run, or the
 * one named. With `list`, show which runs have a journal instead.
 */
export async function showJournal(name: string, options: { run?: string; list?: boolean } = {}): Promise<void> {
  printJournals(resolveProject(name), name, options);
}
