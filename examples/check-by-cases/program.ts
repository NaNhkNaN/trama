// A checker for a run that hands a program over — a writer's run, or a fixer's.
//
// Who writes a project's program is a project (`createWith`, `updateWith`; the writer that comes with trama, where
// nobody is named), and so is who fixes one that failed (`repairWith`). A run of one ends with `{ program }`. Whether
// that program is any good is not the writer's to say: where such a run names this project to check it
// (`checkWith`), this program is run once the run is done, and what it ends with is the verdict —
// `{ ok, score, notes }` — on the run's result and on its record.
//
// It judges by doing: what was handed over is put where it was written — a copy of the run's workspace, which is
// the copy of a project the writer worked in, with whatever it made beside the program — and run there, on what the
// run's case says. A case is what the run was started with beside what its writer takes: an input may carry what
// its project does not say it takes; the program is not given it, and whoever checks the run is.
//
//   expect   the runs that are asked of what was written, in order, in the one copy (so what a program keeps from
//            run to run can be asked): each { args?, result?, shape? } — what it is started with; what its result
//            is to have (the fields said, as said: a text whatever space is round it; what else the result has
//            is nothing against it); and a shape its result is to be of, written as what a project gives is.
//   files    what is to be there beside the program when the writer is done: paths.
//   says     what the project is to say of itself by then, in its meta.json — "description", "parameters",
//            "returns": what a writer is asked to say at a project's making.
//   none     that there is no program to be had (true): what is asked cannot be done, and the work is good where
//            none was handed over, with why — and not where one was, all the same. Said alone.
//
// It is a validator too: named as a project's `validateWith`, it is handed a version of that project's program by
// no run (`program`, and `workspace`: a copy of the project with it), and holds it to the case that is among its
// own arguments — the same four, said in its meta.json.
//
// Everything a case asks is one thing; the score is the part of them that held, and the work is good where all did.
// A starting point, to be copied and changed — cases/ has projects to judge a writer by, fixer-cases/ projects that
// fail to judge a fixer by, and README.md says how the loop (examples/improve-by-check) holds one version of a
// writer, or of a fixer, against another with them.

import { ctx, workspace, heldTo } from "@trama-dev/runtime";
import { runProgram } from "@trama-dev/runtime/runner";
import { isDeepStrictEqual } from "node:util";

/** A run that a case asks of what was written. */
interface Asked { args?: Record<string, unknown>; result?: Record<string, unknown>; shape?: Record<string, unknown> }
type Verdict = { ok: boolean; score: number; notes: string };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

// Its own argument (in its meta.json): how long a run of what was written may take. Beside it, it is handed the run
// it checks — `result` (what the run ended with), `args` (what the run was started with: its case among it),
// `workspace` (where the run worked) — and `journal`, `run`, `used`, which this checker has no use for.
const given = ctx.input.args as { result?: unknown; program?: unknown; args?: unknown; workspace?: unknown; seconds?: unknown } & Record<string, unknown>;
// What was handed over: what a run ended with (`result`: of a writer, or a fixer) — or, where this project is named
// to validate a project's versions (`validateWith`) and is handed one by no run, that version (`program`).
const ofAVersion = !isObject(given.result) && isText(given.program);
const handed = isObject(given.result) ? given.result : ofAVersion ? { program: given.program } : {};
// Its case: among what the run was started with — or, where that has none (a version comes of no run), the one that
// is this project's own: among its arguments, in its meta.json.
const CASE = ["expect", "files", "says", "none"];
const ofTheRun = isObject(given.args) ? given.args : {};
const itsOwn = !CASE.some((name) => ofTheRun[name] !== undefined && ofTheRun[name] !== null);
const started: Record<string, unknown> = itsOwn ? Object.fromEntries(CASE.map((name) => [name, given[name]])) : ofTheRun;
const whence = itsOwn ? "among this project's own arguments" : "in what the run was started with";
const seconds = Number(given.seconds ?? 60);
if (!(seconds > 0) || !Number.isFinite(seconds)) await ctx.fail('"seconds", among this project\'s own arguments, is how long a run of what was written may take: more than 0.');

/** A list a case says, held to what it is a list of — or the run failed with that, in these words: there is then no verdict. */
async function listed<T>(name: string, fits: (one: unknown) => boolean): Promise<T[]> {
  const said = started[name];
  if (said === undefined || said === null) return [];
  if (!Array.isArray(said) || !said.every(fits)) return ctx.fail(`"${name}", ${whence}, is not what a case says — see this project's README.`);
  return said as T[];
}

/** Whether a value is as a case says it: a text whatever space is round it, anything else as it is written. */
const asSaid = (value: unknown, said: unknown): boolean =>
  (typeof value === "string" && typeof said === "string" ? value.trim() === said.trim() : isDeepStrictEqual(value, said));

/**
 * Why a run did not end as done, in a line: the first of what it failed with — and, where one is further down, the
 * error it names, or the runtime's own word on how the program was ended (stopped at its time).
 */
function inALine(reason: unknown): string {
  const lines = String(reason ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  const more = lines.slice(1).find((line) => /^[A-Za-z]*Error: |^\[trama\] /.test(line));
  const line = [lines[0] ?? "it does not say why", ...(more ? [`(${more})`] : [])].join(" ");
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

async function verdict(): Promise<Verdict> {
  const { program } = handed;
  // A case may say that there is no program to be had (`none`): it is then good that none was handed over, with why.
  if (started.none !== undefined && typeof started.none !== "boolean") return ctx.fail(`"none", ${whence}, is not what a case says — see this project's README.`);
  const none = started.none === true;
  if (!isText(program)) {
    // (As a writer says it, or a fixer: there is none, and why.)
    const why = [handed.unwritable, handed.unfixable].find(isText);
    if (why === undefined) return { ok: false, score: 0, notes: "No program was handed over." };
    return { ok: none, score: none ? 1 : 0, notes: `No program was handed over${none ? ", as its case says" : ""} — it was said that there is none to be had: ${why.trim()}` };
  }
  if (none) return { ok: false, score: 0, notes: "A program was handed over, where its case says that there is none to be had." };
  const expect = await listed<Asked>("expect", (one) => isObject(one) && [one.args, one.result, one.shape].every((part) => part === undefined || isObject(part)));
  const files = await listed<string>("files", isText), says = await listed<string>("says", isText);
  const all = expect.length + files.length + says.length;
  if (all === 0) {
    return ctx.fail(ofAVersion
      ? 'It is not said what the program is to do: "expect", "files" or "says" — or "none" — among this project\'s own arguments, in its meta.json: see its README.'
      : 'The run was not started with what its program is to do: "expect", "files" or "says" — or "none" — see this project\'s README.');
  }
  if (!isText(given.workspace)) return ctx.fail("The run had no workspace: what hands a program over is judged where it worked — in a copy of the project it wrote for.");

  // Its own workspace is a copy of the writer's project, to be thrown away: where the writer worked is copied into
  // it, and what was handed over is the program there. Nothing of the place itself is touched — a check changes nothing.
  const copied = await workspace.shell('at=$(mktemp -d .tried-XXXXXX) && cp -R "$WHERE/." "$at" && cd "$at" && pwd -P', { env: { WHERE: given.workspace }, timeout: 300_000 });
  if (copied.exitCode !== 0) return ctx.fail(`Where the run worked could not be copied, to try what it handed over: ${given.workspace}\n${copied.stderr}`);
  const tried = copied.stdout.trim(), at = tried.split("/").at(-1)!;

  // What the writer left beside the program, and what the project says of itself — as they are before anything is run.
  const missing: string[] = [];
  for (const path of files) {
    if ((await workspace.shell('test -e "$THERE"', { cwd: at, env: { THERE: path } })).exitCode !== 0) missing.push(`${path} is not there`);
  }
  let said: Record<string, unknown> = {};
  try { const meta: unknown = JSON.parse(await workspace.read(`${at}/meta.json`)); if (isObject(meta)) said = meta; } catch { /* (It says nothing that can be read.) */ }
  const unsaid = says.filter((field) => said[field] === undefined || said[field] === null).map((field) => `the project does not say ${JSON.stringify(field)} of itself`);

  // The runs, in order, of what was handed over. (Each is a run like any, of the copy as a project — not fixed where
  // it fails: a fix would be another program than the one that is judged. This checker has no way to make projects,
  // and neither have they.)
  // (What cannot be put there — the writer left a directory where the program is, or a link that leads out of where it
  // worked — is found wanting for that, as what cannot be begun is: it is the writer's work that is so.)
  const unput = await workspace.write(`${at}/program.ts`, program).then(() => undefined, (err: unknown) => inALine(String((err as Error)?.message ?? err)));
  if (unput !== undefined) return { ok: false, score: 0, notes: `What was handed over could not be put where the program is, to be tried: ${unput}.` };
  const wanting: string[] = [];
  for (const one of expect) {
    const startedWith = `started with ${JSON.stringify(one.args ?? {})}`;
    // (What cannot so much as be begun — it says it takes what the case does not give it — is found wanting, as what fails is.)
    const ran = await runProgram({ projectDir: tried, args: one.args ?? {}, maxRepairAttempts: 0, timeout: seconds * 1000 }).catch((err: unknown) => ({ unbegun: inALine(String((err as Error)?.message ?? err)) }));
    if ("unbegun" in ran) { wanting.push(`${startedWith} it could not be begun: ${ran.unbegun}`); continue; }
    if (ran.status !== "done") { wanting.push(`${startedWith} it ${ran.status === "failed" ? "failed" : "did not end its work"}: ${inALine(ran.reason)}`); continue; }
    const gave = isObject(ran.result) ? ran.result : {}, shown = JSON.stringify(ran.result ?? null);
    const other = Object.entries(one.result ?? {}).find(([field, value]) => !asSaid(gave[field], value));
    if (other) { wanting.push(`${startedWith} it gave ${shown}, where ${JSON.stringify(other[0])} was to be ${JSON.stringify(other[1])}`); continue; }
    // (What is no object is of no shape — whatever the shape lets be absent: it is not held as an empty one.)
    if (one.shape && !isObject(ran.result)) wanting.push(`${startedWith} it gave ${shown}, which is no object, and so of no shape: it was to be of ${JSON.stringify(one.shape)}`);
    else if (one.shape) {
      try { heldTo(one.shape, gave); } catch (err) { wanting.push(`${startedWith} it gave ${shown}, which is not of the shape ${JSON.stringify(one.shape)}: ${(err as Error).message}`); }
    }
  }

  const not = [...wanting, ...missing, ...unsaid], held = all - not.length;
  return not.length === 0
    ? { ok: true, score: 1, notes: `What was written does what its case says: ${all} of ${all}.` }
    : { ok: false, score: held / all, notes: `What was written does not do what its case says (${held} of ${all}): ${not.join("; ")}.` };
}

await ctx.done(await verdict());
