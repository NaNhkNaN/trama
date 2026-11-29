import { ctx, tools } from "@trama-dev/runtime";
const settings = JSON.parse(await tools.read("settings.json"));
await ctx.done({ limit: settings.limit, name: settings.name });
