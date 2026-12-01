// Showing a journal: what `trama journal` prints.
//
// This reads what journal.ts writes, and only to show it. A journal is read
// as far as it goes — a run may still be writing it, or have died doing so.

import { JOURNAL_VERSION, journalDirOf, journalIn, readJournalRecords, runsIn, stillBeingWritten, type JournalRecord } from "./journal.js";

/**
 * The records of a journal file. A file that cannot be read is shown as a run
 * with nothing on record.
 */
function readJournal(path: string): JournalRecord[] {
  try { return readJournalRecords(path); } catch { return []; }
}

const oneLine = (value: unknown, max: number): string => {
  const text = (typeof value === "string" ? value : JSON.stringify(value) ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
};

/**
 * The requests to a model on a record, each whole, by the position of its
 * call: a journal has of each what it adds to the one before (see
 * `besideTheLast` in journal.ts), and this puts them together again. (As far
 * as the record has them: what was cut from a record for its size is cut.)
 */
export function requestsWhole(records: Array<Record<string, any>>): Map<number, Record<string, unknown>> {
  const whole = new Map<number, Record<string, unknown>>();
  let last: Record<string, any> | undefined;
  for (const record of records) {
    if (record.kind !== "call" || record.endpoint !== "/agent/complete") continue;
    if (!Array.isArray(record.request?.messages)) {
      // (One the record has not even the messages of — it was cut before it came to them — is none that the next can be put together from. One that had none is as it was: nothing was written beside it.)
      if (record.cuts) last = undefined;
      continue;
    }
    const { messagesBefore = 0, unchanged = [], messages, ...others } = record.request;
    const request: Record<string, any> = { ...others };
    for (const name of unchanged) if (last?.[name] !== undefined) request[name] = last[name];
    request.messages = [...(last?.messages ?? []).slice(0, messagesBefore), ...messages];
    whole.set(record.seq, request);
    last = request;
  }
  return whole;
}

/**
 * Which of those requests the record does not have whole, by the position
 * of their calls: one that was cut for its size — and one written beside
 * such a one (as what it adds to it, or shares with it): it is put together
 * from what was cut, though nothing of its own record was.
 */
export function requestsNotWhole(records: Array<Record<string, any>>): Set<number> {
  const cut = new Set<number>();
  let last: number | undefined;
  for (const record of records) {
    if (record.kind !== "call" || record.endpoint !== "/agent/complete") continue;
    if (!Array.isArray(record.request?.messages)) {
      // (Cut before its messages were come to: not whole, and what follows may be written beside it.)
      if (record.cuts) { cut.add(record.seq); last = record.seq; }
      continue;
    }
    const { messagesBefore = 0, unchanged = [] } = record.request;
    const leans = messagesBefore > 0 || unchanged.length > 0;
    if (record.cuts || (leans && last !== undefined && cut.has(last))) cut.add(record.seq);
    last = record.seq;
  }
  return cut;
}

/** The words of a conversation's last message — or, where it has none, what it has instead. */
function lastSaid(messages: unknown[]): string {
  const content = (messages.at(-1) as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  const parts = Array.isArray(content) ? content as Array<Record<string, unknown>> : [];
  const text = parts.find(part => typeof part?.text === "string");
  return text ? String(text.text) : parts.length > 0 ? `(${String(parts[0]?.type)})` : "";
}

/** The one field of a request that says most about it. */
function gist(request: Record<string, unknown> | undefined): string {
  // A run that was asked for is best known by the name it was given.
  if (typeof request?.label === "string") return oneLine(`${request.label}  (${request.projectDir})`, 60);
  // ...and a project that was asked for by its own.
  if (typeof request?.name === "string") return oneLine(`${request.name}: ${typeof request.prompt === "string" ? request.prompt : typeof request.version === "number" ? `back to version ${request.version}` : ""}`, 60);
  // ...and a request to a model by the last that was said in the conversation it carries.
  if (Array.isArray(request?.messages)) return oneLine(request.messages.length === 0 && request.messagesBefore ? "(asked again, as before)" : lastSaid(request.messages), 60);
  for (const field of ["prompt", "command", "path", "pattern", "url", "message", "projectDir", "reason"]) {
    if (request?.[field] !== undefined) return oneLine(request[field], 60);
  }
  return "";
}

/** What reports of usage — `usage` records, or what a backend said — add up to, in a few words: and nothing where there are none. */
function spentIn(usage: object[]): string {
  if (usage.length === 0) return "";
  const sum = (field: string) => usage.reduce((total, record) => total + (Number((record as Record<string, unknown>)[field]) || 0), 0);
  return `${sum("input") + sum("output") + sum("cacheRead") + sum("cacheWrite")} tokens  $${sum("cost").toFixed(4)}`;
}

/** How a call, or a use of a tool, was answered — as its record of that says, where it has one. */
/** How many lines of what an attempt printed are shown: its end. */
const PRINTED_LINES = 20;

const howAnswered = (answer: JournalRecord | undefined): string =>
  !answer ? "never answered"
    : answer.ok ? `ok  ${answer.ms}ms`
    : `failed  ${answer.ms}ms  ${oneLine(answer.error, 60)}`;

const usageIn = (records: JournalRecord[]) => records.filter(record => record.kind === "usage");

/**
 * What agents from outside said they used (see `tools.agent`): their own
 * account, added up as they gave it — tokens, and a cost in each currency
 * one was said in. It is said beside what the run used, and never with it:
 * a figure the runtime counted and one it was told are not the same kind.
 *
 * Tokens are said of a turn, and are added up. A cost is said of a
 * conversation — what it has cost so far (the protocol's "cumulative
 * session cost") — so of each conversation the last that was said counts,
 * once: a conversation gone on with three times is not paid for three times
 * over. `ofOneCall`: as it is said under a call, where it is that so-far.
 */
function saidUsed(records: JournalRecord[], ofOneCall = false): string {
  const said = records.filter(record => record.kind === "outside-usage");
  if (said.length === 0) return "";
  const tokens = said.reduce((sum, record) => sum + (Number(record.total ?? (Number(record.input) || 0) + (Number(record.output) || 0)) || 0), 0);
  // (Of a record that says no conversation, nothing is known to follow it: it counts by itself.)
  const last = new Map<string, { currency: string; amount: number }>();
  said.forEach((record, at) => { if (record.cost) last.set(`${record.session ?? `#${at}`} ${record.cost.currency}`, record.cost); });
  const costs = new Map<string, number>();
  for (const { currency, amount } of last.values()) costs.set(currency, (costs.get(currency) ?? 0) + (Number(amount) || 0));
  const money = [...costs].map(([currency, amount]) => `${currency} ${Number(amount.toFixed(4))}`);
  return ofOneCall
    ? [`${tokens} tokens`, ...money.map(cost => `its conversation has cost ${cost} so far`)].join("; ")
    : [`${tokens} tokens`, ...money].join(", ");
}

/** What a project asked for a fix used (see the `fix` record), as a report of usage is added up: its tokens are not told apart there. */
const asUsage = (used: { tokens?: number; cost?: number }) => ({ input: used.tokens ?? 0, cost: used.cost ?? 0 });

/**
 * What a run used, as far as its journal says. That is all of it (`inAll`
 * says so) unless the journal filled up: then it is what is on record, be
 * that nothing, and is said to be.
 */
function spentInAll(records: JournalRecord[], inAll = ""): string {
  // (A fix is part of the run it is for, whoever made it: what a project used for one is counted with the rest.)
  // (And so is a check: what a project asked for one used is counted with the rest.)
  // (And the writing of the program a validation is of: what the project asked for it used.)
  const counted = spentIn([...usageIn(records), ...records.filter(record => (record.kind === "fix" || record.kind === "check" || record.kind === "written") && record.used).map(record => asUsage(record.used))]);
  if (!records.some(record => record.kind === "full")) return counted && counted + inAll;
  return `${counted || "no usage"} on record — the journal was full`;
}

/** How a run ended, in a word or two — or that it has not, or never will. */
function ending(path: string, records: JournalRecord[]): string {
  const end = records.find(record => record.kind === "end");
  if (!end) return stillBeingWritten(path) ? "still running" : "did not finish";
  return end.result ? end.result.status : `could not run: ${oneLine(end.error, 60)}`;
}

function printJournal(path: string, records: JournalRecord[]): void {
  const head = records[0];
  const howEnded = ending(path, records);
  console.log(`${head?.run ?? "?"}  ${head?.purpose ?? ""}${head?.label ? ` [${head.label}]` : ""}  ${howEnded}`);
  if (head && head.v !== JOURNAL_VERSION) {
    console.log(`(recorded in format ${head.v}; this trama reads format ${JOURNAL_VERSION}, and shows what it can make of it)`);
  }

  const results = new Map<number, JournalRecord>();
  // (And how what the run's key asked was answered: a kind of its own, with its place among the calls.)
  for (const record of records) if (record.kind === "result" || record.kind === "answered") results.set(record.seq, record);
  // What a tool of the program's answered, by the call it was used for and which use of a tool that was.
  const answers = new Map<string, JournalRecord>();
  for (const record of records) if (record.kind === "tool-result") answers.set(`${record.seq}/${record.tool}`, record);
  const usage = usageIn(records);
  const outside = saidUsed(records);
  const total = [spentInAll(records, " in all"), outside && `outside agents said they used: ${outside}`].filter(Boolean).join("; ");
  /** What an agent from outside said of itself, under the call it worked for. */
  const ofTheAgent = (record: JournalRecord, what: string, rest: string) => `#${String(record.seq).padEnd(3)} ${`  the agent: ${what}`.padEnd(18)} ${rest}`;

  for (const record of records) {
    const at = `${(record.at / 1000).toFixed(3).padStart(9)}s`;
    switch (record.kind) {
      case "attempt":
        console.log(`${at}  attempt ${record.attempt}  program ${record.program?.sha256?.slice(0, 8) ?? "missing"}`);
        break;
      case "call": {
        const how = howAnswered(results.get(record.seq));
        const used = spentIn(usage.filter(item => item.seq === record.seq));
        console.log(`${at}  #${String(record.seq).padEnd(3)} ${record.endpoint.slice(1).padEnd(18)} ${gist(record.request).padEnd(60)}  ${how}${used && `  ${used}`}`);
        break;
      }
      case "asked":
        console.log(`${at}  #${String(record.seq).padEnd(3)} ${record.endpoint.slice(1).padEnd(18)} ${gist(record.request).padEnd(60)}  ${howAnswered(results.get(record.seq))}  — asked by the run's key`);
        break;
      case "tool-call": {
        const how = howAnswered(answers.get(`${record.seq}/${record.tool}`));
        console.log(`${at}  #${String(record.seq).padEnd(3)} ${`  tool ${record.name}`.padEnd(18)} ${oneLine(record.args, 60).padEnd(60)}  ${how}`);
        break;
      }
      case "outside-tool":
        console.log(`${at}  ${ofTheAgent(record, "tool", oneLine(record.title, 80))}`);
        break;
      case "outside-permission":
        console.log(`${at}  ${ofTheAgent(record, "asked", `${oneLine(record.for, 70)} — ${record.answer}`)}`);
        break;
      case "outside-usage":
        console.log(`${at}  ${ofTheAgent(record, "it said it used", saidUsed([record], true))}`);
        break;
      case "usage":
        // (What a call used is shown with the call.)
        break;
      case "written":
        // (Who wrote the program this is the validation of — or was asked to, where nothing came of it — and what that took.)
        console.log(`${at}  the program was asked of ${record.by}${record.used ? `  ${spentIn([asUsage(record.used)])}` : ""}`);
        break;
      case "budget":
        console.log(`${at}  ${oneLine(record.spent, 100)}`);
        break;
      case "left-out": {
        // (What the run was handed and its project does not take; what its result had and its project does not say it gives.)
        const names = (of: unknown) => (Array.isArray(of) ? of.map((name) => JSON.stringify(name)).join(", ") : "");
        if (record.args) console.log(`${at}  not taken, and left out of what the program was given: ${names(record.args)}`);
        if (record.result) console.log(`${at}  not declared, and left out of what the run gave: ${names(record.result)}`);
        break;
      }
      case "child":
        // (A run a call of the program's started — or, for a fix, one the run itself started.)
        console.log(record.purpose === "fix"
          ? `${at}  the fix is asked of a project: run ${record.run}`
          : (record.purpose === "create" || record.purpose === "update") && record.seq === undefined ? `${at}  the program is asked of a project: run ${record.run}`
          : record.purpose === "check" ? `${at}  the check is asked of a project: run ${record.run}`
          : record.purpose === "validate" && record.seq === undefined ? `${at}  the validation is asked of a project: run ${record.run}`
          : `${at}  #${String(record.seq).padEnd(3)} started ${record.purpose === "validate" ? "validation" : "run"} ${record.run}`);
        break;
      case "fix-request":
        console.log(`${at}  fix asked for: ${oneLine(record.error, 80)}`);
        break;
      case "fix":
        // (What the project that was asked for it used is said with it.)
        console.log(`${at}  fix ${record.ok ? "returned" : `not returned: ${oneLine(record.error, 80)}`}${record.used ? `  ${spentIn([asUsage(record.used)])}` : ""}`);
        break;
      case "check": {
        const who = `by ${whoChecked(record)}`;
        const used = record.used ? `  ${spentIn([asUsage(record.used)])}` : "";
        // (On the record of a validation it is a version that was held, and not a run: said as that.)
        const done = head?.purpose === "validate" ? "validated" : "checked";
        console.log(record.error !== undefined
          ? `${at}  not ${done} ${who}: ${oneLine(record.error, 100)}${used}`
          : `${at}  ${done} ${who}: ${record.ok ? "ok" : "not ok"}${record.score !== undefined ? `  score ${record.score}` : ""}${record.notes ? `  ${oneLine(record.notes, 80)}` : ""}${used}`);
        break;
      }
      case "exit": {
        const how = record.timedOut ? "timed out"
          : record.validated ? `stopped, validated (${record.validated})`
          : record.stopped ? "stopped"
          : record.signal ? `killed by ${record.signal}`
          : `exit code ${record.code}`;
        // (A failure the program said — ctx.fail — is told from one of a program that broke: by its words.)
        const verdict = record.error ? `unusable: ${oneLine(record.error, 60)}`
          : record.outcome?.status === "failed" ? `failed, as its program said: ${oneLine(record.outcome.reason, 100)}`
          : record.outcome ? record.outcome.status : "failed";
        console.log(`${at}  attempt ${record.attempt} over: ${how} → ${verdict}`);
        // What it printed is part of what it did, and is shown by the runner where the run is, to whoever is there:
        // here is the end of it for whoever was not — as a command that asked for the run was not.
        const printed = (text: unknown, as: string): boolean => {
          if (typeof text !== "string" || text.trim() === "") return false;
          const lines = text.replace(/\n+$/, "").split("\n"), last = lines.slice(-PRINTED_LINES);
          console.log(`${" ".repeat(at.length)}    ${as}${lines.length > last.length ? ` (the last ${last.length} lines of ${lines.length} on record)` : ""}:`);
          for (const line of last) console.log(`${" ".repeat(at.length)}      ${line.length > 200 ? `${line.slice(0, 199)}…` : line}`);
          return true;
        };
        printed(record.stderr, printed(record.stdout, "it printed") ? "and to standard error" : "it printed, to standard error");
        break;
      }
      case "unmerged":
        console.log(`${at}  attempt ${record.attempt}: ${record.files?.length ?? 0} change(s) it made did not reach the project`);
        for (const file of record.files ?? []) console.log(`${" ".repeat(at.length)}    ${file.path} — ${oneLine(file.why, 80)}`);
        break;
      case "full":
        console.log(`${at}  the journal is full: calls from here on were not recorded`);
        break;
      case "end":
        // (A journal of a writing alone is of one that came to nothing: why is all it has to say of how it went.)
        if (head?.purpose === "write") console.log(`${at}  no program came of the writing: ${oneLine(record.result?.reason, 200)}`);
        console.log(`${at}  end: ${howEnded}${total && `  (${total})`}`);
        break;
    }
  }
}

/**
 * Who checked, as it is shown: where the checker is, and the beginning of the
 * two marks it is told by — of its program as it was, and of what it was
 * started with of its own (where a record has that). A verdict is that
 * checker's, and no other's: those of one are said together, and never with
 * another's.
 */
export function whoChecked(check: object): string {
  // (A line of a record, or a check as a run's result has it: read as what either may hold.)
  const { by, program, with: own } = check as { by?: unknown; program?: unknown; with?: unknown };
  const mark = (of: unknown) => (typeof of === "string" ? of.slice(0, 8) : undefined);
  return `${String(by)} (program ${mark(program) ?? "missing"}${mark(own) !== undefined ? `, with ${mark(own)}` : ""})`;
}

/**
 * Print what a run of the project in `projectDir` did: the latest run, or the
 * one named. With `list`, print which runs have a journal instead. `name` is
 * what the project is called where the user asked.
 */
export function printJournals(projectDir: string, name: string, options: { run?: string; list?: boolean }): void {
  const dir = journalDirOf(projectDir);
  const runs = runsIn(dir);
  if (runs.length === 0) {
    console.log("No runs have been recorded.");
    return;
  }

  if (options.list) {
    for (const run of runs) {
      const path = journalIn(dir, run);
      const records = readJournal(path);
      const calls = records.filter(record => record.kind === "call").length;
      const used = spentInAll(records);
      console.log(`${run}  ${String(records[0]?.purpose ?? "").padEnd(8)}  ${String(calls).padStart(4)} calls  ${ending(path, records)}${used && `  ${used}`}`);
    }
    return;
  }

  const run = options.run ?? runs[runs.length - 1];
  if (!runs.includes(run)) {
    throw new Error(`No journal for run "${run}". \`trama journal ${name} --list\` shows the runs that have one.`);
  }
  const path = journalIn(dir, run);
  printJournal(path, readJournal(path));
}
