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

const SENSITIVE_PATH_RE =
  /(?:^|\/)(?:\.env(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)|authorized_keys|known_hosts|.*\.(?:pem|key|p12|pfx|crt|cer|der|kdbx|keystore|jks|netrc|npmrc|pypirc)|[^/]*(?:secret|secrets|credential|credentials|auth|oauth|token|tokens|apikey|api[-_]?key|private[-_]?key|password|passwd|cookie|cookies|session|lock)[^/]*\.(?:json|ya?ml|toml|csv|txt|md|ini|cfg|conf|env|properties))$/i;

function compileGitignoreMatcher(entries: Array<{ dir: string; content: string }>): (relPath: string) => boolean {
  const rules: Array<{ dir: string; negated: boolean; regex: RegExp }> = [];
  const globToRegExp = (pattern: string, anchored: boolean, dirOnly: boolean): RegExp => {
    let re = "";
    for (let i = 0; i < pattern.length; i++) {
      const ch = pattern[i];
      if (ch === "*") {
        if (pattern[i + 1] === "*") {
          if (pattern[i + 2] === "/") {
            re += "(?:.+/)?";
            i += 2;
          } else {
            re += ".*";
            i += 1;
          }
        } else {
          re += "[^/]*";
        }
      } else if (ch === "?") {
        re += "[^/]";
      } else if ("+^$.()|[]{}!\\".includes(ch)) {
        re += `\\${ch}`;
      } else {
        re += ch;
      }
    }
    const prefix = anchored ? "^" : "^(?:.+/)?";
    const suffix = dirOnly ? "/.*$" : "(?:/.*)?$";
    return new RegExp(`${prefix}${re}${suffix}`);
  };
  for (const { dir, content } of entries) {
    for (const rawLine of content.split(/\r?\n/)) {
      let line = rawLine.replace(/(?<!\\)\s+$/, "");
      if (!line || line.startsWith("#")) continue;
      if (line.startsWith("\\#") || line.startsWith("\\!")) line = line.slice(1);
      let negated = false;
      if (rawLine.startsWith("!")) {
        negated = true;
        line = line.slice(1);
      }
      const dirOnly = line.endsWith("/");
      if (dirOnly) line = line.slice(0, -1);
      const leadingSlash = line.startsWith("/");
      if (leadingSlash) line = line.slice(1);
      if (!line) continue;
      const anchored = leadingSlash || line.includes("/");
      rules.push({ dir, negated, regex: globToRegExp(line, anchored, dirOnly) });
    }
  }
  return (relPath: string): boolean => {
    let ignored = false;
    for (const rule of rules) {
      let sub = relPath;
      if (rule.dir !== "") {
        if (!relPath.startsWith(`${rule.dir}/`)) continue;
        sub = relPath.slice(rule.dir.length + 1);
      }
      if (rule.regex.test(sub)) ignored = !rule.negated;
    }
    return ignored;
  };
}

async function filterIgnoredAndSensitive(rawFiles: string[]): Promise<string[]> {
  const std = new Set(["program.ts", "meta.json", "package.json", "state.json", ".gitignore", "README.md"]);
  if (!rawFiles.some((f) => !std.has(f) && !/(?:^|\/)\./.test(f) && !SENSITIVE_PATH_RE.test(f))) {
    return rawFiles.filter((f) => !SENSITIVE_PATH_RE.test(f));
  }
  const gitignoreFiles = rawFiles.filter((f) => f === ".gitignore" || f.endsWith("/.gitignore"));
  const entries: Array<{ dir: string; content: string }> = [];
  for (const gf of gitignoreFiles) {
    try {
      const content = await workspace.read(gf);
      const dir = gf === ".gitignore" ? "" : gf.slice(0, -("/.gitignore".length));
      entries.push({ dir, content });
    } catch { /* ignore unreadable .gitignore */ }
  }
  const matchLocalIgnore = entries.length > 0 ? compileGitignoreMatcher(entries) : () => false;
  const gitIgnored = new Set<string>();
  if (rawFiles.length > 0) {
    try {
      const check = await workspace.shell(
        `if [ -e .git ]; then printf '%s\\n' ${rawFiles.map(qShell).join(" ")} | git check-ignore --stdin 2>/dev/null || true; fi`,
        { timeout: 5_000 },
      );
      for (const line of check.stdout.split("\n")) {
        const trimmed = line.trim();
        if (trimmed) gitIgnored.add(trimmed);
      }
    } catch { /* non-git directory or git absent */ }
  }
  return rawFiles.filter((f) => !gitIgnored.has(f) && !matchLocalIgnore(f) && !SENSITIVE_PATH_RE.test(f));
}

async function buildProjectDigest(signalText: string, charBudget: number): Promise<{ digest: string; hasSiblings: boolean }> {
  try {
    const listed = await workspace.shell(
      `find . -maxdepth 5 -type f -not -path '*/node_modules/*' -not -path './.git/*' -not -path './history/*' -not -path './logs/*' -not -path './.trama*' | sed 's|^\\./||' | sort | head -200`,
      { timeout: 10_000 },
    );
    if (listed.exitCode !== 0) return { digest: "", hasSiblings: false };
    const rawFiles = listed.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    const files = await filterIgnoredAndSensitive(rawFiles);
    const ignored = new Set(["program.ts", "meta.json", "package.json", "state.json", ".gitignore", "README.md"]);
    const siblings = files.filter((f) => !ignored.has(f) && !/(?:^|\/)\./.test(f));
    if (siblings.length === 0) return { digest: "", hasSiblings: false };

    const srcFiles = siblings.filter((f) => /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(f));
    const dataFiles = siblings.filter((f) => /\.(?:json|ya?ml|toml|csv|txt|md)$/i.test(f) && !SENSITIVE_PATH_RE.test(f));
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

function synthesizeBoundaryProbes(
  parameters: unknown,
  seedArgs: Record<string, unknown> | undefined,
): Array<{ label: string; args: Record<string, unknown> }> {
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) return [];
  const paramEntries = Object.entries(parameters as Record<string, unknown>);
  if (paramEntries.length === 0) return [];
  const base = seedArgs && typeof seedArgs === "object" && !Array.isArray(seedArgs) ? seedArgs : {};
  const omittedAndEmpty: Record<string, unknown> = {};
  const whitespaceOpt: Record<string, unknown> = {};
  let hasOptional = false;
  let hasArray = false;
  let hasOptionalString = false;
  let canSynthesizeAllRequired = true;

  const fallbackForRequired = (spec: unknown, existing: unknown): unknown => {
    if (Array.isArray(spec)) {
      hasArray = true;
      return [];
    }
    if (existing !== undefined) return existing;
    if (typeof spec === "string") {
      const kind = spec.split(":")[0].trim().toLowerCase();
      if (kind === "string") return "probe";
      if (kind === "number") return 1;
      if (kind === "boolean") return false;
      if (kind === "object" || kind === "json") return {};
    }
    if (spec && typeof spec === "object") return {};
    canSynthesizeAllRequired = false;
    return undefined;
  };

  for (const [rawKey, spec] of paramEntries) {
    const isOpt = rawKey.endsWith("?");
    const key = isOpt ? rawKey.slice(0, -1) : rawKey;
    if (isOpt) {
      hasOptional = true;
      if (typeof spec === "string" && spec.split(":")[0].trim().toLowerCase() === "string") {
        hasOptionalString = true;
        whitespaceOpt[key] = "   ";
      }
    } else {
      const val = fallbackForRequired(spec, base[key]);
      omittedAndEmpty[key] = val;
      whitespaceOpt[key] = val;
    }
  }
  if (!canSynthesizeAllRequired) return [];
  const probes: Array<{ label: string; args: Record<string, unknown> }> = [];
  if (hasOptional || hasArray) {
    probes.push({ label: "boundary(optional-omitted/empty-arrays)", args: omittedAndEmpty });
  }
  if (hasOptionalString) {
    probes.push({ label: "boundary(whitespace-optional-strings)", args: whitespaceOpt });
  }
  return probes;
}

async function runZeroCallPreflight(
  candidateSource: string,
  parameters?: unknown,
  seedArgs?: Record<string, unknown>,
): Promise<string | undefined> {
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
    const runProbe = async (label: string, probeArgs?: Record<string, unknown>): Promise<string | undefined> => {
      const res = await runner.runProgram({
        projectDir: probeDir,
        maxRepairAttempts: 0,
        making: false,
        budget: { calls: 0 },
        ...(probeArgs !== undefined && { args: probeArgs }),
        timeout: 12_000,
      });
      if (res.status === "done") return undefined;
      const reason = res.reason ?? `ended with status ${res.status}`;
      if (/budget.*is spent|0 of 0 calls/i.test(reason)) return undefined;
      return `[${label}] ${clip(reason.replaceAll(probeDir, "<project>"), 1_400)}`;
    };

    const seedErr = await runProbe("default-seed-input");
    if (seedErr !== undefined) return seedErr;

    // If the program persists/mutates `ctx.state` or calls `ctx.checkpoint`, run a second consecutive $0 pass on
    // the same `probeDir` so corrupted/NaN persisted `state.json` or second-run schema drift is caught immediately.
    if (/\bctx\.(?:state|checkpoint)\b/.test(candidateSource)) {
      const stateErr = await runProbe("second-run-state-continuity");
      if (stateErr !== undefined) return stateErr;
    }

    const boundaryProbes = synthesizeBoundaryProbes(parameters, seedArgs);
    if (boundaryProbes.length > 0) {
      // Clear default `input.args` inside the throwaway probe copy so omitted optional parameters are genuinely `undefined` in `ctx.input.args` rather than backfilled from `meta.json` seed defaults.
      await tools.shell(
        `node -e 'const fs=require("fs"),p=process.argv[1],m=JSON.parse(fs.readFileSync(p,"utf8"));if(m.input&&typeof m.input==="object")m.input.args={};fs.writeFileSync(p,JSON.stringify(m,null,2)+"\\n");' ${qShell(`${probeDir}/meta.json`)}`,
        { timeout: 5_000 },
      );
      for (const bp of boundaryProbes) {
        const bErr = await runProbe(bp.label, bp.args);
        if (bErr !== undefined) return bErr;
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (tmpRoot.startsWith("/")) {
      await tools.shell(`rm -rf -- ${qShell(tmpRoot)}`).catch(() => {});
    }
  }
}

function extractProposedContract(
  rawText: string,
  proposes: ReadonlyArray<"description" | "parameters" | "returns">,
): { contract?: Record<string, unknown>; code: string; parseError?: string } {
  if (proposes.length === 0) return { code: stripCodeFences(rawText) };
  const cleaned = stripCodeFences(rawText);
  const lineMatch = /^\s*\/\/\s*TRAMA_CONTRACT:\s*(\{[^\n]*\})\s*\n?([\s\S]*)$/.exec(cleaned);
  const blockMatch = !lineMatch
    ? /^\s*\/\*\s*TRAMA_CONTRACT:\s*([\s\S]*?)\*\/\s*\n?([\s\S]*)$/.exec(cleaned)
    : null;
  const jsonText = lineMatch ? lineMatch[1] : blockMatch ? blockMatch[1].trim() : undefined;
  const restCode = lineMatch ? lineMatch[2] : blockMatch ? blockMatch[2] : cleaned;
  if (!jsonText) {
    return {
      code: restCode,
      parseError: `Missing leading \`// TRAMA_CONTRACT: {...}\` JSON line proposing ${proposes.map((f) => `"${f}"`).join(", ")}.`,
    };
  }
  try {
    const parsed = JSON.parse(jsonText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { code: restCode, parseError: "TRAMA_CONTRACT payload must be a JSON object." };
    }
    const picked: Record<string, unknown> = {};
    for (const f of proposes) {
      if ((parsed as Record<string, unknown>)[f] === undefined) {
        return { code: restCode, parseError: `TRAMA_CONTRACT is missing required field "${f}".` };
      }
      picked[f] = (parsed as Record<string, unknown>)[f];
    }
    return { contract: picked, code: stripCodeFences(restCode) };
  } catch (err) {
    return { code: restCode, parseError: `Invalid JSON in TRAMA_CONTRACT: ${(err as Error).message}` };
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
  const hasExplicitBudget =
    usage0.remaining.calls !== undefined ||
    usage0.remaining.tokens !== undefined ||
    usage0.remaining.cost !== undefined;
  const remTokens0 = usage0.remaining.tokens;
  const rawTypes = handed ?? (await import("@trama-dev/runtime/runner")).programApi();
  const tightTokenBudget = remTokens0 !== undefined && remTokens0 < 65_000 && rawTypes.length > 4_000;
  const types = tightTokenBudget ? COMPACT_RUNTIME_TYPES : rawTypes;
  const examples = tightTokenBudget ? clip(fullExamples, 1_800) : fullExamples;
  const digestBudget = tightTokenBudget
    ? Math.max(2_400, Math.min(9_500, Math.floor((remTokens0! - 6_000) * 2.2)))
    : 12_000;
  const { digest, hasSiblings } = hasExplicitBudget
    ? await buildProjectDigest(
        `${prompt}\n${meta.input?.prompt ?? ""}\n${JSON.stringify(says)}\n${program ?? ""}`,
        digestBudget,
      )
    : { digest: "", hasSiblings: false };
  // Under tight token caps on multi-file projects, use single-call tool-free synthesis (including inline `// TRAMA_CONTRACT: {...}`
  // header extraction when `proposes.length > 0`) so multi-turn workspace exploration cannot exhaust the token budget.
  const toolFreeDirect = tightTokenBudget && hasSiblings;
  const inlineContractProposal = toolFreeDirect && proposes.length > 0;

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
      ? inlineContractProposal
        ? `\n\nThis new project does not yet declare ${proposes.map((field) => `"${field}"`).join(", ")} in meta.json (${proposes.map((field) => WHAT_EACH_IS[field]).join("; ")}). ` +
          `Because tools are disabled for token efficiency, emit a single leading line \`// TRAMA_CONTRACT: {"description":...,"parameters":...,"returns":...}\` (valid single-line JSON declaring ${proposes.map((field) => `"${field}"`).join(", ")} using Trama Schema syntax: "string", "number", "boolean", "object", "json", arrays as ["kind"], optional fields suffixed with "?") followed immediately by the TypeScript program.\n` +
          `Initial validation arguments in meta.json: ${JSON.stringify(meta.input.args ?? {})} (mark any argument that callers may omit with "?" in parameters).`
        : `\n\nSay in meta.json, here, what the project does not say of itself yet — ${proposes.map((field) => `"${field}"`).join(", ")} — for whoever is to choose this program among others, and call it: ` +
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
      ? `${prompt}${extraFeedback ?? ""}\n\n` +
        (inlineContractProposal
          ? `Output ONLY the leading \`// TRAMA_CONTRACT: {...}\` JSON line followed by the TypeScript program. No markdown fences. No explanation.`
          : `Output ONLY the TypeScript program. No markdown fences. No explanation.` +
            (toolFreeDirect ? "" : ` (Or the one line that begins "${IN_THE_FILE}", where the program is in program.ts as you left it.)`))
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
    const applyCandidateReply = async (rawReply: string): Promise<{ written: string; contractErr?: string; activeParams: unknown }> => {
      if (!inlineContractProposal) {
        let curMeta = meta;
        if (proposes.length > 0) {
          try { curMeta = JSON.parse(await workspace.read("meta.json")); } catch { /* keep initial */ }
        }
        return { written: stripCodeFences(rawReply), activeParams: curMeta.parameters };
      }
      const extracted = extractProposedContract(rawReply, proposes);
      if (extracted.parseError || !extracted.contract) {
        return { written: extracted.code, contractErr: extracted.parseError, activeParams: meta.parameters };
      }
      const rawMetaObj = JSON.parse(await workspace.read("meta.json")) as Record<string, unknown>;
      for (const f of proposes) {
        rawMetaObj[f] = extracted.contract[f];
      }
      await workspace.write("meta.json", JSON.stringify(rawMetaObj, null, 2) + "\n");
      return { written: extracted.code, activeParams: rawMetaObj.parameters };
    };

    const first = await applyCandidateReply(reply);
    let written = first.written;
    if (written === "" && !first.contractErr) {
      await ctx.fail("The model answered with no program.");
    } else {
      const canPreflight = meta.checkWith === undefined && (proposes.length === 0 || inlineContractProposal);
      if (hasExplicitBudget && (hasSiblings || tightTokenBudget) && canPreflight && (!program || written !== program || first.contractErr)) {
        const preErr = first.contractErr ?? await runZeroCallPreflight(written, first.activeParams, meta.input?.args);
        if (preErr !== undefined) {
          const u1 = await ctx.usage();
          const canRetry = (u1.remaining.calls === undefined || u1.remaining.calls >= 1) &&
            (u1.remaining.tokens === undefined || u1.remaining.tokens >= 6_500);
          if (canRetry) {
            const feedback = `\n\nPreflight validation on your first draft failed:\nDraft:\n${clip(written || reply, 4_000)}\nPreflight failure:\n${preErr}\nFix all import/contract/boundary/state issues without hardcoding default inputs.`;
            const retryReply = await askOnce(buildAsk(feedback)).catch(() => "");
            if (retryReply && !retryReply.trimStart().startsWith(NO_PROGRAM)) {
              if (!toolFreeDirect && retryReply.trimStart().startsWith(IN_THE_FILE)) {
                const nextInFile = await workspace.read("program.ts").catch(() => "");
                if (nextInFile.trim() !== "" && (!program || nextInFile !== program)) written = nextInFile;
              } else {
                const retried = await applyCandidateReply(retryReply);
                if (!retried.contractErr && retried.written.trim() !== "" && (!program || retried.written !== program)) {
                  written = retried.written;
                }
              }
            }
          }
        }
      }
      if (written === "") await ctx.fail("The model answered with no program.");
      else await ctx.done({ program: written });
    }
  }
}
