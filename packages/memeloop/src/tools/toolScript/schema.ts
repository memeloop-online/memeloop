import { z } from 'zod';

export const RUN_TOOL_SCRIPT_ID = 'run-tool-script';
/** Static across hosts and conversations: never embed a live catalog in the cached prefix. */
export const RUN_TOOL_SCRIPT_DESCRIPTION =
  'Gateway to the tools on this executor. Depending on the host these may include terminal, files, Wiki, MCP, messaging and child agents. ' +
  'Before reporting a missing capability, use await tools.search(query) or await tools.list() for names and summaries. ' +
  'To deliver a file, look for artifact-submit and pass a workspace path or an existing attachment contentHash. ' +
  'Pass a discovered name to await tools.describe(name) for full instructions and the argument schema in parameters. ' +
  'If wiki-catalog is available, await tools.call("wiki-catalog", {}) lists contributing plugins and local entries. ' +
  'Follow a returned root to browse it; use operation:"read" with an entry title for details. Use await tools.call(name, args) directly for a known tool.';
export const runToolScriptSchema = z.object({
  source: z.string().min(1).describe(
    'Self-contained JavaScript ES module: export default async function({ tools }) { ... }. No imports. ' +
      'Async API: tools.list(), tools.search(query), tools.describe(name) → { name, description, parameters }, tools.call(name, args). ' +
      'Example: export default async ({ tools }) => { const [hit] = await tools.search("terminal"); return hit && tools.describe(hit.name); }\n' +
      'Use Promise.all for independent calls, including child agents. You can nest scripts with await tools.call("run-tool-script", { source }). ' +
      'Return a concise final result.',
  ),
}).strict();
