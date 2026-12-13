import { sha256HexSync } from '../encoding/sha256.js';
import {
  type ConversationInbox,
  type ConversationInboxBatch,
  type ConversationInboxDelivery,
  type ConversationInboxHost,
  type ConversationInboxStore,
  createConversationInbox,
} from './conversationInbox.js';
import { persistConversationInboxBatch } from './conversationInboxMessage.js';
import { type ConversationMentionInput, persistConversationMention } from './conversationMention.js';

/** Indexed recovery ports; implementations must retain their bound principal scope. */
export interface ConversationInboxCoordinatorStore extends ConversationInboxStore {
  listWakeBatches(input: { afterBatchId?: string; limit?: number }): Promise<ConversationInboxBatch[]>;
  listPending(input: { conversationId?: string; afterSequence?: number; limit?: number }): Promise<ConversationInboxDelivery[]>;
}

export interface ConversationInboxLifecycle {
  acceptsInbox?(conversationId: string): Promise<boolean>;
  isBusy(conversationId: string): Promise<boolean>;
  /** Notify only after the terminal run state has been committed. */
  subscribe(conversationId: string, onTerminal: () => void): Promise<() => void>;
  onError(error: unknown): void;
}

export interface ConversationInboxCoordinatorOptions extends ConversationInboxHost {
  store: ConversationInboxCoordinatorStore;
  lifecycle: ConversationInboxLifecycle;
  /** Admit the persisted reference root using requestId as both request and turn identity.
   * Resolve after durable acceptance; do not wait for model completion. */
  wake(delivery: ConversationInboxDelivery, requestId: string): Promise<void>;
}

export interface ConversationInboxCoordinator extends ConversationInbox {
  deliverMention(input: ConversationMentionInput): Promise<void>;
  restore(onError?: (error: unknown) => void): Promise<void>;
  dispose(): void;
}

/** Create once per bound principal/runtime and share this inbox with tools and host sends.
 * Busy runs freeze through their normal workflow; only idle conversations are admitted here.
 * Hosts must not register a second inbox wake listener alongside this coordinator. */
export function createConversationInboxCoordinator(options: ConversationInboxCoordinatorOptions): ConversationInboxCoordinator {
  return new InboxCoordinator(options);
}

class InboxCoordinator implements ConversationInboxCoordinator {
  private readonly inbox: ConversationInbox;
  private readonly checks = new Map<string, Promise<void>>();
  private readonly dirty = new Set<string>();
  private readonly subscriptions = new Map<string, () => void>();
  private readonly reservations = new Map<string, ConversationInboxBatch>();
  private disposed = false;
  private restoreTask: Promise<void> | undefined;
  private readonly wakeTasks = new Map<string, Promise<void>>();
  private readonly mentionTasks = new Map<string, Promise<void>>();
  public constructor(private readonly options: ConversationInboxCoordinatorOptions) {
    this.inbox = createConversationInbox(options);
  }

  public dispose(): void {
    this.disposed = true;
    this.dirty.clear();
    this.reservations.clear();
    for (const unsubscribe of this.subscriptions.values()) unsubscribe();
    this.subscriptions.clear();
  }
  public deliverMention(request: ConversationMentionInput): Promise<void> {
    const input = {
      ...request,
      recipientConversationIds: Array.isArray(request?.recipientConversationIds) ? [...(request.recipientConversationIds as readonly string[])] : request?.recipientConversationIds,
    };
    const key = JSON.stringify([input.sourceConversationId, input.requestId]);
    const previous = this.mentionTasks.get(key) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      if (this.disposed) throw new Error('conversation_inbox_coordinator_disposed');
      const deliveries = await persistConversationMention({ ...this.options, send: value => this.inbox.send(value) }, input);
      // Persist all targets before a wake failure can interrupt the UI request.
      await Promise.all(deliveries.map(delivery => this.check(delivery.targetConversationId)));
    }).finally(() => {
      if (this.mentionTasks.get(key) === task) this.mentionTasks.delete(key);
    });
    this.mentionTasks.set(key, task);
    return task;
  }

  public async send(input: Parameters<ConversationInbox['send']>[0]): Promise<ConversationInboxDelivery> {
    if (this.disposed) throw new Error('conversation_inbox_coordinator_disposed');
    const delivery = await this.inbox.send(input);
    await this.check(delivery.targetConversationId);
    return delivery;
  }
  public readMessages(input: Parameters<ConversationInbox['readMessages']>[0]) {
    return this.inbox.readMessages(input);
  }
  public freeze(input: Parameters<ConversationInbox['freeze']>[0]) {
    return this.inbox.freeze(input);
  }

  private check(conversationId: string): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.dirty.add(conversationId);
    const current = this.checks.get(conversationId);
    if (current) return current;
    const task = (async () => {
      // Coalesce concurrent committed deliveries without adding latency to the model stream.
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      try {
        while (this.dirty.delete(conversationId)) await this.checkOnce(conversationId);
      } finally {
        this.checks.delete(conversationId);
      }
    })();
    this.checks.set(conversationId, task);
    return task;
  }

  private async checkOnce(conversationId: string): Promise<void> {
    if (this.disposed || await this.options.lifecycle.acceptsInbox?.(conversationId) === false) return;
    if (!this.subscriptions.has(conversationId)) {
      // Subscribe BEFORE reading run state: a terminal event between the read and subscription must not be lost.
      const unsubscribe = await this.options.lifecycle.subscribe(conversationId, () => {
        void this.check(conversationId).catch((error: unknown) => {
          this.options.lifecycle.onError(error);
        });
      });
      if (this.disposed) {
        unsubscribe();
        return;
      }
      this.subscriptions.set(conversationId, unsubscribe);
    }
    if (await this.options.lifecycle.isBusy(conversationId)) return;
    const retry = this.reservations.get(conversationId);
    if (retry) {
      await this.wakeBatch(retry);
      this.reservations.delete(conversationId);
      return;
    }
    const pending = await this.options.store.listPending({ conversationId, limit: 1 });
    if (!pending.length) {
      this.subscriptions.get(conversationId)?.();
      this.subscriptions.delete(conversationId);
      return;
    }
    const first = pending[0];
    const batchId = 'wake:' + sha256HexSync(new TextEncoder().encode(JSON.stringify([conversationId, first.sourceConversationId, first.deliveryId])));
    const batch = await this.inbox.freeze({ conversationId, batchId });
    if (!batch.deliveries.length) return;
    this.reservations.set(conversationId, batch);
    await this.wakeBatch(batch);
    this.reservations.delete(conversationId);
  }

  private wakeBatch(batch: ConversationInboxBatch): Promise<void> {
    const key = JSON.stringify([batch.conversationId, batch.batchId]);
    const existing = this.wakeTasks.get(key);
    if (existing) return existing;
    const task = this.persistAndWakeBatch(batch).finally(() => {
      this.wakeTasks.delete(key);
    });
    this.wakeTasks.set(key, task);
    return task;
  }

  private async persistAndWakeBatch(batch: ConversationInboxBatch): Promise<void> {
    if (this.disposed || await this.options.lifecycle.acceptsInbox?.(batch.conversationId) === false) return;
    if (!await this.options.canAccessConversation(batch.conversationId)) return;
    if (!this.options.localNodeId || !this.options.storage.appendLocalEventsAtomic) throw new Error('conversation_inbox_wake_persistence_unavailable');
    const requestId = 'inbox-' + batch.batchId;
    const existing = await this.options.storage.getMessageById?.(batch.conversationId, requestId);
    if (!existing) {
      await persistConversationInboxBatch(
        { appendLocalEventsAtomic: drafts => this.options.storage.appendLocalEventsAtomic!(drafts) },
        batch,
        requestId,
        this.options.localNodeId,
      );
    }
    if (!this.disposed) await this.options.wake(batch.deliveries[0], requestId);
  }

  public restore(onError: (error: unknown) => void = error => {
    this.options.lifecycle.onError(error);
  }): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.restoreTask) return this.restoreTask;
    this.restoreTask = this.restorePending(onError).finally(() => {
      this.restoreTask = undefined;
    });
    return this.restoreTask;
  }

  private async restorePending(onError: (error: unknown) => void): Promise<void> {
    // A claim may have committed before its source event or durable run acceptance. Replay its stable identity.
    let afterBatchId = '';
    while (!this.disposed) {
      const batches = await this.options.store.listWakeBatches({ afterBatchId, limit: 100 });
      if (!batches.length) break;
      for (const batch of batches) {
        afterBatchId = batch.batchId;
        try {
          await this.wakeBatch(batch);
        } catch (error) {
          onError(error);
        }
      }
    }
    let afterSequence = 0;
    while (!this.disposed) {
      const pending = await this.options.store.listPending({ afterSequence, limit: 100 });
      if (!pending.length) return;
      for (const delivery of pending) {
        afterSequence = delivery.sequence;
        try {
          await this.check(delivery.targetConversationId);
        } catch (error) {
          onError(error);
        }
      }
    }
  }
}
