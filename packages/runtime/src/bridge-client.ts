// The program's end of the IPC bridge: how code running inside a program
// reaches the runner that started it (ipc-server.ts is the other end) — and
// how what a run started reaches that run's runner: a command in its shell,
// by the run's key.

import { readFileSync } from "fs";
import { Agent, request } from "http";
import { isAbsolute } from "path";
import { fileURLToPath } from "url";
import type { Endpoint, RequestBody, Reply } from "./ipc-protocol.js";
import type { Ctx, Workspace } from "./types.js";
import { onAbort } from "./abort.js";
import { messageOf } from "./errors.js";

export interface Bridge {
  readonly replaying?: boolean;
  /**
   * POST one call to the runner and return its result. With `signal`, the
   * call can be given up: its connection is closed — which is how the runner
   * hears of it — and it rejects.
   */
  call<K extends Endpoint, const B extends RequestBody<K>>(endpoint: K, body: B, signal?: AbortSignal): Promise<Reply<K, B>>;
}

/** Only the program receives the initial context. The runner-key bridge has no program state. */
interface ProgramBridge extends Bridge {
  init: Pick<Ctx, "input" | "state" | "resumed" | "yieldReason"> & { token: string; hasWorkspace: boolean; making?: boolean };
}

let cached: { port: string; initPath: string; bridge: ProgramBridge | null } | undefined;
/** The bridge by the run's key, where this process was started in a run and is not its program (see `ofTheRun`). */
let byKey: { file: string; bridge: Bridge } | undefined;

/** Where the runtime's own code is, as a stack names it: its frames are no part of where a program made a call. */
const OWN_CODE = [new URL(".", import.meta.url).href, fileURLToPath(new URL(".", import.meta.url))];

/**
 * Where a call is being made, to be said of it should it fail: the stack as
 * it is now, without the runtime's own frames. A call fails when its answer
 * comes — in the handler of a response, which no line of a program is on: an
 * error made there says nothing of where the program made the call, and one
 * that a program dies of is then printed with the runtime's lines and none
 * of its own. So the place is taken as the call is made (some microsecond),
 * and a failure of the call is given it: `failed` hands an error back as one
 * made here.
 */
function madeHere(): (err: Error) => Error {
  const here: { stack?: string } = {};
  Error.captureStackTrace(here, madeHere);
  return (err) => {
    const frames = String(here.stack ?? "").split("\n").slice(1).filter(line => !OWN_CODE.some(own => line.includes(own)));
    err.stack = [`${err.name}: ${err.message}`, ...frames].join("\n");
    return err;
  };
}

/**
 * How calls reach the runner: straight to it. Not by way of a proxy that the
 * program's environment names for its HTTP — which node's own agent would
 * take, and hand the call, with the bridge's secret, to. (Otherwise as node's
 * own agent is.)
 */
const direct = new Agent({ keepAlive: true, scheduling: "lifo", timeout: 5000 });

/**
 * A call's body as it goes over the bridge. JSON has no way to say NaN or
 * Infinity, a function or a symbol: it writes null for them or leaves them
 * out, which the other end reads as a field that was not given. So what it
 * cannot carry is refused here — a call is carried out as it was made, or not
 * at all.
 */
function encode(endpoint: string, body: unknown): string {
  return JSON.stringify(body, function (this: unknown, name: string, value: unknown) {
    const lost = typeof value === "number" && !Number.isFinite(value) ? String(value)
      : typeof value === "function" || typeof value === "symbol" ? `a ${typeof value}`
      : undefined;
    if (lost !== undefined) {
      const where = Array.isArray(this) ? `item ${name} of a list` : name || "what the call is made with";
      throw new TypeError(`${where} is ${lost}, which cannot be sent to the runner (${endpoint})`);
    }
    return value;
  });
}

/**
 * The body of a call that takes options: what the call is made with, and the
 * options beside it. An option that bears the name of one of those is not an
 * option — and would otherwise take its place.
 */
export function withOptions<M extends object, O extends object = {}>(madeWith: M, options?: O | null): M & O {
  const taken = Object.keys(options ?? {}).find(name => Object.hasOwn(madeWith, name));
  if (taken !== undefined) throw new TypeError(`${taken} is what the call is made with, and cannot be given as an option`);
  return { ...madeWith, ...options } as M & O;
}

/**
 * How what a run starts is told of the run's runner: the version of what
 * the file says that TRAMA_RUNNER names — `{ v, port, key }`, the runner's
 * port and the run's key (see `IpcBackends.key`). Whoever reads another
 * version than its own does not ask.
 */
export const RUNNER_FILE_VERSION = 1;

/**
 * @param port - the runner's loopback port (TRAMA_PORT)
 * @param initPath - the file the runner wrote for this program (TRAMA_INIT)
 */
export function openBridge(port: string, initPath: string): ProgramBridge {
  if (cached?.bridge && cached.port === port && cached.initPath === initPath) {
    return cached.bridge;
  }
  const init = JSON.parse(readFileSync(initPath, "utf-8"));
  const bridge: ProgramBridge = { init, replaying: init.replaying === true, call: callsTo(port, init.token) };
  cached = { port, initPath, bridge };
  return bridge;
}

/**
 * How calls are made to a runner at `port`, by a key of its bridge.
 * `unanswered`: what a call fails with where the runner is not reached at
 * all — and not what the connection said of it.
 */
function callsTo(port: string, key: string, unanswered?: (err: Error) => Error): Bridge["call"] {
  // A call lasts as long as the work behind it — an agent run, or the whole
  // run of another program — so this uses node:http, which sets no deadline
  // for the response. (fetch gives up after five minutes without response headers.)
  return <K extends Endpoint, const B extends RequestBody<K>>(endpoint: K, body: B, signal?: AbortSignal): Promise<Reply<K, B>> => {
    // (However the call fails, its error says where the program made it.)
    const failed = madeHere();
    return new Promise((resolve, fail) => {
      const reject = (err: Error) => fail(failed(err));
      const payload = encode(endpoint, body);
      if (signal?.aborted) return reject(new Error(`${endpoint} was given up`));
      const req = request({
        host: "127.0.0.1",
        port,
        path: endpoint,
        method: "POST",
        agent: direct,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
          "Authorization": `Bearer ${key}`,
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("error", reject);
        // (An answer that is cut off is an error of the response, above: it never comes to an end.)
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf-8");
          if (res.statusCode !== 200) return reject(new Error(`trama runtime error: ${text}`));
          // Whatever is wrong with an answer is the call's to fail with — not thrown at whoever is on the stack.
          try {
            resolve(JSON.parse(text).result);
          } catch (err) {
            reject(new Error(`trama runtime error: the runner's answer to ${endpoint} cannot be read: ${messageOf(err)}`));
          }
        });
      });
      req.on("error", (err) => reject(unanswered && !signal?.aborted ? unanswered(err) : err));
      const off = onAbort(signal, () => req.destroy(new Error(`${endpoint} was given up`)));
      req.on("close", off);
      req.end(payload);
    });
  };
}

/** What is said with every refusal to go by TRAMA_RUNNER: the way to have it otherwise. */
const OF_ITS_OWN = "(To have trama be a runner of its own here, unset TRAMA_RUNNER.)";

/**
 * The bridge to the runner of the run this process was started in, by the
 * run's key: the file TRAMA_RUNNER names says where the runner is and what
 * the key is. It carries the runner's moves and nothing else (see
 * `IpcBackends.key`): `init` is the program's, and there is none of it here.
 *
 * A file that is not there, or is another trama's, is no reason to run
 * things here instead — whoever started this process started it in a run,
 * with that run's budget and what that run may do: it throws, saying so and
 * how to have it otherwise.
 */
function ofTheRun(file: string): Bridge {
  if (byKey?.file === file) return byKey.bridge;
  let said: unknown;
  try {
    said = JSON.parse(readFileSync(file, "utf-8"));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") throw new Error(`TRAMA_RUNNER names the file of a run's runner, and there is none at ${file}: the run this was started in is over. ${OF_ITS_OWN}`);
    throw new Error(`TRAMA_RUNNER names the file of a run's runner (${file}), which cannot be read: ${messageOf(err)}. ${OF_ITS_OWN}`);
  }
  const { v, port, key, replaying } = (said !== null && typeof said === "object" ? said : {}) as Record<string, unknown>;
  if (v !== RUNNER_FILE_VERSION) {
    throw new Error(`TRAMA_RUNNER names the file of a run's runner (${file}), which is written as version ${JSON.stringify(v) ?? "none"} of such a file: this trama reads version ${RUNNER_FILE_VERSION}, and is another than the runner's. ${OF_ITS_OWN}`);
  }
  if (typeof port !== "number" || typeof key !== "string") throw new Error(`TRAMA_RUNNER names the file of a run's runner (${file}), which does not say where the runner is. ${OF_ITS_OWN}`);
  const unanswered = (err: Error) => new Error(`The run's runner does not answer (${err.message}): the run this was started in is over. ${OF_ITS_OWN}`);
  const bridge: Bridge = { replaying: replaying === true, call: callsTo(String(port), key, unanswered) };
  byKey = { file, bridge };
  return bridge;
}

/** What the file of a run's runner said of where the runner's own directory is: read once, by the file. */
let itsDir: { file: string; dir: string | undefined } | undefined;
/** What the file of a run's runner said of a scoped projects directory for this run, if any. */
let itsProjects: { file: string; dir: string | undefined } | undefined;

/**
 * Where trama's own directory is — its user's configuration, their
 * projects — for a process that a run started: the runner's, as the file
 * TRAMA_RUNNER names says (`dir`). A name said in a run is a name among the
 * projects of the runner that is asked for it, and what is read there
 * without asking is read where that runner would read it — whatever home
 * the process was given: a run's program, and a command in its shell, may be
 * started with another.
 *
 * None, where this process is told of no run — or of one whose file is not
 * there, is of another version, or does not say (a runner before this was
 * written): the directory is then the one in the process's own home, as it
 * was. It does not throw: that such a file is no runner's to ask is said
 * where something is asked by it (see `ofTheRun`).
 */
export function dirOfTheRunner(): string | undefined {
  const file = process.env.TRAMA_RUNNER;
  if (!file) return undefined;
  if (itsDir?.file === file) return itsDir.dir;
  let dir: string | undefined;
  try {
    const said: unknown = JSON.parse(readFileSync(file, "utf-8"));
    const { v, dir: named } = (said !== null && typeof said === "object" ? said : {}) as Record<string, unknown>;
    if (v === RUNNER_FILE_VERSION && typeof named === "string" && isAbsolute(named)) dir = named;
  } catch { /* (No such file, or none that can be read: see above.) */ }
  itsDir = { file, dir };
  return dir;
}

/**
 * Where a run's scoped projects directory is, when the run was started with
 * `RunOptions.projectsDir`: recorded as `projects` in the file TRAMA_RUNNER
 * names so the program and any command in its shell resolve project names in
 * that namespace while configuration stays in `dirOfTheRunner()`.
 */
export function projectsOfTheRunner(): string | undefined {
  const file = process.env.TRAMA_RUNNER;
  if (!file) return undefined;
  if (itsProjects?.file === file) return itsProjects.dir;
  let dir: string | undefined;
  try {
    const said: unknown = JSON.parse(readFileSync(file, "utf-8"));
    const { v, projects: named } = (said !== null && typeof said === "object" ? said : {}) as Record<string, unknown>;
    if (v === RUNNER_FILE_VERSION && typeof named === "string" && isAbsolute(named)) dir = named;
  } catch { /* (No such file, or none that can be read: see above.) */ }
  itsProjects = { file, dir };
  return dir;
}

/**
 * The bridge to the runner that started this process as a program — or, of
 * a process that a run started and that is not its program (a command in
 * its shell), the bridge to that run's runner by the run's key (see
 * `ofTheRun`, which throws where that runner is not to be had) — or null
 * when this process is neither, and so is itself where runs happen.
 */
export function parentBridge(): Bridge | null {
  const { TRAMA_PORT: port, TRAMA_INIT: initPath, TRAMA_RUNNER: runnerFile } = process.env;
  // (Told of a program's bridge that is not there — a stale environment: there is no runner to ask by it — a process
  // is what it is without it: of the run it is told of by that run's key, or of none.)
  const without = () => (runnerFile ? ofTheRun(runnerFile) : null);
  if (!port || !initPath) return without();
  if (cached && cached.port === port && cached.initPath === initPath) {
    return cached.bridge ?? without();
  }
  try {
    return openBridge(port, initPath);
  } catch {
    cached = { port, initPath, bridge: null };
    return without();
  }
}

/** Whether this process is of a run: its program, or what the run started — so that what it asks of trama is asked of that run's runner. */
export const withinARun = (): boolean => parentBridge() !== null;

/** Whether the run this process belongs to has project-making capability (`making: true`), or `true` when outside a run. */
export function canMakeWithinRun(): boolean {
  const { TRAMA_PORT: port, TRAMA_INIT: initPath, TRAMA_RUNNER: runnerFile } = process.env;
  if (port && initPath) {
    try {
      return openBridge(port, initPath).init.making === true;
    } catch { /* fall through to runner file */ }
  }
  if (runnerFile) {
    try {
      const said: unknown = JSON.parse(readFileSync(runnerFile, "utf-8"));
      const { v, making } = (said !== null && typeof said === "object" ? said : {}) as Record<string, unknown>;
      if (v === RUNNER_FILE_VERSION) return making !== false;
    } catch {
      return false;
    }
  }
  return !withinARun();
}

/**
 * Refuse what would change something and is no move of a runner's, where
 * this process is of a run. In a run trama changes nothing but by the
 * run's runner — that is what makes a run's record, its budget, and what is
 * out of its reach, hold — and what a runner has no move for is not done
 * round it, by a file written from where the run is.
 */
export function notInARun(what: string, done = "set"): void {
  if (withinARun()) throw new Error(`In a run, trama changes nothing but by the run's runner, and ${what} is no move of a runner's: it is ${done} from outside a run.`);
}

/**
 * A workspace reached over a bridge: the directory `dir`, or — without one —
 * the workspace of the run the calling program is running in.
 */
export function remoteWorkspace(call: Bridge["call"], dir?: string): Workspace {
  return {
    read: (path) => call("/workspace/read", { dir, path }),
    write: (path, content) => call("/workspace/write", { dir, path, content }),
    list: (pattern) => call("/workspace/list", { dir, pattern }),
    observe: async (pattern, options) => call("/workspace/observe", withOptions({ dir, pattern }, options)),
    shell: async (command, options) => call("/workspace/shell", withOptions({ dir, command }, options)),
    agent: async (prompt, options) => call("/workspace/agent", withOptions({ dir, prompt }, options)),
  };
}
