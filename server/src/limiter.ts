import { config } from './config.js';
import { getRedis } from './redis.js';
import { shanghaiDateString } from './time.js';

export interface ChatLimitResult {
  allowed: boolean;
  error?: string;
  retryAfterSec?: number;
}

/**
 * 对话限流 / 配额（Redis 固定窗口计数）：
 * - 每设备每分钟最多 RATE_LIMIT_PER_MINUTE 次
 * - 每设备每天最多 RATE_LIMIT_PER_DAY 次
 * Redis 未配置或不可用时直接放行（fail-open）
 */
export async function checkChatLimits(subject: string): Promise<ChatLimitResult> {
  const r = getRedis();
  if (!r) return { allowed: true };
  const perMin = Math.trunc(config.rateLimitPerMinute);
  const perDay = Math.trunc(config.rateLimitPerDay);
  if (perMin <= 0 && perDay <= 0) return { allowed: true };
  try {
    const now = Date.now();
    const minuteKey = `cat:rl:chat:min:${subject}:${Math.floor(now / 60_000)}`;
    const dayKey = `cat:quota:chat:day:${subject}:${shanghaiDateString(now)}`;
    const pipe = r.multi();
    pipe.incr(minuteKey);
    pipe.expire(minuteKey, 120);
    pipe.incr(dayKey);
    pipe.expire(dayKey, 2 * 86_400);
    const res = await pipe.exec();
    const minuteCount = Number(res?.[0]?.[1] ?? 0);
    const dayCount = Number(res?.[2]?.[1] ?? 0);

    if (perMin > 0 && minuteCount > perMin) {
      const retryAfterSec = 60 - Math.floor((now % 60_000) / 1000);
      return {
        allowed: false,
        retryAfterSec,
        error: `请求太频繁了：每分钟最多 ${perMin} 次，请 ${retryAfterSec} 秒后再试。`,
      };
    }
    if (perDay > 0 && dayCount > perDay) {
      return { allowed: false, error: `今天的对话次数已达上限（${perDay} 次），明天再来吧。` };
    }
    return { allowed: true };
  } catch {
    return { allowed: true };
  }
}

/** 全局每日联网搜索配额（只在真实调用搜索时消耗，缓存命中不消耗）；0 表示不限 */
export async function consumeSearchQuota(): Promise<{ allowed: boolean; error?: string }> {
  const limit = Math.trunc(config.searchDailyQuota);
  const r = getRedis();
  if (!r || limit <= 0) return { allowed: true };
  try {
    const key = `cat:quota:search:day:${shanghaiDateString()}`;
    const n = await r.incr(key);
    if (n === 1) await r.expire(key, 2 * 86_400);
    if (n > limit) {
      return { allowed: false, error: `今日联网搜索次数已达上限（${limit} 次），请明天再试或关闭联网搜索。` };
    }
    return { allowed: true };
  } catch {
    return { allowed: true };
  }
}
