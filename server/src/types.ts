export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export interface ChatMessage {
  role: Role;
  content: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
}

export interface ToolDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export type LLMEvent =
  | { type: 'text'; delta: string }
  | { type: 'tool_calls'; toolCalls: ToolCall[] }
  | { type: 'usage'; usage: Usage };

export interface LLMRequest {
  messages: ChatMessage[];
  tools: ToolDef[];
  signal?: AbortSignal;
}

export interface LLMProvider {
  name: string;
  streamChat(req: LLMRequest): AsyncGenerator<LLMEvent>;
}

/** 手机端执行工具后回传的结果 */
export interface ClientToolResult {
  id: string;
  ok: boolean;
  summary: string;
  message?: string;
  data?: unknown;
}

export type AgentEvent =
  | { type: 'meta'; sessionId: string; llm: string }
  | { type: 'delta'; text: string }
  | { type: 'tool_call'; id: string; name: string; arguments: Record<string, unknown> }
  | { type: 'tool_pending'; runId: string; calls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; summary: string }
  | { type: 'done'; latencyMs: number; steps: number; usage?: Usage }
  | { type: 'error'; message: string };
