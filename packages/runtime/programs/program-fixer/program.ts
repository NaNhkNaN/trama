// A fixer of programs, by asking the runtime's own agent — and a program itself.
//
// Where a run's program fails, trama asks a project for a fix: the one the run
// or the configuration names (`repairWith`), and where nobody is named, this
// one. It comes with the runtime and is put among the user's projects the
// first time it is wanted; from then on it is theirs, to be read and changed.
// The runtime has no words of its own to a model for a fix: they are these.
//
// What it is handed, by the runner: `program` (the one that failed, whole),
// `error` (how it failed), `journal` (the path of the failed run's record),
// `kept` (whether what is changed beside the program is kept, with a fix
// that then works), `types` (the API a program has) — and its workspace,
// which is a copy of the failing project: the agent works there.
// What it answers with: `{ program }`, the whole of the fixed program — or
// `{ unfixable }`, why there is no fix.
//
// The fixed program is what the agent answers with — or program.ts in the
// copy as the agent left it, where its answer says so ("IN THE FILE:").
//
// Everything here is the policy of a fix, and is this program's to change:
// what the agent is told, how local sibling modules and contracts are digested
// before asking, how token caps adapt between full runtime typings and a
// compact cheat-sheet (`ctx.usage()`), and $0 preflight verification before
// handing a candidate back.
import { ctx, agent, tools, workspace, stripCodeFences } from "@trama-dev/runtime";

const { program, error, journal, kept, types: handed } = ctx.input.args as {
  program?: string;
  error?: string;
  journal?: string;
  kept?: boolean;
  types?: string;
};

/** How an answer begins that says there is no fix. */
const NO_FIX = "NO FIX:";
/** How an answer begins that says the fixed program is program.ts, where the agent worked, as it left it — and is itself no program. */
const IN_THE_FILE = "IN THE FILE:";

const COMPACT_RUNTIME_TYPES = [
  `import { ctx, agent, tools, workspace, stripCodeFences } from "@trama-dev/runtime";`,
  `- ctx.input.args: Record<string, unknown>; ctx.input.prompt: string; ctx.state: Record<string, unknown>`,
  `- await ctx.done(result?: Record<string, unknown>): ends the run cleanly matching meta.json "returns" (call once).`,
  `- await ctx.fail(reason: string): ends the run as a foreseen failure; await ctx.usage(): { limit, used, remaining }.`,
  `- tools.read(path), tools.write(path, text), tools.list(path?), tools.shell(cmd, { timeout? }): read/run inside the project's own directory (use tools.read for project data/files like "data/..." or relative fs/import.meta.url).`,
  `- workspace.read/write/list/shell: access a separate caller-supplied --workspace directory (throws if no workspace was supplied).`,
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

async function buildSiblingDigest(brokenProgram: string, errText: string, charBudget: number): Promise<{ digest: string; hasSiblings: boolean; canPreflight: boolean }> {
  try {
    const listed = await workspace.shell(
      `find . -maxdepth 5 -type f -not -path '*/node_modules/*' -not -path './.git/*' -not -path './history/*' -not -path './logs/*' -not -path './.trama*' | sed 's|^\\./||' | sort | head -200`,
      { timeout: 10_000 },
    );
    if (listed.exitCode !== 0) return { digest: "", hasSiblings: false, canPreflight: false };
    const rawFiles = listed.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    const files = await filterIgnoredAndSensitive(rawFiles);
    const ignored = new Set(["program.ts", "meta.json", "package.json", "state.json", ".gitignore", "README.md"]);
    const siblings = files.filter((f) => !ignored.has(f) && !/(?:^|\/)\./.test(f));
    let canPreflight = false;
    let contractLine = "";
    try {
      const metaObj = JSON.parse(await workspace.read("meta.json")) as {
        description?: unknown;
        parameters?: unknown;
        returns?: unknown;
        checkWith?: unknown;
        input?: { prompt?: unknown; args?: Record<string, unknown> };
      };
      canPreflight = Boolean(metaObj?.input?.args !== undefined && metaObj.checkWith === undefined);
      contractLine = `CONTRACT (meta.json): description=${JSON.stringify(metaObj.description ?? "")} parameters=${JSON.stringify(metaObj.parameters ?? null)} returns=${JSON.stringify(metaObj.returns ?? null)} defaultArgs=${JSON.stringify(metaObj.input?.args ?? {})}`;
    } catch { /* unreadable meta */ }

    if (siblings.length === 0) {
      return { digest: contractLine, hasSiblings: false, canPreflight };
    }

    const srcFiles = siblings.filter((f) => /\.(?:[cm]?[jt]s|[jt]sx)$/i.test(f));
    const dataFiles = siblings.filter((f) => /\.(?:json|ya?ml|toml|csv|txt|md)$/i.test(f) && !SENSITIVE_PATH_RE.test(f));
    const signalText = `${brokenProgram}\n${errText}`;
    const usedIds = new Set<string>();
    for (const m of signalText.matchAll(/\b([A-Za-z_$][\w$]{2,})\b/g)) {
      if (!["import", "from", "const", "await", "async", "return", "throw", "Error", "Promise", "Record", "string", "number", "boolean", "object"].includes(m[1])) {
        usedIds.add(m[1]);
      }
    }

    const srcTexts = new Map<string, string>();
    for (const f of srcFiles.slice(0, 60)) {
      try {
        const t = await workspace.read(f);
        if (t.length <= 24_000) srcTexts.set(f, t);
      } catch { /* skip */ }
    }

    const fullModules: Array<{ path: string; score: number; text: string }> = [];
    const exportSummaries: string[] = [];
    for (const [f, text] of srcTexts) {
      const exportLines = text
        .split("\n")
        .filter((l) => /^\s*export\b/.test(l) && !/^\s*export\s+\*/.test(l))
        .map((l) => clip(l.trim(), 150));
      const starCount = text.split("\n").filter((l) => /^\s*export\s+\*/.test(l)).length;
      let hitScore = 0;
      for (const id of usedIds) {
        if (exportLines.some((l) => l.includes(id))) hitScore += 6;
        else if (text.includes(id)) hitScore += 1;
      }
      const stem = f.replace(/\.[a-z]+$/i, "");
      const leaf = stem.split("/").pop() ?? "";
      if (leaf !== "index" && (signalText.includes(stem) || signalText.includes(leaf))) hitScore += 8;
      if (hitScore >= 5 && exportLines.length > 0 && text.length <= 3_200) {
        fullModules.push({ path: f, score: hitScore, text });
      } else if (exportLines.length > 0 || starCount > 0) {
        exportSummaries.push(`${f}: ${exportLines.slice(0, 6).join(" | ")}${starCount > 0 ? ` (+${starCount} re-exports)` : ""}`);
      }
    }
    fullModules.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

    const parts: string[] = [`FILES (${files.length}): ${files.join(", ")}`];
    if (contractLine) parts.push(contractLine);
    let usedChars = parts.join("\n\n").length;

    const chosenFull: string[] = [];
    const inlinedPaths = new Set<string>();
    for (const item of fullModules) {
      const block = `--- ${item.path} ---\n${item.text}`;
      if (chosenFull.length < 8 && usedChars + block.length + 80 <= charBudget * 0.68) {
        chosenFull.push(block);
        inlinedPaths.add(item.path);
        usedChars += block.length + 2;
      } else {
        const fallbackExports = item.text
          .split("\n")
          .filter((l) => /^\s*export\b/.test(l))
          .map((l) => clip(l.trim(), 150))
          .slice(0, 6);
        if (fallbackExports.length > 0) exportSummaries.unshift(`${item.path}: ${fallbackExports.join(" | ")}`);
      }
    }
    if (chosenFull.length > 0) {
      parts.push(`REFERENCED MODULE DEFINITIONS:\n${chosenFull.join("\n\n")}`);
    }
    if (exportSummaries.length > 0) {
      const rem = Math.max(800, charBudget - usedChars - 1_400);
      parts.push(`MODULE EXPORTS:\n${clip(exportSummaries.filter((s) => !inlinedPaths.has(s.split(":")[0])).join("\n"), rem)}`);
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
    return { digest: clip(parts.join("\n\n"), charBudget), hasSiblings: true, canPreflight };
  } catch {
    return { digest: "", hasSiblings: false, canPreflight: false };
  }
}

function synthesizeFixerBoundaryProbes(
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

async function runZeroCallPreflight(candidateSource: string): Promise<string | undefined> {
  let tmpRoot = "";
  try {
    let metaParams: unknown;
    let metaSeedArgs: Record<string, unknown> | undefined;
    try {
      const parsedMeta = JSON.parse(await workspace.read("meta.json")) as {
        parameters?: unknown;
        input?: { args?: Record<string, unknown> };
      };
      metaParams = parsedMeta.parameters;
      metaSeedArgs = parsedMeta.input?.args;
    } catch { /* ignore */ }
    const wsPath = (await workspace.shell("pwd -P", { timeout: 5_000 })).stdout.trim();
    if (!wsPath.startsWith("/")) return undefined;
    tmpRoot = (await tools.shell("mktemp -d /tmp/trama-fixer-pre.XXXXXX", { timeout: 5_000 })).stdout.trim();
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

    if (/\bctx\.(?:state|checkpoint)\b/.test(candidateSource)) {
      const stateErr = await runProbe("second-run-state-continuity");
      if (stateErr !== undefined) return stateErr;
    }

    const boundaryProbes = synthesizeFixerBoundaryProbes(metaParams, metaSeedArgs);
    if (boundaryProbes.length > 0) {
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

if (program === undefined || error === undefined) {
  // (Run by itself — as it is when a new version of it is validated — it has nothing to fix.)
  await ctx.done({ nothing: "to fix: it was not handed a program that failed, and what it failed with" });
} else {
  const usage0 = await ctx.usage();
  const hasExplicitBudget =
    usage0.remaining.calls !== undefined ||
    usage0.remaining.tokens !== undefined ||
    usage0.remaining.cost !== undefined;
  const remTokens0 = usage0.remaining.tokens;
  const rawTypes = handed ?? (await import("@trama-dev/runtime/runner")).programApi();
  // Switch to compact cheat-sheet + single-turn tool-free repair only when a tight token budget (< 65k tokens)
  // would otherwise be exhausted by embedding ~20k tokens of full runtime typings and a multi-turn workspace session.
  const tightTokenBudget = remTokens0 !== undefined && remTokens0 < 65_000 && rawTypes.length > 4_000;
  const types = tightTokenBudget ? COMPACT_RUNTIME_TYPES : rawTypes;
  const digestBudget = tightTokenBudget
    ? Math.max(2_400, Math.min(9_500, Math.floor((remTokens0! - 5_500) * 2.2)))
    : 12_000;
  const { digest, hasSiblings, canPreflight } = hasExplicitBudget
    ? await buildSiblingDigest(program, error, digestBudget)
    : { digest: "", hasSiblings: false, canPreflight: false };
  const includeDigest = tightTokenBudget ? digest !== "" : hasSiblings;
  const toolFreeDirect = tightTokenBudget && includeDigest;

  const contractGuidance = includeDigest
    ? `\nProject contract & local files (verify all imported module names, barrel re-exports, required helper arguments/config files, and exact meta.json "returns" shape across varied/empty/invalid inputs without hardcoding sample outputs):\n${digest}\n`
    : "";

  const buildAsk = (extraFeedback?: string): string =>
    `Fix this program so it runs.\n\n` +
    `You are working in a copy of the project's directory, where the program is program.ts. ` +
    (kept
      ? `If what is wrong is in the project and not in the program — a package that is not installed, a file the program needs that is missing or wrong — put it right here: ` +
        `what you change in this directory is kept, with the program you answer with, if that program then runs. If it does not, none of it is.\n`
      : `Nothing you change in this directory is kept: the program you answer with is all that is taken from you.\n`) +
    (journal ? `The record of the run that failed — each call the program made, and what came back — is at ${journal}, a line of JSON for each.\n` : "") +
    `If the program cannot be made to run without having it say what is not so, or leave out what it is there to do — a check taken out, a failure handed back as if it were a result — then there is no fix, and you are not to hand over such a program: answer instead with one line that begins "${NO_FIX}" and says why.\n` +
    contractGuidance +
    `\nRuntime types:\n${types}\n\n` +
    `Broken program:\n${clip(program, tightTokenBudget ? 8_000 : 120_000)}\n\n` +
    `Error:\n${clip(error, tightTokenBudget ? 2_400 : 40_000)}` +
    (extraFeedback ?? "") +
    `\n\nOutput ONLY the fixed program${kept ? ": the whole of it, also where it is the project that needed fixing" : ""}. No explanation.` +
    (toolFreeDirect
      ? ""
      : ` (Or, where you fixed program.ts where it is, one line that begins "${IN_THE_FILE}" and says what was wrong: the fixed program is then that file as you left it.)`);

  // By the model the failing project is made with, where it says one.
  let model: string | undefined;
  try {
    const meta = JSON.parse(await workspace.read("meta.json")) as { provider?: string; model?: string };
    if (meta.provider && meta.model) model = `${meta.provider}/${meta.model}`;
  } catch { /* (It says none that can be read: the model is this project's own.) */ }

  const askOnce = (promptText: string) =>
    agent.instruct(promptText, {
      system: "You are a TypeScript repair tool.",
      ...(toolFreeDirect ? { tools: [] } : { workspace: true }),
      ...(model !== undefined && { model }),
    });

  let answer = await askOnce(buildAsk()).catch((err: Error) => ctx.fail(err.message));

  if (answer.trimStart().startsWith(NO_FIX)) {
    await ctx.done({ unfixable: answer.trimStart().slice(NO_FIX.length).trim() });
  } else if (!toolFreeDirect && answer.trimStart().startsWith(IN_THE_FILE)) {
    await ctx.done({ program: await workspace.read("program.ts") });
  } else {
    let candidate = stripCodeFences(answer);
    // On multi-file or token-capped repairs, run a $0 model-free preflight on default inputs;
    // if it catches a remaining import/signature/contract error and budget allows one retry, mend it before returning.
    if (hasExplicitBudget && (hasSiblings || tightTokenBudget) && canPreflight && candidate.trim() !== "" && candidate !== program) {
      const preErr = await runZeroCallPreflight(candidate);
      if (preErr !== undefined) {
        const u1 = await ctx.usage();
        const canRetry = (u1.remaining.calls === undefined || u1.remaining.calls >= 1) &&
          (u1.remaining.tokens === undefined || u1.remaining.tokens >= 6_500);
        if (canRetry) {
          const feedback = `\n\nPreflight check on your first repair draft failed:\nDraft:\n${clip(candidate, 4_000)}\nPreflight failure:\n${preErr}\nFix the root cause without hardcoding default inputs.`;
          const retryAns = await askOnce(buildAsk(feedback)).catch(() => "");
          if (retryAns && !retryAns.trimStart().startsWith(NO_FIX)) {
            const nextCand = !toolFreeDirect && retryAns.trimStart().startsWith(IN_THE_FILE)
              ? await workspace.read("program.ts").catch(() => "")
              : stripCodeFences(retryAns);
            if (nextCand.trim() !== "") candidate = nextCand;
          }
        }
      }
    }
    await ctx.done({ program: candidate });
  }
}
