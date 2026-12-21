// Staging, copying, and atomic installation of a project's program and contract.
//
// A project is worked on in a private throwaway copy — when a writer creates
// or updates its program (`prepareProject`), when a fixer repairs a crash
// (`stageProject`), or when a candidate or replay runs (`copyProjectWith`).
// What the project says of itself (`meta.json`) is guarded against unintended
// edits (`metaHeld`), siblings beside the project remain reachable through
// links (`standAmong`), and installing or rolling back `program.ts` and
// `meta.json` with a history version happens as one atomic commit
// (`commitProgramVersion`).

import {
  accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "fs";
import { basename, dirname, join, relative } from "path";
import { tmpdir } from "os";
import { createHash, randomBytes } from "crypto";
import type { RolledBack } from "./runner-types.js";
import { heldIn, withHeld, type Held } from "./contract.js";
import { guardPath, identityOf, projectAt, realRootOf, wayTo } from "./path-guard.js";
import { ITSELF, copyTree, differences, entryAt, pathAsListed, readTree, thingOf, type Thing, type Tree } from "./tree.js";
import { mergeTree, type Unmerged } from "./merge.js";
import { stageFile, stageFileInProject, type StagedFile } from "./replace-file.js";
import { removeTempDir, removeWithThisProcess } from "./stopping.js";
import { journalEntriesOf } from "./journal.js";
import { messageOf } from "./errors.js";
import { requireProject } from "./project.js";
import { claimWaitedFor } from "./claim.js";
import { heldNow, heldOfVersion, readHistory, recordAsFound, recordVersion, textIsOf, textOfVersion, versionWith, versionsOf } from "./history.js";

/** Run fn in a temp directory, clean up afterwards regardless of outcome — including this process being stopped. */
export async function withTempDir<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const settled = removeWithThisProcess(dir);
  try {
    return await fn(dir);
  } finally {
    removeTempDir(dir);
    settled();
  }
}

/**
 * Do something in a directory of a copy that may be closed to it: a copy is
 * the runner's to open. The directory is left allowing what it allowed.
 */
export function inDirOfCopy<T>(dir: string, what: () => T): T {
  const allows = statSync(dir).mode;
  if ((allows & 0o700) === 0o700) return what();
  chmodSync(dir, (allows & 0o7777) | 0o700);
  try {
    return what();
  } finally {
    chmodSync(dir, allows & 0o7777);
  }
}

/** The directory a file at `place` is made in — or, if that is still to be made, the one it is made in. */
function whereMade(place: string): string {
  let dir = dirname(place);
  while (!existsSync(dir)) dir = dirname(dir);
  return dir;
}

/**
 * Put a program where a copy of a project has its program.ts — whatever the
 * directory it goes in allows: a copy is where programs are tried and
 * replaced. The new file allows what `mode` says or, where that is not said,
 * what the one it takes the place of allows — and its owner to replace it.
 * Throws where a directory is in the place of the program: `root` is the
 * project the copy is of, for saying so.
 */
export function putProgram(copyDir: string, root: string, program: string, mode?: number): void {
  const place = guardPath(copyDir, "program.ts");
  const had = statSync(place, { throwIfNoEntry: false });
  if (had?.isDirectory()) throw new Error(`No program can be tried in a copy of ${root}: its program.ts is a directory.`);
  inDirOfCopy(whereMade(place), () => stageFile(copyDir, "program.ts", program, mode ?? (had && (had.mode | 0o200))).commit());
}

/** What is said where a copy's meta.json had been changed by whoever worked in it (see `metaHeld`). */
export const META_PUT_BACK = "[trama] meta.json was changed in the copy that was worked in: it is put back as it was, and nothing of that is kept — what a project says of itself is not for whoever writes or fixes its program to change.";

/**
 * What a project says of itself — its meta.json: what it is for, what a run
 * of it takes and gives, who checks it — is the project's, and not for
 * whoever writes or fixes its program to change. Such a one works in a copy
 * of the project, with tools; the program it answers with is then tried in
 * that copy, and what it did there is kept with a program that works. So
 * the copy's meta.json is held here as the copy was made: the function
 * returned puts it back as it was — the name, and what is read by it — and
 * says whether it had been changed. Asked before a program is tried in the
 * copy, the program is held to what the project says and not to what its
 * writer made of that; and nothing of it is left to be kept.
 */
function metaHeld(copy: string): { read(): string | null; putBack(): boolean; hold(text: string): void } {
  const root = realRootOf(copy), name = join(root, "meta.json");
  const read = (): Buffer | null => { try { return readFileSync(guardPath(copy, "meta.json")); } catch { return null; } };
  const nameWas = entryAt(name);
  let was = read();
  let allowed: number | undefined;
  try { allowed = statSync(guardPath(copy, "meta.json"), { throwIfNoEntry: false })?.mode; } catch { /* (None that can be asked.) */ }
  const sameName = (): boolean => {
    const nameIs = entryAt(name);
    return nameIs?.kind === nameWas?.kind && (nameIs?.kind !== "link" || (nameWas?.kind === "link" && nameWas.text === nameIs.text));
  };
  /** Have the name be what it was, and what is read by it be `was`. */
  const put = (): void => inDirOfCopy(root, () => {
    if (!sameName()) {
      rmSync(name, { recursive: true, force: true });
      if (nameWas?.kind === "link") symlinkSync(nameWas.text, name);
    }
    if (was === null) return;
    // (A new file in the place of whatever is there: one that is there may allow no writing, and is not written through.)
    const place = guardPath(copy, "meta.json");
    const text = was;
    inDirOfCopy(whereMade(place), () => {
      rmSync(place, { recursive: true, force: true });
      writeFileSync(place, text, { flag: "wx", mode: (allowed ?? 0o644) & 0o7777 });
    });
  });
  return {
    read: () => read()?.toString("utf-8") ?? null,
    putBack() {
      const now = sameName() ? read() : null;
      if (sameName() && (was === null ? now === null : now !== null && now.equals(was))) return false;
      put();
      return true;
    },
    // (The project's own has been made this — at its making, see `Prepared.says` — and the copy's is from here on held as this.)
    hold(text) {
      was = Buffer.from(text);
      put();
    },
  };
}

/**
 * All that makes a directory's program.ts lead to its program, as the
 * directory stands: the name, each link and each directory on the way, the
 * file — each by what it is (see Entry), which is asked of the place,
 * whatever its directory lists or allows.
 */
export const programParts = (dir: string): Thing[] => wayTo(dir, "program.ts").flatMap((place) => thingOf(entryAt(place)) ?? []);

/**
 * Have what is beside a project be beside a copy of it: for each name in the
 * directory the project is in, a link of that name, to it, in the directory
 * the copy is in. So ".." leads from the copy to what it leads to from the
 * project — a file beside it that its program reads, a module it imports
 * from there, a project beside it that it runs.
 *
 * What is come to that way is the real thing, not a copy: what is done to it
 * is done. (So is what it comes to in turn — and from a directory beside the
 * project, ".." is the directory the project is in: by its name from there,
 * the project itself, and not the copy.) One step up is all there is: what
 * the directory the project is in is itself beside is not beside the copy.
 * And it is as much as can be found out: a directory that may not be listed
 * has nothing told of it, and a name the copy's own directory will not have
 * beside the copy is left out — the project's own, which is the copy's
 * there, before any.
 *
 * Returns the names put there, and the directory they are names in. A name
 * is not the thing: one that is made beside the copy, or taken away there,
 * is made or taken away in a directory that goes with the copy, and not
 * beside the project (see strandedBeside).
 */
export interface Beside { among: string; names: string[] }
function standAmong(root: string, privateDir: string): Beside {
  const among = dirname(root);
  let names: string[];
  try {
    names = readdirSync(among);
  } catch {
    return { among, names: [] };
  }
  const put = names.filter((name) => {
    const beside = join(among, name);
    // (Not the directory all this is made in, where that is beside the project: it would stand beside itself.)
    if (beside === privateDir) return false;
    try {
      symlinkSync(beside, join(privateDir, name));
      return true;
    } catch {
      return false;
    }
  });
  return { among, names: put };
}

/**
 * What was done beside a copy that is not thereby done beside its project:
 * each name made there, and each of those put there (see standAmong) that is
 * gone, or is something else now — another link among them. Told as what did
 * not arrive is told: the path — from the project — and why.
 */
export function strandedBeside(copy: string, beside: Beside): Unmerged[] {
  const dir = dirname(realRootOf(copy));
  const put = new Set(beside.names);
  const stranded: Unmerged[] = [];
  /** Whether a name put there is still the link that was put there. */
  const asPut = (name: string): boolean => {
    try {
      return readlinkSync(join(dir, name)) === join(beside.among, name);
    } catch {
      return false;
    }
  };
  try {
    for (const name of readdirSync(dir)) {
      if (name === basename(copy) || put.has(name)) continue;
      stranded.push({ path: `../${name}`, why: "it was made beside the copy that was worked in, and goes with it: beside the project there is no such thing" });
    }
    for (const name of beside.names) {
      if (asPut(name)) continue;
      stranded.push({ path: `../${name}`, why: "it was removed, or something else put there, beside the copy that was worked in: beside the project it is as it was" });
    }
  } catch { /* what cannot be looked at has nothing told of it */ }
  return stranded.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * Make, in `privateDir`, a copy of a project — to try a program in, or for an
 * agent to look at and work in: what the project is and holds (see copyTree),
 * with `program` as its program.ts where one is given. Returns where the
 * copy is, what the project was when it was copied, and the names put beside
 * the copy for what is beside the project.
 *
 * The copy allows what the project allows, to everybody: so it is made in a
 * directory that is this runner's alone, and is nobody else's to come to. It
 * has the project's name there, and what is beside the project beside it (see
 * standAmong) — nothing else is to be in that directory. Where what is
 * copied is itself a copy of a project — as where a candidate is validated
 * in the project as an agent prepared it — `among` names the project: what
 * is beside the copy is what is beside that, and nothing an agent made
 * beside its own.
 *
 * The project's journals are not carried over: they are the record of its
 * runs, not part of what a run works on, and a copy is where a run is tried.
 *
 * In everything else the copy is as the project is, so that what a program
 * can do in the one it can do in the other: what a run did in a copy is
 * merged back into the project, and must not have been possible only there.
 * The one exception is the program: the one to be tried, in the place of
 * the project's. It allows what the project's allows — and its owner to
 * replace it — and is put there whatever the directory it goes in allows:
 * a copy is where programs are tried and replaced, and whether the project's
 * own may be is said of the project, where one is to take its place (see
 * whyNotReplaceable). A project with a directory where its program should be
 * has no place for one, and is not copied to try one in.
 */
export function copyProjectWith(projectDir: string, privateDir: string, program?: string, among = projectDir): { copy: string; held: Tree; beside: Beside } {
  const root = projectAt(projectDir);
  const itsOwn = realRootOf(privateDir);
  const copyDir = join(itsOwn, basename(root) || "project");
  mkdirSync(copyDir);
  const beside = standAmong(projectAt(among), itsOwn);
  const journals = journalEntriesOf(root);
  const theCopy = identityOf(copyDir);
  const held = copyTree(root, copyDir, (at, entry) => {
    if (entry.kind === "other") return false;
    if (entry.id === theCopy) {
      throw new Error(`A copy of ${root} cannot be made inside it, at ${at}. (Is the temp directory in the project?)`);
    }
    return journals.has(entry.id);
  });
  if (program !== undefined) putProgram(copyDir, root, program);
  return { copy: copyDir, held, beside };
}

/**
 * A question to ask of a copy an agent has worked in: whether what is at its
 * path is still the directory that was read (`was`). An agent can move its
 * copy away and leave a link there, or nothing: what is done next is done in
 * the copy, not in what a link leads to, nor in a directory made anew.
 */
const sameCopyAs = (copy: string, was: Tree) => (): void => {
  const there = entryAt(copy), itself = was.get(ITSELF);
  if (!(there?.kind === "dir" && itself?.kind === "dir" && there.id === itself.id)) {
    throw new Error("the copy that was worked in is no longer where it was made: it was moved away, or something else put in its place");
  }
};

/** A copy of a project that a fix is asked for in, and then tried in. */
export interface Staged {
  /** Where the copy is. */
  copy: string;
  /** What the project held when it was copied: what its places are compared with when what was done in the copy is merged in. */
  held: Tree;
  /** The names put beside the copy, for what is beside the project (see standAmong). */
  beside: Beside;
  /** Throws if what is at the copy's path is no longer the copy: moved away, say, with a link left in its place. */
  intact(): void;
  /** Puts the copy's meta.json back as it was when the copy was made, and says whether it had been changed (see `metaHeld`). */
  own(): boolean;
  /** The copy as it was before anything was done in it. What differs from this afterwards is what was done: by the agent, and by the run of its fix. */
  before: Tree;
  /**
   * The program as the copy had it then: all that made program.ts lead to it
   * (see programParts), the place it led to — which is the place of the
   * project's program in the project — as it is and as the copy listed it,
   * and what the file allowed.
   */
  program: { parts: Thing[]; place: string; listed: string | undefined; allowed: number };
  /** The program that is to be tried, as the copy has it when the trial begins (see fixIn). */
  fix: FixInPlace;
  /** The paths, beside the program's own place, at which the copy is other than it was once the agent has worked in it and its fix is in place. */
  changed?: string[];
}

/**
 * A program in the copy it is to be tried in: where the copy really is, the
 * name its directory lists for program.ts, what the file allows, and all
 * that makes program.ts lead to it (see programParts).
 */
interface FixInPlace { root: string; name: string; allowed: number; parts: Thing[] }
export function fixIn(copy: string): FixInPlace {
  const root = realRootOf(copy);
  return {
    root,
    name: pathAsListed(copy, join(root, "program.ts")) ?? "program.ts",
    allowed: statSync(guardPath(copy, "program.ts")).mode,
    parts: programParts(copy),
  };
}

/** Make a copy of a project to ask for a fix in, or to try one in: with `program` as its program. */
export function stageProject(projectDir: string, privateDir: string, program: string): Staged {
  const { copy, held, beside } = copyProjectWith(projectDir, privateDir, program);
  const place = guardPath(copy, "program.ts");
  const before = readTree(copy);
  const fix = fixIn(copy);
  return {
    copy, held, beside, before, intact: sameCopyAs(copy, before), own: metaHeld(copy).putBack, fix,
    program: { parts: fix.parts, place, listed: pathAsListed(copy, place), allowed: fix.allowed },
  };
}

/**
 * A copy of a project for the agent that writes its program to work in: to
 * look at what the program is to work with, and to make what the program
 * needs beside it — a package installed, a module, a file. `keep` carries
 * what the agent made there into the project, and returns what did not
 * arrive, with the paths it made or changed: it is for when the program has
 * been found to work in a copy of this one, and is in the project.
 *
 * The program is no part of that: it is what the agent answers with,
 * validated and installed as that, and what the agent left at program.ts —
 * the name, each link it led through, and the file it led to — stays in its
 * copy. So that the answer is validated where it will be installed, `ready`
 * has the name program.ts be, in the copy, what it was before the agent
 * worked: a link the agent put there is taken away, and one it took away is
 * put back. Where the way from the name is then still not what it was — a
 * link further along made to lead elsewhere, a directory on it replaced —
 * the copy is no place to validate the answer in, and `ready` says so.
 */
export interface Prepared {
  /** Where the copy is. */
  copy: string;
  /**
   * Make the copy what a candidate can be validated in a copy of (see above).
   * Throws if it cannot be: what is at the copy's path is no longer the copy
   * (moved away, say, with a link left in its place), or program.ts does not
   * lead there where it led.
   */
  ready(): void;
  /**
   * Put the copy's meta.json back as it was when the copy was made (see
   * `metaHeld`), and say whether it had been changed: asked once whoever
   * writes has worked, before anything is tried in the copy. Throws, as
   * `ready` does, where what is at the copy's path is no longer the copy.
   */
  own(): boolean;
  /**
   * The copy's meta.json as whoever wrote left it — or null, where none can
   * be read: at a project's making, what its writer says there of what the
   * project takes and gives is the project's contract (see `createProject`).
   * Asked before `own`. Throws where the copy is no longer the copy.
   */
  said(): string | null;
  /** The project's meta.json has been made `text`: the copy's is made the same, and is held as that from here on. */
  says(text: string): void;
  keep(): { changed: string[]; unmerged: Unmerged[] };
}

export function prepareProject(projectDir: string, privateDir: string, program?: string): Prepared {
  // (With `program`: the copy's program is that text — a version of the project's that is to be written from, which is not the program as it is.)
  const { copy, held, beside } = copyProjectWith(projectDir, privateDir, program);
  const before = readTree(copy);
  const intact = sameCopyAs(copy, before);
  const root = realRootOf(copy);
  const name = join(root, "program.ts");
  /** The paths of the copy that are its program's, as it stands: the name, and what it leads through and to — but for directories, which hold other things too. */
  const programAt = (): string[] => [name, ...wayTo(copy, "program.ts")]
    .flatMap((place) => (entryAt(place)?.kind === "dir" ? [] : pathAsListed(copy, place) ?? []));
  /**
   * The way from the name to the program, as it stands: each place on it, and
   * what kind of thing is there — but that a file, or nothing yet, is all one:
   * either is a place a program can be put. (What a link says is not asked:
   * where it leads is the places that follow.)
   */
  const way = (): string => [name, ...wayTo(copy, "program.ts")].map((place) => {
    const there = entryAt(place);
    return `${relative(root, place)} ${there === undefined || there.kind === "file" ? "" : there.kind}`;
  }).join("\n");
  // What the name was, the way from it, and the program's places: before the agent worked, and as the agent left them.
  const nameWas = entryAt(name);
  const wayWas = way();
  const places = programAt();
  const meta = metaHeld(copy);
  return {
    copy,
    // (Only in the copy itself: where it was moved away and something else put in its place, nothing is read or written
    // there — and nothing of it is tried or kept either, see `ready`.)
    own() {
      intact();
      return meta.putBack();
    },
    said() {
      intact();
      return meta.read();
    },
    says(text) {
      intact();
      meta.hold(text);
    },
    ready() {
      intact();
      places.push(...programAt());
      const nameIs = entryAt(name);
      const asItWas = nameIs?.kind === "link" ? nameWas?.kind === "link" && nameWas.text === nameIs.text : nameWas?.kind !== "link";
      if (!asItWas) {
        inDirOfCopy(root, () => {
          rmSync(name, { force: true });
          if (nameWas?.kind === "link") symlinkSync(nameWas.text, name);
        });
      }
      if (way() !== wayWas) throw new Error("program.ts does not lead, in the copy that was worked in, where it led before: a program validated there would not be the program where it is installed");
    },
    keep() {
      intact();
      // (With what is closed opened for the reading: a copy was made of this one to validate in, but not of all
      // of it — what is left out of a copy, a directory of journals, was not looked into.)
      const after = readTree(copy, true);
      // At the program's places — where they were, where the agent left them, and where they are now that the
      // name is as it was (which a directory may list in other letters than it did) — the copy is taken to have
      // been as it is: nothing was done there that is to arrive.
      // And at meta.json, which is the project's (see `metaHeld`): whatever is there, nothing of it is to arrive.
      const says = pathAsListed(copy, join(root, "meta.json"));
      for (const path of [...places, ...programAt(), ...(says === undefined ? [] : [says])]) {
        const there = after.get(path);
        if (there) before.set(path, there);
        else before.delete(path);
      }
      return { changed: differences(before, after), unmerged: [...mergeTree(copy, projectDir, before, held), ...strandedBeside(copy, beside)] };
    },
  };
}

/** A project's program text — null if it has none. Throws if what is in its place is no file. */
export function programIn(projectDir: string): string | null {
  // (What the guard lets through is a file, a directory, or nothing yet: reading it waits on nothing.)
  const place = guardPath(projectDir, "program.ts");
  try {
    return readFileSync(place, "utf-8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "EISDIR") throw new Error(`${place} is a directory, not a program.`);
    throw err;
  }
}

/**
 * Why a project's program cannot be given a successor — or null if it can.
 *
 * A program is replaced by a new file taking its place, which the system
 * allows whatever the old file's permissions say. So the old file is asked: a
 * program its owner has made read-only is not replaced. A directory in its
 * place is no program, and no file takes the place of one. And the new file
 * has to be made beside it, in a directory that is there or can be made.
 *
 * This is the rule stageProgram enforces. It is also asked before work whose
 * only use is a new program — an update, a repair — is begun.
 */
export function whyNotReplaceable(projectDir: string): string | null {
  // A program is a project's: where no project is, none is put.
  let place: string;
  let there: ReturnType<typeof statSync>;
  try {
    projectAt(projectDir);
    place = guardPath(projectDir, "program.ts");
    there = statSync(place, { throwIfNoEntry: false });
  } catch (err) {
    return `The program cannot be replaced: ${messageOf(err)}`;
  }
  const allows = (path: string, what: number) => {
    try { accessSync(path, what); return true; } catch { return false; }
  };
  if (there?.isDirectory()) return `The program cannot be replaced: ${place} is a directory.`;
  if (there && !allows(place, constants.W_OK)) return `The program cannot be replaced: ${place} is read-only.`;
  const dir = whereMade(place);
  if (!allows(dir, constants.W_OK | constants.X_OK)) return `The program cannot be replaced: nothing can be created in ${dir}.`;
  return null;
}

/**
 * Why what a project says of itself (meta.json) is not to be put another in
 * the place of, if it is not: its owner made it read-only. Their word, as
 * of a program (see whyNotReplaceable) — a file that takes another's place
 * would else take it whatever the other allowed.
 */
export function whyMetaNotReplaceable(projectDir: string): string | null {
  try {
    const place = guardPath(projectDir, "meta.json");
    const there = statSync(place, { throwIfNoEntry: false });
    if (there?.isFile()) {
      try { accessSync(place, constants.W_OK); } catch { return `What the project says of itself cannot be replaced: ${place} is read-only.`; }
    }
    return null;
  } catch (err) {
    return `What the project says of itself cannot be replaced: ${messageOf(err)}`;
  }
}

/**
 * Get a program ready to become a project's program.ts: written beside the
 * one that is there, to take its place in one move — so program.ts is never
 * half a program, whatever happens in the middle of writing it.
 *
 * It is a new file that takes the place: the old one's permissions are carried
 * over, but not a second hard link to it, or its owner.
 */
export function stageProgram(projectDir: string, source: string): StagedFile {
  const refusal = whyNotReplaceable(projectDir);
  if (refusal) throw Object.assign(new Error(refusal), { code: "EACCES" });
  return stageFileInProject(projectDir, "program.ts", source);
}

/**
 * Put a program's new text into `program.ts` — and, where `nextMeta` is given,
 * the project's `meta.json` beside it — ordered so that a failure at any step
 * leaves the project as it was: the new program (and meta) are written beside
 * the old ones (nothing else is touched if even that cannot be done), the
 * version is recorded, and only then do the staged files take their place —
 * each in one move, so `program.ts` is never half-written and never a program
 * that is not on record. (Replacing `meta.json` and `program.ts` is two moves,
 * not one: if the second fails, the previous `meta.json` is put back.)
 */
function commitProgramVersion(
  projectDir: string,
  source: string,
  record: () => (() => void) & { version: number },
  nextMeta?: (previous: Buffer) => string,
): number {
  const program = stageProgram(projectDir, source);
  let unrecord: (() => void) & { version?: number } = () => {};
  let meta: StagedFile | undefined, was: Buffer | undefined, replaced = false;
  try {
    if (nextMeta) {
      was = readFileSync(guardPath(projectDir, "meta.json"));
      const next = nextMeta(was);
      // (Written where it is to say something else — and not over one its owner made read-only: that is their word, as of a program.)
      if (!was.equals(Buffer.from(next))) {
        const refusal = whyMetaNotReplaceable(projectDir);
        if (refusal) throw Object.assign(new Error(refusal), { code: "EACCES" });
        meta = stageFileInProject(projectDir, "meta.json", next);
      }
    }
    unrecord = record();
    meta?.commit();
    replaced = meta !== undefined;
    program.commit();
  } catch (err) {
    unrecord();
    program.discard();
    // (What the project says is what it said, where its program is the one it was.)
    if (replaced && was) { try { stageFileInProject(projectDir, "meta.json", was).commit(); } catch { /* (Not to be put back: said by what is thrown.) */ } }
    else meta?.discard();
    throw err;
  }
  return unrecord.version!;
}

/**
 * Make a validated program the project's program.ts and record it as a new
 * version. A repair made while validating is not a version of its own — it is
 * noted in the history index only.
 */
export function installValidatedProgram(
  projectDir: string,
  validated: { source: string; repairedError?: string },
  reason: "create" | "update",
  prompt: string,
  /** The version an update was written from, where its caller knows: else it is the version the program is. */
  parent?: number | null,
  /**
   * What the project is to take and give with this program, where whoever
   * asked for the update says: its meta.json as it is then to be (`text`),
   * and what of it a version is made under (`held`). The two are made the
   * project's together, or neither is.
   */
  says?: { text: string; held: Held },
): number {
  // Where what the project takes and gives is to be replaced, put the project as it is on record first, where it
  // is not: what it took and gave may have been written by hand, and nothing is lost by it.
  if (says) recordAsFound(projectDir);
  // (By its text: what a program was written from is a program, whatever the project took and gave.)
  const from = reason === "update" ? { parent: parent !== undefined ? parent : textIsOf(projectDir) ?? null } : {};
  const notes = validated.repairedError
    ? [{ reason: `${reason}-repair`, timestamp: new Date().toISOString(), error: validated.repairedError }]
    : [];
  return commitProgramVersion(
    projectDir,
    validated.source,
    () => recordVersion(projectDir, validated.source, reason, prompt, notes, from, says?.held),
    says ? () => says.text : undefined,
  );
}

/**
 * Put a program that comes with the runtime in the place of the one a
 * project has — the project being one the runtime put among the user's, its
 * program still as it came: the program, what the project says of itself
 * (meta.json), and what the runtime has beside them for it. It is a version
 * on record (`came`, with which runtime), after the program as it was —
 * which is put on record first, where it is not — and so gone back from as
 * any version is. Nothing is run, and nothing validated: it came with the
 * runtime that is at work.
 *
 * All of it or none. Where the program is not to be replaced at all (see
 * whyNotReplaceable), or what is to be replaced beside it cannot be read —
 * what it holds could not be put back — nothing is touched. What is beside
 * the program is then put there first, each file in one move — and what
 * came with it and is the runtime's no more (`gone`) taken away — and all of
 * that is put back as it was where the program cannot then take its place.
 *
 * Returns the version it is, and the one the program was — or nothing, where
 * the project has all of it already: another runner brought it up meanwhile.
 * (Two that do so at the same moment may each make a version of it, with the
 * one text: as two that go back to one version at once do.)
 */
export function bringUpProgram(
  projectDir: string,
  own: { program: string; meta: string; beside: Record<string, string>; gone?: string[] },
  detail: string,
): { version: number; was?: number } | undefined {
  // (What a file holds — or nothing, where there is none: one that is there and cannot be read is not one that is not there.)
  const has = (path: string): Buffer | null => {
    try { return readFileSync(guardPath(projectDir, path)); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  };
  const same = (path: string, text: string): boolean => has(path)?.equals(Buffer.from(text)) === true;
  const gone = (own.gone ?? []).filter((path) => !Object.hasOwn(own.beside, path));
  if (same("program.ts", own.program) && same("meta.json", own.meta) && Object.entries(own.beside).every(([path, text]) => same(path, text)) && gone.every((path) => has(path) === null)) return undefined;
  const refusal = whyNotReplaceable(projectDir) ?? (same("meta.json", own.meta) ? null : whyMetaNotReplaceable(projectDir));
  if (refusal) throw Object.assign(new Error(refusal), { code: "EACCES" });
  // What is to be replaced or taken away, as it is: read before anything is touched, to be put back by.
  const old = new Map([...Object.keys(own.beside), ...gone].map((path) => [path, has(path)] as const));
  // The project as it is, on record first where it is not: what it was is a version, and can be gone back to.
  recordAsFound(projectDir);
  const was = textIsOf(projectDir);
  const held = heldIn(JSON.parse(own.meta) as { parameters?: unknown; returns?: unknown });
  const put: Array<[string, Buffer | null]> = [];
  try {
    for (const [path, text] of Object.entries(own.beside)) {
      stageFileInProject(projectDir, path, text).commit();
      put.push([path, old.get(path)!]);
    }
    for (const path of gone) {
      rmSync(guardPath(projectDir, path), { force: true });
      put.push([path, old.get(path)!]);
    }
    const version = commitProgramVersion(projectDir, own.program, () => recordVersion(projectDir, own.program, "came", detail, [], {}, held), () => own.meta);
    return { version, ...(was !== undefined && { was }) };
  } catch (err) {
    for (const [path, held] of put) {
      try {
        if (held === null) rmSync(guardPath(projectDir, path), { force: true });
        else stageFileInProject(projectDir, path, held).commit();
      } catch { /* (Not to be put back: said by what is thrown.) */ }
    }
    throw err;
  }
}

/**
 * Put a validated program on record as a version of the project, beside
 * the program: program.ts is not touched, and nothing else of the project
 * is. It is a version like any — it can be run by its number, and gone to
 * — that the program was never made. Returns its number.
 */
export function keepBeside(
  projectDir: string,
  validated: { source: string; repairedError?: string },
  detail: string | undefined,
  parent: number | null,
  /** What it was made under, where that is not what the project says: it is on record under that, and the project's is not touched. */
  under?: Held,
): number {
  return recordVersion(projectDir, validated.source, "update", detail, validated.repairedError
    ? [{ reason: "update-repair", timestamp: new Date().toISOString(), error: validated.repairedError }]
    : [], { parent, aside: true }, under).version;
}

/** Validate that `version` is a positive integer and exists in `projectDir`'s history. */
function requireVersion(projectDir: string, version: number): number {
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw new Error("A version is named by its number: 1 and up.");
  }
  if (!versionsOf(projectDir).some((one) => one.version === version)) {
    throw new Error(`No version ${version} is in the history of ${projectDir}: \`trama history <name>\` shows those there are.`);
  }
  return version;
}

/**
 * The version a new one is written from, where it is to be kept beside the
 * program: the one that is named — which is to be there — or the program as
 * it is, put on record first where it is not (nothing is lost by it).
 */
export function writtenFrom(projectDir: string, named?: number): number | null {
  if (named === undefined) {
    recordAsFound(projectDir);
    return readHistory(projectDir).current ?? null;
  }
  return requireVersion(projectDir, named);
}

/**
 * The program of a run that is of a version: that version's text, in a file
 * of the run's own in the project's directory — where the project's program
 * is, so that what is beside the program is beside it: a module it imports
 * by a relative path, a file it reads by where its own is. (Started from its
 * file in the history, a version that had been found to work where the
 * program is could not be run.) The project's program is not touched, and
 * the file is taken away when the run is over: `remove`.
 */
export function besideTheProgram(projectDir: string, version: number, source: string): { entry: string; remove(): void } {
  const entry = `.trama-run-${randomBytes(6).toString("hex")}.ts`;
  const place = guardPath(projectDir, entry);
  try {
    writeFileSync(place, source, { flag: "wx" });
  } catch (err) {
    throw new Error(`Version ${version} could not be put beside the program of ${projectDir} to be run: ${messageOf(err)}`);
  }
  // (Taken away with this process too, should it end before the run does: it is the run's, and no file of the project's.)
  const settled = removeWithThisProcess(place);
  return { entry, remove: () => { rmSync(place, { force: true }); settled(); } };
}

/** Serialize only the synchronous check-and-commit step. A writer or
 * validator may itself run other projects, so never hold this across an await. */
export function withProjectChange<T>(projectDir: string, commit: () => T): T {
  const release = claimWaitedFor(guardPath(projectDir, join("history", ".set")), 2_000);
  if (!release) throw new Error(`Something of ${basename(projectDir)} is being set by another trama: nothing was set.`);
  try { return commit(); } finally { release(); }
}

/**
 * Go back to a version of a project's program: its text becomes program.ts
 * again, as a new version — so history only grows, and a rollback can be
 * gone back on as anything can. The program as it is now is put on record
 * first where it is not: nothing is lost by it.
 *
 * A version is a program and what the project took and gave when it was
 * made: where that is not what the project says now, it is put back with
 * the program (`contract: "back"`) — its meta.json's `parameters` and
 * `returns`, and nothing else of the file — so that the program is held to
 * what it was written to. Where it is on no record (a version from before
 * such texts were kept), the program alone is gone back to, and that is
 * said (`contract: "unknown"`).
 *
 * Nothing is run, and nothing validated: a rollback has no effect but the
 * program's text and what it is held to, and costs nothing. Nor is anything
 * else of the project touched — its state, its files. (So the old program
 * meets the project as it is now, which its next run will show.)
 */
export function rollbackTo(projectDir: string, version: number, ifCurrent?: number): RolledBack {
  requireProject(projectDir);
  requireVersion(projectDir, version);
  return withProjectChange(projectDir, () => restoreVersion(projectDir, version, ifCurrent));
}

function restoreVersion(projectDir: string, version: number, ifCurrent?: number): RolledBack {
  const text = textOfVersion(projectDir, version);
  // What it was made under: put back with it, where that is not what the project says now and is on record.
  const now = heldNow(projectDir), then = heldOfVersion(projectDir, version);
  if (ifCurrent !== undefined) {
    // Check before even the no-op path. An intervening promotion and rollback
    // can leave identical text under a different version number.
    const { current, versions } = readHistory(projectDir, { runs: 0 });
    if (!now || current !== ifCurrent) {
      throw new Error(`The project changed during evaluation: expected version ${ifCurrent}, found ${current ?? "unrecorded changes"}. Nothing was promoted.`);
    }
    const candidate = versions.find(entry => entry.version === version);
    if (candidate?.sha256 !== createHash("sha256").update(text).digest("hex") || (now.mark !== then.mark && !then.held)) {
      throw new Error(`The recorded source or contract for version ${version} changed or is unavailable. Nothing was promoted.`);
    }
  }
  const other = now !== undefined && now.mark !== then.mark;
  const back = other ? then.held : undefined;
  // What is the project already is not gone back to.
  if (programIn(projectDir) === text && back === undefined) return { unchanged: true, version: versionWith(projectDir, createHash("sha256").update(text).digest("hex")) ?? version };
  // Asked before anything is put on record: where the program cannot be replaced, there is nothing to prepare for.
  const refusal = whyNotReplaceable(projectDir);
  if (refusal) throw new Error(refusal);
  recordAsFound(projectDir);
  const next = commitProgramVersion(
    projectDir,
    text,
    () => recordVersion(projectDir, text, "rollback", undefined, [], { from: version }, back),
    back ? (was) => JSON.stringify(withHeld(JSON.parse(was.toString("utf-8")) as Record<string, unknown>, back), null, 2) : undefined,
  );
  return { version: next, from: version, ...(other && { contract: back ? "back" as const : "unknown" as const }) };
}
