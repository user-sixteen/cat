import { createHash } from 'node:crypto';
import { getRedis } from './redis.js';

export function hashKey(input: string): string {
  return createHash('sha1').update(input).digest('hex');
}

export async function cacheGetJson<T>(key: string): Promise<T | null> {
  const r = getRedis();
  if (!r) return null;
  try {
    const raw = await r.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export async function cacheSetJson(key: string, value: unknown, ttlSec: number): Promise<void> {
  const r = getRedis();
  if (!r || !Number.isFinite(ttlSec) || ttlSec <= 0) return;
  try {
    await r.set(key, JSON.stringify(value), 'EX', Math.max(1, Math.round(ttlSec)));
  } catch {
    // 缓存写入失败不影响主流程
  }
}
