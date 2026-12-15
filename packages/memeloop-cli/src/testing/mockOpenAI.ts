import http from 'node:http';

// ─── Types ──────────────────────────────────────────────────────────────

export interface MockRule {
  /** Assistant content, or the JSON arguments when returning a native tool call. */
  response: string;
  /** Return a native function call rather than assistant text. */
  toolCall?: { id: string; name: string };
  /** Whether to simulate streaming via SSE chunks (default false). */
  stream?: boolean;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  /** Optional: split response into multiple SSE chunks via this separator. */
  splitSeparator?: string;
}

export interface StartedMockOpenAI {
  server: http.Server;
  port: number;
  baseUrl: string;
  /** Raw chat completion bodies in arrival order. */
  readonly requestBodies: readonly string[];
  /** Replace all rules. Does NOT reset call count. */
  setRules(rules: MockRule[]): void;
  /** Append additional rules to the end. */
  addRules(rules: MockRule[]): void;
  /** Reset call count to 0 (next API call = rules[0]). */
  resetCount(): void;
  /** Stop the server. */
  stop(): Promise<void>;
}

// ─── Implementation ─────────────────────────────────────────────────────

export async function startMockOpenAI(rules: MockRule[]): Promise<StartedMockOpenAI> {
  let currentRules: MockRule[] = [...rules];
  let callIndex = 0;
  const requestBodies: string[] = [];

  const server = http.createServer((request, response) => {
    const url = request.url ?? '/';

    // CORS preflight
    if (request.method === 'OPTIONS') {
      response.setHeader('Access-Control-Allow-Origin', '*');
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      response.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      response.writeHead(200);
      response.end();
      return;
    }

    // Admin: reset call count
    if (request.method === 'POST' && url === '/reset') {
      callIndex = 0;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ success: true }));
      return;
    }

    // Chat completions
    if (request.method === 'POST' && url.startsWith('/v1/chat/completions')) {
      let body = '';
      request.on('data', (d: Buffer) => {
        body += d.toString();
      });
      request.on('end', () => {
        requestBodies.push(body);
        const ruleIndex = Math.min(callIndex, currentRules.length - 1);
        const rule = currentRules[ruleIndex];
        callIndex += 1;

        if (!rule) {
          response.writeHead(200, { 'Content-Type': 'application/json' });
          response.end(
            JSON.stringify({
              id: `chatcmpl_mock_empty`,
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: 'mock-model',
              choices: [],
              usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
            }),
          );
          return;
        }

        const isStream = body.includes('"stream":true') || rule.stream === true;

        if (isStream) {
          // SSE streaming
          response.setHeader('Content-Type', 'text/event-stream');
          response.setHeader('Cache-Control', 'no-cache');
          response.setHeader('Connection', 'keep-alive');
          response.writeHead(200);

          const separator = rule.splitSeparator ?? '<stream_split>';
          const chunks = rule.response.split(separator);
          const completionId = `chatcmpl_mock_${callIndex}`;

          const writeChunk = (
            delta: Record<string, unknown>,
            finishReason: string | null = null,
          ) => {
            if (response.writableEnded) return;
            const payload = {
              id: completionId,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: 'mock-model',
              choices: [{ index: 0, delta, finish_reason: finishReason }],
              ...(finishReason && rule.usage ? { usage: rule.usage } : {}),
            };
            response.write(`data: ${JSON.stringify(payload)}\n\n`);
          };

          // 1) role chunk
          writeChunk({ role: 'assistant', content: null });
          // 2) content chunks
          const tool = rule.toolCall;
          for (const [index, chunk] of chunks.entries()) {
            if (tool) {
              const call = index === 0
                ? { index: 0, id: tool.id, type: 'function', function: { name: tool.name, arguments: chunk } }
                : { index: 0, function: { arguments: chunk } };
              writeChunk({ tool_calls: [call] });
            } else {
              writeChunk({ content: chunk });
            }
          }
          // 3) final done chunk
          writeChunk({}, tool ? 'tool_calls' : 'stop');
          response.write(`data: [DONE]\n\n`);
          response.end();
          return;
        }

        // Non-streaming JSON
        const payload = {
          id: `chatcmpl_mock`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'mock-model',
          choices: [
            {
              index: 0,
              message: rule.toolCall
                ? {
                  role: 'assistant',
                  content: null,
                  tool_calls: [{ id: rule.toolCall.id, type: 'function', function: { name: rule.toolCall.name, arguments: rule.response } }],
                }
                : { role: 'assistant', content: rule.response },
              finish_reason: rule.toolCall ? 'tool_calls' : 'stop',
            },
          ],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        };
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(payload));
      });
      return;
    }

    // 404
    response.writeHead(404, { 'Content-Type': 'text/plain' });
    response.end('Not Found');
  });

  await new Promise<void>((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
    server.on('error', reject);
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to start mock OpenAI server');
  }

  return {
    server,
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requestBodies,
    setRules(r: MockRule[]) {
      currentRules = [...r];
    },
    addRules(r: MockRule[]) {
      currentRules.push(...r);
    },
    resetCount() {
      callIndex = 0;
    },
    async stop() {
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        })
      );
    },
  };
}
