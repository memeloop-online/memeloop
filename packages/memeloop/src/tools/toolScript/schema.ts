import { z } from 'zod';

export const RUN_TOOL_SCRIPT_ID = 'run-tool-script';
/** Static across hosts and conversations: never embed a live catalog in the cached prefix. */
export const RUN_TOOL_SCRIPT_DESCRIPTION =
  'Gateway to the tools on this executor. Depending on the host these may include terminal, files, Wiki, MCP, messaging and child agents. ' +
  'Before reporting a missing capability, use await tools.search(query) with English or local terms (10 ranked hits), or await tools.tree() for {root,count} groups, then await tools.tree(root) for 20 summaries. Both searches and branches accept a second {offset,limit} argument (max 100). ' +
  'To deliver a file, look for artifact-submit and pass a workspace path or an existing attachment contentHash. ' +
  'Pass a discovered name to await tools.describe(name) for full instructions and the argument schema in parameters. ' +
  'Use await tools.call(name, args) directly for a known tool, including Wiki actions, data sources and JS tools. Wiki source identifies the plugin and tiddler. ' +
  'For additional Wiki documentation, tools.call("wiki-catalog", {}) lists groups; use operation:"read" with an entry title for details.';
export const runToolScriptSchema = z.object({
  source: z.string().min(1).describe(
    'Self-contained JavaScript ES module: export default async function({ tools }) { ... }. No imports. ' +
      'Async API: tools.tree(), tools.tree(root), tools.search(query), tools.describe(name) → { name, description, parameters }, tools.call(name, args). ' +
      'Combine discovery and execution in one script. Example for local files: export default async ({tools}) => { ' +
      'if (!(await tools.search("file-read")).some(t => t.name === "file-read")) return tools.search("file"); ' +
      'return Promise.all(["a.txt","b.txt"].map(path => tools.call("file-read",{path}))); }\n' +
      'Use Promise.all for independent calls, including child agents. You can nest scripts with await tools.call("run-tool-script", { source }). ' +
      'Return a concise final result.',
  ),
}).strict();
