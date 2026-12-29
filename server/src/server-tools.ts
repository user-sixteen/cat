import { searchWeb, type SearchResult } from './search.js';

export interface ServerToolOutcome {
  ok: boolean;
  summary: string;
  message: string;
  data?: unknown;
}

function formatResults(results: SearchResult[]): string {
  return results
    .map((r, i) => `${i + 1}. ${r.title}\n   ${r.snippet}\n   链接：${r.url}`)
    .join('\n');
}

/** 搜索源对“整句 + 日期”很敏感，去掉日期和“今天/现在”这类词，保留短关键词 */
function simplifyQuery(raw: string): string {
  const q = raw
    .replace(/\d{4}\s*[-/年]\s*\d{1,2}\s*[-/月]\s*\d{1,2}\s*日?/g, ' ')
    .replace(/(今天|今日|现在|目前|当前)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return q || raw;
}

/** 服务端直接执行的工具（目前只有联网搜索；日历工具在手机端执行） */
export async function executeServerTool(
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ServerToolOutcome> {
  if (name !== 'web_search') {
    return { ok: false, summary: `未知工具：${name}`, message: `未知工具：${name}` };
  }

  const query = typeof args.query === 'string' ? args.query.trim() : '';
  const countRaw = typeof args.count === 'number' ? args.count : Number(args.count);
  const count = Number.isFinite(countRaw) ? Math.max(1, Math.min(8, Math.trunc(countRaw))) : 5;
  if (!query) {
    return { ok: false, summary: '搜索失败：缺少搜索关键词', message: '搜索失败：缺少搜索关键词 query' };
  }

  try {
    const q = simplifyQuery(query);
    const results = await searchWeb(q, count, signal);
    if (results.length === 0) {
      const msg = `搜索「${q}」没有找到结果。`;
      return { ok: true, summary: msg, message: msg, data: { query: q, results: [] } };
    }
    const message = [
      `搜索「${q}」共 ${results.length} 条结果：`,
      formatResults(results),
      '',
      '（请基于以上结果用中文回答；在回答末尾列出参考来源的标题和链接；如果结果与问题无关或不足以回答，请如实说明，不要编造。）',
    ].join('\n');
    const titles = results
      .slice(0, 3)
      .map((r) => r.title)
      .join('；')
      .slice(0, 100);
    const summary = `搜索「${q}」：找到 ${results.length} 条结果（${titles}…）`;
    return { ok: true, summary, message, data: { query: q, results } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '搜索失败';
    return {
      ok: false,
      summary: `联网搜索失败：${msg}`,
      message: `联网搜索失败：${msg}。请如实告诉用户现在无法联网搜索，不要编造实时信息。`,
    };
  }
}
