/**
 * ProjectItemStore 类型、行映射与 SQL 常量（P2 切片 14 / issue #1542 自 ProjectItemStore.ts 抽出）
 */
import { type PdcaIntent as PdcaPhase } from '@modules/tasks/phases';

/** 项目内容种类 */
export type ItemKind = 'context' | 'artifact';

/** PDCA 阶段（意图族，架构归一 B1-B6：单一真源 re-export） */
export type { PdcaPhase };

/** 项目条目统一模型 */
export interface ProjectItem {
  id: string;
  projectId: string;
  kind: ItemKind;
  type?: string;
  title: string;
  content: string;
  summary?: string;
  sessionId?: string;
  messageId?: string;
  /**
   * P34（2026-11-02）：条目所属**工作项** / **派工**。
   *
   * 由写入点按 `sessionId → ticket_assignments` 反查得到；缺省 ⇒ 普通对话条目
   * （读取侧不做任何假设，行为与改造前一致）。
   */
  workItemId?: string;
  assignmentId?: string;
  refIds?: string[];
  phase?: PdcaPhase;
  tags?: string[];
  createdAt: string;
  updatedAt: string;
}

/** 数据库行（snake_case） */
export interface ItemRow {
  id: string;
  project_id: string;
  kind: string;
  type: string | null;
  title: string;
  content: string;
  summary: string | null;
  session_id: string | null;
  message_id: string | null;
  work_item_id: string | null;
  assignment_id: string | null;
  ref_ids: string | null;
  phase: string | null;
  tags: string | null;
  created_at: string;
  updated_at: string;
}

// ─── 序列化辅助 ───

/**
 * P2-1: 二元分词 — 将中文文本拆为二字词组，空格分隔
 * "家庭记账" → "家庭 庭记 记账"；非中文部分原样保留
 */
export function bigramTokenize(text: string): string {
  if (!text) return '';
  const parts: string[] = [];
  let cjkBuffer = '';

  const flushCjk = () => {
    if (cjkBuffer.length >= 2) {
      for (let i = 0; i < cjkBuffer.length - 1; i++) {
        parts.push(cjkBuffer.slice(i, i + 2));
      }
    } else if (cjkBuffer.length === 1) {
      parts.push(cjkBuffer);
    }
    cjkBuffer = '';
  };

  for (const ch of text) {
    if (/[\u4e00-\u9fff]/.test(ch)) {
      cjkBuffer += ch;
    } else {
      flushCjk();
      if (ch.trim()) parts.push(ch);
    }
  }
  flushCjk();

  return parts.join(' ');
}

export function parseJsonArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    /* @ignore-catch — 历史字段非法 JSON 视为空数组 */
    return [];
  }
}

export function toJsonStr(arr: string[] | undefined): string | null {
  if (!arr || arr.length === 0) return null;
  return JSON.stringify(arr);
}

export function rowToItem(row: ItemRow): ProjectItem {
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind as ItemKind,
    type: row.type ?? undefined,
    title: row.title,
    content: row.content,
    summary: row.summary ?? undefined,
    sessionId: row.session_id ?? undefined,
    messageId: row.message_id ?? undefined,
    workItemId: row.work_item_id ?? undefined,
    assignmentId: row.assignment_id ?? undefined,
    refIds: parseJsonArray(row.ref_ids),
    phase: (row.phase as PdcaPhase) ?? undefined,
    tags: parseJsonArray(row.tags),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// ─── 建表 DDL ───

export const PROJECT_ITEMS_TABLE_NAME = 'project_items';

export const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS ${PROJECT_ITEMS_TABLE_NAME} (
  id          TEXT PRIMARY KEY NOT NULL,
  project_id  TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK(kind IN ('context', 'artifact')),
  type        TEXT,
  title       TEXT NOT NULL,
  content     TEXT NOT NULL DEFAULT '',
  summary     TEXT,
  session_id  TEXT,
  message_id  TEXT,
  work_item_id TEXT,
  assignment_id TEXT,
  ref_ids     TEXT,
  phase       TEXT,
  tags        TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
)`;

export const UPSERT_SQL = `INSERT INTO ${PROJECT_ITEMS_TABLE_NAME}
  (id, project_id, kind, type, title, content, summary,
   session_id, message_id, work_item_id, assignment_id, ref_ids, phase, tags,
   created_at, updated_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(id) DO UPDATE SET
  kind = excluded.kind,
  type = excluded.type,
  title = excluded.title,
  content = excluded.content,
  summary = excluded.summary,
  session_id = excluded.session_id,
  message_id = excluded.message_id,
  work_item_id = excluded.work_item_id,
  assignment_id = excluded.assignment_id,
  ref_ids = excluded.ref_ids,
  phase = excluded.phase,
  tags = excluded.tags,
  updated_at = excluded.updated_at`;

// ─── Store 实现 ───
