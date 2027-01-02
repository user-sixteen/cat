import './http.js';
import { randomUUID } from 'node:crypto';
import { serve } from '@hono/node-server';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { streamSSE } from 'hono/streaming';
import { resumeRun, startRun } from './agent.js';
import { config, memoryEnabled } from './config.js';
import { warmupEmbedding } from './embeddings.js';
import { warmupUpstreams } from './http.js';
import { checkChatLimits } from './limiter.js';
import { provider } from './llm/index.js';
import { mapEnabled } from './mcp.js';
import { deleteMemories, initMemoryStore, listMemories, memoryStoreStatus } from './memory-store.js';
import { initRedis, redisStatus } from './redis.js';
import { searchProviderName } from './search.js';
import { deleteSessions, initSessionStore, listSessionMetas, sessionStoreStatus } from './session-store.js';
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
    sessions: sessionStoreStatus().backend === 'postgres' ? 'postgres' : 'file',
    pendingRuns: redisStatus().ready ? 'redis' : 'memory',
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

// 对话记录管理：列出 / 批量删除会话（PostgreSQL sessions/session_messages，未配 DATABASE_URL 时回退本地文件）
app.get('/api/sessions', async (c) => c.json({ sessions: await listSessionMetas() }));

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
  const deleted = await deleteSessions(ids);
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

// 语音识别：代理阿里云百炼 qwen3-asr-flash（HTTP 非实时；DASHSCOPE_API_KEY 只放服务端）
// 入参：JSON { audio: base64 或 data:audio/...;base64,... , format?: 'wav'|'mp3'|'m4a', language?: 'zh' }
//   或 multipart/form-data 字段 audio（音频文件），可选 format/language
const ASR_MAX_AUDIO_BYTES = 10 * 1024 * 1024;

/** 音频格式归一化：把容器/编码别名（mp4 / x-m4a / mpeg / x-wav 等）映射为统一格式名 */
function normalizeAudioFormat(raw: string): string {
  const f = raw.trim().toLowerCase().replace(/^\./, '');
  if (!f) return '';
  if (f === 'm4a' || f === 'mp4' || f === 'x-m4a' || f === 'mp4a') return 'm4a';
  if (f === 'mp3' || f === 'mpeg' || f === 'x-mpeg') return 'mp3';
  if (f === 'wav' || f === 'x-wav' || f === 'wave' || f === 'x-pcm') return 'wav';
  if (f === 'webm' || f === 'ogg' || f === 'opus' || f === 'pcm' || f === 'aac') return f;
  return /^[a-z0-9]+$/.test(f) ? f : '';
}

function extractAsrResult(json: unknown): { text: string; language?: string } {
  const out = (json as { output?: { choices?: Array<{ message?: { content?: unknown; annotations?: unknown } }> } })?.output;
  const msg = out?.choices?.[0]?.message;
  const content = msg?.content;
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string') {
          return (part as { text: string }).text;
        }
        return '';
      })
      .join('');
  }
  const annotations = msg?.annotations;
  const language =
    Array.isArray(annotations) && annotations[0] && typeof (annotations[0] as { language?: unknown }).language === 'string'
      ? (annotations[0] as { language: string }).language
      : undefined;
  return { text: text.trim(), language };
}

app.post('/api/asr/transcribe', async (c) => {
  if (!config.dashscopeApiKey) {
    return c.json({ error: '未配置 DASHSCOPE_API_KEY（请在后端 .env 填写阿里云百炼 Key）' }, 503);
  }
  const contentType = c.req.header('content-type') ?? '';
  let audioBase64 = '';
  let format = 'wav';
  let language = 'zh';

  try {
    if (contentType.includes('multipart/form-data')) {
      const form = await c.req.parseBody();
      const file = form['audio'];
      const declared = typeof form['format'] === 'string' ? normalizeAudioFormat(form['format']) : '';
      if (typeof form['language'] === 'string' && form['language']) language = form['language'];
      if (file && typeof file === 'object' && 'arrayBuffer' in file) {
        const buf = Buffer.from(await (file as File).arrayBuffer());
        if (buf.length > ASR_MAX_AUDIO_BYTES) return c.json({ error: '音频文件过大（最大 10MB）' }, 413);
        const fileType = typeof (file as File).type === 'string' ? (file as File).type : '';
        const fileName = typeof (file as File).name === 'string' ? (file as File).name : '';
        const extFromName = fileName.includes('.') ? normalizeAudioFormat(fileName.slice(fileName.lastIndexOf('.') + 1)) : '';
        const fromMime = fileType.startsWith('audio/') ? normalizeAudioFormat(fileType.slice(6)) : '';
        // 优先级：表单 format 字段 > 文件名扩展名 > multipart 里的 Content-Type
        format = declared || extFromName || fromMime || format;
        audioBase64 = buf.toString('base64');
      }
    } else {
      const body = (await c.req.json().catch(() => null)) as { audio?: unknown; format?: unknown; language?: unknown } | null;
      if (body && typeof body.audio === 'string') audioBase64 = body.audio.trim();
      if (body && typeof body.format === 'string') format = normalizeAudioFormat(body.format) || format;
      if (body && typeof body.language === 'string' && body.language) language = body.language;
      // 已经是 data URL 时保留原始前缀（格式以 data URL 为准）
      if (audioBase64.startsWith('data:')) {
        const m = audioBase64.match(/^data:audio\/([a-z0-9.+-]+);base64,/i);
        if (m) format = normalizeAudioFormat(m[1]) || format;
      }
    }
  } catch {
    return c.json({ error: '请求体解析失败（需要 JSON 或 multipart 音频）' }, 400);
  }

  if (!audioBase64) return c.json({ error: '缺少音频数据：请传 audio（base64）或 multipart 文件字段 audio' }, 400);

  const rawBase64 = audioBase64.startsWith('data:')
    ? audioBase64.slice(audioBase64.indexOf(',') + 1)
    : audioBase64.replace(/\s+/g, '');
  const approxBytes = Math.floor((rawBase64.length * 3) / 4);
  if (approxBytes > ASR_MAX_AUDIO_BYTES) return c.json({ error: '音频数据过大（最大 10MB）' }, 413);

  const mime = format === 'mp3' ? 'audio/mpeg' : format === 'm4a' ? 'audio/mp4' : format === 'pcm' ? 'audio/pcm' : format === 'wav' ? 'audio/wav' : `audio/${format}`;
  const dataUrl = audioBase64.startsWith('data:') ? audioBase64 : `data:${mime};base64,${rawBase64}`;

  try {
    const res = await fetch(`${config.dashscopeBaseUrl}/api/v1/services/aigc/multimodal-generation/generation`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.dashscopeApiKey}` },
      body: JSON.stringify({
        model: config.asrModel,
        input: { messages: [{ role: 'user', content: [{ audio: dataUrl }] }] },
        parameters: { asr_options: { language, enable_itn: false } },
      }),
      signal: AbortSignal.timeout(45_000),
    });
    const raw = await res.text().catch(() => '');
    let json: unknown = null;
    try {
      json = JSON.parse(raw);
    } catch {
      // 非 JSON 响应
    }
    if (!res.ok) {
      const apiMsg =
        (json as { message?: string; error?: { message?: string } } | null)?.message ??
        (json as { error?: { message?: string } } | null)?.error?.message ??
        raw.slice(0, 200);
      console.warn('[asr] 百炼调用失败:', res.status, String(apiMsg).slice(0, 200));
      return c.json({ error: `语音识别失败：${String(apiMsg).slice(0, 200)}` }, 502);
    }
    const { text, language: detected } = extractAsrResult(json);
    if (!text) {
      return c.json({ error: '语音识别没有返回文字（可能没有检测到语音）', model: config.asrModel }, 502);
    }
    console.log(`[asr] 识别成功（${text.length} 字，language=${detected ?? language}）`);
    return c.json({ ok: true, text, language: detected ?? language, model: config.asrModel });
  } catch (err) {
    const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    const msg = isTimeout ? '调用超时' : err instanceof Error ? err.message : '未知错误';
    console.warn('[asr] 请求异常:', msg);
    return c.json({ error: `语音识别请求失败：${msg}` }, 502);
  }
});

app.notFound((c) => c.json({ error: 'not found' }, 404));

serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(
    `Cat server listening on http://${config.host}:${info.port} (llm=${provider.name}, search=${searchProviderName}, map=${mapEnabled ? 'amap-mcp' : 'off'})`,
  );
  // 会话历史：连接 PostgreSQL（sessions / session_messages）；未配 DATABASE_URL 或失败时回退本地 JSON 文件
  // 长期记忆：连接 PostgreSQL+pgvector 并预热 embedding 模型（失败自动降级，不影响聊天）
  void initMemoryStore().then((ok) => {
    if (ok) warmupEmbedding();
  });
  void initRedis();
  void initSessionStore();
  // 预热上游（DashScope / DeepSeek）连接：DNS + TLS 提前完成，首次请求不再付握手耗时
  warmupUpstreams();
});
