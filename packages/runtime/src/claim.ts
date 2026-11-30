// A claim: a file only one can make. Runners are processes, and several may be
// at work on one project, or beside one user's projects, at the same moment:
// what only one of them is to do at a time — record a program as found, put a
// full file aside, bring one of the runtime's own programs up — is settled by
// who makes the file. Whoever finds it made leaves the thing to its maker.

import { closeSync, lstatSync, openSync, readFileSync, rmSync, writeSync } from "fs";
import { randomBytes } from "crypto";

/** How long a claim is taken for somebody's who is still at it. One older is its maker's no more: a runner that died left it. */
export const STALE_CLAIM_MS = 60_000;

/**
 * Claim what `path` stands for. Returns what lets go of it — to be called
 * when the thing is done, whatever came of it — or nothing, where another
 * has it.
 *
 * A claim says whose it is (in the file): what lets go of it lets go of its
 * maker's own, and of no other's — a maker that was so long about it that
 * its claim was taken for left, and taken, removes nothing of whoever has
 * it now.
 *
 * A claim left by a maker long gone (see `STALE_CLAIM_MS`) is taken over, by
 * one of those who find it: who that is, is settled as a claim is — by a
 * file only one of them can make (`<path>.taking`). Whoever has that looks
 * again: only one who is taking removes a claim that is not its own, so
 * what is long left then is the one that was found so, and what is not is
 * somebody's who has it since. (Removed where it lies by each who found it
 * left, the later of two would remove the claim the earlier had just made;
 * moved away instead, the same — one moves the other's new claim.) What a
 * taker that died at it left is itself long left in its turn, and removed.
 */
export function claim(path: string): (() => void) | undefined {
  const mine = `${process.pid}-${randomBytes(8).toString("hex")}`;
  /** Make a file that is not there, with these words in it: by one of those who try. */
  const made = (at: string, words: string): boolean => {
    let fd: number;
    try { fd = openSync(at, "wx"); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      return false;
    }
    try { writeSync(fd, words); } finally { closeSync(fd); }
    return true;
  };
  /** Whether what is at a path was made long ago: undefined, where nothing is there. */
  const longLeft = (at: string): boolean | undefined => {
    const there = lstatSync(at, { throwIfNoEntry: false });
    return there === undefined ? undefined : Date.now() - there.mtimeMs >= STALE_CLAIM_MS;
  };
  /** Let go of what is at a path, where it is this one's own: what is another's by now — or gone, or not to be read — is left. */
  const letGo = (at: string): void => {
    try {
      if (readFileSync(at, "utf-8") === mine) rmSync(at, { force: true });
    } catch { /* (Not this one's to remove.) */ }
  };
  if (!made(path, mine)) {
    // Somebody else's — unless whoever made it is long gone, and left it.
    if (longLeft(path) === false) return undefined;
    const taking = `${path}.taking`;
    if (!made(taking, mine)) {
      if (longLeft(taking) !== true) return undefined;
      rmSync(taking, { force: true });
      if (!made(taking, mine)) return undefined;
    }
    try {
      if (longLeft(path) === true) rmSync(path, { force: true });
      if (!made(path, mine)) return undefined;
    } finally {
      letGo(taking);
    }
  }
  return () => letGo(path);
}

/**
 * The same, waited for: asked again, a little later each time, for as long
 * as `waitMs` — where what the other is at is short, and is to be done
 * before this goes on. (Waited for where it stands — these are done between
 * two steps of a run's beginning, by nothing that can be come back to — and
 * so by the whole process: whatever else it serves waits too. Not for long.)
 */
export function claimWaitedFor(path: string, waitMs: number): (() => void) | undefined {
  const until = Date.now() + waitMs;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    const mine = claim(path);
    if (mine || Date.now() >= until) return mine;
    Atomics.wait(pause, 0, 0, 20);
  }
}
