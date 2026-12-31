import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

function loadDotEnv() {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    process.env[m[1]] = v;
  }
}

loadDotEnv();

export const config = {
  port: Number(process.env.PORT ?? 8787),
  host: process.env.HOST ?? '0.0.0.0',
  dataDir: path.resolve(process.cwd(), process.env.DATA_DIR ?? 'data'),
  deepseekApiKey: process.env.DEEPSEEK_API_KEY ?? '',
  deepseekBaseUrl: (process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com').replace(/\/+$/, ''),
  deepseekModel: process.env.DEEPSEEK_MODEL ?? 'deepseek-chat',
  tavilyApiKey: process.env.TAVILY_API_KEY ?? '',
  bochaApiKey: process.env.BOCHA_API_KEY ?? '',
  serperApiKey: process.env.SERPER_API_KEY ?? '',
  amapMcpKey: (process.env.AMAP_MCP_KEY ?? '').trim(),
  mapMcpUrl:
    (process.env.MAP_MCP_URL ?? '').trim() ||
    ((process.env.AMAP_MCP_KEY ?? '').trim()
      ? `https://mcp.amap.com/mcp?key=${encodeURIComponent((process.env.AMAP_MCP_KEY ?? '').trim())}`
      : ''),
  // 长期记忆：PostgreSQL + pgvector（DATABASE_URL 留空则关闭）；embedding 走阿里云百炼（复用 DASHSCOPE_API_KEY）
  databaseUrl: (process.env.DATABASE_URL ?? '').trim(),
  embeddingBaseUrl: (process.env.EMBEDDING_BASE_URL ?? process.env.DASHSCOPE_BASE_URL ?? 'https://dashscope.aliyuncs.com').replace(/\/+$/, ''),
  embeddingModel: (process.env.EMBEDDING_MODEL ?? 'qwen3.7-text-embedding-flash').trim(),
  embeddingDim: Number(process.env.EMBEDDING_DIM ?? 1024),
  memoryTopK: Number(process.env.MEMORY_TOP_K ?? 5),
  memoryMinSimilarity: Number(process.env.MEMORY_MIN_SIMILARITY ?? 0.52),
  memoryProfileLimit: Number(process.env.MEMORY_PROFILE_LIMIT ?? 20),
  // Redis：外部结果缓存 + 限流/配额（REDIS_URL 留空则关闭，功能自动跳过）
  redisUrl: (process.env.REDIS_URL ?? '').trim(),
  rateLimitPerMinute: Number(process.env.RATE_LIMIT_PER_MINUTE ?? 20),
  rateLimitPerDay: Number(process.env.RATE_LIMIT_PER_DAY ?? 300),
  searchDailyQuota: Number(process.env.SEARCH_DAILY_QUOTA ?? 500),
  searchCacheTtlSec: Number(process.env.CACHE_SEARCH_TTL_SEC ?? 600),
  // 语音识别：阿里云百炼 qwen3-asr-flash（HTTP 非实时），Key 只放服务端
  dashscopeApiKey: (process.env.DASHSCOPE_API_KEY ?? '').trim(),
  dashscopeBaseUrl: (process.env.DASHSCOPE_BASE_URL ?? 'https://dashscope.aliyuncs.com').replace(/\/+$/, ''),
  asrModel: (process.env.ASR_MODEL ?? 'qwen3-asr-flash').trim(),
};

/** 长期记忆总开关：配置了 DATABASE_URL 才启用，失败时自动降级 */
export const memoryEnabled = Boolean(config.databaseUrl);

export const useMock = process.env.LLM_MODE === 'mock' || !config.deepseekApiKey;
