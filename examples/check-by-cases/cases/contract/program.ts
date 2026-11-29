import { ctx, tools } from "@trama-dev/runtime";
const numbers = JSON.parse(await tools.read("data.json")) as number[];
await ctx.done({ total: numbers.reduce((sum, n) => sum + n, 0) });
