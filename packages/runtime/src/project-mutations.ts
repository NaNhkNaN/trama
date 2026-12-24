// Local project changes. The CLI and in-run requests share these operations.
import { cpSync, lstatSync, readFileSync, renameSync, writeFileSync, mkdirSync, statSync, rmSync, unlinkSync } from "fs";
import { randomBytes } from "crypto";
import { join, relative, sep } from "path";
import { piVersion } from "./pi-adapter.js";
import { throwIfAborted } from "./abort.js";
import { createMeter, checkedBudget, usageSince, type Meter, type UsageCount } from "./budget.js";
import { readProjectMeta, type ProjectMeta } from "./meta.js";
import { ensureProjectScaffold, hasProjectMeta, loadConfig, loadProjectConfig, loadState, projectNamed, projectsDir, putInProject, resolveProject, validateProjectName } from "./project.js";
import { OWN_FIXER, OWN_WRITER, resolveRoleProject } from "./own-programs.js";
import { createBackend, saysOnce, type Backend } from "./runner-backend.js";
import { validateProgram, writtenBy, shownPaths, standingChecker, validatorOf, tagged, type AskedToMake, type Making } from "./runner.js";
import { installValidatedProgram, keepBeside, META_PUT_BACK, prepareProject, rollbackTo, whyNotReplaceable, withProjectChange, withTempDir, writtenFrom, type Prepared } from "./staging.js";
import { guardPath, identityOf, realRootOf, sameProjectAs } from "./path-guard.js";
import { openJournal } from "./journal.js";
import { removeTempDir } from "./stopping.js";
import { messageOf } from "./errors.js";
import type { TramaConfig, MakeRequest, ProjectCopied, RolledBack, VersionMade } from "./runner-types.js";
import { heldNow, textIsOf, textOfVersion } from "./history.js";
import { isDeepStrictEqual } from "util";
import { ArgumentMismatch, contractOf, fitted, heldIn, markOfHeld, type Held } from "./contract.js";
import { describeJson, isJsonObject } from "./serializable.js";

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

/** All project changes requested through IPC pass the same reach check. */
export const making: Making = async (request, asked) => {
  withinReach(request, asked);
  const { signal } = asked;
  switch (request.kind) {
    case "rollback": return rollbackHere(request.name, request.version, request.ifCurrent, asked);
    case "copy": return copyHere(request.from, request.name, { signal });
    case "set": return setHere(request.name, request.key, request.text, asked);
    case "delete": return deleteHere(request.name, asked);
    case "version": {
      const { kind: _kind, name, source, ...options } = request;
      return addVersionHere(name, source, { ...options, signal }, asked);
    }
    case "create": {
      const { kind: _kind, name, prompt, ...options } = request;
      return createHere(name, prompt, { ...options, signal }, asked);
    }
    case "update": {
      const { kind: _kind, name, prompt, ...options } = request;
      return updateHere(name, prompt, { ...options, signal }, asked);
    }
  }
};

/** What is said of a going back: what the project is at now, and what of it was put back with the program. */
export const saidOfRollback = (name: string, went: RolledBack): string => ("unchanged" in went
  ? `${name} is at version ${went.version} already: nothing was changed.`
  : `${name} is at version ${went.from} again, as version ${went.version}${went.contract === "back" ? ", and takes and gives what it did when that was made" : ""}.`
    + (went.contract === "unknown" ? ` What the project took and gave when version ${went.from} was made is on no record: it takes and gives what it did before this.` : "")
    + ` The program was not run, and nothing else of the project was changed.`);

export function rollbackHere(name: string, version: number, ifCurrent?: number, asked: Asked = {}): RolledBack {
  const went = rollbackTo(resolveProject(name), version, ifCurrent);
  shownUnder(asked.label).log(saidOfRollback(name, went));
  return went;
}

export function deleteHere(name: string, asked: Asked = {}): void {
  throwIfAborted(asked.signal);
  const projectDir = resolveProject(name);
  if (!hasProjectMeta(projectDir)) {
    throw new Error(`There is no project at ${projectDir}: a project has what it says of itself (meta.json).`);
  }
  if (asked.line?.size) {
    const id = identityOf(realRootOf(projectDir));
    if (id !== undefined && asked.line.has(id)) {
      throw new Error(`Project ${JSON.stringify(name)} is the one this run is a run of, or a run it is part of: a run cannot delete a project it is running in.`);
    }
  }
  const entry = lstatSync(projectDir, { throwIfNoEntry: false });
  if (!entry) throw new Error(`Project "${name}" not found. Run \`trama list\` to see available projects.`);
  if (entry.isSymbolicLink()) {
    unlinkSync(projectDir);
  } else {
    const aside = join(projectsDir(), `.trama-removing-${randomBytes(6).toString("hex")}`);
    renameSync(projectDir, aside);
    removeTempDir(aside);
  }
  shownUnder(asked.label).log(`Deleted ${name}.`);
}

export function setHere(name: string, key: string, text?: string, asked?: Pick<AskedToMake, "line">): void {
  const projectDir = resolveProject(name);
  // (Who judges a project, and what its budget is, is not said by a run of that project, or by one that run asked for: see `Line`.)
  const [top] = key.split(".");
  if ((top === "checkWith" || top === "validateWith" || top === "budget") && asked?.line?.size) {
    const id = identityOf(realRootOf(projectDir));
    if (id !== undefined && asked.line.has(id)) {
      throw new Error(`Project ${JSON.stringify(name)} is the one this run is a run of, or a run it is part of: who checks its runs, who validates its versions, and what its budget is, is not that run's to say.`);
    }
  }
  // (Read, changed and written by one at a time, as the configuration is — see `setConfig`: of two that set an
  // argument each at the same moment, one was lost. The claim is where the project's other claims are.)
  // (Held first, with nothing made: what is refused leaves nothing in the project — not the place its claims are in.)
  saidWith(projectDir, name, key, text);
  mkdirSync(guardPath(projectDir, "history"), { recursive: true });
  withProjectChange(projectDir, () => {
    putInProject(projectDir, "meta.json", saidWith(projectDir, name, key, text));
  });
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
  } else if (top === "budget" && more.length === 0 && arg !== "") {
    next = { ...meta };
    if (arg === undefined) {
      if (text === undefined) {
        delete next.budget;
      } else {
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch (err) { throw new Error(`${JSON.stringify(key)} is written as JSON, and this is none: ${messageOf(err)}`); }
        if (parsed === null) delete next.budget;
        else next.budget = checkedBudget(parsed, `"budget"`);
      }
    } else {
      const parts: Record<string, unknown> = isJsonObject(next.budget) ? { ...next.budget } : {};
      if (text === undefined) {
        delete parts[arg];
      } else {
        const num = text.trim() === "" ? NaN : Number(text);
        if (Number.isNaN(num)) throw new Error(`${JSON.stringify(key)} is a number, and ${JSON.stringify(text)} is none.`);
        Object.defineProperty(parts, arg, { value: num, enumerable: true, writable: true, configurable: true });
      }
      if (Object.keys(parts).length === 0) delete next.budget;
      else next.budget = checkedBudget(parts, `"budget"`);
    }
    loadProjectConfig(projectDir, next);
  } else if ((top === "checkWith" || top === "validateWith" || top === "model" || top === "provider") && arg === undefined) {
    next = { ...meta };
    if (text === undefined) delete next[top]; else next[top] = text;
    if (top === "checkWith" && text !== undefined) standingChecker(projectDir, text);
    if (top === "validateWith" && text !== undefined) validatorOf(projectDir, next);
    loadProjectConfig(projectDir, next);
  } else {
    throw new Error(`${JSON.stringify(key)} names nothing of a project's that is set here: checkWith, validateWith, model, provider, budget (budget.<cap>), and an argument of its own (args.<name>).`);
  }
  return JSON.stringify(next, null, 2);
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
    throw new Error(err instanceof ArgumentMismatch ? `${why}\n${VALIDATED_WITH}` : why);
  }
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
function backendFor(config: TramaConfig, asked: Asked, meter: Meter) {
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

/** A project can keep its directory identity through a rollback or a settings change. */
function updateBase(projectDir: string) {
  const source = readFileSync(guardPath(projectDir, "program.ts"), "utf-8");
  const meta = readProjectMeta(projectDir);
  const version = textIsOf(projectDir);
  return {
    source, meta,
    check() {
      if (source !== readFileSync(guardPath(projectDir, "program.ts"), "utf-8")
          || !isDeepStrictEqual(meta, readProjectMeta(projectDir))
          || (version !== undefined && textIsOf(projectDir) !== version)) {
        throw new Error("The program or its settings changed while preparing this version. Retry from the current project.");
      }
    },
  };
}

interface Generation {
  base?: ReturnType<typeof updateBase>;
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
  meter: Meter;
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
}

/** Shared context for generated candidates and versions supplied as source. */
function validationContext(config: TramaConfig, asked: Asked, signal?: AbortSignal) {
  return {
    timeout: config.defaultTimeout,
    journalRuns: config.journalRuns,
    agents: config.agents,
    signal,
    budget: budgetOf(config, asked),
    label: asked.label,
    env: asked.env,
    askedFor: asked.parent && asked.started && { parent: asked.parent, started: asked.started },
  };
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
  projectDir: string, candidate: string, prepared: Prepared, how: Generation, writtenBy?: Written,
) {
  const { config, asked, signal, meter, reason } = how;
  const maxRepairAttempts = how.handed === undefined ? config.maxRepairAttempts : 0;
  let as: string | undefined, alone: string | undefined;
  if (config.agentChanges === "keep" && !how.beside) {
    try {
      prepared.ready();
      as = prepared.copy;
    } catch (err) {
      alone = messageOf(err);
    }
  }
  const validated = await validateProgram(projectDir, how.backend, candidate, {
    ...validationContext(config, asked, signal),
    maxRepairAttempts, meter, reason, writtenBy, says: how.says?.text, as, alone,
    repairWith: fixerOf(config, maxRepairAttempts, shownUnder(asked.label).log),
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
async function writeValidateInstall(projectDir: string, how: Generation): Promise<number> {
  const { config, stillTheProject, signal, asked } = how;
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
      const { meter } = how;
      const before = meter.counted();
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
    const { validated, kept } = await validateCandidate(projectDir, candidate, prepared, how, by);
    stillTheProject();
    return withProjectChange(projectDir, () => {
      stillTheProject();
      how.base?.check();
      if (how.beside) return keepBeside(projectDir, validated, how.prompt, how.beside.parent, how.says?.held);
      const version = installValidatedProgram(projectDir, validated, how.reason, how.prompt, how.from?.version, how.says);
      if (kept) keepPrepared(prepared, asked.label);
      return version;
    });
  }).catch((err) => {
    // (Of a project that is being made there is no record to leave it on: where the making fails, the project is not.)
    if (!onRecord && how.reason !== "create") writtenForNothing(projectDir, config, by, messageOf(err), asked);
    throw err;
  });
}

export async function addVersionHere(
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
    const { parent, base } = withProjectChange(projectDir, () => ({
      parent: writtenFrom(projectDir, options?.parent),
      base: updateBase(projectDir),
    }));
    const config = loadProjectConfig(projectDir, base.meta);
    // What it is made to take and give, where whoever hands it over says: it is validated under that, and kept under it.
    const { says } = saidFor(projectDir, name, base.meta, options);
    shownUnder(asked.label).log(`Validating a version of "${name}"...`);
    // (The count it is made under: what a project that validates it uses of a model is counted there.)
    const meter = meterFor(config, asked);
    const validated = await validateProgram(projectDir, backendFor(config, asked, meter), source, {
      meter,
      reason: "version",
      ...validationContext(config, asked, options?.signal),
      // A supplied version must keep its exact source.
      maxRepairAttempts: 0,
      ...(says && { says: says.text }),
    });
    stillTheProject();
    return withProjectChange(projectDir, () => {
      stillTheProject();
      base.check();
      return { version: keepBeside(projectDir, validated, options?.detail, parent, says?.held) };
    });
  } catch (err) {
    throw refused(err);
  }
}

export async function createHere(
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

export async function updateHere(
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
    const { from, parent, base } = withProjectChange(projectDir, () => {
      const from = options?.from === undefined ? undefined : { version: writtenFrom(projectDir, options.from)!, text: textOfVersion(projectDir, options.from) };
      const parent = beside ? from?.version ?? writtenFrom(projectDir) : undefined;
      return { from, parent, base: updateBase(projectDir) };
    });
    const originalSource = from?.text ?? base.source;
    // (A state that cannot be read is said now, and nothing is asked for: whoever writes is shown what the program has kept.)
    loadState(projectDir);
    const { meta } = base;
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
      base,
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

/** What the runtime makes in a project of its runs: no part of a copy of it. */
const OF_ITS_RUNS = ["logs", "history", "state.json"];

export async function copyHere(from: string, name: string, options?: { signal?: AbortSignal }): Promise<ProjectCopied> {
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
