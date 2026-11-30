import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { signalGroup } from "../packages/runtime/dist/stopping.js";

// A process group is signalled by its id: that of a process a runner started to lead a group of its own. To the
// system, the same call with another number means other things — 0 is the sender's own group, and 1 with the sign
// it is sent with is every process the user has. Whatever comes to hand a number that is no group's id, nothing is sent.

test("nothing is signalled where what is named is no group a runner started: not the sender's own group, not every process the user has", async (t) => {
  // (Asked with the signal that only probes: what would have been sent to is said, and nothing is sent.)
  for (const none of [0, -0, 1, -1, -4242, NaN, 1.5, Infinity, Number("")]) assert.equal(signalGroup(none, 0), false, String(none));
  // A group that is one is found, and reached.
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
  t.after(() => { try { process.kill(-child.pid, "SIGKILL"); } catch { /* gone */ } });
  await new Promise((resolve) => child.once("spawn", resolve));
  assert.equal(signalGroup(child.pid, 0), true);
  const gone = new Promise((resolve) => child.once("exit", resolve));
  assert.equal(signalGroup(child.pid, "SIGKILL"), true);
  await gone;
});
