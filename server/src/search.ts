import { config } from './config.js';

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export type SearchProviderName = 'deepseek' | 'tavily' | 'bocha' | 'serper' | 'off';

/**
 * 搜索提供方选择：
 * SEARCH_PROVIDER 显式指定（deepseek / tavily / bocha / serper / off）；
 * auto 时优先 DeepSeek 官方 Search API（复用 DEEPSEEK_API_KEY），其次 tavily → bocha → serper，都没有就关闭。
 */
export function resolveSearchProvider(): SearchProviderName {
  const forced = (process.env.SEARCH_PROVIDER ?? 'auto').trim().toLowerCase();
  if (forced === 'off' || forced === 'none') return 'off';
  if (forced === 'deepseek' || forced === 'tavily' || forced === 'bocha' || forced === 'serper') return forced;
  if (config.deepseekApiKey) return 'deepseek';
  if (config.tavilyApiKey) return 'tavily';
  if (config.bochaApiKey) return 'bocha';
  if (config.serperApiKey) return 'serper';
  return 'off';
}

export const searchProviderName = resolveSearchProvider();

const SEARCH_TIMEOUT_MS = 10_000;

function fetchWithTimeout(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
  const timeout = AbortSignal.timeout(SEARCH_TIMEOUT_MS);
  return fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
}

interface DeepSeekSearchResponse {
  type?: string;
  results?: Array<{
    rerank_score?: number;
    title?: string;
    url?: string;
    snippet?: string;
    summary?: string;
    date?: string | null;
    authority?: number;
    site_name?: string | null;
  }>;
}

/** DeepSeek 官方 Search API（POST /v1/tools/search），按成功请求次数计费（约 ¥0.005/次） */
async function searchDeepSeek(
  query: string,
  limit: number,
  oriQuestion?: string,
  signal?: AbortSignal,
): Promise<SearchResult[]> {
  if (!config.deepseekApiKey) throw new Error('DeepSeek API Key 未配置（DEEPSEEK_API_KEY）');
  const base = config.deepseekBaseUrl.replace(/\/v1\/?$/, '');
  const body: Record<string, unknown> = { query, count: limit };
  if (oriQuestion) body.ori_question = oriQuestion.slice(0, 2000);

  const res = await fetchWithTimeout(
    `${base}/v1/tools/search`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.deepseekApiKey}` },
      body: JSON.stringify(body),
    },
    signal,
  );
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`DeepSeek 搜索失败 (${res.status}): ${detail.slice(0, 120)}`);
  }
  const data = (await res.json()) as DeepSeekSearchResponse;
  return (data.results ?? [])
    .slice(0, limit)
    .map((r) => {
      const meta = [
        r.site_name ?? '',
        r.date ? r.date.slice(0, 10) : '',
        typeof r.authority === 'number' && r.authority >= 3 ? '权威来源' : '',
      ]
        .filter(Boolean)
        .join(' · ');
      // summary 约 600–800 字，是官方给模型阅读的长摘要；优先用它
      const text = (r.summary || r.snippet || '').replace(/\s+/g, ' ').trim();
      return {
        title: r.title ?? '',
        url: r.url ?? '',
        snippet: `${meta ? `（${meta}）` : ''}${text.slice(0, 600)}`,
      };
    })
    .filter((r) => r.url);
}

interface TavilyResponse {
  results?: Array<{ title?: string; url?: string; content?: string; snippet?: string }>;
}

async function searchTavily(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
  const res = await fetchWithTimeout(
    'https://api.tavily.com/search',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.tavilyApiKey}` },
      body: JSON.stringify({
        api_key: config.tavilyApiKey,
        query,
        max_results: limit,
        search_depth: 'basic',
        include_answer: false,
      }),
    },
    signal,
  );
  if (!res.ok) throw new Error(`Tavily 搜索失败 (${res.status})`);
  const data = (await res.json()) as TavilyResponse;
  return (data.results ?? [])
    .slice(0, limit)
    .map((r) => ({ title: r.title ?? '', url: r.url ?? '', snippet: (r.content ?? r.snippet ?? '').slice(0, 500) }))
    .filter((r) => r.url);
}

interface BochaResponse {
  data?: {
    webPages?: {
      value?: Array<{ name?: string; url?: string; summary?: string; snippet?: string }>;
    };
  };
}

async function searchBocha(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
  const res = await fetchWithTimeout(
    'https://api.bochaai.com/v1/web-search',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.bochaApiKey}` },
      body: JSON.stringify({ query, count: limit, summary: true, freshness: 'noLimit' }),
    },
    signal,
  );
  if (!res.ok) throw new Error(`博查搜索失败 (${res.status})`);
  const data = (await res.json()) as BochaResponse;
  return (data.data?.webPages?.value ?? [])
    .slice(0, limit)
    .map((r) => ({ title: r.name ?? '', url: r.url ?? '', snippet: (r.summary || r.snippet || '').slice(0, 500) }))
    .filter((r) => r.url);
}

interface SerperResponse {
  organic?: Array<{ title?: string; link?: string; snippet?: string }>;
}

async function searchSerper(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
  const res = await fetchWithTimeout(
    'https://google.serper.dev/search',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-KEY': config.serperApiKey },
      body: JSON.stringify({ q: query, num: limit, hl: 'zh-cn', gl: 'cn' }),
    },
    signal,
  );
  if (!res.ok) throw new Error(`Serper 搜索失败 (${res.status})`);
  const data = (await res.json()) as SerperResponse;
  return (data.organic ?? [])
    .slice(0, limit)
    .map((r) => ({ title: r.title ?? '', url: r.link ?? '', snippet: (r.snippet ?? '').slice(0, 500) }))
    .filter((r) => r.url);
}

export async function searchWeb(
  query: string,
  limit = 5,
  signal?: AbortSignal,
  options?: { oriQuestion?: string },
): Promise<SearchResult[]> {
  const provider = searchProviderName;
  if (provider === 'off') throw new Error('联网搜索未启用（未配置 DEEPSEEK_API_KEY 或 SEARCH_PROVIDER=off）');
  const q = query.trim();
  if (!q) throw new Error('搜索关键词为空');
  const n = Math.max(1, Math.min(8, Math.trunc(limit) || 5));
  switch (provider) {
    case 'deepseek':
      return searchDeepSeek(q, n, options?.oriQuestion, signal);
    case 'tavily':
      return searchTavily(q, n, signal);
    case 'bocha':
      return searchBocha(q, n, signal);
    case 'serper':
      return searchSerper(q, n, signal);
    default:
      throw new Error('联网搜索未启用');
  }
}
