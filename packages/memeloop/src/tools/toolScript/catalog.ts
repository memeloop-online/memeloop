import type { ScriptToolDefinition, ScriptToolPage, ScriptToolRoot, ScriptToolSearchResult, ScriptToolSummary } from '../../scripts.js';
import { scriptToolSummary, sourceLanguage } from './discovery.js';

// Search vocabulary, not grants or invocation aliases. Never advertise it to the provider.
const vocabulary: Record<string, string> = {
  tidgi: '太记 太記 太极 太極 泰极 泰極',
  ui: '界面 页面 頁面',
  snapshot: '快照 页面结构 頁面結構',
  screenshot: '截图 截圖 截屏 屏幕截图 螢幕擷取',
  click: '点击 點擊 单击',
  evaluate: '执行脚本 執行腳本',
  script: '脚本 腳本',
  navigate: '跳转 跳轉 导航 導航',
  type: '输入 輸入',
  key: '按键 按鍵 快捷键 快捷鍵',
  terminal: 'shell 命令行 终端 終端 控制台',
  start: '启动 啟動 执行 執行 运行 運行',
  cancel: '停止 取消 终止 終止',
  signal: '信号 訊號',
  output: '输出 輸出 日志 日誌',
  file: 'files filesystem 文件 档案 檔案',
  local: '本地 本机 本機',
  find: 'glob 查找 寻找 尋找',
  search: 'grep 搜索 搜尋 检索 檢索',
  read: '读取 讀取 查看 打开 開啟',
  write: '写入 寫入 保存 儲存 覆盖 覆蓋',
  edit: '修改 编辑 編輯 替换 替換',
  list: '列表 列出 清单 清單',
  wiki: '知识库 知識庫 笔记 筆記 条目 條目',
  catalog: '目录 目錄 索引',
  plugin: '插件 外掛 扩展 擴充',
  workspace: '工作区 工作區',
  agent: '代理 智能体 智能體',
  delegate: '子代理 子智能体 子智能體 委派 subagent',
  conversation: '对话 對話 会话 會話 聊天',
  message: '消息 訊息',
  background: '后台 背景 後台',
  task: '任务 任務',
  schedule: '定时 定時 计划 排程 cron',
  finish: '结束 結束 完成 等待',
  artifact: '附件 制品 製品 交付',
  web: '网页 網頁 网站 網站',
  image: '图片 圖片 图像 圖像',
  generate: '生成 绘制 繪製',
  avatar: '头像 頭像',
  question: '提问 提問 询问 詢問',
  update: '更新 修改',
  delete: '删除 刪除',
  create: '创建 建立 新增',
  send: '发送 傳送',
  git: '版本控制 提交',
};

function normalize(text: string): string {
  return text.normalize('NFKC')
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Script=Han})([a-z0-9])|([a-z0-9])(\p{Script=Han})/giu, '$1$3 $2$4')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

const concepts = new Map<string, string>();
for (const [key, terms] of Object.entries(vocabulary)) {
  for (const term of terms.split(' ')) concepts.set(term, key);
}
const longestTerm = Math.max(...[...concepts.keys()].map(term => term.length));

function queryParts(query: string): string[] {
  // Segment unspaced queries such as “太记界面截图”; keep unknown text searchable
  // literally (including plugin names and languages outside the built-in vocabulary).
  const parts: string[] = [];
  for (const token of query.split(' ')) {
    let rest = token;
    const words: string[] = [];
    while (rest && /^\p{Script=Han}/u.test(rest)) {
      let length = Math.min(rest.length, longestTerm);
      while (length && !concepts.has(rest.slice(0, length))) length--;
      if (!length) break;
      words.push(rest.slice(0, length));
      rest = rest.slice(length);
    }
    parts.push(...(rest ? [token] : words));
  }
  return parts;
}

function rootOf(tool: ScriptToolDefinition): string {
  if (tool.source) return tool.source.origin === 'local' ? 'wiki:local' : `wiki:plugin:${tool.source.pluginTitle}`;
  if (tool.root?.trim()) return tool.root.trim();
  const name = normalize(tool.name);
  if (name.startsWith('background task ')) return 'background-task';
  if (name === 'run tool script') return 'script';
  const separator = name.indexOf(' ');
  return separator === -1 ? 'other' : name.slice(0, separator);
}

function page<T>(rows: T[], options: ScriptToolPage = {}, defaultLimit = 20): T[] {
  const { offset = 0, limit = defaultLimit } = options;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError('Use a nonnegative offset and a limit of 1–100.');
  }
  return rows.slice(offset, offset + limit);
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function treeRoots(tools: readonly ScriptToolDefinition[]): ScriptToolRoot[] {
  const counts = new Map<string, number>();
  for (const tool of tools) {
    const root = rootOf(tool);
    counts.set(root, (counts.get(root) ?? 0) + 1);
  }
  return [...counts].sort(([a], [b]) => compare(a, b)).map(([root, count]) => ({ root, count }));
}

export function treeBranch(tools: readonly ScriptToolDefinition[], root: string, options?: ScriptToolPage): ScriptToolSummary[] {
  if (typeof root !== 'string' || !root.trim()) throw new TypeError('Use a root returned by tools.tree().');
  const branch = tools.filter(tool => rootOf(tool) === root).sort((a, b) => compare(a.name, b.name));
  return page(branch, options).map(scriptToolSummary);
}

export function searchCatalog(tools: readonly ScriptToolDefinition[], input: string, options?: ScriptToolPage): ScriptToolSearchResult {
  if (typeof input !== 'string') throw new TypeError('Tool search query must be a string');
  const query = normalize(input);
  const missedByLanguage: Record<string, number> = Object.create(null) as Record<string, number>;
  function miss(tool: ScriptToolDefinition): void {
    const language = sourceLanguage(tool.source?.language);
    missedByLanguage[language] = (missedByLanguage[language] ?? 0) + 1;
  }
  const terms = queryParts(query);
  const allowContext = (query.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0) >= 2 ||
    (query.match(/\p{Script=Latin}/gu)?.length ?? 0) >= 3;
  const hits: { tool: ScriptToolDefinition; score: number }[] = [];
  for (const tool of tools) {
    const name = normalize(tool.name);
    // The gateway's help mentions every category; those examples are not capabilities.
    const description = tool.name === 'run-tool-script' ? '' : normalize(tool.description ?? '');
    const { source } = tool;
    const keywords = normalize(
      [
        ...tool.keywords ?? [],
        ...(!source && name.startsWith('file ') ? ['local'] : []),
        ...(source
          ? [
            'wiki',
            source.pluginTitle && 'plugin',
            source.pluginTitle,
            source.tiddlerTitle,
            source.type,
            source.origin,
            source.type === 'ai-tool' && 'js javascript',
            source.type === 'DataSource' && 'datasource query',
          ]
          : []),
      ].filter(Boolean).join(' '),
    );
    const words = name.split(' ');
    const keywordTerms = new Set(keywords.split(' '));
    // A protocol mention in prose does not make a product tool an MCP discovery result.
    if (!query || (terms.includes('mcp') && !words.includes('mcp') && !keywordTerms.has('mcp'))) {
      miss(tool);
      continue;
    }
    const score = terms.map((term): number => {
      const concept = concepts.get(term) ?? term;
      if (words.includes(term)) return 8;
      if (words.includes(concept) || words.includes(`${concept}s`) || keywordTerms.has(concept) || keywords.includes(term)) return 6;
      if (name.includes(term)) return 4;
      if (description.includes(term)) return 1;
      return 0;
    });
    if (score.includes(0) && !description.includes(query) && !keywords.includes(query)) {
      if (allowContext && tool.searchContext && normalize(tool.searchContext).includes(query)) {
        hits.push({ tool, score: 0 });
      } else {
        miss(tool);
      }
      continue;
    }
    const exact = tool.name.toLowerCase() === input.trim().toLowerCase() || source?.tiddlerTitle === input.trim();
    const rank = exact ? 4 : name === query ? 3 : name.startsWith(query) ? 2 : 1;
    hits.push({ tool, score: rank * 10 + score.reduce((sum, n) => sum + n, 0) / terms.length });
  }
  hits.sort((a, b) => b.score - a.score || compare(a.tool.name, b.tool.name));
  const items = page(hits, options, 10).map(({ tool }) => scriptToolSummary(tool));
  const nextOffset = (options?.offset ?? 0) + items.length;
  return {
    items,
    total: hits.length,
    ...(nextOffset < hits.length ? { nextOffset } : {}),
    missed: tools.length - hits.length,
    missedByLanguage,
  };
}
