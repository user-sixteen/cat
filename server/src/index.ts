import { randomUUID } from 'node:crypto';
import { serve } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { streamSSE } from 'hono/streaming';
import { resumeRun, startRun } from './agent.js';
import { config, memoryEnabled } from './config.js';
import { warmupEmbedding } from './embeddings.js';
import { checkChatLimits } from './limiter.js';
import { provider } from './llm/index.js';
import { mapEnabled } from './mcp.js';
import { deleteMemories, initMemoryStore, listMemories, memoryStoreStatus } from './memory-store.js';
import { initRedis, redisStatus } from './redis.js';
import { searchProviderName } from './search.js';
import { deleteSessions, listSessionMetas } from './session-store.js';
import type { AgentEvent, ClientToolResult } from './types.js';

const app = new Hono();

const USER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function normalizeUserId(raw: unknown): string {
  return typeof raw === 'string' && USER_ID_RE.test(raw) ? raw : 'default';
}

app.use(
  '*',
  cors({
    origin: '*',
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
  }),
);

app.get('/', (c) =>
  c.json({
    name: 'cat-server',
    llm: provider.name,
    search: searchProviderName,
    map: mapEnabled ? 'amap-mcp' : 'off',
    endpoints: [
      'GET /health',
      'POST /api/chat',
      'POST /api/chat/resume',
      'GET /api/memory?userId=',
      'POST /api/memory/delete',
    ],
  }),
);

app.get('/health', (c) =>
  c.json({
    ok: true,
    llm: provider.name,
    mock: provider.name === 'mock',
    search: searchProviderName,
    map: mapEnabled ? 'amap-mcp' : 'off',
    memory: memoryEnabled && memoryStoreStatus().ready ? `pgvector+${config.embeddingModel}` : 'off',
    redis: redisStatus().ready ? 'on' : 'off',
    time: new Date().toISOString(),
  }),
);

function sse(c: Context, run: (emit: (event: AgentEvent) => Promise<void>, signal: AbortSignal) => Promise<void>) {
  // SSE：meta → delta / tool_call / tool_pending / tool_result … → done | error
  return streamSSE(c, async (stream) => {
    const ac = new AbortController();
    let closed = false;
    stream.onAbort(() => {
      closed = true;
      ac.abort();
    });
    const emit = async (event: AgentEvent) => {
      if (closed) return;
      try {
        await stream.writeSSE({ event: event.type, data: JSON.stringify(event) });
      } catch {
        closed = true;
      }
    };
    try {
      await run(emit, ac.signal);
    } catch (err) {
      const msg = err instanceof Error ? err.message : '服务异常';
      console.error('[chat] error:', msg);
      if (!closed) await emit({ type: 'error', message: msg });
    }
  });
}

app.post('/api/chat', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: '请求体需为 JSON' }, 400);
  }
  const input = (body ?? {}) as { message?: unknown; sessionId?: unknown; webSearch?: unknown; deviceId?: unknown };
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (!message) return c.json({ error: 'message 不能为空' }, 400);
  const sessionId = typeof input.sessionId === 'string' && input.sessionId ? input.sessionId : randomUUID();
  if (input.webSearch !== undefined && typeof input.webSearch !== 'boolean') {
    return c.json({ error: 'webSearch 需为 boolean' }, 400);
  }
  const webSearch = input.webSearch !== false;
  // 长期记忆按设备（deviceId）隔离；未传时落到 default
  const rawDevice = typeof input.deviceId === 'string' && USER_ID_RE.test(input.deviceId) ? input.deviceId : '';
  const userId = rawDevice || 'default';

  // Redis 限流 / 配额：按设备（没有合法 deviceId 时退化为按 IP）；Redis 未启用或不可用时放行
  const ip =
    c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || c.req.header('x-real-ip')?.trim() || 'unknown';
  const limited = await checkChatLimits(rawDevice ? `dev:${rawDevice}` : `ip:${ip}`);
  if (!limited.allowed) {
    if (limited.retryAfterSec) c.header('Retry-After', String(limited.retryAfterSec));
    return c.json({ error: limited.error ?? '请求过于频繁，请稍后再试' }, 429);
  }

  return sse(c, (emit, signal) => startRun({ sessionId, message, userId, webSearch, emit, signal }));
});

app.post('/api/chat/resume', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: '请求体需为 JSON' }, 400);
  }
  const input = (body ?? {}) as { runId?: unknown; results?: unknown };
  const runId = typeof input.runId === 'string' ? input.runId : '';
  if (!runId) return c.json({ error: 'runId 不能为空' }, 400);
  if (!Array.isArray(input.results)) return c.json({ error: 'results 需为数组' }, 400);

  const results: ClientToolResult[] = [];
  for (const raw of input.results) {
    const r = (raw ?? {}) as Record<string, unknown>;
    if (typeof r.id !== 'string' || typeof r.ok !== 'boolean') {
      return c.json({ error: 'results 每项需包含 id(string) 与 ok(boolean)' }, 400);
    }
    results.push({
      id: r.id,
      ok: r.ok,
      summary: typeof r.summary === 'string' ? r.summary : r.ok ? '执行成功' : '执行失败',
      message: typeof r.message === 'string' ? r.message : undefined,
      data: r.data,
    });
  }

  return sse(c, (emit, signal) => resumeRun({ runId, results, emit, signal }));
});

// 对话记录管理：列出 / 批量删除落盘的会话
app.get('/api/sessions', (c) => c.json({ sessions: listSessionMetas() }));

app.post('/api/sessions/delete', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: '请求体需为 JSON' }, 400);
  }
  const input = (body ?? {}) as { ids?: unknown };
  if (!Array.isArray(input.ids)) return c.json({ error: 'ids 需为数组' }, 400);
  const ids = input.ids.filter((x): x is string => typeof x === 'string' && x.length > 0);
  const deleted = deleteSessions(ids);
  return c.json({ ok: true, deleted });
});

// 长期记忆管理：列出 / 删除（传 ids 删单条，不传清空该用户全部）
app.get('/api/memory', async (c) => {
  const userId = normalizeUserId(c.req.query('userId') ?? c.req.query('deviceId'));
  const status = memoryStoreStatus();
  const memories = status.ready ? await listMemories(userId, 200) : [];
  console.log(`[memory] list user=${userId} ready=${status.ready} count=${memories.length}`);
  return c.json({ enabled: memoryEnabled, ready: status.ready, userId, memories });
});

app.post('/api/memory/delete', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: '请求体需为 JSON' }, 400);
  }
  const input = (body ?? {}) as { userId?: unknown; deviceId?: unknown; ids?: unknown };
  const userId = normalizeUserId(input.userId ?? input.deviceId);
  let ids: string[] | undefined;
  if (input.ids !== undefined) {
    if (!Array.isArray(input.ids)) return c.json({ error: 'ids 需为数组' }, 400);
    ids = input.ids.filter((x): x is string => typeof x === 'string' && x.length > 0);
  }
  const deleted = await deleteMemories(userId, ids);
  return c.json({ ok: true, deleted: deleted.length, ids: deleted });
});

// 语音识别（预留）：后续在这里代理阿里云百炼 qwen3-asr-flash-realtime（DASHSCOPE_API_KEY 只放服务端）
app.post('/api/asr/transcribe', (c) =>
  c.json(
    {
      error: '语音识别接口尚未接入（预留：阿里云 qwen3-asr-flash-realtime）',
      configured: Boolean(config.dashscopeApiKey),
      model: config.asrModel,
    },
    501,
  ),
);

app.notFound((c) => c.json({ error: 'not found' }, 404));

serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(
    `Cat server listening on http://${config.host}:${info.port} (llm=${provider.name}, search=${searchProviderName}, map=${mapEnabled ? 'amap-mcp' : 'off'})`,
  );
  // 长期记忆：连接 PostgreSQL+pgvector 并预热 embedding 模型（失败自动降级，不影响聊天）
  void initMemoryStore().then((ok) => {
    if (ok) warmupEmbedding();
  });
  void initRedis();
});
