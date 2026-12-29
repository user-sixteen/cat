import { randomUUID } from 'node:crypto';
import { serve } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { streamSSE } from 'hono/streaming';
import { resumeRun, startRun } from './agent.js';
import { config } from './config.js';
import { provider } from './llm/index.js';
import { mapEnabled } from './mcp.js';
import { searchProviderName } from './search.js';
import { deleteSessions, listSessionMetas } from './session-store.js';
import type { AgentEvent, ClientToolResult } from './types.js';

const app = new Hono();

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
    endpoints: ['GET /health', 'POST /api/chat', 'POST /api/chat/resume'],
  }),
);

app.get('/health', (c) =>
  c.json({
    ok: true,
    llm: provider.name,
    mock: provider.name === 'mock',
    search: searchProviderName,
    map: mapEnabled ? 'amap-mcp' : 'off',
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
  const input = (body ?? {}) as { message?: unknown; sessionId?: unknown; webSearch?: unknown };
  const message = typeof input.message === 'string' ? input.message.trim() : '';
  if (!message) return c.json({ error: 'message 不能为空' }, 400);
  const sessionId = typeof input.sessionId === 'string' && input.sessionId ? input.sessionId : randomUUID();
  if (input.webSearch !== undefined && typeof input.webSearch !== 'boolean') {
    return c.json({ error: 'webSearch 需为 boolean' }, 400);
  }
  const webSearch = input.webSearch !== false;

  return sse(c, (emit, signal) => startRun({ sessionId, message, webSearch, emit, signal }));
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

app.notFound((c) => c.json({ error: 'not found' }, 404));

serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(
    `Cat server listening on http://${config.host}:${info.port} (llm=${provider.name}, search=${searchProviderName}, map=${mapEnabled ? 'amap-mcp' : 'off'})`,
  );
});
