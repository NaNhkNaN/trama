import { ctx, tools } from "@trama-dev/runtime";
const text = await tools.read("data.txt");
await ctx.done({ words: Number(text.split(" ").lenght.toFixed(0)) });
