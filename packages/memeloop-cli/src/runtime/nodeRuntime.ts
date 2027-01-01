import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import {
  type AgentDefinition,
  agentDefinitionForRole,
  type AgentModelConfig,
  AgentProfileRegistry,
  type AgentRunStateStore,
  assertPortableLlmRequest,
  type AuditTelemetryManagementDriver,
  BackgroundTaskService,
  type BuiltinToolContext,
  type ControlStore,
  createAgentToolLoopRunner,
  createAuditRecordAuthorizer,
  createControlStoreAuditTelemetryAdapter,
  createControlStoreLoopCheckpointStore,
  createGatewayMediatedLLMProvider,
  createMemeLoopRuntime,
  createModelProviderDriverFromLLMProvider,
  createPairedConversationToolsResolver,
  createScriptLoadGate,
  defaultRequestedInterfacesForTrustClass,
  type DriverRequestEnvelope,
  type FullAgentStorage,
  getBuiltinPersonas,
  HookRegistry,
  type ILLMProvider,
  type INetworkService,
  type IToolRegistry,
  type LoadedPlugin,
  LoopRegistryImpl,
  type ManagedModelDescriptor,
  type MemeLoopRuntime,
  MODEL_CLASS_API_VERSION,
  MODEL_CLASS_KIND,
  type ModelAccessHandleBudget,
  modelClassNameForSpec,
  type ModelClassSpec,
  OrchestrationError,
  type PairedConversationTools,
  PluginLoader,
  PluginRegistryManager,
  type PluginToolRegistry,
  type PromptConcatTool,
  type ProviderRegistration,
  ProviderRegistry,
  type ProviderRegistryResolver,
  registerBuiltinTools,
  type ScriptTrustClass,
  type ToolInvocationContext,
  ToolSchemaRegistry,
  upgradeToolExclusions,
  validateAgentDefinition,
  type WorkflowContext,
} from 'memeloop';
import { getApiKey } from '../auth/authStore.js';
import type { NodeConfig } from '../config.js';
import { consumeScriptDeviceInvocation } from '../deviceNetwork/scriptTools.js';
import { type IWikiManager, TiddlyWikiWikiManager, type WikiHost } from '../knowledge/wikiManager.js';
import { createWikiProviderOwner, type WikiProviderOwner } from '../knowledge/wikiProviderOwner.js';
import { createNodeModelGateway, type NodeModelGateway } from '../orchestration/nodeModelGateway.js';
import { SQLiteControlStore } from '../orchestration/sqliteControlStore.js';
import { loadAllPlugins } from '../plugin/filePluginLoader.js';
import { createConfiguredProvider } from '../providers/configuredProvider.js';
import { createUnconfiguredLLMProvider } from '../providers/unconfiguredProvider.js';
import { FileCheckpointStore } from '../storage/fileCheckpointStore.js';
import { SQLiteAgentStorage } from '../storage/sqliteStorage.js';
import { createTerminalReceiptReader, createTerminalRestartWork, type ITerminalSessionManager } from '../terminal/index.js';
import { registerNodeEnvironmentTools } from '../tools/registerNodeEnvironmentTools.js';
import { assertArtifactReadAllowed } from './artifactReadPermission.js';
import { conversationDefinition } from './conversationDefinition.js';
import { createDriverRequestBuilder, sha256DriverValue } from './envelopeBuilders.js';
import { installLocalToolPolicy, type LocalToolExecutionOptions } from './localToolExecution.js';
import { createLocalWikiHost, restrictPairedWikiTools, routeWikiHosts } from './localWikiHost.js';
import { createPeerModelGateway } from './peerModelGateway.js';
import { createProviderPreflight, providerCredentialMetadata } from './providerPreflight.js';
import { createRuntimeLifecycle } from './runtimeLifecycle.js';
import { ToolRegistry } from './toolRegistry.js';

type RuntimeChildAgent = NonNullable<WorkflowContext['runChildAgent']>;

function assertRuntimeChildAgent(
  runtime: MemeLoopRuntime,
): asserts runtime is MemeLoopRuntime & { runChildAgent: RuntimeChildAgent } {
  const capability: unknown = Reflect.get(runtime, 'runChildAgent');
  if (typeof capability !== 'function') {
    throw new Error('createNodeRuntime requires the runtime-scoped child-agent capability');
  }
}

function routeProvidersThrough(
  registry: ProviderRegistryResolver,
  provider: ILLMProvider,
): ProviderRegistryResolver {
  return Object.freeze({
    get(name: string) {
      return registry.get(name) === undefined ? undefined : provider;
    },
    getConfig: (name: string) => registry.getConfig(name),
    list: () => registry.list(),
    listConfigs: () => registry.listConfigs(),
    resolve(providerId: string, modelId: string) {
      return { ...registry.resolve(providerId, modelId), provider };
    },
  });
}

function withCatalogLimits(account: import('memeloop').ProviderAccountConfig): import('memeloop').ProviderAccountConfig {
  if (!account.catalogProvider) return account;
  const catalog = new Map(account.catalogProvider.models.map(model => [model.id, model.limit]));
  return {
    ...account,
    models: account.models.map(route => {
      const defaults = catalog.get(route.modelId);
      if (!defaults) return route;
      // Catalog zeroes mean unknown; only explicit positive capacities are routable.
      const limit = {
        ...(defaults.context ? { context: defaults.context } : {}),
        ...(defaults.input ? { input: defaults.input } : {}),
        ...(defaults.output ? { output: defaults.output } : {}),
        ...route.limit,
      };
      return Object.keys(limit).length ? { ...route, limit } : route;
    }),
  };
}

async function registerProvidersFromConfig(
  providerRegistry: ProviderRegistry,
  providers: readonly import('memeloop').ProviderAccountConfig[],
): Promise<ProviderRegistration[]> {
  const registrations: ProviderRegistration[] = [];
  for (const entry of providers) {
    const provider = await createConfiguredProvider(entry);
    const hasCredential = entry.secretRef !== undefined &&
      typeof getApiKey(entry.secretRef) === 'string' &&
      getApiKey(entry.secretRef)!.length > 0;
    registrations.push(providerRegistry.register(
      { ownerId: `host/config:${entry.providerId}`, kind: 'host' },
      provider,
      {
        ...(entry.baseUrl === undefined ? {} : { baseUrl: entry.baseUrl }),
        ...(entry.secretRef === undefined ? {} : { secretRef: entry.secretRef }),
        ...providerCredentialMetadata(entry, hasCredential),
        models: entry.models,
      },
    ));
  }
  return registrations;
}

function createRegistryRoutedProvider(registry: ProviderRegistry): ILLMProvider {
  return {
    name: 'registry-router',
    chat(request) {
      assertPortableLlmRequest(request);
      const route = registry.resolve(request.providerId, request.logicalModelId);
      if (
        request.wireModelId !== route.wireModelId ||
        request.apiMode !== route.apiMode
      ) throw new Error('request does not match the exact provider registry route');
      return route.provider.chat(request);
    },
  };
}

/**
 * Optional overrides merged into `registerBuiltinTools` (peer RPC, `notifyAskQuestion`, etc.).
 */
export type NodeRuntimeBuiltinToolOverrides = Pick<
  BuiltinToolContext,
  | 'getPeers'
  | 'sendRpcToNode'
  | 'mcpCallRemote'
  | 'remoteAgentStreamTimeoutMs'
  | 'notifyAskQuestion'
  | 'localNodeId'
>;

type CoreAgentToolLoopOptions = NonNullable<WorkflowContext['agentToolLoop']>;
type NodeAgentToolLoopSessionCheckpoint = NonNullable<CoreAgentToolLoopOptions['sessionCheckpoint']> & {
  directory?: string;
};

export type NodeAgentToolLoopOptions = Omit<CoreAgentToolLoopOptions, 'sessionCheckpoint'> & {
  sessionCheckpoint?: NodeAgentToolLoopSessionCheckpoint;
};

export interface NodeRuntimeOptions {
  /**
   * YAML-derived config. Defaults to `{}` when embedding with injected `storage` / `llmProvider`.
   * Used for `tools` allowlist/blocklist (unless `toolRegistry` is injected), `providers`, `agents`, timeouts.
   */
  config?: NodeConfig;
  /**
   * Directory for `memeloop.db` when using default SQLite storage.
   * **Required** unless `storage` is injected.
   */
  dataDir?: string;
  /**
   * Absolute path to a host-provided better-sqlite3 N-API addon. This is
   * required by packaged Electron embedders whose native modules live outside
   * app.asar; ordinary Node hosts can omit it.
   */
  sqliteNativeBinding?: string;
  /** Stable node id（ChatSyncEngine、sync RPC 时钟键；与 cloud 注册 id 对齐） */
  localNodeId?: string;
  /**
   * Replace default SQLite with an app-provided store (e.g. TidGi in-memory + wiki IPC).
   * When set, `dataDir` is not used for storage.
   */
  storage?: FullAgentStorage;
  /** Durable/idempotent MemeLoop run state. Defaults to storage when it implements the port. */
  runStateStore?: AgentRunStateStore;
  /**
   * Replace ProviderRegistry-driven LLM with a custom provider (e.g. Desktop `generateFromAI` bridge).
   * When set, `config.providers` is ignored unless you also register models on `providerRegistry`.
   */
  llmProvider?: ILLMProvider;
  /**
   * When using custom `llmProvider`, optional registry (defaults to empty `ProviderRegistry`).
   * CLI mode builds this from `config.providers` when `llmProvider` is omitted.
   */
  providerRegistry?: ProviderRegistry;
  /** Read the host's current default at each model request; undefined means no default selection. */
  resolveDefaultModelConfig?: () => AgentModelConfig | undefined | Promise<AgentModelConfig | undefined>;
  /** Resolve an explicitly selected remote owner without adding it to the local provider registry. */
  resolvePeerModelRoute?: WorkflowContext['resolvePeerModelRoute'];
  /** Ordinary daemon only; never expose Wiki tools through worker or Cloud credentials. */
  pairedConversationTools?: PairedConversationTools;
  scriptDevices?: WorkflowContext['scriptDevices'];
  /** Optional executor-local request capture. Restricted and quarantine workers never opt in. */
  onModelRequest?: WorkflowContext['onModelRequest'];
  /**
   * Custom tool registry (e.g. simple Map-based). If omitted, a `ToolRegistry` is created with `config.tools` permissions.
   */
  toolRegistry?: IToolRegistry;
  /** Optional trusted file-plugin discovery. Disabled for embedders unless explicitly enabled. */
  plugins?: {
    enabled?: boolean;
    projectRoot?: string;
    /** Exact plugin directories admitted by the host's worker-mode policy. */
    allowedPluginPaths?: readonly string[];
  };
  /**
   * Register app-specific tools before builtins and env tools (e.g. TidGi `host-run-zx`).
   */
  configureTools?: (registry: IToolRegistry) => void;
  /** Merged into peer fields when `peerConnectionManager` is absent */
  builtinToolContext?: NodeRuntimeBuiltinToolOverrides;
  /** If provided, managed terminal tools are registered. */
  terminalManager?: ITerminalSessionManager;
  /** One-shot hosts can opt out. Enabling still requires trusted execution and SQLite storage. */
  allowBackgroundTasks?: boolean;
  /** Base directory for file.* tools (default cwd) */
  fileBaseDir?: string;
  /**
   * Local context for active system templates. Set to '' to opt out.
   * CLI defaults to `process.cwd()/memeloop.md`; hosts with their own
   * definition resolver must supply their project context explicitly.
   */
  projectMemory?: string;
  /** Parent of the default Wiki. Without a configured path the CLI owns <dataDir>/wikis. */
  wikiBasePath?: string;
  /** Embed: reuse an existing manager instead of starting another Wiki. */
  wikiManager?: IWikiManager;
  /** Already authorized by the embedding host. Overrides manager-provided contributions. */
  wikiHost?: WikiHost;
  /** Owner-only callback; neither pairing nor wikiAccess grants model use. */
  wikiProviderOwner?: WikiProviderOwner;
  /** 覆盖 config.remoteAgentStreamTimeoutMs */
  remoteAgentStreamTimeoutMs?: number;
  /** 从 Wiki 加载带 MemeLoop AgentDefinition 标签的 tiddler（默认仅 default wiki） */
  wikiAgentDefinitionWikiIds?: string[];
  /** Passed to `registerNodeEnvironmentTools` (CLI default true; Electron worker often false). */
  includeVscodeCli?: boolean;
  network?: INetworkService;
  logger?: WorkflowContext['logger'];
  /** Policy for script-backed loops. Source/dynamic scripts remain opt-in. */
  loopScriptPolicy?: WorkflowContext['loopScriptPolicy'];
  /** Read host-persisted definitions at each turn boundary. */
  getAgentDefinition?: (definitionId: string) => Promise<AgentDefinition | undefined>;
  /** Device preferences for the selected workflow, before Persona overrides. */
  getWorkflowSettings?: WorkflowContext['getWorkflowSettings'];
  /** Host-owned durable goal continuation, installed before run recovery. */
  goals?: WorkflowContext['goals'];
  /** Host-owned inbox must be present before builtin tools capture their context. */
  conversationInbox?: WorkflowContext['conversationInbox'];
  /** Explicit optional title/free-model capability. */
  generateConversationTitle?: WorkflowContext['generateConversationTitle'];
  /** Host image transport and durable avatar updates, shared by local and remote turns. */
  imageTools?: WorkflowContext['imageTools'] | ((storage: FullAgentStorage) => NonNullable<WorkflowContext['imageTools']>);
  /**
   * Trust class of this node (from `--mode` / worker enrollment). Drives the
   * default script load gate: generated scripts are admitted under this
   * class's policy (plan 24.15/24.17). Defaults to `trusted` (ordinary
   * single-node mode). Ignored when `loopScriptPolicy` is provided.
   */
  trustClass?: ScriptTrustClass;
  agentToolLoop?: Partial<NodeAgentToolLoopOptions>;
  /** Share cancellation set with the host (e.g. worker `cancelAgent`). */
  conversationCancellation?: Set<string>;
  /** Persistence for loop checkpoints and model audit, never a tool queue. */
  controlStore?: ControlStore;
  /**
   * Plan §12 / 24.65: the daemon's trusted ModelGateway. Workers present
   * short-lived ModelAccessHandles instead of provider keys; the gateway
   * enforces Run/model/audience/budget/expiry and writes ModelCallRecords
   * to the ControlStore. Enabled by default when `dataDir` and a
   * ControlStore are available.
   */
  modelGateway?: {
    enabled?: boolean;
    costPerToken?: number;
    currency?: string;
    maxRequestsPerSecond?: number;
    /**
     * Immutable models exposed through the process-local managed-driver
     * surface. Each digest must identify real weights or a provider snapshot;
     * ordinary mutable aliases are intentionally not inferred.
     */
    managedModels?: ManagedModelDescriptor[];
    managedMaxConcurrentCalls?: number;
    managedMaxOutputTokens?: number;
    /**
     * Route loop model calls through the gateway (default true; plan §12.1,
     * 24.35): every chat issues a short-lived handle, is budget-enforced and
     * audited at the gateway, and the handle is revoked at call end. Set
     * false only for explicit direct-local execution; the same canonical
     * ProviderRegistry route and request preparation are still required.
     */
    routeLoops?: boolean;
    /** Budget stamped into every loop-call handle (enforced at the gateway). */
    loopBudget?: ModelAccessHandleBudget;
  };
  /** Durable metadata-only audit stream. Enabled with ControlStore by default. */
  auditTelemetry?: {
    enabled?: boolean;
    maxRecordsPerResource?: number;
    maxAttributes?: number;
  };
  /** Host policy for direct, in-process registry calls. */
  toolPolicy?: LocalToolExecutionOptions;
}

export interface NodeRuntimeResult {
  wikiConversationModels?: ReturnType<typeof createWikiProviderOwner>;
  backgroundTasks?: BackgroundTaskService;
  /**
   * Drain the runtime and close owned stores. Injected stores remain host-owned.
   */
  stop(): Promise<void>;
  runtime: MemeLoopRuntime;
  storage: FullAgentStorage;
  controlStore?: ControlStore;
  providerRegistry: ProviderRegistry;
  toolRegistry: IToolRegistry;
  /** Plugins owned by this runtime and automatically unloaded by `stop()`. */
  loadedPlugins: LoadedPlugin[];
  context: WorkflowContext;
  wikiManager?: IWikiManager;
  /** 供 RPC `memeloop.agent.getDefinitions` 使用 */
  agentDefinitions: AgentDefinition[];
  /** 与 `file.*` RPC 一致的根目录 */
  fileBaseDirResolved: string;
  /** Wiki 中 Agent 定义变更后可调用以合并进内存与 SQLite */
  refreshWikiAgentDefinitions?: () => Promise<void>;
  /** Effective trust class used for the default script load gate. */
  workerTrustClass: ScriptTrustClass;
  /**
   * Plan §12 / 24.65: daemon model gateway + handle broker. Present when
   * `dataDir` and a ControlStore are available and not disabled.
   */
  modelGateway?: NodeModelGateway;
  /** ControlStore-durable append-only audit/telemetry route. */
  managedAuditTelemetryDriver?: AuditTelemetryManagementDriver;
}

const noopNetwork: INetworkService = {
  async start() {},
  async stop() {},
};

function isPluginToolRegistry(registry: IToolRegistry): registry is IToolRegistry & PluginToolRegistry {
  return typeof registry.hasTool === 'function' &&
    typeof registry.unregisterTool === 'function' &&
    typeof (registry as Partial<PluginToolRegistry>).registerOwnedTool === 'function';
}

function isAgentRunStateStore(value: unknown): value is AgentRunStateStore {
  if (!value || typeof value !== 'object') return false;
  const store = value as Partial<AgentRunStateStore>;
  return (
    typeof store.createOrGet === 'function' &&
    typeof store.get === 'function' &&
    typeof (store as { getByRequest?: unknown }).getByRequest === 'function' &&
    typeof store.getByTurn === 'function' &&
    typeof store.transition === 'function' &&
    typeof store.claimExecution === 'function' &&
    typeof store.renewExecution === 'function' &&
    typeof store.releaseExecution === 'function' &&
    typeof store.listActive === 'function' &&
    typeof store.prune === 'function'
  );
}

const defaultLogger: NonNullable<WorkflowContext['logger']> = {
  warn: (...arguments_: unknown[]) => {
    console.warn('[memeloop-cli]', ...arguments_);
  },
  error: (...arguments_: unknown[]) => {
    console.error('[memeloop-cli]', ...arguments_);
  },
};

type DefaultToolRuntimeOptions = Omit<NodeRuntimeOptions, 'toolRegistry' | 'configureTools'> & {
  toolRegistry?: undefined;
  configureTools?: (registry: ToolRegistry) => void;
};

/**
 * Build MemeLoopRuntime + storage + LLM + IToolRegistry with optional injection for embedders (SDK).
 *
 * **CLI default:** pass `config` + `dataDir` → SQLite + `config.providers` + `ToolRegistry(config.tools)`.
 *
 * **Embed (e.g. TidGi-Desktop):** pass `storage` + `llmProvider` + optional `toolRegistry` / `configureTools` /
 * `builtinToolContext` / `wikiManager`; `config` and `dataDir` may be omitted.
 */
export function createNodeRuntime(options: DefaultToolRuntimeOptions): Promise<Omit<NodeRuntimeResult, 'toolRegistry'> & { toolRegistry: ToolRegistry }>;
export function createNodeRuntime(options: NodeRuntimeOptions): Promise<NodeRuntimeResult>;
export async function createNodeRuntime(options: NodeRuntimeOptions | DefaultToolRuntimeOptions): Promise<NodeRuntimeResult> {
  const config = options.config ?? {};
  const configuredProviders = (config.providers ?? []).map(withCatalogLimits);
  const logger = options.logger ?? defaultLogger;

  let storage: FullAgentStorage;
  let ownedStorage: SQLiteAgentStorage | undefined;
  if (options.storage) {
    storage = options.storage;
  } else {
    if (!options.dataDir) {
      throw new Error(
        'createNodeRuntime: provide `dataDir` for SQLite storage, or inject `storage`',
      );
    }
    const databasePath = path.join(options.dataDir, 'memeloop.db');
    ownedStorage = new SQLiteAgentStorage({
      filename: databasePath,
      nativeBinding: options.sqliteNativeBinding,
    });
    storage = ownedStorage;
  }

  const auditRecordAuthorizer = createAuditRecordAuthorizer();
  const ownedControlStore = !options.controlStore && options.dataDir
    ? new SQLiteControlStore({
      filename: path.join(options.dataDir, 'control.db'),
      nativeBinding: options.sqliteNativeBinding,
      authorizer: {
        authorize(request) {
          if (
            request.actor.kind !== 'admin' &&
            request.actor.kind !== 'controller' &&
            request.actor.kind !== 'verifier'
          ) {
            throw new OrchestrationError({
              code: 'FORBIDDEN',
              message: `actor '${request.actor.id}' cannot ${request.verb} ControlStore resources`,
              retryable: false,
            });
          }
          auditRecordAuthorizer(request);
        },
      },
    })
    : undefined;
  const controlStore = options.controlStore ?? ownedControlStore;

  const workerTrustClass: ScriptTrustClass = options.trustClass ?? 'trusted';
  const defaultLoopScriptPolicy: WorkflowContext['loopScriptPolicy'] = {
    // Source scripts are allowed to reach the gate; the gate applies
    // AST validation + trust-class admission before any import().
    allowSource: true,
    scriptLoadGate: createScriptLoadGate({
      authorTrust: workerTrustClass,
      requestedInterfaces: defaultRequestedInterfacesForTrustClass(workerTrustClass),
    }),
  };

  let projectMemory = options.projectMemory?.trim();
  if (projectMemory === undefined && !options.getAgentDefinition) {
    const memoryPath = path.join(process.cwd(), 'memeloop.md');
    try {
      projectMemory = fs.readFileSync(memoryPath, 'utf-8').trim();
    } catch (error: unknown) {
      // A missing project-memory file is expected for a fresh workspace. Any
      // other read failure is actionable and must remain visible to hosts.
      const code = error !== null && typeof error === 'object' && 'code' in error
        ? error.code
        : undefined;
      if (code !== 'ENOENT') {
        logger.warn?.(`failed to load project memory from '${memoryPath}'`, error);
      }
    }
  }

  const definitionById = new Map<string, AgentDefinition>();
  for (const definition of [...getBuiltinPersonas(), ...(config.agents ?? [])]) {
    definitionById.set(definition.id, validateAgentDefinition(definition));
  }

  const agentDefinitions: AgentDefinition[] = [];
  const rebuildAgentDefinitionsList = (): void => {
    agentDefinitions.length = 0;
    agentDefinitions.push(...definitionById.values());
  };
  rebuildAgentDefinitionsList();
  if (storage instanceof SQLiteAgentStorage) {
    storage.seedAgentDefinitions(agentDefinitions);
  }

  let providerRegistry: ProviderRegistry;
  let llmProvider: ILLMProvider;
  let defaultModelConfig = config.defaultModelConfig;
  const ownedProviderRegistrations: ProviderRegistration[] = [];

  if (options.llmProvider) {
    providerRegistry = options.providerRegistry ?? new ProviderRegistry();
    llmProvider = options.llmProvider;
    if (!providerRegistry.get(llmProvider.name)) {
      const modelId = defaultModelConfig?.providerId === llmProvider.name
        ? defaultModelConfig.modelId
        : llmProvider.modelId ?? 'default';
      ownedProviderRegistrations.push(providerRegistry.register(
        { ownerId: 'host/injected-provider', kind: 'host' },
        llmProvider,
        { models: [{ modelId, wireModelId: modelId, apiMode: 'chat-completions' }] },
      ));
    }
    defaultModelConfig ??= {
      providerId: llmProvider.name,
      modelId: providerRegistry.getConfig(llmProvider.name)?.models[0]?.modelId ??
        llmProvider.modelId ?? 'default',
    };
  } else {
    providerRegistry = options.providerRegistry ?? new ProviderRegistry();
    ownedProviderRegistrations.push(
      ...await registerProvidersFromConfig(
        providerRegistry,
        configuredProviders,
      ),
    );
    if (providerRegistry.list().length === 0 && !options.resolvePeerModelRoute) {
      throw new Error('createNodeRuntime: at least one configured exact provider/model route is required');
    }
    if (defaultModelConfig && (!defaultModelConfig.ownerPeerId || defaultModelConfig.ownerPeerId === options.localNodeId)) {
      providerRegistry.resolve(defaultModelConfig.providerId, defaultModelConfig.modelId);
    }
    llmProvider = providerRegistry.list().length ? createRegistryRoutedProvider(providerRegistry) : createUnconfiguredLLMProvider();
  }

  const toolRegistry: IToolRegistry = options.toolRegistry ?? new ToolRegistry(config.tools);
  const hookRegistry = new HookRegistry();
  const loopRegistry = new LoopRegistryImpl();
  const schemaRegistry = new ToolSchemaRegistry();
  const promptPlugins: Map<string, PromptConcatTool> = toolRegistry.getPromptPlugins?.() ??
    new Map<string, PromptConcatTool>();

  if (options.configureTools) {
    if (options.toolRegistry) options.configureTools(toolRegistry);
    else if (toolRegistry instanceof ToolRegistry) options.configureTools(toolRegistry);
  }

  const conversationCancellation = options.conversationCancellation ?? new Set<string>();
  const network = options.network ?? noopNetwork;
  const terminalManager = options.terminalManager;

  const { sessionCheckpoint, ...agentToolLoopOverrides } = options.agentToolLoop ?? {};
  const checkpointDirectory = sessionCheckpoint?.directory ??
    (sessionCheckpoint?.enabled && options.dataDir
      ? path.join(options.dataDir, 'sessions')
      : undefined);
  const checkpointStore = sessionCheckpoint?.store ??
    (checkpointDirectory ? new FileCheckpointStore({ directory: checkpointDirectory }) : undefined);

  const agentToolLoopConfig: CoreAgentToolLoopOptions = {
    ...agentToolLoopOverrides,
    autoCompact: options.agentToolLoop?.autoCompact ?? {
      recentTurnsToKeep: 32,
      maxTokens: 128_000,
    },
    waitForTerminalSession: options.agentToolLoop?.waitForTerminalSession ??
      (terminalManager
        ? async sessionId => {
          const { exitCode } = await terminalManager.waitForCompletion(sessionId);
          return { exitCode, truncatedOutput: terminalManager.getOutputText(sessionId, { tailChars: 12_000 }) };
        }
        : undefined),
  };

  if (sessionCheckpoint) {
    agentToolLoopConfig.sessionCheckpoint = {
      enabled: sessionCheckpoint.enabled,
      store: checkpointStore,
    };
  }

  const agentProfileRegistry = new AgentProfileRegistry();

  const syncNodeId = (options.localNodeId ?? 'memeloop-local').trim() || 'memeloop-local';
  let managedAuditTelemetryDriver: AuditTelemetryManagementDriver | undefined;
  let createManagedAuditRequest:
    | (<T>(input: {
      method: string;
      payload: T;
      resource: {
        apiVersion: string;
        kind: string;
        metadata: {
          name: string;
          uid: string;
          generation: number;
        };
      };
      idempotencyKey: string;
      payloadFields: string[];
    }) => DriverRequestEnvelope<T>)
    | undefined;
  if (controlStore && options.auditTelemetry?.enabled !== false) {
    const auditCapability = `capability:audit:${randomBytes(32).toString('hex')}`;
    const auditSession = `node-audit:${syncNodeId}:${randomBytes(16).toString('hex')}`;
    const auditActor = {
      id: `controller/audit-${syncNodeId}`,
      kind: 'controller' as const,
    };
    const buildAuditRequest = createDriverRequestBuilder({
      actor: auditActor,
      sessionId: auditSession,
      capabilityHandleRef: auditCapability,
      controller: 'audit',
      deadlineMs: 60_000,
    });
    createManagedAuditRequest = <T>(input: {
      method: string;
      payload: T;
      resource: {
        apiVersion: string;
        kind: string;
        metadata: {
          name: string;
          uid: string;
          generation: number;
        };
      };
      idempotencyKey: string;
      payloadFields: string[];
    }): DriverRequestEnvelope<T> =>
      buildAuditRequest({
        method: input.method,
        payload: input.payload,
        resource: input.resource,
        fencingEpoch: Math.max(1, input.resource.metadata.generation),
        idempotencyKey: input.idempotencyKey,
        payloadSchema: {
          apiVersion: `drivers.memeloop.io/${input.method}/v1alpha1`,
          fields: input.payloadFields,
        },
      });
    managedAuditTelemetryDriver = createControlStoreAuditTelemetryAdapter({
      store: controlStore,
      name: `${syncNodeId}-audit`,
      persistence: 'host',
      authorizeRequest: (request) =>
        request.capabilityHandleRef === auditCapability &&
        request.session?.id === auditSession &&
        request.actor.id === auditActor.id,
      ...(options.auditTelemetry?.maxRecordsPerResource !== undefined
        ? {
          maxRecordsPerResource: options.auditTelemetry.maxRecordsPerResource,
        }
        : {}),
      ...(options.auditTelemetry?.maxAttributes !== undefined
        ? { maxAttributes: options.auditTelemetry.maxAttributes }
        : {}),
      threatAssumptions: [
        'the ControlStore, append lease, daemon capability, request factory, and host clock are trusted',
        'records contain bounded metadata and digests only; raw prompts, outputs, tool arguments, and credentials are excluded',
      ],
    });
  }

  const runStateStore = options.runStateStore ?? (isAgentRunStateStore(storage) ? storage : undefined);
  if (!runStateStore) {
    throw new Error(
      'createNodeRuntime: storage must implement AgentRunStateStore or runStateStore must be injected',
    );
  }
  // Mark only this dedicated resolver. A wrapper merging local tools must not
  // copy the route by spreading properties, or change the registry's policy.
  const pairedResolver = options.pairedConversationTools && workerTrustClass === 'trusted'
    ? createPairedConversationToolsResolver(runStateStore, syncNodeId, options.pairedConversationTools)
    : undefined;
  const configuredWikiPath = options.wikiBasePath ?? config.wikiPath;
  const wikiBasePath = configuredWikiPath ?? (options.dataDir && path.join(options.dataDir, 'wikis'));
  const agentWiki = !configuredWikiPath && !options.wikiManager && !options.wikiHost;
  const wikiManager = workerTrustClass === 'trusted'
    ? options.wikiManager ?? (wikiBasePath && !options.wikiHost ? new TiddlyWikiWikiManager(wikiBasePath, { logger, agentWiki }) : undefined)
    : undefined;
  // The private agent Wiki only exposes data tools, never executable contributions.
  const wikiAccess = config.wikiAccess ?? (agentWiki ? 'trusted' : 'read');
  // tools.on(nodeId) sees the registry only. Keep ordinary tools there on paired
  // nodes too, and let the per-run resolver add only non-conflicting contributions.
  const registerLocalKnowledge = !!wikiManager && !options.wikiHost;
  const permitsWikiTool = (name: string) =>
    !(registerLocalKnowledge && (toolRegistry.hasTool?.(name) ?? toolRegistry.getTool(name) !== undefined)) &&
    (!(toolRegistry instanceof ToolRegistry) || toolRegistry.permits(name));
  const wikiLifetime = new AbortController();
  const loadWikiHost = () => options.wikiHost ?? (agentWiki ? undefined : wikiManager?.getWikiHost?.('default', wikiAccess));
  const wikiConversationModels = workerTrustClass === 'trusted' && options.wikiProviderOwner && (options.wikiHost || wikiManager?.getWikiHost)
    ? createWikiProviderOwner(loadWikiHost, options.wikiProviderOwner, wikiLifetime.signal)
    : undefined;
  const localWiki = workerTrustClass === 'trusted' && (options.wikiHost || wikiManager?.getWikiHost)
    ? createLocalWikiHost(
      loadWikiHost,
      runStateStore,
      syncNodeId,
      !pairedResolver,
      permitsWikiTool,
      storage,
    )
    : undefined;
  if (localWiki) Object.defineProperty(localWiki.resolveConversationTools, 'executionRoute', { value: 'local-host' });
  const pairedWiki = pairedResolver
    ? { resolveConversationTools: restrictPairedWikiTools(pairedResolver, permitsWikiTool), resolveWorkflowHookHandlers: pairedResolver.resolveHooks }
    : undefined;
  if (pairedWiki) Object.defineProperty(pairedWiki.resolveConversationTools, 'executionRoute', { value: 'paired-rpc' });
  const wikiBindings = localWiki && pairedWiki
    ? routeWikiHosts(runStateStore, syncNodeId, localWiki, pairedWiki)
    : localWiki ?? pairedWiki;
  const fileBaseResolved = path.resolve(options.fileBaseDir ?? config.fileBaseDir ?? process.cwd());
  let registeredFileRead: unknown;
  const invokeEnvironmentTool = async <T>(
    invocation: ToolInvocationContext | undefined,
    execute: (current?: ToolInvocationContext) => T | Promise<T>,
  ): Promise<T> => {
    invocation?.signal?.throwIfAborted();
    if (invocation && workerTrustClass === 'trusted' && consumeScriptDeviceInvocation(invocation)) return execute(invocation);
    // Standalone chat/print and local SDK calls do not create a durable run.
    // The ordinary daemon always supplies the pairing port and a run identity.
    if (!invocation?.runId) {
      if (options.pairedConversationTools) throw new Error('Environment tool requires an active run');
      return execute(invocation);
    }
    const { runId, conversationId } = invocation;
    // Subscribe before reading the run so cancellation cannot slip between lookup and launch.
    const lifetime = new AbortController();
    const signal = invocation.signal ? AbortSignal.any([invocation.signal, lifetime.signal]) : lifetime.signal;
    const unsubscribe = runtime.subscribeToUpdates(conversationId, update => {
      if (update.type === 'cancelled' && (!update.runId || update.runId === runId)) lifetime.abort();
    });
    try {
      const run = await runStateStore.get(runId);
      signal.throwIfAborted();
      if (
        !run || run.runId !== runId || run.conversationId !== conversationId ||
        run.state !== 'running' || run.cancelRequestedAt !== undefined || run.finishedAt !== undefined || !run.requestPeerId
      ) throw new Error('Environment tool requires an active run');
      // Transport grants are not local pairing. Recheck after host approval.
      if (run.requestPeerId !== syncNodeId) {
        const peer = options.pairedConversationTools?.getTrustedDevice(run.requestPeerId);
        if (
          workerTrustClass !== 'trusted' || peer?.trustMode !== 'local-pairing' ||
          peer.peerId !== run.requestPeerId || peer.revokedAt !== undefined || peer.locallyUnpaired
        ) throw new Error('Environment tool requires a trusted paired requester');
      }
      return await execute({ ...invocation, signal });
    } finally {
      unsubscribe();
    }
  };
  // Builtin tools bind the current invocation to the receiver, not to script arguments.
  const importArtifact: WorkflowContext['importArtifact'] = workerTrustClass === 'trusted' && storage instanceof SQLiteAgentStorage
    ? async function(this: BuiltinToolContext, input) {
      const { conversationId, signal } = input;
      if (this.activeToolConversationId !== conversationId) throw new Error('Artifact requires the current conversation');
      return invokeEnvironmentTool({ conversationId, runId: this.activeToolRunId, signal }, async current => {
        const signal = current?.signal;
        await assertArtifactReadAllowed(context, registeredFileRead, options.toolPolicy?.admission, conversationId, input.path, signal);
        try {
          const folder = (await storage.getConversationMeta(conversationId))?.folder;
          return await storage.importAttachmentFromPath(input.path, {
            fileBaseDir: folder?.nodeId === syncNodeId ? folder.path : fileBaseResolved,
            signal,
          });
        } catch (error) {
          signal?.throwIfAborted();
          // Never disclose the resolved host path in a tool result.
          if (error instanceof Error && /^attachment_[a-z_]+$/u.test(error.message)) throw error;
          throw new Error('Cannot import artifact from the authorized workspace');
        }
      });
    }
    : undefined;
  const backgroundTasks = options.allowBackgroundTasks !== false && storage instanceof SQLiteAgentStorage && workerTrustClass === 'trusted'
    ? new BackgroundTaskService({
      nodeId: syncNodeId,
      store: storage.backgroundTaskStore,
      deliver: event => runtime.deliverBackgroundEvent(event),
      readReceipt: createTerminalReceiptReader(storage),
      restart: async task => {
        // A bound attempt can only be settled by its receipt, never restarted.
        if (!terminalManager || task.resourceId || !task.restart || options.toolPolicy?.admission || !toolRegistry.canCallFromScript?.('terminal-start')) return;
        const meta = await storage.getConversationMeta(task.conversationId);
        if (!meta || upgradeToolExclusions(meta.disabledTools).includes('terminal-start') || (meta.lifecycle && meta.lifecycle.state !== 'active')) return;
        return createTerminalRestartWork(terminalManager, { storage, nodeId: syncNodeId }, task);
      },
      onError: error => logger.warn?.('Background task error', { error }),
    })
    : undefined;
  const context: WorkflowContext = {
    backgroundTasks,
    storage,
    llmProvider,
    modelProviderRegistry: providerRegistry,
    defaultModelConfig,
    preflightAgentRun: createProviderPreflight(providerRegistry),
    localNodeId: syncNodeId,
    tools: toolRegistry,
    scriptDevices: workerTrustClass === 'trusted' ? options.scriptDevices : undefined,
    authorizeScriptDevice: options.scriptDevices && options.pairedConversationTools
      ? invocation => invokeEnvironmentTool(invocation, () => undefined)
      : undefined,
    resolveConversationTools: wikiBindings?.resolveConversationTools,
    resolveWorkflowHookHandlers: wikiBindings?.resolveWorkflowHookHandlers,
    onModelRequest: workerTrustClass === 'trusted' ? options.onModelRequest : undefined,
    syncAdapters: [],
    network,
    hooks: hookRegistry,
    loopRegistry,
    toolSchemas: schemaRegistry,
    promptPlugins,
    agentProfiles: agentProfileRegistry,
    loopCheckpoints: controlStore
      ? createControlStoreLoopCheckpointStore(controlStore, {
        id: `controller/${(options.localNodeId ?? 'memeloop-local').trim() || 'memeloop-local'}`,
        kind: 'controller',
      })
      : undefined,
    logger,
    loopScriptPolicy: options.loopScriptPolicy ?? defaultLoopScriptPolicy,
    goals: options.goals,
    conversationInbox: options.conversationInbox,
    generateConversationTitle: options.generateConversationTitle,
    importArtifact,
    imageTools: typeof options.imageTools === 'function' ? options.imageTools(storage) : options.imageTools,
    agentToolLoop: agentToolLoopConfig,
    conversationCancellation,
    getWorkflowSettings: options.getWorkflowSettings,
    resolveAgentDefinition: async (definitionId, resolution) => {
      resolution?.signal?.throwIfAborted();
      const resolved = options.getAgentDefinition
        ? await options.getAgentDefinition(definitionId)
        : definitionById.get(definitionId) ?? await storage.getAgentDefinition(definitionId);
      let definition: AgentDefinition;
      if (resolved) {
        definition = options.getAgentDefinition ? validateAgentDefinition(resolved) : resolved;
      } else {
        // Resolve registry roles here so the core fallback cannot bypass chat and host exclusions.
        const role = agentProfileRegistry.getAgentProfile(definitionId);
        if (!role) return null;
        definition = agentDefinitionForRole(role);
      }
      const conversation = resolution?.conversationId ? await storage.getConversationMeta(resolution.conversationId) : null;
      resolution?.signal?.throwIfAborted();
      if (conversation?.lifecycle && conversation.lifecycle.state !== 'active') return null;
      // Creation resolves the definition before its first metadata event exists.
      // Once persisted, the conversation must retain its explicit identity.
      if (conversation && conversation.definitionId !== definitionId) throw new Error('conversation_definition_changed');
      const denied = toolRegistry instanceof ToolRegistry ? toolRegistry.deniedToolIds() : [];
      return conversationDefinition(definition, conversation, denied, resolution?.conversationId ? projectMemory : undefined);
    },
  };

  const runLocalAgent = createAgentToolLoopRunner(context);

  const embedBuiltin = options.builtinToolContext ?? {};
  // Leave the total wait unset unless the host explicitly limits remote turns.
  const streamTimeout = options.remoteAgentStreamTimeoutMs ??
    embedBuiltin.remoteAgentStreamTimeoutMs ??
    config.remoteAgentStreamTimeoutMs;

  const builtinToolContext: BuiltinToolContext = {
    ...context,
    localNodeId: embedBuiltin.localNodeId ?? syncNodeId,
    runLocalAgent,
    getPeers: embedBuiltin.getPeers,
    sendRpcToNode: embedBuiltin.sendRpcToNode,
    mcpCallRemote: embedBuiltin.mcpCallRemote,
    remoteAgentStreamTimeoutMs: streamTimeout,
    notifyAskQuestion: embedBuiltin.notifyAskQuestion,
  };
  const promptPluginsBeforeBuiltinRegistration = new Set(promptPlugins.keys());
  try {
    registerBuiltinTools(toolRegistry, builtinToolContext);
  } catch (error) {
    try {
      loopRegistry.reset();
    } finally {
      for (const key of [...promptPlugins.keys()]) {
        if (!promptPluginsBeforeBuiltinRegistration.has(key)) promptPlugins.delete(key);
      }
    }
    throw error;
  }
  const ownedPromptPluginEntries = new Map(
    [...promptPlugins].filter(([key]) => !promptPluginsBeforeBuiltinRegistration.has(key)),
  );

  let refreshWikiAgentDefinitions: (() => Promise<void>) | undefined;

  if (wikiManager && !agentWiki) {
    const currentWikiManager = wikiManager;
    const wikiIds = options.wikiAgentDefinitionWikiIds?.length && options.wikiAgentDefinitionWikiIds.length > 0
      ? options.wikiAgentDefinitionWikiIds
      : ['default'];
    const loadWikiAgentDefinitions = async () => {
      for (const wid of wikiIds) {
        const defs = await currentWikiManager.listAgentDefinitionsFromWiki(wid);
        for (const d of defs) {
          definitionById.set(d.id, validateAgentDefinition(d));
        }
      }
      rebuildAgentDefinitionsList();
      if (storage instanceof SQLiteAgentStorage) {
        storage.seedAgentDefinitions(agentDefinitions);
      }
    };
    refreshWikiAgentDefinitions = () => {
      for (const wid of wikiIds) currentWikiManager.clearWikiCache(wid);
      if (localWiki && !wikiIds.includes('default')) currentWikiManager.clearWikiCache('default');
      return loadWikiAgentDefinitions();
    };
    // A live host may already have unpublished changes. Only an explicit refresh invalidates it.
    void (localWiki ? loadWikiAgentDefinitions() : refreshWikiAgentDefinitions()).catch((error: unknown) => {
      context.logger?.warn?.('wiki agent definitions load failed', error);
    });
  }

  let disposeNodeEnvironmentTools: () => void;
  try {
    disposeNodeEnvironmentTools = registerNodeEnvironmentTools(toolRegistry, {
      backgroundTasks,
      scriptAccess: workerTrustClass === 'trusted' ? undefined : 'disabled',
      invoke: invokeEnvironmentTool,
      terminalManager: options.terminalManager,
      fileBaseDir: fileBaseResolved,
      wikiManager: registerLocalKnowledge ? wikiManager : undefined,
      wikiAccess: wikiManager?.getWikiHost ? wikiAccess : config.wikiAccess,
      wikiDefaultId: 'default',
      includeVscodeCli: options.includeVscodeCli !== false,
      storage,
      nodeId: syncNodeId,
    });
    registeredFileRead = context.tools.getTool('file-read');
  } catch (error) {
    try {
      loopRegistry.reset();
    } finally {
      for (const [key, value] of ownedPromptPluginEntries) {
        if (promptPlugins.get(key) === value) promptPlugins.delete(key);
      }
    }
    throw error;
  }

  let pluginLoader: PluginLoader | undefined;
  let loadedPlugins: LoadedPlugin[] = [];
  if (options.plugins?.enabled === true) {
    if (!options.plugins.allowedPluginPaths || options.plugins.allowedPluginPaths.length === 0) {
      throw new Error(
        'createNodeRuntime: plugin loading requires a non-empty exact allowedPluginPaths allowlist',
      );
    }
    if (!isPluginToolRegistry(toolRegistry)) {
      throw new Error(
        'createNodeRuntime: plugin loading requires toolRegistry.hasTool() and toolRegistry.unregisterTool()',
      );
    }
    pluginLoader = new PluginLoader({
      registryManager: new PluginRegistryManager({
        hookRegistry,
        schemaRegistry,
      }),
      apiOptions: {
        toolRegistry,
        agentProfileRegistry,
        loopRegistry,
        providerRegistry,
        logger: {
          debug: (message, ...arguments_) => logger.debug?.(message, ...arguments_),
          info: (message, ...arguments_) => logger.info?.(message, ...arguments_),
          warn: (message, ...arguments_) => logger.warn?.(message, ...arguments_),
          error: (message, ...arguments_) => logger.error?.(message, ...arguments_),
        },
      },
    });
    loadedPlugins = await loadAllPlugins(
      {
        loader: pluginLoader,
        allowedPluginPaths: options.plugins.allowedPluginPaths,
        onError: (error, source) => {
          logger.warn?.(`plugin load failed: ${source}`, error);
        },
      },
      options.plugins.projectRoot,
    );
  }

  installLocalToolPolicy(hookRegistry, workerTrustClass, options.toolPolicy);

  // Include plugin roles as well as built-ins. Explicit host policy still takes precedence.
  const perAgent = Object.fromEntries(agentProfileRegistry.listAgentProfiles().map(profile => [profile.id, profile.permissions]));
  agentToolLoopConfig.toolPermissions = {
    default: 'allow',
    rules: [],
    ...agentToolLoopOverrides.toolPermissions,
    perAgent: { ...perAgent, ...agentToolLoopOverrides.toolPermissions?.perAgent },
  };

  // Build the exact provider routes used by the local model gateway.
  const configuredModels: ModelClassSpec[] = configuredProviders.flatMap((entry) =>
    entry.models.map((route) => {
      const model = entry.catalogProvider?.models.find(candidate => candidate.id === route.modelId);
      return {
        provider: entry.providerId,
        model: route.wireModelId,
        ...(route.limit?.context ? { contextWindow: route.limit.context } : {}),
        ...(route.limit?.output ? { maxOutputTokens: route.limit.output } : {}),
        ...(model?.toolCall !== undefined
          ? { capabilities: { toolUse: model.toolCall } }
          : {}),
        ...(model?.modalities?.input
          ? {
            modalities: model.modalities.input.flatMap(modality =>
              modality === 'image'
                ? ['vision' as const]
                : modality === 'text' || modality === 'audio'
                ? [modality]
                : []
            ),
          }
          : {}),
      };
    })
  );
  const registryModels: ModelClassSpec[] = providerRegistry.listConfigs().flatMap(config =>
    config.models.map(route => ({
      provider: config.providerId,
      model: route.wireModelId,
      ...(route.limit?.context ? { contextWindow: route.limit.context } : {}),
      ...(route.limit?.output ? { maxOutputTokens: route.limit.output } : {}),
    }))
  );
  // `ILLMProvider.model` is often an AI SDK model factory/object. It is a
  // runtime capability, not serializable orchestration metadata. Persist only
  // the explicit modelId (or a stable host/provider fallback) in ModelClass.
  const advertisedModelId = llmProvider.modelId ??
    (typeof llmProvider.model === 'string' ? llmProvider.model : undefined) ??
    (defaultModelConfig && (!defaultModelConfig.ownerPeerId || defaultModelConfig.ownerPeerId === syncNodeId)
      ? providerRegistry.resolve(
        defaultModelConfig.providerId,
        defaultModelConfig.modelId,
      ).wireModelId
      : undefined) ??
    llmProvider.name ??
    'default';
  const advertisedModels = providerRegistry.list().length === 0
    ? []
    : configuredModels.length > 0
    ? configuredModels
    : registryModels.length > 0
    ? registryModels
    : [{ provider: llmProvider.name, model: advertisedModelId }];
  const advertisedRoutes = providerRegistry.listConfigs().flatMap(config =>
    config.models.map(route => ({
      modelClassName: modelClassNameForSpec({ provider: config.providerId, model: route.wireModelId }),
      providerId: config.providerId,
      logicalModelId: route.modelId,
      wireModelId: route.wireModelId,
      apiMode: route.apiMode,
    }))
  );
  // Plan §12 / 24.65: the daemon's trusted ModelGateway. The executor holds
  // the provider credentials inside the daemon; workers receive short-lived
  // handles from the broker and never see provider keys (24.35).
  let modelGateway: NodeModelGateway | undefined;
  let peerGateway: ReturnType<typeof createPeerModelGateway> | undefined;
  if (controlStore && options.dataDir && options.modelGateway?.enabled !== false) {
    const localExecutor = createModelProviderDriverFromLLMProvider(llmProvider, {
      models: advertisedModels,
      routes: advertisedRoutes,
    });
    if (options.resolvePeerModelRoute) peerGateway = createPeerModelGateway(localExecutor);
    modelGateway = createNodeModelGateway({
      dataDir: options.dataDir,
      nodeId: syncNodeId,
      actor: { id: `controller/model-gateway-${syncNodeId}`, kind: 'controller' },
      controlStore,
      executor: peerGateway?.executor ?? localExecutor,
      ...(options.modelGateway?.costPerToken !== undefined ? { costPerToken: options.modelGateway.costPerToken } : {}),
      ...(options.modelGateway?.currency !== undefined ? { currency: options.modelGateway.currency } : {}),
      ...(options.modelGateway?.maxRequestsPerSecond !== undefined
        ? { maxRequestsPerSecond: options.modelGateway.maxRequestsPerSecond }
        : {}),
      ...(options.modelGateway?.managedModels !== undefined
        ? { managedModels: options.modelGateway.managedModels }
        : {}),
      ...(options.modelGateway?.managedMaxConcurrentCalls !== undefined
        ? {
          managedMaxConcurrentCalls: options.modelGateway.managedMaxConcurrentCalls,
        }
        : {}),
      ...(options.modelGateway?.managedMaxOutputTokens !== undefined
        ? {
          managedMaxOutputTokens: options.modelGateway.managedMaxOutputTokens,
        }
        : {}),
      ...(managedAuditTelemetryDriver && createManagedAuditRequest
        ? {
          async onRecorded(record, resource) {
            const phase = record.status.phase ?? 'Failed';
            await managedAuditTelemetryDriver.appendAudit(
              createManagedAuditRequest({
                method: 'audit.append',
                payload: {
                  policyDigest: record.spec.policyDigest ??
                    sha256DriverValue({ policy: 'model-gateway' }),
                  effect: 'execute' as const,
                  provenance: {
                    source: 'gateway' as const,
                    producer: 'model-gateway',
                    subject: `model-call/${resource.metadata.uid}`,
                  },
                  attributes: {
                    modelClass: record.spec.modelClassRef.name,
                    phase,
                  },
                  action: 'model.generate',
                  outcome: phase === 'Completed'
                    ? 'success' as const
                    : phase === 'Cancelled'
                    ? 'denied' as const
                    : 'failure' as const,
                  ...(record.status.error?.code
                    ? { reasonCode: record.status.error.code }
                    : {}),
                },
                resource,
                idempotencyKey: `${resource.metadata.uid}:model-gateway:${phase}`,
                payloadFields: [
                  'policyDigest',
                  'effect',
                  'provenance',
                  'attributes',
                  'action',
                  'outcome',
                  'reasonCode',
                ],
              }),
            );
          },
        }
        : {}),
      onError: (error) => logger.warn?.('model gateway error', error),
    });
  }

  // Plan §12.1 / 24.35: route loop model calls through the gateway by
  // default. Explicit direct-local execution remains available for trusted
  // embedders, but still uses the canonical provider registry and prepared
  // request route; all execution uses the canonical request construction path.
  if (options.resolvePeerModelRoute) {
    const resolvePeer = options.resolvePeerModelRoute;
    context.resolvePeerModelRoute = async (selection, conversationId) => {
      if (!selection.ownerPeerId || selection.ownerPeerId === syncNodeId) return undefined;
      const route = await resolvePeer(selection, conversationId);
      if (!route?.remote || route.ownerPeerId !== selection.ownerPeerId || route.providerId !== selection.providerId || route.modelId !== selection.modelId) {
        throw new Error('peer_model_selection_mismatch');
      }
      if (!peerGateway || !modelGateway) throw new Error('peer_model_gateway_required');
      return peerGateway.bind(route, modelGateway, options.modelGateway?.loopBudget);
    };
  }
  if (modelGateway && advertisedModels.length && options.modelGateway?.routeLoops !== false) {
    const primaryAdvertisement = advertisedModels[0];
    const rawModelName = llmProvider.modelId ??
      (typeof llmProvider.model === 'string' ? llmProvider.model : undefined) ??
      primaryAdvertisement?.model;
    const modelClassName = primaryAdvertisement
      ? modelClassNameForSpec(primaryAdvertisement)
      : 'default';
    const gatewayMediatedProvider = createGatewayMediatedLLMProvider({
      gateway: modelGateway.gateway,
      broker: modelGateway.broker,
      modelClassRef: { apiVersion: MODEL_CLASS_API_VERSION, kind: MODEL_CLASS_KIND, name: modelClassName },
      name: llmProvider.name,
      modelId: typeof rawModelName === 'string' ? rawModelName : modelClassName,
      model: llmProvider.model,
      resolveModelForRequest(request) {
        const route = providerRegistry.resolve(request.providerId, request.logicalModelId);
        if (
          request.wireModelId !== route.wireModelId ||
          request.apiMode !== route.apiMode
        ) throw new Error('gateway request route does not match the exact provider registry route');
        const selected = advertisedModels.find(model => model.provider === route.providerId && model.model === route.wireModelId);
        if (!selected) {
          throw new OrchestrationError({
            code: 'INVALID',
            message: `requested model '${route.providerId}/${route.modelId}' is not advertised by this runtime`,
            retryable: false,
          });
        }
        return {
          modelClassRef: {
            apiVersion: MODEL_CLASS_API_VERSION,
            kind: MODEL_CLASS_KIND,
            name: modelClassNameForSpec(selected),
          },
          ...(selected.digest !== undefined ? { modelDigest: selected.digest } : {}),
        };
      },
      ...(options.modelGateway?.loopBudget !== undefined ? { budget: options.modelGateway.loopBudget } : {}),
    });
    context.llmProvider = gatewayMediatedProvider;
    context.modelProviderRegistry = routeProvidersThrough(
      providerRegistry,
      gatewayMediatedProvider,
    );
  }

  // Runtime construction snapshots and isolates its framework context. Finish
  // all host-side model routing first so every entry point (including worker
  // child agents) observes the same gateway-mediated provider.
  context.resolveModelBindings = async () => ({
    modelProviderRegistry: context.modelProviderRegistry,
    defaultModelConfig: options.resolveDefaultModelConfig
      ? await options.resolveDefaultModelConfig()
      : context.defaultModelConfig,
  });
  // Synchronous SQLite busy waits (5s each) can stack across the two stores
  // before the event loop gets a chance to run the renewal timer.
  const runtime = createMemeLoopRuntime(context, {
    runStateStore,
    ...(ownedControlStore || ownedStorage ? { executionLeaseMs: 60_000 } : {}),
  });
  assertRuntimeChildAgent(runtime);

  const lifecycle = createRuntimeLifecycle({
    // Runtime disposal is the ingress fence: it rejects new SDK/RPC work,
    // cancels active runs, and waits for their drains before capabilities
    // and stores are unloaded.
    disposeRuntime: async () => {
      await backgroundTasks?.shutdown();
      await runtime.dispose();
    },
    unloadPlugins: () => pluginLoader?.unloadAllPlugins(),
    disposeComponents: [
      () => {
        if (!options.wikiManager) wikiManager?.clearWikiCache();
      },
      () => {
        disposeNodeEnvironmentTools();
      },
      () => {
        loopRegistry.reset();
      },
      () => {
        hookRegistry.clearHooks();
      },
      () => {
        schemaRegistry.clear();
      },
      () => {
        agentProfileRegistry.reset();
      },
      () => {
        for (const [key, value] of ownedPromptPluginEntries) {
          if (promptPlugins.get(key) === value) promptPlugins.delete(key);
        }
      },
      () => {
        for (const registration of ownedProviderRegistrations) registration.dispose();
      },
    ],
    closeControlStore: () => ownedControlStore?.close(),
    closeStorage: () => ownedStorage?.close(),
  });
  const stop = (): Promise<void> => {
    wikiLifetime.abort();
    return lifecycle.stop();
  };
  return {
    stop,
    runtime,
    backgroundTasks,
    storage,
    controlStore,
    providerRegistry,
    toolRegistry,
    loadedPlugins,
    context,
    wikiManager,
    wikiConversationModels,
    agentDefinitions,
    fileBaseDirResolved: fileBaseResolved,
    refreshWikiAgentDefinitions,
    workerTrustClass,
    modelGateway,
    managedAuditTelemetryDriver,
  };
}
