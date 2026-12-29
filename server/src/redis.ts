import { Redis } from 'ioredis';
import { config } from './config.js';

let client: Redis | null = null;
let ready = false;
let lastWarnAt = 0;

function warn(msg: string): void {
  const now = Date.now();
  if (now - lastWarnAt > 30_000) {
    lastWarnAt = now;
    console.warn('[redis]', msg);
  }
}

function redact(url: string): string {
  return url.replace(/:\/\/([^:]+):([^@]+)@/, '://$1:<pw>@');
}

export function redisStatus(): { enabled: boolean; ready: boolean } {
  return { enabled: Boolean(config.redisUrl), ready };
}

/** 启动时连接 Redis；未配置 REDIS_URL 或连接失败则缓存/限流自动跳过（fail-open） */
export async function initRedis(): Promise<boolean> {
  if (!config.redisUrl) {
    console.log('[redis] 未配置 REDIS_URL，外部结果缓存/限流关闭');
    return false;
  }
  const c = new Redis(config.redisUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    connectTimeout: 3000,
    retryStrategy: (times: number) => Math.min(times * 1000, 10_000),
  });
  c.on('ready', () => {
    ready = true;
  });
  c.on('error', (err) => {
    ready = false;
    warn(`连接错误：${err instanceof Error ? err.message : String(err)}`);
  });
  c.on('close', () => {
    ready = false;
  });
  client = c;
  try {
    await c.connect();
    ready = c.status === 'ready';
    if (ready) console.log(`[redis] 已连接 ${redact(config.redisUrl)}（外部结果缓存 + 限流/配额）`);
  } catch (err) {
    ready = false;
    warn(`连接失败，缓存/限流将自动跳过：${err instanceof Error ? err.message : String(err)}`);
  }
  return ready;
}

export function getRedis(): Redis | null {
  return ready ? client : null;
}
