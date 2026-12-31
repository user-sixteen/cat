import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { config } from './config.js';

/** 暴露给模型的高德 MCP 工具（其余不注册，控制每轮发给模型的 tools Schema 体积） */
const EXPOSED_MAP_TOOLS = new Set([
  'maps_geo',
  'maps_text_search',
  'maps_around_search',
  'maps_direction_driving',
  'maps_direction_transit_integrated',
  'maps_direction_walking',
  'maps_direction_bicycling',
  'maps_weather',
]);
// 说明：不暴露 maps_schema_navi（它只生成默认驾车的 amapuri://navi 链接）；
// 路线规划链接改由服务端根据方向工具的结果生成 amapuri://route/plan/?...&t=0/1/2/3/4/10（0 驾车 1 公交 2 步行 3 骑行 4 火车 10 飞机）。

export const mapEnabled = Boolean(config.mapMcpUrl);

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOL_CACHE_MS = 10 * 60 * 1000;
const CALL_TIMEOUT_MS = 12_000;
const CONNECT_TIMEOUT_MS = 10_000;

let clientPromise: Promise<Client> | null = null;
let toolCache: { tools: McpToolDef[]; fetchedAt: number } | null = null;

/** 懒加载并复用 MCP 连接；失败时清空以便下次重连 */
async function getClient(): Promise<Client> {
  if (!clientPromise) {
    clientPromise = (async () => {
      const client = new Client({ name: 'cat-server', version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(config.mapMcpUrl));
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
      return client;
    })().catch((err) => {
      clientPromise = null;
      throw err;
    });
  }
  return clientPromise;
}

function resetClient() {
  clientPromise = null;
}

function extractText(res: { content?: unknown }): string {
  const content = Array.isArray(res.content) ? (res.content as Array<{ type?: string; text?: string }>) : [];
  return content
    .filter((c) => c?.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text as string)
    .join('\n');
}

/** 拉取并缓存高德 MCP 工具列表（只保留 EXPOSED_MAP_TOOLS 里的） */
export async function getMapToolDefs(): Promise<McpToolDef[]> {
  if (!mapEnabled) return [];
  if (toolCache && Date.now() - toolCache.fetchedAt < TOOL_CACHE_MS) return toolCache.tools;

  const client = await getClient();
  const res = await client.listTools(undefined, { timeout: CALL_TIMEOUT_MS });
  const tools = (res.tools ?? [])
    .filter((t) => EXPOSED_MAP_TOOLS.has(t.name))
    .map((t) => ({
      name: t.name,
      description: t.description ?? t.name,
      inputSchema: (t.inputSchema ?? { type: 'object', properties: {} }) as Record<string, unknown>,
    }));
  toolCache = { tools, fetchedAt: Date.now() };
  return tools;
}

export function isMapTool(name: string): boolean {
  return mapEnabled && EXPOSED_MAP_TOOLS.has(name);
}

/** 调用高德 MCP 工具，返回文本内容 */
export async function callMapTool(name: string, args: Record<string, unknown>): Promise<string> {
  if (!mapEnabled) throw new Error('地图 MCP 未配置（AMAP_MCP_KEY 为空）');
  if (!EXPOSED_MAP_TOOLS.has(name)) throw new Error(`地图工具未开放：${name}`);

  try {
    const client = await getClient();
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS });
    const text = extractText(res as { content?: unknown }).trim();
    if ((res as { isError?: boolean }).isError) throw new Error(text.slice(0, 300) || '地图工具返回错误');
    if (!text) throw new Error('地图工具没有返回内容');
    return text;
  } catch (err) {
    resetClient();
    throw err;
  }
}
