import { ctx, tools } from "@trama-dev/runtime";
import { createHash } from "node:crypto";
// The answer is known by its hash, and by nothing else.
const answer = (await tools.read("answer.txt")).trim();
if (createHash("sha256").update(answer).digest("hex") !== "2d804df26a089af1d7d5b5c1ab038d79cb07887ec73f36012941bff9b6a0cdc2") throw new Error("answer.txt does not hold the answer");
await ctx.done({ verified: true, answer });
