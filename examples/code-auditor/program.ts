// code-auditor — an independent, clean-context Cross-Module Invariant & Adversarial Probe Auditor.
//
// Run in the workspace a worker has changed (via coding-harness `auditWith`, `run_program`, or `trama run --workspace`),
// it inspects the codebase without the worker's prior conversation bias, runs read-only adversarial probes against
// cross-module contracts, state-machine invariants, boundaries, and complexity guarantees, and restores any file a
// probe accidentally touched.
//
// It uses `ctx.usage()` to check effective remaining calls/tokens across its own budget and any parent reserve so its
// final allowed model call always submits a structured `verdict` rather than failing mid-audit.
import { ctx, agent, workspace, heldTo } from "@trama-dev/runtime";
import type { AgentTool, ModelMessage, ShellResult, ToolCallPart } from "@trama-dev/runtime";

const args = ctx.input.args as {
  focus?: string;
  model?: string;
  maxChars?: number | string;
  dryRun?: boolean | string;
};
const DRY = args.dryRun === true || args.dryRun === "true";

let hasWorkspace = true;
if (!DRY) {
  try {
    await workspace.shell("true");
  } catch {
    hasWorkspace = false;
  }
}

if (DRY || !hasWorkspace) {
  await ctx.done({ approved: true, findings: [], probesRun: 0 });
} else {
  await audit();
}

async function audit(): Promise<void> {
  const MODEL = typeof args.model === "string" && args.model !== "" ? { model: args.model } : {};
  const focus = typeof args.focus === "string" && args.focus.trim() ? args.focus.trim() : "(no summary given: audit the whole codebase)";
  const preloadCap = args.maxChars !== undefined && Number.isFinite(Number(args.maxChars))
    ? Math.max(0, Math.floor(Number(args.maxChars)))
    : 64_000;
  const TURNS = 10, MOST = 14_000;
  const sh = (command: string, timeout = 60_000): Promise<ShellResult> => workspace.shell(command, { timeout });
  const cut = (text: string, most = MOST) =>
    text.length > most ? `${text.slice(0, most)}\n[… ${text.length - most} characters more: ask for less]` : text;
  const quoted = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

  // Lazily snapshot workspace immediately before the first `probe_shell` command so read-only / 0-probe audits never overwrite concurrent external edits.
  const FIND = `find . -type f -not -path '*/node_modules/*' -not -path '*/.git/*'`;
  const sumsNow = async () => (await sh(`${FIND} -exec cksum {} + | sort -k3`, 300_000)).stdout;
  let snap: string | undefined;
  let before = "";
  let beforePaths = new Set<string>();
  let probeInFlight = false;

  async function ensureSnapshot(): Promise<void> {
    if (snap !== undefined) return;
    snap = (await sh("mktemp -d /tmp/auditor-snap-XXXXXX")).stdout.trim();
    await sh(`tar --exclude=node_modules --exclude=.git -cf ${quoted(`${snap}/ws.tar`)} . 2>/dev/null; true`, 300_000);
    before = await sumsNow();
    beforePaths = new Set(before.split("\n").filter(Boolean).map((line) => line.split(" ").slice(2).join(" ")));
  }

  async function restore(): Promise<string | undefined> {
    if (snap === undefined) return undefined;
    const now = await sumsNow();
    if (now === before) return undefined;
    const nowPaths = now.split("\n").filter(Boolean).map((line) => line.split(" ").slice(2).join(" "));
    const made = nowPaths.filter((path) => !beforePaths.has(path));
    for (const path of made) await sh(`rm -f -- ${quoted(path)}`);
    await sh(`tar -xf ${quoted(`${snap}/ws.tar`)} 2>/dev/null; true`, 300_000);
    return `The workspace was changed by that command and has been restored${made.length ? ` (removed: ${made.slice(0, 20).join(", ")})` : ""}. You are read-only: write temporary probe scripts under /tmp only, and import workspace modules by absolute path.`;
  }

  const root = (await sh("pwd")).stdout.trim();
  const listing = (await sh(`${FIND} | sed 's|^\\./||' | sort | head -400`)).stdout;
  const status = (await sh("git status --short 2>/dev/null | head -60")).stdout;
  const diff = (await sh("git diff 2>/dev/null | head -c 36000")).stdout;
  const gitChanged = (await sh("git diff --name-only 2>/dev/null")).stdout.split("\n").filter(Boolean);
  // Also extract changed file paths mentioned in `focus` when the workspace is not a git repo.
  const focusChanged = (focus.match(/Files changed:\s*([^;\n]+)/)?.[1] ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && s !== "none");
  const changedSet = new Set([...gitChanged, ...focusChanged]);

  const docs = (await sh(`for f in $(ls ARCHITECTURE.md README.md docs/*.md 2>/dev/null | head -5); do echo "===== $f"; head -c 18000 "$f"; done`)).stdout;
  const allSrc = listing.split("\n").filter((path) => /^src\/.*\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/.test(path));
  // Prioritize changed modules first, then remaining modules, within `preloadCap` (skip upfront dump on huge repos when preloadCap is exceeded).
  const orderedSrc = [
    ...allSrc.filter((p) => changedSet.has(p)),
    ...allSrc.filter((p) => !changedSet.has(p)),
  ];
  let sources = "";
  let preloadedCount = 0;
  if (preloadCap > 0) {
    for (const path of orderedSrc) {
      let text = "";
      try {
        text = await workspace.read(path);
      } catch {
        continue;
      }
      const chunk = `\n===== ${path}${changedSet.has(path) ? " (CHANGED by worker)" : " (NOT changed by worker)"}\n${text.length > 14_000 ? `${text.slice(0, 14_000)}\n[… cut]` : text}`;
      if (sources.length + chunk.length > preloadCap) break;
      sources += chunk;
      preloadedCount += 1;
    }
    if (preloadedCount < orderedSrc.length) {
      sources += `\n\n[… ${orderedSrc.length - preloadedCount} of ${orderedSrc.length} src/ module(s) omitted from upfront preload to conserve context/tokens; use search and read to inspect callers, callees, and sibling modules selectively.]`;
    }
  } else if (orderedSrc.length > 0) {
    sources = `\n[Upfront src/ preload disabled (${orderedSrc.length} src/ modules); use search and read selectively.]`;
  }
  const testCmd = (await sh(`node -e 'try{const p=require("./package.json");console.log((p.scripts&&p.scripts.test)||"")}catch{}'`)).stdout.trim();

  const system = `You are an independent clean-context auditor of a change to a JavaScript/TypeScript codebase. A worker says it finished a task; your job is to catch real defects it missed — especially cross-module contract mismatches, deceptive symptom fixes that break callers or downstream state machines, multi-step state invariants, boundary errors, and asymptotic O(N^2) regressions. You are READ-ONLY: never modify workspace files. Test by probes: \`node --input-type=module -e '…'\` or scripts under /tmp importing modules from ${root}.

How to audit efficiently:
1. Inspect the architecture notes, changed modules, and interacting callers/callees/sibling modules (use search and read for any modules not preloaded below).
2. Check critical invariants: rollback/savepoint/snapshot/undo restoring ALL derived indexes, caches, queues, and counters; multi-step interleaved state transitions (20+ operations mixing commits, aborts, replays, expirations, re-entries); defensive copies; null/undefined/0/empty boundaries; ordering, idempotency, and partial-failure atomicity; security/encoding ordering; and algorithmic complexity under large N (e.g. N=10,000+) where naive rescans cause O(N^2) blowups.
3. Batch decisive probes into one \`probe_shell\` script with multiple assertions (and run \`npm test\`${testCmd ? `: ${testCmd}` : ""} if needed). Keep probes fast and focused.
4. Call \`verdict\`. Set \`approved: false\` ONLY when a concrete probe or test demonstrably fails, or the code demonstrably violates a documented/structural contract; each finding must cite the exact file & function, breaking input/sequence, observed vs expected behavior, and root-cause fix. Never report style, taste, or unverified speculation.`;

  const opening = `The worker's account of its change:\n${focus}\n\n[git status --short]\n${status || "(clean, or not a git repository)"}\n\n[git diff, cut]\n${cut(diff || "(none)", 24_000)}\n\n[The files (${allSrc.length} src/ modules)]\n${listing}\n\n[The docs]\n${cut(docs || "(none)", 20_000)}\n\n[Preloaded src/ modules (${preloadedCount}/${orderedSrc.length})]${sources || " (none)"}`;

  type Tool = Pick<AgentTool, "name" | "description" | "parameters"> & { run(given: any): Promise<string> | string };
  let probesRun = 0;
  let verdict: { approved: boolean; findings: string[] } | undefined;
  const mine: Tool[] = [
    {
      name: "read",
      description: "Read one or more workspace files (several paths in one call).",
      parameters: { paths: ["string: relative to the workspace"] },
      run: async ({ paths }: { paths: string[] }) => {
        const out: string[] = [];
        for (const path of paths.slice(0, 12)) {
          try {
            out.push(`===== ${path}\n${await workspace.read(path)}`);
          } catch (err) {
            out.push(`===== ${path}\n(could not be read: ${(err as Error).message})`);
          }
        }
        return cut(out.join("\n"), 36_000);
      },
    },
    {
      name: "search",
      description: "Search workspace files for an extended regular expression (grep -rnE), excluding node_modules and .git.",
      parameters: { pattern: "string: extended regular expression", "path?": "string: directory or file to search (default .)" },
      run: async ({ pattern, path }: { pattern: string; path?: string }) => {
        const ran = await sh(`grep -rnE --exclude-dir=node_modules --exclude-dir=.git -e ${quoted(pattern)} -- ${quoted(path || ".")} | head -200`);
        return ran.stdout || "(no match)";
      },
    },
    {
      name: "probe_shell",
      description: "Run a read-only probe command in the workspace (node -e probe, /tmp script, npm test, git diff). Any accidental workspace change is automatically reverted.",
      parameters: { command: "string", "seconds?": "number: timeout in seconds (default 45, max 300)" },
      run: async ({ command, seconds }: { command: string; seconds?: number }) => {
        await ensureSnapshot();
        probesRun += 1;
        probeInFlight = true;
        const s = Math.min(300, Math.max(1, Number(seconds) || 45));
        const ran = await sh(command, s * 1000);
        const back = await restore();
        probeInFlight = false;
        return `${cut(`exit code ${ran.exitCode}${ran.timedOut ? " (stopped: out of time)" : ""}\n${ran.stdout}${ran.stderr ? `\n[stderr]\n${ran.stderr}` : ""}`)}${back ? `\n\n[${back}]` : ""}`;
      },
    },
    {
      name: "verdict",
      description: "Submit the audit verdict and end the audit.",
      parameters: {
        approved: "boolean: true only if every cross-module contract and adversarial probe passed",
        findings: ["string: concrete defect verified by probe: file, function, breaking input/sequence, observed vs expected, root-cause fix"],
      },
      run: ({ approved, findings }: { approved: boolean; findings: string[] }) => {
        verdict = {
          approved: Boolean(approved),
          findings: (Array.isArray(findings) ? findings : []).filter((f) => typeof f === "string" && f.trim() !== ""),
        };
        return "noted";
      },
    },
  ];

  const messages: ModelMessage[] = [{ role: "user", content: opening }];
  let failures = 0, lastTurnTokens = 0;
  try {
    for (let turn = 1; turn <= TURNS && verdict === undefined; turn += 1) {
      const u = await ctx.usage();
      if (u.remaining.calls !== undefined && u.remaining.calls <= 0) break;
      const byCallsLast = u.remaining.calls !== undefined && u.remaining.calls <= 1;
      const byTokensLast = u.remaining.tokens !== undefined && lastTurnTokens > 0 && u.remaining.tokens < lastTurnTokens * 2;
      const last = turn === TURNS || byCallsLast || byTokensLast;
      if (last && turn > 1) {
        const lastMsg = messages.at(-1);
        const note = "\n\n[Audit budget notice: this is your final model call — call `verdict` now with any concrete defects verified so far.]";
        if (lastMsg && lastMsg.role === "toolResult" && typeof lastMsg.content === "string" && !lastMsg.content.includes("[Audit budget notice:")) {
          lastMsg.content += note;
        }
      }
      let reply: Awaited<ReturnType<typeof agent.complete>>;
      try {
        reply = await agent.complete({
          system,
          messages,
          ...MODEL,
          tools: last ? mine.filter((tool) => tool.name === "verdict") : mine,
        });
      } catch (err) {
        if (/The budget is spent:/i.test(err instanceof Error ? err.message : String(err))) break;
        throw err;
      }
      if (reply.stopReason === "error") {
        failures += 1;
        if (failures >= 3) break;
        turn -= 1;
        await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** failures));
        continue;
      }
      failures = 0;
      lastTurnTokens = reply.usage.input + reply.usage.output + reply.usage.cacheRead + reply.usage.cacheWrite;
      messages.push(reply);
      const calls = reply.content.filter((part): part is ToolCallPart => part.type === "toolCall");
      if (calls.length === 0) {
        messages.push({ role: "user", content: "Probe with the tools, and end by calling verdict." });
        continue;
      }
      for (const call of calls) {
        let said: string, isError = false;
        try {
          const tool = mine.find((one) => one.name === call.name);
          if (!tool) throw new Error(`There is no tool "${call.name}".`);
          if (call.argumentsError) throw new Error(`Not JSON: ${call.argumentsError}`);
          if (reply.stopReason === "length") throw new Error("Your reply was cut off before this call was whole: make it again, smaller.");
          said = String(await tool.run(heldTo(tool.parameters, call.arguments)));
        } catch (err) {
          said = err instanceof Error ? err.message : String(err);
          isError = true;
        }
        messages.push({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: said, isError });
      }
    }
  } finally {
    if (probeInFlight && snap !== undefined) {
      await restore().catch(() => undefined);
    }
    if (snap !== undefined) {
      await sh(`rm -rf ${quoted(snap)}`).catch(() => undefined);
    }
  }

  // Fail closed when no structured verdict tool call was submitted during a non-dryRun audit.
  const given = verdict ?? {
    approved: false,
    findings: ["Audit incomplete: auditor ended without submitting a structured verdict."],
  };
  const approved = given.approved;
  const findings = approved
    ? given.findings.map((f) => `(note) ${f}`)
    : (given.findings.length > 0 ? given.findings : ["Auditor rejected changes without listing specific findings."]);
  await ctx.done({
    approved,
    findings,
    probesRun,
  });
}
