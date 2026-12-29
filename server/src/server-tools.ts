import { callMapTool, getMapToolDefs, isMapTool, mapEnabled } from './mcp.js';
import { searchWeb, type SearchResult } from './search.js';
import { toolDefs as baseToolDefs } from './tools.js';
import type { ToolDef } from './types.js';

export interface ServerToolOutcome {
  ok: boolean;
  summary: string;
  message: string;
  data?: unknown;
}

/** 发给模型的完整工具列表：基础工具（web_search + 日历）+ 高德 MCP 工具（配置了 AMAP_MCP_KEY 时） */
export async function getAllToolDefs(): Promise<ToolDef[]> {
  if (!mapEnabled) return baseToolDefs;
  try {
    const mapTools = await getMapToolDefs();
    const defs: ToolDef[] = mapTools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
    return [...baseToolDefs, ...defs];
  } catch (err) {
    console.warn('[mcp] 获取高德地图工具失败，本轮不提供地图工具:', err instanceof Error ? err.message : err);
    return baseToolDefs;
  }
}

const MAP_TOOL_LABELS: Record<string, string> = {
  maps_geo: '地址解析',
  maps_text_search: '地点搜索',
  maps_around_search: '周边搜索',
  maps_direction_driving: '驾车路线',
  maps_direction_transit_integrated: '公交路线',
  maps_direction_walking: '步行路线',
  maps_weather: '天气查询',
  maps_schema_navi: '导航链接',
};

function compact(s: string, n: number): string {
  return s.replace(/\s+/g, ' ').trim().slice(0, n);
}

/** 把高德 MCP 的 JSON 结果压成一句给人看的卡片摘要（避免工具卡片显示原始 JSON） */
/* eslint-disable @typescript-eslint/no-explicit-any */
function summarizeMapResult(name: string, args: Record<string, unknown>, text: string): string {
  const label = MAP_TOOL_LABELS[name] ?? name;
  try {
    const j = JSON.parse(text) as any;
    if (name === 'maps_geo') {
      const r = j.results?.[0];
      if (r?.location) {
        const addr = typeof args.address === 'string' ? args.address : '';
        return `地图·${label}：${addr} → ${r.location}${r.district ? `（${r.district}）` : ''}`;
      }
    }
    if (name === 'maps_text_search' || name === 'maps_around_search') {
      const pois = Array.isArray(j.pois) ? j.pois : [];
      if (pois.length === 0) return `地图·${label}：没有找到结果`;
      const names = pois
        .slice(0, 2)
        .map((p: any) => p?.name)
        .filter(Boolean)
        .join('、');
      return `地图·${label}：找到 ${pois.length} 个结果（${names}${pois.length > 2 ? ' 等' : ''}）`;
    }
    if (name.startsWith('maps_direction_')) {
      const paths = Array.isArray(j.transits)
        ? j.transits
        : Array.isArray(j.route?.paths)
          ? j.route.paths
          : Array.isArray(j.paths)
            ? j.paths
            : [];
      const dist = Number(j.distance ?? paths[0]?.distance);
      const parts = [
        paths.length > 0 ? `${paths.length} 个方案` : '',
        Number.isFinite(dist) && dist > 0 ? `全程约 ${(dist / 1000).toFixed(dist >= 10000 ? 0 : 1)} 公里` : '',
      ].filter(Boolean);
      if (parts.length > 0) return `地图·${label}：${parts.join('，')}`;
    }
    if (name === 'maps_weather') {
      const f = Array.isArray(j.forecasts) ? j.forecasts[0] : undefined;
      if (f) return `地图·${label}：${j.city ?? ''} ${f.dayweather ?? ''} ${f.nighttemp ?? ''}~${f.daytemp ?? ''}℃`;
    }
    if (name === 'maps_schema_navi') {
      return `地图·${label}：${compact(text, 80)}`;
    }
  } catch {
    // 非 JSON 结果走通用摘要
  }
  return `地图·${label}：${compact(text, 70)}`;
}

async function executeMapTool(name: string, args: Record<string, unknown>): Promise<ServerToolOutcome> {
  const label = MAP_TOOL_LABELS[name] ?? name;
  try {
    const text = await callMapTool(name, args);
    const clipped = text.length > 3000 ? `${text.slice(0, 3000)}…（结果已截断）` : text;
    const message = [
      `地图工具「${label}」(${name}) 返回：`,
      clipped,
      '',
      '（请基于以上地图结果用中文回答；涉及地点/路线时给出清晰的要点，并保留结果里的链接或高德导航 URI 方便用户点击。）',
    ].join('\n');
    return { ok: true, summary: summarizeMapResult(name, args, text), message, data: { tool: name, args } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '地图工具调用失败';
    return {
      ok: false,
      summary: `地图·${label}失败：${msg}`.slice(0, 120),
      message: `地图工具「${label}」调用失败：${msg}。请如实告诉用户，或改用 web_search 搜索。`,
    };
  }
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

/** 服务端直接执行的工具：web_search + 高德地图 MCP 工具；日历工具在手机端执行 */
export async function executeServerTool(
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ServerToolOutcome> {
  if (isMapTool(name)) return executeMapTool(name, args);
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
