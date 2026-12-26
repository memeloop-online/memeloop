/**
 * AgentDefinitionEditorController — headless controller for editing an agent definition.
 *
 * Manages definition loading, autosave, schema loading, preview agent lifecycle,
 * and scheduled task CRUD.
 *
 * No React, DOM, Electron, MUI, Zustand, or RxJS dependency.
 */

import type { AgentDefinition } from '../agent/types.js';
import type { WorkflowReference } from '../loopAPI/types.js';
import type {
  AgentDefinitionEditorState,
  AgentDefinitionRepository,
  AgentInstanceClient,
  CreateScheduledTaskInput,
  ScheduledTask,
  ScheduledTaskClient,
  ScheduledTaskPage,
} from './types.js';

/** Partial state emitted to the listener. */
export type EditorStateChange = Partial<AgentDefinitionEditorState>;

/** Listener for editor state changes. */
export type EditorStateListener = (change: EditorStateChange) => void;

/** Schedule editor sub-state for the UI layer. */
export interface ScheduleEditorState {
  mode: 'none' | 'cron';
  activeHoursStart: string;
  activeHoursEnd: string;
  cronExpression: string;
  timezone: string;
  message: string;
  existingTaskId?: string;
}

/** Options for creating an AgentDefinitionEditorController. */
export interface AgentDefinitionEditorControllerOptions {
  definitionRepository: AgentDefinitionRepository;
  agentInstanceClient: AgentInstanceClient;
  scheduledTaskClient: ScheduledTaskClient;
  /** Required host observer for every recoverable background operation failure. */
  onError(error: unknown, operation: AgentDefinitionEditorOperation): void;
  /** Debounce interval for autosave in ms. Default 1000. */
  autosaveDebounceMs?: number;
}

export type AgentDefinitionEditorOperation =
  | 'autosave'
  | 'load-definition'
  | 'load-prompt-schema'
  | 'reload-prompt-schema'
  | 'save'
  | 'start-preview';

/**
 * Headless controller for editing an agent definition.
 *
 * Call {@link loadDefinition} to start, then {@link subscribe} for state updates.
 */
export class AgentDefinitionEditorController {
  private readonly options: Required<AgentDefinitionEditorControllerOptions>;
  private listener: EditorStateListener | null = null;
  private state: AgentDefinitionEditorState = {
    agentDefinition: null,
    agentName: '',
    previewAgentId: null,
    isLoading: false,
    isSaving: false,
    promptSchema: null,
  };
  private autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  private loadRevision = 0;
  private schemaRevision = 0;

  constructor(options: AgentDefinitionEditorControllerOptions) {
    this.options = {
      autosaveDebounceMs: 1_000,
      ...options,
    };
  }

  // ── Lifecycle ─────────────────────────────────────────────────

  /** Load an agent definition and its prompt schema. */
  async loadDefinition(definitionId: string): Promise<void> {
    const revision = ++this.loadRevision;
    ++this.schemaRevision;
    this.emit({ isLoading: true, agentDefinition: null, agentName: '', promptSchema: null, previewAgentId: null });

    try {
      const [definition, previewAgentId] = await Promise.all([
        this.options.definitionRepository.getAgentDef(definitionId),
        this.findOrCreatePreviewAgent(definitionId),
      ]);

      if (revision !== this.loadRevision) return;
      if (!definition) {
        this.emit({ isLoading: false });
        return;
      }

      const schema = definition.promptSchema;
      const promptSchema = schema && typeof schema === 'object' && !Array.isArray(schema) ? schema as Record<string, unknown> : null;
      this.emit({
        agentDefinition: definition,
        agentName: definition.name,
        previewAgentId,
        isSaving: false,
        promptSchema,
      });
      if (!promptSchema && definition.workflow) await this.resolveSchema(definition.workflow, 'load-prompt-schema');
    } catch (error) {
      if (revision === this.loadRevision) this.options.onError(error, 'load-definition');
    } finally {
      if (revision === this.loadRevision) this.emit({ isLoading: false });
    }
  }

  /** Update the agent definition field. Triggers debounced autosave. */
  updateDefinition(change: Partial<AgentDefinition> & { id: string }): void {
    if (this.state.agentDefinition?.id !== change.id) return;
    const updated = { ...this.state.agentDefinition, ...change };
    const workflowChanged = updated.workflow !== this.state.agentDefinition.workflow;
    this.emit({ agentDefinition: updated, agentName: updated.name });
    if (workflowChanged) void this.reloadSchema(updated.workflow);
    this.scheduleAutosave(updated);
  }

  /** Force an immediate save to the repository. */
  async saveNow(): Promise<void> {
    if (!this.state.agentDefinition) return;
    this.emit({ isSaving: true });
    try {
      await this.options.definitionRepository.updateAgentDef({
        ...this.state.agentDefinition,
        name: this.state.agentName,
      });
    } catch (error) {
      this.options.onError(error, 'save');
    } finally {
      this.emit({ isSaving: false });
    }
  }

  /** An injected workflow may have no reference; never silently choose a built-in. */
  async reloadSchema(workflow: WorkflowReference | undefined): Promise<void> {
    await this.resolveSchema(workflow, 'reload-prompt-schema');
  }

  private async resolveSchema(workflow: WorkflowReference | undefined, operation: 'load-prompt-schema' | 'reload-prompt-schema'): Promise<void> {
    const revision = ++this.schemaRevision;
    this.emit({ promptSchema: null });
    if (!workflow) return;
    try {
      const schema = await this.options.agentInstanceClient.getWorkflowSchema(workflow);
      if (revision === this.schemaRevision) this.emit({ promptSchema: schema });
    } catch (error) {
      if (revision === this.schemaRevision) this.options.onError(error, operation);
    }
  }

  // ── Preview agent lifecycle ───────────────────────────────────

  /** Get or create a preview agent instance tied to this definition. */
  private async findOrCreatePreviewAgent(definitionId: string): Promise<string | null> {
    try {
      const result = await this.options.agentInstanceClient.createAgent(definitionId, {
        preview: true,
      });
      return result.id;
    } catch (error) {
      this.options.onError(error, 'start-preview');
      return null;
    }
  }

  // ── Scheduled tasks ───────────────────────────────────────────

  async loadScheduledTasks(): Promise<ScheduledTaskPage> {
    if (!this.state.previewAgentId) {
      return { items: [], hasMoreAfter: false, partial: false, sources: [] };
    }
    return this.options.scheduledTaskClient.listScheduledTasksForAgent(
      this.state.previewAgentId,
    );
  }

  async saveScheduledTask(input: CreateScheduledTaskInput): Promise<ScheduledTask> {
    return this.options.scheduledTaskClient.createScheduledTask(input);
  }

  async deleteScheduledTask(taskId: string): Promise<void> {
    return this.options.scheduledTaskClient.deleteScheduledTask(taskId);
  }

  // ── Subscription ──────────────────────────────────────────────

  subscribe(listener: EditorStateListener): () => void {
    this.listener = listener;
    listener(this.state);
    return () => {
      if (this.listener === listener) this.listener = null;
    };
  }

  getState(): AgentDefinitionEditorState {
    return this.state;
  }

  // ── Private ───────────────────────────────────────────────────

  private emit(change: EditorStateChange): void {
    this.state = { ...this.state, ...change };
    this.listener?.(change);
  }

  private scheduleAutosave(definition: AgentDefinition): void {
    if (this.autosaveTimer !== null) clearTimeout(this.autosaveTimer);
    this.autosaveTimer = setTimeout(() => {
      this.options.definitionRepository.updateAgentDef(definition).catch((error: unknown) => {
        this.options.onError(error, 'autosave');
      });
    }, this.options.autosaveDebounceMs);
  }
}
