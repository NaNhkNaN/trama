// A writer that has what is written run — and a program itself.
//
// Who writes a project's next program (`trama update`, `updateProject`) is a project (see
// examples/write-by-harness). This is one that writes nothing: it has another writer write, has the version that
// came of it run — by its own runner, on inputs that are said — and has that writer write again, told what the
// runs came to. The last time it is asked to choose among what was run, and not to write. So what is handed over
// is a version its writer has seen run, and not one it thought would do — or, where its writer finds none of them
// better than the program, nothing: there is no update.
//
// Why: whoever asks for an update — a loop, say (examples/improve-by-check) — finds out what a version is worth by
// many runs, a version at a time. With real models, of nine versions a model wrote of a harness so that a run
// would use less — none of them run by its writer before it was handed over — six used more than the program they
// were written from. A run or two of each would have said so, at a twentieth of what the loop spent to find out.
//
// What is run is a copy of the copy this writer is handed, with the version for its program: a project like any,
// run by this run's runner — on this run's record, under its budget, stopped with it — and removed once it has
// been read. The project that is written for has no run of it, and its copy nothing of one. (The copy is what a
// writer is handed to work in; what a run leaves in a project — a record, a state — is not to arrive there.)
//
// What a version is run on, who judges a run and how often are this project's own to say (its meta.json): it is
// handed, by the runner, what any writer is — what is asked, the program it is written from, where its copy is —
// and no more. Whoever has a loop ask this writer says here the inputs the loop may show.
import { join } from "node:path";
import { ctx, tools, workspace } from "@trama-dev/runtime";
import { formatRunDigest, programApi, readHistory, resolveProject, runProgram, summarizeJournal } from "@trama-dev/runtime/runner";

type Input = Record<string, unknown>;
/** What the runs of a version came to, on one input. */
interface Came { input: Input; of: number; good: number; notDone: string[]; cost: number; tokens: number; calls: number; scores: number[]; notes: string[]; traces: string[] }

// What it is handed by the runner, as any writer is (see examples/write-by-harness): `prompt`, `program`, `kept`,
// `types`, `copy`. And what is its own, said in its meta.json ({ "input": { "args": { … } } }):
//   writer   the project that writes, by its name among the user's (write-by-harness)
//   inputs   what a version is run on: a list of arguments. Those a loop may show its writer, where a loop asks.
//   from     what a run works on, where that is not the project itself: a directory, copied afresh for every run and
//            handed to it as its workspace. `{name}` in it stands for the input's argument of that name.
//   check    the project that judges a run, by its name: what it said is told with what the run used
//   runs     how many runs of each input (1)
//   tries    how many versions are run, the writer asked again after each (1): after the last, to choose among them
const given = ctx.input.args as {
  prompt?: string; program?: string; kept?: boolean; types?: string; copy?: string;
  writer?: string; inputs?: unknown; from?: string; check?: string; runs?: unknown; tries?: unknown; traces?: boolean | string;
};
const showTraces = given.traces === true || given.traces === "true";
const { prompt, program, kept, types = programApi(), copy, writer = "write-by-harness" } = given;

if (prompt === undefined) {
  // (Run by itself — as it is when a new version of it is validated — it has nothing to write.)
  await ctx.done({ nothing: "to write: it was not handed what is asked" });
} else {
  // (What it is told that will not do ends the run as failed, in these words — ctx.fail: nothing is wrong with this
  // program, and a fix of it is not what is wanted.)
  let list: unknown;
  try { list = typeof given.inputs === "string" ? JSON.parse(given.inputs) : given.inputs ?? []; } catch { /* (No JSON: no list.) */ }
  if (!Array.isArray(list) || list.length === 0 || list.some((each) => each === null || typeof each !== "object" || Array.isArray(each))) {
    await ctx.fail('It is not said what a version is to be run on: "inputs", a list of arguments ([{ … }, { … }]), among this project\'s own arguments in its meta.json.');
  }
  const inputs = list as Input[];
  const runs = Number(given.runs ?? 1), tries = Number(given.tries ?? 1);
  if (!Number.isInteger(runs) || runs < 1) await ctx.fail('"runs" is how many runs of each input: 1 or more.');
  if (!Number.isInteger(tries) || tries < 1) await ctx.fail('"tries" is how many times a version is run and its writer asked again: 1 or more.');
  const from = typeof given.from === "string" && given.from.trim() !== "" ? given.from.trim() : undefined;
  /** A project of the user's, by its name — or this run's end, in words: a name that is no project's is no fault of this program. */
  const named = async (what: string, name: string): Promise<string> => {
    try { return resolveProject(name); } catch (err) { return ctx.fail(`"${what}" names no project among yours: ${(err as Error).message}`); }
  };
  const its = await named("writer", writer);
  const judge = typeof given.check === "string" && given.check.trim() !== "" ? await named("check", given.check.trim()) : undefined;
  // Where the writer works: the copy this one was handed — or, where it was handed none, its run's workspace.
  const where = copy ?? await workspace.shell("pwd -P").then(
    (asked) => asked.stdout.trim(),
    () => ctx.fail(`It was not handed where to work ("copy"), and its run has no workspace: a writer works in a copy of the project it writes for.`));

  /** The writer, asked: the program it answered with and what it said — or why there is none. */
  const ask = (asked: string, of: string | undefined): Promise<{ program: string; said?: string } | { why: string }> => runProgram({
    projectDir: its, workspaceDir: where, maxRepairAttempts: 0,
    args: { prompt: asked, ...(of !== undefined && { program: of }), ...(kept !== undefined && { kept }), types, copy: where },
  }).then((ran) => {
    const gave = ran.result as { program?: unknown; said?: unknown } | undefined;
    if (ran.status !== "done") return { why: `its run ${ran.status}: ${ran.reason ?? "no reason given"}` };
    return typeof gave?.program === "string" ? { program: gave.program, ...(typeof gave.said === "string" && { said: gave.said }) } : { why: "it answered with no program" };
  }, (err: unknown) => ({ why: (err as Error).message }));

  const quoted = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;
  /** The most of a text, in what a run was started with, that the writer is told (as examples/improve-by-check tells it). */
  const MOST_OF_A_TEXT = 300;
  const startedWith = (input: Input): string =>
    JSON.stringify(input, (_, value) => (typeof value === "string" && value.length > MOST_OF_A_TEXT ? `${value.slice(0, MOST_OF_A_TEXT)}… (${value.length} characters)` : value));

  // Keep the usual work/ paths for inspection. A concurrent writer uses a
  // private directory. Only remove scratch space claimed by this invocation.
  const reserve = async () => {
    const made = await tools.shell(`test ! -L work && mkdir -p work || exit 1
if mkdir work/.trama-busy 2>/dev/null; then
  printf work
else
  mktemp -d .trama-trial-XXXXXX
fi`);
    const root = made.stdout.trim();
    if (made.exitCode !== 0 || !/^(work|\.trama-trial-[A-Za-z0-9]+)$/.test(root)) {
      return ctx.fail(`Could not reserve a directory for the trials: ${made.stderr.trim()}`);
    }
    const scratch = root === "work" ? "work/.trama-busy" : root;
    return { root, scratch };
  };

  class TrialError extends Error {}

  // Each repetition starts from the same project snapshot, including its
  // original state. A rejected start provides no evidence about the version.
  async function ran(text: string, name: string): Promise<Came[]> {
    const came: Came[] = [];
    for (const [n, input] of inputs.entries()) {
      const one: Came = { input, of: runs, good: 0, notDone: [], cost: 0, tokens: 0, calls: 0, scores: [], notes: [], traces: [] };
      for (let run = 0; run < runs; run++) {
        const project = `${name}/project-${n}-${run}`;
        const made = await tools.shell(`mkdir -p ${quoted(project)} && cp -R ${quoted(where)}/. ${quoted(project)}`, { timeout: 600_000 });
        if (made.exitCode !== 0) throw new TrialError(`A copy to run a version in could not be made: ${made.stderr.trim()}`);
        await tools.write(`${project}/program.ts`, text);
        const dir = join(process.cwd(), project);
        let workspaceDir: string | undefined;
        if (from !== undefined) {
          const lacks = [...from.matchAll(/\{(\w+)\}/g)].map(([, key]) => key).find((key) => (typeof input[key] !== "string" || input[key] === "") && typeof input[key] !== "number");
          if (lacks !== undefined) throw new TrialError(`"from" has {${lacks}}, and an input has no such argument to put there.`);
          const work = `${name}/work-${n}-${run}`;
          const copied = await tools.shell(`mkdir -p ${quoted(work)} && cp -R ${quoted(from.replace(/\{(\w+)\}/g, (_, key: string) => String(input[key])))}/. ${quoted(work)}`, { timeout: 600_000 });
          if (copied.exitCode !== 0) throw new TrialError(`A fresh copy of what a run works on could not be made: ${copied.stderr.trim()}`);
          workspaceDir = join(process.cwd(), work);
        }
        const went = await runProgram({ projectDir: dir, args: input, maxRepairAttempts: 0, making: false, ...(judge !== undefined && { checkWith: judge }), ...(workspaceDir !== undefined && { workspaceDir }) })
          .catch((err: unknown) => { throw new TrialError(`A trial run could not be begun: ${(err as Error).message}`); });
        const used = (await readHistory(dir, { runs: 1 })).runs.at(-1)?.used;
        one.cost += used?.cost ?? 0; one.tokens += used?.tokens ?? 0; one.calls += used?.calls ?? 0;
        if (went.status !== "done") one.notDone.push(`the run ${went.status}: ${(went.reason ?? "").trim().replace(/\s+/g, " ").slice(0, 600)}`);
        const said = went.check;
        if (said?.ok) one.good++;
        if (said?.score !== undefined) one.scores.push(said.score);
        if (said?.notes !== undefined && !one.notes.includes(said.notes)) one.notes.push(said.notes);
        if (showTraces && one.traces.length < 3) {
          const digest = await summarizeJournal(dir).catch(() => null);
          if (digest) one.traces.push(formatRunDigest(digest));
        }
        // Bound disk use across repeated runs. The outer finally also covers failures.
        const cleanup = await tools.shell(`rm -rf ${quoted(project)}${workspaceDir ? " " + quoted(workspaceDir) : ""}`, { timeout: 600_000 });
        if (cleanup.exitCode !== 0) throw new TrialError(`Trial cleanup failed: ${cleanup.stderr.trim()}`);
      }
      came.push(one);
    }
    return came;
  }

  const mean = (of: number[]) => of.reduce((sum, each) => sum + each, 0) / of.length;
  const requests = (one: Came): string => { const each = Number((one.calls / one.of).toFixed(1)); return `${each} request${each === 1 ? "" : "s"}`; };
  /** What the runs of one input came to, in a line. */
  const saidOf = (one: Came): string => [
    judge !== undefined ? `${one.good} of ${one.of} run${one.of === 1 ? "" : "s"} found good` : `${one.of - one.notDone.length} of ${one.of} run${one.of === 1 ? "" : "s"} done`,
    one.scores.length > 0 && `a mean score of ${Number(mean(one.scores).toFixed(4))}`,
    `a run used ${one.cost > 0 ? `$${(one.cost / one.of).toFixed(4)}, ` : ""}${Math.round(one.tokens / one.of)} tokens in ${requests(one)} to its model`,
    one.notDone.length > 0 && `${one.notDone.length} did not end done — ${one.notDone[0]}`,
  ].filter(Boolean).join("; ");
  /** How many times what a run of the one uses a run of the other does: input by input, each counted once — by cost, or by tokens where a run has no cost. */
  const times = (is: Came[], was: Came[]): number | undefined => {
    const each = is.flatMap((one, n) => {
      // (Runs that did not end done used what they used for nothing: such an input is held against nothing.)
      if (one.notDone.length > 0 || was[n].notDone.length > 0) return [];
      const what = one.cost > 0 && was[n].cost > 0 ? "cost" : "tokens";
      return was[n][what] > 0 ? [one[what] / was[n][what]] : [];
    });
    return each.length === 0 ? undefined : Number(mean(each).toFixed(2));
  };

  // What is asked, written.
  const first = await ask(prompt, program);
  if ("why" in first) await ctx.fail(`The writer (${writer}) wrote no program: ${first.why}`);
  let { program: written, said } = first as { program: string; said?: string };
  // Then, so many times: what was written is run, and the writer asked again — told what every version that was run
  // came to, and the program it was written from. (That one is run once, the first time: it is the same program.)
  // The last time it is asked to choose, and not to write: what is handed over is a version that was run.
  const { root, scratch } = await reserve();
  const choose = async () => {
    if (root === "work") {
      const cleared = await tools.shell(`rm -f work/before.ts || exit 1
for file in work/version-*.ts; do
  number=\${file#work/version-}
  case \${number%.ts} in ""|*[!0-9]*) continue;; esac
  rm -f "$file" || exit 1
done`);
      if (cleared.exitCode !== 0) throw new TrialError(cleared.stderr);
    }
    let before: Came[] | undefined, stopped: string | undefined, none: string | undefined, chose: number | undefined;
    const told: string[] = [], versions: string[] = [];
    /** Whether two texts are one program: to the letter, but for how the file ends. */
    const same = (one: string, other: string): boolean => one.trimEnd() === other.trimEnd();
    /** Where the program it was written from is kept, beside the versions that are run. */
    const FROM = `${root}/before.ts`;
    let tried = 0;
    while (tried < tries) {
      if (program !== undefined && before === undefined) {
        before = await ran(program, `${scratch}/before`);
        // (Kept, for the writer to put back where nothing it wrote is the better: it is told where.)
        await tools.write(FROM, program);
      }
      const came = await ran(written, `${scratch}/tried-${++tried}`);
      versions.push(written);
      // (Each version that was run is kept, in this project, for the writer to go back to: it is told where.)
      const at = `${root}/version-${tried}.ts`;
      await tools.write(at, written);
      const more = before === undefined ? undefined : times(came, before);
      told.push([
        `${tried === 1 ? "What you wrote" : `What you wrote then (the ${tried === 2 ? "second" : tried === 3 ? "third" : `${tried}th`})`} — kept at ${join(process.cwd(), at)}:`,
        ...came.map((one) => `- started with ${startedWith(one.input)}: ${saidOf(one)}.${one.notes.length ? ` What was said of a run of it: ${one.notes.join(" | ")}` : ""}${showTraces && one.traces.length > 0 ? `\n    ${one.traces.join("\n    ")}` : ""}`),
        ...(more === undefined ? [] : [`A run of it used ${more} times what a run of the program it was written from did.`]),
      ].join("\n"));
      const last = tried === tries;
      // (Where the writer does not leave its program where it works — it answers with a text — the copy has it all the same.)
      if (await workspace.read("program.ts").catch(() => undefined) !== written) await workspace.write("program.ts", written);
      const next = await ask([
        prompt,
        `What you wrote for this was run, to see what comes of it: ${runs} run${runs === 1 ? "" : "s"} of each of ${inputs.length === 1 ? "this" : "these"}${before === undefined ? "" : " — and as many of the program it was written from"}.`,
        ...(before === undefined ? [] : [["The program it was written from:", ...before.map((one) => `- started with ${startedWith(one.input)}: ${saidOf(one)}.${showTraces && one.traces.length > 0 ? `\n    ${one.traces.join("\n    ")}` : ""}`)].join("\n")]),
        ...told,
        last
          ? `Now choose: nothing more is written, and nothing is run again. What is handed over is one of the versions that were run, each kept where it is said above` +
            (before === undefined ? "" : ` — or none of them, where none is better than the program it was written from, which then stays the program: it is kept at ${join(process.cwd(), FROM)}`) +
            `. Leave in program.ts the one you choose, to the letter as it is kept: program.ts, where you work, is what you wrote last. Anything else you leave there has not been run, and is not handed over: the version that was run last is.`
          : `program.ts, where you work, is what you wrote last. Leave it where it is as good as it can be; or write it again, by what the runs say — it is run again when you are done.`,
      ].join("\n\n"), written);
      if ("why" in next) { stopped = `Asked again, the writer wrote no program (${next.why}): what is handed over is the version that was run last.`; break; }
      said = next.said ?? said;
      // A version that was run — left as it is, or put back: it is the writer's choice, and nothing more is run.
      const back = versions.map((one) => same(one, next.program)).lastIndexOf(true);
      if (back !== -1) { chose = back + 1; break; }
      // The program it was written from, put back: nothing that was written is the better, by its writer — and there is no update.
      if (program !== undefined && same(program, next.program)) {
        none = `Of what was written for this, and run — ${tried} version${tried === 1 ? "" : "s"} — none is the better, by its writer, who put back the program it was written from.${next.said !== undefined ? ` What the writer said: ${next.said}` : ""}`;
        break;
      }
      // (Asked to choose, it wrote: what no run has shown is not handed over.)
      if (last) { stopped = "Asked to choose among what was run, the writer wrote another program, which was never run: what is handed over is the version that was run last."; break; }
      written = next.program;
    }
    // What is handed over is a version as it was run and kept — or, where its writer chose none, no program: why (see `writtenBy`, of the runtime).
    if (none !== undefined) return { unwritable: none, tried };
    chose ??= tried;
    return { program: versions[chose - 1], ...(said !== undefined && { said }), tried, chose, ...(stopped !== undefined && { stopped }) };
  };
  const chosen = await choose().finally(async () => {
    await tools.shell(`rm -rf ${quoted(scratch)}`, { timeout: 600_000 }).catch(() => {});
  }).catch((err: unknown) => {
    if (err instanceof TrialError) return ctx.fail(err.message);
    throw err;
  });
  await ctx.done(chosen);
}
