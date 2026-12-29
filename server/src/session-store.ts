import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import type { ChatMessage } from './types.js';

/** 每段会话最多保留的消息数（落盘）；发给模型的上下文窗口另由 recentMessages 截断 */
const MAX_STORED_MESSAGES = 500;

export interface StoredMessage extends ChatMessage {
  /** 消息写入（完成）时间，UTC ISO 字符串；后续长期记忆抽取按时间排序用 */
  at: string;
}

/** 长期记忆预留位：以后从对话里抽取出的结构化记忆可存这里 */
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
  /** 预留：对话摘要（长期记忆的滚动摘要） */
  summary?: string;
  /** 预留：从对话里抽取的结构化记忆 */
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

/** 预留接口：后续长期记忆模块用它写对话摘要 / 结构化记忆 */
export function updateSessionMemory(sessionId: string, patch: { summary?: string; memories?: MemoryItem[] }): void {
  const session = load(sessionId);
  if (patch.summary !== undefined) session.summary = patch.summary;
  if (patch.memories !== undefined) session.memories = patch.memories;
  session.updatedAt = new Date().toISOString();
  persist(session);
}

/** 列出已落盘的所有会话（供后续多会话/记忆管理使用） */
export function listSessionIds(): string[] {
  return [...cache.keys()];
}
