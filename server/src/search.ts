import { config } from './config.js';

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export type SearchProviderName = 'bing' | 'tavily' | 'bocha' | 'serper' | 'off';

/**
 * 搜索提供方选择：
 * SEARCH_PROVIDER 显式指定（bing / tavily / bocha / serper / off）；
 * auto 时有 Key 的优先（tavily → bocha → serper），都没有就用免 Key 的 Bing RSS。
 */
export function resolveSearchProvider(): SearchProviderName {
  const forced = (process.env.SEARCH_PROVIDER ?? 'auto').trim().toLowerCase();
  if (forced === 'off' || forced === 'none') return 'off';
  if (forced === 'bing' || forced === 'tavily' || forced === 'bocha' || forced === 'serper') return forced;
  if (config.tavilyApiKey) return 'tavily';
  if (config.bochaApiKey) return 'bocha';
  if (config.serperApiKey) return 'serper';
  return 'bing';
}

export const searchProviderName = resolveSearchProvider();

const SEARCH_TIMEOUT_MS = 10_000;
const PAGE_FETCH_TIMEOUT_MS = 6_000;
const PAGE_TEXT_LIMIT = 1200;
/** 抓取前几条结果的正文摘录（0 关闭），默认 2 条；对 Bing / Serper 这类只有短摘要的源更有用 */
const PAGE_FETCH_COUNT = (() => {
  const raw = process.env.SEARCH_FETCH_PAGES;
  if (raw === undefined || raw.trim() === '') return 2;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(0, Math.min(3, Math.trunc(n))) : 2;
})();

function decodeEntities(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, '&');
}

function stripTags(s: string): string {
  return decodeEntities(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function firstTag(block: string, tag: string): string {
  const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i'));
  return m ? decodeEntities(m[1]).trim() : '';
}

function fetchWithTimeout(url: string, init: RequestInit, signal?: AbortSignal, timeoutMs = SEARCH_TIMEOUT_MS): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  return fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
}

function detectCharset(buf: ArrayBuffer, contentType: string | null): string {
  const fromHeader = contentType?.match(/charset=["']?([\w-]+)/i)?.[1];
  if (fromHeader) return fromHeader.toLowerCase();
  const head = new TextDecoder('latin1').decode(buf.slice(0, 2048));
  const fromMeta = head.match(/<meta[^>]+charset=["']?\s*([\w-]+)/i)?.[1];
  return (fromMeta ?? 'utf-8').toLowerCase();
}

/** 抓取结果页正文纯文本（用于给模型补充实际内容，失败返回空字符串） */
async function fetchPageText(url: string, signal?: AbortSignal): Promise<string> {
  const res = await fetchWithTimeout(
    url,
    {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
    },
    signal,
    PAGE_FETCH_TIMEOUT_MS,
  );
  if (!res.ok) return '';
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType && !/text\/html|application\/xhtml|text\/plain/i.test(contentType)) return '';
  const buf = await res.arrayBuffer();
  if (buf.byteLength > 2_000_000) return '';
  let html: string;
  try {
    html = new TextDecoder(detectCharset(buf, contentType)).decode(buf);
  } catch {
    html = new TextDecoder().decode(buf);
  }
  const plain = decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
  return plain.slice(0, PAGE_TEXT_LIMIT);
}

async function enrichWithPages(results: SearchResult[], signal?: AbortSignal): Promise<SearchResult[]> {
  if (PAGE_FETCH_COUNT <= 0) return results;
  return Promise.all(
    results.map(async (r, i) => {
      if (i >= PAGE_FETCH_COUNT) return r;
      try {
        const page = await fetchPageText(r.url, signal);
        if (!page) return r;
        return { ...r, snippet: `${r.snippet}\n   正文摘录：${page}`.slice(0, 1600) };
      } catch {
        return r;
      }
    }),
  );
}

/** 免 Key：Bing 搜索结果 RSS（国内可直连） */
async function searchBing(query: string, limit: number, signal?: AbortSignal): Promise<SearchResult[]> {
  const url = `https://www.bing.com/search?format=rss&mkt=zh-CN&count=${Math.min(limit + 2, 10)}&q=${encodeURIComponent(query)}`;
  const res = await fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CatAgent/1.0)' } }, signal);
  if (!res.ok) throw new Error(`Bing 搜索失败 (${res.status})`);
  const xml = await res.text();
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
  return items
    .slice(0, limit)
    .map((block) => ({
      title: stripTags(firstTag(block, 'title')) || '（无标题）',
      url: firstTag(block, 'link'),
      snippet: stripTags(firstTag(block, 'description')),
    }))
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

export async function searchWeb(query: string, limit = 5, signal?: AbortSignal): Promise<SearchResult[]> {
  const provider = searchProviderName;
  if (provider === 'off') throw new Error('联网搜索未启用（SEARCH_PROVIDER=off）');
  const q = query.trim();
  if (!q) throw new Error('搜索关键词为空');
  const n = Math.max(1, Math.min(8, Math.trunc(limit) || 5));
  switch (provider) {
    case 'tavily':
      return searchTavily(q, n, signal);
    case 'bocha':
      return searchBocha(q, n, signal);
    case 'serper':
      return enrichWithPages(await searchSerper(q, n, signal), signal);
    default:
      return enrichWithPages(await searchBing(q, n, signal), signal);
  }
}
