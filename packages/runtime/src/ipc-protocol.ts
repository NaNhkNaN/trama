// Wire types come from the server's field declarations and handler results.
// The client imports these as types only, keeping the runner out of program startup.
import type { Routes } from "./ipc-server.js";
import type { ProjectDescription } from "./contract.js";
import type { ModelReply } from "./types.js";
import type { ProjectCopied, ReplayAllResult, ReplayResult, RolledBack, VersionMade } from "./runner-types.js";

export type { RequestBody } from "./ipc-server.js";
export type Endpoint = keyof Routes;

// Only these calls accept the runner key. Long-running calls carry a
// client-generated cancellation id that is ignored during replay.
const runnerCalls = {
  "/run/program": "lasting", "/run/stop": "stop",
  "/project/create": "lasting", "/project/update": "lasting", "/project/version": "lasting",
  "/project/rollback": "lasting", "/project/copy": "lasting", "/project/set": "lasting", "/project/delete": "lasting",
  "/project/replay": "lasting",
  "/project/history": "read", "/project/digest": "read", "/project/mark": "read", "/project/describe": "read",
} as const satisfies Record<Extract<Endpoint, `/run/${string}` | `/project/${string}`>, "lasting" | "read" | "stop">;

type RunnerCall = keyof typeof runnerCalls;
export type Operation = Exclude<RunnerCall, "/run/stop">;
export type Lasting = { [K in RunnerCall]: typeof runnerCalls[K] extends "lasting" ? K : never }[RunnerCall];
export const isRunnerCall = (path: string): path is RunnerCall => Object.hasOwn(runnerCalls, path);
export const isLasting = (path: string): path is Lasting => isRunnerCall(path) && runnerCalls[path] === "lasting";

// Several routes share one backend method with a union return type.
// Narrow it by the operation and, for describe/replay, by the request.
interface SpecificReplies {
  "/project/create": void;
  "/project/update": VersionMade;
  "/project/version": VersionMade;
  "/project/rollback": RolledBack;
  "/project/copy": ProjectCopied;
  "/project/set": void;
  "/project/delete": void;
  "/agent/complete": ModelReply;
}

export type Reply<K extends Endpoint, B> =
  K extends keyof SpecificReplies ? SpecificReplies[K] :
  K extends "/project/describe" ? B extends { name: string } ? ProjectDescription : ProjectDescription[] :
  K extends "/project/replay" ? B extends { all: true } ? ReplayAllResult : ReplayResult :
  Awaited<ReturnType<Routes[K]["handle"]>>;
