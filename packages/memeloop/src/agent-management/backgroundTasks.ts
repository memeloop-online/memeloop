import { type BackgroundManifest, readBackgroundManifest } from './backgroundHandoff.js';

/** A receipt acknowledges ownership, not successful execution. */
export interface BackgroundTaskView {
  taskId: string;
  conversationId: string;
  kind: 'terminal' | 'agent' | 'join';
  label: string;
  state: 'registered' | 'active' | 'stopping' | 'needsRepair' | 'finished' | 'cancelled';
  revision: number;
  ownerNodeId: string;
  updatedAt: number;
  childConversationId?: string;
  ok?: boolean;
  exitCode?: number | null;
  delivery?: 'pending' | 'accepted';
  issue?: string;
}

export interface BackgroundResult {
  ok: boolean;
  summary: string;
  detailRef?: string;
  exitCode?: number | null;
}

export interface BackgroundResume {
  resume: string;
  yield?: boolean;
}

export const backgroundOptionSchema = {
  description: 'Defaults to true: return a receipt, do not wait or wake the parent. False waits. Set resume to wake once, yield only to end this turn.',
  anyOf: [
    { type: 'boolean' },
    {
      type: 'object',
      properties: { resume: { type: 'string', minLength: 1, maxLength: 4096 }, yield: { type: 'boolean' } },
      required: ['resume'],
      additionalProperties: false,
    },
  ],
} as const;

export function parseBackground(value: unknown): boolean | BackgroundResume {
  if (value === undefined) return true;
  if (typeof value === 'boolean') return value;
  if (
    value && typeof value === 'object' && 'resume' in value && typeof value.resume === 'string' && value.resume.trim() &&
    value.resume.length <= 4096 && (!('yield' in value) || value.yield === undefined || typeof value.yield === 'boolean') &&
    Object.keys(value).every(key => key === 'resume' || key === 'yield')
  ) {
    return { resume: value.resume, ...('yield' in value && value.yield === true ? { yield: true } : {}) };
  }
  throw new Error('Invalid background option');
}

interface TaskInvocation {
  conversationId: string;
  runId?: string;
  toolCallId?: string;
  signal?: AbortSignal;
}

export interface BackgroundStart extends TaskInvocation {
  kind: 'agent' | 'terminal';
  label: string;
  childConversationId?: string;
  background?: boolean | BackgroundResume;
  restart?: { command: string; args: string[]; cwd?: string };
}

export type BackgroundWork = (input: {
  taskId: string;
  signal: AbortSignal;
  bindResource: (resourceId: string) => Promise<void>;
}) => Promise<BackgroundResult>;

export interface BackgroundDelivery {
  conversationId: string;
  occurrenceId: string;
  prompt: string;
  results: Array<{ taskId: string; label: string; result: BackgroundResult }>;
}

export interface BackgroundTaskRecord extends BackgroundTaskView {
  cancelId?: string;
  requestId?: string;
  afterTasks?: string[];
  result?: BackgroundResult;
  resume?: string;
  resourceId?: string;
  restart?: BackgroundStart['restart'];
  event?: BackgroundDelivery;
}

export interface BackgroundHandoff {
  fromNodeId: string;
  toNodeId: string;
  conversationId: string;
  transferId: string;
}

export interface BackgroundLedger {
  conversationId: string;
  version: number;
  tasks: BackgroundTaskRecord[];
  /** An earlier round trip must not become a fresh move when this node owns the chat again. */
  retiredTransfers?: string[];
  transfer?: BackgroundHandoff & {
    phase: 'freezing' | 'prepared' | 'accepted' | 'released' | 'activating' | 'committed';
    acknowledged?: boolean;
  };
}

/** A commit is atomic across all affected conversations, including descendants during transfer. */
export interface BackgroundTaskStore {
  listConversationIds(): Promise<string[]>;
  load(conversationId: string): Promise<BackgroundLedger | undefined>;
  commit(ledgers: BackgroundLedger[]): Promise<void>;
}

export class MemoryBackgroundTaskStore implements BackgroundTaskStore {
  private readonly data = new Map<string, BackgroundLedger>();
  async load(id: string) {
    return structuredClone(this.data.get(id));
  }
  async listConversationIds() {
    return [...this.data.keys()];
  }
  async commit(ledgers: BackgroundLedger[]) {
    for (const row of ledgers) {
      if ((this.data.get(row.conversationId)?.version ?? 0) !== row.version - 1) throw new Error('background_version_conflict');
    }
    for (const row of ledgers) this.data.set(row.conversationId, structuredClone(row));
  }
}

export interface BackgroundTaskOptions {
  nodeId: string;
  store: BackgroundTaskStore;
  /** Return true only once occurrenceId is durably accepted. False defers until the next drain. */
  deliver?: (event: BackgroundDelivery) => Promise<boolean>;
  onError?: (error: unknown) => void;
  /** Revalidate local policy, dependencies and safe replay before returning work. */
  restart?: (task: Readonly<BackgroundTaskRecord>) => Promise<BackgroundWork | undefined>;
  readReceipt?: (task: Readonly<BackgroundTaskRecord>) => Promise<BackgroundResult | undefined>;
  /** Host must prove the original run and any other locally owned work have stopped. */
  freeze?: (conversationIds: string[], transferId: string) => Promise<unknown>;
  stage?: (conversationIds: string[], transferId: string, schedules: unknown) => Promise<void>;
  activate?: (conversationIds: string[], transferId: string) => Promise<BackgroundDelivery['results']> | Promise<void>;
}

interface LiveTask {
  conversationId: string;
  childConversationId?: string;
  controller: AbortController;
  done: Promise<void>;
}

const settled = (task: BackgroundTaskView) => task.state === 'finished' || task.state === 'cancelled';
// A CLI data directory can be opened by different execution identities.
// Seeing a durable ledger is not permission to take over another owner's work.
const owned = (row: BackgroundLedger, nodeId: string) =>
  (!row.transfer || (row.transfer.phase === 'committed' && row.transfer.toNodeId === nodeId)) &&
  row.tasks.every(task => task.ownerNodeId === nodeId);
const newId = () => globalThis.crypto.randomUUID();
const stamp = (task: BackgroundTaskRecord) => {
  task.revision++;
  task.updatedAt = Date.now();
};

function view(task: BackgroundTaskRecord): BackgroundTaskView {
  const { taskId, conversationId, kind, label, state, revision, ownerNodeId, updatedAt, childConversationId, ok, exitCode, delivery, issue } = task;
  return {
    taskId,
    conversationId,
    kind,
    label,
    state,
    revision,
    ownerNodeId,
    updatedAt,
    ...(childConversationId !== undefined && { childConversationId }),
    ...(ok !== undefined && { ok }),
    ...(exitCode !== undefined && { exitCode }),
    ...(delivery !== undefined && { delivery }),
    ...(issue !== undefined && { issue }),
  };
}

function requireTask(row: BackgroundLedger, taskId: string, revision?: number) {
  const task = row.tasks.find(item => item.taskId === taskId);
  if (!task) throw new Error('background_task_not_found');
  if (revision !== undefined && revision !== task.revision) throw new Error('background_task_revision_conflict');
  return task;
}

function requestId(input: TaskInvocation) {
  return input.toolCallId ? JSON.stringify([input.runId, input.toolCallId]) : undefined;
}

function completion(task: BackgroundTaskRecord, members: BackgroundTaskRecord[]) {
  if (!task.resume || task.delivery) return;
  task.event = {
    conversationId: task.conversationId,
    occurrenceId: `background:${task.taskId}`,
    prompt: task.resume,
    results: members.map(member => ({
      taskId: member.taskId,
      label: member.label,
      result: member.result ?? { ok: false, summary: member.state },
    })),
  };
  task.delivery = 'pending';
}

function settleJoins(row: BackgroundLedger) {
  for (const task of row.tasks) {
    if (task.kind !== 'join' || task.state !== 'active' || !task.afterTasks) continue;
    const members = task.afterTasks.map(id => requireTask(row, id));
    if (!members.every(settled)) continue;
    task.state = 'finished';
    task.ok = members.every(member => member.ok);
    completion(task, members);
    stamp(task);
  }
}

function invocationKey(input: Pick<TaskInvocation, 'conversationId' | 'runId'>) {
  return JSON.stringify([input.conversationId, input.runId]);
}

/** One owner per execution node. Never hold the commit queue across host work or network I/O. */
export class BackgroundTaskService {
  private next: Promise<void> = Promise.resolve();
  private readonly live = new Map<string, LiveTask>();
  private readonly yields = new Set<string>();
  private readonly sending = new Set<string>();
  private readonly moveRetries = new Map<string, { delay: number; timer?: ReturnType<typeof setTimeout> }>();
  private move?: (handoff: BackgroundHandoff) => Promise<void>;
  private shuttingDown = false;
  private readonly options: BackgroundTaskOptions;
  constructor(options: BackgroundTaskOptions) {
    if (!options.nodeId?.trim()) throw new Error('background_node_required');
    this.options = options;
  }

  /** Bind host resources created after the runtime (e.g. a device-local scheduler). */
  bindHost(ports: Pick<BackgroundTaskOptions, 'freeze' | 'stage' | 'activate' | 'restart' | 'readReceipt'>) {
    Object.assign(this.options, ports);
  }

  bindMove(move: (handoff: BackgroundHandoff) => Promise<void>) {
    this.move = move;
  }

  /** Only the source retries. Reuse its persisted transfer ID, never re-enable the old owner. */
  async retryMove(handoff: BackgroundHandoff) {
    if (this.shuttingDown || !this.move || handoff.fromNodeId !== this.options.nodeId) return;
    const row = await this.load(handoff.conversationId, false);
    const { transfer } = row;
    const key = handoff.transferId;
    const state = this.moveRetries.get(key) ?? { delay: 1000 };
    if (this.shuttingDown || state.timer) return;
    if (
      !transfer || !sameTransfer(row, handoff) || transfer.acknowledged || transfer.conversationId !== row.conversationId ||
      !['freezing', 'prepared', 'released'].includes(transfer.phase)
    ) {
      this.moveRetries.delete(key);
      return;
    }
    const { conversationId, transferId, fromNodeId, toNodeId } = transfer;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      if (this.shuttingDown || !this.move) return;
      void this.move({ conversationId, transferId, fromNodeId, toNodeId }).catch((error: unknown) => {
        this.options.onError?.(error);
        void this.retryMove(handoff).catch((failure: unknown) => this.options.onError?.(failure));
      });
    }, state.delay);
    if (typeof state.timer === 'object') state.timer.unref?.();
    state.delay = Math.min(60_000, state.delay * 2);
    this.moveRetries.set(key, state);
  }

  async acknowledgeMove(handoff: BackgroundHandoff) {
    await this.serial(async () => {
      const row = await this.load(handoff.conversationId, false);
      if (!sameTransfer(row, handoff) || row.transfer?.phase !== 'released' || row.transfer.acknowledged) return;
      row.transfer.acknowledged = true;
      await this.save(row);
    });
    clearTimeout(this.moveRetries.get(handoff.transferId)?.timer);
    this.moveRetries.delete(handoff.transferId);
  }

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const result = this.next.then(action);
    this.next = result.then(() => undefined, () => undefined);
    return result;
  }

  private async load(id: string, requireOwner = true): Promise<BackgroundLedger> {
    if (!id?.trim()) throw new Error('background_conversation_required');
    const row = await this.options.store.load(id) ?? { conversationId: id, version: 0, tasks: [] };
    if (requireOwner && !owned(row, this.options.nodeId)) throw new Error('background_handoff_in_progress');
    return row;
  }

  private async save(...rows: BackgroundLedger[]) {
    for (const row of rows) row.version++;
    await this.options.store.commit(rows);
  }

  async assertOwner(conversationId: string) {
    if (this.shuttingDown) throw new Error('background_service_stopped');
    await this.load(conversationId);
  }

  /** Stop owned processes before host storage closes. Keep recovery intent, not process handles. */
  async shutdown() {
    const jobs = await this.serial(async () => {
      this.shuttingDown = true;
      for (const entry of this.moveRetries.values()) clearTimeout(entry.timer);
      this.moveRetries.clear();
      const running = [...this.live.values()];
      for (const job of running) job.controller.abort();
      return running;
    });
    await Promise.all(jobs.map(job => job.done));
    await this.next;
  }

  async cancelConversation(conversationId: string) {
    const rows = await this.tree(conversationId);
    // A permanent deletion may have atomically erased the ledger before the host callback.
    // Still stop owned processes, without recreating any rows for the erased conversation.
    const affected = new Set(rows.map(row => row.conversationId));
    const discarded: Promise<void>[] = [];
    for (const id of affected) {
      for (const [taskId, job] of this.live) {
        if (job.conversationId !== id || rows.some(row => row.tasks.some(task => task.taskId === taskId))) continue;
        if (job.childConversationId) affected.add(job.childConversationId);
        job.controller.abort();
        discarded.push(job.done);
      }
    }
    await Promise.all(discarded);
    for (const row of rows) {
      if (!owned(row, this.options.nodeId)) continue;
      const targets = row.tasks.filter(task => !settled(task) || task.delivery === 'pending');
      for (const task of targets.sort((a, b) => Number(b.kind === 'join') - Number(a.kind === 'join'))) {
        await this.cancel(row.conversationId, task.taskId);
      }
    }
  }

  async list(conversationId: string, options: { cursor?: string; limit?: number } = {}) {
    const row = await this.load(conversationId);
    const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 32)));
    const end = options.cursor ? row.tasks.findIndex(task => task.taskId === options.cursor) : row.tasks.length;
    if (end < 0 || !Number.isFinite(limit)) throw new Error('background_invalid_page');
    const items = row.tasks.slice(Math.max(end - limit, 0), end).reverse().map(view);
    return { items, ...(end > limit ? { nextCursor: items[items.length - 1].taskId } : {}) };
  }

  async get(conversationId: string, taskId: string) {
    const task = requireTask(await this.load(conversationId), taskId);
    const { result, afterTasks, resourceId } = task;
    return {
      ...view(task),
      ...(result && {
        result: {
          ok: result.ok,
          summary: result.summary,
          ...(result.detailRef !== undefined && { detailRef: result.detailRef }),
          ...(result.exitCode !== undefined && { exitCode: result.exitCode }),
        },
      }),
      ...(afterTasks && { afterTasks }),
      ...(resourceId && { resourceId }),
    };
  }

  consumeYield(conversationId: string, runId?: string) {
    return this.yields.delete(invocationKey({ conversationId, runId }));
  }

  private async register(
    input: TaskInvocation,
    fields: Pick<BackgroundTaskRecord, 'kind' | 'label' | 'childConversationId' | 'restart' | 'afterTasks'>,
    resume: BackgroundResume | undefined,
    work?: BackgroundWork,
  ) {
    if (resume && !this.options.deliver) throw new Error('background_resume_unavailable');
    const result = await this.serial(async () => {
      if (this.shuttingDown) throw new Error('background_service_stopped');
      const row = await this.load(input.conversationId);
      const key = requestId(input);
      const existing = key && row.tasks.find(task => task.requestId === key);
      if (existing) {
        if (existing.kind !== fields.kind || JSON.stringify(existing.afterTasks) !== JSON.stringify(fields.afterTasks)) {
          throw new Error('background_request_conflict');
        }
        return view(existing);
      }
      if (fields.afterTasks) {
        for (const id of fields.afterTasks) {
          const member = requireTask(row, id);
          if (member.kind === 'join') throw new Error('background_join_nested');
          if (member.resume) throw new Error('background_member_already_resumes');
        }
      }
      input.signal?.throwIfAborted();
      const task: BackgroundTaskRecord = {
        ...fields,
        label: fields.label.slice(0, 240),
        taskId: newId(),
        conversationId: input.conversationId,
        revision: 1,
        ownerNodeId: this.options.nodeId,
        updatedAt: Date.now(),
        requestId: key,
        state: 'active',
        resume: resume?.resume,
      };
      row.tasks.push(task);
      settleJoins(row);
      await this.save(row);
      if (work) this.launch(task, work);
      return view(task);
    });
    if (resume?.yield) this.yields.add(invocationKey(input));
    if (result.delivery === 'pending') this.kick(input.conversationId);
    return result;
  }

  start(input: BackgroundStart, work: BackgroundWork) {
    const policy = parseBackground(input.background);
    if (!policy) throw new Error('foreground_work_must_not_be_detached');
    const { kind, label, childConversationId, restart } = input;
    return this.register(input, { kind, label, childConversationId, restart }, typeof policy === 'object' ? policy : undefined, work);
  }

  schedule(input: TaskInvocation & BackgroundResume & { afterTasks: string[] }) {
    const policy = parseBackground({ resume: input.resume, yield: input.yield });
    if (typeof policy !== 'object' || !Array.isArray(input.afterTasks) || !input.afterTasks.length || input.afterTasks.length > 128) {
      throw new Error('background_invalid_join');
    }
    return this.register(input, { kind: 'join', label: input.resume, afterTasks: [...new Set(input.afterTasks)] }, policy);
  }

  private launch(task: BackgroundTaskRecord, work: BackgroundWork) {
    const { taskId, conversationId } = task;
    const controller = new AbortController();
    const bindResource = (resourceId: string) =>
      this.serial(async () => {
        const row = await this.load(conversationId, false);
        const item = requireTask(row, taskId);
        if (settled(item)) return;
        // The ledger CAS still advances. A private resource binding is not a
        // user-visible state transition and must not invalidate the start receipt.
        item.resourceId = resourceId;
        await this.save(row);
      });
    const done = Promise.resolve().then(() => work({ taskId, signal: controller.signal, bindResource }))
      .catch((error: unknown): BackgroundResult => {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'background_stop_unconfirmed') throw error;
        return { ok: false, summary: error instanceof Error ? error.message : 'Background work failed' };
      })
      .then(result =>
        this.serial(async () => {
          const row = await this.load(conversationId, false);
          const item = row.tasks.find(entry => entry.taskId === taskId);
          if (!item && controller.signal.aborted) return;
          if (!item) throw new Error('background_task_not_found');
          if (settled(item) || this.live.get(taskId)?.controller !== controller) return;
          if (controller.signal.aborted && (this.shuttingDown || row.transfer?.phase === 'freezing') && item.state !== 'stopping') {
            item.state = 'registered';
            delete item.resourceId;
          } else {
            const cancelled = item.state === 'stopping';
            item.result = cancelled ? { ok: false, summary: 'Cancelled' } : { ...result, summary: result.summary.slice(0, 2048) };
            item.state = cancelled ? 'cancelled' : 'finished';
            item.ok = item.result.ok;
            item.exitCode = item.result.exitCode;
            delete item.restart;
            if (!cancelled) completion(item, [item]);
            settleJoins(row);
          }
          stamp(item);
          await this.save(row);
          if (owned(row, this.options.nodeId) && row.tasks.some(t => t.delivery === 'pending')) this.kick(conversationId);
        })
      ).catch(async (error: unknown) => {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'background_stop_unconfirmed') {
          await this.serial(async () => {
            const row = await this.load(conversationId, false);
            const item = requireTask(row, taskId);
            item.state = 'stopping';
            item.issue = 'background_stop_unconfirmed';
            stamp(item);
            await this.save(row);
          });
        }
        throw error;
      }).finally(() => this.live.delete(taskId));
    this.live.set(taskId, { conversationId, childConversationId: task.childConversationId, controller, done });
    void done.catch((error: unknown) => this.options.onError?.(error));
  }

  async cancel(conversationId: string, taskId: string, revision?: number, operationId?: string) {
    const running = await this.serial(async () => {
      const row = await this.load(conversationId);
      const task = requireTask(row, taskId);
      if (operationId && operationId === task.cancelId) return this.live.get(taskId);
      if (revision !== undefined && revision !== task.revision) throw new Error('background_task_revision_conflict');
      if (task.state === 'cancelled') return;
      if (task.state === 'finished' && task.delivery !== 'pending') throw new Error('background_already_finished');
      if (this.sending.has(taskId)) throw new Error('background_delivery_in_progress');
      const live = this.live.get(taskId);
      if (!live && (task.state === 'stopping' || task.issue === 'background_stop_unconfirmed')) throw new Error('background_stop_unconfirmed');
      task.state = live ? 'stopping' : 'cancelled';
      task.cancelId = operationId;
      delete task.event;
      delete task.delivery;
      if (!live) {
        task.ok = false;
        task.result = { ok: false, summary: 'Cancelled' };
        settleJoins(row);
      }
      stamp(task);
      await this.save(row);
      live?.controller.abort();
      return live;
    });
    if (running) await running.done;
    this.kick(conversationId);
    return view(requireTask(await this.load(conversationId), taskId));
  }

  async update(conversationId: string, taskId: string, revision: number, patch: { label?: string; resume?: string | null }) {
    return this.serial(async () => {
      const row = await this.load(conversationId);
      const task = requireTask(row, taskId, revision);
      if (settled(task) || task.delivery) throw new Error('background_task_not_editable');
      if (patch.label !== undefined) {
        if (!patch.label.trim()) throw new Error('background_label_required');
        task.label = patch.label.slice(0, 240);
      }
      if (patch.resume === null) delete task.resume;
      else if (patch.resume !== undefined) {
        if (!this.options.deliver) throw new Error('background_resume_unavailable');
        parseBackground({ resume: patch.resume });
        task.resume = patch.resume;
      }
      stamp(task);
      await this.save(row);
      return view(task);
    });
  }

  private kick(conversationId: string) {
    void this.drain(conversationId).catch((error: unknown) => this.options.onError?.(error));
  }

  async drain(conversationId: string) {
    const deliver = this.options.deliver;
    if (!deliver || this.shuttingDown) return;
    const pending = await this.serial(async () => {
      const row = await this.load(conversationId, false);
      if (!owned(row, this.options.nodeId)) return [];
      const entries = row.tasks.filter(t => t.delivery === 'pending' && t.event && !this.sending.has(t.taskId));
      for (const task of entries) this.sending.add(task.taskId);
      return entries;
    });
    for (const task of pending) {
      try {
        const event = task.event!;
        if (!await deliver(structuredClone(event))) continue;
        await this.serial(async () => {
          const row = await this.load(conversationId);
          const item = requireTask(row, task.taskId);
          if (item.event?.occurrenceId !== event.occurrenceId) return;
          item.delivery = 'accepted';
          delete item.event;
          stamp(item);
          await this.save(row);
        });
      } catch (error) {
        this.options.onError?.(error);
      } finally {
        this.sending.delete(task.taskId);
      }
    }
  }

  async restore() {
    for (const id of await this.options.store.listConversationIds()) {
      const row = await this.load(id, false);
      if (row.transfer?.conversationId === id && row.transfer.fromNodeId === this.options.nodeId) {
        await this.retryMove(row.transfer);
        continue;
      }
      if (row.transfer?.phase === 'activating' && row.transfer.conversationId === id && row.transfer.toNodeId === this.options.nodeId) {
        await this.commit(row.transfer);
        continue;
      }
      if (!owned(row, this.options.nodeId)) continue;
      await this.recover([id]);
    }
  }

  private async tree(root: string) {
    const rows: BackgroundLedger[] = [];
    const ids = new Set([root]);
    for (const id of ids) {
      const row = await this.load(id, false);
      rows.push(row);
      for (const task of row.tasks) if (task.childConversationId) ids.add(task.childConversationId);
    }
    return rows;
  }

  async transferState(conversationId: string) {
    return (await this.load(conversationId, false)).transfer;
  }

  async prepare(handoff: BackgroundHandoff): Promise<BackgroundManifest> {
    const { conversationId, fromNodeId, toNodeId, transferId } = handoff;
    if (fromNodeId !== this.options.nodeId || toNodeId === fromNodeId || !transferId) throw new Error('background_wrong_owner');
    const frozen = await this.serial(async () => {
      const rows = await this.tree(conversationId);
      for (const row of rows) {
        if (row.retiredTransfers?.includes(transferId)) throw new Error('background_transfer_retired');
        if (!owned(row, this.options.nodeId) && (!sameTransfer(row, handoff) || row.transfer?.phase === 'released')) throw new Error('background_handoff_in_progress');
        if (row.tasks.some(task => this.sending.has(task.taskId))) throw new Error('background_delivery_in_progress');
        if (
          row.tasks.some(task =>
            (task.state === 'stopping' || task.issue === 'background_stop_unconfirmed' ||
              (task.state === 'active' && task.kind !== 'join') || (task.kind === 'terminal' && task.issue === 'previous_result_unknown' && !settled(task))) &&
            !this.live.has(task.taskId)
          )
        ) {
          throw new Error('background_stop_unconfirmed');
        }
        if (row.transfer?.phase === 'committed') (row.retiredTransfers ??= []).push(row.transfer.transferId);
        row.transfer = { ...handoff, phase: 'freezing' };
      }
      await this.save(...rows);
      const waits: Promise<void>[] = [];
      for (const task of rows.flatMap(row => row.tasks)) {
        const live = this.live.get(task.taskId);
        if (!live) continue;
        live.controller.abort();
        waits.push(live.done);
      }
      return { ids: rows.map(row => row.conversationId), waits };
    });
    await Promise.all(frozen.waits);
    const schedules = await this.options.freeze?.(frozen.ids, transferId);
    return this.serial(async () => {
      const rows = await this.tree(conversationId);
      for (const row of rows) {
        if (!sameTransfer(row, handoff) || row.transfer?.phase !== 'freezing') throw new Error('background_transfer_mismatch');
        row.transfer.phase = 'prepared';
      }
      const conversations = rows.map(row => ({
        conversationId: row.conversationId,
        tasks: row.tasks.map(task => {
          const copy = { ...task };
          delete copy.resourceId;
          return copy;
        }),
      }));
      const payload = readBackgroundManifest(handoff, { conversationId, transferId, fromNodeId, toNodeId, conversations, schedules });
      await this.save(...rows);
      return payload;
    });
  }

  async accept(handoff: BackgroundHandoff, payload: unknown) {
    if (handoff.toNodeId !== this.options.nodeId) throw new Error('background_wrong_target');
    const manifest = readBackgroundManifest(handoff, payload);
    await this.serial(async () => {
      const rows: BackgroundLedger[] = [];
      for (const source of manifest.conversations) {
        const row = await this.load(source.conversationId, false);
        if (row.retiredTransfers?.includes(handoff.transferId)) throw new Error('background_transfer_retired');
        if (sameTransfer(row, handoff) && (row.transfer?.phase === 'accepted' || row.transfer?.phase === 'activating' || row.transfer?.phase === 'committed')) continue;
        if ((row.tasks.length || row.transfer) && row.transfer?.phase !== 'released') throw new Error('background_destination_busy');
        row.tasks = source.tasks.map(task => {
          const copy = { ...task, ownerNodeId: this.options.nodeId };
          stamp(copy);
          return copy;
        });
        if (row.transfer) (row.retiredTransfers ??= []).push(row.transfer.transferId);
        row.transfer = { ...handoff, phase: 'accepted' };
        rows.push(row);
      }
      if (!rows.length) return;
      if (manifest.schedules !== undefined && !this.options.stage) throw new Error('background_schedule_transfer_unavailable');
      await this.options.stage?.(rows.map(row => row.conversationId), handoff.transferId, manifest.schedules);
      await this.save(...rows);
    });
  }

  async release(handoff: BackgroundHandoff) {
    if (handoff.fromNodeId !== this.options.nodeId) throw new Error('background_wrong_owner');
    await this.serial(async () => {
      const rows = await this.tree(handoff.conversationId);
      for (const row of rows) {
        if (!sameTransfer(row, handoff) || !row.transfer || !['prepared', 'released'].includes(row.transfer.phase)) {
          throw new Error('background_transfer_not_prepared');
        }
        row.transfer.phase = 'released';
      }
      await this.save(...rows);
    });
  }

  /** The caller must possess an authenticated release from the previous owner. */
  async commit(handoff: BackgroundHandoff) {
    if (handoff.toNodeId !== this.options.nodeId) throw new Error('background_wrong_target');
    const ids = await this.serial(async () => {
      const rows = await this.tree(handoff.conversationId);
      for (const row of rows) {
        if (!sameTransfer(row, handoff) || !row.transfer || !['accepted', 'activating', 'committed'].includes(row.transfer.phase)) {
          throw new Error('background_transfer_not_accepted');
        }
        if (row.transfer.phase === 'committed') return [];
        row.transfer.phase = 'activating';
      }
      await this.save(...rows);
      return rows.map(row => row.conversationId);
    });
    if (!ids.length) return;
    const issues = await this.options.activate?.(ids, handoff.transferId);
    await this.recover(ids, issues || [], handoff);
  }

  private async recover(ids: string[], repairs: BackgroundDelivery['results'] = [], activated?: BackgroundHandoff) {
    const wake = await this.serial(async () => {
      const rows = await Promise.all(ids.map(id => this.load(id, !activated)));
      if (activated) {
        for (const row of rows) {
          if (!sameTransfer(row, activated) || !row.transfer || row.transfer.phase !== 'activating') throw new Error('background_transfer_mismatch');
          row.transfer.phase = 'committed';
        }
      }
      const root = rows[0];
      const issueKey = root.transfer && `repair:${root.transfer.transferId}`;
      const issues = issueKey && root.tasks.some(task => task.requestId === issueKey) ? [] : [...repairs];
      const jobs: Array<[BackgroundTaskRecord, BackgroundWork]> = [];
      let changed = Boolean(activated);
      for (const row of rows) {
        for (const task of row.tasks) {
          if (task.kind === 'join' || settled(task) || task.state === 'needsRepair' || this.live.has(task.taskId)) continue;
          changed = true;
          const receipt = task.resourceId && await this.options.readReceipt?.(task);
          if (receipt) {
            task.state = task.state === 'stopping' ? 'cancelled' : 'finished';
            task.result = { ...receipt, summary: receipt.summary.slice(0, 2048) };
            task.ok = receipt.ok;
            task.exitCode = receipt.exitCode;
            delete task.restart;
            if (task.state === 'finished') completion(task, [task]);
            stamp(task);
            continue;
          }
          const work = task.state === 'registered' && task.restart && await this.options.restart?.(task);
          if (work) {
            task.state = 'active';
            jobs.push([task, work]);
          } else {
            task.issue = task.state === 'registered' ? 'restart_unavailable' : task.state === 'stopping' ? 'background_stop_unconfirmed' : 'previous_result_unknown';
            task.state = 'needsRepair';
            issues.push({ taskId: task.taskId, label: task.label, result: { ok: false, summary: task.issue } });
          }
          stamp(task);
        }
        settleJoins(row);
      }
      if (issues.length) {
        changed = true;
        const id = newId();
        root.tasks.push({
          requestId: issueKey,
          taskId: id,
          kind: 'join',
          state: 'finished',
          ownerNodeId: this.options.nodeId,
          label: 'Recovery required',
          revision: 1,
          updatedAt: Date.now(),
          conversationId: root.conversationId,
          delivery: 'pending',
          event: {
            occurrenceId: `background:${id}`,
            conversationId: root.conversationId,
            results: issues,
            prompt: 'Review these interrupted tasks on this executor. Verify side effects before replanning; never blindly repeat a command.',
          },
        });
      }
      if (changed) await this.save(...rows);
      for (const [task, work] of jobs) this.launch(task, work);
      return rows.filter(row => row.tasks.some(task => task.delivery === 'pending')).map(row => row.conversationId);
    });
    for (const id of wake) await this.drain(id);
  }
}

function sameTransfer(row: BackgroundLedger, handoff: BackgroundHandoff) {
  const frozen = row.transfer;
  return frozen?.transferId === handoff.transferId && frozen.fromNodeId === handoff.fromNodeId &&
    frozen.toNodeId === handoff.toNodeId && frozen.conversationId === handoff.conversationId;
}
