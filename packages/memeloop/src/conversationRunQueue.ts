interface PendingRun {
  runId: string;
  priority: boolean;
  supplementTo?: string;
  taking?: boolean;
  start: (asSupplement: boolean) => Promise<undefined | 'defer'>;
}

interface ConversationQueue {
  active: string;
  pending: PendingRun[];
}

/** Only the running loop may pull its own supplements, at an iteration boundary.
 * Everything it leaves behind stays in submission order as an ordinary turn. */
export class ConversationRunQueue {
  private readonly conversations = new Map<string, ConversationQueue>();
  private readonly admissions = new Map<string, Promise<unknown>>();

  /** Serialize preflight and durable acceptance, never the model/tool execution. */
  admit<T>(conversationId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.admissions.get(conversationId) ?? Promise.resolve();
    const admission = previous.catch(() => undefined).then(operation);
    this.admissions.set(conversationId, admission);
    void admission.finally(() => {
      if (this.admissions.get(conversationId) === admission) this.admissions.delete(conversationId);
    }).catch(() => undefined);
    return admission;
  }

  active(conversationId: string): string | undefined {
    return this.conversations.get(conversationId)?.active;
  }

  enqueue(
    conversationId: string,
    runId: string,
    options: { priority: boolean; supplementTo?: string },
    execute: PendingRun['start'],
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const entry: PendingRun = {
        runId,
        ...options,
        start: async asSupplement => {
          try {
            if (await execute(asSupplement) === 'defer') return 'defer';
            resolve();
          } catch (error) {
            reject(error instanceof Error ? error : new Error('Conversation run failed', { cause: error }));
          }
          return undefined;
        },
      };
      const queue = this.conversations.get(conversationId);
      if (queue) {
        const before = entry.priority ? queue.pending.findIndex(item => !item.priority) : -1;
        if (before < 0) queue.pending.push(entry);
        else queue.pending.splice(before, 0, entry);
        return;
      }
      const created = { active: runId, pending: [] };
      this.conversations.set(conversationId, created);
      void this.drain(conversationId, created, entry);
    });
  }

  private async drain(conversationId: string, queue: ConversationQueue, first: PendingRun): Promise<void> {
    let entry: PendingRun | undefined = first;
    while (entry && this.conversations.get(conversationId) === queue) {
      queue.active = entry.runId;
      await entry.start(false);
      entry = queue.pending.shift();
    }
    this.conversations.delete(conversationId);
  }

  async takeSupplements(conversationId: string, runId: string, signal?: AbortSignal): Promise<void> {
    const queue = this.conversations.get(conversationId);
    if (queue?.active !== runId) return;
    // Snapshot to avoid starving the model when new submissions keep arriving.
    for (const item of queue.pending.filter(item => item.supplementTo === runId)) {
      if (signal?.aborted || queue.active !== runId) return;
      if (item.taking || !queue.pending.includes(item)) continue;
      item.taking = true;
      // If cancellation wins during append, keep the exact FIFO slot. The
      // subsequent turn reuses the saved event instead of appending it again.
      if (await item.start(true) === 'defer') return;
      queue.pending.splice(queue.pending.indexOf(item), 1);
    }
  }

  clear(): void {
    this.conversations.clear();
    this.admissions.clear();
  }
}
