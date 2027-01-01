import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { config } from './config.js';
import type { ChatMessage, Role, ToolCall } from './types.js';

/** 本地 JSON 回退模式下每段会话最多保留的消息数；PostgreSQL 模式不裁剪（按需查询/分页） */
const MAX_STORED_MESSAGES = 500;

export interface StoredMessage extends ChatMessage {
  /** 消息写入（完成）时间，UTC ISO 字符串 */
  at: string;
}

/** 会话级预留的记忆条目结构（当前长期记忆存在 PostgreSQL + pgvector 的 memories 表，此字段仅保留兼容/备用） */
export interface MemoryItem {
  id: string;
  kind: string;
  content: string;
  createdAt: string;
}

export interface StoredSession {
  sessionId: string;
  createdAt: string;
  updatedAt: string;
  messages: StoredMessage[];
  /** 预留：会话滚动摘要（当前未启用；长期记忆的抽取结果不存这里） */
  summary?: string;
  /** 预留：会话级结构化记忆（当前未使用，长期记忆见 memory-store.ts） */
  memories?: MemoryItem[];
}

export interface SessionMeta {
  sessionId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

type Backend = 'postgres' | 'file';

let backend: Backend = 'file';
let pool: pg.Pool | null = null;

export function sessionStoreStatus(): { backend: Backend; ready: boolean } {
  return { backend, ready: backend === 'postgres' && pool !== null };
}

const sessionsDir = () => path.join(config.dataDir, 'sessions');

function fileNameOf(sessionId: string): string {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(sessionId)) return `${sessionId}.json`;
  return `${createHash('sha1').update(sessionId).digest('hex').slice(0, 32)}.json`;
}

function iso(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function titleOf(content: string): string {
  const text = content.trim().replace(/\s+/g, ' ');
  if (!text) return '新对话';
  return text.length > 20 ? `${text.slice(0, 20)}…` : text;
}

function usePg(): boolean {
  return backend === 'postgres' && pool !== null;
}

/* ------------------------------ PostgreSQL ------------------------------ */

/** 启动时连接 PostgreSQL 并建表（幂等）；未配置 DATABASE_URL 或失败则回退本地 JSON 文件 */
export async function initSessionStore(): Promise<boolean> {
  if (!config.databaseUrl) {
    backend = 'file';
    console.log('[session-store] 未配置 DATABASE_URL，会话历史使用本地 JSON 文件');
    return false;
  }
  try {
    const p = new pg.Pool({
      connectionString: config.databaseUrl,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
    p.on('error', (err) => console.warn('[session-store] 连接池错误:', err.message));
    await p.query('SELECT 1');
    await p.query(`
      CREATE TABLE IF NOT EXISTS sessions (
        session_id text PRIMARY KEY,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await p.query(`
      CREATE TABLE IF NOT EXISTS session_messages (
        id bigserial PRIMARY KEY,
        session_id text NOT NULL,
        role text NOT NULL,
        content text,
        tool_calls jsonb,
        tool_call_id text,
        name text,
        at timestamptz NOT NULL DEFAULT now()
      )
    `);
    await p.query('CREATE INDEX IF NOT EXISTS session_messages_session_idx ON session_messages (session_id, id)');
    pool = p;
    backend = 'postgres';
    await importLegacyFiles(p);
    console.log('[session-store] 会话历史使用 PostgreSQL（sessions / session_messages）');
    return true;
  } catch (err) {
    console.warn('[session-store] PostgreSQL 初始化失败，回退本地 JSON 文件:', err instanceof Error ? err.message : err);
    pool = null;
    backend = 'file';
    return false;
  }
}

/** 把旧的 data/sessions/*.json 导入 PostgreSQL（已存在同名会话则跳过） */
async function importLegacyFiles(p: pg.Pool): Promise<void> {
  const dir = sessionsDir();
  if (!existsSync(dir)) return;
  let imported = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as StoredSession;
      if (!raw || typeof raw.sessionId !== 'string' || !Array.isArray(raw.messages)) continue;
      const exists = await p.query('SELECT 1 FROM sessions WHERE session_id = $1', [raw.sessionId]);
      if (exists.rowCount && exists.rowCount > 0) continue;
      const now = new Date().toISOString();
      await p.query('INSERT INTO sessions (session_id, created_at, updated_at) VALUES ($1, $2, $3) ON CONFLICT (session_id) DO NOTHING', [
        raw.sessionId,
        raw.createdAt || now,
        raw.updatedAt || now,
      ]);
      for (const m of raw.messages) {
        if (!m || typeof m.role !== 'string') continue;
        await p.query(
          'INSERT INTO session_messages (session_id, role, content, tool_calls, tool_call_id, name, at) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)',
          [raw.sessionId, m.role, m.content ?? null, m.tool_calls ? JSON.stringify(m.tool_calls) : null, m.tool_call_id ?? null, m.name ?? null, m.at || raw.updatedAt || now],
        );
      }
      imported += 1;
    } catch {
      // 跳过损坏文件
    }
  }
  if (imported > 0) console.log(`[session-store] 已从 JSON 文件导入 ${imported} 个旧会话到 PostgreSQL`);
}

function rowToMessage(r: Record<string, unknown>): StoredMessage {
  const msg: StoredMessage = {
    role: String(r.role) as Role,
    content: (r.content ?? null) as string | null,
    at: iso(r.at),
  };
  if (r.tool_calls) msg.tool_calls = r.tool_calls as ToolCall[];
  if (r.tool_call_id) msg.tool_call_id = String(r.tool_call_id);
  if (r.name) msg.name = String(r.name);
  return msg;
}

async function pgGetMessages(sessionId: string): Promise<StoredMessage[]> {
  if (!pool) return [];
  try {
    const res = await pool.query(
      'SELECT role, content, tool_calls, tool_call_id, name, at FROM session_messages WHERE session_id = $1 ORDER BY id',
      [sessionId],
    );
    return res.rows.map((r) => rowToMessage(r as Record<string, unknown>));
  } catch (err) {
    console.warn('[session-store] 查询失败:', err instanceof Error ? err.message : err);
    return [];
  }
}

/* ------------------------------ 文件回退（原逻辑） ------------------------------ */

const cache = new Map<string, StoredSession>();

function loadFile(sessionId: string): StoredSession {
  const cached = cache.get(sessionId);
  if (cached) return cached;

  const file = path.join(sessionsDir(), fileNameOf(sessionId));
  let session: StoredSession;
  try {
    if (existsSync(file)) {
      session = JSON.parse(readFileSync(file, 'utf8')) as StoredSession;
      if (!Array.isArray(session.messages)) session.messages = [];
    } else {
      const now = new Date().toISOString();
      session = { sessionId, createdAt: now, updatedAt: now, messages: [] };
    }
  } catch (err) {
    console.warn('[session-store] 读取失败，重置会话:', file, err instanceof Error ? err.message : err);
    const now = new Date().toISOString();
    session = { sessionId, createdAt: now, updatedAt: now, messages: [] };
  }
  session.sessionId = sessionId;
  cache.set(sessionId, session);
  return session;
}

function persistFile(session: StoredSession) {
  try {
    const dir = sessionsDir();
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, fileNameOf(session.sessionId));
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(session), 'utf8');
    renameSync(tmp, file);
  } catch (err) {
    console.warn('[session-store] 写入失败:', err instanceof Error ? err.message : err);
  }
}

/** 超过上限时从最老的 user 消息边界裁掉，避免把一轮工具调用链截断 */
function trimStored(messages: StoredMessage[]): StoredMessage[] {
  if (messages.length <= MAX_STORED_MESSAGES) return messages;
  let i = messages.length - MAX_STORED_MESSAGES;
  while (i < messages.length && messages[i].role !== 'user') i += 1;
  return i < messages.length ? messages.slice(i) : messages.slice(messages.length - MAX_STORED_MESSAGES);
}

/** 从 user 消息边界截断上下文窗口 */
function alignWindow(messages: ChatMessage[], max: number): ChatMessage[] {
  if (messages.length <= max) return messages;
  let i = 0;
  while (i < messages.length && messages[i].role !== 'user') i += 1;
  return i < messages.length ? messages.slice(i) : messages;
}

function stripAt(m: StoredMessage): ChatMessage {
  const { at: _at, ...rest } = m;
  return rest;
}

/* ------------------------------ 对外接口 ------------------------------ */

/** 读取完整会话消息（不含系统提示，带时间戳） */
export async function getSessionMessages(sessionId: string): Promise<StoredMessage[]> {
  if (usePg()) return pgGetMessages(sessionId);
  return loadFile(sessionId).messages;
}

/** 取最近 max 条消息作为模型上下文窗口（从 user 消息边界截断） */
export async function recentMessages(sessionId: string, max: number): Promise<ChatMessage[]> {
  if (usePg() && pool) {
    try {
      const res = await pool.query(
        `SELECT role, content, tool_calls, tool_call_id, name, at, count(*) OVER ()::int AS total_count
         FROM (
           SELECT id, role, content, tool_calls, tool_call_id, name, at
           FROM session_messages
           WHERE session_id = $1
           ORDER BY id DESC
           LIMIT $2
         ) recent
         ORDER BY id`,
        [sessionId, max],
      );
      const rows = res.rows as Array<Record<string, unknown>>;
      const total = Number(rows[0]?.total_count ?? 0);
      const window = rows.map(rowToMessage).map(stripAt);
      if (total <= max) return window;
      // 窗口比 max 短说明总数不足；否则把起点移到第一条 user 消息，避免截断一轮工具调用
      let i = 0;
      while (i < window.length && window[i].role !== 'user') i += 1;
      return i < window.length ? window.slice(i) : window;
    } catch (err) {
      console.warn('[session-store] 读取上下文失败:', err instanceof Error ? err.message : err);
      return [];
    }
  }
  return alignWindow(loadFile(sessionId).messages.map(stripAt), max);
}

/** 追加一轮已完成交互产生的消息 */
export async function appendMessages(sessionId: string, messages: ChatMessage[]): Promise<void> {
  if (messages.length === 0) return;

  if (usePg() && pool) {
    const now = new Date().toISOString();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO sessions (session_id, created_at, updated_at) VALUES ($1, now(), now())
         ON CONFLICT (session_id) DO UPDATE SET updated_at = now()`,
        [sessionId],
      );
      const values: unknown[] = [];
      const tuples: string[] = [];
      messages.forEach((m, i) => {
        const b = i * 7;
        tuples.push(`($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}::jsonb, $${b + 5}, $${b + 6}, $${b + 7})`);
        values.push(sessionId, m.role, m.content ?? null, m.tool_calls ? JSON.stringify(m.tool_calls) : null, m.tool_call_id ?? null, m.name ?? null, now);
      });
      await client.query(
        `INSERT INTO session_messages (session_id, role, content, tool_calls, tool_call_id, name, at) VALUES ${tuples.join(', ')}`,
        values,
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      console.warn('[session-store] 写入失败:', err instanceof Error ? err.message : err);
    } finally {
      client.release();
    }
    return;
  }

  const session = loadFile(sessionId);
  const now = new Date().toISOString();
  for (const m of messages) {
    session.messages.push({ ...m, at: now });
  }
  session.messages = trimStored(session.messages);
  session.updatedAt = now;
  persistFile(session);
}

/** 预留接口：写入会话摘要等预留字段（当前长期记忆模块使用 PostgreSQL 的 memories 表，不调用此函数） */
export async function updateSessionMemory(sessionId: string, patch: { summary?: string; memories?: MemoryItem[] }): Promise<void> {
  if (usePg() && pool) {
    try {
      await pool.query(
        `INSERT INTO sessions (session_id, created_at, updated_at) VALUES ($1, now(), now())
         ON CONFLICT (session_id) DO UPDATE SET updated_at = now()`,
        [sessionId],
      );
    } catch (err) {
      console.warn('[session-store] 更新失败:', err instanceof Error ? err.message : err);
    }
    return;
  }
  const session = loadFile(sessionId);
  if (patch.summary !== undefined) session.summary = patch.summary;
  if (patch.memories !== undefined) session.memories = patch.memories;
  session.updatedAt = new Date().toISOString();
  persistFile(session);
}

/** 列出会话 id */
export async function listSessionIds(): Promise<string[]> {
  if (usePg() && pool) {
    try {
      const res = await pool.query('SELECT session_id FROM sessions ORDER BY updated_at DESC');
      return res.rows.map((r) => String((r as { session_id: string }).session_id));
    } catch {
      return [];
    }
  }
  return [...cache.keys()];
}

/** 列出所有会话摘要（按更新时间倒序） */
export async function listSessionMetas(): Promise<SessionMeta[]> {
  if (usePg() && pool) {
    try {
      const res = await pool.query(
        `SELECT s.session_id, s.created_at, s.updated_at,
                (SELECT m.content FROM session_messages m
                  WHERE m.session_id = s.session_id AND m.role = 'user'
                    AND m.content IS NOT NULL AND btrim(m.content) <> ''
                  ORDER BY m.id LIMIT 1) AS first_user,
                (SELECT count(*)::int FROM session_messages m WHERE m.session_id = s.session_id) AS message_count
         FROM sessions s
         ORDER BY s.updated_at DESC`,
      );
      return res.rows.map((r) => {
        const row = r as Record<string, unknown>;
        return {
          sessionId: String(row.session_id),
          title: titleOf(typeof row.first_user === 'string' ? row.first_user : ''),
          createdAt: iso(row.created_at),
          updatedAt: iso(row.updated_at),
          messageCount: Number(row.message_count ?? 0),
        };
      });
    } catch (err) {
      console.warn('[session-store] 列表查询失败:', err instanceof Error ? err.message : err);
      return [];
    }
  }

  const dir = sessionsDir();
  if (!existsSync(dir)) return [];
  const metas: SessionMeta[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as StoredSession;
      if (raw && typeof raw.sessionId === 'string' && Array.isArray(raw.messages)) {
        const firstUser = raw.messages.find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim());
        metas.push({
          sessionId: raw.sessionId,
          title: titleOf(firstUser?.content ?? ''),
          createdAt: raw.createdAt,
          updatedAt: raw.updatedAt,
          messageCount: raw.messages.length,
        });
      }
    } catch {
      // 跳过损坏文件
    }
  }
  return metas.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
}

/** 删除若干会话（PostgreSQL：删 sessions + session_messages；文件模式：内存缓存 + 磁盘文件） */
export async function deleteSessions(sessionIds: string[]): Promise<string[]> {
  const ids = sessionIds.filter((sid) => typeof sid === 'string' && sid.length > 0);
  if (ids.length === 0) return [];

  if (usePg() && pool) {
    try {
      const res = await pool.query('DELETE FROM sessions WHERE session_id = ANY($1::text[]) RETURNING session_id', [ids]);
      await pool.query('DELETE FROM session_messages WHERE session_id = ANY($1::text[])', [ids]);
      return res.rows.map((r) => String((r as { session_id: string }).session_id));
    } catch (err) {
      console.warn('[session-store] 删除失败:', err instanceof Error ? err.message : err);
      return [];
    }
  }

  const deleted: string[] = [];
  for (const sid of ids) {
    cache.delete(sid);
    const file = path.join(sessionsDir(), fileNameOf(sid));
    try {
      if (existsSync(file)) unlinkSync(file);
      deleted.push(sid);
    } catch (err) {
      console.warn('[session-store] 删除失败:', file, err instanceof Error ? err.message : err);
    }
  }
  return deleted;
}
