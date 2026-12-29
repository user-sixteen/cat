import AsyncStorage from '@react-native-async-storage/async-storage';

export interface ToolStep {
  id: string;
  name: string;
  args?: Record<string, unknown>;
  ok?: boolean;
  summary?: string;
}

export interface ChatItem {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  tools: ToolStep[];
  status: 'streaming' | 'done' | 'error';
  error?: string;
  latencyMs?: number;
  steps?: number;
  llm?: string;
}

export interface Conversation {
  /** 同时也是服务端的 sessionId */
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  items: ChatItem[];
}

const CONVERSATIONS_KEY = 'cat.chat.conversations.v2';
const ACTIVE_KEY = 'cat.chat.activeId.v2';
const LEGACY_SESSION_KEY = 'cat.chat.sessionId.v1';
const LEGACY_ITEMS_KEY = 'cat.chat.items.v1';

export const newConversationId = () =>
  `sess_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;

export function makeConversation(id: string = newConversationId()): Conversation {
  const now = Date.now();
  return { id, title: '新对话', createdAt: now, updatedAt: now, items: [] };
}

/** 用第一条用户消息当对话标题 */
export function titleFromItems(items: ChatItem[]): string {
  const first = items.find((it) => it.role === 'user' && it.text.trim());
  if (!first) return '新对话';
  const t = first.text.trim().replace(/\s+/g, ' ');
  return t.length > 18 ? `${t.slice(0, 18)}…` : t;
}

function repairItems(items: ChatItem[]): ChatItem[] {
  // 上次没跑完就退出 App 的回复，标记为中断
  return items.map((it) =>
    it.role === 'assistant' && it.status === 'streaming'
      ? { ...it, status: 'error' as const, error: '上次回复被中断了' }
      : it,
  );
}

export interface LoadedChat {
  conversations: Conversation[];
  activeId: string;
}

/** 读取本地保存的全部对话；首次升级时把旧版单会话（v1）数据迁移过来 */
export async function loadConversations(): Promise<LoadedChat> {
  try {
    const [rawConvs, savedActive] = await Promise.all([
      AsyncStorage.getItem(CONVERSATIONS_KEY),
      AsyncStorage.getItem(ACTIVE_KEY),
    ]);
    let conversations: Conversation[] = [];

    if (rawConvs) {
      const parsed = JSON.parse(rawConvs) as Conversation[];
      if (Array.isArray(parsed)) {
        conversations = parsed
          .filter((c) => c && typeof c.id === 'string' && Array.isArray(c.items))
          .map((c) => ({
            ...c,
            title: c.title || titleFromItems(c.items),
            items: repairItems(c.items),
          }));
      }
    }

    // 旧版本（单会话 v1）迁移
    if (conversations.length === 0) {
      const [legacySid, legacyItems] = await Promise.all([
        AsyncStorage.getItem(LEGACY_SESSION_KEY),
        AsyncStorage.getItem(LEGACY_ITEMS_KEY),
      ]);
      if (legacyItems) {
        try {
          const items = JSON.parse(legacyItems) as ChatItem[];
          if (Array.isArray(items) && items.length > 0) {
            const id = legacySid || newConversationId();
            const now = Date.now();
            conversations = [{ id, title: titleFromItems(items), createdAt: now, updatedAt: now, items: repairItems(items) }];
          }
        } catch {
          // 旧数据坏了就忽略
        }
      }
    }

    if (conversations.length === 0) conversations = [makeConversation()];
    const activeId = conversations.some((c) => c.id === savedActive) ? (savedActive as string) : conversations[0].id;
    return { conversations, activeId };
  } catch {
    const c = makeConversation();
    return { conversations: [c], activeId: c.id };
  }
}

export async function saveConversations(conversations: Conversation[], activeId: string): Promise<void> {
  try {
    await AsyncStorage.multiSet([
      [CONVERSATIONS_KEY, JSON.stringify(conversations)],
      [ACTIVE_KEY, activeId],
    ]);
  } catch {
    // 本地存储不可用时静默忽略，退回内存态
  }
}
