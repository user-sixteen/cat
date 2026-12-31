import { cacheGetJson, cacheSetJson, hashKey } from './cache.js';
import { config } from './config.js';
import { consumeSearchQuota } from './limiter.js';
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

/** 发给模型的完整工具列表：基础工具（web_search + 日历）+ 高德 MCP 工具（配置了 AMAP_MCP_KEY 时）；webSearch=false 时不提供联网搜索工具 */
export async function getAllToolDefs(options: { webSearch?: boolean } = {}): Promise<ToolDef[]> {
  const base =
    options.webSearch === false ? baseToolDefs.filter((t) => t.function.name !== 'web_search') : baseToolDefs;
  if (!mapEnabled) return base;
  try {
    const mapTools = await getMapToolDefs();
    const defs: ToolDef[] = mapTools.map((t) => ({
      type: 'function',
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
    return [...base, ...defs];
  } catch (err) {
    console.warn('[mcp] 获取高德地图工具失败，本轮不提供地图工具:', err instanceof Error ? err.message : err);
    return base;
  }
}

const MAP_TOOL_LABELS: Record<string, string> = {
  maps_geo: '地址解析',
  maps_text_search: '地点搜索',
  maps_around_search: '周边搜索',
  maps_direction_driving: '驾车路线',
  maps_direction_transit_integrated: '公交路线',
  maps_direction_walking: '步行路线',
  maps_direction_bicycling: '骑行路线',
  maps_weather: '天气查询',
};

/** maps_geo 解析出的坐标 → 地名，供路线规划链接带上 sname/dname */
const geoNameByCoord = new Map<string, string>();

function coordKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const [lon, lat] = raw.split(',').map((s) => Number(s.trim()));
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return '';
  return `${lon.toFixed(6)},${lat.toFixed(6)}`;
}

const ROUTE_MODE: Record<string, number> = {
  maps_direction_driving: 0,
  maps_direction_transit_integrated: 1,
  maps_direction_walking: 2,
  maps_direction_bicycling: 3,
};

/** 高德路线规划 URI 的 t 值（已实测：0 驾车 1 公交 2 步行 3 骑行 4 火车 5 客车 6 网约车 7 货车 8 驾车变体 9 驾车避限行 10 飞机 11 摩托车 12 新能源 13 代驾 14 拼车） */
const AMAP_T_TRAIN = 4;
const AMAP_T_FLIGHT = 10;

/** 达到这个距离（米）就额外给火车票查询链接，并提示模型补充火车/飞机方案 */
const LONG_DISTANCE_M = 100_000;

/** 高德 MCP 工具结果缓存 TTL（秒）：地理编码 7 天、天气 30 分钟、地点/周边搜索 1 小时、路线 5 分钟 */
function mapCacheTtl(name: string): number {
  switch (name) {
    case 'maps_geo':
      return 7 * 86_400;
    case 'maps_weather':
      return 30 * 60;
    case 'maps_text_search':
    case 'maps_around_search':
      return 60 * 60;
    default:
      return 5 * 60;
  }
}

/** 参数键排序后的稳定 JSON，用于缓存 key（避免 {a,b} / {b,a} 命中不同缓存） */
function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

function extractDistanceMeters(text: string): number {
  try {
    const j = JSON.parse(text) as {
      distance?: unknown;
      route?: { paths?: Array<{ distance?: unknown }> };
      paths?: Array<{ distance?: unknown }>;
    };
    const d = Number(j.distance ?? j.route?.paths?.[0]?.distance ?? j.paths?.[0]?.distance);
    return Number.isFinite(d) && d > 0 ? d : 0;
  } catch {
    return 0;
  }
}

/** 生成高德路线规划链接：amapuri://route/plan/?...&t=<0 驾车 1 公交 2 步行 3 骑行 4 火车 10 飞机> */
function buildAmapPlanUri(mode: number, args: Record<string, unknown>): string | null {
  const originKey = coordKey(args.origin);
  const destKey = coordKey(args.destination);
  if (!originKey || !destKey) return null;
  const [slon, slat] = originKey.split(',');
  const [dlon, dlat] = destKey.split(',');
  const params = new URLSearchParams();
  params.set('sourceApplication', 'cat');
  params.set('slat', slat);
  params.set('slon', slon);
  params.set('dlat', dlat);
  params.set('dlon', dlon);
  const sname = geoNameByCoord.get(originKey);
  const dname = geoNameByCoord.get(destKey);
  if (sname) params.set('sname', sname);
  if (dname) params.set('dname', dname);
  const city = typeof args.city === 'string' ? args.city.trim() : '';
  const cityd = typeof args.cityd === 'string' && args.cityd.trim() ? args.cityd.trim() : city;
  if (mode === 1) {
    if (city) params.set('scity', city);
    if (cityd) params.set('dcity', cityd);
  }
  params.set('dev', '0');
  params.set('t', String(mode));
  return `amapuri://route/plan/?${params.toString()}`;
}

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
    let geoLocation: string | null = null;

    // maps_geo 成功后记住“坐标 → 地名”，路线规划链接里用得上
    if (name === 'maps_geo' && typeof args.address === 'string') {
      try {
        const j = JSON.parse(text) as { results?: Array<{ location?: string }> };
        const loc = j.results?.[0]?.location;
        if (typeof loc === 'string') {
          geoLocation = loc;
          const key = coordKey(loc);
          if (key) geoNameByCoord.set(key, args.address.trim());
        }
      } catch {
        // 忽略：只是用于链接上的地名展示
      }
    }

    const mode = ROUTE_MODE[name];
    const navLink = mode !== undefined ? buildAmapPlanUri(mode, args) : null;
    const clipped = text.length > 3000 ? `${text.slice(0, 3000)}…（结果已截断）` : text;
    const lines = [
      `地图工具「${label}」(${name}) 返回：`,
      clipped,
      '',
      '（请基于以上地图结果用中文回答；涉及地点/路线时给出清晰的要点。）',
    ];
    if (navLink) {
      lines.push(
        '',
        '高德路线规划链接（交通方式已匹配本次工具，请原样输出给用户，不要修改参数）：',
        navLink,
      );
    }

    // 长途：额外给火车票（t=4）和飞机票（t=10）查询链接，并提示模型补充火车/飞机方案
    let trainLink: string | null = null;
    let flightLink: string | null = null;
    const distanceM = mode !== undefined ? extractDistanceMeters(text) : 0;
    if (distanceM >= LONG_DISTANCE_M) {
      trainLink = buildAmapPlanUri(AMAP_T_TRAIN, args);
      flightLink = buildAmapPlanUri(AMAP_T_FLIGHT, args);
      const km = (distanceM / 1000).toFixed(0);
      lines.push(
        '',
        `本次路线全程约 ${km} 公里，属于长途出行：除当前的${label}外，请务必补充火车/飞机方案（可用 web_search 查车次/航班补充耗时票价，或在还没有查时调用 maps_direction_driving / maps_direction_transit_integrated）。`,
      );
      if (trainLink) {
        lines.push('高德火车票查询链接（t=4，打开高德「火车」页查车次与票价，请原样输出给用户）：', trainLink);
      }
      if (flightLink) {
        lines.push('高德飞机票查询链接（t=10，打开高德「飞机」页查航班与票价，请原样输出给用户）：', flightLink);
      }
    }

    return {
      ok: true,
      summary: summarizeMapResult(name, args, text),
      message: lines.join('\n'),
      data: {
        tool: name,
        args,
        geoLocation: geoLocation ?? undefined,
        navLink: navLink ?? undefined,
        trainLink: trainLink ?? undefined,
        flightLink: flightLink ?? undefined,
        distanceMeters: distanceM || undefined,
      },
    };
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

/** 服务端直接执行的工具：web_search + 高德地图 MCP 工具；日历工具在手机端执行 */
export async function executeServerTool(
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  context?: { userQuestion?: string },
): Promise<ServerToolOutcome> {
  if (isMapTool(name)) {
    const key = `cat:cache:map:v1:${name}:${hashKey(stableStringify(args))}`;
    const hit = await cacheGetJson<ServerToolOutcome>(key);
    if (hit) {
      // maps_geo 命中缓存时补回“坐标 → 地名”，保证后续路线链接仍带 sname/dname
      if (name === 'maps_geo' && typeof args.address === 'string') {
        const loc = (hit.data as { geoLocation?: unknown } | undefined)?.geoLocation;
        const ck = typeof loc === 'string' ? coordKey(loc) : '';
        if (ck) geoNameByCoord.set(ck, args.address.trim());
      }
      console.log(`[cache] hit map ${name}`);
      return hit;
    }
    const outcome = await executeMapTool(name, args);
    if (outcome.ok) await cacheSetJson(key, outcome, mapCacheTtl(name));
    return outcome;
  }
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
    const queryKey = query.trim().replace(/\s+/g, ' ').toLowerCase();
    const cacheKey = `cat:cache:search:v1:${hashKey(`${queryKey}|${count}`)}`;
    let results: SearchResult[];
    const cached = await cacheGetJson<SearchResult[]>(cacheKey);
    if (cached) {
      console.log(`[cache] hit search：${query.slice(0, 40)}`);
      results = cached;
    } else {
      // 配额只在真实发起搜索时消耗，缓存命中不消耗
      const quota = await consumeSearchQuota();
      if (!quota.allowed) {
        return {
          ok: false,
          summary: '联网搜索配额已用完',
          message: `${quota.error ?? '今日联网搜索配额已用完'} 请如实告诉用户现在无法联网搜索，不要编造实时信息。`,
        };
      }
      // 原样传 query（DeepSeek Search API 支持自然语言），并把用户原始问题作为 ori_question 帮助理解搜索意图
      results = await searchWeb(query, count, signal, { oriQuestion: context?.userQuestion });
      if (results.length > 0) await cacheSetJson(cacheKey, results, config.searchCacheTtlSec);
    }
    if (results.length === 0) {
      const msg = `搜索「${query}」没有找到结果。`;
      return { ok: true, summary: msg, message: msg, data: { query, results: [] } };
    }
    const message = [
      `搜索「${query}」共 ${results.length} 条结果：`,
      formatResults(results),
      '',
      '（请基于以上结果用中文回答；在回答末尾列出参考来源的标题和链接；如果结果与问题无关或不足以回答，请如实说明，不要编造。）',
    ].join('\n');
    const titles = results
      .slice(0, 3)
      .map((r) => r.title)
      .join('；')
      .slice(0, 100);
    const summary = `搜索「${query}」：找到 ${results.length} 条结果（${titles}…）`;
    return { ok: true, summary, message, data: { query, results } };
  } catch (err) {
    const msg = err instanceof Error ? err.message : '搜索失败';
    return {
      ok: false,
      summary: `联网搜索失败：${msg}`,
      message: `联网搜索失败：${msg}。请如实告诉用户现在无法联网搜索，不要编造实时信息。`,
    };
  }
}
