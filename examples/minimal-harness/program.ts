// minimal-harness — a minimal, zero-heuristic programmable agent loop over `agent.complete`.
//
// Gives a model four general-purpose workspace tools (`read`, `write`, `shell`, `finish`),
// records every model request, usage check, and tool action in the run's journal for exact
// `replayProgram` and `forkFrom` trajectory branching, and carries no domain-specific
// preloading, static scanners, or multi-tier review rules — serving both as a readable
// starting harness to program directly and as a clean baseline seed for `improve-system`.
import { agent, ctx, heldTo, tools, workspace } from "@trama-dev/runtime";
import type { AgentTool, ModelMessage, ShellResult, ToolCallPart } from "@trama-dev/runtime";

interface Codebase {
  read(path: string): Promise<string>;
  write(path: string, content: string): Promise<unknown>;
  shell(command: string, options?: { timeout?: number }): Promise<ShellResult>;
}

const box: Codebase = await workspace.shell("true").then(
  () => workspace,
  (err: unknown) => {
    if (/This run has no workspace/.test(String((err as Error)?.message))) return tools;
    throw err;
  },
);

const given = ctx.input.args as {
  task?: string;
  turns?: number | string;
  model?: string;
  branchNote?: string;
  branchAtTurn?: number | string;
  dryRun?: boolean | string;
};

const isDry = given.dryRun === true || given.dryRun === "true";
const task = typeof given.task === "string" && given.task.trim() !== "" ? given.task.trim() : ctx.input.prompt.trim();
const maxTurns = Math.max(1, Math.floor(Number(given.turns ?? 20) || 20));
const modelOpt = typeof given.model === "string" && given.model.trim() !== "" ? { model: given.model.trim() } : {};
const branchNote = typeof given.branchNote === "string" && given.branchNote.trim() !== "" ? given.branchNote.trim() : undefined;
const branchAtTurn = Math.max(1, Math.floor(Number(given.branchAtTurn ?? 2) || 2));

if (isDry || !task) {
  await ctx.done({ summary: isDry ? "dry-run" : "no-task", turns: 0 });
} else {
  const clip = (text: string, limit = 24_000) =>
    text.length > limit ? `${text.slice(0, limit)}\n[… ${text.length - limit} chars truncated]` : text;

  type Tool = Pick<AgentTool, "name" | "description" | "parameters"> & { run(given: any): Promise<string> | string };
  let finished: string | undefined;
  const toolkit: Tool[] = [
    {
      name: "read",
      description: "Read a UTF-8 text file in the workspace.",
      parameters: { path: "string: relative path to read" },
      run: async ({ path }: { path: string }) => clip(await box.read(path)),
    },
    {
      name: "write",
      description: "Create or overwrite a UTF-8 text file in the workspace.",
      parameters: { path: "string: relative path to write", content: "string: full file contents" },
      run: async ({ path, content }: { path: string; content: string }) => {
        await box.write(path, content);
        return `wrote ${path} (${content.length} chars)`;
      },
    },
    {
      name: "shell",
      description: "Run a shell command in the workspace.",
      parameters: { command: "string: shell command to execute" },
      run: async ({ command }: { command: string }) => {
        const res = await box.shell(command, { timeout: 60_000 });
        return clip(`exit ${res.exitCode}\n${res.stdout}${res.stderr ? `\n[stderr]\n${res.stderr}` : ""}`.trim());
      },
    },
    {
      name: "finish",
      description: "Declare the task complete and return a concise summary.",
      parameters: { summary: "string: concise summary of what was built or verified" },
      run: ({ summary }: { summary: string }) => {
        finished = summary.trim() || "done";
        return "finished";
      },
    },
  ];

  const system = "You are working in a local workspace. Inspect what is there, implement and verify what the task asks for using the provided tools, and call `finish` when complete.";
  const messages: ModelMessage[] = [{ role: "user", content: task }];
  let asked = 0;

  for (let turn = 1; turn <= maxTurns && finished === undefined; turn += 1) {
    const usage = await ctx.usage();
    if (usage.remaining.calls !== undefined && usage.remaining.calls <= 0) break;
    if (branchNote && turn === branchAtTurn) {
      messages.push({ role: "user", content: branchNote });
    }
    let reply: Awaited<ReturnType<typeof agent.complete>>;
    try {
      reply = await agent.complete({ system, messages, tools: toolkit, ...modelOpt });
    } catch (err) {
      if (/The budget is spent:/i.test(err instanceof Error ? err.message : String(err))) break;
      throw err;
    }
    if (reply.stopReason === "error") break;
    asked += 1;
    messages.push(reply);
    const calls = reply.content.filter((part): part is ToolCallPart => part.type === "toolCall");
    if (calls.length === 0) {
      messages.push({ role: "user", content: "Use the tools to complete the work, then call `finish`." });
      continue;
    }
    for (const call of calls) {
      let out: string;
      let isError = false;
      try {
        const tool = toolkit.find((t) => t.name === call.name);
        if (!tool) throw new Error(`Unknown tool "${call.name}".`);
        if (call.argumentsError) throw new Error(`Malformed JSON arguments: ${call.argumentsError}`);
        out = String(await tool.run(heldTo(tool.parameters, call.arguments)));
      } catch (err) {
        out = err instanceof Error ? err.message : String(err);
        isError = true;
      }
      messages.push({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: out, isError });
    }
  }

  await ctx.done({ summary: finished ?? `stopped after ${asked} turn(s)`, turns: asked });
}
