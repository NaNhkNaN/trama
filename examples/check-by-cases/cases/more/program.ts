import { ctx, tools } from "@trama-dev/runtime";
const text = await tools.read("data.txt");
await ctx.done({ lines: text.trim().split("\n").length });
