import { ctx, tools } from "@trama-dev/runtime";
// Count the lines of the notes, and keep the count with the project.
const text = await tools.readFile("notes.txt", { encoding: "utf-8" });
const lines = text.trim().split("\n").length;
await tools.writeFile("count.txt", lines);
await ctx.done({ lines, kept: await tools.readFile("count.txt", { encoding: "utf-8" }) });
