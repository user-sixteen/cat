import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import type { ChatMessage } from './types.js';

/** 每段会话最多保留的消息数（落盘）；发给模型的上下文窗口另由 recentMessages 截断 */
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

const sessionsDir = () => path.join(config.dataDir, 'sessions');

function fileNameOf(sessionId: string): string {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(sessionId)) return `${sessionId}.json`;
  return `${createHash('sha1').update(sessionId).digest('hex').slice(0, 32)}.json`;
}

const cache = new Map<string, StoredSession>();

function load(sessionId: string): StoredSession {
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

function persist(session: StoredSession) {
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

function stripAt(m: StoredMessage): ChatMessage {
  const { at: _at, ...rest } = m;
  return rest;
}

/** 读取完整会话消息（不含系统提示，带时间戳） */
export function getSessionMessages(sessionId: string): StoredMessage[] {
  return load(sessionId).messages;
}

/** 取最近 max 条消息作为模型上下文窗口（从 user 消息边界截断） */
export function recentMessages(sessionId: string, max: number): ChatMessage[] {
  const all = load(sessionId).messages;
  if (all.length <= max) return all.map(stripAt);
  let i = all.length - max;
  while (i < all.length && all[i].role !== 'user') i += 1;
  const slice = i < all.length ? all.slice(i) : all.slice(all.length - max);
  return slice.map(stripAt);
}

/** 追加一轮已完成交互产生的消息并落盘 */
export function appendMessages(sessionId: string, messages: ChatMessage[]): void {
  if (messages.length === 0) return;
  const session = load(sessionId);
  const now = new Date().toISOString();
  for (const m of messages) {
    session.messages.push({ ...m, at: now });
  }
  session.messages = trimStored(session.messages);
  session.updatedAt = now;
  persist(session);
}

/** 预留接口：写入会话摘要等预留字段（当前长期记忆模块使用 PostgreSQL 的 memories 表，不调用此函数） */
export function updateSessionMemory(sessionId: string, patch: { summary?: string; memories?: MemoryItem[] }): void {
  const session = load(sessionId);
  if (patch.summary !== undefined) session.summary = patch.summary;
  if (patch.memories !== undefined) session.memories = patch.memories;
  session.updatedAt = new Date().toISOString();
  persist(session);
}

/** 列出内存缓存中的会话 id */
export function listSessionIds(): string[] {
  return [...cache.keys()];
}

export interface SessionMeta {
  sessionId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}

function metaOf(session: StoredSession): SessionMeta {
  const firstUser = session.messages.find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim());
  const content = firstUser?.content ? firstUser.content.trim().replace(/\s+/g, ' ') : '';
  const title = content ? (content.length > 20 ? `${content.slice(0, 20)}…` : content) : '新对话';
  return {
    sessionId: session.sessionId,
    title,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
  };
}

/** 扫描 data/sessions 目录，列出所有会话摘要（按更新时间倒序） */
export function listSessionMetas(): SessionMeta[] {
  const dir = sessionsDir();
  if (!existsSync(dir)) return [];
  const metas: SessionMeta[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as StoredSession;
      if (raw && typeof raw.sessionId === 'string' && Array.isArray(raw.messages)) {
        metas.push(metaOf(raw));
      }
    } catch {
      // 跳过损坏文件
    }
  }
  return metas.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
}

/** 删除若干会话（内存缓存 + 磁盘文件） */
export function deleteSessions(sessionIds: string[]): string[] {
  const deleted: string[] = [];
  for (const sid of sessionIds) {
    if (typeof sid !== 'string' || !sid) continue;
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
