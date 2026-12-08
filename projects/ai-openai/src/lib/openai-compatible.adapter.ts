import {
  AiStreamAdapter,
  AiStreamError,
  AiStreamEvent,
  AiStreamRequest,
  redactSensitiveText,
  sanitizeHeaders
} from '@ng-marked-editor/ai-core';

/** OpenAI 兼容适配器配置 */
export interface OpenAiCompatibleOptions {
  /** 服务地址，例如 https://api.openai.com/v1 或宿主代理 /api/ai */
  baseUrl: string;
  /** 模型名；也可在每次 request.model 中覆盖 */
  model?: string;
  /** 浏览器直连时使用；生产环境建议由后端代理注入 */
  apiKey?: string;
  /** 额外请求头，可覆盖默认值 */
  headers?: Record<string, string>;
  /** 自定义 fetch，便于测试或接入宿主 HTTP 客户端 */
  fetchImpl?: typeof fetch;
  /** 默认采样参数等，会合并到请求体 options */
  defaultOptions?: Record<string, unknown>;
}

interface OpenAiChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
    };
    finish_reason?: string | null;
  }>;
  error?: { message?: string; type?: string };
}

/**
 * OpenAI Chat Completions 兼容流式适配器。
 * 仅依赖原生 fetch/ReadableStream，不引入厂商 SDK。
 */
export class OpenAiCompatibleAdapter implements AiStreamAdapter {
  private readonly options: OpenAiCompatibleOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly secrets: string[];

  constructor(options: OpenAiCompatibleOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.secrets = [
      ...(options.apiKey ? [options.apiKey] : []),
      ...Object.entries(options.headers ?? {})
        .filter(([key]) => /authorization|api-key|token|secret|password/i.test(key))
        .map(([, value]) => value)
    ];
  }

  async *stream(request: AiStreamRequest): AsyncIterable<AiStreamEvent> {
    const signal = request.signal;
    const endpoint = this.resolveEndpoint(this.options.baseUrl);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      ...this.options.headers
    };
    if (this.options.apiKey && !this.hasAuthorization(headers)) {
      headers['Authorization'] = `Bearer ${this.options.apiKey}`;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify({
          model: request.model ?? this.options.model,
          messages: request.messages,
          stream: true,
          ...this.options.defaultOptions,
          ...request.options
        })
      });
    } catch (error) {
      throw this.normalizeFetchError(error, signal);
    }

    if (!response.ok) {
      const body = await this.safeReadErrorBody(response);
      throw new AiStreamError('http', `AI 服务返回 HTTP ${response.status}${body ? `：${body}` : ''}`, {
        status: response.status
      });
    }
    if (!response.body) {
      throw new AiStreamError('protocol', 'AI 服务未返回可读取的流');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let finishReason: string | null = null;
    let finished = false;

    try {
      while (!finished) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const blocks = this.extractBlocks(buffer);
        buffer = blocks.remainder;
        for (const data of blocks.dataBlocks) {
          if (data === '[DONE]') {
            finished = true;
            break;
          }
          const chunk = this.parseChunk(data);
          const choice = chunk.choices?.[0];
          const delta = choice?.delta;
          const reasoning = delta?.reasoning_content ?? delta?.reasoning;
          if (reasoning) {
            yield { type: 'reasoning-delta', text: reasoning };
          }
          if (delta?.content) {
            yield { type: 'content-delta', text: delta.content };
          }
          if (choice?.finish_reason) {
            finishReason = choice.finish_reason;
          }
        }
      }

      buffer += decoder.decode();
      const tail = this.extractBlocks(`${buffer}\n\n`);
      for (const data of tail.dataBlocks) {
        if (data === '[DONE]') {
          finished = true;
          break;
        }
        const choice = this.parseChunk(data).choices?.[0];
        if (choice?.delta?.reasoning_content || choice?.delta?.reasoning) {
          yield {
            type: 'reasoning-delta',
            text: choice.delta.reasoning_content ?? choice.delta.reasoning ?? ''
          };
        }
        if (choice?.delta?.content) {
          yield { type: 'content-delta', text: choice.delta.content };
        }
        if (choice?.finish_reason) {
          finishReason = choice.finish_reason;
        }
      }

      yield { type: 'done', finishReason };
    } catch (error) {
      if (error instanceof AiStreamError) {
        throw error;
      }
      if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
        throw new AiStreamError('aborted', 'AI 请求已取消');
      }
      throw new AiStreamError('network', this.sanitize(error instanceof Error ? error.message : '读取 AI 流失败'));
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // reader 已关闭或取消时无需重复释放
      }
    }
  }

  /** 兼容 baseUrl 为服务根地址或完整 chat/completions 地址 */
  private resolveEndpoint(baseUrl: string): string {
    const trimmed = baseUrl.replace(/\/+$/, '');
    return trimmed.endsWith('/chat/completions') ? trimmed : `${trimmed}/chat/completions`;
  }

  private hasAuthorization(headers: Record<string, string>): boolean {
    return Object.keys(headers).some((key) => key.toLowerCase() === 'authorization');
  }

  /** 按 SSE 空行分隔事件块，返回完整 data 与剩余缓冲 */
  private extractBlocks(buffer: string): { dataBlocks: string[]; remainder: string } {
    const normalized = buffer.replace(/\r\n/g, '\n');
    const dataBlocks: string[] = [];
    const separator = /\n\n/;
    let remainder = normalized;
    let match = separator.exec(remainder);
    while (match) {
      const block = remainder.slice(0, match.index);
      remainder = remainder.slice(match.index + match[0].length);
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n')
        .trim();
      if (data) {
        dataBlocks.push(data);
      }
      match = separator.exec(remainder);
    }
    return { dataBlocks, remainder };
  }

  private parseChunk(data: string): OpenAiChunk {
    try {
      const parsed = JSON.parse(data) as OpenAiChunk;
      if (parsed.error?.message) {
        throw new AiStreamError('protocol', this.sanitize(parsed.error.message));
      }
      return parsed;
    } catch (error) {
      if (error instanceof AiStreamError) {
        throw error;
      }
      throw new AiStreamError('parse', '无法解析模型返回的 SSE 数据');
    }
  }

  private async safeReadErrorBody(response: Response): Promise<string> {
    try {
      const text = await response.text();
      return this.sanitize(text.slice(0, 300));
    } catch {
      return '';
    }
  }

  private normalizeFetchError(error: unknown, signal?: AbortSignal): AiStreamError {
    if (error instanceof AiStreamError) {
      return error;
    }
    if (signal?.aborted || (error instanceof DOMException && error.name === 'AbortError')) {
      return new AiStreamError('aborted', 'AI 请求已取消');
    }
    const message = error instanceof Error ? error.message : 'AI 网络请求失败';
    return new AiStreamError('network', this.sanitize(message));
  }

  private sanitize(message: string): string {
    return redactSensitiveText(message, this.secrets);
  }
}
