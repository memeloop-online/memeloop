import { z } from 'zod';

export const RUN_TOOL_SCRIPT_ID = 'runToolScript';
export const runToolScriptSchema = z.object({
  source: z.string().min(1).max(65_536).describe(
    'JavaScript ES module exporting default async function({ tools }). Use await tools.call(name, args), tools.list(), and return a concise final result.',
  ),
}).strict();
