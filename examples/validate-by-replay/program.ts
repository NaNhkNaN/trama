// A validator, by the record: some thirty lines, to be read and changed.
//
// Whether a version of a project's program will do is said, where the project names nobody, by the runtime's own
// rule: a run of it, with the project's own arguments, that does not fail. Where a project names a project to
// validate its versions (`validateWith`, in its meta.json), that project's program is run in the rule's place, and
// what it ends with is the verdict: `{ ok, notes? }`. This is such a project. It holds a version to what the
// project's program has done: every run of the project that is on record is replayed with the version in the
// program's place — each call answered from the record, nothing carried out, no model asked, nothing used — and the
// version is good where it gets through them all.
//
// What it is handed, by the runner: `program` (the version: its text), `project` (where the project is: its record
// is there), `workspace` (a copy of the project with the version for its program — which this has no use for, and a
// validator that would run the version has), and `reason` (what the version is for).
//
// Its own argument (in its meta.json): `strict`. Without it a version gets through a run where every call it makes
// is answered from what the run was answered — whatever it asked there — and it ends as the run ended: done, or
// not. That is for a version that is meant to do better. With it, a version is to ask what was asked and end with
// what the run ended with: for a change that is meant to change nothing.
import { ctx } from "@trama-dev/runtime";
import { replayAll } from "@trama-dev/runtime/runner";

const { program, project, strict = false } = ctx.input.args as { program?: string; project?: string; strict?: boolean };

if (typeof program !== "string" || typeof project !== "string") {
  // (Run by itself — as a new version of it is, where nobody is named to validate it — it has nothing to validate.)
  await ctx.done({ ok: false, notes: "Nothing was validated: this was not handed a version of a project's program — it was run by itself." });
} else {
  // (No run on record, or none that can be replayed, is no ground for a verdict either way: said as how this run
  // ended — ctx.fail — it is a validation that could not be made, and not a version found wanting.)
  const NONE = "there is nothing to hold a version to. Run the project, or name another to validate it.";
  const went = await replayAll({ projectDir: project, program, loose: !strict }).catch((err: unknown) => {
    if (/No run of the project is on record/.test(String((err as Error)?.message))) return ctx.fail(`No run of the project is on record: ${NONE}`);
    throw err;
  });
  if (went.replayed === 0) await ctx.fail(`No run of the project that is on record can be replayed: ${NONE}`);

  const ended = (status: string | undefined) => (status === "done" ? "was done" : status ?? "did not end");
  const not = went.runs.flatMap(({ run, replay }) => {
    if (!replay) return [];
    const why = replay.left ? `it left the record at its call ${replay.left.call} (${replay.left.endpoint}): ${replay.left.why}`
      : strict ? (replay.same ? undefined : "it ended otherwise than the run on record")
      : replay.recordedResult !== undefined && replay.result?.status !== replay.recordedResult.status ? `it ${ended(replay.result?.status)}, where the run on record ${ended(replay.recordedResult.status)}`
      : undefined;
    return why === undefined ? [] : [`run ${run}: ${why}`];
  });
  const held = `Held to the ${went.replayed} run${went.replayed === 1 ? "" : "s"} of the project on record, it`;
  await ctx.done({ ok: not.length === 0, notes: not.length === 0 ? `${held} gets through ${went.replayed === 1 ? "it" : "each"}.` : `${held} does not get through ${not.length} of them — ${not.join("; ")}` });
}
