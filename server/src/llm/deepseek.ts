import { config } from '../config.js';
import type { LLMEvent, LLMProvider, LLMRequest, ToolCall, Usage } from '../types.js';

interface StreamChunk {
  usage?: Usage;
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
}

export const deepseekProvider: LLMProvider = {
  name: `deepseek:${config.deepseekModel}`,

  async *streamChat({ messages, tools, signal, toolChoice }: LLMRequest): AsyncGenerator<LLMEvent> {
    const doFetch = (choice: unknown) => {
      const payload: Record<string, unknown> = {
        model: config.deepseekModel,
        messages,
        stream: true,
        stream_options: { include_usage: true },
      };
      if (tools && tools.length > 0) {
        payload.tools = tools;
        payload.tool_choice = choice ?? 'auto';
      }
      return fetch(`${config.deepseekBaseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.deepseekApiKey}`,
        },
        body: JSON.stringify(payload),
        signal,
      });
    };

    let res = await doFetch(toolChoice ?? 'auto');

    // 强制指定具体工具（tool_choice 为对象）时，若上游不支持这种写法就退回 auto 再试一次
    if (!res.ok && res.status === 400 && toolChoice && toolChoice !== 'auto') {
      const detail = await res.text().catch(() => '');
      if (/tool_choice|tool choice/i.test(detail)) {
        res = await doFetch('auto');
      } else {
        throw new Error(`DeepSeek API 400: ${detail.slice(0, 300)}`);
      }
    }

    if (!res.ok || !res.body) {
      const detail = await res.text().catch(() => '');
      throw new Error(`DeepSeek API ${res.status}: ${detail.slice(0, 300)}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();
    let usage: Usage | undefined;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;

          let chunk: StreamChunk;
          try {
            chunk = JSON.parse(payload) as StreamChunk;
          } catch {
            continue;
          }
          if (chunk.usage) usage = chunk.usage;

          const delta = chunk.choices?.[0]?.delta;
          if (!delta) continue;

          if (typeof delta.content === 'string' && delta.content) {
            yield { type: 'text', delta: delta.content };
          }

          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const i = tc.index ?? 0;
              const cur = toolAcc.get(i) ?? { id: '', name: '', args: '' };
              if (tc.id) cur.id = tc.id;
              if (tc.function?.name) cur.name += tc.function.name;
              if (tc.function?.arguments) cur.args += tc.function.arguments;
              toolAcc.set(i, cur);
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    const toolCalls: ToolCall[] = [...toolAcc.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, v]) => v.name)
      .map(([i, v]) => ({
        id: v.id || `call_${i}`,
        type: 'function' as const,
        function: { name: v.name, arguments: v.args },
      }));

    if (toolCalls.length > 0) yield { type: 'tool_calls', toolCalls };
    if (usage) yield { type: 'usage', usage };
  },
};
