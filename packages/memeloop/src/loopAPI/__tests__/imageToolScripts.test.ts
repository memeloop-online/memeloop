import { describe, expect, it, vi } from 'vitest';
import { configureLoopTestContext } from '../../__tests__/testLoopContext.js';
import { createTestStorage } from '../../__tests__/testStorage.js';
import type { AgentDefinition } from '../../agent/types.js';
import type { ChatMessage } from '../../conversation/index.js';
import type { PortableLlmRequest } from '../../llm/request.js';
import { generateImageConfigSchema, generateImageImpl, updateAvatarConfigSchema, updateAvatarImpl } from '../../tools/builtins/imageTools.js';
import { submitArtifactImpl, submitArtifactSchema } from '../../tools/builtins/submitArtifact.js';
import type { ToolInvocationContext, WorkflowContext } from '../../types.js';
import { createAgentToolLoopRunner } from '../agent-tool-loop/loop.js';

const uploaded = { contentHash: 'sha256:' + 'a'.repeat(64), filename: 'uploaded.png', mimeType: 'image/png', size: 100 };
const generated = { ...uploaded, contentHash: 'sha256:' + 'b'.repeat(64), filename: 'generated.png' };
const devicePath = '/device-a/attachments/generated.blob';

describe('image tools in nested tool scripts', () => {
  it.each(['return image', 'return text', 'publish', 'fail'])('projects only the returned nested script result: %s', async outcome => {
    const messages: ChatMessage[] = [{
      messageId: 'upload',
      turnId: 'upload',
      conversationId: 'script-conversation',
      originNodeId: 'node',
      originSequence: 1,
      lamportClock: 1,
      timestamp: 1,
      role: 'user',
      content: 'Use this image',
      parts: [{ type: 'text', text: 'Use this image' }, { type: 'attachment', attachment: uploaded }],
      attachments: [uploaded],
    }];
    const storage = createTestStorage({ messages });
    storage.readAttachmentData = vi.fn(async () => new Uint8Array(100));
    const hasAttachment = (hash: string) => messages.some(message => message.parts.some(part => part.type === 'attachment' && part.attachment.contentHash === hash));
    storage.conversationReferencesAttachment = async (id, hash) => id === 'script-conversation' && hasAttachment(hash);
    storage.getAttachment = async hash => hash === generated.contentHash ? generated : null;
    const updateAvatar = vi.fn(async (input: { conversationId: string; contentHash: string }) => {
      expect(input.conversationId).toBe('script-conversation');
      expect(hasAttachment(input.contentHash)).toBe(true);
      if (outcome === 'fail' && input.contentHash === generated.contentHash) throw new Error('avatar update failed');
      return { avatarUrl: 'data:image/png;base64,test' };
    });
    const generateImage = vi.fn(async (input: { conversationId: string; referenceImages?: string[] }) => {
      expect(input.conversationId).toBe('script-conversation');
      expect(input.referenceImages).toEqual([uploaded.contentHash]);
      expect(hasAttachment(uploaded.contentHash)).toBe(true);
      return [generated];
    });
    const inner = 'export default async function({tools}) { await tools.call("conversation-set-avatar", {contentHash: "' + uploaded.contentHash +
      '"}); const image = await tools.call("image-generate", {prompt: "make blue", referenceImages: ["' + uploaded.contentHash +
      '"]}); await tools.call("conversation-set-avatar", {contentHash: image.attachments[0].contentHash}); ' +
      (outcome === 'publish'
        ? 'await tools.call("artifact-submit", {contentHash: image.attachments[0].contentHash, caption:"Blue cat"}); return "Shared";'
        : 'return ' + (outcome === 'return text' ? '"Avatar updated"' : 'image') + ';') +
      ' }';
    const source = 'export default async function({tools}) { return await tools.call("run-tool-script", {source: ' + JSON.stringify(inner) + '}); }';
    const definition: AgentDefinition = {
      id: 'test:agent',
      name: 'Test',
      description: '',
      contributions: { prompts: [] },
      version: '1',
      toolPolicy: { allowedTools: ['run-tool-script', 'image-generate', 'conversation-set-avatar', 'artifact-submit'] },
    };
    const requests: PortableLlmRequest[] = [];
    const context: WorkflowContext = {
      storage,
      localNodeId: 'node',
      syncAdapters: [],
      network: { start: async () => {}, stop: async () => {} },
      imageTools: {
        generateImage,
        updateAvatar,
        resolveLocalImagePath: async input => hasAttachment(input.contentHash) ? devicePath : null,
      },
      tools: {
        registerTool: vi.fn(),
        listTools: () => ['image-generate', 'conversation-set-avatar', 'artifact-submit'],
        canCallFromScript: id => ['image-generate', 'conversation-set-avatar', 'artifact-submit'].includes(id),
        getToolParameterSchema: id =>
          id === 'image-generate' ? generateImageConfigSchema : id === 'conversation-set-avatar' ? updateAvatarConfigSchema : id === 'artifact-submit' ? submitArtifactSchema : undefined,
        getTool: id =>
          id === 'image-generate' || id === 'conversation-set-avatar' || id === 'artifact-submit'
            ? (args: Record<string, unknown>, invocation: ToolInvocationContext) =>
              (id === 'image-generate' ? generateImageImpl : id === 'artifact-submit' ? submitArtifactImpl : updateAvatarImpl)(args, {
                ...context,
                activeToolConversationId: invocation.conversationId,
                operationSignal: invocation.signal,
              })
            : undefined,
      },
      llmProvider: {
        name: 'test',
        async *chat(request) {
          requests.push(request);
          if (requests.length === 1) {
            yield { type: 'tool-call', toolCallId: 'script-parent', toolName: 'run-tool-script', input: { source } };
            yield { type: 'finish', finishReason: 'tool-calls' };
          } else {
            yield { type: 'text-delta', id: 'done', text: 'Done' };
            yield { type: 'finish', finishReason: 'stop' };
          }
        },
      },
      agentToolLoop: {},
    };
    configureLoopTestContext(context);
    context.resolveAgentDefinition = async () => definition;
    for await (const _step of createAgentToolLoopRunner(context)({ conversationId: 'script-conversation', runId: 'script-run', message: 'Run the script' })) { /* drain */ }
    expect(generateImage).toHaveBeenCalledOnce();
    const deliveries = messages.filter(message => message.role === 'assistant' && message.parts.some(part => part.type === 'attachment'));
    expect(deliveries).toHaveLength(outcome === 'publish' ? 1 : 0);
    if (outcome === 'publish') {
      expect(deliveries[0]).toMatchObject({ content: 'Blue cat', attachments: [generated] });
      expect(requests[1].messages.map(message => message.role)).toEqual(['user', 'user', 'assistant', 'tool']);
      expect(JSON.stringify(requests[1].messages)).not.toContain(generated.contentHash);
    }
    expect(updateAvatar.mock.calls.map(([input]) => input.contentHash)).toEqual([uploaded.contentHash, generated.contentHash]);
    const parent = messages.find(message => message.parts.some(part => part.type === 'tool-result' && part.toolCallId === 'script-parent'));
    const modelOutput = JSON.stringify(requests[1].messages.filter(message => message.role === 'tool'));
    const generatedRow = messages.find(message => message.parts.some(part => part.type === 'tool-result' && part.toolName === 'image-generate'));
    expect(generatedRow?.parts).toContainEqual({ type: 'attachment', attachment: generated });
    if (outcome === 'return image') {
      expect(parent?.parts).toContainEqual({ type: 'attachment', attachment: generated });
      expect(modelOutput).toContain(devicePath);
    } else {
      expect(parent?.parts.some(part => part.type === 'attachment')).toBe(false);
      expect(modelOutput).not.toContain(devicePath);
    }
    expect(JSON.stringify(messages)).not.toContain(devicePath);
    const modelResults = requests[1].messages.flatMap(message => typeof message.content === 'string' ? [] : message.content.filter(part => part.type === 'tool-result'));
    expect(modelResults.map(part => part.toolCallId)).toEqual(['script-parent']);
  });
});
