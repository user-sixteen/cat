import { config, useMock } from './config.js';
import { embeddingUsable, embedDocuments, embedQuery } from './embeddings.js';
import { listMemories, memoryStoreStatus, searchMemories, touchMemories, upsertMemories, type MemoryFactInput } from './memory-store.js';
import { provider } from './llm/index.js';
import { formatNowForPrompt } from './time.js';

const KIND_LABELS: Record<string, string> = {
  fact: '事实',
  preference: '偏好',
  event: '事件',
  task: '待办',
};

const MAX_FACTS_PER_TURN = 5;
const MAX_FACT_CHARS = 160;
/** importance 达到这个值的记忆常驻注入；其余按云端向量（qwen3.7-text-embedding-flash）语义相似度按需召回 */
const PROFILE_MIN_IMPORTANCE = 4;
const PROFILE_CHAR_BUDGET = 800;
const RELATED_CHAR_BUDGET = 500;

const EXTRACT_SYSTEM_PROMPT = [
  '你是个人助理 Cat 的长期记忆整理器。请从下面这轮对话中提取值得长期记住的、关于用户的稳定信息。',
  '只输出严格的 JSON（不要 Markdown 代码块、不要解释文字），格式：',
  '{"memories":[{"kind":"fact|preference|event|task","content":"...","importance":1-5,"ttlDays":可选整数,"replaces":"被更新的旧记忆原文（可选）"}]}',
  '规则：',
  '1. 只记用户本人明确说出的、跨会话仍然有用的信息：称呼/姓名、城市/常住地、家庭朋友、工作项目、偏好习惯、饮食/健康禁忌、长期安排、重要日期等。',
  '2. kind 含义：fact=事实，preference=偏好，event=发生过的事，task=用户要做/答应的事。',
  '3. content 用简洁中文第三人称陈述，每条不超过 40 字，例如“用户叫小张”“用户不吃辣”“用户养了一只叫豆豆的猫”。',
  `4. 一次最多 ${MAX_FACTS_PER_TURN} 条；没有值得记的就返回 {"memories":[]}。`,
  '5. 不要记录：一次性的问题/命令（如“今天天气怎样”“帮我建个提醒”）、助手自己说的话和建议、工具调用结果、当前时间日期、密码/身份证/银行卡等敏感信息。',
  '6. 已有记忆里出现过的事不要重复输出，除非用户更新了它（例如换了城市、改了偏好）——更新时只输出新的内容。',
  '7. 如果这轮用户更新/推翻了已有记忆（如搬家、换工作、改偏好），必须把被替换的那条已有记忆的原文完整、一字不差地填进 replaces 字段；没有更新就省略 replaces。',
  '8. importance：1=随口一提，3=一般，5=非常重要（称呼、健康禁忌、核心偏好）。',
  '9. ttlDays：仅对临时性信息使用（例如“下周要去出差”填 14），长期有效的不要填。',
].join('\n');

export interface ExtractedFact extends MemoryFactInput {
  kind: string;
  content: string;
  importance: number;
  ttlDays?: number;
  replaces?: string;
}

function stripCodeFence(text: string): string {
  return text
    .replace(/```(?:json)?/gi, '')
    .replace(/```/g, '')
    .trim();
}

function parseFacts(raw: string): ExtractedFact[] {
  const text = stripCodeFence(raw);
  if (!text) return [];
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  const jsonText = start >= 0 && end > start ? text.slice(start, end + 1) : text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { memories?: unknown }).memories)
      ? (parsed as { memories: unknown[] }).memories
      : [];
  const facts: ExtractedFact[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const content = typeof obj.content === 'string' ? obj.content.trim().replace(/\s+/g, ' ') : '';
    if (!content || content.length < 2) continue;
    const clipped = content.length > MAX_FACT_CHARS ? content.slice(0, MAX_FACT_CHARS) : content;
    const key = clipped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const kindRaw = typeof obj.kind === 'string' ? obj.kind.trim().toLowerCase() : 'fact';
    const kind = ['fact', 'preference', 'event', 'task'].includes(kindRaw) ? kindRaw : 'fact';
    const impRaw = typeof obj.importance === 'number' ? obj.importance : Number(obj.importance);
    const importance = Number.isFinite(impRaw) ? Math.max(1, Math.min(5, Math.round(impRaw))) : 3;
    const ttlRaw = typeof obj.ttlDays === 'number' ? obj.ttlDays : Number(obj.ttlDays);
    const ttlDays = Number.isFinite(ttlRaw) && ttlRaw > 0 ? Math.min(3650, Math.round(ttlRaw)) : undefined;
    const replaces = typeof obj.replaces === 'string' ? obj.replaces.trim().replace(/\s+/g, ' ') : undefined;
    facts.push({ kind, content: clipped, importance, ttlDays, replaces: replaces || undefined });
    if (facts.length >= MAX_FACTS_PER_TURN) break;
  }
  return facts;
}

/** 调一次模型，从本轮对话里抽取结构化记忆（失败返回空数组） */
async function extractFacts(
  userText: string,
  assistantText: string,
  existing: string[],
): Promise<ExtractedFact[]> {
  const existingBlock = existing.length > 0 ? existing.map((c) => `- ${c}`).join('\n') : '（无）';
  const userContent = [
    `当前时间：${formatNowForPrompt()}`,
    '',
    '已有记忆：',
    existingBlock,
    '',
    '本轮对话：',
    `用户：${userText.slice(0, 1500)}`,
    `助手：${assistantText.slice(0, 2500) || '（无文字回复）'}`,
  ].join('\n');

  let raw = '';
  try {
    for await (const ev of provider.streamChat({
      messages: [
        { role: 'system', content: EXTRACT_SYSTEM_PROMPT },
        { role: 'user', content: userContent },
      ],
      tools: [],
    })) {
      if (ev.type === 'text') raw += ev.delta;
    }
  } catch (err) {
    console.warn('[memory] 抽取模型调用失败:', err instanceof Error ? err.message : err);
    return [];
  }
  return parseFacts(raw);
}

/** 单轮记忆入库：抽取 → 向量化 → 合并去重写入 pgvector */
export async function ingestTurnForMemory(input: {
  userId: string;
  sessionId: string;
  userText: string;
  assistantText: string;
}): Promise<void> {
  if (!config.databaseUrl || useMock || !memoryStoreStatus().ready) return;
  const userText = input.userText.trim();
  if (!userText) return;

  const existing = await listMemories(input.userId, 30);
  const existingContents = existing.map((m) => m.content);

  const facts = await extractFacts(userText, input.assistantText, existingContents);
  if (facts.length === 0) return;

  // 和已有记忆完全相同的不再重复写；模型标记的 replaces 解析成旧记忆 id，用于覆盖更新
  const existingByContent = new Map(existing.map((m) => [m.content.trim().toLowerCase(), m.id]));
  const fresh = facts
    .filter((f) => !existingByContent.has(f.content.trim().toLowerCase()))
    .map((f) => ({
      ...f,
      replaceId: f.replaces ? existingByContent.get(f.replaces.trim().toLowerCase()) : undefined,
    }));
  if (fresh.length === 0) return;

  const embeddings = embeddingUsable() ? await embedDocuments(fresh.map((f) => f.content)) : null;
  const { inserted, updated } = await upsertMemories(input.userId, fresh, embeddings, input.sessionId);
  if (inserted + updated > 0) {
    console.log(
      `[memory] user=${input.userId} 新增 ${inserted} 条、合并 ${updated} 条: ${fresh.map((f) => f.content).join('；').slice(0, 120)}`,
    );
  }
}

const ingestQueues = new Map<string, Promise<void>>();

/** 对话结束后的异步记忆抽取（按用户串行，失败静默，不阻塞回复） */
export function scheduleMemoryIngest(input: {
  userId: string;
  sessionId: string;
  userText: string;
  assistantText: string;
}): void {
  if (!config.databaseUrl || useMock || !memoryStoreStatus().ready) return;
  const prev = ingestQueues.get(input.userId) ?? Promise.resolve();
  const next = prev
    .then(() => ingestTurnForMemory(input))
    .catch((err) => {
      console.warn('[memory] 写入失败:', err instanceof Error ? err.message : err);
    })
    .finally(() => {
      if (ingestQueues.get(input.userId) === next) ingestQueues.delete(input.userId);
    });
  ingestQueues.set(input.userId, next);
}

/**
 * 构造注入 system prompt 的长期记忆段落：
 * 结构化 profile（importance≥4 常驻）+ 云端 qwen3.7-text-embedding-flash 语义召回（相似度 ≥ 阈值才加）
 */
export async function buildMemoryPrompt(userId: string, userMessage: string): Promise<string> {
  if (!config.databaseUrl || !memoryStoreStatus().ready) return '';
  try {
    const all = await listMemories(userId, 100);
    // 结构化 profile：只常驻最重要的少数几条（importance >= 4）
    const profile = all
      .filter((m) => m.importance >= PROFILE_MIN_IMPORTANCE)
      .sort((a, b) => b.importance - a.importance || (a.updatedAt < b.updatedAt ? 1 : -1))
      .slice(0, Math.max(1, Math.min(20, Math.trunc(config.memoryProfileLimit))));

    const profileLines: string[] = [];
    let budget = PROFILE_CHAR_BUDGET;
    const profileIds = new Set<string>();
    for (const m of profile) {
      const line = `- [${KIND_LABELS[m.kind] ?? m.kind}] ${m.content}`;
      if (line.length > budget) break;
      profileLines.push(line);
      profileIds.add(m.id);
      budget -= line.length + 1;
    }

    const relatedLines: string[] = [];
    const relatedIds: string[] = [];
    const query = userMessage.trim();
    if (query && embeddingUsable() && all.length > 0) {
      const qVec = await embedQuery(query);
      if (qVec) {
        const hits = await searchMemories(
          userId,
          qVec,
          Math.max(1, Math.min(10, Math.trunc(config.memoryTopK))),
          config.memoryMinSimilarity,
        );
        let rBudget = RELATED_CHAR_BUDGET;
        for (const h of hits) {
          if (profileIds.has(h.id)) continue;
          const line = `- [${KIND_LABELS[h.kind] ?? h.kind}] ${h.content}`;
          if (line.length > rBudget) break;
          relatedLines.push(line);
          relatedIds.push(h.id);
          rBudget -= line.length + 1;
        }
      }
      if (relatedIds.length > 0) touchMemories(relatedIds);
    }

    if (profileLines.length === 0 && relatedLines.length === 0) return '';
    const parts: string[] = [
      '## 长期记忆（供参考）',
      '以下是从以往对话中记住的用户信息。只在与当前问题相关时自然运用，不要逐条复述，也不要向用户提及“记忆库/长期记忆”这些词，可以说“你之前提到过…”。',
      '使用规则：1) 回答“我叫什么/住哪/有什么偏好/喜欢什么/家里有什么”等问题时直接用这里的用户信息；2) 日历工具只能查具体某一天的实际日程——当用户问“下个月/以后有什么计划/安排”且日历里没查到时，必须结合「与当前问题可能相关的记忆」里用户提到过的计划（如旅行、出差、约定）来回答，不要把记忆里的计划当作没发生；3) 具体时间地点以下列工具结果为准，记忆里用户亲口说过的长期偏好与计划要采用。',
    ];
    if (profileLines.length > 0) {
      parts.push('### 用户信息', ...profileLines);
    }
    if (relatedLines.length > 0) {
      parts.push('### 与当前问题可能相关的记忆', ...relatedLines);
    }
    return parts.join('\n');
  } catch (err) {
    console.warn('[memory] 构造记忆注入失败:', err instanceof Error ? err.message : err);
    return '';
  }
}
