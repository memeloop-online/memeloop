import { describe, expect, it, vi } from 'vitest';
import { createTestStorage } from '../../__tests__/testStorage.js';
import { buildLlmMessages } from '../../loopAPI/agent-tool-loop/modelMessages.js';
import { runRegistryToolCalls } from '../../loopAPI/agent-tool-loop/toolCallRunner.js';
import { normalizePendingToolCall } from '../../loopAPI/agent-tool-loop/toolUseGate.js';
import { getBuiltinToolPlugins } from '../../loopAPI/plugins/builtinToolsPlugin.js';
import { generateImageImpl, updateAvatarImpl } from '../builtins/imageTools.js';
import { submitArtifactImpl } from '../builtins/submitArtifact.js';
import type { BuiltinToolContext } from '../builtins/types.js';
import { disabledBuiltinToolIds, optionalHostToolIds } from '../defaultToolCapabilities.js';
import { canonicalizeToolResult, MEMELOOP_STRUCTURED_TOOL_KEY } from '../structuredToolResult.js';

const attachment = { contentHash: 'sha256:' + 'a'.repeat(64), filename: 'image.png', mimeType: 'image/png', size: 100 };
function fixture() {
  const storage = createTestStorage();
  const imageTools = { generateImage: vi.fn(async () => [attachment]), updateAvatar: vi.fn(async () => ({ avatarUrl: 'data:image/png;base64,test' })) };
  const context = {
    storage,
    imageTools,
    localNodeId: 'test-node',
    activeToolConversationId: 'conversation',
    tools: { getTool: () => (args: Record<string, unknown>) => generateImageImpl(args, context) },
  } as unknown as BuiltinToolContext;
  return { context, imageTools, storage };
}

describe('portable image tools', () => {
  it('only shares a single authorized attachment, independent of the model input budget', async () => {
    const { context, storage } = fixture();
    storage.conversationReferencesAttachment = vi.fn(async () => false);
    storage.getAttachment = vi.fn(async () => attachment);
    await expect(submitArtifactImpl({ contentHash: attachment.contentHash }, context)).rejects.toThrow('Unknown attachment');
    expect(storage.getAttachment).not.toHaveBeenCalled();
    const large = { ...attachment, filename: 'movie.mp4', mimeType: 'video/mp4', size: 700 * 1024 * 1024 };
    const importArtifact = vi.fn(async () => large);
    context.importArtifact = importArtifact;
    await expect(submitArtifactImpl({ path: 'movie.mp4', contentHash: attachment.contentHash }, context)).rejects.toThrow('either');
    expect(importArtifact).not.toHaveBeenCalled();
    await expect(submitArtifactImpl({ path: 'movie.mp4', filename: '../oops' }, context)).rejects.toThrow('filename');
    const result = await submitArtifactImpl({ path: 'movie.mp4', caption: 'Preview' }, context);
    expect(result).toMatchObject({ [MEMELOOP_STRUCTURED_TOOL_KEY]: { attachments: [large] } });
    expect(importArtifact).toHaveBeenCalledWith({ conversationId: 'conversation', path: 'movie.mp4', signal: undefined });
    await expect(submitArtifactImpl({ path: 'movie.mp4' }, { ...context, operationSignal: AbortSignal.abort() })).rejects.toThrow();
    expect(optionalHostToolIds(context, { defaultTools: ['submitArtifact'] })).toEqual(['submitArtifact']);
    expect(disabledBuiltinToolIds({ agentFrameworkConfig: { prompts: [], plugins: [], disabledTools: ['submitArtifact'] } }).has('submitArtifact')).toBe(true);
  });

  it('distinguishes older remote references from required new uploads when switching executors', async () => {
    const { context, storage } = fixture();
    storage.getAttachment = vi.fn(async () => null);
    storage.readAttachmentData = vi.fn(async () => null);
    const definition = {
      id: 'profile',
      name: 'Test',
      description: '',
      tools: [],
      version: '1',
      systemPrompt: 'stale',
      contributions: { prompts: [{ id: 's', text: 'current', role: 'system' as const }] },
    };
    const old = {
      messageId: 'old',
      turnId: 'old',
      originNodeId: 'other',
      conversationId: 'conversation',
      originSequence: 1,
      lamportClock: 1,
      timestamp: 1,
      role: 'user' as const,
      content: '',
      parts: [{ type: 'attachment' as const, attachment }],
    };
    const current = { ...old, messageId: 'next', turnId: 'next', content: 'Continue', parts: [{ type: 'text' as const, text: 'Continue' }] };
    const history = await buildLlmMessages(context, definition, [old, current]);
    expect(history[0]?.content).toBe('current');
    expect(history[1]?.content).toContain('Historical attachment unavailable');
    expect(storage.readAttachmentData).not.toHaveBeenCalled();
    await expect(buildLlmMessages(context, definition, [old])).rejects.toThrow('is unavailable');
  });

  it('makes uploaded image references visible to the model for later image and avatar calls', async () => {
    const { context } = fixture();
    context.storage.readAttachmentData = vi.fn(async () => new Uint8Array(attachment.size));
    const messages = await buildLlmMessages(context, { id: 'definition', name: 'Image assistant', description: '', systemPrompt: '', tools: [], version: '1' }, [{
      messageId: 'uploaded-image',
      turnId: 'uploaded-image',
      conversationId: 'conversation',
      originNodeId: 'node',
      originSequence: 1,
      lamportClock: 1,
      timestamp: 1,
      role: 'user',
      content: 'Use this image',
      parts: [{ type: 'text', text: 'Use this image' }, { type: 'attachment', attachment }],
      attachments: [attachment],
    }]);
    const user = messages.find(message => message.role === 'user');
    expect(user?.content).toContainEqual({
      type: 'text',
      text: 'Image attachment reference for tools: ' + JSON.stringify({ contentHash: attachment.contentHash, filename: attachment.filename }),
    });
    expect(user?.content).toContainEqual(expect.objectContaining({ type: 'image', mediaType: 'image/png' }));
  });

  it('registers image tools only for a host that provides the image capability', async () => {
    const { imageTools } = fixture();
    const implementations = new Map<string, unknown>();
    const registry = {
      registerTool: (id: string, implementation: unknown) => {
        implementations.set(id, implementation);
      },
      unregisterTool: (id: string) => implementations.delete(id),
      getTool: (id: string) => implementations.get(id),
      listTools: () => [...implementations.keys()],
    };
    const context = {
      storage: {},
      llmProvider: { name: 'test', chat: vi.fn() },
      tools: registry,
      toolRegistry: registry,
      syncAdapters: [],
      network: { start: vi.fn(), stop: vi.fn() },
    };
    const plugin = getBuiltinToolPlugins().find(candidate => candidate.id === 'builtin:generate-image');
    if (!plugin?.install) throw new Error('Image plugin must provide an install hook');
    plugin.install(context);
    expect(implementations.size).toBe(0);
    const dispose = plugin.install({ ...context, imageTools });
    const implementation = registry.getTool('generateImage') as (arguments_: Record<string, unknown>, invocation: { conversationId: string }) => Promise<unknown>;
    await implementation({ prompt: 'draw' }, { conversationId: 'invoked-conversation' });
    expect(imageTools.generateImage).toHaveBeenCalledWith({ conversationId: 'invoked-conversation', prompt: 'draw' }, { signal: undefined });
    if (typeof dispose === 'function') dispose();
    expect(implementations.size).toBe(0);
  });

  it('persists generated attachment parts on the canonical tool result in the active turn', async () => {
    const { context, storage, imageTools } = fixture();
    const call = normalizePendingToolCall({ found: true, toolId: 'generateImage', parameters: { prompt: 'draw a cat' }, toolCallId: 'call-1', originalText: '' });
    for await (
      const _step of runRegistryToolCalls({
        context,
        agentToolLoopOptions: {},
        conversationId: 'conversation',
        turnId: 'turn',
        messageIdentity: 'message',
        calls: [call],
        parallel: false,
        recentToolCalls: [],
      })
    ) { /* drain */ }
    expect(imageTools.generateImage).toHaveBeenCalledWith({ conversationId: 'conversation', prompt: 'draw a cat' }, { signal: undefined });
    const message = storage.state.messages[0];
    expect(message).toMatchObject({ role: 'tool', turnId: 'turn', attachments: [attachment] });
    expect(message.parts).toContainEqual({ type: 'attachment', attachment });
    expect(message.parts[0]).toMatchObject({ type: 'tool-result', toolCallId: 'call-1', isError: false });
  });
  it('updates only the current conversation avatar and forwards cancellation', async () => {
    const { context, imageTools } = fixture();
    const controller = new AbortController();
    context.operationSignal = controller.signal;
    await updateAvatarImpl({ contentHash: attachment.contentHash, conversationId: 'another-conversation' }, context);
    expect(imageTools.updateAvatar).toHaveBeenCalledWith({ conversationId: 'conversation', contentHash: attachment.contentHash }, { signal: controller.signal });
    controller.abort();
    await expect(updateAvatarImpl({ contentHash: attachment.contentHash }, context)).rejects.toThrow();
    expect(imageTools.updateAvatar).toHaveBeenCalledTimes(1);
  });
  it('rejects invalid inputs before calling the host', async () => {
    const { context, imageTools } = fixture();
    await expect(generateImageImpl({ prompt: 'draw', referenceImages: ['https://untrusted.test/image'] }, context)).rejects.toThrow('invalid_reference_images');
    await expect(generateImageImpl({ prompt: 'draw', numImages: 5 }, context)).rejects.toThrow('invalid_image_dimensions');
    await expect(generateImageImpl({ prompt: 'draw', width: 1024 }, context)).rejects.toThrow('required_together');
    expect(imageTools.generateImage).not.toHaveBeenCalled();
  });
  it('detaches attachment results and rejects malformed or oversized references', () => {
    const raw = { [MEMELOOP_STRUCTURED_TOOL_KEY]: { summary: 'created', attachments: [attachment] } };
    expect(canonicalizeToolResult(raw).attachments).toEqual([attachment]);
    expect(canonicalizeToolResult(raw).attachments?.[0]).not.toBe(attachment);
    for (const invalid of [{ ...attachment, contentHash: 'file:///tmp/a' }, { ...attachment, size: 2 ** 31 }, { ...attachment, data: 'base64' }]) {
      expect(() => canonicalizeToolResult({ [MEMELOOP_STRUCTURED_TOOL_KEY]: { summary: 'created', attachments: [invalid] } })).toThrow('invalid_structured_result');
    }
  });
});
