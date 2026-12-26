// The loop, as a program: one round of it a run. It holds a project's program against the one an update
// writes — by a judge, on inputs that are said — and keeps the better: the new one is made the program, or the
// program stays what it is.
//
// trama has the facts and the moves: every run of a project leaves a line in its history, with the version it
// was of and what its check said (`readHistory`); a version is written and kept beside the program
// (`updateProject` with `install: false`), run by its number (`runProgram` with `version`), and made the program
// (`rollbackProject`). So the new one is judged before it is the program: the project never holds a program
// that was not yet judged, and a round that comes to nothing leaves nothing to undo. Which version is the
// better is said here, in `better`, and nowhere else. It is a starting point, to be copied and changed.
//
// It is for a project that is given arguments and ends with a result: its runs are made in place, one after
// another. A run that uses up what it works on — a harness, doing a task in a codebase — is given a fresh copy
// of it each time (`from`): the project then works in its run's workspace, and is itself left as it is.

import { join } from "node:path";
import { ctx, tools } from "@trama-dev/runtime";
import { formatRunDigest, inputMarkOf, readHistory, resolveProject, rollbackProject, runProgram, summarizeJournal, updateProject } from "@trama-dev/runtime/runner";
import type { HistoryRun, HistoryVersion, ProjectHistory } from "@trama-dev/runtime/runner";

type Input = Record<string, unknown>;
/** What a judge said of one run. (A score that was not given is none: 0.) */
interface Verdict { ok: boolean; score: number; notes?: string; trace?: string; crashed?: boolean; used?: { cost: number; tokens: number; calls: number } }
/** What it said of some runs, together: how many were found good, of how many, and their mean score. */
interface Tally { ok: number; of: number; score: number }

/**
 * How much oftener a version's runs were found good than another's: more than 0, 0 where as often, less where less
 * often. By the part of them that were, and not by how many: the two are of unlike numbers of runs where a version's
 * were made again (`confirm`) — three good of eight is not more than two of four. (Held crosswise, so that as often is
 * exactly that.)
 */
const oftener = (is: Tally, was: Tally): number => is.ok * was.of - was.ok * is.of;
/** The rule. A version is kept where a larger part of its runs was found good; where as large a part was, where their mean score is higher (by more than `margin`). A tie goes to the one before: it is the one that is known. */
const better = (is: Tally, was: Tally, margin: number): boolean => oftener(is, was) > 0 || (oftener(is, was) === 0 && is.score > was.score + margin);
/**
 * The rule where it is the score that is to be improved — what a run uses, say — and that the work is good is a
 * condition (`by=score`): the mean score is higher by more than `margin`, and not a smaller part of the runs was
 * found good. That part is counted over all the runs there are, those of inputs that are shown too: it takes many
 * runs to see that a version is a little less often right, and every run is one. (See `partGood`.)
 */
const betterByScore = (is: Tally, was: Tally, isGood: number, wasGood: number, margin: number): boolean =>
  is.score > was.score + margin && isGood >= wasGood - 1e-9;

// What it is told (its arguments — as `--arg`s, where a list is written as JSON, or in the meta.json of this project):
//   project   the project to improve, by its name among the user's projects
//   check     the project that judges a run of it (see examples/check-by-command), by its name
//   inputs    what to run it on: a list of arguments. What is found wanting of these is shown to the model.
//   heldBack  more of them, never shown: where there are any, they alone decide. (A program can be written to
//             the inputs its writer was told of. What decides is to be out of reach of what is decided on.)
//   runs      how many runs of each input (1). One run does not rank two versions: the same program, on the
//             same input, is found good one time and not the next.
//   ask       what is wanted, in words — beside what was found wanting, or where nothing was.
//   from      what a run works on, where that is not the project itself: a directory, copied afresh for every run
//             and handed to it as its workspace (and to the judge, as where the work is). `{name}` in it stands
//             for the input's argument of that name: from=/tasks/{task}, for inputs that say which task.
//   by        how a version is found the better: `good` (as said above: how often, then the score) or `score`
//             (the score, provided it is no less often good — where it is what a run uses that is to be improved).
//   margin    by how much a mean score has to be higher (0). A score that is measured is never a tie: without a
//             margin, a version no different is kept one round in two.
//   confirm   how many times the runs that decide are made again where a version passes (0), and counted with
//             the first: it is kept where it passes by all of them. What chose a version is the runs in which it
//             looked best — it is to be kept for more than those.
//   atMost    how many times what a run of the earliest version uses a run of the new version may use, at the
//             most (no limit without it): a version that is oftener right can be right at any price, and this
//             is where the price is said. Of the earliest version of which runs of these inputs are on record —
//             not of the program as it is: held to that, round after round, each version kept could use as
//             much again as the one before it. By the runner's own count, which every run's line in the
//             project's history has — by cost, or by tokens where a run has no cost. (See `usesOf`.)
//   atMostOf  the version that price is of, by its number, where it is to be another than the earliest.
//   tell      which runs the writer is told of: `wanting` (those found not good) or `all` (what the judge said
//             of the good ones too — where what is wanted is not that they be good, that is all there is to go by).
//   write     who writes the update: a project, by its name (see examples/write-by-harness) — else whoever the
//             configuration names, or the writer that comes with trama. (Who writes is told what this loop tells, in the words it tells it:
//             what more a writer may read — the project's history, the records of its runs — is for it to be told there.)
const given = ctx.input.args as { project?: unknown; check?: unknown; inputs?: unknown; heldBack?: unknown; runs?: unknown; ask?: unknown; from?: unknown; by?: unknown; margin?: unknown; confirm?: unknown; atMost?: unknown; atMostOf?: unknown; tell?: unknown; write?: unknown };
// (What it is told that will not do ends the run as failed, in these words — ctx.fail: nothing is wrong with the
// loop, and a fix of it is not what is wanted.)
const listOf = async (what: unknown, name: string): Promise<Input[]> => {
  let list: unknown;
  try { list = typeof what === "string" ? JSON.parse(what) : what ?? []; } catch { /* (No JSON: no list.) */ }
  if (!Array.isArray(list) || list.some((each) => each === null || typeof each !== "object" || Array.isArray(each))) return ctx.fail(`"${name}" is to be a list of arguments: [{ … }, { … }].`);
  return list as Input[];
};
const inputs = await listOf(given.inputs, "inputs"), heldBack = await listOf(given.heldBack, "heldBack");
const runs = Number(given.runs ?? 1);
const ask = typeof given.ask === "string" && given.ask.trim() !== "" ? given.ask.trim() : undefined;
const from = typeof given.from === "string" && given.from.trim() !== "" ? given.from.trim() : undefined;
const { project, check } = typeof given.project === "string" && typeof given.check === "string"
  ? { project: given.project, check: given.check }
  : await ctx.fail('It is not said which project to improve, or which checks it: "project" and "check", each by its name.');
if (inputs.length + heldBack.length === 0) await ctx.fail('It is not said what to run the project on: "inputs", a list of arguments.');
if (!Number.isInteger(runs) || runs < 1) await ctx.fail('"runs" is how many runs of each input: 1 or more.');
const by = given.by ?? "good", tell = given.tell ?? "wanting";
const write = typeof given.write === "string" && given.write.trim() !== "" ? given.write.trim() : undefined;
const margin = Number(given.margin ?? 0), confirm = Number(given.confirm ?? 0);
const atMost = given.atMost === undefined || given.atMost === "" ? undefined : Number(given.atMost);
const atMostOf = given.atMostOf === undefined || given.atMostOf === "" ? undefined : Number(given.atMostOf);
if (by !== "good" && by !== "score") await ctx.fail('"by" is how a version is found the better: good, or score.');
if (!(margin >= 0) || !Number.isFinite(margin)) await ctx.fail('"margin" is by how much a mean score is to be higher: 0 or more.');
if (!Number.isInteger(confirm) || confirm < 0) await ctx.fail('"confirm" is how many times the runs that decide are made again: 0 or more.');
if (atMost !== undefined && !(atMost > 0 && Number.isFinite(atMost))) await ctx.fail('"atMost" is how many times what a run of the earliest version uses a run of the new version may use: more than 0.');
if (atMostOf !== undefined && !(Number.isInteger(atMostOf) && atMostOf >= 1)) await ctx.fail('"atMostOf" is the version a price is of, by its number: 1 or more.');
if (tell !== "wanting" && tell !== "all" && tell !== "traces" && tell !== "all+traces") {
  await ctx.fail('"tell" is which runs the writer is told of: wanting, all, traces, or all+traces.');
}
const withTraces = tell === "traces" || tell === "all+traces";
const tellGood = tell === "all" || tell === "all+traces";

/** A project of the user's, by its name — or the round's end, in words: a name that is no project's is no fault of this program, to be fixed. */
const named = async (what: string, name: string): Promise<string> => {
  try { return resolveProject(name); } catch (err) { return ctx.fail(`"${what}" names no project among yours: ${(err as Error).message}`); }
};
const dir = await named("project", project), judge = await named("check", check);
const all = [...inputs, ...heldBack];
// Rollbacks may reuse a verdict only under the same input/output contract.
function identity(version?: HistoryVersion): string | undefined {
  if (!version?.sha256) return undefined;
  return version.contract ? `${version.sha256}:${version.contract}` : version.sha256;
}
/** Whether an input, by its place among them all, is one that decides: those held back, where there are any — else every one. */
const decides = (n: number): boolean => heldBack.length === 0 || n >= inputs.length;

/** A check that could not be made: there is nothing to decide by. */
class NoVerdict extends Error {}
/**
 * A run that failed, and failed again when it was made again. What failed it is not known here — the program, or
 * what is around it: a model that could not be reached fails a run as a fault of the program does. Of a version
 * that is being tried there is then nothing to decide by: it is not found worse for it.
 */
class RunFailed extends Error { shown = false; on: Input | undefined; }
/** The runs of this round that failed and were made again. */
let remade = 0;

/**
 * What this loop keeps from one round to the next (its state): words, and nothing else. What the judge said, whole,
 * of the runs it made of the program as it is — a project's history keeps the beginning of a verdict's notes, and
 * what comes after is often what a writer can act on. By the program's text, then by the mark of the input; of
 * inputs that are shown.
 *
 * And what a run of a version said as it failed, where it failed twice and nothing was decided: of that a line of
 * history has the first line, which seldom says what failed. By the text of the program the version was written
 * from, then by the version; of a run of an input that may be shown. (Of one that is held back, nothing: a program
 * can say as it fails what it was started with.)
 *
 * It keeps no list of what it tried, nor of what it decided: which versions were written from the program, and what
 * the runs of each came to, is on the project's record — see `writtenBefore`.
 */
const kept = ctx.state as {
  notes?: Record<string, Record<string, string[]>>;
  said?: Record<string, Record<string, string>>;
  heldBack?: Record<string, Record<string, Record<string, Verdict[]>>>;
};
kept.notes ??= {};
kept.said ??= {};
/** What a run of the version this round wrote said as it failed twice, where it did and may be told. */
let saidAsItFailed: { version: number; said: string } | undefined;
/** The notes of a verdict from the record, whole where this loop heard them itself: the record's are their beginning. */
const whole = (notes: string | undefined, text: string | undefined, mark: string): string | undefined => {
  if (notes === undefined || text === undefined || !notes.endsWith("…")) return notes;
  return [...(kept.notes![text]?.[mark] ?? [])].reverse().find((heard) => heard.startsWith(notes.slice(0, -1))) ?? notes;
};

/** The most of a text, in what a run was started with, that whoever writes is told. */
const MOST_OF_A_TEXT = 300;
/**
 * What a run was started with, as whoever writes is told it: whole, but for its long texts — each told by its
 * beginning and its length, wherever in the input it is. (An input may carry a program whole: it does where the
 * project that is improved is one that writes programs. Told whole of every run, that is most of what a writer
 * reads, and says nothing its beginning does not.)
 */
const startedWith = (input: Input | undefined): string =>
  JSON.stringify(input, (_, value) => (typeof value === "string" && value.length > MOST_OF_A_TEXT ? `${value.slice(0, MOST_OF_A_TEXT)}… (${value.length} characters)` : value));

const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
/** Resolve the task directory for one input before looking for a cached verdict. */
async function sourceOf(input: Input): Promise<string | undefined> {
  if (from === undefined) return undefined;
  const lacks = [...from.matchAll(/\{(\w+)\}/g)].map(([, key]) => key).find((key) => (typeof input[key] !== "string" || input[key] === "") && typeof input[key] !== "number");
  if (lacks !== undefined) await ctx.fail(`"from" has {${lacks}}, and an input has no such argument to put there.`);
  return from.replace(/\{(\w+)\}/g, (_, key: string) => String(input[key]));
}

// Read task contents through the bridge so replay uses the original fingerprint.
// Resolve the source directory itself, but never follow links within a task.
// When a link or special file makes the comparison ambiguous, skip reuse.
const fingerprint = `
  const fs = require("node:fs"), path = require("node:path");
  const hash = require("node:crypto").createHash("sha256");
  const root = fs.realpathSync(process.argv[2] ?? process.argv[1]);
  const chunk = Buffer.alloc(65536);
  function visit(name) {
    const file = path.join(root, name), stat = fs.lstatSync(file);
    if (!stat.isFile() && !stat.isDirectory()) process.exit(0);
    hash.update(JSON.stringify([name, name ? stat.mode : null, stat.isFile() ? stat.size : null]));
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(file).sort()) visit(path.join(name, child));
    } else {
      const fd = fs.openSync(file, "r");
      try {
        let n;
        while ((n = fs.readSync(fd, chunk)) > 0) hash.update(chunk.subarray(0, n));
      } finally { fs.closeSync(fd); }
    }
  }
  hash.update(JSON.stringify(fs.realpathSync(process.argv[1])));
  visit("");
  console.log(hash.digest("hex"));
`;
const fingerprintCommand = (source: string, copy?: string) =>
  `${quoted(process.execPath)} --input-type=commonjs -e ${quoted(fingerprint)} -- ${quoted(source)}${copy ? " " + quoted(copy) : ""}`;
const tasks = new Map<Input, { source: string; mark?: string }>();
for (const input of all) {
  const source = await sourceOf(input);
  if (source === undefined) continue;
  const result = await tools.shell(fingerprintCommand(source), { timeout: 600_000 });
  if (result.exitCode !== 0) await ctx.fail(`A fresh copy of ${source} could not be made: ${result.stderr.trim()}`);
  tasks.set(input, { source, mark: result.stdout.trim() || undefined });
}

const keyOf = (input: string, workspace?: string) => workspace ? `${input}:${workspace}` : input;
const runKey = (run: HistoryRun) => run.workspaceMark === null ? undefined : keyOf(run.input, run.workspaceMark);
async function inputKey(input: Input) {
  const task = tasks.get(input);
  return keyOf(await inputMarkOf(dir, input), task && (task.mark ?? "uncomparable"));
}

async function fresh(input: Input, name: string): Promise<string | undefined> {
  const task = tasks.get(input);
  if (!task) return undefined;
  const { source } = task;
  // (What is in it, into a directory made for it: named so, a link to a directory is copied as what it leads to — and
  // not as a link, which would have the run at work on the thing itself.)
  // A writer may spend minutes between the two evaluations. Never label a
  // newer task copy with the baseline fingerprint.
  const verify = task.mark ? ` && ${fingerprintCommand(source, name)}` : "";
  const made = await tools.shell(`rm -rf ${quoted(name)} && mkdir -p ${quoted(name)} && cp -R ${quoted(source)}/. ${quoted(name)}${verify}`, { timeout: 600_000 });
  if (made.exitCode !== 0 || (task.mark && made.stdout.trim() !== task.mark)) {
    // (What there is of it is not left there: to say so is this program's end.)
    await tools.shell(`rm -rf ${quoted(name)}`, { timeout: 600_000 }).catch(() => {});
    await ctx.fail(`A fresh copy of ${source} could not be made: ${made.stderr.trim() || "the task changed during this round"}`);
  }
  return join(process.cwd(), name);
}

/**
 * Whether a verdict on record is the judge's, as the judge is now: made by the project it is, with the program it has
 * (by its text) and started with what it is started with of its own — the arguments its meta.json says, by their
 * mark: a judge by a command has its command there. A verdict from before either was changed is another judge's
 * word, and held against this one's it would say nothing of the program. (That is what a record knows a judge by.
 * The model that serves it, and what files it reads beside its program, are not in it.) (The judge's program is on record once it
 * has checked anything: until then no verdict is its own.)
 */
async function theJudgeNow(): Promise<(said: { by: string; program?: string; with?: string }) => boolean> {
  const judging = await readHistory(judge, { runs: 0 });
  const program = judging.versions.find((version) => version.version === judging.current)?.sha256;
  // (A judge whose meta.json cannot be read has no mark, and no verdict on record is taken for its own: the runs are
  // made, their checks cannot be, and the round says so — as of any check that could not be made.)
  const own = await inputMarkOf(judge).catch(() => undefined);
  return (said) => program !== undefined && own !== undefined && said.by === judge && said.program === program && said.with === own;
}

// The runner records an unversioned program as "found" on its first run.
// Only that first live entry can own the baseline verdicts and their notes.
function baselineAt(start: ProjectHistory, end: ProjectHistory): HistoryVersion | undefined {
  if (end.current === undefined) return undefined;
  if (start.current !== undefined) {
    return start.current === end.current ? end.versions.find(v => v.version === end.current) : undefined;
  }
  const first = end.versions.slice(start.versions.length).find(v => !v.aside);
  return first?.reason === "found" && first.version === end.current ? first : undefined;
}

/**
 * The verdicts on the project's program as it is now: `runs` of them for each input. Taken from the project's
 * history where they are there — runs of this program, started with this input, checked by this judge as it is
 * now — and by a run where they are not. So a round after another pays for no run that was made.
 *
 * "This program" is told by text and contract: a version gone back to is the program it was
 * under a new number, and the verdicts on it are its verdicts still.
 *
 * `tried`: of that version — one kept beside the program, by its number — and not of the program.
 *
 * `again`: made again, to confirm — of the inputs that decide only, and by new runs alone: nothing from the record.
 *
 * A run that fails is made again, once, and it is the second that counts: what fails a run is not always its
 * program. Where that fails too: of the program as it is, it is a run found wanting, and what it said as it failed
 * is what there is to mend; of a version that is being tried, nothing is decided — RunFailed.
 */
async function judgeIdentityKey(): Promise<string | undefined> {
  const judging = await readHistory(judge, { runs: 0 });
  const program = judging.versions.find((version) => version.version === judging.current)?.sha256;
  const own = await inputMarkOf(judge).catch(() => undefined);
  return program !== undefined && own !== undefined ? `${judge}:${program}:${own}` : undefined;
}

async function verdicts(history: ProjectHistory, tried?: number, again = 0): Promise<Verdict[][]> {
  const thisJudges = await theJudgeNow();
  // The versions that are the program as it is now — or the version that is tried: the one it is, and any before it with the same text.
  const of = tried ?? history.current;
  const text = identity(history.versions.find((version) => version.version === of));
  const same = new Set(history.versions.filter((version) => text !== undefined && identity(version) === text).map((version) => version.version));
  const each: Verdict[][] = [], heard: Array<[string, string]> = [], heldHeard: Array<[string, Verdict]> = [];
  let jKey = await judgeIdentityKey();
  let observedQuarantineIdentity: string | undefined;
  for (const [n, input] of all.entries()) {
    if (again > 0 && !decides(n)) { each.push([]); continue; }
    const isHeldBack = n >= inputs.length;
    const quarantine = withTraces && isHeldBack;
    const liveHistory = quarantine && text === undefined ? await readHistory(dir, { runs: 0 }) : history;
    const activeOf = tried ?? liveHistory.current;
    const activeText = text ?? identity(liveHistory.versions.find((v) => v.version === activeOf)) ?? observedQuarantineIdentity;
    const mark = await inputKey(input);
    const cachedHeld = quarantine && again === 0 && jKey !== undefined && activeText !== undefined
      ? (kept.heldBack?.[jKey]?.[activeText]?.[mark] ?? []).slice(-runs)
      : [];
    const found: Verdict[] = [];
    if (quarantine) {
      found.push(...cachedHeld);
    } else if (again === 0 && of !== undefined) {
      const matchingRuns = history.runs
        .filter((run) => run.version !== undefined && same.has(run.version) && run.ended === undefined && runKey(run) === mark)
        .flatMap((run) => {
          const said = run.check;
          return said && thisJudges(said) && said.ok !== undefined ? [{ run: run.run, ok: said.ok, score: said.score ?? 0, notes: whole(said.notes, text, mark) }] : [];
        })
        .slice(-runs);
      for (const item of matchingRuns) {
        let trace: string | undefined;
        if (withTraces && !isHeldBack && item.run) {
          const d = await summarizeJournal(dir, { run: item.run }).catch(() => null);
          if (d) trace = formatRunDigest(d);
        }
        found.push({ ok: item.ok, score: item.score, ...(item.notes !== undefined && { notes: item.notes }), ...(trace !== undefined && { trace }) });
      }
    }
    while (found.length < runs) {
      // (Not fixed where it fails: a fix would be another version, in the middle of what is held against each other.)
      const work = `work/v${activeOf ?? 0}-${n}-${found.length}${again > 0 ? `-again${again}` : ""}`;
      const make = async (work: string): Promise<{ ran: Awaited<ReturnType<typeof runProgram>>; trace?: string; used?: { cost: number; tokens: number; calls: number } }> => {
        const workspaceDir = await fresh(input, work);
        if (quarantine) {
          const qProj = `${work}-qproj`;
          // Keep `history/` (versions & version contracts) inside the throwaway project copy while omitting `logs/` and `history/runs.jsonl`
          // so `version: tried` preserves candidate contract semantics and even unversioned holdout-only baselines never touch `dir/logs/journal`.
          const prep = await tools.shell(
            `rm -rf ${quoted(qProj)} && mkdir -p ${quoted(qProj)} && cp -R ${quoted(dir)}/. ${quoted(qProj)} && rm -rf ${quoted(join(qProj, "logs"))} ${quoted(join(qProj, "history", "runs.jsonl"))}`,
            { timeout: 600_000 },
          );
          if (prep.exitCode !== 0) {
            if (workspaceDir !== undefined) await tools.shell(`rm -rf ${quoted(work)}`, { timeout: 600_000 }).catch(() => {});
            await tools.shell(`rm -rf ${quoted(qProj)}`, { timeout: 600_000 }).catch(() => {});
            return ctx.fail(`A quarantined project copy could not be prepared: ${prep.stderr.trim()}`);
          }
          const qDir = join(process.cwd(), qProj);
          const went = await runProgram({
            projectDir: qDir, args: input, checkWith: judge, maxRepairAttempts: 0, making: false,
            ...(tried !== undefined && { version: tried }),
            ...(workspaceDir !== undefined && { workspaceDir, workspaceMark: tasks.get(input)?.mark }),
          }).then((ran) => ({ ran }), (err: unknown) => ({ err }));
          const qHist = await readHistory(qDir, { runs: 1 }).catch(() => ({ runs: [], versions: [], current: undefined }));
          const qUsed = qHist.runs.at(-1)?.used;
          const qVer = tried ?? qHist.current;
          if (observedQuarantineIdentity === undefined && qVer !== undefined) {
            observedQuarantineIdentity = identity(qHist.versions.find((v) => v.version === qVer));
          }
          if (workspaceDir !== undefined) await tools.shell(`rm -rf ${quoted(work)}`, { timeout: 600_000 }).catch(() => {});
          await tools.shell(`rm -rf ${quoted(qProj)}`, { timeout: 600_000 }).catch(() => {});
          if ("err" in went) return ctx.fail(`A run of ${project} could not be begun, started with ${JSON.stringify(input)}: ${(went.err as Error).message}`);
          return { ran: went.ran, ...(qUsed && { used: qUsed }) };
        }
        // (A run that is judged is given no way to make projects, or change them: a version under judgment is not to go to itself, whatever is said of it.)
        const went = await runProgram({ projectDir: dir, args: input, checkWith: judge, maxRepairAttempts: 0, making: false, ...(tried !== undefined && { version: tried }), ...(workspaceDir !== undefined && { workspaceDir, workspaceMark: tasks.get(input)?.mark }) })
          .then((ran) => ({ ran }), (err: unknown) => ({ err }));
        // (The judge has seen it by now: a check is part of the run. The copy has done what it was for — also where the
        // run could not be had at all: it is put away before that is said, for to say it is this program's end.)
        if (workspaceDir !== undefined) await tools.shell(`rm -rf ${quoted(work)}`, { timeout: 600_000 }).catch(() => {});
        // (A run that could not so much as be begun — an input that does not fit what the project says it takes — is
        // no run that failed, and nothing this program got wrong: the round ends, saying so.)
        if ("err" in went) return ctx.fail(`A run of ${project} could not be begun, started with ${JSON.stringify(input)}: ${(went.err as Error).message}`);
        let trace: string | undefined;
        if (withTraces && !isHeldBack) {
          const latestRun = (await readHistory(dir, { runs: 1 }).catch(() => ({ runs: [] }))).runs.at(-1)?.run;
          const d = await summarizeJournal(dir, latestRun ? { run: latestRun } : {}).catch(() => null);
          if (d) trace = formatRunDigest(d);
        }
        return { ran: went.ran, ...(trace !== undefined && { trace }) };
      };
      let made = await make(work);
      if (made.ran.status !== "done") {
        remade++;
        made = await make(`${work}-remade`);
      }
      const { ran, trace, used } = made;
      if (ran.status !== "done") {
        const said = `The run ${ran.status}, and ${ran.status} when it was made again: ${(ran.reason ?? "").trim().slice(0, 1000)}`;
        if (tried !== undefined) throw Object.assign(new RunFailed(said), { shown: n < inputs.length, on: input });
        const v: Verdict = { ok: false, score: 0, notes: said, ...(trace !== undefined && { trace }), ...(used && { used }) };
        found.push(v);
        if (quarantine) heldHeard.push([mark, { ok: false, score: 0, crashed: true, ...(used && { used }) }]);
      } else if (ran.check?.ok === undefined) throw new NoVerdict(ran.check?.error ?? "the run was not checked.");
      else {
        const v: Verdict = { ok: ran.check.ok, score: ran.check.score ?? 0, ...(!quarantine && { notes: ran.check.notes }), ...(trace !== undefined && { trace }), ...(used && { used }) };
        found.push(v);
        if (quarantine) heldHeard.push([mark, { ok: ran.check.ok, score: ran.check.score ?? 0, ...(used && { used }) }]);
      }
      if (!quarantine && ran.check?.notes !== undefined && n < inputs.length) heard.push([mark, ran.check.notes]);
    }
    each.push(found);
  }
  // What was heard is kept, whole, for the rounds to come: of an input that may be shown, as many as a round makes of
  // it. (By the program's text — which, of a program that had never been run, is on record only now that it has been.)
  if (heard.length > 0) {
    const under = text ?? (tried === undefined ? identity(baselineAt(history, await readHistory(dir, { runs: 0 }))) : undefined);
    if (under !== undefined) for (const [mark, notes] of heard) ((kept.notes![under] ??= {})[mark] = [...(kept.notes![under][mark] ?? []), notes].slice(-(runs * (1 + confirm))));
  }
  if (heldHeard.length > 0) {
    jKey ??= await judgeIdentityKey();
    const latestHist = await readHistory(dir, { runs: 0 });
    const under = text ?? identity(latestHist.versions.find((v) => v.version === (tried ?? latestHist.current))) ?? observedQuarantineIdentity;
    if (jKey !== undefined && under !== undefined) {
      const bucket = (((kept.heldBack ??= {})[jKey] ??= {})[under] ??= {});
      for (const [mark, v] of heldHeard) bucket[mark] = [...(bucket[mark] ?? []), v].slice(-(runs * (1 + confirm)));
    }
  }
  return each;
}

/**
 * What was written before from the program as it is, and is not the program: read from the project's history, which
 * has every version with the one it was written from, and every run of each with what its check said. A round
 * begins from the program again; without this its writer does not know what the rounds before came to, and writes
 * it again. Of each text, its latest version; and of those, two kinds —
 *
 *  - `tried`: judged whole — as many verdicts of this judge as a round makes, of every input — and it is not the
 *    program: it was found no better. What its runs came to, on what decides, and what it changed. The five latest.
 *  - `notJudged`: its latest run of some input did not end done — it failed, and failed when it was made again — so
 *    nothing was decided of it. What the run said as it failed, where that may be told, and what it changed. The
 *    three latest.
 *
 * A version that is neither — a check of it could not be made, or its round fell over — was never judged, and is
 * not told as if it had been, whatever runs of it happened to be judged first.
 * (All of it is read by the runner or by a command: it is on this run's record, and a replay is told the same.)
 */
async function writtenBefore(was: Tally): Promise<{ tried: string[]; notJudged: string[] }> {
  const history = await readHistory(dir, { runs: 500 });
  const thisJudges = await theJudgeNow();
  const text = identity(history.versions.find((version) => version.version === history.current));
  const tried: string[] = [], notJudged: string[] = [];
  if (text === undefined) return { tried, notJudged };
  // The latest version of each text that an update wrote from this very text: its line says which version it was written from.
  const written = new Map<string, { version: number; from: number }>();
  for (const version of history.versions) {
    const from = history.versions.find((one) => one.version === version.parent);
    const key = identity(version);
    if (version.reason === "update" && key && key !== text && from && identity(from) === text) written.set(key, { version: version.version, from: from.version });
  }
  if (written.size === 0) return { tried, notJudged };
  const marks: string[] = [];
  for (const input of all) marks.push(await inputKey(input));
  for (const [key, { version, from }] of written) {
    const its = new Set(history.versions.filter((one) => identity(one) === key).map((one) => one.version));
    const runsOf = (mark: string) => history.runs.filter((run) => run.version !== undefined && its.has(run.version) && run.ended === undefined && runKey(run) === mark);
    // (The runs it was judged by: one that failed was made again, and is none of them.)
    const verdictsOf = (mark: string): Verdict[] => runsOf(mark)
      .flatMap((run) => (run.status === "done" && run.check && thisJudges(run.check) && run.check.ok !== undefined ? [{ ok: run.check.ok, score: run.check.score ?? 0 }] : []));
    const failed = marks.findIndex((mark) => { const last = runsOf(mark).at(-1); return last !== undefined && last.status !== "done"; });
    if (failed >= 0) {
      const last = runsOf(marks[failed]).at(-1)!;
      // What the run said: as this loop heard it — or, where it did not, what the history has of it. Of an input that is held back, nothing.
      const said = failed >= inputs.length ? "a run of an input that is held back."
        : kept.said![text]?.[version] ?? `started with ${startedWith(all[failed])}: ${last.reason ?? `the run ${last.status}`}`;
      notJudged.push(`- version ${version}: ${said}${await changedBy(from, version)}`);
    } else if (marks.every((mark) => verdictsOf(mark).length >= runs)) {
      const is = tally([[...new Set(marks.filter((_, n) => decides(n)))].flatMap(verdictsOf)]);
      // (And where a price is said, what a run of it used: a version that was the better and too dear is told as that, or it would be written again.)
      const used = atMost !== undefined ? await usesOf(version) : {};
      const price = used.times === undefined || atMost === undefined ? "" : ` A run of it used ${used.times} times what a run of version ${used.of} does${used.times > atMost ? ", more than it may" : ""}.`;
      tried.push(`- version ${version}: ${is.ok} of ${is.of} runs found good, at a mean score of ${is.score}, where the program as it is has ${was.ok} of ${was.of} at ${was.score}.${price}${await changedBy(from, version)}`);
    }
  }
  return { tried: tried.slice(-5), notJudged: notJudged.slice(-3) };
}

/** What a version changed, as a diff from the one it was written from: of the two files in the project's history. */
async function changedBy(from: number, version: number): Promise<string> {
  const file = (version: number) => join(dir, "history", `${String(version).padStart(4, "0")}.ts`);
  // (Cut at 20,000 characters: a version a model wrote of a harness of 340 lines was a diff of 13,000.)
  const diff = (await tools.shell(`diff ${quoted(file(from))} ${quoted(file(version))} | head -c 20000`, { timeout: 60_000 })).stdout.trimEnd();
  return diff ? ` What it changed, as a diff from the program as it is:\n${diff.split("\n").map((line) => `  ${line}`).join("\n")}` : "";
}

const tally = (verdictsOf: Verdict[][]): Tally => {
  const said = verdictsOf.flat();
  return { ok: said.filter((verdict) => verdict.ok).length, of: said.length, score: Number((said.reduce((sum, verdict) => sum + verdict.score, 0) / said.length).toFixed(4)) };
};
/**
 * What part of a version's runs was found good, input by input: each input counts once, however many runs there
 * are of it. (Runs that are made again are of the inputs that decide alone. Where those are the harder ones, a
 * version would have a smaller part of all its runs good for having more runs of what is hard, and nothing else.)
 */
const partGood = (each: Verdict[][]): number => {
  const run = each.filter((of) => of.length > 0);
  return run.reduce((sum, of) => sum + of.filter((verdict) => verdict.ok).length / of.length, 0) / run.length;
};
/**
 * What a run of a version uses, against what a run of the version a price is of does: so many times as much (`atMost`
 * is held to it) — and which version that is: the one that is named (`atMostOf`), else the earliest of which a run
 * of these inputs is on record. (Not the program as it is: a version kept within the price of the one before it,
 * round after round, comes to any price. With real models, held so: 2.1 times, then 2 times that.)
 *
 * From the project's history, where every run's line has the runner's own count of what the run used of a model —
 * its check's with it, where the judge asks one. Input by input, the mean of the runs that ended done; each input
 * counts once, and what is said is the mean of them. By cost; by tokens where a run of either has no cost. No
 * `times`, where nothing can be told: no input has runs of both that used anything. (A project's history is read
 * by its latest runs: where the runs of the earliest version are no longer among them, the earliest is a later one —
 * name the version, to hold a price to it for longer than that.)
 */
async function usesOf(tried: number): Promise<{ times?: number; of?: number }> {
  const history = await readHistory(dir, { runs: 500 });
  const marks: string[] = [];
  for (const input of all) marks.push(await inputKey(input));
  const counted = history.runs.filter((run) => run.version !== undefined && run.ended === undefined && run.status === "done" && marks.includes(runKey(run) ?? ""));
  const jKey = withTraces ? await judgeIdentityKey() : undefined;
  const qHeld = jKey !== undefined ? kept.heldBack?.[jKey] : undefined;
  const quarantinedUsedFor = (versionText: string | undefined, mark: string) =>
    versionText !== undefined && qHeld?.[versionText]?.[mark]
      ? qHeld[versionText][mark].filter((v) => !v.crashed && v.used !== undefined).map((v) => v.used!)
      : [];
  const candidateBaseVersions = [
    ...counted.map((run) => run.version!),
    ...(qHeld !== undefined
      ? history.versions
          .filter((v) => {
            const id = identity(v);
            return id !== undefined && marks.some((m) => quarantinedUsedFor(id, m).length > 0);
          })
          .map((v) => v.version)
      : []),
  ];
  const of = atMostOf ?? (candidateBaseVersions.length > 0 ? Math.min(...candidateBaseVersions) : undefined);
  if (of === undefined) return {};
  const textOf = (version: number) => identity(history.versions.find((one) => one.version === version));
  const versionsOf = (version: number) => {
    const text = textOf(version);
    return new Set(history.versions.filter((one) => text !== undefined && identity(one) === text).map((one) => one.version));
  };
  const is = versionsOf(tried), was = versionsOf(of);
  const isText = textOf(tried), wasText = textOf(of);
  const times: number[] = [];
  for (const mark of new Set(marks)) {
    const usedBy = (versions: Set<number>, versionText: string | undefined) => {
      const fromHist = counted.filter((run) => versions.has(run.version!) && runKey(run) === mark).map((run) => run.used);
      if (fromHist.length > 0) return fromHist;
      return quarantinedUsedFor(versionText, mark);
    };
    const its = usedBy(is, isText), theirs = usedBy(was, wasText);
    if (its.length === 0 || theirs.length === 0) continue;
    const what = [...its, ...theirs].every((used) => used.cost > 0) ? "cost" : "tokens";
    const mean = (of: typeof its) => of.reduce((sum, used) => sum + used[what], 0) / of.length;
    if (mean(theirs) > 0) times.push(mean(its) / mean(theirs));
  }
  return { of, ...(times.length > 0 && { times: Number((times.reduce((sum, each) => sum + each, 0) / times.length).toFixed(2)) }) };
}

/** What decides: the inputs held back, where there are any — else all there are. */
const deciding = (each: Verdict[][]): Tally => tally(each.filter((_, n) => decides(n)));
/**
 * How each input went, in the order they were given — those held back after the others, and marked: what the
 * program came to on it, and the version that was tried where one was. For whoever runs the loop: what decides is
 * one count, a project's history is by version, and neither says which input it was that went wrong. (No writer
 * is told it: of the inputs held back a writer hears one count — how many of their runs were found wanting.)
 */
const eachOf = (before: Verdict[][], after?: Verdict[][]) =>
  all.map((input, n) => ({ input, heldBack: n >= inputs.length, before: tally([before[n]]), ...(after && { after: tally([after[n]]) }) }));
/**
 * What a failure said, for a round's `why`: without where in the code each thing was said. A program that failed
 * is told with all it printed as it died — a stack, and what it died of one line in it — and a `why` is read by
 * whoever runs the loop, for what to do next. (The whole of it is on record where it happened: `trama journal`.)
 */
const told = (message: string): string =>
  message.split("\n").filter((line) => !/^\s+at \S/.test(line) && !/^Node\.js v\d/.test(line)).join("\n").trim();

async function round(): Promise<Record<string, unknown>> {
  // Before: how the program as it is does.
  const initial = await readHistory(dir, { runs: 500 });
  let before: Verdict[][];
  try {
    before = await verdicts(initial);
  } catch (err) {
    if (!(err instanceof NoVerdict)) throw err;
    return { kept: false, why: `Nothing was changed: a check could not be made — ${told(err.message)}` };
  }
  const was = deciding(before), wasAll = tally(before), wasGood = partGood(before);
  const postBaseHist = await readHistory(dir, { runs: 0 });
  const unversionedHoldoutOnly = withTraces && inputs.length === 0 && initial.current === undefined && postBaseHist.current === undefined;
  let from = baselineAt(initial, postBaseHist)?.version;
  if (from === undefined && !unversionedHoldoutOnly) {
    return { kept: false, before: was, each: eachOf(before), why: "The project changed or could not be identified while the baseline was being checked. No update was requested." };
  }

  // Ask for an update: with what is wanted, and what was found wanting — of the inputs that may be shown, the latest of
  // each. (And, where it is asked for, what the judge said of the latest that was found good.)
  const said = (ok: boolean) => inputs.flatMap((input, n) => before[n].filter((verdict) => verdict.ok === ok).slice(-1).map((verdict) =>
    `- started with ${startedWith(input)}: ${verdict.notes ?? (ok ? "found good" : "found not good")}${withTraces && verdict.trace ? `\n    ${verdict.trace}` : ""}`));
  const wanting = said(false), good = tellGood ? said(true) : [];
  // And of the inputs held back, how many of their runs were found wanting — that, and no more: where they decide, a
  // program may be good on all it is shown and wanting still, and whoever writes is to know there is something to
  // mend. (No more than a writer hears of them anyway: what a version that was tried came to on what decides is told.)
  const held = before.slice(inputs.length).flat(), heldWanting = held.filter((verdict) => !verdict.ok).length;
  if (wanting.length === 0 && heldWanting === 0 && !ask) {
    return { kept: false, ...(from !== undefined && { from }), before: was, each: eachOf(before), why: "Nothing was asked for: no run that may be shown was found wanting, and no `ask` says what else is wanted." };
  }
  const checked = "Runs of the program as it is were checked, and these";
  const { tried, notJudged } = await writtenBefore(was);
  // (Where a price is said: which version it is of, and how far the program as it is has come of it already.)
  const stands = atMost !== undefined && from !== undefined ? await usesOf(from) : {};
  let to: number;
  try {
    // (Written, and kept beside the program: the program is not replaced by what has not been judged.)
    ({ version: to } = await updateProject(project, [
      ask,
      atMost !== undefined && `A run of the new version may use ${atMost} times what a run of version ${stands.of ?? from ?? 1} uses of its model, at the most${stands.times !== undefined && stands.times !== 1 ? ` — and a run of the program as it is uses ${stands.times} times that` : ""}: a version that is the better and uses more than that is not kept.`,
      wanting.length > 0 && `${checked} were found wanting:\n${wanting.join("\n")}`,
      good.length > 0 && `${wanting.length > 0 ? "And these" : checked} were found good — what the judge said of each:\n${good.join("\n")}`,
      heldWanting > 0 && `Runs of the program as it is on inputs that are held back, and not shown here, decide: ${heldWanting} of ${held.length} ${heldWanting === 1 ? "was" : "were"} found wanting.`,
      tried.length > 0 && `Tried before, from the program as it is — none was kept. Write something else:\n${tried.join("\n")}`,
      notJudged.length > 0 && `Written before, from the program as it is, and not judged: a run of each failed, and failed when it was made again. Whether that was the version's doing is not known — where it was, do not write that again:\n${notJudged.join("\n")}`,
    ].filter(Boolean).join("\n\n"), { install: false, ...(write !== undefined && { updateWith: write }) }));
  } catch (err) {
    return { kept: false, ...(from !== undefined && { from }), before: was, each: eachOf(before), why: `No update came of the asking: ${told((err as Error).message)}` };
  }

  // After: how the new one does — run by its number, from beside the program. Decide — and where it passes and is to
  // be confirmed, make the runs that decide again, and decide by all of them. Whatever happens meanwhile, the program
  // is the one it was: there is nothing to put back.
  let after: Verdict[][], kept: boolean, confirmed = 0, price: { times?: number; of?: number } = {};
  const isBetter = () => (by === "score" ? betterByScore(deciding(after), was, partGood(after), wasGood, margin) : better(deciding(after), was, margin));
  // (And at a price that was said, where one was: what cannot be told holds nothing back.)
  const passes = () => isBetter() && (atMost === undefined || price.times === undefined || price.times <= atMost);
  try {
    const written = await readHistory(dir, { runs: 500 });
    from ??= baselineAt(initial, written)?.version;
    if (from === undefined || written.current !== from || written.versions.find(v => v.version === to)?.parent !== from) {
      return { kept: false, ...(from !== undefined && { from }), to, before: was, each: eachOf(before), why: "The project changed before the candidate could be checked. Nothing was promoted." };
    }
    after = await verdicts(written, to);
    if (atMost !== undefined) price = await usesOf(to);
    kept = passes();
    for (let again = 1; kept && again <= confirm; again++) {
      const live = await readHistory(dir, { runs: 0 });
      if (live.current !== from) {
        return { kept: false, from, to, before: was, after: deciding(after), each: eachOf(before, after),
          why: "The project changed before confirmation. Nothing was promoted." };
      }
      const more = await verdicts(live, to, again);
      after = after.map((of, n) => [...of, ...more[n]]);
      confirmed += more.flat().length;
      if (atMost !== undefined) price = await usesOf(to);
      kept = passes();
    }
  } catch (err) {
    if (err instanceof RunFailed) {
      if (err.shown) saidAsItFailed = { version: to, said: `started with ${startedWith(err.on)}: ${err.message}` };
      return { kept: false, from, to, before: was, each: eachOf(before), remade, why: `Version ${from} stays, and nothing is decided: a run of version ${to} failed, and failed when it was made again — whether that is the version's doing is not known. ${told(err.message)}` };
    }
    if (!(err instanceof NoVerdict)) throw err;
    return { kept: false, from, to, before: was, each: eachOf(before), why: `Version ${from} stays: a check of version ${to} could not be made — ${told(err.message)}` };
  }
  // It is the better: it is made the program. It is not: it stays where it is, on record with what its runs came to —
  // which is all that the rounds to come need to know that it was tried.
  let promotionError: string | undefined;
  if (kept) {
    try {
      await rollbackProject(project, to, { ifCurrent: from });
    } catch (err) {
      kept = false;
      promotionError = `Version ${to} passed evaluation but could not be promoted: ${told((err as Error).message)}`;
    }
  }

  // What it did, and why.
  const is = deciding(after), isAll = tally(after);
  let why: string;
  if (promotionError !== undefined) {
    why = promotionError;
  } else if (!kept && isBetter()) {
    // The better, and not kept: for what a run of it uses.
    why = `Version ${from} stays: ${is.ok} of ${is.of} runs of version ${to} were found good where ${was.ok} of ${was.of} were, at a mean score of ${is.score} where it was ${was.score} — the better by that; and a run of it uses ${price.times} times what a run of version ${price.of} does, where ${atMost} times is the most it may.`;
  } else if (by === "score") {
    const scores = `a mean score of ${is.score} where it was ${was.score}`, more = margin > 0 ? ` by more than ${margin}` : "";
    why = kept ? `Version ${to} is kept: ${scores}, higher${more}; ${isAll.ok} of ${isAll.of} runs of all inputs found good where ${wasAll.ok} of ${wasAll.of} were.`
      : !(is.score > was.score + margin) ? `Version ${from} stays: ${scores}, not higher${more}.`
      : `Version ${from} stays: ${isAll.ok} of ${isAll.of} runs of version ${to}, all inputs counted, were found good where ${wasAll.ok} of ${wasAll.of} were — a smaller part, input by input (${Number(partGood(after).toFixed(2))} where it was ${Number(wasGood.toFixed(2))}), whatever its score.`;
  } else {
    const asOften = oftener(is, was) === 0;
    const counts = `${is.ok} of ${is.of} runs${kept ? "" : ` of version ${to}`} were found good ${asOften ? "as" : "where"} ${was.ok} of ${was.of} were`;
    const scores = asOften || kept ? `, at a mean score of ${is.score} where it was ${was.score}` : "";
    why = kept ? `Version ${to} is kept: ${counts}${scores}.`
      : `Version ${from} stays: ${counts}${asOften ? `${scores} — ${margin > 0 ? `not better by more than ${margin}` : "no better"}, and the one before is the one that is known` : ""}.`;
  }
  if (kept && atMost !== undefined) why += price.times === undefined ? " (What a run of it uses against a run of the version its price is of is on no record: `atMost` held nothing back.)" : ` A run of it uses ${price.times} times what a run of version ${price.of} did (${atMost} times at the most).`;
  if (remade > 0) why += ` ${remade} run${remade === 1 ? "" : "s"} failed and ${remade === 1 ? "was" : "were"} made again: what came of ${remade === 1 ? "it" : "them"} then is what is counted.`;
  if (confirmed > 0) why += kept ? ` The runs that decide were made again to be sure of it: ${confirmed} more, counted here.` : ` It had passed by its first runs; with the ${confirmed} made again, it does not.`;
  return {
    kept, from, to, before: was, after: is, each: eachOf(before, after),
    ...(by === "score" && { all: { before: { ok: wasAll.ok, of: wasAll.of }, after: { ok: isAll.ok, of: isAll.of } } }),
    ...(price.times !== undefined && { uses: price.times }),
    ...(confirmed > 0 && { confirmed }),
    ...(remade > 0 && { remade }),
    why,
  };
}

const came = await round();
// What is kept for the rounds to come is of the program as it is now: of one that another took the place of, nothing is.
const now = await readHistory(dir, { runs: 0 });
const standing = identity(now.versions.find((version) => version.version === now.current));
kept.notes = standing !== undefined && kept.notes[standing] ? { [standing]: kept.notes[standing] } : {};
const said = { ...(standing !== undefined ? kept.said[standing] : undefined), ...(saidAsItFailed !== undefined && { [saidAsItFailed.version]: saidAsItFailed.said }) };
kept.said = standing !== undefined && Object.keys(said).length > 0 ? { [standing]: said } : {};
if (!withTraces) delete kept.heldBack;
await ctx.done(came);
