/**
 * 知识图谱行映射与悬挂边清理（从 KnowledgeGraph 拆出）。
 */
import type { Database } from '@openliri/infra/external';
import type { SimpleMutex } from '@openliri/kernel';
import { getLogger } from '@openliri/infra/monitoring';
import { KG_EDGES_TABLE } from './kgSchema';
import type { Edge } from './KnowledgeGraph';

const logger = getLogger('knowledge:graph:maintenance');

export interface KgEdgeRowShape {
  edge_id: string;
  from_id: string;
  to_id: string;
  edge_type: string;
  direction: Edge['direction'];
  domain?: string | null;
  attributes?: string | Record<string, unknown> | null;
  created_at: number;
  updated_at: number;
}

interface OrphanEdgeRow {
  edge_id: string;
  from_id: string;
  to_id: string;
}

function parseEdgeAttributes(
  raw: KgEdgeRowShape['attributes'],
  edgeId: string
): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw;
  }
  if (typeof raw !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    logger.warn('图谱边 attributes 非对象，回退空对象', { edgeId });
    return {};
  } catch (err) {
    logger.warn('图谱边 attributes JSON 损坏，回退空对象', {
      edgeId,
      error: err instanceof Error ? err.message : String(err),
    });
    return {};
  }
}

/** 将数据库行转换为 Edge 对象 */
export function edgeRowToEdge(row: KgEdgeRowShape): Edge {
  return {
    id: row.edge_id,
    from: row.from_id,
    to: row.to_id,
    type: row.edge_type,
    direction: row.direction,
    domain: row.domain || '',
    attributes: parseEdgeAttributes(row.attributes, row.edge_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 清理指定域中的悬挂边（from/to 不在 validEntityIds 中），返回删除数量 */
export async function cleanupOrphanEdges(
  db: Database,
  dbMutex: SimpleMutex,
  owner: string,
  validEntityIds: Set<string>,
  domain?: string
): Promise<number> {
  const conditions: string[] = ['owner_key = ?'];
  const params: unknown[] = [owner];

  if (domain) {
    conditions.push('domain = ?');
    params.push(domain);
  }

  const wherePrefix = `WHERE ${conditions.join(' AND ')} AND`;
  const validArray = Array.from(validEntityIds);
  const placeholders = validArray.map(() => '?').join(',');

  const sql = `SELECT edge_id, from_id, to_id FROM ${KG_EDGES_TABLE} ${wherePrefix} (from_id NOT IN (${placeholders}) OR to_id NOT IN (${placeholders}))`;
  const allParams = [...params, ...validArray, ...validArray];

  const orphans = await new Promise<OrphanEdgeRow[]>((resolve, reject) => {
    db.all(sql, allParams, (err, rows: OrphanEdgeRow[]) => {
      if (err) reject(err);
      else resolve(rows ?? []);
    });
  });

  if (orphans.length === 0) return 0;

  const orphanIds = orphans.map((o) => o.edge_id);
  await dbMutex.run<void>(() => {
    return new Promise((resolve, reject) => {
      db.run(
        `DELETE FROM ${KG_EDGES_TABLE} WHERE edge_id IN (${orphanIds.map(() => '?').join(',')}) AND owner_key = ?`,
        [...orphanIds, owner],
        (err: Error | null) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });
  });

  logger.info('清理悬挂边', {
    count: orphanIds.length,
    domain: domain || 'all',
  });
  return orphanIds.length;
}
