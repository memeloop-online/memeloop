import { serveAgent } from '@memeloop/acp/agent';

const connection = serveAgent({
  async start() { return 'fixture'; },
  async resume(id) { return id === 'fixture'; },
  async prompt({ text, signal, permission, update }) {
    await update({ sessionUpdate: 'tool_call', toolCallId: 't', title: 'Fixture' });
    if (text === 'fail') throw new Error('fixture failed after partial output');
    if (text === 'wait') {
      if (!signal.aborted) await new Promise(done => signal.addEventListener('abort', done, { once: true }));
      signal.throwIfAborted();
    }
    const decision = await permission({
      toolCall: { toolCallId: 't', title: 'Fixture' },
      options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    });
    await update({ sessionUpdate: 'tool_call_update', toolCallId: 't', status: 'completed' });
    await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: text + ':' + decision } });
    await update({ sessionUpdate: 'usage_update', used: 3, size: 100 });
  },
});
await connection.closed;
