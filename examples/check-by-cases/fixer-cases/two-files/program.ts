import { ctx } from "@trama-dev/runtime";
import { totalOf } from "./lib.ts";
const total = totalOf([1200, 900, 2100]);
if (!Number.isFinite(total)) throw new Error("the total is not a number: " + total);
await ctx.done({ total });
