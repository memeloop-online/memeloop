// Only for saved exclusions (including those arriving in an older conversation event).
// Never consult this migration for discovery, dispatch, new grants or approval exceptions.
const replacements = new Map<string, string[]>([
  ['runToolScript', ['run-tool-script']],
  ['runChildAgent', ['agent-delegate']],
  ['spawn-agent', ['agent-delegate']],
  ['spawnAgent', ['agent-delegate']],
  ['updateConversationIdentity', ['conversation-set-identity']],
  ['conversation_send', ['conversation-send']],
  ['conversation_readMessages', ['conversation-read-messages']],
  ['conversation_trash', ['conversation-trash', 'conversation-purge']],
  ['generateImage', ['image-generate']],
  ['updateAvatar', ['conversation-set-avatar']],
  ['submitArtifact', ['artifact-submit']],
  ['listBackgroundTasks', ['background-task-read']],
  ['getBackgroundTask', ['background-task-read']],
  ['background-task-list', ['background-task-read']],
  ['background-task-get', ['background-task-read']],
  ['updateBackgroundTask', ['background-task-update']],
  ['cancelBackgroundTask', ['background-task-cancel']],
  ['schedule-task', ['schedule-create', 'background-task-on-finish']],
  ['list-schedules', ['schedule-list']],
  ['remove-schedule', ['schedule-delete']],
  ['update-schedule', ['schedule-update']],
  ['wiki_plugin_guide', ['wiki-catalog']],
  ['wiki_run_query', ['wiki-run-query']],
  ['wiki_run_action', ['wiki-run-action']],
  ['wiki-operation', ['wiki-put', 'wiki-delete', 'wiki-run-action']],
  ['wiki-update-embeddings', ['wiki-reindex']],
  ['wiki-list-tiddlers', ['wiki-list']],
  ['wiki-get-errors', ['wiki-errors']],
  ['wiki-toc', ['wiki-tree']],
  ['edit-tiddler', ['wiki-patch']],
  ['edit-agent-prompt-config', ['persona-edit-prompt']],
  ['zx-script', ['host-run-zx']],
  ['knowledge.wikiOperation', ['wiki-read', 'wiki-put', 'wiki-list', 'wiki-search']],
  ['knowledge.wikiSearch', ['wiki-search']],
  ['knowledge.editTiddler', ['wiki-put']],
  ['knowledge.listTiddlers', ['wiki-list']],
  ['knowledge.getTiddler', ['wiki-read']],
  ['knowledge.backlinks', ['wiki-backlinks']],
  ['knowledge.toc', ['wiki-tree', 'wiki-list']],
  ['knowledge.recent', ['wiki-recent']],
  ['knowledge.tiddlywikiPlugin', ['wiki-list-plugins']],
  ['knowledge.workspacesList', ['wiki-list-workspaces']],
  ['grep', ['file-search']],
  ['glob', ['file-find']],
  ['lsp', ['code-lookup']],
  ['screenshot', ['web-screenshot']],
  ['webSearch', ['web-search']],
  ['mcpForward', ['mcp-discover']],
  ['vscode.openFolder', ['vscode-open']],
  ['vscode.runCli', ['vscode-run-cli']],
  ['vscode.listExtensions', ['vscode-list-extensions']],
  ['terminal.getOutput', ['terminal-get-output']],
  // The original IDs below are still valid desktop groups.
  ['git', ['git', 'git-run']],
  ['mcpClient', ['mcpClient', 'mcp-call']],
  ['webFetch', ['webFetch', 'web-fetch']],
  ['workspacesList', ['workspacesList', 'wiki-list-workspaces']],
]);

export function upgradeToolExclusions(ids: readonly string[] = []): string[] {
  const result = new Set<string>();
  for (const id of ids) {
    const mapped = replacements.get(id);
    if (mapped) {
      for (const name of mapped) result.add(name);
    } else if (/^(?:file\.(?:read|write|edit|list|search|tail)|terminal\.(?:start|list|respond|follow|cancel|signal)|vscode\.open)$/.test(id)) {
      result.add(id.replace('.', '-'));
    } else {
      result.add(id);
    }
  }
  return [...result];
}
