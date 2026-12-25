// Showing a journal: what `trama journal` prints.
//
// This reads what journal.ts writes, and only to show it. A journal is read
// as far as it goes — a run may still be writing it, or have died doing so.

import { basename } from "path";
import { isJsonObject } from "./serializable.js";
import { JOURNAL_VERSION, journalDirOf, journalIn, readJournalRecords, runsIn, stillBeingWritten, type JournalRecord } from "./journal.js";
export { requestsWhole, requestsNotWhole } from "./journal-requests.js";

export interface ChildRunDigest {
  run: string;
  project: string;
  purpose?: string;
  status: string;
  reason?: string;
  resultChars?: number;
  model?: string;
  calls: number;
  tokens: number;
  cost: number;
  budgetSpent?: string;
  reserveStopped: boolean;
}

export type RunOutcomeKind =
  | "done"
  | "yielded"
  | "turn_cap"
  | "budget_spent"
  | "reserve_stopped"
  | "provider_blocked"
  | "timed_out"
  | "failed"
  | "unfinished";

export interface ForkDigest {
  run: string;
  attempt: number;
  replayedCalls: number;
  modelCallsReplayed: number;
  diverged?: boolean;
}

export interface RunDigest {
  run: string;
  project: string;
  purpose: string;
  status: string;
  reason?: string;
  outcomeKind: RunOutcomeKind;
  forkedFrom?: ForkDigest;
  assistantTurns: number;
  totalToolCalls: number;
  toolsPerTurn: number;
  toolCounts: Record<string, number>;
  failedTools: Record<string, number>;
  filesRead: string[];
  filesWritten: string[];
  commandsRun: string[];
  models: Record<string, { calls: number; tokens: number; cost: number }>;
  budgetSpent?: string;
  children: ChildRunDigest[];
}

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

function classifyOutcome(status: string, reason: string | undefined, timedOut: boolean, budgetSpent: string | undefined): RunOutcomeKind {
  if (status === "done") return "done";
  if (status === "yielded") return "yielded";
  if (status === "unfinished") return "unfinished";
  if (timedOut) return "timed_out";
  if (budgetSpent !== undefined && /reserved for the run that asked/i.test(budgetSpent)) return "reserve_stopped";
  if (budgetSpent !== undefined || /The budget.*is spent/i.test(reason ?? "")) return "budget_spent";
  if (/blocked|usage policy|content.?filter/i.test(reason ?? "")) return "provider_blocked";
  if (/asked \d+ times and did not say it was done/i.test(reason ?? "")) return "turn_cap";
  return "failed";
}

/**
 * Deterministically summarize a run's white-box execution trace from its journal records
 * (and any linked child run journals). Safe against truncated or in-flight journals.
 */
export function summarizeJournalRecords(
  records: JournalRecord[],
  resolveChild?: (journalPath: string) => JournalRecord[],
  depth = 0,
): RunDigest {
  const head = records[0];
  const project = typeof head?.project === "string" ? basename(head.project) : "unknown";
  const run = typeof head?.run === "string" ? head.run : "";
  const purpose = typeof head?.purpose === "string" ? head.purpose : "run";

  const end = records.find((r) => r.kind === "end");
  const status = !end ? "unfinished" : end.result?.status ? String(end.result.status) : "failed";
  const rawReason = end?.result?.reason ?? end?.error;
  const reason = typeof rawReason === "string" && rawReason.trim() !== "" ? oneLine(rawReason, 240) : undefined;
  const timedOut = records.some((r) => r.kind === "exit" && Boolean(r.timedOut));
  let budgetSpent: string | undefined;
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.kind === "budget" && typeof r.spent === "string") {
      budgetSpent = r.spent;
      break;
    }
  }

  const toolCounts: Record<string, number> = {};
  const failedTools: Record<string, number> = {};
  const readSet = new Set<string>();
  const writeSet = new Set<string>();
  const commandsRun: string[] = [];
  const seenFailedToolCallIds = new Set<string>();
  const callBySeq = new Map<number, { endpoint: string; request?: Record<string, unknown> }>();
  const resultBySeq = new Map<number, JournalRecord>();
  const toolNameBySeqTool = new Map<string, string>();
  let assistantTurns = 0;
  let totalToolCalls = 0;

  const noteTool = (name: string, args: unknown) => {
    totalToolCalls += 1;
    toolCounts[name] = (toolCounts[name] ?? 0) + 1;
    if (!isJsonObject(args)) return;
    if (name === "read" || name === "read_lines" || name === "read_file" || name === "view" || name === "read_many") {
      for (const k of ["path", "file"]) if (typeof args[k] === "string") readSet.add(args[k]);
      if (Array.isArray(args.paths)) for (const p of args.paths) if (typeof p === "string") readSet.add(p);
    } else if (name === "write" || name === "edit" || name === "patch" || name === "write_file" || name === "edit_file") {
      for (const k of ["path", "file"]) if (typeof args[k] === "string") writeSet.add(args[k]);
      if (Array.isArray(args.edits)) {
        for (const item of args.edits) if (isJsonObject(item) && typeof item.path === "string") writeSet.add(item.path);
      }
    } else if ((name === "shell" || name === "bash" || name === "run" || name === "exec" || name === "probe_shell") && typeof args.command === "string") {
      if (commandsRun.length < 25) commandsRun.push(oneLine(args.command, 140));
    }
  };

  const models: Record<string, { calls: number; tokens: number; cost: number }> = {};
  const childRecords: Array<{ seq?: number; run: string; journal: string; purpose?: string }> = [];
  let forkLiveRec: JournalRecord | undefined;

  for (const rec of records) {
    if (rec.kind === "call" || rec.kind === "asked") {
      const ep = String(rec.endpoint ?? "");
      const req = isJsonObject(rec.request) ? rec.request : undefined;
      callBySeq.set(Number(rec.seq), { endpoint: ep, request: req });
      if ((ep === "/workspace/read" || ep === "/tools/read") && typeof req?.path === "string") readSet.add(req.path);
      else if ((ep === "/workspace/write" || ep === "/tools/write") && typeof req?.path === "string") writeSet.add(req.path);
      else if ((ep === "/workspace/shell" || ep === "/tools/shell") && typeof req?.command === "string" && commandsRun.length < 25) {
        commandsRun.push(oneLine(req.command, 140));
      } else if (ep === "/agent/complete" && Array.isArray(req?.messages)) {
        for (const msg of req.messages) {
          if (isJsonObject(msg) && msg.role === "toolResult" && msg.isError === true) {
            const id = typeof msg.toolCallId === "string" ? msg.toolCallId : `${rec.seq}:${String(msg.toolName ?? "tool")}`;
            if (!seenFailedToolCallIds.has(id)) {
              seenFailedToolCallIds.add(id);
              const tname = typeof msg.toolName === "string" ? msg.toolName : "unknown";
              failedTools[tname] = (failedTools[tname] ?? 0) + 1;
            }
          }
        }
      }
    } else if (rec.kind === "result") {
      resultBySeq.set(Number(rec.seq), rec);
      if (rec.ok === true) {
        const call = callBySeq.get(Number(rec.seq));
        if (call?.endpoint === "/agent/complete" && isJsonObject(rec.result)) {
          assistantTurns += 1;
          const content = Array.isArray(rec.result.content) ? rec.result.content : [];
          for (const part of content) {
            if (isJsonObject(part) && part.type === "toolCall" && typeof part.name === "string") {
              noteTool(part.name, part.arguments);
            }
          }
        }
      }
    } else if (rec.kind === "tool-call" && typeof rec.name === "string") {
      toolNameBySeqTool.set(`${rec.seq}/${rec.tool}`, rec.name);
      noteTool(rec.name, rec.args);
    } else if (rec.kind === "tool-result" && rec.ok === false) {
      const tname = toolNameBySeqTool.get(`${rec.seq}/${rec.tool}`) ?? "unknown";
      failedTools[tname] = (failedTools[tname] ?? 0) + 1;
    } else if (rec.kind === "usage") {
      const m = typeof rec.model === "string" && rec.model !== "" ? rec.model : "unknown";
      const cur = (models[m] ??= { calls: 0, tokens: 0, cost: 0 });
      cur.calls += 1;
      cur.tokens += (Number(rec.input) || 0) + (Number(rec.output) || 0) + (Number(rec.cacheRead) || 0) + (Number(rec.cacheWrite) || 0);
      cur.cost = Number((cur.cost + (Number(rec.cost) || 0)).toFixed(6));
    } else if (rec.kind === "fork-live") {
      forkLiveRec = rec;
    } else if (rec.kind === "child" && typeof rec.journal === "string" && rec.journal !== "") {
      childRecords.push({
        ...(typeof rec.seq === "number" && { seq: rec.seq }),
        run: typeof rec.run === "string" ? rec.run : "",
        journal: rec.journal,
        ...(typeof rec.purpose === "string" && { purpose: rec.purpose }),
      });
    }
  }

  const children: ChildRunDigest[] = [];
  if (resolveChild && depth < 2) {
    for (const c of childRecords) {
      const sub = resolveChild(c.journal);
      const seqCall = c.seq !== undefined ? callBySeq.get(c.seq) : undefined;
      const seqRes = c.seq !== undefined ? resultBySeq.get(c.seq) : undefined;
      const seqOutcome = seqRes?.ok === true && isJsonObject(seqRes.result) ? seqRes.result : undefined;
      const fallbackResultChars = seqOutcome?.result !== undefined ? (JSON.stringify(seqOutcome.result) ?? "").length : undefined;
      if (sub.length === 0) {
        if (seqCall?.endpoint === "/run/program" && typeof seqCall.request?.projectDir === "string") {
          const st = typeof seqOutcome?.status === "string" ? seqOutcome.status : seqRes?.ok === false ? "failed" : "unknown";
          const rsnRaw = seqOutcome?.reason ?? (seqRes?.ok === false ? seqRes.error : undefined);
          const rsn = typeof rsnRaw === "string" && rsnRaw.trim() !== "" ? oneLine(rsnRaw, 180) : undefined;
          children.push({
            run: c.run,
            project: basename(seqCall.request.projectDir),
            ...(c.purpose !== undefined && { purpose: c.purpose }),
            status: st,
            ...(rsn !== undefined && { reason: rsn }),
            ...(fallbackResultChars !== undefined && { resultChars: fallbackResultChars }),
            calls: 0,
            tokens: 0,
            cost: 0,
            reserveStopped: false,
          });
        }
        continue;
      }
      const d = summarizeJournalRecords(sub, resolveChild, depth + 1);
      const subEnd = sub.find((r) => r.kind === "end");
      const subResultVal = subEnd?.result?.result;
      const resultChars = subResultVal !== undefined
        ? (JSON.stringify(subResultVal) ?? "").length
        : fallbackResultChars;
      const modelKeys = Object.keys(d.models);
      const calls = Object.values(d.models).reduce((s, v) => s + v.calls, 0);
      const tokens = Object.values(d.models).reduce((s, v) => s + v.tokens, 0);
      const cost = Number(Object.values(d.models).reduce((s, v) => s + v.cost, 0).toFixed(6));
      children.push({
        run: c.run || d.run,
        project: d.project,
        ...(c.purpose !== undefined ? { purpose: c.purpose } : d.purpose !== "run" ? { purpose: d.purpose } : {}),
        status: d.status,
        ...(d.reason !== undefined && { reason: d.reason }),
        ...(resultChars !== undefined && { resultChars }),
        ...(modelKeys.length > 0 && { model: modelKeys.join(",") }),
        calls,
        tokens,
        cost,
        ...(d.budgetSpent !== undefined && { budgetSpent: d.budgetSpent }),
        reserveStopped: d.outcomeKind === "reserve_stopped",
      });
    }
  }

  const forkedHead = isJsonObject(head?.forkedFrom) ? head.forkedFrom : undefined;
  const forkedFrom: ForkDigest | undefined = forkedHead && typeof forkedHead.run === "string"
    ? {
        run: forkedHead.run,
        attempt: Number(forkedHead.attempt) || 0,
        replayedCalls: Number(forkLiveRec?.replayedCalls ?? 0),
        modelCallsReplayed: Number(forkLiveRec?.modelCallsReplayed ?? 0),
        ...(forkLiveRec?.divergedAt !== undefined && { diverged: true }),
      }
    : forkLiveRec && typeof forkLiveRec.fromRun === "string"
      ? {
          run: forkLiveRec.fromRun,
          attempt: Number(forkLiveRec.fromAttempt) || 0,
          replayedCalls: Number(forkLiveRec.replayedCalls ?? 0),
          modelCallsReplayed: Number(forkLiveRec.modelCallsReplayed ?? 0),
          ...(forkLiveRec.divergedAt !== undefined && { diverged: true }),
        }
      : undefined;

  const toolsPerTurn = assistantTurns > 0 ? Number((totalToolCalls / assistantTurns).toFixed(2)) : 0;
  return {
    run,
    project,
    purpose,
    status,
    ...(reason !== undefined && { reason }),
    outcomeKind: classifyOutcome(status, reason, timedOut, budgetSpent),
    ...(forkedFrom !== undefined && { forkedFrom }),
    assistantTurns,
    totalToolCalls,
    toolsPerTurn,
    toolCounts,
    failedTools,
    filesRead: [...readSet].sort().slice(0, 60),
    filesWritten: [...writeSet].sort().slice(0, 60),
    commandsRun,
    models,
    ...(budgetSpent !== undefined && { budgetSpent }),
    children,
  };
}

/** Summarize the latest (or named) recorded run journal of `projectDir`, or null if none exists. */
export function summarizeJournalIn(projectDir: string, options: { run?: string } = {}): RunDigest | null {
  const dir = journalDirOf(projectDir);
  const runs = runsIn(dir);
  if (runs.length === 0) return null;
  const chosen = options.run ?? runs[runs.length - 1];
  if (!runs.includes(chosen)) return null;
  const records = readJournal(journalIn(dir, chosen));
  if (records.length === 0) return null;
  return summarizeJournalRecords(records, (childPath) => readJournal(childPath));
}

/** Compact single-line / two-line white-box trace summary suitable for feeding to a meta-harness writer. */
export function formatRunDigest(digest: RunDigest): string {
  const toolsList = Object.entries(digest.toolCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([k, v]) => `${k}×${v}${digest.failedTools[k] ? `(${digest.failedTools[k]} err)` : ""}`)
    .join(", ");
  const modelParts = Object.entries(digest.models).map(([m, u]) => `${m}:${u.calls}c/$${u.cost.toFixed(4)}`);
  const childParts = digest.children
    .filter((c) => c.purpose !== "check")
    .map((c) => `${c.project}${c.model ? `(${c.model})` : ""}:${c.status !== "done" ? `${c.status}/` : ""}${c.calls}c/$${c.cost.toFixed(4)}${c.resultChars !== undefined ? `/${c.resultChars}ch` : ""}${c.reserveStopped ? "[reserve-stop]" : ""}`);
  const listed = (arr: string[], limit = 10) => (arr.length <= limit ? arr.join(", ") : `${arr.slice(0, limit).join(", ")}, +${arr.length - limit} more`);
  const forkNote = digest.forkedFrom
    ? `, fork=${digest.forkedFrom.run.slice(-6)}(replayed=${digest.forkedFrom.replayedCalls}c/${digest.forkedFrom.modelCallsReplayed}m${digest.forkedFrom.diverged ? "/diverged" : ""})`
    : "";
  return [
    `trace[${digest.outcomeKind}]: turns=${digest.assistantTurns}, tools=${digest.totalToolCalls} (${digest.toolsPerTurn}/turn${toolsList ? `: ${toolsList}` : ""})${forkNote}` +
      (modelParts.length > 0 ? `, models=[${modelParts.join("; ")}]` : "") +
      (childParts.length > 0 ? `, subruns=[${childParts.join("; ")}]` : ""),
    `coverage: read(${digest.filesRead.length})=[${listed(digest.filesRead) || "none"}], edited(${digest.filesWritten.length})=[${listed(digest.filesWritten) || "none"}]` +
      (digest.budgetSpent ? `; budget="${oneLine(digest.budgetSpent, 90)}"` : ""),
  ].join("\n    ");
}
