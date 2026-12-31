import { config, useMock } from './config.js';

/**
 * 文本向量（Embedding）：阿里云百炼 qwen3.7-text-embedding-flash（HTTP 同步接口）
 * - 原生接口：POST {EMBEDDING_BASE_URL}/api/v1/services/embeddings/text-embedding/text-embedding
 * - 复用 DASHSCOPE_API_KEY（只放服务端）；EMBEDDING_BASE_URL 默认 https://dashscope.aliyuncs.com，
 *   也可填控制台业务空间域名 https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com
 * - 查询侧用 text_type=query + instruct；文档侧 text_type=document；返回向量做 L2 归一化
 */
const QUERY_INSTRUCT =
  'Given a user question for a personal assistant, retrieve relevant long-term memory about the user';

/** 查询与聊天主链路同步等待，超时则跳过本轮语义召回（仍注入 profile） */
const QUERY_TIMEOUT_MS = 8000;
/** 后台写入记忆，可以多等一会儿 */
const DOC_TIMEOUT_MS = 30_000;
/** qwen3.7-text-embedding-flash 单次最多 20 条文本 */
const MAX_BATCH_SIZE = 20;
const MAX_INPUT_CHARS = 8000;

export function embeddingUsable(): boolean {
  return (
    !useMock &&
    Boolean(config.dashscopeApiKey) &&
    Number.isInteger(config.embeddingDim) &&
    config.embeddingDim > 0
  );
}

function normalize(v: number[]): number[] {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum) || 1;
  return v.map((x) => x / norm);
}

interface DashScopeEmbeddingResponse {
  output?: { embeddings?: Array<{ index?: number; embedding?: unknown }> };
  embeddings?: Array<{ index?: number; embedding?: unknown }>;
  usage?: { total_tokens?: number };
  message?: string;
  code?: string;
}

async function requestBatch(
  texts: string[],
  query: boolean,
  timeoutMs: number,
): Promise<number[][] | null> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const parameters: Record<string, unknown> = {
      dimension: config.embeddingDim,
      text_type: query ? 'query' : 'document',
    };
    if (query) parameters.instruct = QUERY_INSTRUCT;

    const res = await fetch(
      `${config.embeddingBaseUrl}/api/v1/services/embeddings/text-embedding/text-embedding`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.dashscopeApiKey}`,
        },
        body: JSON.stringify({
          model: config.embeddingModel,
          input: { texts },
          parameters,
        }),
        signal: ac.signal,
      },
    );
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      console.warn(`[embedding] HTTP ${res.status}: ${detail.slice(0, 240)}`);
      return null;
    }
    const json = (await res.json()) as DashScopeEmbeddingResponse;
    const list = json.output?.embeddings ?? json.embeddings;
    if (!Array.isArray(list) || list.length !== texts.length) {
      console.warn('[embedding] 返回格式异常');
      return null;
    }
    const sorted = [...list].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const out: number[][] = [];
    for (const item of sorted) {
      if (!Array.isArray(item.embedding) || item.embedding.length !== config.embeddingDim) {
        console.warn(
          `[embedding] 维度不匹配：期望 ${config.embeddingDim}，实际 ${Array.isArray(item.embedding) ? item.embedding.length : '未知'}`,
        );
        return null;
      }
      const vec = item.embedding.map((x) => Number(x));
      if (vec.some((x) => !Number.isFinite(x))) return null;
      out.push(normalize(vec));
    }
    return out;
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError';
    console.warn(
      `[embedding] ${aborted ? `超时(${timeoutMs}ms)` : '调用失败'}，跳过记忆向量:`,
      aborted ? '' : err instanceof Error ? err.message : err,
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function embedTexts(
  texts: string[],
  query: boolean,
  timeoutMs: number,
): Promise<number[][] | null> {
  if (!embeddingUsable()) return null;
  if (texts.length === 0) return [];
  const inputs = texts.map((t) => t.trim().slice(0, MAX_INPUT_CHARS));
  const out: number[][] = [];
  for (let i = 0; i < inputs.length; i += MAX_BATCH_SIZE) {
    const batch = inputs.slice(i, i + MAX_BATCH_SIZE);
    const res = await requestBatch(batch, query, timeoutMs);
    if (!res) return null;
    out.push(...res);
  }
  return out;
}

/** 文档侧：记忆内容（text_type=document，不带 instruct） */
export async function embedDocuments(texts: string[]): Promise<number[][] | null> {
  return embedTexts(texts, false, DOC_TIMEOUT_MS);
}

/** 查询侧：用户问题（text_type=query + instruct） */
export async function embedQuery(text: string): Promise<number[] | null> {
  const res = await embedTexts([text.trim().slice(0, 1000)], true, QUERY_TIMEOUT_MS);
  return res ? res[0] : null;
}

/** 服务启动时预热（验证 Key/模型可用；后台执行，不阻塞监听） */
export function warmupEmbedding(): void {
  if (!embeddingUsable()) {
    console.log('[embedding] 未配置 DASHSCOPE_API_KEY，长期记忆将只做 profile 注入（无语义向量）');
    return;
  }
  void embedDocuments(['预热']).then((res) => {
    console.log(
      res
        ? `[embedding] 云端模型可用 ${config.embeddingModel}（${config.embeddingDim} 维）`
        : '[embedding] 预热失败，长期记忆将按需降级',
    );
  });
}
