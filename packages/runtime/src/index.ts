// @trama-dev/runtime runner surface — exported via "@trama-dev/runtime/runner"

import { randomUUID } from "crypto";
import { cpSync, readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync, statSync, rmSync } from "fs";
import { join, relative, resolve, sep } from "path";
import { piVersion } from "./pi-adapter.js";
import { onAbort, throwIfAborted } from "./abort.js";
import { createMeter, usageSince, type Meter, type UsageCount } from "./budget.js";
import { LATEST_LOG_PATH } from "./context.js";
import { readProjectMeta } from "./meta.js";
import {
  ensureProjectScaffold, hasProjectMeta, isDirectory, loadConfig, loadProjectConfig, loadState, namesAPath,
  projectNamed, projectsDir, putInProject,
  resolveProject, validateProjectName,
} from "./project.js";
import { OWN_FIXER, OWN_PROGRAMS, OWN_WRITER, resolveRoleProject } from "./own-programs.js";
export { projectsDir, resolveProject, setConfig, validateProjectName } from "./project.js";
import { createBackend, saysOnce, type Backend } from "./runner-backend.js";
import {
  validateProgram, writtenBy, shownPaths, RUNTIME_TYPES,
  runProgram as runHere, replayProgram as replayHere, replayAll as replayAllHere,
  inputMarkOf as markHere, standingChecker, validatorOf,
  tagged, failureOf, type AskedToMake, type Making,
} from "./runner.js";
import {
  installValidatedProgram, keepBeside, META_PUT_BACK, prepareProject,
  rollbackTo, whyNotReplaceable, withTempDir, writtenFrom, type Prepared,
} from "./staging.js";
import { createWorkspace as workspaceHere, ensureWorkspaceDir } from "./workspace.js";
import { parentBridge, remoteWorkspace, withOptions, type Bridge } from "./bridge-client.js";
export { notInARun, withinARun } from "./bridge-client.js";
import { guardPath, identityOf, realRootOf, sameProjectAs } from "./path-guard.js";
import { printJournals, whoChecked } from "./journal-view.js";
import { openJournal } from "./journal.js";
import { messageOf } from "./errors.js";

export type { HistoryRun, HistoryVersion, ProjectCopied, ProjectHistory, RolledBack, VersionMade } from "./runner-types.js";
import type { MakeRequest, ProjectCopied, ProjectHistory, RolledBack, VersionMade } from "./runner-types.js";
import { heldNow, readHistory as historyHere, textIsOf, textOfVersion } from "./history.js";
import { isDeepStrictEqual } from "util";
import { contractOf, fitted, heldIn, markOfHeld, describeProject as describeHere, describeProjects as describeAllHere, type Held } from "./contract.js";
import type { ProjectMeta } from "./meta.js";
import { describeJson, isJsonObject } from "./serializable.js";
import { claimWaitedFor } from "./claim.js";
import type { ProjectDescription } from "./contract.js";
export type { ProjectDescription } from "./contract.js";
export type { Budget, Check, ProgramResult, RunOptions, ReplayOptions, ReplayResult, ReplayAllResult } from "./runner-types.js";
export { failureOf, saidOfCheck } from "./runner.js";
export { requestsWhole } from "./journal-view.js";
import type { ProgramResult, RunOptions, ReplayAllResult, ReplayOptions, ReplayResult, TramaConfig } from "./runner-types.js";
export type { Workspace, ObserveResult } from "./types.js";
import type { Workspace } from "./types.js";

// --- Running a project, making one, and reaching a workspace ---
//
// A program never runs another program, nor makes or changes a project: it
// asks its runner to. So these do their work in this process only when this
// process is not itself a program. Inside one they are calls on the bridge,
// carried out by the one runner that owns every run in the tree — which is
// how it can time them, stop them, count what they use, and see them.

/**
 * Ask this program's runner for something that lasts as long as the call
 * does — a run, a project made. A signal cannot cross the bridge, but what
 * it says can: the runner is told to stop it, and this call still waits for
 * it to be over — the same as outside a program.
 */
async function overBridge<T>(bridge: Bridge, endpoint: string, asked: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
  const id = randomUUID();
  const offStop = onAbort(signal, () => {
    bridge.call("/run/stop", { id }).catch(() => { /* no runner left to tell */ });
  });
  try {
    return await bridge.call(endpoint, withOptions({ id }, asked));
  } finally {
    offStop();
  }
}

/**
 * Refuse a making that names what is out of the asking run's reach (see
 * `Beyond`): the project that checks that run, or fixes it, or a run it is
 * part of. (A name that is no project's is said to be none by what is asked
 * for.)
 */
function withinReach(request: MakeRequest, asked: AskedToMake): void {
  if (!asked.beyond?.size) return;
  let id: string | undefined;
  try { id = identityOf(realRootOf(resolveProject(request.name))); } catch { return; }
  const does = id === undefined ? undefined : asked.beyond.get(id);
  if (does === "validates") throw new Error(`Project ${JSON.stringify(request.name)} is the one that validates this run's project, or that of a run it is part of: what checks a run, fixes it, or validates its project, is not that run's to change.`);
  if (does) throw new Error(`Project ${JSON.stringify(request.name)} is the one that ${does} this run, or a run it is part of: what checks a run, or fixes it, is not that run's to change.`);
}

/** Resolve a role project path relative to this process's cwd before sending it across the bridge (names stay names). */
const resolvedNamed = (name: string | undefined): string | undefined =>
  (typeof name === "string" && namesAPath(name) ? projectNamed(name) : name);

/** How this runner makes or changes a project for a program that asks it to (see Making). */
const making: Making = async (request, asked) =>
  (withinReach(request, asked), request.kind === "rollback") ? rollbackHere(request.name, request.version, asked)
    : request.kind === "copy" ? copyHere(request.from, request.name, { signal: asked.signal })
    : request.kind === "set" ? setHere(request.name, request.key, request.text, asked)
    : request.kind === "version" ? addVersionHere(request.name, request.source, {
      parent: request.parent, detail: request.detail, description: request.description, parameters: request.parameters, returns: request.returns, signal: asked.signal,
    }, asked)
    : request.kind === "create"
      ? createHere(request.name, request.prompt, {
        model: request.model, args: request.args, createWith: request.createWith, program: request.program,
        description: request.description, parameters: request.parameters, returns: request.returns, signal: asked.signal,
      }, asked)
      : updateHere(request.name, request.prompt, {
        from: request.from, install: request.install, updateWith: request.updateWith,
        description: request.description, parameters: request.parameters, returns: request.returns, signal: asked.signal,
      }, asked);

/** Run a project to an outcome: done, yielded, or failed. */
export async function runProgram(options: RunOptions): Promise<ProgramResult> {
  const bridge = parentBridge();
  if (!bridge) return runHere(options, undefined, making);

  const { signal, ...request } = options;
  return overBridge(bridge, "/run/program", {
    ...request,
    // The runner does not share this program's working directory.
    projectDir: resolve(request.projectDir),
    workspaceDir: request.workspaceDir && resolve(request.workspaceDir),
    repairWith: resolvedNamed(request.repairWith),
    checkWith: resolvedNamed(request.checkWith),
  }, signal);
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
  const bridge = parentBridge();
  if (!bridge) return replayHere(options);
  const { signal, ...request } = options;
  // (The runner does not share this program's working directory.)
  return overBridge(bridge, "/project/replay", { ...request, projectDir: resolve(request.projectDir) }, signal);
}

/**
 * Hold a project's program to every run of it that is on record and over:
 * each replayed by itself (see `replayProgram`), and one answer for all —
 * `same`, where every run that could be replayed went as recorded. A record
 * is a test of the way its run went: this is the check for a change that is
 * meant to change nothing.
 */
export async function replayAll(options: Omit<ReplayOptions, "run">): Promise<ReplayAllResult> {
  const bridge = parentBridge();
  if (!bridge) return replayAllHere(options);
  const { signal, ...request } = options;
  return overBridge(bridge, "/project/replay", { ...request, projectDir: resolve(request.projectDir), all: true }, signal);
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
  const bridge = parentBridge();
  if (!bridge) return historyHere(projectDir, options);
  // (The runner does not share this program's working directory.)
  return bridge.call("/project/history", withOptions({ projectDir: resolve(projectDir) }, options));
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
  const bridge = parentBridge();
  if (!bridge) return describeHere(name);
  // (A path is read where the program is — one that begins at the user's home too: the runner is told where it leads.)
  return bridge.call("/project/describe", { name: resolvedNamed(name) });
}

/** The user's projects, by name, and what each says of itself (see `describeProject`): for a program that is to choose among them. */
export async function describeProjects(): Promise<ProjectDescription[]> {
  const bridge = parentBridge();
  if (!bridge) return describeAllHere();
  return bridge.call("/project/describe", {});
}

/**
 * The mark of what a run of a project is started with, where it is asked
 * for with these arguments: the `input` of its line in the project's
 * history. By it a program finds the runs on record that were started with
 * the same — and does not pay for what is there. A program asks its runner
 * for it, as for the history it is held against.
 */
export async function inputMarkOf(projectDir: string, args?: Record<string, unknown>): Promise<string> {
  const bridge = parentBridge();
  if (!bridge) return markHere(projectDir, args);
  return bridge.call("/project/mark", withOptions({ projectDir: resolve(projectDir) }, args === undefined ? {} : { args }));
}

/**
 * Go back to a version of a project's program, by the project's name: the
 * version's text becomes the program again, as a new version. Nothing is
 * run or validated, and nothing else of the project is touched (see
 * `trama history <name>` for the versions there are).
 *
 * A program asks its runner for it, as it does for an update: the project
 * is changed there, and that it was is on the run's record.
 */
export async function rollbackProject(name: string, version: number): Promise<RolledBack> {
  const bridge = parentBridge();
  if (!bridge) return rollbackHere(name, version);
  return overBridge(bridge, "/project/rollback", { name, version });
}

/** What is said of a going back: what the project is at now, and what of it was put back with the program. */
export const saidOfRollback = (name: string, went: RolledBack): string => ("unchanged" in went
  ? `${name} is at version ${went.version} already: nothing was changed.`
  : `${name} is at version ${went.from} again, as version ${went.version}${went.contract === "back" ? ", and takes and gives what it did when that was made" : ""}.`
    + (went.contract === "unknown" ? ` What the project took and gave when version ${went.from} was made is on no record: it takes and gives what it did before this.` : "")
    + ` The program was not run, and nothing else of the project was changed.`);

function rollbackHere(name: string, version: number, asked: Asked = {}): RolledBack {
  const went = rollbackTo(resolveProject(name), version);
  shownUnder(asked.label).log(saidOfRollback(name, went));
  return went;
}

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
    for (const { check } of of) if (check) checkers.set(whoChecked(check), [...(checkers.get(whoChecked(check)) ?? []), check]);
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

  for (const [at, version] of versions.entries()) {
    console.log([`v${version.version}`, version.reason, when(version.at), version.sha256?.slice(0, 8) ?? "(its file is gone)", version.from !== undefined && `from v${version.from}`,
      version.parent !== undefined && `of v${version.parent}`, version.aside && "(beside the program)",
      // (A version is a program and what the project took and gave when it was made: said where that is not what the one before it was made under.)
      at > 0 && versions[at - 1].contract !== version.contract && `takes and gives otherwise than v${versions[at - 1].version}`,
      version.detail && JSON.stringify(oneLine(version.detail, 60)), version.version === current && "← the program now"].filter(Boolean).join("  "));
    told(runs.filter((run) => run.version === version.version));
  }
  // Runs of a program that could not be put on record, or whose version is on record no longer.
  const known = new Set(versions.map((version) => version.version));
  const others = runs.filter((run) => run.version === undefined || !known.has(run.version));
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
  const absolute = ensureWorkspaceDir(dir); // it exists from here on, as it does outside a program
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
    `A program is TypeScript, run as it is. What it has of the runtime it imports from "@trama-dev/runtime" (ctx, agent, tools, workspace): what a run was started with is ctx.input.args, and what the run gives is what the program hands to ctx.done(result), which ends it. Where what was asked cannot be done — an argument that is no good, a model that could not be asked — the program ends the run with ctx.fail(reason): the run has failed with those words, and no fix of the program is asked for, as one is where a program throws.\n\n` +
    `What a project takes and gives is said in its meta.json — "description", "parameters", "returns" — and a run of it is held to that: arguments that do not fit are a run that is not begun, a result that does not fit is a done that failed, and what either has beside what was said is left out, and said. ` +
    `From a command line every argument is text (--arg name=value): where a number, a boolean, an object or a list is declared, text that writes one is read as it (--arg 'opts={"deep": true}'). ` +
    `What a run is given is laid over the project's own arguments — those it was made with (trama create --arg; "input"."args" in its meta.json), which it is also validated with where it names nobody to validate its versions ("validateWith"): a parameter the project has an argument of its own for is never missing from a run of it, required or not. ` +
    `It is written as a Schema is: a field by its kind — "string", "number", "boolean", "object" for an object whatever its fields, "json" for any value (and, where that is the whole of what a project gives, for none) — with what it is after a colon, an object by its fields, a list by the shape of its items in brackets, and a field that may be absent with a "?" at the end of its name:\n` +
    `  { "description": "Counts the words of a text.", "parameters": { "text": "string: the text", "loud?": "boolean" }, "returns": { "words": "number", "lines": [{ "n": "number" }] } }\n` +
    `It is the project's, and not its program's: an update of the program does not change it — unless whoever asks for the update says what it is to be from then on (trama update --contract). A version is a program and what the project took and gave when it was made: trama rollback goes back to both, and a version is run by its number (--at-version) under its own.\n\n` +
    `A program you wrote yourself is made a project by trama create <name> "<what it is for>" --program <file> (with --contract and --arg, as it needs them): it is validated as it is, and is the project's first version — and one that is there is given a version more by trama add-version <name> <file>. A program does the same of its runner: createProject(name, prompt, { program }), addVersion(name, source).\n\n` +
    `Whole programs to start from — a harness, the loop that improves a project, a judge of a run — come with the command line: trama examples.\n\n` +
    `A project is made as a copy of another — one of yours by its name, or a directory that is a project by its path — by trama copy <project> <name>: all that is in it, but the record of its runs. A program does the same of its runner: copyProject(from, name).\n\n` +
    `What stands for a project beside its program — who checks its runs ("checkWith"), who validates its versions ("validateWith"), its model, and its own arguments — is set by trama config --project <name> <key> <value> (an argument of its own by args.<name>). A program does the same of its runner: setForProject(name, key, text). In a run it is the runner that sets it: nothing of what judges the run, and not who checks or validates the run's own project.\n\n` +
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

/** What a project says of itself that is its contract: what it is for, what a run of it takes and gives. */
const CONTRACT = ["description", "parameters", "returns"] as const;
const VALIDATED_WITH = `A project is validated by a run of it with the arguments it is made with: what it requires is to be among them, or written as what may be absent ("name?").`;

/**
 * What whoever wrote a new project's program said, in the meta.json of the
 * copy it worked in (`text`), of what the project takes and gives: of the
 * fields it may say (`may`), those it said. And whether it did more to the
 * file than that (`beyond`) — which is put back, and said.
 */
function proposedIn(text: string | null, may: readonly string[], projectDir: string): { proposal?: Record<string, unknown>; beyond: boolean } {
  let parsed: unknown = null;
  try { if (text !== null) parsed = JSON.parse(text); } catch { /* (No JSON: nothing was said, and the file is put back.) */ }
  if (!isJsonObject(parsed)) return { beyond: true };
  const was = JSON.parse(readFileSync(guardPath(projectDir, "meta.json"), "utf-8")) as Record<string, unknown>;
  const without = (of: Record<string, unknown>) => Object.fromEntries(Object.entries(of).filter(([key]) => !may.includes(key)));
  const said = Object.fromEntries(may.flatMap((field) => (parsed[field] === undefined || parsed[field] === null ? [] : [[field, parsed[field]]])));
  return { ...(Object.keys(said).length > 0 && { proposal: said }), beyond: !isDeepStrictEqual(without(parsed), without(was)) };
}

/**
 * What whoever asks for a version of a project says the project is to take
 * and give with it (`description`, `parameters`, `returns`: what is not said
 * is as the project has it): its meta.json as it is then to be, and what of
 * that a version is made under — where that is not what the project says
 * already. Read now: what is no shape, or requires what the project is not
 * started with, is refused before anything is written or asked of a model.
 */
function saidFor(
  projectDir: string, name: string, meta: ProjectMeta,
  options?: { description?: string; parameters?: Record<string, unknown>; returns?: unknown },
): { meta: ProjectMeta; says?: { text: string; held: Held } } {
  const given = Object.fromEntries(CONTRACT.flatMap((field) => (options?.[field] === undefined || options[field] === null ? [] : [[field, options[field]]])));
  if (!CONTRACT.some((field) => field in given && !isDeepStrictEqual(given[field], (meta as unknown as Record<string, unknown>)[field]))) {
    // (As the project says already: held all the same. One that requires what it has no argument of its own for — a
    // loop that is told its project at every run — cannot be validated, and that is said now, with what to do about
    // it: not once somebody has been asked to write for it.)
    fitsItsOwn(projectDir, meta);
    return { meta };
  }
  const next = { ...meta, ...given } as ProjectMeta;
  contractOf(projectDir, next, `What ${JSON.stringify(name)} is to take and give cannot be read`);
  fitsItsOwn(projectDir, next);
  return { meta: next, says: { text: JSON.stringify(next, null, 2), held: heldIn(next) } };
}

/** A project's own arguments held to what it takes: a project that cannot be run with what it is made with cannot be validated. */
function fitsItsOwn(projectDir: string, meta: ProjectMeta): void {
  // (The runtime's own rule, and its alone: a project that names who validates its versions is run, to be
  // validated, with whatever that project runs it with.)
  if (meta.validateWith != null) return;
  try {
    fitted(projectDir, undefined, meta);
  } catch (err) {
    // (That is said of arguments that do not fit. A meta.json that cannot be read at all says so of itself.)
    const why = messageOf(err);
    throw new Error(why.startsWith("The arguments do not fit") ? `${why}\n${VALIDATED_WITH}` : why);
  }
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
  const bridge = parentBridge();
  if (!bridge) return setHere(name, key, text);
  await overBridge(bridge, "/project/set", { name, key, ...(text !== undefined && { text }) });
}

function setHere(name: string, key: string, text?: string, asked?: Pick<AskedToMake, "line">): void {
  const projectDir = resolveProject(name);
  // (Who judges a project is not said by a run of that project, or by one that run asked for: see `Line`.)
  const [top] = key.split(".");
  if ((top === "checkWith" || top === "validateWith") && asked?.line?.size) {
    const id = identityOf(realRootOf(projectDir));
    if (id !== undefined && asked.line.has(id)) {
      throw new Error(`Project ${JSON.stringify(name)} is the one this run is a run of, or a run it is part of: who checks its runs, and who validates its versions, is not that run's to say.`);
    }
  }
  // (Read, changed and written by one at a time, as the configuration is — see `setConfig`: of two that set an
  // argument each at the same moment, one was lost. The claim is where the project's other claims are.)
  // (Held first, with nothing made: what is refused leaves nothing in the project — not the place its claims are in.)
  saidWith(projectDir, name, key, text);
  mkdirSync(guardPath(projectDir, "history"), { recursive: true });
  const done = claimWaitedFor(guardPath(projectDir, join("history", ".set")), 2_000);
  if (!done) throw new Error(`Something of ${name} is being set by another trama: nothing was set.`);
  try {
    putInProject(projectDir, "meta.json", saidWith(projectDir, name, key, text));
  } finally {
    done();
  }
}

/** A project's meta.json as it is to be with one thing of it set, or taken out: held to what such a thing is, and written by whoever asks. */
function saidWith(projectDir: string, name: string, key: string, text?: string): string {
  const meta = readProjectMeta(projectDir) as ProjectMeta & Record<string, unknown>;
  const [top, arg, ...more] = key.split(".");
  let next: ProjectMeta & Record<string, unknown>;
  if (top === "args" && arg !== undefined && arg !== "" && more.length === 0) {
    const args = { ...(meta.input.args ?? {}) };
    // (Defined, and not assigned: an argument named "__proto__" is a name like any — assigned, it would be nothing, and said to be set.)
    if (text === undefined) delete args[arg]; else Object.defineProperty(args, arg, { value: text, enumerable: true, writable: true, configurable: true });
    next = { ...meta, input: { ...meta.input, args } };
    // Held to what the project takes — what is no number where a number is taken is refused — and not to the project's
    // having all it requires: its own arguments are what a run of it has where the run gives none, they are set one
    // at a time, and what is missing still a run may give. (So every one of them may be absent, for this.)
    const each = isJsonObject(next.parameters)
      ? { ...next, parameters: Object.fromEntries(Object.entries(next.parameters).map(([field, shape]) => [field.endsWith("?") ? field : `${field}?`, shape])) }
      : next;
    const held = fitted(projectDir, undefined, each);
    if (text !== undefined && held.leftOut.includes(arg)) {
      const takes = Object.keys(isJsonObject(meta.parameters) ? meta.parameters : {}).map((each) => each.replace(/\?$/, ""));
      throw new Error(`${name} does not take ${JSON.stringify(arg)}: it takes ${takes.join(", ") || "no arguments"}.`);
    }
    next.input = { ...next.input, args: held.args ?? {} };
  } else if ((top === "checkWith" || top === "validateWith" || top === "model" || top === "provider") && arg === undefined) {
    next = { ...meta };
    if (text === undefined) delete next[top]; else next[top] = text;
    if (top === "checkWith" && text !== undefined) standingChecker(projectDir, text);
    if (top === "validateWith" && text !== undefined) validatorOf(projectDir, next);
    loadProjectConfig(projectDir, next);
  } else {
    throw new Error(`${JSON.stringify(key)} names nothing of a project's that is set here: checkWith, validateWith, model, provider, and an argument of its own (args.<name>).`);
  }
  return JSON.stringify(next, null, 2);
}

// --- Helpers ---

/** Who wrote a candidate — the project that was asked — and what that took of a model, by the count it was made under. */
type Written = { by: string; used: UsageCount; run?: string; journal?: string; what?: "create" | "update" };

/**
 * Leave on a project's record that a program was asked for it and nothing
 * came of the asking — no program, or none that came to be validated — and
 * why: a journal of its own (its purpose "write"), where a journal is looked
 * for. It names the run of whoever was asked (that run's own record has
 * what it did), who that was, and what the writing took. What writing a
 * candidate took is otherwise on record with the candidate's validation,
 * and here there is none. (Where nobody came to be asked — no run of a
 * writer's was begun — nothing is left.)
 */
function writtenForNothing(projectDir: string, config: TramaConfig, by: Written | undefined, why: string, asked: Asked): void {
  if (by?.run === undefined) return;
  const { run, journal: its, what, ...written } = by;
  const journal = openJournal(projectDir, config.journalRuns, { purpose: "write", label: asked.label, parent: asked.parent });
  if (run) journal.note("child", { run, journal: its, purpose: what });
  journal.note("written", written);
  journal.note("end", { result: { status: "failed", reason: why } });
  journal.close();
}

/**
 * What a project is made or changed under where a run's program asked its
 * runner for that (see AskedToMake) — and nothing, where a person or a host
 * did: then it is nobody's but its own.
 */
type Asked = Partial<AskedToMake>;

/**
 * The budget a create or an update is held to, writing the program and
 * validating it together: the config's — or, where a run's program asked
 * for it, that run's and those above it, and not the config's a second time.
 */
const budgetOf = (config: TramaConfig, asked: Asked) => (asked.above ? undefined : config.budget);

/**
 * The backend a create or an update asks: held to its budget, and it is said
 * when that is spent — once, and where a run's program asked, once for that
 * run, in the run's own words: a program may ask for many projects.
 */
function backendFor(config: TramaConfig, asked: Asked, meter: Meter = meterFor(config, asked)) {
  // (Asked for by a run's program, the project is validated by a backend of that run: with the run's variables.)
  return createBackend(config, meter, saysSpent(asked, meter), asked.env);
}

/**
 * How it is said that the budget a create or an update is held to is spent:
 * once for the budget — the asking run's, where a run's program asked; else
 * the making's own — and in the words of whoever has that budget, whoever
 * came up against it: the backend that validates, or the run of the project
 * that writes (which does not say it in words of its own: see `writtenBy`).
 */
function saysSpent(asked: Asked, meter: Meter): (why: string) => void {
  const say = (why: string) => console.warn(tagged(asked.label, `[trama] ${why}`));
  const held = asked.above ?? meter;
  return saysOnce(held, (why) => say(held.spent() ?? why));
}

/** The count a create or an update is made under: writing the program, validating it, and a fix of it in between — whoever is asked for each. */
const meterFor = (config: TramaConfig, asked: Asked): Meter => createMeter(budgetOf(config, asked), asked.above);

/**
 * Who fixes a candidate that fails its validation: the project the
 * configuration names — or, where it names none, the runtime's own fixer
 * (see `ownProgram`). Nobody, where a candidate is not to be fixed.
 */
function fixerOf(config: TramaConfig, attempts: number, say: (line: string) => void): string | undefined {
  return attempts <= 0 ? undefined : resolveRoleProject("repairWith", config.repairWith, { own: OWN_FIXER, say });
}

/** Carry what the agent made beside a program into the project the program is now in, and say what that was. */
function keepPrepared(prepared: Prepared, label?: string): void {
  const say = shownUnder(label);
  let kept: ReturnType<Prepared["keep"]>;
  try {
    kept = prepared.keep();
  } catch (err) {
    // The program is in the project. That what was made beside it cannot be carried over is said, and does not undo that.
    say.warn(`[trama] what was made beside the program, while it was written, could not be carried into the project: ${messageOf(err)}`);
    return;
  }
  const { changed, unmerged } = kept;
  if (changed.length > 0) {
    say.log(`[trama] ${changed.length} path(s) made or changed beside the program, while it was written: ${shownPaths(changed)}`);
  }
  if (unmerged.length > 0) {
    say.warn(`[trama] ${unmerged.length} thing(s) done while the program was written did not reach the project:`);
    for (const { path, why } of unmerged) say.warn(`[trama]   ${path} — ${why}`);
  }
}

/**
 * Validate a candidate for a project: in the project as the agent prepared
 * it, where what the agent made is to be kept — or in the project as it is.
 * `kept` says which: what was validated is what is then to be in the
 * project. The agent's copy is no place to validate in where it is no longer
 * the copy the agent was given (a link put in its place is not followed), or
 * cannot be copied; the candidate is then validated by itself, which is said
 * (see validateProgram).
 */
async function validateCandidate(
  projectDir: string, backend: Backend, candidate: string, config: TramaConfig, prepared: Prepared,
  signal: AbortSignal | undefined, asked: Asked, byItself = false,
  more: { meter?: Meter; reason?: "create" | "update"; writtenBy?: { by: string; used: { calls: number; tokens: number; cost: number } }; says?: string; maxRepairAttempts?: number } = {},
): Promise<{ validated: Awaited<ReturnType<typeof validateProgram>>; kept: boolean }> {
  let as: string | undefined, alone: string | undefined;
  if (config.agentChanges === "keep" && !byItself) {
    try {
      prepared.ready();
      as = prepared.copy;
    } catch (err) {
      alone = messageOf(err);
    }
  }
  const validated = await validateProgram(projectDir, backend, candidate, {
    timeout: config.defaultTimeout,
    maxRepairAttempts: config.maxRepairAttempts,
    journalRuns: config.journalRuns,
    agents: config.agents,
    signal,
    as,
    alone,
    budget: budgetOf(config, asked),
    label: asked.label,
    env: asked.env,
    askedFor: asked.parent && asked.started && { parent: asked.parent, started: asked.started },
    // (A candidate that fails is fixed by whoever the configuration names to fix — or the runtime's own fixer.)
    repairWith: fixerOf(config, more.maxRepairAttempts ?? config.maxRepairAttempts, shownUnder(asked.label).log),
    ...more,
  });
  return { validated, kept: as !== undefined && validated.alone === undefined };
}

/** What is shown of a project being made, under the name of the run that asked for it — if one did, and has one. */
const shownUnder = (label: string | undefined) => ({
  log: (line: string) => console.log(tagged(label, line)),
  warn: (line: string) => console.warn(tagged(label, line)),
});

/**
 * How a project comes by a program that was asked for — a new project's
 * first, or one in the place of another: written off to the side, in a copy
 * of the project; validated; and only then made the project's, with what
 * the agent made beside it where that is kept. The project is written to
 * once there is a program that works. (`written`: told of the candidate
 * before it is validated, for whoever has a use for one that may yet fail.)
 */
async function writeValidateInstall(projectDir: string, how: {
  reason: "create" | "update";
  /** What was asked for, as it is kept on record with the version. */
  prompt: string;
  /** What is said as the validation begins. */
  validating: string;
  config: TramaConfig;
  backend: Backend;
  /** Throws where the project is no longer the directory it was (see sameProjectAs). */
  stillTheProject: () => void;
  signal?: AbortSignal;
  asked: Asked;
  written?: (candidate: string) => void;
  /** Of an update: the text it is written from, where that is a version named and not the program as it is — and which version that is. */
  from?: { text: string; version: number };
  /** Of an update: kept beside the program, on record, and not made the program (`parent`: the version it is written from). */
  beside?: { parent: number | null };
  /** The count all of it is made under (the backend's). */
  meter?: Meter;
  /** The project that writes the program — and, of an update, the program it writes from (see `writtenBy`). Nobody, where the program is handed over. */
  writer?: { project: string; program?: string };
  /**
   * Of a making: the program, where whoever asks for the project hands it
   * over (see `createProject`'s `program`). Nobody is asked to write, and
   * nobody to mend it where it does not run: it is the project's as it was
   * handed over, or there is no project.
   */
  handed?: string;
  /**
   * Of an update: what the project is to take and give with the new program,
   * where whoever asked says (see `saidFor`). Whoever writes finds it in the
   * meta.json of its copy and cannot change it; the candidate is validated
   * under it; and it is the project's with the program, or not at all.
   */
  says?: { text: string; held: Held };
  /**
   * Of a making: what of the project's contract whoever writes may say, in
   * the meta.json of its copy (see `proposedIn`) — and what is done with
   * what it said (`said`): it is made the project's, or thrown out for what
   * is wrong with it; the project's meta.json as it then is comes back.
   */
  proposes?: readonly string[];
  said?: (proposal: Record<string, unknown>) => string;
}): Promise<number> {
  const { config, backend, stillTheProject, signal, asked } = how;
  // Whether what the writing took is on record: with the candidate's validation, once there is one.
  let onRecord = false;
  // Who wrote, what that took, and which run of the writer's it was: for the record, whatever comes of it.
  let by: Written | undefined, writing: { run: string; journal: string } | undefined;
  return withTempDir("trama-gen-", async (privateDir) => {
    const prepared = prepareProject(projectDir, privateDir, how.from?.text);
    if (how.says) prepared.says(how.says.text);
    // Who writes: the project that was found for it, at work in the copy — a run of its own, on its own record. The
    // runtime has no words of its own for a writing: what a model is asked is the writer's. (Nobody, where the
    // program is handed over.)
    let candidate: string;
    if (how.handed !== undefined) candidate = how.handed;
    else {
      const writer = how.writer;
      if (!writer) throw new Error("A program is written by the project that is asked for it, and none was found.");
      const meter = how.meter ?? meterFor(config, asked), before = meter.counted();
      try {
        // (What it makes beside the program is kept where that is kept: not of a version that is kept beside the program.)
        candidate = await writtenBy(writer.project, {
          prompt: how.prompt, ...(writer.program !== undefined && { program: writer.program }), kept: config.agentChanges === "keep" && !how.beside, copy: prepared.copy,
        }, { ...asked, signal, meter, spent: saysSpent(asked, meter), writing: (run, journal) => { if (run) writing = { run, journal }; asked.writing?.(run, journal); } }, how.reason);
      } finally {
        // What it took is said whatever came of it, and is for the record: with the candidate's validation, or by itself.
        by = { by: writer.project, used: usageSince(meter, before), ...(writing && { ...writing, what: how.reason }) };
        if (by.used.tokens > 0) shownUnder(asked.label).log(`[trama] writing the program used ${by.used.tokens} tokens  $${by.used.cost.toFixed(4)}`);
      }
    }
    stillTheProject();
    // What the project says of itself is not its writer's to change: the candidate is validated under what the project
    // says, and nothing of what was done to meta.json where it was written is kept. (A copy that is no longer there is
    // no place anything is tried in, or kept from.)
    // (But at a project's making, what its writer said there of what the project takes and gives is taken first:
    // that much of the file is the writer's to say, once.)
    let changed = false, proposal: Record<string, unknown> | undefined, beyond = true;
    try {
      if (how.proposes?.length) ({ proposal, beyond } = proposedIn(prepared.said(), how.proposes, projectDir));
      changed = prepared.own();
    } catch {
      // (See `ready`: the candidate is then validated by itself — and nothing that was said in a copy that is no longer the copy is taken.)
      proposal = undefined;
    }
    if (changed && beyond) shownUnder(asked.label).warn(META_PUT_BACK);
    how.written?.(candidate);
    if (proposal && how.said) {
      // The project says it from here on: the candidate is validated under it, where it is validated.
      const now = how.said(proposal);
      try { prepared.says(now); } catch { /* (The copy is not used.) */ }
    }

    shownUnder(asked.label).log(how.validating);
    onRecord = true;
    // (A version that is to be kept beside the program is the program's text and no more: it is validated in the
    // project as it is, where it will be run — not with what its writer made beside it, which is not kept.)
    const { validated, kept } = await validateCandidate(projectDir, backend, candidate, config, prepared, signal, asked, how.beside !== undefined, { meter: how.meter, reason: how.reason, ...(by && { writtenBy: by }), ...(how.says && { says: how.says.text }), ...(how.handed !== undefined && { maxRepairAttempts: 0 }) });
    stillTheProject();
    if (how.beside) return keepBeside(projectDir, validated, how.prompt, how.beside.parent, how.says?.held);
    const version = installValidatedProgram(projectDir, validated, how.reason, how.prompt, how.from?.version, how.says);
    if (kept) keepPrepared(prepared, asked.label);
    return version;
  }).catch((err) => {
    // (Of a project that is being made there is no record to leave it on: where the making fails, the project is not.)
    if (!onRecord && how.reason !== "create") writtenForNothing(projectDir, config, by, messageOf(err), asked);
    throw err;
  });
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
  const bridge = parentBridge();
  if (!bridge) return createHere(name, prompt, options);
  const { signal, ...asked } = options ?? {};
  // (A path a program names is named from where the program is: the runner does not share its working directory.)
  if (asked.createWith !== undefined) asked.createWith = resolvedNamed(asked.createWith);
  await overBridge(bridge, "/project/create", withOptions({ name, prompt }, asked), signal);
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
  const bridge = parentBridge();
  if (!bridge) return updateHere(name, prompt, options);
  const { signal, ...asked } = options ?? {};
  // (A path a program names is named from where the program is: the runner does not share its working directory.)
  if (asked.updateWith !== undefined) asked.updateWith = resolvedNamed(asked.updateWith);
  return overBridge(bridge, "/project/update", withOptions({ name, prompt }, asked), signal);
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
  const bridge = parentBridge();
  if (!bridge) return addVersionHere(name, source, options);
  const { signal, ...asked } = options ?? {};
  return overBridge(bridge, "/project/version", withOptions({ name, source }, asked), signal);
}

async function addVersionHere(
  name: string,
  source: string,
  options?: { parent?: number; detail?: string; description?: string; parameters?: Record<string, unknown>; returns?: unknown; signal?: AbortSignal },
  asked: Asked = {},
): Promise<VersionMade> {
  const projectDir = resolveProject(name);
  const refused = (why: unknown) => new Error(`The version is not put on record.\n${messageOf(why)}`);
  const stillTheProject = sameProjectAs(projectDir);
  try {
    if (typeof source !== "string" || source.trim() === "") throw new Error("A version is a program's text, and this is none.");
    throwIfAborted(options?.signal);
    ensureProjectScaffold(projectDir);
    const parent = writtenFrom(projectDir, options?.parent);
    const config = loadProjectConfig(projectDir);
    // What it is made to take and give, where whoever hands it over says: it is validated under that, and kept under it.
    const { says } = saidFor(projectDir, name, readProjectMeta(projectDir), options);
    shownUnder(asked.label).log(`Validating a version of "${name}"...`);
    // (The count it is made under: what a project that validates it uses of a model is counted there.)
    const meter = meterFor(config, asked);
    const validated = await validateProgram(projectDir, backendFor(config, asked, meter), source, {
      meter,
      reason: "version",
      timeout: config.defaultTimeout,
      // (As it was handed over, or not at all: a fix would be another text than the one its writer answers for.)
      maxRepairAttempts: 0,
      journalRuns: config.journalRuns,
      agents: config.agents,
      signal: options?.signal,
      budget: budgetOf(config, asked),
      label: asked.label,
      env: asked.env,
      askedFor: asked.parent && asked.started && { parent: asked.parent, started: asked.started },
      ...(says && { says: says.text }),
    });
    stillTheProject();
    return { version: keepBeside(projectDir, validated, options?.detail, parent, says?.held) };
  } catch (err) {
    throw refused(err);
  }
}

async function createHere(
  name: string,
  prompt: string,
  options?: {
    model?: string; args?: Record<string, unknown>; createWith?: string; program?: string;
    description?: string; parameters?: Record<string, unknown>; returns?: unknown; signal?: AbortSignal;
  },
  asked: Asked = {},
): Promise<void> {
  const say = shownUnder(asked.label);
  validateProjectName(name);
  // (Asked before a project is made: what is no name of a model would be written down as the project's, and no run of it could read that.)
  if (options?.model !== undefined && typeof options.model !== "string") {
    throw new Error(`Invalid model: ${JSON.stringify(options.model)}. A model is named in text.`);
  }
  // The program, where whoever asks hands it over: a text — and then nobody is asked to write one.
  const handed = options?.program ?? undefined;
  if (handed !== undefined && (typeof handed !== "string" || handed.trim() === "")) throw new Error("A project is made of a program's text, and this is none.");
  if (handed !== undefined && options?.createWith != null) {
    throw new Error(`Project ${JSON.stringify(name)} is made of the program that is handed over, or by whoever is asked to write one (createWith): not both.`);
  }
  throwIfAborted(options?.signal);
  const projectDir = join(projectsDir(), name);
  let keepProjectOnFailure = false;
  // What the project is to take and give, where whoever asks says: read now — what is no shape, or requires what the
  // project is not made with, is refused before anything is made, or asked of a model.
  const given = Object.fromEntries(CONTRACT.flatMap((field) => (options?.[field] === undefined || options[field] === null ? [] : [[field, options[field]]])));
  const proposes = CONTRACT.filter((field) => !(field in given));
  // (Its own arguments are an object of them: from a caller that is held to no types, a text would be written as that, and the project be one no run can read.)
  if (options?.args != null && !isJsonObject(options.args)) throw new Error(`The arguments a project is made with are an object of them: got ${Array.isArray(options.args) ? "an array" : `a ${describeJson(options.args)}`}.`);
  const first = { ...given, input: { prompt, args: options?.args ?? {} } } as ProjectMeta;
  contractOf(projectDir, first, `What ${JSON.stringify(name)} is to take and give cannot be read`);
  fitsItsOwn(projectDir, first);

  const config = loadConfig();
  if (options?.model) config.model = options.model;
  // Who writes it: the project the call names, or the configuration — or, with neither, the runtime's own writer, a
  // project among the user's (put there where it is not: see `ownProgram`). Nobody, where the program is handed
  // over — whoever the configuration names. Found before anything is made.
  const writer = handed !== undefined ? undefined
    : resolveRoleProject("createWith", options?.createWith ?? config.createWith, { own: OWN_WRITER, say: say.log });

  mkdirSync(projectsDir(), { recursive: true });
  try {
    // Made here, and only here: whatever bears the name already — a project, a file, a link to nothing — is in the way.
    mkdirSync(projectDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`Project "${name}" already exists.`);
    throw err;
  }
  // The directory made just now is the project: what is done from here on is done to it, and it alone is taken away again.
  const made = identityOf(projectDir);
  const stillTheProject = sameProjectAs(projectDir);

  try {
    ensureProjectScaffold(projectDir);

    const meta = {
      ...first,
      createdAt: new Date().toISOString(),
      piVersion: await piVersion(),
      model: config.model,
      provider: config.provider,
    };
    writeFileSync(guardPath(projectDir, "meta.json"), JSON.stringify(meta, null, 2));

    const meter = meterFor(config, asked);
    const backend = backendFor(config, asked, meter);
    say.log(handed === undefined ? `Generating program for "${name}"...` : `Making "${name}" of the program that was handed over...`);
    // (What the agent is given to look at is the project made here, and no other directory that is at its path by now.)
    stillTheProject();
    await writeValidateInstall(projectDir, {
      reason: "create",
      prompt,
      validating: "Validating program...",
      config, backend, stillTheProject, signal: options?.signal, asked, meter,
      ...(writer !== undefined && { writer: { project: writer } }),
      // (Of a program that is handed over nothing is proposed — what the project takes and gives is what whoever asks says —
      // and nothing is kept of a project it does not make: its author has the text.)
      ...(handed !== undefined ? { handed } : {
      // What whoever writes says the project takes and gives, of what was not said by whoever asked: the project's from here on.
      proposes,
      said: (proposal: Record<string, unknown>) => {
        const says = { ...meta, ...proposal } as ProjectMeta;
        contractOf(projectDir, says, "What was said, in meta.json, of what the project takes and gives cannot be read");
        fitsItsOwn(projectDir, says);
        const text = JSON.stringify(says, null, 2);
        writeFileSync(guardPath(projectDir, "meta.json"), text);
        return text;
      },
      // From here on the project is kept even if validation fails, so the
      // generated program can be inspected and fixed by hand.
      written: (candidate: string) => {
        writeFileSync(guardPath(projectDir, "program.ts"), candidate);
        keepProjectOnFailure = true;
      },
      }),
    });

    say.log(`Created ${name}. Run with: trama run ${name}`);
  } catch (err) {
    if (!keepProjectOnFailure && identityOf(projectDir) === made) {
      rmSync(projectDir, { recursive: true, force: true });
    }
    throw err;
  }
}

async function updateHere(
  name: string,
  prompt: string,
  options?: { from?: number; install?: boolean; updateWith?: string; description?: string; parameters?: Record<string, unknown>; returns?: unknown; signal?: AbortSignal },
  asked: Asked = {},
): Promise<VersionMade> {
  const say = shownUnder(asked.label);
  const projectDir = resolveProject(name);
  let otherwise = false;
  const unchanged = (why: unknown) =>
    new Error(`Update failed — the program is unchanged.\n${messageOf(why)}`);
  const stillTheProject = sameProjectAs(projectDir);
  const beside = options?.install === false;
  // Asked before anything else is done, the project's own preparation included: an update's only
  // use is to replace the program, and where that cannot be done there is nothing to prepare for.
  // (Unless it is to be kept beside the program: then the program is not replaced.)
  const refusal = beside ? null : whyNotReplaceable(projectDir);
  if (refusal) throw unchanged(refusal);
  let version: number;

  // The new program is generated and validated off to the side. The project is
  // only written to once there is a program that works, so a failed update has
  // nothing to undo.
  try {
    throwIfAborted(options?.signal);
    // A hand-written project may never have been run: give it history/ and the rest first.
    ensureProjectScaffold(projectDir);

    // What it is written from: the program as it is — or a version of it that is named, which is to be there.
    // (And where it is to be kept beside the program, what it is written from is on record: put there, where it is not.)
    const from = options?.from === undefined ? undefined : { version: writtenFrom(projectDir, options.from)!, text: textOfVersion(projectDir, options.from) };
    const parent = beside ? from?.version ?? writtenFrom(projectDir) : undefined;
    const originalSource = from?.text ?? readFileSync(guardPath(projectDir, "program.ts"), "utf-8");
    // (A state that cannot be read is said now, and nothing is asked for: whoever writes is shown what the program has kept.)
    loadState(projectDir);
    const meta = readProjectMeta(projectDir);
    // (Who validates it, where the project names somebody: found now — before anybody is asked to write, and paid.)
    validatorOf(projectDir, meta);
    // What the project is to take and give from this version on, where whoever asks says.
    const { says } = saidFor(projectDir, name, meta, options);
    otherwise = says !== undefined && markOfHeld(projectDir, says.held) !== heldNow(projectDir)?.mark;
    const config = loadProjectConfig(projectDir, meta);
    const meter = meterFor(config, asked);
    const backend = backendFor(config, asked, meter);
    // Who writes it: the project the call names, or the configuration — or, with neither, the runtime's own writer, a
    // project among the user's (see `ownProgram`). What the project says it takes and gives, its first prompt, its
    // state: whoever writes has them in the copy it works in, and what it tells a model of them is its own to say.
    const writer = resolveRoleProject("updateWith", options?.updateWith ?? config.updateWith, { own: OWN_WRITER, say: say.log });

    say.log(`Updating "${name}"...`);
    version = await writeValidateInstall(projectDir, {
      ...(from && { from }),
      ...(parent !== undefined && { beside: { parent } }),
      reason: "update",
      prompt,
      validating: "Validating updated program...",
      config, backend, stillTheProject, signal: options?.signal, asked, meter,
      writer: { project: writer, program: originalSource },
      ...(says && { says }),
    });
  } catch (err) {
    throw unchanged(err);
  }

  say.log(beside ? `Version ${version} of ${name} is on record, beside its program. Run with: trama run ${name} --at-version ${version}` : `Updated ${name}. Run with: trama run ${name}`);
  if (otherwise && !beside) say.log(`${name} takes and gives otherwise from version ${version} on (trama describe ${name}).`);
  return { version };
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
  const bridge = parentBridge();
  if (!bridge) return copyHere(from, name, options);
  // (A path a program names is named from where the program is: the runner does not share its working directory.)
  return overBridge(bridge, "/project/copy", { name, from: resolvedNamed(from) }, options?.signal);
}

/** What the runtime makes in a project of its runs: no part of a copy of it. */
const OF_ITS_RUNS = ["logs", "history", "state.json"];

async function copyHere(from: string, name: string, options?: { signal?: AbortSignal }): Promise<ProjectCopied> {
  validateProjectName(name);
  if (typeof from !== "string" || from.trim() === "") throw new Error("A copy is of a project: one of yours by its name, or a directory by its path.");
  const named = projectNamed(from);
  let source: string | undefined;
  try {
    const root = realRootOf(named);
    if (statSync(root, { throwIfNoEntry: false })?.isDirectory() && hasProjectMeta(root) && statSync(join(root, "program.ts"), { throwIfNoEntry: false })?.isFile()) source = root;
  } catch { /* (What cannot be looked at is no project to copy.) */ }
  if (source === undefined) throw new Error(`${named} is no project: a project is a directory with what it says of itself (meta.json) and its program (program.ts).`);
  // (And what it says of itself is to be read: a copy of what no run could read would be a project in name.)
  readProjectMeta(source);
  throwIfAborted(options?.signal);

  const projectDir = join(projectsDir(), name);
  mkdirSync(projectsDir(), { recursive: true });
  try {
    // The name is taken by making its directory, which fails where anything is there: a copy is never laid over a project.
    mkdirSync(projectDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`There is a project named ${JSON.stringify(name)} already: give the copy another name.`);
    throw err;
  }
  const made = identityOf(projectDir);
  try {
    const root = source;
    cpSync(root, projectDir, {
      recursive: true,
      // (A link in it is the link it was: to what is beside it in the copy, and not back into what it was copied from.)
      verbatimSymlinks: true,
      filter: (path) => {
        const within = relative(root, path);
        return !(within !== "" && !within.includes(sep) && (OF_ITS_RUNS.includes(within) || within.startsWith(".trama-")));
      },
    });
  } catch (err) {
    // (The directory made just now, and it alone, is taken away again.)
    if (identityOf(projectDir) === made) rmSync(projectDir, { recursive: true, force: true });
    throw err;
  }
  return { dir: projectDir };
}

export async function listProjects(): Promise<void> {
  const dir = projectsDir();
  if (!existsSync(dir)) {
    console.log("No projects found.");
    return;
  }

  // (What can be run by its name is listed by it: a project reached through a link among them.)
  const entries = readdirSync(dir, { withFileTypes: true })
    .filter(e => isDirectory(join(dir, e.name)));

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
