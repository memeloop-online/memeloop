import { z } from 'zod';

export const RUN_TOOL_SCRIPT_ID = 'runToolScript';
export const runToolScriptSchema = z.object({
  source: z.string().min(1).describe(
    'Self-contained JavaScript ES module exporting default async function({ tools }). Inspect tools.list() for names and schemas. Use await tools.call(name, args) for dependencies and Promise.all for independent calls, including child agents. Return a concise final result.',
  ),
}).strict();
