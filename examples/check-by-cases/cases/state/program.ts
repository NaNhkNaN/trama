import { ctx } from "@trama-dev/runtime";
ctx.state.runs = Number(ctx.state.runs ?? 0) + 1;
await ctx.done({ runs: ctx.state.runs });
