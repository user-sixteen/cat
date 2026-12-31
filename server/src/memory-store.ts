import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { config, memoryEnabled } from './config.js';

export interface MemoryFactInput {
  kind: string;
  content: string;
  importance?: number;
  ttlDays?: number;
  /** 需要被这条新记忆覆盖/更新的旧记忆 id（模型抽取时标记 replaces，这里解析成 id） */
  replaceId?: string;
}

export interface MemoryRow {
  id: string;
  kind: string;
  content: string;
  importance: number;
  sourceSessionId: string | null;
  createdAt: string;
  updatedAt: string;
  expiresAt: string | null;
}

export interface MemorySearchHit extends MemoryRow {
  similarity: number;
}

let pool: pg.Pool | null = null;
let storeReady = false;

export function memoryStoreStatus(): { enabled: boolean; ready: boolean } {
  return { enabled: memoryEnabled, ready: storeReady };
}

const VEC_DIM = () => {
  const n = Math.trunc(config.embeddingDim);
  return Number.isInteger(n) && n > 0 ? n : 1024;
};

function vecParam(vec: number[]): string {
  return `[${vec.map((x) => x.toFixed(6)).join(',')}]`;
}

function iso(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  return String(v);
}

function toRow(r: Record<string, unknown>): MemoryRow {
  return {
    id: String(r.id),
    kind: String(r.kind),
    content: String(r.content),
    importance: Number(r.importance),
    sourceSessionId: r.source_session_id ? String(r.source_session_id) : null,
    createdAt: iso(r.created_at) ?? '',
    updatedAt: iso(r.updated_at) ?? '',
    expiresAt: iso(r.expires_at),
  };
}

/** 启动时连接 PostgreSQL+pgvector 并建表（幂等）；失败只降级，不影响聊天 */
export async function initMemoryStore(): Promise<boolean> {
  if (!memoryEnabled) {
    console.log('[memory-store] 未配置 DATABASE_URL，长期记忆关闭');
    return false;
  }
  const dim = VEC_DIM();
  try {
    const p = new pg.Pool({
      connectionString: config.databaseUrl,
      max: 5,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
    p.on('error', (err) => console.warn('[memory-store] 连接池错误:', err.message));
    await p.query('SELECT 1');
    await p.query('CREATE EXTENSION IF NOT EXISTS vector');
    await p.query(`
      CREATE TABLE IF NOT EXISTS memories (
        id text PRIMARY KEY,
        user_id text NOT NULL,
        kind text NOT NULL DEFAULT 'fact',
        content text NOT NULL,
        importance smallint NOT NULL DEFAULT 3,
        source_session_id text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now(),
        last_used_at timestamptz,
        expires_at timestamptz,
        active boolean NOT NULL DEFAULT true,
        embedding halfvec(${dim})
      )
    `);
    // 已有表的向量维度与当前 EMBEDDING_DIM 不一致时迁移该列（保留文字记忆，旧向量清空，后续写入自动补齐）
    const colRes = await p.query(
      `SELECT format_type(a.atttypid, a.atttypmod) AS type
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE c.relname = 'memories' AND a.attname = 'embedding'
         AND n.nspname = current_schema() AND NOT a.attisdropped`,
    );
    const existingType = String((colRes.rows[0] as { type?: string } | undefined)?.type ?? '');
    if (existingType && existingType !== `halfvec(${dim})`) {
      console.log(`[memory-store] embedding 维度从 ${existingType} 迁移到 halfvec(${dim})（保留记忆文本，旧向量清空）`);
      await p.query('DROP INDEX IF EXISTS memories_embedding_hnsw');
      await p.query('ALTER TABLE memories DROP COLUMN embedding');
      await p.query(`ALTER TABLE memories ADD COLUMN embedding halfvec(${dim})`);
    }
    await p.query('CREATE INDEX IF NOT EXISTS memories_user_active_idx ON memories (user_id, active)');
    await p.query('CREATE INDEX IF NOT EXISTS memories_embedding_hnsw ON memories USING hnsw (embedding halfvec_cosine_ops)');
    // 向量模型/维度变更检测：不同模型的向量不在同一空间，切换后清空旧向量（文字记忆保留）
    await p.query('CREATE TABLE IF NOT EXISTS memory_meta (key text PRIMARY KEY, value text NOT NULL)');
    const modelKey = `${config.embeddingModel}:${dim}`;
    const metaRes = await p.query("SELECT value FROM memory_meta WHERE key = 'embedding_model'");
    const prevModel = String((metaRes.rows[0] as { value?: string } | undefined)?.value ?? '');
    if (!prevModel) {
      await p.query("INSERT INTO memory_meta (key, value) VALUES ('embedding_model', $1) ON CONFLICT (key) DO NOTHING", [modelKey]);
    } else if (prevModel !== modelKey) {
      console.log(`[memory-store] 向量模型从 ${prevModel} 切换到 ${modelKey}，清空旧向量（保留记忆文本）`);
      await p.query('UPDATE memories SET embedding = NULL');
      await p.query("UPDATE memory_meta SET value = $1 WHERE key = 'embedding_model'", [modelKey]);
    }
    pool = p;
    storeReady = true;
    console.log(`[memory-store] PostgreSQL+pgvector 已连接（halfvec(${dim}) + HNSW，embedding=${config.embeddingModel}）`);
    return true;
  } catch (err) {
    console.warn('[memory-store] 初始化失败，长期记忆关闭:', err instanceof Error ? err.message : err);
    pool = null;
    storeReady = false;
    return false;
  }
}

/** 列出某用户的有效记忆（按更新时间倒序） */
export async function listMemories(userId: string, limit = 100): Promise<MemoryRow[]> {
  if (!pool || !storeReady) return [];
  try {
    const res = await pool.query(
      `SELECT id, kind, content, importance, source_session_id, created_at, updated_at, expires_at
       FROM memories
       WHERE user_id = $1 AND active = true AND (expires_at IS NULL OR expires_at > now())
       ORDER BY updated_at DESC
       LIMIT $2`,
      [userId, Math.max(1, Math.min(500, Math.trunc(limit)))],
    );
    return res.rows.map((r) => toRow(r as Record<string, unknown>));
  } catch (err) {
    console.warn('[memory-store] 查询失败:', err instanceof Error ? err.message : err);
    return [];
  }
}

/** 向量相似度召回（余弦相似度 = 1 - 余弦距离，HNSW 索引） */
export async function searchMemories(
  userId: string,
  embedding: number[],
  topK: number,
  minSimilarity: number,
): Promise<MemorySearchHit[]> {
  if (!pool || !storeReady) return [];
  const dim = VEC_DIM();
  if (embedding.length !== dim) return [];
  try {
    const res = await pool.query(
      `SELECT id, kind, content, importance, source_session_id, created_at, updated_at, expires_at,
              1 - (embedding <=> $2::halfvec(${dim})) AS similarity
       FROM memories
       WHERE user_id = $1 AND active = true AND embedding IS NOT NULL
         AND (expires_at IS NULL OR expires_at > now())
       ORDER BY embedding <=> $2::halfvec(${dim})
       LIMIT $3`,
      [userId, vecParam(embedding), Math.max(1, Math.min(20, Math.trunc(topK)))],
    );
    return res.rows
      .map((r) => {
        const row = r as Record<string, unknown>;
        return { ...toRow(row), similarity: Number(row.similarity) };
      })
      .filter((h) => h.similarity >= minSimilarity);
  } catch (err) {
    console.warn('[memory-store] 语义检索失败:', err instanceof Error ? err.message : err);
    return [];
  }
}

const DEDUPE_SIMILARITY = 0.92;

/** 写入抽取出的记忆：与已有记忆语义相同（或文本相同）就合并更新，否则新增 */
export async function upsertMemories(
  userId: string,
  facts: MemoryFactInput[],
  embeddings: number[][] | null,
  sourceSessionId: string | null,
): Promise<{ inserted: number; updated: number }> {
  if (!pool || !storeReady) return { inserted: 0, updated: 0 };
  const dim = VEC_DIM();
  let inserted = 0;
  let updated = 0;

  for (let i = 0; i < facts.length; i += 1) {
    const fact = facts[i];
    const content = fact.content.trim().replace(/\s+/g, ' ');
    if (!content) continue;
    const kind = fact.kind || 'fact';
    const importance = Math.max(1, Math.min(5, Math.trunc(fact.importance ?? 3)));
    const ttlDays = fact.ttlDays && fact.ttlDays > 0 ? Math.min(3650, fact.ttlDays) : null;
    const expiresAt = ttlDays ? new Date(Date.now() + ttlDays * 86_400_000).toISOString() : null;
    const vec = embeddings && embeddings[i] && embeddings[i].length === dim ? embeddings[i] : null;

    try {
      // 模型明确标记了 replaces：直接覆盖那条旧记忆（例如搬家、改偏好）
      if (fact.replaceId) {
        const res = vec
          ? await pool.query(
              `UPDATE memories
               SET content = $2, kind = $3, importance = $4, source_session_id = $5, updated_at = now(),
                   expires_at = $6, embedding = $7::halfvec(${dim})
               WHERE id = $1 AND user_id = $8`,
              [fact.replaceId, content, kind, importance, sourceSessionId, expiresAt, vecParam(vec), userId],
            )
          : await pool.query(
              `UPDATE memories
               SET content = $2, kind = $3, importance = $4, source_session_id = $5, updated_at = now(), expires_at = $6
               WHERE id = $1 AND user_id = $7`,
              [fact.replaceId, content, kind, importance, sourceSessionId, expiresAt, userId],
            );
        if (res.rowCount && res.rowCount > 0) {
          updated += 1;
          continue;
        }
      }

      let existingId: string | null = null;
      let existingImportance = importance;

      if (vec) {
        const near = await pool.query(
          `SELECT id, importance, 1 - (embedding <=> $2::halfvec(${dim})) AS similarity
           FROM memories
           WHERE user_id = $1 AND active = true AND embedding IS NOT NULL
           ORDER BY embedding <=> $2::halfvec(${dim})
           LIMIT 1`,
          [userId, vecParam(vec)],
        );
        const hit = near.rows[0] as { id: string; importance: number; similarity: number } | undefined;
        if (hit && Number(hit.similarity) >= DEDUPE_SIMILARITY) {
          existingId = hit.id;
          existingImportance = Number(hit.importance);
        }
      }

      if (!existingId) {
        const exact = await pool.query(
          `SELECT id, importance FROM memories
           WHERE user_id = $1 AND active = true AND lower(content) = lower($2)
           LIMIT 1`,
          [userId, content],
        );
        const hit = exact.rows[0] as { id: string; importance: number } | undefined;
        if (hit) {
          existingId = hit.id;
          existingImportance = Number(hit.importance);
        }
      }

      if (existingId) {
        if (vec) {
          await pool.query(
            `UPDATE memories
             SET content = $2, kind = $3, importance = $4, source_session_id = $5, updated_at = now(),
                 expires_at = $6, embedding = $7::halfvec(${dim})
             WHERE id = $1 AND user_id = $8`,
            [existingId, content, kind, Math.max(existingImportance, importance), sourceSessionId, expiresAt, vecParam(vec), userId],
          );
        } else {
          await pool.query(
            `UPDATE memories
             SET content = $2, kind = $3, importance = $4, source_session_id = $5, updated_at = now(), expires_at = $6
             WHERE id = $1 AND user_id = $7`,
            [existingId, content, kind, Math.max(existingImportance, importance), sourceSessionId, expiresAt, userId],
          );
        }
        updated += 1;
      } else {
        const id = `mem_${randomUUID()}`;
        if (vec) {
          await pool.query(
            `INSERT INTO memories (id, user_id, kind, content, importance, source_session_id, expires_at, embedding)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8::halfvec(${dim}))`,
            [id, userId, kind, content, importance, sourceSessionId, expiresAt, vecParam(vec)],
          );
        } else {
          await pool.query(
            `INSERT INTO memories (id, user_id, kind, content, importance, source_session_id, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [id, userId, kind, content, importance, sourceSessionId, expiresAt],
          );
        }
        inserted += 1;
      }
    } catch (err) {
      console.warn('[memory-store] 写入失败:', err instanceof Error ? err.message : err);
    }
  }
  return { inserted, updated };
}

/** 删除记忆：传 ids 删指定条目，否则清空该用户全部记忆（硬删除） */
export async function deleteMemories(userId: string, ids?: string[]): Promise<string[]> {
  if (!pool || !storeReady) return [];
  try {
    const res =
      ids && ids.length > 0
        ? await pool.query(
            'DELETE FROM memories WHERE user_id = $1 AND id = ANY($2::text[]) RETURNING id',
            [userId, ids],
          )
        : await pool.query('DELETE FROM memories WHERE user_id = $1 RETURNING id', [userId]);
    return res.rows.map((r) => String((r as { id: string }).id));
  } catch (err) {
    console.warn('[memory-store] 删除失败:', err instanceof Error ? err.message : err);
    return [];
  }
}

/** 记录记忆最近被使用的时间（不阻塞主链路） */
export function touchMemories(ids: string[]): void {
  if (!pool || !storeReady || ids.length === 0) return;
  void pool.query('UPDATE memories SET last_used_at = now() WHERE id = ANY($1::text[])', [ids]).catch(() => {
    // 忽略
  });
}
