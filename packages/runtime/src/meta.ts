// meta.json: what a project was created with. Written once, by `create` (or
// by hand, for a hand-written project), and read by every run.

import { readFileSync } from "fs";
import type { Budget } from "./budget.js";
import { guardPath } from "./path-guard.js";
import { describeJson, isJsonObject } from "./serializable.js";
import { messageOf } from "./errors.js";

export interface ProjectMeta {
  /** What the program is given as ctx.input. */
  input: { prompt?: string; args?: Record<string, unknown> } & Record<string, unknown>;
  createdAt?: string;
  piVersion?: string;
  /** The model and provider the project was created with; they take precedence over the global config. */
  model?: string;
  provider?: string;
  /** Whether crash-repair attempts replay the prior failed attempt's completed prefix at zero model cost before continuing live (overridden by RunOptions.replayOnRepair). */
  replayOnRepair?: boolean;
  /**
   * Standing budget cap for runs of this project (`{ cost?, tokens?, calls? }`):
   * combined with any budget a caller gives the run by taking the tighter of
   * each cap, and still counted under the budget of whatever run asked for it.
   */
  budget?: Budget;
  /** The project a run of this one is checked by, where the run names none (see RunOptions.checkWith): by a name, or by a path from here. */
  checkWith?: string;
  /**
   * The project a version of this one's program is validated by (see
   * `validateProgram`): by a name, or by a path from here. Where there is
   * none, a version is validated by the runtime's own rule — a run of it,
   * with the project's own arguments, that does not fail.
   */
  validateWith?: string;
  /** What the project is for, in words: for whoever chooses among projects (see contract.ts). */
  description?: string;
  /** What a run of the project is given, written as a tool's parameters are: a run whose arguments do not fit is not begun. */
  parameters?: Record<string, unknown>;
  /** What a run of the project gives, written as a shape is: a result that does not fit fails the `done` it was given with. */
  returns?: unknown;
}

/**
 * Read a project's meta.json. A file that is not what a run needs — not JSON,
 * or without an `input` object — is refused here, by name, rather than left to
 * fail wherever its contents are first used.
 */
export function readProjectMeta(projectDir: string): ProjectMeta {
  const raw = readFileSync(guardPath(projectDir, "meta.json"), "utf-8");
  const fail = (reason: string): Error => new Error(
    `Malformed meta.json in ${projectDir} — ${reason}\n` +
    `It needs to be a JSON object with an "input" object, like {"input": {"prompt": "...", "args": {}}}.`
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw fail(`Parse error: ${messageOf(err)}`);
  }
  if (!isJsonObject(parsed)) {
    throw fail(`expected a JSON object but got ${describeJson(parsed)}.`);
  }
  if (!isJsonObject(parsed.input)) throw fail(`"input" is ${parsed.input === undefined ? "missing" : "not an object"}.`);
  // (Its own arguments, where it has any: laid under what every run of it is given — a text there would be taken letter by letter, a list by its places.)
  const own: unknown = parsed.input.args;
  if (own != null && !isJsonObject(own)) throw fail(`"input"."args" is ${Array.isArray(own) ? "an array" : `a ${typeof own}`}, and is to be an object: the arguments the project has of its own.`);
  if (parsed.replayOnRepair != null && typeof parsed.replayOnRepair !== "boolean") {
    throw fail(`"replayOnRepair" must be a boolean.`);
  }
  return parsed as unknown as ProjectMeta;
}
