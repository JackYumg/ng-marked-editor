import { AiStreamEvent } from '@ng-marked-editor/ai-core';
import { OpenAiCompatibleAdapter } from './openai-compatible.adapter';

/** 构造可读 SSE Response，按指定分块返回，验证跨块解析 */
function sseResponse(chunks: string[], init: ResponseInit = { status: 200 }): Response {
  const encoder = new TextEncoder();
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(chunks[index++]));
    }
  });
  return new Response(stream, {
    status: init.status,
    headers: { 'Content-Type': 'text/event-stream' }
  });
}

async function collect(adapter: OpenAiCompatibleAdapter): Promise<AiStreamEvent[]> {
  const events: AiStreamEvent[] = [];
  for await (const event of adapter.stream({ messages: [] })) {
    events.push(event);
  }
  return events;
}

describe('OpenAiCompatibleAdapter', () => {
  it('解析 CRLF、跨行 data、reasoning_content 与正文，并以 [DONE] 结束', async () => {
    const sse = [
      ': heartbeat\r\n\r\n',
      'data: {"choices":[{"delta":{"reasoning_content":"思考"}}]}\r\n\r\n',
      'data: {"choices":[{"delta":{"reasoning":"过程"}}]}\r\n\r\n',
      'data: {"choices":[{"delta":{"content":"你好"}}]}\r\n\r\n',
      'data: {"choices":[{"delta":{"content":"世界"},"finish_reason":"stop"}]}\r\n\r\n',
      'data: [DONE]\r\n\r\n'
    ];
    const adapter = new OpenAiCompatibleAdapter({
      baseUrl: '/api/ai',
      fetchImpl: async () => sseResponse(sse)
    });

    const events = await collect(adapter);
    expect(events).toEqual([
      { type: 'reasoning-delta', text: '思考' },
      { type: 'reasoning-delta', text: '过程' },
      { type: 'content-delta', text: '你好' },
      { type: 'content-delta', text: '世界' },
      { type: 'done', finishReason: 'stop' }
    ]);
  });

  it('SSE 数据被拆成多个网络块时仍能正确解析中文', async () => {
    const full = 'data: {"choices":[{"delta":{"content":"中文内容"}}]}\n\ndata: [DONE]\n\n';
    const chunks = [full.slice(0, 11), full.slice(11, 37), full.slice(37)];
    const adapter = new OpenAiCompatibleAdapter({
      baseUrl: 'https://example.com/v1',
      fetchImpl: async () => sseResponse(chunks)
    });
    const events = await collect(adapter);
    expect(events.filter((e) => e.type === 'content-delta')).toEqual([
      { type: 'content-delta', text: '中文内容' }
    ]);
  });

  it('请求地址、模型、消息、Authorization 与 signal 符合配置', async () => {
    let captured: RequestInit | undefined;
    let endpoint = '';
    const controller = new AbortController();
    const adapter = new OpenAiCompatibleAdapter({
      baseUrl: 'https://example.com/v1/',
      model: 'test-model',
      apiKey: 'secret-key',
      headers: { 'X-Trace': 'trace' },
      fetchImpl: async (url, init) => {
        endpoint = String(url);
        captured = init;
        return sseResponse(['data: [DONE]\n\n']);
      }
    });

    const events: AiStreamEvent[] = [];
    for await (const event of adapter.stream({
      messages: [{ role: 'user', content: 'hi' }],
      signal: controller.signal
    })) {
      events.push(event);
    }

    expect(endpoint).toBe('https://example.com/v1/chat/completions');
    expect(captured?.method).toBe('POST');
    expect(captured?.signal).toBe(controller.signal);
    expect((captured?.headers as Record<string, string>)['Authorization']).toBe('Bearer secret-key');
    expect((captured?.headers as Record<string, string>)['X-Trace']).toBe('trace');
    expect(JSON.parse(String(captured?.body))).toMatchObject({
      model: 'test-model',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true
    });
    expect(events.at(-1)?.type).toBe('done');
  });

  it('HTTP 401/429/500 映射为 http 错误且不泄露响应中的密钥', async () => {
    for (const status of [401, 429, 500]) {
      const adapter = new OpenAiCompatibleAdapter({
        baseUrl: '/api',
        apiKey: 'super-secret-key',
        fetchImpl: async () => new Response('invalid super-secret-key', { status })
      });

      await expect(collect(adapter)).rejects.toMatchObject({
        code: 'http',
        status
      });
      await collect(adapter).catch((error) => {
        expect(error.message).not.toContain('super-secret-key');
        expect(error.message).toContain('[REDACTED]');
      });
    }
  });

  it('网络异常映射 network，调用方 abort 映射 aborted', async () => {
    const networkAdapter = new OpenAiCompatibleAdapter({
      baseUrl: '/api',
      apiKey: 'super-secret-key',
      fetchImpl: async () => { throw new Error('network failed super-secret-key'); }
    });
    await expect(collect(networkAdapter)).rejects.toMatchObject({ code: 'network' });
    await collect(networkAdapter).catch((error) => {
      expect(error.message).not.toContain('super-secret-key');
      expect(error.cause).toBeUndefined();
      expect(error.stack).not.toContain('super-secret-key');
      expect(JSON.stringify(error)).not.toContain('super-secret-key');
    });

    const controller = new AbortController();
    const abortAdapter = new OpenAiCompatibleAdapter({
      baseUrl: '/api',
      fetchImpl: (_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      })
    });
    const iterator = abortAdapter.stream({ messages: [], signal: controller.signal })[Symbol.asyncIterator]();
    const next = iterator.next();
    await Promise.resolve();
    controller.abort();
    await expect(next).rejects.toMatchObject({ code: 'aborted' });
  });

  it('非法 JSON 映射为 parse 错误，且原始输入中的秘密不随 cause 泄露', async () => {
    const secret = 'parse-secret-123456789';
    const adapter = new OpenAiCompatibleAdapter({
      baseUrl: '/api',
      fetchImpl: async () => sseResponse([`data: {"token":"${secret}" broken}\n\n`])
    });
    await expect(collect(adapter)).rejects.toMatchObject({ code: 'parse' });
    await collect(adapter).catch((error) => {
      expect(error.message).not.toContain(secret);
      expect(error.cause).toBeUndefined();
      expect(error.stack).not.toContain(secret);
      expect(JSON.stringify(error)).not.toContain(secret);
    });
  });
});
