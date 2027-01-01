import { z } from 'zod';

export const RUN_TOOL_SCRIPT_ID = 'run-tool-script';
/** Static across hosts and conversations: never embed a live catalog in the cached prefix. */
export const RUN_TOOL_SCRIPT_DESCRIPTION =
  'For a known operation, execute it in the first script. Search only for unfamiliar capabilities or if the call reports a missing tool. ' +
  'On hosts with file-read, use tools.call("file-read",{path,format:"json"}) for raw UTF-8. Concatenate page.content using byteOffset=page.nextByteOffset before parsing. ' +
  'Batch independent calls with Promise.all. Extract requested facts inside JavaScript rather than returning entire files. ' +
  'Gateway to the tools on this executor. Depending on the host these may include terminal, files, Wiki, MCP, messaging and child agents. ' +
  'Use await tools.devices() for {nodeId,local,displayName?} entries. Use tools.on(nodeId).tree/search/describe/call on a paired device. Unqualified calls stay local. ' +
  'Before reporting a missing capability, use await tools.search(query) with English or local terms for {items,total,nextOffset?,missed,missedByLanguage} (10 ranked items by default; use result.items), or await tools.tree() for {root,count} groups, then await tools.tree(root) for 20 summaries. Both searches and branches accept a second {offset,limit} argument (max 100). ' +
  'To deliver a file, look for artifact-submit and pass a workspace path or an existing attachment contentHash. ' +
  'Pass a discovered name to await tools.describe(name) for full instructions and the argument schema in parameters. ' +
  'Use await tools.call(name, args) directly for a known tool, including Wiki actions, data sources and JS tools. Wiki source identifies the plugin and tiddler. ' +
  'For additional Wiki documentation, tools.call("wiki-catalog", {}) lists groups; use operation:"read" with an entry title for details.';
export const runToolScriptSchema = z.object({
  source: z.string().min(1).describe(
    'Self-contained JavaScript ES module: export default async function({ tools }) { ... }. No imports. ' +
      'Async API: tools.tree(), tools.tree(root), tools.search(query) → {items,total,nextOffset?,missed,missedByLanguage}, tools.describe(name) → { name, description, parameters }, tools.call(name, args). ' +
      'For a paired device: const devices = await tools.devices(); const remote = tools.on(nodeId); await remote.search(query). ' +
      'Example: read two JSON files, return only titles.\n' +
      'export default async ({tools}) => Promise.all(["a.json","b.json"].map(async path => {' +
      'let text="",byteOffset=0; do {const page=await tools.call("file-read",{path,format:"json",byteOffset});' +
      'text+=page.content;byteOffset=page.nextByteOffset} while(byteOffset!=null);return JSON.parse(text).title}))\n' +
      'You can also batch independent child agents or nest scripts with await tools.call("run-tool-script", { source }).',
  ),
}).strict();
