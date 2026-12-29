import { config, useMock } from './config.js';

/** 查询侧指令（Qwen3-Embedding 支持 Instruct 前缀，文档侧不加） */
const QUERY_INSTRUCTION =
  '给定一个个人助理场景下的用户问题，从用户的长期记忆中检索能帮助回答该问题的信息';

/** 聊天主链路最多等这么久，模型冷启动来不及就跳过语义召回（仍会用结构化记忆） */
const QUERY_TIMEOUT_MS = 3500;
/** 后台写入可以等模型冷启动加载 */
const DOC_TIMEOUT_MS = 60_000;
/** 让 Ollama 保持模型常驻，避免每次冷启动 */
const KEEP_ALIVE = '30m';
const MAX_INPUT_CHARS = 2000;

export function embeddingUsable(): boolean {
  return !useMock && Number.isInteger(config.embeddingDim) && config.embeddingDim > 0;
}

function normalize(v: number[]): number[] {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum) || 1;
  return v.map((x) => x / norm);
}

async function embedRaw(inputs: string[], timeoutMs: number): Promise<number[][] | null> {
  if (inputs.length === 0) return [];
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`${config.embeddingBaseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: config.embeddingModel, input: inputs, keep_alive: KEEP_ALIVE }),
      signal: ac.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      console.warn(`[embedding] HTTP ${res.status}: ${detail.slice(0, 200)}`);
      return null;
    }
    const json = (await res.json()) as { embeddings?: unknown };
    const list = json.embeddings;
    if (!Array.isArray(list) || list.length !== inputs.length) {
      console.warn('[embedding] 返回格式异常');
      return null;
    }
    const out: number[][] = [];
    for (const raw of list) {
      if (!Array.isArray(raw) || raw.length !== config.embeddingDim) {
        console.warn(`[embedding] 维度不匹配：期望 ${config.embeddingDim}，实际 ${Array.isArray(raw) ? raw.length : '未知'}`);
        return null;
      }
      const vec = raw.map((x) => Number(x));
      if (vec.some((x) => !Number.isFinite(x))) return null;
      out.push(normalize(vec));
    }
    return out;
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    console.warn(`[embedding] ${aborted ? `超时(${timeoutMs}ms)` : '调用失败'}，跳过记忆向量:`, aborted ? '' : err instanceof Error ? err.message : err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 文档侧：记忆内容不带指令 */
export async function embedDocuments(texts: string[]): Promise<number[][] | null> {
  if (!embeddingUsable()) return null;
  return embedRaw(
    texts.map((t) => t.trim().slice(0, MAX_INPUT_CHARS)),
    DOC_TIMEOUT_MS,
  );
}

/** 查询侧：用户问题带 Instruct 前缀 */
export async function embedQuery(text: string): Promise<number[] | null> {
  if (!embeddingUsable()) return null;
  const input = `Instruct: ${QUERY_INSTRUCTION}\nQuery: ${text.trim().slice(0, 1000)}`;
  const res = await embedRaw([input], QUERY_TIMEOUT_MS);
  return res ? res[0] : null;
}

/** 服务启动时预热模型（后台执行，不阻塞监听） */
export function warmupEmbedding(): void {
  if (!embeddingUsable()) return;
  void embedDocuments(['预热']).then((res) => {
    console.log(res ? `[embedding] 已预热 ${config.embeddingModel}（${config.embeddingDim} 维）` : '[embedding] 预热失败，长期记忆将按需降级');
  });
}
