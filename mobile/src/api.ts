import { Platform } from 'react-native';
import { fetch as expoFetch } from 'expo/fetch';
import { API_BASE } from './config';

const nativeFetch = expoFetch as unknown as typeof fetch;
const httpFetch: typeof fetch = Platform.OS === 'web' ? fetch : nativeFetch;

export interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

export interface ClientToolResult {
  id: string;
  ok: boolean;
  summary: string;
  message?: string;
  data?: unknown;
}

export interface ToolCallInfo {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type ServerEvent =
  | { type: 'meta'; sessionId: string; llm: string }
  | { type: 'delta'; text: string }
  | { type: 'tool_call'; id: string; name: string; arguments: Record<string, unknown> }
  | { type: 'tool_pending'; runId: string; calls: ToolCallInfo[] }
  | { type: 'tool_result'; id: string; name: string; ok: boolean; summary: string }
  | { type: 'done'; latencyMs: number; steps: number; usage?: Usage }
  | { type: 'error'; message: string };

export interface Health {
  ok: boolean;
  llm: string;
  mock: boolean;
}

export async function getHealth(): Promise<Health> {
  const res = await httpFetch(`${API_BASE}/health`);
  if (!res.ok) throw new Error(`health ${res.status}`);
  return (await res.json()) as Health;
}

async function readSSE(res: Response, onEvent: (event: ServerEvent) => void): Promise<void> {
  if (!res.body) throw new Error('当前环境不支持流式响应');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const handleBlock = (block: string) => {
    let eventName = '';
    const dataLines: string[] = [];
    for (const rawLine of block.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return;
    try {
      const payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
      const type = typeof payload.type === 'string' ? payload.type : eventName;
      if (!type) return;
      onEvent({ ...payload, type } as unknown as ServerEvent);
    } catch {
      // 忽略无法解析的块
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      handleBlock(block);
    }
  }
  if (buffer.trim()) handleBlock(buffer);
}

/** 发一条用户消息，拿到 SSE 流（可能以 tool_pending 挂起，等待客户端执行工具） */
export async function streamChat(opts: {
  sessionId: string;
  message: string;
  /** 当前设备标识：服务端长期记忆按它隔离用户 */
  deviceId?: string;
  /** 是否启用联网搜索（默认 true，对应输入框上方的「联网搜索」按钮） */
  webSearch?: boolean;
  signal?: AbortSignal;
  onEvent: (event: ServerEvent) => void;
}): Promise<void> {
  const res = await httpFetch(`${API_BASE}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({
      sessionId: opts.sessionId,
      message: opts.message,
      webSearch: opts.webSearch,
      deviceId: opts.deviceId,
    }),
    signal: opts.signal,
  });
  if (!res.ok) throw await toHttpError(res, '请求失败');
  await readSSE(res, opts.onEvent);
}

/** 把服务端错误（如 429 限流/配额 JSON `{error}`）转成可直接展示给用户的 Error */
async function toHttpError(res: Response, label: string): Promise<Error> {
  const detail = await res.text().catch(() => '');
  try {
    const j = JSON.parse(detail) as { error?: unknown };
    if (typeof j.error === 'string' && j.error.trim()) return new Error(j.error.trim());
  } catch {
    // 非 JSON 错误体
  }
  return new Error(`${label} (${res.status}) ${detail.slice(0, 120)}`);
}

/** 手机端执行完工具后，把结果回传给服务端，继续本轮 Agent 循环 */
export async function resumeChat(opts: {
  runId: string;
  results: ClientToolResult[];
  signal?: AbortSignal;
  onEvent: (event: ServerEvent) => void;
}): Promise<void> {
  const res = await httpFetch(`${API_BASE}/api/chat/resume`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ runId: opts.runId, results: opts.results }),
    signal: opts.signal,
  });
  if (!res.ok) throw await toHttpError(res, '请求失败');
  await readSSE(res, opts.onEvent);
}

/** 删除服务端落盘的若干会话（对话记录管理用，本地删除后顺带清理服务端） */
export async function deleteServerSessions(ids: string[]): Promise<void> {
  const res = await httpFetch(`${API_BASE}/api/sessions/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  });
  if (!res.ok) throw new Error(`delete sessions ${res.status}`);
}

export interface MemoryItem {
  id: string;
  kind: string;
  content: string;
  importance: number;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string | null;
}

export interface MemoryListResult {
  enabled: boolean;
  ready: boolean;
  memories: MemoryItem[];
}

/** 读取当前设备的长期记忆（管理/查看用） */
export async function fetchMemories(deviceId: string): Promise<MemoryListResult> {
  const res = await httpFetch(`${API_BASE}/api/memory?userId=${encodeURIComponent(deviceId)}`);
  if (!res.ok) throw new Error(`memory ${res.status}`);
  return (await res.json()) as MemoryListResult;
}

/** 删除长期记忆：传 ids 删指定条目，不传清空该设备全部记忆 */
export async function deleteMemories(deviceId: string, ids?: string[]): Promise<void> {
  const res = await httpFetch(`${API_BASE}/api/memory/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ids && ids.length > 0 ? { userId: deviceId, ids } : { userId: deviceId }),
  });
  if (!res.ok) throw new Error(`delete memories ${res.status}`);
}
