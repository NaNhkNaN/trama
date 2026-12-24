// A writer of programs, by asking the runtime's own agent — and a program itself.
//
// Where a project's program is to be written — its first (`trama create`,
// `createProject`) or its next (`trama update`, `updateProject`) — trama asks
// a project for it: the one the call or the configuration names
// (`createWith`, `updateWith`), and where nobody is named, this one. It comes
// with the runtime and is put among the user's projects the first time it is
// wanted; from then on it is theirs, to be read and changed. The runtime has
// no words of its own to a model for a writing: they are these.
//
// What it is handed, by the runner: `prompt` (what is asked), `program` (the
// one it is written from — none, at a project's making), `kept` (whether what
// is made beside the program is kept), `types` (the API a program has) — and
// its workspace, which is a copy of the project: the agent works there.
// What it answers with: `{ program }`, the whole of the program — or
// `{ unwritable }`, why there is none to be written.
//
// Everything here is the policy of a writing, and is this program's to
// change: what the agent is told, how local sibling modules and data files are
// digested at $0, how `ctx.usage()` adapts between full runtime typings and a
// compact cheat-sheet under tight token budgets, and $0 preflight contract
// verification before handing a candidate back.
import { ctx, agent, tools, workspace, stripCodeFences } from "@trama-dev/runtime";

const { prompt, program, kept, types: handed } = ctx.input.args as {
  prompt?: string;
  program?: string;
  kept?: boolean;
  types?: string;
};

/** How an answer begins that says there is no program to be written. */
const NO_PROGRAM = "NO PROGRAM:";
/** How an answer begins that says the program is program.ts, where the agent worked, as it left it — and is itself no program. */
const IN_THE_FILE = "IN THE FILE:";
/** What a project says of itself for whoever is to choose it: the three things, and what each is. */
const CONTRACT = ["description", "parameters", "returns"] as const;
const WHAT_EACH_IS: Record<(typeof CONTRACT)[number], string> = {
  description: `"description" is what the project is for, in a sentence`,
  parameters: `"parameters" is what a run of it is given — its arguments — as an object of fields`,
  returns: `"returns" is what the program ends with: what it hands to ctx.done`,
};

const COMPACT_RUNTIME_TYPES = [
  `import { ctx, agent, tools, workspace, stripCodeFences } from "@trama-dev/runtime";`,
  `- ctx.input.args: Record<string, unknown>; ctx.input.prompt: string; ctx.state: Record<string, unknown>`,
  `- await ctx.done(result?: Record<string, unknown>): ends the run cleanly matching meta.json "returns" (call once).`,
  `- await ctx.fail(reason: string): ends the run as a foreseen failure; ctx.yield(reason): cooperative suspend; await ctx.usage(): { limit, used, remaining }.`,
  `- tools.read(path), tools.write(path, text), tools.list(path?), tools.shell(cmd, { timeout? }): access files/commands inside the project's own directory (use tools.read("data/...") for project-local data files).`,
  `- workspace.read/write/list/shell: access a separate caller-supplied --workspace directory (throws if no workspace was supplied).`,
  `- Schema syntax: { field: "string: description", "optionalField?": "number", items: [{ id: "string", ok: "boolean" }] }.`,
  `- Top-level await is supported (ES module, NodeNext: local TypeScript imports use ".js" specifiers, e.g. import { fn } from "./lib/index.js").`,
].join("\n");

const clip = (text: string, maxChars: number): string =>
  text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n…(truncated)`;

const qShell = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

async function buildProjectDigest(signalText: string, charBudget: number): Promise<{ digest: string; hasSiblings: boolean }> {
  try {
    const listed = await workspace.shell(
      `find . -maxdepth 5 -type f -not -path '*/node_modules/*' -not -path './.git/*' -not -path './history/*' -not -path './logs/*' -not -path './.trama*' | sed 's|^\\./||' | sort | head -200`,
      { timeout: 10_000 },
    );
    if (listed.exitCode !== 0) return { digest: "", hasSiblings: false };
    const files = listed.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    const ignored = new Set(["program.ts", "meta.json", "package.json", "state.json", ".gitignore", "README.md"]);
    const siblings = files.filter((f) => !ignored.has(f) && !f.startsWith("."));
    if (siblings.length === 0) return { digest: "", hasSiblings: false };

    const srcFiles = siblings.filter((f) => /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(f));
    const dataFiles = siblings.filter((f) => /\.(?:json|ya?ml|toml|csv|txt|md)$/i.test(f) && !/(?:secret|credential|lock)/i.test(f));
    const words = new Set((signalText.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? []));

    const srcTexts = new Map<string, string>();
    for (const f of srcFiles.slice(0, 60)) {
      try {
        const t = await workspace.read(f);
        if (t.length <= 24_000) srcTexts.set(f, t);
      } catch { /* skip */ }
    }

    const rankedModules: Array<{ path: string; score: number; text: string; exports: string[]; stars: number }> = [];
    for (const [f, text] of srcTexts) {
      const exports = text
        .split("\n")
        .filter((l) => /^\s*export\b/.test(l) && !/^\s*export\s+\*/.test(l))
        .map((l) => clip(l.trim(), 150));
      const stars = text.split("\n").filter((l) => /^\s*export\s+\*/.test(l)).length;
      const lower = `${f}\n${exports.join("\n")}\n${text}`.toLowerCase();
      let score = exports.length > 0 ? 4 : 0;
      for (const w of words) {
        if (exports.some((e) => e.toLowerCase().includes(w))) score += 5;
        else if (lower.includes(w)) score += 1;
      }
      rankedModules.push({ path: f, score, text, exports, stars });
    }
    rankedModules.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

    const parts: string[] = [`FILES (${files.length}): ${files.join(", ")}`];
    let usedChars = parts[0].length;
    const fullBlocks: string[] = [];
    const summaryLines: string[] = [];

    for (const item of rankedModules) {
      const block = `--- ${item.path} ---\n${item.text}`;
      if (item.exports.length > 0 && item.text.length <= 3_000 && fullBlocks.length < 8 && usedChars + block.length + 100 <= charBudget * 0.68) {
        fullBlocks.push(block);
        usedChars += block.length + 2;
      } else if (item.exports.length > 0 || item.stars > 0) {
        summaryLines.push(`${item.path}: ${item.exports.slice(0, 6).join(" | ")}${item.stars > 0 ? ` (+${item.stars} re-exports)` : ""}`);
      }
    }
    if (fullBlocks.length > 0) parts.push(`LOCAL MODULE IMPLEMENTATIONS:\n${fullBlocks.join("\n\n")}`);
    if (summaryLines.length > 0) {
      const rem = Math.max(800, charBudget - usedChars - 1_400);
      parts.push(`OTHER MODULE EXPORTS:\n${clip(summaryLines.join("\n"), rem)}`);
      usedChars = parts.join("\n\n").length;
    }
    const dataBlocks: string[] = [];
    for (const df of dataFiles.slice(0, 6)) {
      if (usedChars >= charBudget - 250) break;
      try {
        const dt = clip(await workspace.read(df), Math.min(1_500, charBudget - usedChars - 100));
        dataBlocks.push(`--- ${df} ---\n${dt}`);
        usedChars += dt.length + df.length + 12;
      } catch { /* skip */ }
    }
    if (dataBlocks.length > 0) parts.push(`PROJECT DATA FILES:\n${dataBlocks.join("\n\n")}`);
    return { digest: clip(parts.join("\n\n"), charBudget), hasSiblings: true };
  } catch {
    return { digest: "", hasSiblings: false };
  }
}

async function runZeroCallPreflight(candidateSource: string): Promise<string | undefined> {
  let tmpRoot = "";
  try {
    const wsPath = (await workspace.shell("pwd -P", { timeout: 5_000 })).stdout.trim();
    if (!wsPath.startsWith("/")) return undefined;
    tmpRoot = (await tools.shell("mktemp -d /tmp/trama-writer-pre.XXXXXX", { timeout: 5_000 })).stdout.trim();
    if (!tmpRoot.startsWith("/")) return undefined;
    const probeDir = `${tmpRoot}/proj`;
    await tools.shell(
      `mkdir -p -- ${qShell(probeDir)} && tar --exclude=node_modules --exclude=.git --exclude=history --exclude=logs -cf - -C ${qShell(wsPath)} . | tar -xf - -C ${qShell(probeDir)}`,
      { timeout: 15_000 },
    );
    const encoded = encodeURIComponent(candidateSource);
    const wrote = await tools.shell(
      `node -e 'require("fs").writeFileSync(process.argv[1], decodeURIComponent(process.argv[2]))' ${qShell(`${probeDir}/program.ts`)} ${qShell(encoded)}`,
      { timeout: 10_000 },
    );
    if (wrote.exitCode !== 0) return undefined;
    const runner = await import("@trama-dev/runtime/runner");
    const res = await runner.runProgram({
      projectDir: probeDir,
      maxRepairAttempts: 0,
      making: false,
      budget: { calls: 0 },
      timeout: 12_000,
    });
    if (res.status === "done") return undefined;
    const reason = res.reason ?? `ended with status ${res.status}`;
    if (/budget.*is spent|0 of 0 calls/i.test(reason)) return undefined;
    return clip(reason.replaceAll(probeDir, "<project>"), 1_600);
  } catch {
    return undefined;
  } finally {
    if (tmpRoot.startsWith("/")) {
      await tools.shell(`rm -rf -- ${qShell(tmpRoot)}`).catch(() => {});
    }
  }
}

if (prompt === undefined) {
  // (Run by itself — as it is when a new version of it is validated — it has nothing to write.)
  await ctx.done({ nothing: "to write: it was not handed what is asked" });
} else {
  // The project, as its copy has it: what it says of itself, and what it has kept.
  const meta = JSON.parse(await workspace.read("meta.json")) as {
    description?: unknown;
    parameters?: unknown;
    returns?: unknown;
    checkWith?: unknown;
    provider?: string;
    model?: string;
    input: { prompt: string; args?: Record<string, unknown> };
  };
  let state: Record<string, unknown> = {};
  try { state = JSON.parse(await workspace.read("state.json")); } catch { /* (It has kept none.) */ }
  // With no program handed, it is a project's first that is asked for: its making — and what the project does not
  // say of itself yet is then its writer's to say.
  const making = program === undefined;
  const proposes = making ? CONTRACT.filter((field) => meta[field] === undefined || meta[field] === null) : [];
  const says = { description: meta.description, parameters: meta.parameters, returns: meta.returns };
  const fullExamples = (await tools.read("example-programs.txt")).trimEnd();

  const usage0 = await ctx.usage();
  const remTokens0 = usage0.remaining.tokens;
  const rawTypes = handed ?? (await import("@trama-dev/runtime/runner")).programApi();
  const tightTokenBudget = remTokens0 !== undefined && remTokens0 < 65_000 && rawTypes.length > 4_000;
  const types = tightTokenBudget ? COMPACT_RUNTIME_TYPES : rawTypes;
  const examples = tightTokenBudget ? clip(fullExamples, 1_800) : fullExamples;
  const digestBudget = tightTokenBudget
    ? Math.max(2_400, Math.min(9_500, Math.floor((remTokens0! - 6_000) * 2.2)))
    : 12_000;
  const { digest, hasSiblings } = await buildProjectDigest(
    `${prompt}\n${meta.input?.prompt ?? ""}\n${JSON.stringify(says)}\n${program ?? ""}`,
    digestBudget,
  );
  // Only switch to tool-free direct mode when under a tight token cap AND `proposes` is empty (so the agent does not need workspace tools to edit meta.json).
  const toolFreeDirect = tightTokenBudget && hasSiblings && proposes.length === 0;

  // What the agent is told beside what is asked. This wording is the policy, and is this program's to change.
  const system =
    `You are generating a TypeScript program for the trama runtime.\n\n` +
    `If the program is long-running (for example an HTTP server), call ctx.ready(...) after startup completes and handle SIGTERM/SIGINT for clean shutdown.\n\n` +
    `The workspace object is there where a run is given a directory to work in beside its project (a codebase, or what several runs share): workspace.read, write, list, shell. ` +
    `ctx.yield(reason) suspends the program cooperatively — persists state and exits. ` +
    `ctx.resumed is true if this run follows a yield; ctx.yieldReason has the reason.\n\n` +
    `You are working in a copy of the project's directory, which is where the program will run: ` +
    `where the task speaks of the project's files, look at them. ` +
    (kept
      ? `What the program needs beside it — a package installed, a module it imports, a file it reads — ` +
        `you can make here: it is kept, with the program, if the program then passes its validation. ` +
        `The program itself is what you answer with, whatever you wrote to program.ts here. `
      : `Nothing you write here is kept — only the program you answer with. `) +
    `Unless your answer is one line that begins "${IN_THE_FILE}" and says what you did: the program is then program.ts here, as you left it — written there, or changed where it was.\n\n` +
    `If the program cannot be written as it is asked for — what is asked goes against what the project says it takes and gives, or cannot be done with what there is — ` +
    `then there is no program, and you are not to hand over one that does something else: answer instead with one line that begins "${NO_PROGRAM}" and says why.\n\n` +
    `Runtime API:\n${types}\n\n` +
    `Examples:\n${examples}` +
    (hasSiblings && digest ? `\n\nLocal project files & module exports (use real exported signatures, re-exports, and project data files; never hardcode sample outputs):\n${digest}` : "") +
    (says.parameters !== undefined || says.returns !== undefined
      ? `\n\nWhat the project says it takes and gives (its meta.json): the program is held to it — a run's arguments are these and no others, and what the program ends with is to be of this shape — and it is not the program's to change.\n${JSON.stringify(says, null, 2)}`
      : "") +
    (proposes.length > 0
      ? `\n\nSay in meta.json, here, what the project does not say of itself yet — ${proposes.map((field) => `"${field}"`).join(", ")} — for whoever is to choose this program among others, and call it: ` +
        `${proposes.map((field) => WHAT_EACH_IS[field]).join("; ")}. ` +
        `What is taken and given is written as a Schema is (see the API): a field by its kind — "string", "number", "boolean", "object" for an object whatever its fields, "json" for any value — with what it is after a colon, an object by its fields, a list by the shape of its items in brackets, and a field that may be absent with a "?" at the end of its name. ` +
        `Add them to the file and change nothing else of it. This is kept, whatever else of what you make here is; and the program is held to it from its first run.\n` +
        `The project is made with these arguments, and is validated by a run of it with them: ${JSON.stringify(meta.input.args ?? {})}. An argument a run need not be given is written as one that may be absent.`
      : "") +
    (making ? "" :
      `\n\nOriginal prompt: ${meta.input.prompt}` +
      `\n\nCurrent program.ts:\n${program}` +
      (Object.keys(state).length > 0 ? `\n\nCurrent state:\n${JSON.stringify(state, null, 2)}` : ""));

  const buildAsk = (extraFeedback?: string): string =>
    making
      ? `${prompt}${extraFeedback ?? ""}\n\nOutput ONLY the TypeScript program. No markdown fences. No explanation.` +
        (toolFreeDirect ? "" : ` (Or the one line that begins "${IN_THE_FILE}", where the program is in program.ts as you left it.)`)
      : `${prompt}${extraFeedback ?? ""}\n\nOutput the complete updated program.ts. No partial patches. No markdown fences. No explanation.` +
        (toolFreeDirect ? "" : ` (Or the one line that begins "${IN_THE_FILE}", where the change is made in program.ts as you left it.)`);

  const askOnce = (promptText: string) =>
    agent.instruct(promptText, {
      system,
      ...(toolFreeDirect ? { tools: [] } : { workspace: true }),
      ...(meta.provider && meta.model && { model: `${meta.provider}/${meta.model}` }),
    });

  const reply = await askOnce(buildAsk()).catch((err: Error) => ctx.fail(err.message));

  // Its answer is the program — out of its fences, where it came in some — or says that there is none; or that
  // the program is in program.ts, which is then read as it was left.
  if (reply.trimStart().startsWith(NO_PROGRAM)) {
    await ctx.done({ unwritable: reply.trimStart().slice(NO_PROGRAM.length).trim() });
  } else if (!toolFreeDirect && reply.trimStart().startsWith(IN_THE_FILE)) {
    let left: string | undefined;
    try { left = await workspace.read("program.ts"); } catch { /* (None is there.) */ }
    if (left === undefined || left.trim() === "") await ctx.fail("The model said that the program is in program.ts, and there is none there.");
    else if (left === program) await ctx.fail("The model said that the change is made in program.ts, and that file is as it was.");
    else await ctx.done({ program: left });
  } else {
    let written = stripCodeFences(reply);
    if (written === "") {
      await ctx.fail("The model answered with no program.");
    } else {
      const canPreflight = proposes.length === 0 && meta.checkWith === undefined && meta.input?.args !== undefined;
      if ((hasSiblings || tightTokenBudget) && canPreflight && (!program || written !== program)) {
        const preErr = await runZeroCallPreflight(written);
        if (preErr !== undefined) {
          const u1 = await ctx.usage();
          const canRetry = (u1.remaining.calls === undefined || u1.remaining.calls >= 1) &&
            (u1.remaining.tokens === undefined || u1.remaining.tokens >= 6_500);
          if (canRetry) {
            const feedback = `\n\nPreflight validation on your first draft failed:\nDraft:\n${clip(written, 4_000)}\nPreflight failure:\n${preErr}\nFix all import/contract/runtime issues without hardcoding default inputs.`;
            const retryReply = await askOnce(buildAsk(feedback)).catch(() => "");
            if (retryReply && !retryReply.trimStart().startsWith(NO_PROGRAM)) {
              const nextWritten = !toolFreeDirect && retryReply.trimStart().startsWith(IN_THE_FILE)
                ? await workspace.read("program.ts").catch(() => "")
                : stripCodeFences(retryReply);
              if (nextWritten.trim() !== "" && (!program || nextWritten !== program)) {
                written = nextWritten;
              }
            }
          }
        }
      }
      await ctx.done({ program: written });
    }
  }
}
