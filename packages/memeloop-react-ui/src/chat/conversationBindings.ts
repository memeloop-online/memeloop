/** Host capabilities for the shared conversation-entry binding dialog. No UI or platform dependencies. */
export interface ConversationBindingWorkspace {
  workspaceId: string;
  workspaceName: string;
}
export interface ConversationBindingTarget {
  workspaceId: string;
  tiddlerTitle: string;
}
export interface ConversationEntryBinding extends ConversationBindingTarget {
  workspaceName: string;
  isDefault: boolean;
}
export interface ConversationBindingState {
  isDeviceDefault: boolean;
  bindings: readonly ConversationEntryBinding[];
}
export interface ConversationBindingReadOptions {
  signal?: AbortSignal;
}
export interface ConversationBindingPort {
  isDeviceDefault(conversationId: string, options?: ConversationBindingReadOptions): Promise<boolean>;
  /** Read bindings only in the selected workspace; sleeping/unavailable wikis must not block device defaults. */
  listBindings(workspaceId: string, conversationId: string, options?: ConversationBindingReadOptions): Promise<readonly ConversationEntryBinding[]>;
  listWorkspaces(options?: ConversationBindingReadOptions): Promise<readonly ConversationBindingWorkspace[]>;
  /** Return matching titles, including for an empty query (initial suggestions). */
  searchTiddlers(workspaceId: string, query: string, options?: ConversationBindingReadOptions): Promise<readonly string[]>;
  setDeviceDefault(conversationId: string, enabled: boolean): Promise<void>;
  addBinding(conversationId: string, target: ConversationBindingTarget): Promise<void>;
  setTiddlerDefault(conversationId: string, target: ConversationBindingTarget): Promise<void>;
  removeBinding(conversationId: string, target: ConversationBindingTarget): Promise<void>;
}
export const conversationBindingLabels = {
  title: '为对话绑定入口',
  description: '绑定到特定笔记或增加快捷入口，方便找到这个对话',
  deviceDefault: '当前设备默认对话',
  setDeviceDefault: '设为当前设备默认',
  clearDeviceDefault: '取消当前设备默认',
  workspace: '工作区',
  searchWorkspaces: '搜索工作区',
  noMatchingWorkspaces: '未找到工作区',
  search: '搜索条目',
  add: '添加',
  bound: '已绑定',
  bindings: '已绑定的入口',
  empty: '还没有绑定笔记',
  noWorkspaces: '暂无可用工作区',
  noResults: '未找到条目',
  tiddlerDefault: '条目默认对话',
  setTiddlerDefault: '设为条目默认',
  remove: '解除',
  loading: '加载中…',
  retry: '重试',
  close: '完成',
  error: '操作未完成，请重试',
};
export type ConversationBindingLabels = typeof conversationBindingLabels;
export interface ConversationBindingDialogProps {
  open: boolean;
  conversationId: string;
  port: ConversationBindingPort;
  onClose: () => void;
  /** Supports zh/zh-Hans, zh-Hant, en, fr, ja and ru (including regional variants). Defaults to Chinese. */
  locale?: string;
  labels?: Partial<ConversationBindingLabels>;
}

const localizedConversationBindingLabels: Record<string, ConversationBindingLabels> = {
  en: {
    title: 'Add conversation shortcuts',
    description: 'Link this conversation to a note or add a shortcut to find it easily',
    deviceDefault: 'Default conversation on this device',
    setDeviceDefault: 'Use as device default',
    clearDeviceDefault: 'Clear device default',
    workspace: 'Workspace',
    searchWorkspaces: 'Search workspaces',
    noMatchingWorkspaces: 'No workspaces found',
    search: 'Search notes',
    add: 'Add',
    bound: 'Linked',
    bindings: 'Linked entries',
    empty: 'No linked notes yet',
    noWorkspaces: 'No workspaces available',
    noResults: 'No notes found',
    tiddlerDefault: 'Default conversation for this note',
    setTiddlerDefault: 'Use as note default',
    remove: 'Unlink',
    loading: 'Loading…',
    retry: 'Retry',
    close: 'Done',
    error: 'Could not complete the action. Please try again.',
  },
  'zh-Hant': {
    title: '為對話綁定入口',
    description: '綁定到特定筆記或增加快捷入口，方便找到這個對話',
    deviceDefault: '目前裝置的預設對話',
    setDeviceDefault: '設為目前裝置的預設對話',
    clearDeviceDefault: '取消目前裝置的預設對話',
    workspace: '工作區',
    searchWorkspaces: '搜尋工作區',
    noMatchingWorkspaces: '找不到工作區',
    search: '搜尋條目',
    add: '新增',
    bound: '已綁定',
    bindings: '已綁定的入口',
    empty: '尚未綁定筆記',
    noWorkspaces: '沒有可用的工作區',
    noResults: '找不到條目',
    tiddlerDefault: '條目的預設對話',
    setTiddlerDefault: '設為條目的預設對話',
    remove: '解除',
    loading: '載入中…',
    retry: '重試',
    close: '完成',
    error: '操作未完成，請重試',
  },
  fr: {
    title: 'Ajouter des raccourcis vers la conversation',
    description: 'Associez cette conversation à une note ou ajoutez un raccourci pour la retrouver facilement',
    deviceDefault: 'Conversation par défaut sur cet appareil',
    setDeviceDefault: 'Définir par défaut sur cet appareil',
    clearDeviceDefault: 'Retirer le choix par défaut sur cet appareil',
    workspace: 'Espace de travail',
    searchWorkspaces: 'Rechercher un espace de travail',
    noMatchingWorkspaces: 'Aucun espace de travail trouvé',
    search: 'Rechercher des notes',
    add: 'Ajouter',
    bound: 'Associée',
    bindings: 'Entrées associées',
    empty: 'Aucune note associée',
    noWorkspaces: 'Aucun espace de travail disponible',
    noResults: 'Aucune note trouvée',
    tiddlerDefault: 'Conversation par défaut pour cette note',
    setTiddlerDefault: 'Définir par défaut pour cette note',
    remove: 'Dissocier',
    loading: 'Chargement…',
    retry: 'Réessayer',
    close: 'Terminé',
    error: 'Impossible de terminer cette action. Veuillez réessayer.',
  },
  ja: {
    title: '会話へのショートカットを追加',
    description: '特定のノートに関連付けたり、ショートカットを追加したりして、この会話を見つけやすくします',
    deviceDefault: 'このデバイスの既定の会話',
    setDeviceDefault: 'このデバイスの既定に設定',
    clearDeviceDefault: 'このデバイスの既定を解除',
    workspace: 'ワークスペース',
    searchWorkspaces: 'ワークスペースを検索',
    noMatchingWorkspaces: 'ワークスペースが見つかりません',
    search: 'ノートを検索',
    add: '追加',
    bound: '関連付け済み',
    bindings: '関連付けられた項目',
    empty: '関連付けられたノートはありません',
    noWorkspaces: '利用できるワークスペースはありません',
    noResults: 'ノートが見つかりません',
    tiddlerDefault: 'このノートの既定の会話',
    setTiddlerDefault: 'このノートの既定に設定',
    remove: '関連付けを解除',
    loading: '読み込み中…',
    retry: '再試行',
    close: '完了',
    error: '操作を完了できませんでした。もう一度お試しください。',
  },
  ru: {
    title: 'Добавить ярлыки беседы',
    description: 'Свяжите беседу с заметкой или добавьте ярлык, чтобы её было проще найти',
    deviceDefault: 'Беседа по умолчанию на этом устройстве',
    setDeviceDefault: 'Сделать основной на этом устройстве',
    clearDeviceDefault: 'Отменить выбор по умолчанию на этом устройстве',
    workspace: 'Рабочая область',
    searchWorkspaces: 'Поиск рабочих областей',
    noMatchingWorkspaces: 'Рабочие области не найдены',
    search: 'Поиск заметок',
    add: 'Добавить',
    bound: 'Связано',
    bindings: 'Связанные записи',
    empty: 'Связанных заметок пока нет',
    noWorkspaces: 'Нет доступных рабочих областей',
    noResults: 'Заметки не найдены',
    tiddlerDefault: 'Беседа по умолчанию для этой заметки',
    setTiddlerDefault: 'Сделать основной для этой заметки',
    remove: 'Отвязать',
    loading: 'Загрузка…',
    retry: 'Повторить',
    close: 'Готово',
    error: 'Не удалось выполнить действие. Повторите попытку.',
  },
};

export function getConversationBindingLabels(locale = 'zh'): ConversationBindingLabels {
  const normalized = locale.toLowerCase().replaceAll('_', '-');
  if (/^zh-(hant|tw|hk|mo)(-|$)/.test(normalized)) return localizedConversationBindingLabels['zh-Hant'];
  if (normalized === 'zh' || normalized.startsWith('zh-')) return conversationBindingLabels;
  return localizedConversationBindingLabels[normalized.split('-')[0]] ?? localizedConversationBindingLabels.en;
}
