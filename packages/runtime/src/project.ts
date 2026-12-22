// What a project is on disk before anything of it is run: the files trama
// keeps around a program.ts, the config a run of it goes by, and the state
// its last run left.

import {
  readFileSync, writeFileSync, mkdirSync, existsSync,
  statSync, symlinkSync, rmSync, renameSync, readlinkSync, accessSync, constants,
} from "fs";
import { AsyncLocalStorage } from "async_hooks";
import { randomBytes } from "crypto";
import { join, dirname, resolve, sep } from "path";
import { homedir } from "os";
import { fileURLToPath } from "url";
import type { TramaConfig } from "./runner-types.js";
import { checkedBudget } from "./budget.js";
import { checkedAgents } from "./outside-agent.js";
import { guardPath, projectAt } from "./path-guard.js";
import { stageFileInProject, stagedNameFor } from "./replace-file.js";
import { readProjectMeta } from "./meta.js";
import { describeJson, isJsonObject } from "./serializable.js";
import { messageOf } from "./errors.js";
import { dirOfTheRunner, notInARun, projectsOfTheRunner } from "./bridge-client.js";
import { claimWaitedFor } from "./claim.js";

// --- Locating the runtime itself ---

/** The installed @trama-dev/runtime package — this file lives in its dist/. */
export const RUNTIME_PACKAGE_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

let cachedRuntimeVersion: string | undefined;

/**
 * The runtime's own version, as its package says it (cached once read) — or
 * undefined where its `package.json` cannot be read.
 */
export function runtimeVersion(): string | undefined {
  if (cachedRuntimeVersion !== undefined) return cachedRuntimeVersion;
  try {
    const version = JSON.parse(readFileSync(join(RUNTIME_PACKAGE_DIR, "package.json"), "utf-8")).version;
    if (version != null) cachedRuntimeVersion = String(version);
  } catch { /* unreadable package.json: caller decides whether to stay silent or fall back */ }
  return cachedRuntimeVersion;
}

/**
 * Where the user's trama data lives: `~/.trama` — or, of a process that a
 * run started, where the run's runner has it (see `dirOfTheRunner`): in a
 * run there is one such directory, the runner's, whatever home a program or
 * a command of the run was given.
 */
export const tramaDir = (): string => dirOfTheRunner() ?? join(homedir(), ".trama");

const scopedProjectsDir = new AsyncLocalStorage<string>();

/** The scoped projects directory active in this runner execution branch, if any. */
export const currentProjectsDir = (): string | undefined => scopedProjectsDir.getStore();

/** Execute `fn` with `projectsDir()` scoped to `dir` (or keep the current scope when `dir` is undefined). */
export function withProjectsDir<T>(dir: string | undefined, fn: () => T): T {
  return dir === undefined ? fn() : scopedProjectsDir.run(resolve(dir), fn);
}

/** Where the user's projects live (`~/.trama/projects`, or the run's scoped `projectsDir`), each a directory by its name. */
export const projectsDir = (): string => scopedProjectsDir.getStore() ?? projectsOfTheRunner() ?? join(tramaDir(), "projects");

export function checkedProjectsDir(dir: string): string {
  if (typeof dir !== "string" || dir.trim() === "") throw new Error("projectsDir must be a non-empty directory path");
  const resolved = resolve(dir);
  if (!isDirectory(resolved)) throw new Error(`projectsDir takes a directory, and there is none at ${resolved}`);
  return resolved;
}

/** Whether `dir` holds a project's `meta.json`. */
export const hasProjectMeta = (dir: string): boolean => existsSync(join(dir, "meta.json"));

/** Whether a directory exists at `dir` (following symlinks). */
export const isDirectory = (dir: string): boolean => statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;

export function validateProjectName(name: string): void {
  // (One line of text, too: a name is shown, in a line of its own making, wherever its project is spoken of.)
  if (!name || /[\/\\\x00-\x1f\x7f]/.test(name) || name === "." || name === "..") {
    throw new Error(`Invalid project name: ${JSON.stringify(name)}. Must be a simple directory name without path separators.`);
  }
}

export function resolveProject(name: string): string {
  validateProjectName(name);
  const dir = join(projectsDir(), name);
  if (!isDirectory(dir)) {
    throw new Error(`Project "${name}" not found. Run \`trama list\` to see available projects.`);
  }
  return dir;
}

/** Assert that a project exists at `projectDir`. */
export function requireProject(projectDir: string): void {
  if (!hasProjectMeta(projectDir)) {
    throw new Error(
      `Project not found at ${projectDir}. ` +
      `Run \`trama list\` to see available projects.`
    );
  }
}

/** Write a JSON file atomically via a sibling temp file and rename. */
export function writeJsonAtomic(path: string, data: unknown): void {
  const coming = `${path}.${randomBytes(6).toString("hex")}`;
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(coming, JSON.stringify(data, null, 2) + "\n");
    renameSync(coming, path);
  } catch (err) {
    rmSync(coming, { force: true });
    throw err;
  }
}

// --- Project scaffolding ---
//
// A project is not one runner's alone: runs of it begin together — runs that
// work together, a loop that starts several — and each runner makes
// ready what a run needs. So nothing here is made in steps another could come
// between, or see half done. Each thing is looked at once; where it is not as
// it should be, what should be there is made whole beside it and put in its
// place in one move. Runners that do so at the same moment each put the same
// thing there, and whoever reads the place finds the old or the new.

/**
 * Point the project's node_modules/@trama-dev/<name> at an installed package,
 * so program.ts can import it. Replaces any existing symlink whose target
 * differs (including user-managed ones). Only refuses to touch a real
 * directory/file to avoid destroying user content.
 *
 * The link points outside the project, and is meant to. Where it is put is
 * inside it, like everything else the runtime writes: a project whose
 * node_modules leads somewhere else is refused, not followed there.
 */
function linkPackage(projectDir: string, name: string, target: string): void {
  const linkDir = guardPath(projectDir, join("node_modules", "@trama-dev"));
  // Not through the guard: it is the link itself that is looked at and replaced, not what it points at.
  const linkPath = join(linkDir, name);

  // One look says all there is to know of the place: what the link there says, that what is there is no link
  // (the system's answer to asking what it says: EINVAL), or that nothing is.
  try {
    if (readlinkSync(linkPath) === target) return;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EINVAL") {
      throw new Error(
        `${linkPath} exists and is not a symlink. ` +
        `trama needs this path for module resolution. ` +
        `Remove it manually or rename it to proceed.`
      );
    }
    if (code !== "ENOENT") throw err;
  }

  // The link is made beside its place and moved into it: the place is never without one for a moment — a
  // program of another runner's may be resolving it — and a link another runner put there meanwhile is one
  // that says the same. (A directory that somebody made there meanwhile is not moved over: the system refuses.)
  mkdirSync(linkDir, { recursive: true });
  const staged = stagedNameFor(linkPath);
  symlinkSync(target, staged, "dir");
  try {
    renameSync(staged, linkPath);
  } catch (err) {
    rmSync(staged, { force: true });
    throw err;
  }
}

/**
 * Put a file the runtime keeps in a project in its place, in one move: it
 * is written beside the place and moved into it, and not written into what
 * is there (see stageFile). Whoever reads the place at that moment — another
 * runner, making the same project ready; a run after one that was stopped in
 * the middle of this — reads all of the old or all of the new, and never the
 * beginning of one. A file that is there hands on its permissions, and a
 * link to it stays the link.
 *
 * Taking a file's place does not ask the file's leave, as writing into it
 * does: so it is asked here. A file its owner has closed to writing stays as
 * it is.
 *
 * Where no file can be made beside it — a project whose own directory is
 * closed to that, and whose files are not — the content is written into the
 * file, as it always was: there is no other way to it there, and a project
 * kept so is still one that can be run.
 */
export function putInProject(projectDir: string, relativePath: string, content: string): void {
  const place = guardPath(projectDir, relativePath);
  if (existsSync(place)) accessSync(place, constants.W_OK);
  try {
    stageFileInProject(projectDir, relativePath, content).commit();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EACCES" && code !== "EPERM" && code !== "EROFS") throw err;
    writeFileSync(place, content);
  }
}

/** Make sure package.json exists and declares an ES module (program.ts uses top-level await). */
function ensureModulePackageJson(projectDir: string): void {
  const pkgPath = guardPath(projectDir, "package.json");
  if (!existsSync(pkgPath)) {
    putInProject(projectDir, "package.json", JSON.stringify({ type: "module" }, null, 2));
    return;
  }
  const advice = "trama will not overwrite it automatically; fix or remove it and try again.";
  let pkg: unknown;
  try {
    pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
  } catch (err) {
    throw new Error(
      `Malformed package.json at ${pkgPath}. ${advice}\n` +
      `Parse error: ${messageOf(err)}`
    );
  }
  if (!isJsonObject(pkg)) {
    throw new Error(`Malformed package.json at ${pkgPath} — expected a JSON object but got ${describeJson(pkg)}. ${advice}`);
  }
  if (pkg.type !== "module") {
    pkg.type = "module";
    putInProject(projectDir, "package.json", JSON.stringify(pkg, null, 2));
  }
}

/** Make sure .gitignore excludes what trama generates, without disturbing existing entries. */
function ensureGitignore(projectDir: string): void {
  const giPath = guardPath(projectDir, ".gitignore");
  const required = ["node_modules/", "state.json", "logs/", "history/"];
  const existing = existsSync(giPath) ? readFileSync(giPath, "utf-8") : "";
  const present = new Set(existing.split("\n").map(line => line.trim()));
  const missing = required.filter(entry => !present.has(entry));
  if (missing.length === 0) return;
  const separator = existing === "" || existing.endsWith("\n") ? "" : "\n";
  putInProject(projectDir, ".gitignore", existing + separator + missing.join("\n") + "\n");
}

/**
 * Everything a project directory needs around program.ts before it can run:
 * history/ and logs/, an ESM package.json, .gitignore entries, and links to the
 * @trama-dev packages it can import.
 * Idempotent — called before every run, so a freshly cloned project just works.
 */
export function ensureProjectScaffold(projectDir: string): void {
  projectAt(projectDir);
  mkdirSync(guardPath(projectDir, "history"), { recursive: true });
  mkdirSync(guardPath(projectDir, "logs"), { recursive: true });
  ensureModulePackageJson(projectDir);
  ensureGitignore(projectDir);
  linkPackage(projectDir, "runtime", RUNTIME_PACKAGE_DIR);
}

// --- Config & state loaders ---

/** What holds where the user's configuration says nothing. */
const CONFIG_DEFAULTS: TramaConfig = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  maxRepairAttempts: 3,
  defaultTimeout: 300_000,
  journalRuns: 20,
  agentChanges: "keep",
};
const configPath = (): string => join(tramaDir(), "config.json");

/** The user's configuration file as it is written: an object — an empty one, where there is no file. */
function writtenConfig(): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(configPath(), "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Malformed config at ${configPath()} — fix or delete it.\n` +
      `Parse error: ${messageOf(err)}`
    );
  }
  if (!isJsonObject(parsed)) {
    throw new Error(
      `Malformed config at ${configPath()} — expected a JSON object but got ${describeJson(parsed)}. Fix or delete it to proceed.`
    );
  }
  return parsed;
}

/** What a written configuration comes to: over what holds where it says nothing, and held to what a configuration is. */
function configOf(written: Record<string, unknown>): TramaConfig {
  // null is how JSON says a field is not there.
  const given = Object.fromEntries(Object.entries(written).filter(([, value]) => value !== null));
  return checkedConfig({ ...CONFIG_DEFAULTS, ...given }, "config");
}

export function loadConfig(): TramaConfig {
  return configOf(writtenConfig());
}

/** What the user's configuration holds, by name. */
const HOLDS = ["provider", "model", "maxRepairAttempts", "defaultTimeout", "journalRuns", "agentChanges", "repairWith", "updateWith", "createWith", "agents", "budget"];
const NUMBERS = ["maxRepairAttempts", "defaultTimeout", "journalRuns", "budget"];
const ROLES = ["repairWith", "updateWith", "createWith"] as const;

/**
 * Set one thing of the user's configuration, or take it out (no `text`) —
 * said as a command line says it: by its name, a part of `agents` or of
 * `budget` by the name of the part too (agents.claude, budget.cost), and as
 * text — which is read as a number where the thing is one, and as JSON
 * where it is an object (an agent, or `agents` or `budget` whole). Written
 * only where what it then comes to is a configuration; and who writes or
 * fixes is to be a project that is there. What else the file says is kept.
 * From outside a run: in one it is refused (see `notInARun`).
 */
export function setConfig(key: string, text?: string): void {
  // (Who writes, who fixes, what a run may use, what an agent from outside is started by: the user's, and no run's to set.)
  notInARun("what is yours to set (trama config)");
  const [top, part, ...more] = key.split(".");
  if (!HOLDS.includes(top)) throw new Error(`The configuration has no ${JSON.stringify(top)}: it holds ${HOLDS.join(", ")}.`);
  if (more.length > 0 || part === "" || (part !== undefined && top !== "agents" && top !== "budget")) {
    throw new Error(`${JSON.stringify(key)} names nothing the configuration holds: a part is named of agents (agents.<name>) and of budget (budget.cost, budget.tokens, budget.calls) alone.`);
  }
  let value: unknown;
  if (text !== undefined) {
    if (top === "agents" || (top === "budget" && part === undefined)) {
      try { value = JSON.parse(text); } catch (err) { throw new Error(`${JSON.stringify(key)} is written as JSON, and this is none: ${messageOf(err)}`); }
      // (null is how JSON says a thing is not there: taken out, as --unset takes it — not written down as null.)
      if (value === null) value = undefined;
    } else if (NUMBERS.includes(top)) {
      value = text.trim() === "" ? NaN : Number(text);
      if (Number.isNaN(value)) throw new Error(`${JSON.stringify(key)} is a number, and ${JSON.stringify(text)} is none.`);
    } else value = text;
  }
  // Read, changed and written by one at a time — settled by a claim, waited for a moment: of two that set a part
  // each at the same instant, the later would else write the file as it read it, without what the earlier set.
  mkdirSync(dirname(configPath()), { recursive: true });
  const done = claimWaitedFor(`${configPath()}.claim`, 2_000);
  if (!done) throw new Error(`The configuration is being set by another trama: nothing was set. (What says so is ${configPath()}.claim — left by one that died, it is taken over after a minute.)`);
  try {
    const written = writtenConfig();
    if (part === undefined) {
      if (value === undefined) delete written[top]; else written[top] = value;
    } else {
      const whole = written[top];
      const parts: Record<string, unknown> = isJsonObject(whole) ? { ...whole } : {};
      // (Defined, and not assigned: a part named "__proto__" is a name like any — to be refused as one, where it is none — and assigned it would be nothing.)
      if (value === undefined) delete parts[part]; else Object.defineProperty(parts, part, { value, enumerable: true, writable: true, configurable: true });
      if (Object.keys(parts).length === 0) delete written[top]; else written[top] = parts;
    }
    const held = configOf(written);
    for (const role of ROLES) {
      if (top !== role || held[role] === undefined) continue;
      const at = roleProjectNamed(role, held[role]);
      // (Named by a path that is said from where trama is run now: held by where that is — it is read from wherever
      // trama is run then. One said from the user's home is the same from anywhere, and is as it was written.)
      if (namesAPath(held[role]) && !fromTheHome(held[role])) written[top] = at;
    }
    writeJsonAtomic(configPath(), written);
  } finally {
    done();
  }
}

/** A config that holds what the runtime can work with — or an error naming what does not, and where it came from. */
function checkedConfig(merged: TramaConfig, source: string): TramaConfig {
  const s = (v: unknown) => typeof v === "string" && v.length > 0;
  // (What stands where a number is to be, as it is written: a number as itself — Infinity is none that JSON has — and anything else as JSON has it, not as "[object Object]".)
  const got = (v: unknown) => (typeof v === "number" ? String(v) : JSON.stringify(v));
  const checks: Array<[boolean, string]> = [
    [s(merged.provider), `"provider" must be a non-empty string (got ${JSON.stringify(merged.provider)})`],
    [s(merged.model), `"model" must be a non-empty string (got ${JSON.stringify(merged.model)})`],
    [Number.isInteger(merged.maxRepairAttempts) && merged.maxRepairAttempts >= 0, `"maxRepairAttempts" must be a non-negative integer (got ${got(merged.maxRepairAttempts)})`],
    [Number.isFinite(merged.defaultTimeout) && merged.defaultTimeout > 0, `"defaultTimeout" must be a positive number (got ${got(merged.defaultTimeout)})`],
    [Number.isInteger(merged.journalRuns) && merged.journalRuns >= 0, `"journalRuns" must be a non-negative integer (got ${got(merged.journalRuns)})`],
    [merged.agentChanges === "keep" || merged.agentChanges === "discard", `"agentChanges" must be "keep" or "discard" (got ${JSON.stringify(merged.agentChanges)})`],
  ];
  for (const role of ROLES) {
    if (merged[role] !== undefined) {
      checks.push([s(merged[role]), `"${role}" must be a project — its name, or a path to it (got ${JSON.stringify(merged[role])})`]);
    }
  }
  for (const [ok, msg] of checks) {
    if (!ok) throw new Error(`Invalid ${source}: ${msg}`);
  }
  try {
    if (merged.agents !== undefined) merged = { ...merged, agents: checkedAgents(merged.agents) };
    return merged.budget === undefined ? merged : { ...merged, budget: checkedBudget(merged.budget, `"budget"`) };
  } catch (err) {
    throw new Error(`Invalid ${source}: ${messageOf(err)}`);
  }
}

/**
 * Where a project is, that is named as `repairWith` names one: by a path —
 * what has a stroke in it, or begins with a dot or with "~" for the user's
 * home — or else by its name among the user's projects. With `baseDir`, a
 * relative path is resolved from there rather than the current directory.
 */
export function projectNamed(given: string, baseDir?: string): string {
  if (fromTheHome(given)) return join(homedir(), given.slice(2));
  if (namesAPath(given)) return baseDir !== undefined ? resolve(baseDir, given) : resolve(given);
  return join(projectsDir(), given);
}

export type RoleName = (typeof ROLES)[number] | "checkWith" | "validateWith";

/**
 * The project a role names (`createWith`, `updateWith`, `repairWith`,
 * `checkWith`), by its name or by a path — throwing where there is none
 * there. (Who it is where nobody is named is not said here: one of the
 * programs that come with the runtime — see own-programs.ts.)
 */
export function roleProjectNamed(role: RoleName, named: string, options?: { baseDir?: string }): string {
  const dir = projectNamed(named, options?.baseDir);
  if (!hasProjectMeta(dir)) throw new Error(`${role} names no project: there is none at ${dir}`);
  return dir;
}

/** Whether a path is said from the user's home ("~", "~/…"): the same from anywhere. (A name that only begins with "~" is a path like any, said from where trama is run.) */
const fromTheHome = (given: string): boolean => given === "~" || given.startsWith("~/");

/** Whether what names a project names it by a path, and not by its name among the user's projects. */
export const namesAPath = (given: string): boolean =>
  given.includes("/") || given.includes(sep) || given.startsWith(".") || given.startsWith("~");

/** The time a run is given, held to what a time is. */
export function checkedTimeout(timeout: number): number {
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error(`Invalid timeout: ${timeout}. Must be a positive number.`);
  return timeout;
}

/** How many fixes a run may be tried with, held to what a count is. */
export function checkedRepairAttempts(attempts: number): number {
  if (!Number.isInteger(attempts) || attempts < 0) throw new Error(`Invalid maxRepairAttempts: ${attempts}. Must be a non-negative integer.`);
  return attempts;
}

/** A run-level model override ("provider/model"), split into provider and model id. */
export function checkedRunModel(given: string): { provider: string; model: string } {
  if (typeof given !== "string") throw new Error(`Invalid model ${JSON.stringify(given)}: expected "provider/model".`);
  const trimmed = given.trim();
  const stroke = trimmed.indexOf("/");
  if (stroke <= 0 || stroke === trimmed.length - 1) {
    throw new Error(`Invalid model ${JSON.stringify(given)}: expected "provider/model".`);
  }
  return { provider: trimmed.slice(0, stroke), model: trimmed.slice(stroke + 1) };
}

/** The global config, with the model/provider a project was created with (or a run's explicit override) taking precedence. */
export function loadProjectConfig(projectDir: string, meta = readProjectMeta(projectDir), runModel?: string): TramaConfig {
  const config = loadConfig();
  // null is how JSON says a field is not there. Anything else a project says
  // is taken, and held to what the global config is held to — an empty or
  // mistyped name is an error here, not a quiet return to another model.
  if (meta.model != null) config.model = meta.model;
  if (meta.provider != null) config.provider = meta.provider;
  if (meta.budget != null) checkedBudget(meta.budget, `"budget" in meta.json of ${projectDir}`);
  if (runModel !== undefined) {
    const chosen = checkedRunModel(runModel);
    config.provider = chosen.provider;
    config.model = chosen.model;
  }
  return checkedConfig(config, `meta.json in ${projectDir}`);
}

export function loadState(projectDir: string): Record<string, unknown> {
  const statePath = guardPath(projectDir, "state.json");
  let raw: string;
  try {
    raw = readFileSync(statePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  function fail(reason: string): never {
    throw new Error(
      `Corrupt state.json in ${projectDir} — cannot safely continue.\n${reason}\n` +
      `Back up or delete state.json to reset state.`
    );
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (err) {
    fail(`Parse error: ${messageOf(err)}`);
  }
  if (!isJsonObject(parsed)) {
    fail(`Expected a JSON object but got ${describeJson(parsed)}.`);
  }
  return parsed;
}

/**
 * Put a project's state on file: all of it, in the place of what was there,
 * in one move (see putInProject) — a program that is stopped in the middle
 * of a checkpoint leaves the state before, and not half of a state, which no
 * run after would start from. A state file its owner made read-only stays as
 * it is.
 */
export function saveState(projectDir: string, state: Record<string, unknown>): void {
  putInProject(projectDir, "state.json", JSON.stringify(state, null, 2));
}
