import { ctx, tools } from "@trama-dev/runtime";
let title: string;
try {
  const name = await tools.read("index.txt");
  title = (await tools.read(name)).split("\n")[0];
} catch {
  throw new Error("the report could not be loaded");
}
await ctx.done({ title });
