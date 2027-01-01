import { getRedis } from './redis.js';

/** 挂起轮次的存活时间：10 分钟（Redis TTL 与内存清理共用） */
export const RUN_TTL_MS = 10 * 60 * 1000;
const KEY_PREFIX = 'cat:run:v1:';

/** 内存里的副本：Redis 写成功时也保留，方便热路径直接命中；Redis 不可用时作为唯一存储 */
const memory = new Map<string, unknown>();

function keyOf(runId: string): string {
  return `${KEY_PREFIX}${runId}`;
}

/** 保存挂起轮次：内存 + Redis 双写（Redis 未启用/失败时只留内存，fail-open） */
export async function saveRun<T>(runId: string, run: T, ttlMs = RUN_TTL_MS): Promise<void> {
  memory.set(runId, run);
  const r = getRedis();
  if (!r) return;
  try {
    await r.set(keyOf(runId), JSON.stringify(run), 'PX', Math.max(1, Math.round(ttlMs)));
  } catch {
    // Redis 写失败不影响本轮挂起（内存里还有）
  }
}

/** 读取挂起轮次：先查内存，再查 Redis（服务重启后从 Redis 恢复） */
export async function loadRun<T>(runId: string): Promise<T | null> {
  const hit = memory.get(runId);
  if (hit !== undefined) return hit as T;
  const r = getRedis();
  if (!r) return null;
  try {
    const raw = await r.get(keyOf(runId));
    if (!raw) return null;
    const run = JSON.parse(raw) as T;
    memory.set(runId, run);
    return run;
  } catch {
    return null;
  }
}

/** 删除挂起轮次（轮次结束/出错时调用） */
export async function deleteRun(runId: string): Promise<void> {
  memory.delete(runId);
  const r = getRedis();
  if (!r) return;
  try {
    await r.del(keyOf(runId));
  } catch {
    // 忽略
  }
}

/** 清理内存里过期的挂起轮次（Redis 侧由 TTL 自动过期） */
export function sweepRuns(ttlMs = RUN_TTL_MS): void {
  const now = Date.now();
  for (const [id, run] of memory) {
    const touchedAt = (run as { touchedAt?: unknown }).touchedAt;
    if (typeof touchedAt !== 'number' || now - touchedAt > ttlMs) memory.delete(id);
  }
}
