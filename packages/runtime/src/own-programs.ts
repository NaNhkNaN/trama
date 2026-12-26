// The programs that come with the runtime: who writes a project's program,
// and who fixes one that failed, where nobody is named. Each is a project
// among the user's — put there the first time it is wanted, kept what the
// runtime comes with while it is as it came, and the user's own from the
// moment it is changed.

import { cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "fs";
import { createHash, randomBytes } from "crypto";
import { dirname, join } from "path";
import {
  hasProjectMeta, projectsDir, roleProjectNamed, runtimeVersion, tramaDir, withProjectsDir, writeJsonAtomic,
  RUNTIME_PACKAGE_DIR, type RoleName,
} from "./project.js";
import { bringUpProgram, whyMetaNotReplaceable, whyNotReplaceable } from "./staging.js";
import { claimWaitedFor } from "./claim.js";
import { canMakeWithinRun, withinARun } from "./bridge-client.js";
import { isJsonObject } from "./serializable.js";
import { messageOf } from "./errors.js";

type OwnFallback = { own: typeof OWN_WRITER | typeof OWN_FIXER; say: (line: string) => void; baseDir?: string };

/**
 * Resolve a role project (`createWith`, `updateWith`, `repairWith`, `checkWith`)
 * by name/path — throwing if it does not exist — or fall back to one of the
 * runtime's bundled programs (`ownProgram`) when `named` is undefined.
 */
export function resolveRoleProject(role: RoleName, named: string, options?: { baseDir?: string }): string;
export function resolveRoleProject(role: RoleName, named: string | undefined, options: OwnFallback): string;
export function resolveRoleProject(
  role: RoleName,
  named: string | undefined,
  options?: { own?: typeof OWN_WRITER | typeof OWN_FIXER; say?: (line: string) => void; baseDir?: string },
): string {
  if (named === undefined) {
    if (!options?.own || !options.say) throw new Error(`${role} names no project`);
    return ownProgram(options.own, options.say);
  }
  return roleProjectNamed(role, named, options);
}

// --- The programs that come with the runtime ---

/** Where the runtime's own programs are: with the package, beside its dist/. */
export const OWN_PROGRAMS = join(RUNTIME_PACKAGE_DIR, "programs");

/**
 * Who writes a project's program, and who fixes one that failed, where
 * nobody is named — by a call, a run or the configuration: a program that
 * comes with the runtime, by its name among the user's projects.
 */
export const OWN_WRITER = "program-writer", OWN_FIXER = "program-fixer";
const DOES = {
  [OWN_WRITER]: ["writes a project's program", "who is to write (createWith, updateWith)"],
  [OWN_FIXER]: ["fixes a program that failed", "who is to fix (repairWith)"],
} as const;

/**
 * The project one of the runtime's own programs is: among the user's, by its
 * name — put there as it came with the runtime, the first time it is wanted,
 * which is said (`say`). From then on it is the user's: on record from its
 * first run, changed and gone back from as any project is; and what is there
 * is who is asked. (While it is as it came, a later runtime that comes with
 * another brings it up: see `keptUp`.) The runtime has no
 * words of its own to a model for either role: they are these programs'.
 *
 * It is put there whole or not at all — made beside, then moved to its name
 * — and where another runner put it there meanwhile, that one is it. What
 * has its name and is no project is in the way, and is said to be: nothing
 * is laid over it.
 */
export function ownProgram(name: typeof OWN_WRITER | typeof OWN_FIXER, say: (line: string) => void): string {
  const projects = projectsDir(), dir = join(projects, name);
  const [does, whoElse] = DOES[name];
  if (hasProjectMeta(dir)) {
    keptUp(name, dir, does, say);
    return dir;
  }
  if (lstatSync(dir, { throwIfNoEntry: false })) {
    throw new Error(`${name} ${does} where nobody else is named, and is to be a project among yours: what is at ${dir} is none. Move it away, or name ${whoElse}.`);
  }
  mkdirSync(projects, { recursive: true });
  const coming = join(dirname(projects), `.${name}-${randomBytes(6).toString("hex")}`);
  try {
    cpSync(join(OWN_PROGRAMS, name), coming, { recursive: true });
    renameSync(coming, dir);
  } catch (err) {
    rmSync(coming, { recursive: true, force: true });
    if (hasProjectMeta(dir)) return dir;
    throw new Error(`${name} ${does} where nobody else is named, and could not be put among your projects (${dir}): ${messageOf(err)}`);
  }
  const version = runtimeVersion();
  if (version !== undefined) {
    const came = ownNow(name, version);
    // (Not noted where another runner holds the notes: one that is as this runtime has it is noted as come when it is next looked at.)
    oneAtATime(() => noteOf(name, { came, seen: came }));
  }
  say(`[trama] ${name} is among your projects (${dir}): it ${does} where nobody else is named, and is yours to change.`);
  return dir;
}

/**
 * What tells one of the runtime's own programs from another: the files the
 * runtime has for it, each by its name and its text — as they are in `dir`,
 * or as the runtime has them. But for what says nothing of what it does (its
 * README), and what a run of it may write over (package.json). (`files`:
 * which they are, where that is not those this runtime has for it — those
 * one came as, with a runtime that had others.)
 */
export function ownMark(name: string, dir = join(OWN_PROGRAMS, name), files = ownFiles(name)): string {
  const hash = createHash("sha256");
  for (const file of files) {
    let text: string | null;
    try { text = readFileSync(join(dir, file), "utf-8"); } catch { text = null; }
    hash.update(JSON.stringify([file, text]));
  }
  return hash.digest("hex");
}

/** The files that make one of the runtime's own programs what it is, as this runtime has them, by name. */
function ownFiles(name: string): string[] {
  return readdirSync(join(OWN_PROGRAMS, name)).filter((each) => each !== "README.md" && each !== "package.json").sort();
}

/** A program of the runtime's own, by which runtime it was, the mark of its files (see `ownMark`) and which those were — and the mark of its README, which is none of them. */
type Came = { runtime: string; mark: string; files?: string[]; readme?: string };
/** The files one came as, where that is noted (by a runtime after 0.10.0): names in its directory, and nothing that leads elsewhere. */
const filesNoted = (came: Came): string[] | undefined =>
  (Array.isArray(came.files) && came.files.every((each) => typeof each === "string" && each !== "" && !/[\\/]/.test(each) && !each.startsWith(".")) ? came.files : undefined);
/**
 * The files each of them came as with 0.10.0 — the one runtime that put them
 * among a user's projects and noted no files. A note of that runtime's is
 * held to these: not to whichever files this runtime has for the program.
 */
const FILES_WITH_0_10_0: Record<string, string[]> = {
  "program-writer": ["example-programs.txt", "meta.json", "program.ts"],
  "program-fixer": ["meta.json", "program.ts"],
};
/** The files one came as: as noted — or, noted by 0.10.0, those that runtime had for it. */
export const filesItCameAs = (name: string, came: Came): string[] | undefined => filesNoted(came) ?? FILES_WITH_0_10_0[name];
/** What is noted of one that is among the user's projects: as what it came there, where the runtime put it; and what the runtime had for it when it was last looked at. */
type Note = { came?: Came; seen?: Came };

/** Ensure one of the runtime's bundled role programs (`program-writer` or `program-fixer`) is materialized in the active or given `projectsDir`. */
export function ensureOwnProgram(
  name: typeof OWN_WRITER | typeof OWN_FIXER,
  projectsDirOrSay?: string | ((line: string) => void),
  say: (line: string) => void = () => {},
): string {
  if (withinARun() && !canMakeWithinRun()) {
    throw new Error("This run has no way to make projects, or change them: it was started with making: false.");
  }
  const customDir = typeof projectsDirOrSay === "string" ? projectsDirOrSay : undefined;
  const logger = typeof projectsDirOrSay === "function" ? projectsDirOrSay : say;
  return withProjectsDir(customDir, () => ownProgram(name, logger));
}

/** Where that is noted: beside the user's projects, and in none of them — it is the runtime's account, and the projects are the user's. Scoped project namespaces keep their note locally so they never pollute global `~/.trama/came-with.json`. */
const notesPath = (): string => {
  const active = projectsDir();
  const globalProjects = join(tramaDir(), "projects");
  return active === globalProjects ? join(tramaDir(), "came-with.json") : join(dirname(active), ".trama-came-with.json");
};
function notes(): Record<string, Note> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(notesPath(), "utf-8"));
    return isJsonObject(parsed) ? parsed as Record<string, Note> : {};
  } catch {
    return {}; // (None, or none that can be read: nothing is noted.)
  }
}
function noteOf(name: string, note: Note): void {
  try {
    writeJsonAtomic(notesPath(), { ...notes(), [name]: note });
  } catch { /* (Not noted: what there is to say is said again another time.) */ }
}
/**
 * The notes are one file, of both programs, read and written whole — and a
 * program is looked at, brought up and noted as one thing: by one runner at
 * a time, which a claim settles (waited for a third of a second: what the
 * other is at is short, and the wait is the whole runner's). Returns nothing where the claim is not to be had: what was to
 * be done is then left — to whoever has it, or to another time.
 */
function oneAtATime<T>(work: () => T): T | undefined {
  let done: (() => void) | undefined;
  // (A moment, and no more: the runner waits where it stands, and everything it serves waits with it.)
  try { done = claimWaitedFor(`${notesPath()}.claim`, 300); } catch { return undefined; }
  if (!done) return undefined;
  try { return work(); } finally { done(); }
}

/** The mark of a program's README, where it has one: what tells one that is as it came from one the user wrote. */
function readmeMark(dir: string): string | undefined {
  try { return createHash("sha256").update(readFileSync(join(dir, "README.md"))).digest("hex"); } catch { return undefined; }
}

/** One of the runtime's own programs, as this runtime has it. */
function ownNow(name: string, runtime: string): Came {
  const readme = readmeMark(join(OWN_PROGRAMS, name));
  return { runtime, mark: ownMark(name), files: ownFiles(name), ...(readme !== undefined && { readme }) };
}

/**
 * Keep one of the runtime's own programs, among the user's projects, what
 * the runtime comes with — for as long as it is the runtime's still. Looked
 * at once for a runtime: from then on nothing is read but the note.
 *
 * Where this runtime comes with another than is there:
 * - One that is as it came with an earlier runtime is brought up — its
 *   program, what it says of itself, what the runtime has beside them, and
 *   its README where that is as it came too — as a version on record (see
 *   `bringUpProgram`), and said, once, with how the one before is had again.
 *   Before 0.10.0 what these programs say was the runtime's own, and came
 *   with every release: that it is a program now is so that it can be
 *   changed, and not so that it stays what it first was.
 * - One that was changed is the user's: left as it is, and said to be, once.
 *   So is one that was gone back to after it was brought up — it is no
 *   longer as it came — and so any change holds a program where it is.
 * - One that cannot be replaced (a program made read-only) is left, and said
 *   to be, with why: that is its owner's word, and is said once. What could
 *   not be done for another reason is said, and not noted as looked at: it
 *   is tried again the next time.
 *
 * By one runner at a time (see `oneAtATime`): a second would else take a
 * program that the first is in the middle of bringing up for one its user
 * changed, and note it so.
 */
function keptUp(name: string, dir: string, does: string, say: (line: string) => void): void {
  const version = runtimeVersion();
  if (version === undefined) return; // (What cannot be looked at is not spoken of.)
  if (notes()[name]?.seen?.runtime === version) return;
  oneAtATime(() => lookedAt(name, dir, does, say, version));
}

function lookedAt(name: string, dir: string, does: string, say: (line: string) => void, version: string): void {
  // (Read again, with the claim: another runner may have done all of it meanwhile.)
  const had = notes()[name];
  let now: Came, theirs: string, asItCame: boolean;
  try {
    if (had?.seen?.runtime === version) return;
    now = ownNow(name, version);
    theirs = ownMark(name, dir);
    // (As it came: by the files it came as — a later runtime may have others beside its program.)
    asItCame = had?.came !== undefined && ownMark(name, dir, filesItCameAs(name, had.came)) === had.came.mark;
  } catch {
    return; // (What cannot be looked at is not spoken of.)
  }
  const own = join(OWN_PROGRAMS, name);
  // As what it came: as was noted — or, where it is what this runtime has (whoever made it so), with this one.
  let came = theirs === now.mark ? now : had?.came;
  if (theirs !== now.mark && had?.came !== undefined && asItCame) {
    try {
      const beside = Object.fromEntries(readdirSync(own)
        .filter((each) => !["program.ts", "meta.json", "package.json"].includes(each))
        // (Its README where the one there is as it came, which is noted of what came: one the user wrote is the user's.)
        .filter((each) => each !== "README.md" || (had.came!.readme !== undefined && readmeMark(dir) === had.came!.readme))
        .map((each) => [each, readFileSync(join(own, each), "utf-8")]));
      // (And what it came with that this runtime has no more: taken away with the bringing up.)
      const gone = (filesItCameAs(name, had.came) ?? []).filter((each) => !now.files!.includes(each));
      const up = bringUpProgram(dir, { program: readFileSync(join(own, "program.ts"), "utf-8"), meta: readFileSync(join(own, "meta.json"), "utf-8"), beside, gone }, `trama ${now.runtime}`);
      if (up) say(`[trama] ${name} among your projects (${dir}) was as it came with trama ${had.came.runtime}, and is now as it comes with trama ${now.runtime}: its version ${up.version}.${up.was !== undefined ? ` To have the one before again: trama rollback ${name} ${up.was}.` : ""}`);
      came = now;
    } catch (err) {
      say(`[trama] trama ${now.runtime} comes with another ${name} (${own}) than the one among your projects (${dir}), which is as it came with trama ${had.came.runtime} — and it could not be put in its place: ${messageOf(err)} Yours is still the one that ${does}.`);
      // (Its owner's word — a program made read-only, or what the project says of itself — is said once. Anything else
      // is tried again: nothing is noted of it. Which it was is told by what was thrown, and not by what is so of the
      // project: a file made read-only that stood in nobody's way is no reason to say this once and no more.)
      const why = messageOf(err);
      if (why !== whyNotReplaceable(dir) && why !== whyMetaNotReplaceable(dir)) return;
    }
  } else if (theirs !== now.mark && had?.seen?.mark !== now.mark) {
    say(`[trama] trama ${now.runtime} comes with another ${name} (${own}) than the one among your projects (${dir}), which is not as it came. Yours is the one that ${does}, and is left as you have it.`);
  }
  noteOf(name, { ...(came !== undefined && { came }), seen: now });
}
