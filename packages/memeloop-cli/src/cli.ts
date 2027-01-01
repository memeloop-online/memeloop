#!/usr/bin/env node
/**
 * memeloop-cli CLI
 *
 * Commands / 命令：
 *   memeloop          Interactive AI chat TUI (default) / 交互式 AI 聊天（默认）
 *   memeloop config   Configuration TUI (providers, node, cloud)
 *                     配置 TUI（提供商、节点状态、云注册）
 *   memeloop start    Launch node daemon / 启动节点守护进程
 */

import { packWikiResponse, serveWikiRequest, type WikiWebRequest, wikiWebRpc } from '@memeloop/tiddlywiki/node';
import { Command } from 'commander';
import { Cron } from 'croner';
import { registerAcp } from './acp/command.js';

import {
  CONVERSATION_TOOLS_RPC_REGISTRATIONS,
  createAgentDeviceRpcClient,
  type createAgentRuntimeDeviceRpcHandler,
  createBackgroundNode,
  createPairedConversationToolsBridge,
  createPairedScriptDevices,
  createScheduledTaskRpcHandler,
  DEVICE_PAIRING_INVITE_TTL_MS,
  type DeviceAuthorizer,
  type DeviceCapabilities,
  type DeviceCloudCommitFence,
  type DeviceConnectionGrant,
  encodeDevicePairingInvite,
  LocalTrustDeviceAuthorizer,
  resolveAgentModelRoute,
  type ScheduledAgentTaskStore,
  type ScheduledTaskExecutionStore,
  type TrustedDeviceRecord,
} from 'memeloop';
import { createDeviceModelStreamHandler, listExecutionModelAccounts, resolvePeerModelRoute } from 'memeloop/device-network';
import { parseBoundedIntegerOption } from './cliOptionParsing.js';
import { getDefaultConfigPath, loadConfig } from './config.js';
import { createDaemonAgentRpcHandler, createDaemonArtifactStream, createDaemonPromptInspection } from './deviceNetwork/daemonAgentRpc.js';
import { runDeviceControl } from './deviceNetwork/daemonControl.js';
import { withDaemonControl } from './deviceNetwork/daemonControlServer.js';
import { startDaemonPairing } from './deviceNetwork/daemonPairing.js';
import {
  CliCloudConnection,
  CloudDeviceAuthorizer,
  createCliDeviceNetworkService,
  createSignedDevicePairingInvite,
  DeviceCloudClient,
  getDefaultDeviceIdentityPath,
  loadOrCreateDeviceIdentity,
  locallyPairedRecord,
  MutableDeviceAuthorizer,
  pairWithInviteFile,
} from './deviceNetwork/index.js';
import { createCliScriptToolsRpcHandler } from './deviceNetwork/scriptTools.js';
import { type CliCloudDirectorySnapshotTrustStore, deviceTrustStorePath, FileDeviceTrustStore } from './deviceNetwork/trustStore.js';
import { MEMELOOP_CLI_VERSION } from './remote/bootstrap.js';
import { PROVIDER_CREDENTIAL_RESOLVED_CAPABILITY } from './runtime/providerPreflight.js';
import { createScheduleHandoff } from './runtime/scheduleHandoff.js';

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return typeof error === 'string' ? error : '';
}

class CachedCliDeviceTrustStore implements CliCloudDirectorySnapshotTrustStore {
  public onRevoke?: (peerId: string) => void;
  private readonly records = new Map<string, TrustedDeviceRecord>();

  public localRecords(): TrustedDeviceRecord[] {
    return [...this.records.values()];
  }

  constructor(private readonly store: FileDeviceTrustStore) {}

  public async loadTrustedDevices(): Promise<TrustedDeviceRecord[]> {
    const records = await this.store.loadTrustedDevices();
    this.records.clear();
    for (const record of records) {
      this.records.set(record.peerId, record);
    }
    return records;
  }

  public async saveTrustedDevice(record: TrustedDeviceRecord): Promise<void> {
    if (record.trustMode !== 'local-pairing' || record.revokedAt !== undefined) this.onRevoke?.(record.peerId);
    await this.store.saveTrustedDevice(record);
    this.records.set(record.peerId, record);
  }

  public async removeTrustedDevice(peerId: string): Promise<void> {
    this.onRevoke?.(peerId);
    this.records.delete(peerId);
    await this.store.removeTrustedDevice(peerId);
  }

  public getTrustedDevice(peerId: string): TrustedDeviceRecord | undefined {
    return this.records.get(peerId);
  }

  public commitCloudAccountSnapshot(
    records: readonly TrustedDeviceRecord[],
    fence: DeviceCloudCommitFence,
  ): readonly TrustedDeviceRecord[] | undefined {
    const committed = this.store.commitCloudAccountSnapshot(records, fence);
    if (!committed) return undefined;
    this.records.clear();
    for (const record of committed) this.records.set(record.peerId, record);
    return committed;
  }
}

function createConnectionGrantResolver(input: {
  client?: DeviceCloudClient;
  localPeerId: string;
}): (peerId: string) => Promise<DeviceConnectionGrant | undefined> {
  const cache = new Map<string, DeviceConnectionGrant>();
  return async (peerId) => {
    if (!input.client) return undefined;
    const cached = cache.get(peerId);
    if (cached && cached.expiresAt > Date.now() + 30_000) return cached;
    try {
      const grant = await input.client.createConnectionGrant({
        subjectPeerId: input.localPeerId,
        allowedPeerIds: [peerId],
        protocols: ['/memeloop/rpc/2.0.0'],
        rpcMethodScope: { mode: 'all' },
        conversationScope: { mode: 'all' },
        definitionScope: { mode: 'all' },
      });
      cache.set(peerId, grant);
      return grant;
    } catch (error) {
      console.warn('[memeloop-cli] connection grant failed:', getErrorMessage(error));
      return undefined;
    }
  };
}

const program = new Command();
program.enablePositionalOptions();
registerAcp(program);

program
  .name('memeloop')
  .description('MemeLoop CLI — AI agent compute node')
  .version(MEMELOOP_CLI_VERSION);

// ─── config — Interactive configuration TUI ─────────────────────────

program
  .command('config')
  .description('Open interactive configuration TUI (providers, node, cloud)')
  .action(async () => {
    const { launchConfigTUI } = await import('./providers/ConfigTUI.js');
    await launchConfigTUI();
  });

// ─── device invite — Print a signed pairing QR payload ──────────────

const deviceCommand = program
  .command('device')
  .description('Manage the local MemeLoop device identity');

deviceCommand
  .command('status')
  .description('Print the running Unix daemon status as JSON')
  .option('-i, --identity <path>', 'Device identity path', getDefaultDeviceIdentityPath())
  .action(async (options: { identity: string }) => runDeviceControl('status', options.identity));

deviceCommand
  .command('pair <source>')
  .description('Pair a running Unix daemon with a signed invite from stdin (-)')
  .option('-i, --identity <path>', 'Device identity path', getDefaultDeviceIdentityPath())
  .action(async (source: string, options: { identity: string }) => runDeviceControl('pair', options.identity, source));

deviceCommand
  .command('invite')
  .description('Create and print an identity-bound signed pairing invitation')
  .option('-i, --identity <path>', 'Device identity path', getDefaultDeviceIdentityPath())
  .requiredOption(
    '--multiaddr <address>',
    'Dialable WebSocket multiaddr ending in /p2p/<local PeerId> (repeatable)',
    (value: string, addresses: string[]) => [...addresses, value],
    [],
  )
  .option(
    '--ttl-ms <milliseconds>',
    'Invitation lifetime, at most five minutes',
    (value: string) =>
      parseBoundedIntegerOption(
        value,
        '--ttl-ms',
        1,
        DEVICE_PAIRING_INVITE_TTL_MS,
      ),
  )
  .action(async (options: {
    identity: string;
    multiaddr: string[];
    ttlMs?: number;
  }) => {
    const identity = await loadOrCreateDeviceIdentity(options.identity);
    const invite = await createSignedDevicePairingInvite({
      identity,
      multiaddrs: options.multiaddr,
      ttlMs: options.ttlMs,
    });
    process.stdout.write(`${encodeDevicePairingInvite(invite)}\n`);
  });

// ─── remote bootstrap — Install a pinned CLI on an SSH host ─────────

const remoteCommand = program
  .command('remote')
  .description('Manage remote MemeLoop compute nodes')
  .enablePositionalOptions();

remoteCommand
  .command('ensure')
  .description('Start or reuse the local compute node and print its authenticated device addresses')
  .option('--peer <peerId>', 'Require this existing device identity before starting')
  .action(async ({ peer }: { peer?: string }) => {
    const { ensureRemoteNode } = await import('./remote/ensure.js');
    const status = await ensureRemoteNode(getDefaultDeviceIdentityPath(), peer);
    process.stdout.write(`${JSON.stringify(status)}\n`);
  });

remoteCommand
  .command('autostart <action>')
  .description('Enable or disable the Linux systemd user service for this node')
  .option('--data-dir <directory>')
  .option('--file-base-dir <directory>')
  .option('--config <path>')
  .action(async (action: string, options: { dataDir?: string; fileBaseDir?: string; config?: string }) => {
    const { configureRemoteAutostart } = await import('./remote/autostart.js');
    const { resolveRemoteFileBase } = await import('./remote/ensure.js');
    const path = await import('node:path');
    if (action !== 'enable' && action !== 'disable') throw new Error('Expected enable or disable');
    const dataDirectory = path.resolve(options.dataDir ?? path.join(path.dirname(getDefaultDeviceIdentityPath()), 'node'));
    const config = path.resolve(options.config ?? getDefaultConfigPath(dataDirectory));
    const result = configureRemoteAutostart(
      action === 'disable' ? { action } : {
        action,
        nodePath: process.execPath,
        cliPath: path.resolve(process.argv[1]),
        dataDir: dataDirectory,
        fileBaseDir: options.fileBaseDir ? path.resolve(options.fileBaseDir) : resolveRemoteFileBase(dataDirectory, config),
        config,
      },
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
  });

remoteCommand
  .command('bootstrap <target>')
  .description('Install or select a pinned memeloop-cli version over SSH')
  .option('--version <version>', 'Exact memeloop-cli version', MEMELOOP_CLI_VERSION)
  .option(
    '-p, --port <port>',
    'SSH port',
    (value: string) => parseBoundedIntegerOption(value, '--port', 1, 65_535),
    22,
  )
  .option('-i, --identity <path>', 'SSH private key')
  .option('--known-hosts <path>', 'Dedicated known_hosts file')
  .option(
    '--accept-new-host-key',
    'Trust a previously unseen host key (TOFU); changed keys are still rejected',
  )
  .option(
    '--replace-existing-link',
    'Replace ~/.local/bin/memeloop even when it is not managed by MemeLoop',
  )
  .option('--dry-run', 'Verify SSH, Node.js and npm without changing the host')
  .option(
    '--timeout-ms <milliseconds>',
    'Overall timeout',
    (value: string) =>
      parseBoundedIntegerOption(
        value,
        '--timeout-ms',
        1_000,
        60 * 60_000,
      ),
    10 * 60_000,
  )
  .action(
    async (
      target: string,
      options: {
        version: string;
        port: number;
        identity?: string;
        knownHosts?: string;
        acceptNewHostKey?: boolean;
        replaceExistingLink?: boolean;
        dryRun?: boolean;
        timeoutMs: number;
      },
    ) => {
      const { bootstrapRemoteCli } = await import('./remote/bootstrap.js');
      const evidence = await bootstrapRemoteCli({
        target,
        version: options.version,
        port: options.port,
        identityFile: options.identity,
        knownHostsFile: options.knownHosts,
        hostKeyPolicy: options.acceptNewHostKey ? 'accept-new' : 'strict',
        replaceExistingLink: options.replaceExistingLink,
        dryRun: options.dryRun,
        timeoutMs: options.timeoutMs,
      });
      process.stdout.write(`${JSON.stringify(evidence, null, 2)}\n`);
    },
  );

// ─── start — Launch node daemon ────────────────────────────────────────

program
  .command('start')
  .description('Start MemeLoop device network service')
  .option('-c, --config <path>', 'Config file path', getDefaultConfigPath())
  .option('-i, --identity <path>', 'Device identity path', getDefaultDeviceIdentityPath())
  .option('-d, --data-dir <path>', 'Data directory for SQLite', process.cwd())
  .option('--file-base-dir <path>', 'Root directory exposed to file.* tools')
  .option('--interactive-pairing', 'Confirm requests, list local pairings, or unpair a PeerId on this terminal')
  .option('--share-models-with <peerId>', 'Share local models with a locally paired PeerId (repeatable)', (value: string, ids: string[]) => [...ids, value], [])
  .option(
    '--pair-with-invite-file <path>',
    'Pair with one identity-bound signed device invite after the node starts',
  )
  .option('--mode <mode>', 'Worker mode: ordinary, restricted, or quarantine', 'ordinary')
  .action(
    withDaemonControl(async (options: {
      config: string;
      identity: string;
      dataDir: string;
      fileBaseDir?: string;
      pairWithInviteFile?: string;
      interactivePairing?: boolean;
      shareModelsWith: string[];
      mode: string;
    }, reserve) => {
      const config = loadConfig(options.config);
      const pathMod = await import('node:path');
      const { resolveWorkerModeConfig, trustClassForWorkerMode } = await import('./runtime/workerMode.js');
      const workerMode = resolveWorkerModeConfig({
        mode: options.mode as 'ordinary' | 'restricted' | 'quarantine',
        dataDir: options.dataDir,
        identityPath: options.identity,
        enableOrdinaryPlugins: config.plugins?.enabled === true,
        allowedPluginPaths: config.plugins?.allowedPaths?.map(pluginPath => pathMod.resolve(pluginPath)),
      });
      const dataDirectory = pathMod.resolve(workerMode.dataDir);
      const fileBaseDirectory = options.fileBaseDir
        ? pathMod.resolve(options.fileBaseDir)
        : config.fileBaseDir
        ? pathMod.resolve(config.fileBaseDir)
        : undefined;
      const { createNodeRuntime } = await import('./runtime/index.js');
      const { TerminalSessionManager } = await import('./terminal/index.js');
      const terminalManager = new TerminalSessionManager();
      const wikiBasePath = config.wikiPath ? pathMod.resolve(config.wikiPath) : undefined;
      const control = await reserve(workerMode.identityPath);
      const identity = await loadOrCreateDeviceIdentity(
        workerMode.identityPath,
        config.name ?? 'memeloop-cli',
      );
      control?.claimPeer(identity.peerId);
      const trustClass = trustClassForWorkerMode(workerMode.mode);
      const sharedPeers = new Set(options.shareModelsWith);
      if (sharedPeers.size && workerMode.mode !== 'ordinary') throw new Error('Model sharing requires ordinary mode');
      const capabilities: DeviceCapabilities = {
        tools: [],
        mcpServers: config.mcpServers?.map((server) => server.name) ?? [],
        hasWiki: trustClass === 'trusted',
        agentLoop: true,
        imChannels: config.im?.channels?.map((channel) => channel.channelId) ?? [],
        wikis: trustClass === 'trusted' ? [{ wikiId: 'default', ...(wikiBasePath && { pathHint: wikiBasePath }) }] : [],
      };
      const trustStore = new CachedCliDeviceTrustStore(new FileDeviceTrustStore(deviceTrustStorePath(identity.peerId, workerMode)));
      const cloudClient = config.cloudUrl && config.cloudAccessToken
        ? new DeviceCloudClient(config.cloudUrl, config.cloudAccessToken)
        : undefined;
      const connectionGrant = createConnectionGrantResolver({
        client: cloudClient,
        localPeerId: identity.peerId,
      });
      const localOnlyAuthorizer = new LocalTrustDeviceAuthorizer({
        getTrustedDevice: peerId => locallyPairedRecord(trustStore.getTrustedDevice(peerId)),
      });
      const authorizer = new MutableDeviceAuthorizer(localOnlyAuthorizer);
      let cloudGrantVerificationPublicKeyMultibase: string | undefined;
      const configureCloudAuthorizer = (
        publicKey: { issuer: 'memeloop-cloud'; publicKeyMultibase: string },
        signal: AbortSignal,
        fence: DeviceCloudCommitFence,
      ): void => {
        signal.throwIfAborted();
        const cloudAuthorizer: DeviceAuthorizer = new CloudDeviceAuthorizer({
          localPeerId: identity.peerId,
          grantVerificationPublicKeyMultibase: publicKey.publicKeyMultibase,
          getTrustedDevice: peerId => locallyPairedRecord(trustStore.getTrustedDevice(peerId)),
        });
        const committed = authorizer.setDelegate(cloudAuthorizer, fence);
        if (!committed) fence.throwIfStale();
        cloudGrantVerificationPublicKeyMultibase = publicKey.publicKeyMultibase;
      };
      const clearCloudAuthorizer = (signal: AbortSignal): void => {
        signal.throwIfAborted();
        authorizer.resetDelegate(signal);
        cloudGrantVerificationPublicKeyMultibase = undefined;
      };
      const pairedConversationTools = workerMode.mode === 'ordinary'
        ? createPairedConversationToolsBridge({
          getTrustedDevice: peerId => trustStore.getTrustedDevice(peerId),
          sendRpc: (peerId, method, parameters, options) => deviceNetwork.sendRpc(peerId, method, parameters, options),
        })
        : undefined;
      const inspection = createDaemonPromptInspection(workerMode.mode, () => nodeRuntime);
      const nodeRuntime = await createNodeRuntime({
        config,
        dataDir: dataDirectory,
        terminalManager,
        fileBaseDir: fileBaseDirectory,
        wikiBasePath,
        localNodeId: identity.peerId,
        trustClass,
        onModelRequest: inspection?.capture,
        plugins: {
          enabled: workerMode.enableOrdinaryPlugins,
          projectRoot: process.cwd(),
          allowedPluginPaths: workerMode.allowedPluginPaths,
        },
        resolvePeerModelRoute: (selection, conversationId) => resolvePeerModelRoute(deviceNetwork, selection, conversationId),
        // The run's authenticated requester is the only possible Wiki owner.
        // Do not use the generic peer enumeration or Cloud grant resolver here.
        pairedConversationTools,
        scriptDevices: pairedConversationTools && createPairedScriptDevices({
          ...pairedConversationTools,
          localNodeId: identity.peerId,
          listDevices: () => deviceNetwork.listDevices(),
          permits: name => !config.tools?.blocklist?.includes(name) && (!config.tools?.allowlist || config.tools.allowlist.includes(name)),
        }),
        wikiAgentDefinitionWikiIds: config.wikiAgentDefinitionWikiIds,
        builtinToolContext: {
          getPeers: async () => deviceNetwork.listDevices(),
          sendRpcToNode: async (peerId, method, parameters, rpcOptions) => {
            const grant = await connectionGrant(peerId);
            return deviceNetwork.sendRpc(peerId, method, parameters, {
              presentedGrant: grant,
              signal: rpcOptions?.signal,
            });
          },
        },
      });
      capabilities.tools = nodeRuntime.toolRegistry.listTools();
      if (
        typeof nodeRuntime.storage.getMessageIdentity !== 'function' ||
        typeof nodeRuntime.storage.readMessageDetailRange !== 'function' ||
        typeof nodeRuntime.storage.readAttachmentRange !== 'function' ||
        typeof (nodeRuntime.storage as { createScheduledTaskStore?: unknown })
            .createScheduledTaskStore !== 'function' ||
        typeof (nodeRuntime.storage as Partial<ScheduledTaskExecutionStore>).listRunnablePage !== 'function' ||
        typeof (nodeRuntime.storage as Partial<ScheduledTaskExecutionStore>).updateExecution !== 'function'
      ) {
        throw new Error('daemon storage is missing bounded RPC read capabilities');
      }
      const rpcStorage = nodeRuntime.storage as Parameters<typeof createAgentRuntimeDeviceRpcHandler>[0]['storage'];
      const daemonStorage = nodeRuntime.storage as
        & typeof nodeRuntime.storage
        & ScheduledTaskExecutionStore
        & {
          onConversationInactive?: (id: string) => void;
          createScheduledTaskStore(): ScheduledAgentTaskStore;
        };
      const persistedScheduledTasks = daemonStorage.createScheduledTaskStore();
      const background = nodeRuntime.backgroundTasks && createBackgroundNode({
        service: nodeRuntime.backgroundTasks,
        nodeId: identity.peerId,
        owner: async id => {
          const metadata = await rpcStorage.getConversationMeta(id);
          if (!metadata) return null;
          if (metadata.lifecycle && metadata.lifecycle.state !== 'active') return false;
          return metadata.executionPeerId ?? identity.peerId;
        },
        peer: peerId =>
          createAgentDeviceRpcClient({
            peerId,
            sendRpc: async (target, method, parameters) =>
              deviceNetwork.sendRpc(target, method, parameters, {
                presentedGrant: await connectionGrant(target),
              }),
          }).backgroundTasks,
      });
      type RetryTurnHandler = NonNullable<
        Parameters<typeof createAgentRuntimeDeviceRpcHandler>[0]['retryTurn']
      >;
      const retryRuntime = nodeRuntime.runtime as typeof nodeRuntime.runtime & {
        retryTurn(
          options: Parameters<RetryTurnHandler>[0] & { requestPeerId: string },
        ): ReturnType<RetryTurnHandler>;
      };
      const scheduleHandoff = createScheduleHandoff({
        localPeerId: identity.peerId,
        store: daemonStorage,
        runAgent: async input => {
          const requestId = `${input.occurrenceId}:attempt:${input.attempt}`;
          const handle = await nodeRuntime.runtime.sendMessage({
            conversationId: input.conversationId,
            definitionId: input.agentDefinitionId,
            message: input.message,
            requestId,
            requestPeerId: identity.peerId,
            turnId: `${input.occurrenceId}:turn`,
          });
          for (;;) {
            input.signal.throwIfAborted();
            const status = await nodeRuntime.runtime.getRunStatus(handle.runId);
            if (!status) throw new Error('scheduled_agent_run_status_missing');
            if (status.state === 'completed') return;
            if (status.state === 'failed' || status.state === 'cancelled') {
              throw new Error(status.error?.code ?? `scheduled_agent_run_${status.state}`);
            }
            await new Promise<void>((resolve, reject) => {
              const onAbort = (): void => {
                clearTimeout(timer);
                reject(
                  input.signal.reason instanceof Error
                    ? input.signal.reason
                    : new Error('scheduled_agent_run_aborted'),
                );
              };
              const timer = setTimeout(() => {
                input.signal.removeEventListener('abort', onAbort);
                resolve();
              }, 250);
              input.signal.addEventListener('abort', onAbort, { once: true });
              if (input.signal.aborted) onAbort();
            });
          }
        },
        onError: error => {
          console.warn('[memeloop-cli] scheduled task coordinator:', getErrorMessage(error));
        },
      });
      const scheduledTaskCoordinator = scheduleHandoff.coordinator;
      nodeRuntime.backgroundTasks?.bindHost({
        freeze: async (ids, transferId) => {
          const manifest = await scheduleHandoff.freeze(ids, transferId);
          for (const id of ids) await nodeRuntime.runtime.cancelAgent(id);
          return manifest;
        },
        stage: scheduleHandoff.stage,
        activate: async (ids, transferId) => {
          for (const conversationId of ids) {
            const meta = await nodeRuntime.storage.getConversationMeta(conversationId);
            if (!meta || meta.executionPeerId === identity.peerId) continue;
            await nodeRuntime.storage.appendLocalEvent({
              kind: 'metadataPatch',
              conversationId,
              originNodeId: identity.peerId,
              timestamp: Date.now(),
              eventId: `execution-host:${transferId}:${conversationId}`,
              patch: { executionPeerId: identity.peerId },
            });
          }
          return scheduleHandoff.activate(ids, transferId);
        },
      });
      daemonStorage.onConversationInactive = id => {
        inspection?.forget(id);
        void nodeRuntime.backgroundTasks?.cancelConversation(id).catch((error: unknown) => {
          console.warn('[memeloop-cli] stop background work:', getErrorMessage(error));
        });
        scheduledTaskCoordinator.cancelConversation(id);
        void nodeRuntime.runtime.cancelAgent(id).catch((error: unknown) => {
          console.warn('[memeloop-cli] stop conversation:', getErrorMessage(error));
        });
      };
      const managedScheduledTasks: ScheduledAgentTaskStore = {
        list: (request, context) => persistedScheduledTasks.list(request, context),
        get: (request, context) => persistedScheduledTasks.get(request, context),
        async create(input, context) {
          const task = await persistedScheduledTasks.create(input, context);
          await scheduledTaskCoordinator.upsert(task, { signal: context.signal });
          return task;
        },
        async update(request, context) {
          const task = await persistedScheduledTasks.update(request, context);
          await scheduledTaskCoordinator.reconcile(task, { signal: context.signal });
          return task;
        },
        async delete(request, context) {
          scheduledTaskCoordinator.remove(request.taskId);
          await persistedScheduledTasks.delete(request, context);
        },
      };
      const scheduledTaskHandler = createScheduledTaskRpcHandler({
        localPeerId: identity.peerId,
        store: managedScheduledTasks,
        cronPreviewer: {
          async preview(request) {
            const cron = new Cron(request.expression, {
              paused: true,
              protect: true,
              ...(request.timezone === undefined ? {} : { timezone: request.timezone }),
            });
            return cron.nextRuns(request.count ?? 3).map(date => date.toISOString());
          },
        },
      });
      const localAccounts = (config.providers ?? []).filter(account =>
        account.enabled !== false && !('ownerPeerId' in account) &&
        (account.secretRef === undefined || nodeRuntime.providerRegistry.getConfig(account.providerId)?.capabilities?.includes(PROVIDER_CREDENTIAL_RESOLVED_CAPABILITY))
      );
      const localModelSharing = {
        isSharedWith: (peerId: string) => {
          const record = locallyPairedRecord(trustStore.getTrustedDevice(peerId));
          return sharedPeers.has(peerId) && !!record && record.revokedAt === undefined;
        },
        listAccounts: async () => localAccounts,
      };
      const modelHandler = createDeviceModelStreamHandler({
        ...localModelSharing,
        conversation: nodeRuntime.wikiConversationModels,
        resolveLocal: async selection => {
          const registry = nodeRuntime.context.modelProviderRegistry;
          if (
            !registry || (selection.ownerPeerId !== undefined && selection.ownerPeerId !== identity.peerId) ||
            !localAccounts.some(account => account.providerId === selection.providerId && account.models.some(model => model.modelId === selection.modelId))
          ) {
            throw new Error('peer_model_route_unavailable');
          }
          return resolveAgentModelRoute(registry, selection);
        },
      });
      trustStore.onRevoke = peerId => {
        if (sharedPeers.delete(peerId) || nodeRuntime.wikiConversationModels) modelHandler.revoke(peerId);
      };
      const interactive = Boolean(options.interactivePairing && process.stdin.isTTY);
      const interactiveSharing = interactive && workerMode.mode === 'ordinary'
        ? {
          enabled: (peerId: string) => sharedPeers.has(peerId),
          set(peerId: string, enabled: boolean) {
            if (!enabled) return trustStore.onRevoke?.(peerId);
            const record = locallyPairedRecord(trustStore.getTrustedDevice(peerId));
            if (!record || record.revokedAt !== undefined) throw new Error('Not a locally paired PeerId');
            sharedPeers.add(peerId);
          },
        }
        : undefined;
      const deviceNetwork: ReturnType<typeof createCliDeviceNetworkService> = createCliDeviceNetworkService({
        ...(sharedPeers.size || interactiveSharing || nodeRuntime.wikiConversationModels ? { modelHandler } : {}),
        identity,
        capabilities,
        trustStore,
        authorizer,
        syncStorage: nodeRuntime.storage,
        artifactStream: createDaemonArtifactStream(rpcStorage, authorizer),
        rpcMethods: pairedConversationTools ? [...CONVERSATION_TOOLS_RPC_REGISTRATIONS, wikiWebRpc] : undefined,
        wikiRpc: pairedConversationTools && (async request => {
          const peer = locallyPairedRecord(trustStore.getTrustedDevice(request.remotePeerId));
          if (!peer || peer.revokedAt !== undefined || request.presentedGrant) throw new Error('device_not_trusted');
          const manager = nodeRuntime.wikiManager;
          if (!manager?.withWikiInstance) throw new Error('wiki_host_unavailable');
          const input = request.parameters as WikiWebRequest;
          if (config.wikiAccess === 'read' && (input.method === 'PUT' || input.method === 'DELETE')) throw new Error('wiki_read_only');
          const result = await manager.withWikiInstance(input.workspaceId, instance => serveWikiRequest(instance, input));
          return packWikiResponse(result);
        }),
        conversationToolChildRpc: pairedConversationTools?.childRpc,
        scriptToolsRpc: pairedConversationTools && createCliScriptToolsRpcHandler({
          context: nodeRuntime.context,
          getTrustedDevice: id => pairedConversationTools.getTrustedDevice(id),
          tools: config.tools,
        }),
        rpcHandler: createDaemonAgentRpcHandler(nodeRuntime.context, authorizer, {
          runtime: nodeRuntime.runtime,
          storage: rpcStorage,
          promptPreview: inspection?.promptPreview,
          scheduledTaskHandler,
          backgroundTasks: background?.host,
          getAgentDefinitions: () => nodeRuntime.agentDefinitions,
          listExecutionModels: (remotePeerId, signal) => listExecutionModelAccounts(deviceNetwork, remotePeerId, localModelSharing, signal),
          localNodeId: identity.peerId,
          retryTurn: (request, requestPeerId) =>
            retryRuntime.retryTurn({
              ...request,
              requestPeerId,
            }),
        }),
        resolveRunGrantResources: async (runId, remotePeerId) => {
          const run = await nodeRuntime.runtime.getRunStatus(runId);
          if (!run || run.requestPeerId !== remotePeerId) return undefined;
          return {
            requestPeerId: run.requestPeerId,
            conversationId: run.conversationId,
            definitionId: run.definitionId,
          };
        },
        ...(cloudClient
          ? {
            getRelayAdmissionVerificationPublicKeyMultibase: () => cloudGrantVerificationPublicKeyMultibase,
          }
          : {}),
      });
      if (wikiBasePath && nodeRuntime.refreshWikiAgentDefinitions) {
        const fs = await import('node:fs');
        const refreshDefinitions = nodeRuntime.refreshWikiAgentDefinitions;
        let debounce: ReturnType<typeof setTimeout> | undefined;
        const schedule = (): void => {
          if (debounce) clearTimeout(debounce);
          debounce = setTimeout(() => {
            void refreshDefinitions().catch((error: unknown) => {
              console.warn('[memeloop-cli] wiki defs refresh:', error);
            });
          }, 900);
        };
        try {
          fs.watch(wikiBasePath, { recursive: true }, schedule);
        } catch (error: unknown) {
          console.warn('[memeloop-cli] fs.watch wikiPath failed:', error);
        }
      }
      await deviceNetwork.start();
      await nodeRuntime.backgroundTasks?.restore();
      await scheduledTaskCoordinator.restore();
      console.log('Device addresses:', deviceNetwork.getMultiaddrs().join(' '));
      const stopPairing = startDaemonPairing(
        deviceNetwork,
        () => trustStore.localRecords(),
        interactive,
        interactiveSharing,
      );
      if (options.pairWithInviteFile) {
        try {
          const evidence = await pairWithInviteFile({
            inviteFile: options.pairWithInviteFile,
            network: deviceNetwork,
          });
          if (evidence.alreadyAccepted) {
            console.log('Paired | Remote PeerId:', evidence.remotePeerId);
          } else {
            console.log('Pairing accepted locally | Remote PeerId:', evidence.remotePeerId, '| Confirm code:', evidence.confirmCode);
            console.log('Confirm the same code on the remote device, then explicitly accept its pending pairing request.');
          }
        } catch (error) {
          console.warn('[memeloop-cli] pairing invite failed:', getErrorMessage(error));
        }
      }
      let cloudConnection: CliCloudConnection | undefined;
      if (cloudClient) {
        cloudConnection = new CliCloudConnection({
          capabilities: () => capabilities,
          client: cloudClient,
          clearCloudAuthorizer,
          configureCloudAuthorizer,
          identity,
          logWarning: (message, error) => {
            console.warn(`[memeloop-cli] ${message}:`, getErrorMessage(error));
          },
          network: deviceNetwork,
          trustStore,
        });
        try {
          await cloudConnection.start();
        } catch (error) {
          console.warn('[memeloop-cli] initial Cloud connection failed:', getErrorMessage(error));
        }
      }
      let stopping = false;
      const shutdown = async (): Promise<void> => {
        if (stopping) return;
        stopping = true;
        await control?.stopAccepting();
        stopPairing();
        for (const peerId of sharedPeers) trustStore.onRevoke?.(peerId);
        scheduledTaskCoordinator.stopAll();
        await cloudConnection?.stop();
        try {
          await nodeRuntime.stop();
        } finally {
          inspection?.dispose();
        }
        await deviceNetwork.stop();
        await control?.close();
        process.exit(0);
      };
      process.once('SIGINT', () => void shutdown());
      process.once('SIGTERM', () => void shutdown());
      await control?.listen(deviceNetwork, () => ({
        peerId: identity.peerId,
        dataDir: dataDirectory,
        fileBaseDir: nodeRuntime.fileBaseDirResolved,
        multiaddrs: deviceNetwork.getMultiaddrs(),
      }));
      console.log(
        'Device network started | PeerId:',
        identity.peerId,
        '| Data dir:',
        dataDirectory,
      );
      console.log(
        'Providers:',
        config.providers?.length ?? 0,
        '| Wiki:',
        nodeRuntime.wikiManager ? wikiBasePath ?? '(agent Wiki, initialized on first write)' : '(none)',
      );
      console.log(
        'Runtime ready | Agents:',
        nodeRuntime.agentDefinitions.length,
        '| File base:',
        nodeRuntime.fileBaseDirResolved,
      );
      if (process.env.NODE_ENV !== 'test') {
        await new Promise(() => {});
      }
    }),
  );

// ─── Default — Interactive chat TUI or one-shot chat ─────────────────

program
  .command('chat')
  .description('Open interactive chat, or print a single reply')
  .allowExcessArguments(false)
  .option('--print', 'Print one reply and exit (read piped stdin if --prompt is omitted)')
  .option('--prompt <text>', 'Prompt for --print')
  .action(async ({ print, prompt }: { print?: boolean; prompt?: string }) => {
    if (prompt !== undefined && !print) throw new Error('--prompt requires chat --print');
    if (prompt !== undefined && !prompt.trim()) throw new Error('--prompt must not be empty');
    const { launchChat } = await import('./chat/index.js');
    if (!print) return launchChat();

    const config = loadConfig();
    if (!config.providers?.length) {
      const { UNCONFIGURED_PROVIDER_ERROR } = await import('./providers/unconfiguredProvider.js');
      throw new Error(UNCONFIGURED_PROVIDER_ERROR);
    }
    await launchChat({ print, prompt, config });
  });

const arguments_ = process.argv.slice(2);
if (arguments_.length === 0 || arguments_[0] === 'chat' || arguments_[0] === 'acp') {
  try {
    await program.parseAsync(arguments_.length ? arguments_ : ['chat'], { from: 'user' });
  } catch (error) {
    process.stderr.write(`Error: ${getErrorMessage(error) || 'Chat failed'}\n`);
    process.exitCode = 1;
  }
} else {
  program.parse();
}
