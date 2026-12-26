// A replay: a program's calls answered from the record of an earlier run.
//
// A run's journal has every call its program made across the bridge, and what
// each was answered. A program is, to a large degree, what its answers make
// it: told the same things, it asks the same things. So a program can be run
// again against a record — each call that is the recorded one answered as it
// was, and not carried out. Nothing is asked of a model, no command runs,
// nothing is written or spent; what comes of it is how far the program went
// the way it had gone, and where it first went another.
//
// It is a dry run, and whole as one: every answer is from the record, so the
// program is consistent with itself (what it reads is what the record says
// was read), and the world is not touched. The moment one call were carried
// out and the next answered from the record, the two could disagree — an
// effect is not on record, only its answer is — so a replay ends where the
// program leaves its record. (Going on for real from there is another thing,
// and not this.)
//
// What is here: reading a record into what can be answered from it
// (`readRecording`), and matching a program's calls to it (`createReplay`).
// The bridge asks it for each call (ipc-server.ts); the runner runs the
// program so (`replayProgram`, in runner.ts).

import { dirname } from "path";
import { journalDirOf, journalIn, readJournalRecords, runsIn, stillBeingWritten } from "./journal.js";
import { projectAt } from "./path-guard.js";
import { isLasting } from "./ipc-protocol.js";
import { decodeRequests } from "./journal-requests.js";
import { canonicalJson, isJsonObject } from "./serializable.js";
import type { ProgramResult } from "./runner-types.js";
import type { OwnTool } from "./agent-backend.js";

/** A call as the record has it, and what it has to answer it with. */
export interface RecordedCall {
  endpoint: string;
  request: unknown;
  /** How it was answered. */
  answer?: { ok: true; result: unknown } | { ok: false; error: string };
  /** Why the record cannot answer it, where it cannot. */
  unanswerable?: string;
  /** The uses of the program's own tools that the agent behind it made, in the order they were asked — and what the program answered each, where it did. */
  tools: Array<{ id: string; name: string; args: unknown; answer?: { failed: boolean; text: string } }>;
  /** Where in the journal it arrived, and where it was answered: a call that arrived before another was answered was in flight with it. */
  arrived: number;
  answeredAt: number;
  /** Which of the program's calls it was matched to, in a replay: the first is 1. */
  number?: number;
}

/** What a replay is made from: one attempt of a recorded run. */
export interface Recording {
  run: string;
  attempt: number;
  /** The program that was recorded, by its hash. */
  program?: string;
  /** What the run was started with. */
  args?: Record<string, unknown>;
  workspace?: string;
  /** The version the run was of, where it was of one that was named and not of the program as it was. */
  version?: number;
  /** Whether the recorded run was granted project-making capability (`ctx.making`). */
  making?: boolean;
  /** Whether the recorded run was started as a child of another run (`head.parent != null`). */
  hasParent?: boolean;
  /** Parent directory where this attempt actually ran when recorded inside a staging copy (e.g., during repair). */
  attemptPlace?: string;
  /** The state the attempt began from. */
  state: Record<string, unknown>;
  /** How the attempt ended: null, where it failed. Undefined where the record does not say. */
  outcome?: ProgramResult | null;
  /** How the run ended. */
  end?: ProgramResult;
  /** Its calls to the world, in the order they arrived. (What a program says to its own run — `ctx.*` — is no part of them.) */
  calls: RecordedCall[];
  /** The record came to its size while the run was going: the calls the run made after that are not on it. */
  full?: true;
}

const NOT_WHOLE = "the record does not have it whole: it was too large to keep";
const UNANSWERED_AT_END = "the record has no answer for it: the run ended before it was answered";

/**
 * Calls that are beside what a replay matches, and are carried out in one:
 * what a program says to its own run (`ctx.*`), and its word that a run it
 * asked for is to stop — which is said of a call, and is no call to the
 * world itself. (In a replay no run is in flight to be stopped.)
 */
export const besideTheRecord = (endpoint: string): boolean =>
  (endpoint.startsWith("/ctx/") && endpoint !== "/ctx/usage") || endpoint === "/run/stop";

export const isModelEndpoint = (endpoint: string): boolean =>
  endpoint === "/agent/complete" || endpoint === "/agent/instruct" || endpoint === "/agent/generate";

/**
 * A value with one directory's path made another's, wherever a text in it
 * has it. A program does not choose where it is run: a replay runs it in a
 * copy, and a fix was recorded in one — so what it asks may have its place
 * in it (a path made from its working directory, a project named beside its
 * own). Both are read as the project's own place before they are held
 * against each other.
 */
function placed(value: unknown, from: string, to: string): unknown {
  if (typeof value === "string") return value.includes(from) ? value.split(from).join(to) : value;
  if (Array.isArray(value)) return value.map((item) => placed(item, from, to));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, held]) => [key, placed(held, from, to)]));
  return value;
}

/**
 * The runs of a project that a replay may be made from without one being
 * named, oldest first: those that are runs (and no validation), and are
 * over. A run that is still going is not among them — its record is not
 * all there yet, and a program that replays its own project would be
 * answered from the run it is in.
 */
export function runsToReplay(projectDir: string): string[] {
  const dir = journalDirOf(projectDir);
  return runsIn(dir).filter((run) => {
    const path = journalIn(dir, run);
    try {
      return !stillBeingWritten(path) && readJournalRecords(path)[0]?.purpose === "run";
    } catch {
      return false; // (gone since it was listed, or not to be read)
    }
  });
}

/**
 * Read the record of a run of the project: the run named — also one that
 * is still going, as far as it has got — or else the latest there is to
 * replay (see `runsToReplay`). Of a run that was repaired, the last
 * attempt: the program that came of it. Throws where there is nothing to
 * replay, or the record does not say what a replay has to begin from.
 */
export function readRecording(projectDir: string, run?: string): Recording {
  const dir = journalDirOf(projectDir);
  if (run !== undefined && !runsIn(dir).includes(run)) {
    throw new Error(`No journal for run ${JSON.stringify(run)}. \`trama journal <name> --list\` shows the runs that have one.`);
  }
  run ??= runsToReplay(projectDir).at(-1);
  if (run === undefined) throw new Error("No run of the project is on record: there is nothing to replay.");
  const records = readJournalRecords(journalIn(dir, run));

  const head = records[0] ?? {};
  const from = records.map((record) => record.kind).lastIndexOf("attempt");
  if (from < 0) throw new Error(`The record of run ${run} has no attempt in it: the run did not come to start its program.`);
  const attempt = records[from];
  if (head.cuts || attempt.cuts) throw new Error(`The record of run ${run} does not have whole what it began from: it was too large to keep.`);
  let state: unknown = attempt.state;
  if (state === undefined) {
    // (Made before the state was kept with the attempt: by 0.8.0 or before, which wrote down in its place how often the
    // state had been kept — `iteration`. A run that had kept none and resumed nothing began with none.)
    if (attempt.iteration !== 0 || attempt.resumed) throw new Error(`The record of run ${run} does not say what state it began from (it was made before that was kept): it cannot be replayed.`);
    state = {};
  }
  if (!isJsonObject(state)) throw new Error(`The record of run ${run} has no state a run can begin from.`);

  const mine = records.slice(from);
  const { whole, notWhole } = decodeRequests(records);
  // An attempt that ran in a copy of the project — a fix that was tried — asked from there: read as asked from the project's place.
  const was = typeof attempt.dir === "string" && attempt.dir !== head.project ? dirname(attempt.dir) : undefined;
  const home = dirname(projectAt(projectDir));
  const inPlace = (request: unknown) => (was === undefined || was === home ? request : placed(request, was, home));
  const placeOf = new Map<number, number>();
  mine.forEach((record, at) => { if (record.kind === "result") placeOf.set(record.seq, at); });
  const calls: RecordedCall[] = [];
  const bySeq = new Map<number, RecordedCall>();
  /** A use of a tool that the record does not have whole — what it was called with, or what the program answered: the call it was made for cannot be answered from the record, as one cut itself cannot. */
  const useNotWhole = (seq: number) => {
    const call = bySeq.get(seq);
    if (!call) return;
    delete call.answer;
    call.unanswerable ??= NOT_WHOLE;
  };
  mine.forEach((record, at) => {
    if (record.kind === "call" && !besideTheRecord(record.endpoint)) {
      const answeredAt = placeOf.get(record.seq), result = answeredAt === undefined ? undefined : mine[answeredAt];
      const call: RecordedCall = {
        endpoint: record.endpoint,
        request: inPlace(record.endpoint === "/agent/complete" ? (whole.get(record.seq) ?? record.request) : record.request),
        tools: [],
        arrived: at,
        answeredAt: answeredAt ?? Infinity,
        ...(record.cuts || result?.cuts || notWhole.has(record.seq) ? { unanswerable: NOT_WHOLE }
          : !result ? { unanswerable: UNANSWERED_AT_END }
          : { answer: result.ok ? { ok: true as const, result: result.result } : { ok: false as const, error: String(result.error) } }),
      };
      calls.push(call);
      bySeq.set(record.seq, call);
    } else if (record.kind === "tool-call") {
      // (What a tool was called with, and what it answered, may have the program's place in it as what it asked may: read the same.)
      bySeq.get(record.seq)?.tools.push({ id: String(record.id), name: String(record.name), args: inPlace(record.args) });
      if (record.cuts) useNotWhole(record.seq);
    } else if (record.kind === "tool-result") {
      const use = bySeq.get(record.seq)?.tools[record.tool - 1];
      if (use) use.answer = record.ok ? { failed: false, text: String(inPlace(String(record.result))) } : { failed: true, text: String(inPlace(String(record.error))) };
      if (record.cuts) useNotWhole(record.seq);
    }
  });

  const exit = mine.find((record) => record.kind === "exit");
  const end = records.find((record) => record.kind === "end");
  return {
    run,
    attempt: Number(attempt.attempt) || 0,
    ...(attempt.program?.sha256 && { program: String(attempt.program.sha256) }),
    ...(isJsonObject(head.args) && { args: head.args }),
    ...(typeof head.workspace === "string" && { workspace: head.workspace }),
    ...(typeof head.version === "number" && { version: head.version }),
    ...(typeof head.making === "boolean" && { making: head.making }),
    ...(head.parent != null && { hasParent: true }),
    ...(was !== undefined && was !== home && { attemptPlace: was }),
    state,
    // (An end that was too large to keep whole is not one another can be held against: the record then does not say.)
    ...(exit && !exit.cuts && !("error" in exit) && { outcome: (exit.outcome ?? null) as ProgramResult | null }),
    ...(end?.result && !end.cuts && { end: end.result as ProgramResult }),
    calls,
    // (Said once, wherever in the run it came to that: in an attempt before this one, too.)
    ...(records.some((record) => record.kind === "full") && { full: true as const }),
  };
}

/** A value as text, whatever order its fields were written in: two that say the same are the same text. */
const said = (value: unknown): string => canonicalJson(value) ?? "undefined";

/** Whether two values say the same. */
export const saysTheSame = (a: unknown, b: unknown): boolean => said(a) === said(b);

const shown = (value: unknown): string => { const text = said(value); return text.length > 140 ? `${text.slice(0, 140)}… (${text.length} characters)` : text; };

/** Where what was asked first differs from what was recorded: the way to it, and what each has there. Nothing, where they say the same. */
function firstDifference(asked: unknown, recorded: unknown, path = ""): string | undefined {
  if (saysTheSame(asked, recorded)) return undefined;
  if (typeof asked === "object" && asked !== null && typeof recorded === "object" && recorded !== null && Array.isArray(asked) === Array.isArray(recorded)) {
    for (const key of new Set([...Object.keys(asked), ...Object.keys(recorded)])) {
      const found = firstDifference((asked as Record<string, unknown>)[key], (recorded as Record<string, unknown>)[key], `${path}/${key}`);
      if (found) return found;
    }
  }
  const where = path || "(the whole of it)";
  if (typeof asked === "string" && typeof recorded === "string") {
    let same = 0;
    while (same < asked.length && asked[same] === recorded[same]) same += 1;
    const about = (text: string) => JSON.stringify(`${same > 30 ? "…" : ""}${text.slice(Math.max(0, same - 30), same + 90)}${text.length > same + 90 ? "…" : ""}`);
    return `${where} at character ${same}: asked ${about(asked)} | recorded ${about(recorded)}`;
  }
  return `${where}: asked ${shown(asked)} | recorded ${shown(recorded)}`;
}

/** A request as it is matched: without what is the client's own way of carrying a call, and no part of what the program asked. */
function matched(endpoint: string, request: unknown): unknown {
  if (!isJsonObject(request)) return request;
  if ("toolsId" in request) return { ...request, toolsId: undefined };
  if ("id" in request && isLasting(endpoint)) return { ...request, id: undefined };
  return request;
}

/** The program has left the record: the call it left at is not answered, and the program is being stopped. */
export class LeftTheRecord extends Error {
  constructor() { super("The program left the record it was being replayed from"); }
}

export interface ForkLiveInfo {
  replayedCalls: number;
  modelCallsReplayed: number;
  divergedAt?: { call: number; endpoint: string; why: string };
}

export interface Replay {
  /** Whether this replay is a prefix-fork that continues live once the prefix ends (`true`), rather than a pure dry-run (`false`). */
  readonly liveAfter?: boolean;
  /** Whether recorded `/workspace/write` and `/tools/write` calls in a `liveAfter` prefix should be mirrored onto disk. */
  readonly reapplyWrites?: boolean;
  /** Whether calls are still being answered from the recording (`false` once a `liveAfter` prefix has handed off to live execution). */
  active(): boolean;
  /**
   * In `liveAfter` mode, returns the next matching `RecordedCall`, or flips `active()` to `false` and returns `undefined`
   * when the prefix slice is exhausted (or on first mismatch when `liveOnMismatch` is enabled). In pure dry-run mode,
   * delegates directly to `take`.
   */
  tryTake(endpoint: string, request: unknown): RecordedCall | undefined;
  /** Translates recorded return payloads back into the live forked workspace/project coordinates in `liveAfter` mode (identity in pure dry-run replay). */
  translateOut<T>(value: T): T;
  /**
   * The recorded call that this call of the program's is: the next the
   * record has, or one that was in flight together with it — such calls
   * may be made again in any order. Throws `LeftTheRecord`, having noted
   * where and why, where the record has no such call or cannot answer it.
   */
  take(endpoint: string, request: unknown): RecordedCall;
  /** The call was answered from the record. */
  answered(call: RecordedCall): void;
  /**
   * What the record has, as it is where the program is run for the replay
   * (`there`) — and what the program says there, as said from its project's
   * place (`here`): see `placed`. What a tool of the program's own is asked
   * again with is the first, and what it answers is held as the second.
   */
  there(value: unknown): unknown;
  here(value: unknown): unknown;
  /** The program has left the record at this call, for this reason — which is noted, the first time; and it throws. */
  leave(call: Pick<RecordedCall, "number" | "endpoint">, why: string): never;
  /** What is to be done when the program leaves the record: once. (The runner stops the program.) */
  whenLeft(then: () => void): void;
  /** How it went, so far. */
  readonly state: {
    recorded: number;
    answered: number;
    modelCallsAnswered: number;
    /** Calls answered though they asked otherwise than was recorded (`loose`). */
    other: Array<{ call: number; endpoint: string; difference: string }>;
    left?: { call: number; endpoint: string; why: string };
  };
}

export interface CreateReplayOptions {
  loose?: boolean;
  place?: { from: string; to: string };
  workspacePlace?: { from: string; to: string };
  untilCall?: number;
  untilModelCall?: number;
  liveAfter?: boolean;
  liveOnMismatch?: boolean;
  trimFailedTail?: boolean;
  reapplyWrites?: boolean;
  onLive?: (info: ForkLiveInfo) => void;
}

const isParentBudgetRefusal = (call: RecordedCall): boolean =>
  isModelEndpoint(call.endpoint) &&
  call.answer !== undefined &&
  !call.answer.ok &&
  /The budget is spent:/i.test(call.answer.error);

const isFailedCall = (call: RecordedCall): boolean =>
  call.answer !== undefined && !call.answer.ok;

function sliceRecordingPrefix(
  calls: RecordedCall[],
  untilCall?: number,
  untilModelCall?: number,
  liveAfter = false,
  trimFailedTail = false,
): RecordedCall[] {
  let limit = calls.length;
  if (liveAfter) {
    // Strip trailing calls that were still in-flight (`answeredAt === Infinity`) / unanswerable when the parent run ended,
    // a terminal parent-budget-refused model call, or (during `replayOnRepair`) trailing failed calls right before the crash.
    while (
      limit > 0 &&
      (calls[limit - 1].unanswerable !== undefined ||
        isParentBudgetRefusal(calls[limit - 1]) ||
        (trimFailedTail && isFailedCall(calls[limit - 1])))
    ) {
      limit -= 1;
    }
  }
  if (untilCall !== undefined) {
    limit = Math.min(limit, Math.max(0, Math.floor(untilCall)));
  }
  if (untilModelCall !== undefined) {
    const targetModels = Math.max(0, Math.floor(untilModelCall));
    if (targetModels === 0) {
      limit = 0;
    } else {
      let seenModels = 0;
      let modelCut = limit;
      for (let i = 0; i < limit; i++) {
        if (isModelEndpoint(calls[i].endpoint)) {
          if (liveAfter && (calls[i].unanswerable === UNANSWERED_AT_END || isParentBudgetRefusal(calls[i]))) {
            modelCut = i;
            break;
          }
          seenModels += 1;
          if (seenModels >= targetModels) {
            modelCut = i + 1;
            break;
          }
        }
      }
      limit = Math.min(limit, modelCut);
    }
  }
  return calls.slice(0, limit);
}

/**
 * Match a program's calls to a recording. `loose`: a call is answered
 * wherever its endpoint is the recorded one, whatever it asks — which asks
 * not "does the program ask the same" but "does it get through what was
 * answered" — and each request that was other is noted. `place`: where the
 * program is run for the replay, and where its project is — what it asks is
 * read as asked from there (see `placed`).
 */
export function createReplay(recording: Recording, options: CreateReplayOptions = {}): Replay {
  const liveAfter = options.liveAfter === true;
  const sliced = (options.untilCall !== undefined || options.untilModelCall !== undefined || liveAfter)
    ? sliceRecordingPrefix(recording.calls, options.untilCall, options.untilModelCall, liveAfter, options.trimFailedTail === true)
    : [...recording.calls];
  const pending = [...sliced];
  const reapplyWrites = liveAfter && options.reapplyWrites !== false;
  const state: Replay["state"] = { recorded: sliced.length, answered: 0, modelCallsAnswered: 0, other: [] };
  let taken = 0, then = () => {};
  let isLiveNow = liveAfter && pending.length === 0;
  let notifiedLive = false;

  const notifyLive = (divergedAt?: ForkLiveInfo["divergedAt"]) => {
    isLiveNow = true;
    if (!notifiedLive) {
      notifiedLive = true;
      options.onLive?.({
        replayedCalls: state.answered,
        modelCallsReplayed: state.modelCallsAnswered,
        ...(divergedAt !== undefined && { divergedAt }),
      });
    }
  };
  if (isLiveNow) notifyLive();

  const { place, workspacePlace } = options;
  const attemptPlace = recording.attemptPlace;
  const hasPlace = () => place !== undefined && place.from !== "" && place.to !== "" && place.from !== place.to;
  const hasAttemptPlace = () =>
    attemptPlace !== undefined && attemptPlace !== "" && place !== undefined && place.to !== "" && attemptPlace !== place.to;
  const hasWsPlace = () =>
    workspacePlace !== undefined && workspacePlace.from !== "" && workspacePlace.to !== "" && workspacePlace.from !== workspacePlace.to;
  const toRecordedCoords = (v: unknown): unknown => {
    let out = v;
    if (hasWsPlace()) out = placed(out, workspacePlace!.from, workspacePlace!.to);
    if (hasPlace()) out = placed(out, place!.from, place!.to);
    if (hasAttemptPlace()) out = placed(out, attemptPlace!, place!.to);
    return out;
  };
  const toCurrentCoords = (v: unknown): unknown => {
    let out = v;
    if (hasWsPlace()) out = placed(out, workspacePlace!.to, workspacePlace!.from);
    if (hasPlace()) out = placed(out, place!.to, place!.from);
    return out;
  };

  const matchInWindow = (endpoint: string, asked: unknown) => {
    const window: RecordedCall[] = [];
    let firstAnswered = Infinity;
    for (const call of pending) {
      if (call.arrived > firstAnswered) break;
      window.push(call);
      firstAnswered = Math.min(firstAnswered, call.answeredAt);
    }
    const sameAs = (call: RecordedCall) => call.endpoint === endpoint && (call.unanswerable === NOT_WHOLE || saysTheSame(asked, matched(endpoint, call.request)));
    const found = window.find(sameAs) ?? (options.loose ? window.find((call) => call.endpoint === endpoint) : undefined);
    return { found, sameAs };
  };

  const describeMismatch = (endpoint: string, asked: unknown): string => {
    const [next] = pending;
    return !next ? `the record has no more calls${recording.full ? ": it came to its size while the run was going, and what the run asked after that is not on it" : ""}`
      : next.endpoint !== endpoint ? `another call: asked ${endpoint} | recorded ${next.endpoint}`
      : firstDifference(asked, matched(endpoint, next.request)) ?? "it is not what was recorded";
  };

  const replay: Replay = {
    liveAfter,
    reapplyWrites,
    state,
    active: () => !isLiveNow && !state.left,
    here: toRecordedCoords,
    there: toCurrentCoords,
    translateOut: <T>(value: T): T => (liveAfter ? (toCurrentCoords(value) as T) : value),
    whenLeft(what) { then = what; if (state.left) what(); },

    leave(call, why) {
      if (!state.left) {
        state.left = { call: call.number ?? taken + 1, endpoint: call.endpoint, why };
        then();
      }
      throw new LeftTheRecord();
    },

    tryTake(endpoint, request) {
      if (!liveAfter) return replay.take(endpoint, request);
      if (isLiveNow || pending.length === 0) {
        notifyLive();
        return undefined;
      }
      const asked = matched(endpoint, replay.here(request));
      const { found, sameAs } = matchInWindow(endpoint, asked);
      if (!found || found.unanswerable) {
        const why = !found ? describeMismatch(endpoint, asked) : found.unanswerable!;
        const trailingUnanswered = Boolean(
          found &&
          found.unanswerable === UNANSWERED_AT_END &&
          pending.every((c) => c.answeredAt === Infinity),
        );
        if (options.liveOnMismatch || trailingUnanswered) {
          pending.length = 0;
          notifyLive({ call: taken + 1, endpoint, why });
          return undefined;
        }
        if (!found) return replay.leave({ endpoint }, why);
        found.number = taken += 1;
        pending.splice(pending.indexOf(found), 1);
        return replay.leave(found, why);
      }
      found.number = taken += 1;
      pending.splice(pending.indexOf(found), 1);
      if (!sameAs(found)) state.other.push({ call: found.number, endpoint, difference: firstDifference(asked, matched(endpoint, found.request)) ?? "" });
      return found;
    },

    take(endpoint, request) {
      // (After it has left, a program is being stopped: nothing more of it is answered.)
      if (state.left) throw new LeftTheRecord();
      const asked = matched(endpoint, replay.here(request));
      const { found, sameAs } = matchInWindow(endpoint, asked);
      if (!found) {
        return replay.leave({ endpoint }, describeMismatch(endpoint, asked));
      }
      found.number = taken += 1;
      pending.splice(pending.indexOf(found), 1);
      if (found.unanswerable) return replay.leave(found, found.unanswerable);
      if (!sameAs(found)) state.other.push({ call: found.number, endpoint, difference: firstDifference(asked, matched(endpoint, found.request)) ?? "" });
      return found;
    },

    answered(call) {
      state.answered += 1;
      if (isModelEndpoint(call.endpoint)) state.modelCallsAnswered += 1;
      if (liveAfter && pending.length === 0) notifyLive();
    },
  };
  return replay;
}

/**
 * What is done again of an agent call that is answered from the record: the
 * tools of the program's own that the agent called. The program is asked
 * what it was asked, in the order it was asked — so that what its tools do
 * in the program is done, as it was — and what each answers is held against
 * what it answered: a tool that answers otherwise is the program leaving its
 * record.
 */
export async function askAgain(replay: Replay, call: RecordedCall, own: OwnTool[] | undefined): Promise<void> {
  const told = ({ failed, text }: { failed: boolean; text: string }) => `${failed ? "failed, " : ""}${JSON.stringify(text.length > 120 ? `${text.slice(0, 120)}…` : text)}`;
  for (const use of call.tools) {
    const tool = own?.find((one) => one.name === use.name);
    if (!tool) replay.leave(call, `the record has its tool ${JSON.stringify(use.name)} asked, and the call has no such tool of the program's now`);
    // (A use nobody waited for has no answer on record, and was no part of what the program was told to the end.)
    if (!use.answer) continue;
    // (Asked where the program is run now, and what it says read as said from its project's place: see `Replay.there`.)
    const answer = await tool!.run(replay.there(use.args), use.id);
    const now = { failed: answer.failed === true, text: String(replay.here(answer.text)) };
    if (now.failed !== use.answer.failed || now.text !== use.answer.text) {
      replay.leave(call, `its tool ${JSON.stringify(use.name)} answered otherwise: ${told(now)} | recorded ${told(use.answer)}`);
    }
  }
}
