// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
/**
 * 工作流模板持久化存储（P2-1 落盘部分；台账 S24 ①）
 *
 * **背景（真实缺陷）**：模板 CRUD 原先落在**纯内存 Map**（`workflow-template-handlers.ts`
 * 的 `userTemplates`），进程重启即丢失 —— 而 `/v1/workflows/templates` 的 5 个 HTTP
 * CRUD 路由是**真实消费者**（非风格问题）。规格见 `.trae/specs/workflow-template-persistence.md`
 * （其 §6 曾自称"已在 main 落地"，实测**不成立**：该实现当时只存在于归档 tag
 * `dawate-archive-2026-09-16`，main 上零命中 ⇒ 本文件是在 main 上的**首次落地**）。
 *
 * **约定**（对齐本仓 `AgentRoleStore` 模式，CS01 复用）：
 * - 租户级 DB（§6.1 / §1.5，2026-10-25 补齐）：库按**租户**分（`tenants/<t>/app.db`），
 *   租户内按 `owner_key`（`<tenant>:<user>`）行级隔离；表 `workflow_templates` 只存
 *   **用户自定义**模板（4 个内建模板保持代码内静态，D3）—— 用户模板是用户级数据，
 *   此前落在共享本地库且无归属列 ⇒ 租户内两用户互相可见/覆盖。
 * - `steps` / `tags` 以 JSON 文本存储；`created_at` / `updated_at` 存 **ISO 文本**
 *   （与 `WorkflowTemplate` 域类型同源，避免时间戳精度/时区转换失真）
 */
import { Database } from '@openliri/infra/external';
import { getLogger } from '@openliri/infra/monitoring';
import {
  resolveDbPath,
  resolveTenantDbPath,
} from '@openliri/infra/environment';
import {
  getRequestPrincipal,
  getRequestPrincipalKey,
  isLocalPrincipal,
  principalKeyOf,
} from '@openliri/kernel/identity/requestScope.js';
import { registerScopedResource } from '@openliri/kernel/identity/scopedResources.js';

import type { WorkflowTemplate } from './types';

const logger = getLogger('workspace:workflowTemplateStore');

/** workflow_templates 表名 */
export const WORKFLOW_TEMPLATES_TABLE = 'workflow_templates';

/** 数据行 */
interface WorkflowTemplateRow {
  id: string;
  name: string;
  description: string;
  category: string;
  /** `WorkflowStep[]` 的 JSON 文本 */
  steps: string;
  author: string;
  is_public: number;
  usage_count: number;
  /** 最近一次运行时间（ISO 文本；NULL = 尚未运行） */
  last_run_at?: string | null;
  /** ISO 文本 */
  created_at: string;
  /** ISO 文本 */
  updated_at: string;
  /** `string[]` 的 JSON 文本 */
  tags: string;
  /** `WorkflowPolicy` 的 JSON 文本（NULL = 默认只读策略） */
  policy?: string | null;
  /** 独立步骤默认并发上限（NULL = 缺省 1） */
  max_concurrency?: number | null;
}

/** 数据行 → 域对象（#1967：损坏 JSON/非法形状行跳过，不拖垮列表） */
function rowToTemplate(row: WorkflowTemplateRow): WorkflowTemplate | null {
  try {
    const steps: unknown = JSON.parse(row.steps || '[]');
    if (!Array.isArray(steps)) {
      logger.warn('跳过 steps 非数组的损坏模板行', { templateId: row.id });
      return null;
    }
    // issue #2569：逐项校验 steps 元素形状，避免坏元素拖垮 listWorkflows/引擎查找
    const stepsValid = steps.every((rawStep) => {
      if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) {
        return false;
      }
      const step = rawStep as Record<string, unknown>;
      return (
        typeof step.id === 'string' &&
        step.id.trim().length > 0 &&
        typeof step.name === 'string' &&
        step.name.trim().length > 0 &&
        (step.type === undefined ||
          step.type === 'manual' ||
          step.type === 'auto' ||
          step.type === 'review')
      );
    });
    if (!stepsValid) {
      logger.warn('跳过 steps 含非法元素的损坏模板行', {
        templateId: row.id,
      });
      return null;
    }
    const tags: unknown = JSON.parse(row.tags || '[]');
    if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== 'string')) {
      logger.warn('跳过 tags 非字符串数组的损坏模板行', {
        templateId: row.id,
      });
      return null;
    }
    let policy: unknown;
    if (row.policy) {
      policy = JSON.parse(row.policy);
      if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
        logger.warn('跳过 policy 非对象的损坏模板行', {
          templateId: row.id,
        });
        return null;
      }
    }
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      category: row.category,
      steps: steps as WorkflowTemplate['steps'],
      author: row.author,
      isPublic: row.is_public === 1,
      usageCount: row.usage_count,
      ...(row.last_run_at ? { lastRunAt: row.last_run_at } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      tags: tags as string[],
      ...(policy !== undefined
        ? { policy: policy as WorkflowTemplate['policy'] }
        : {}),
      ...(typeof row.max_concurrency === 'number'
        ? { maxConcurrency: row.max_concurrency }
        : {}),
    };
  } catch (err) {
    logger.warn('跳过 JSON 损坏的模板行', {
      templateId: row.id,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** 工作流模板存储库（用户自定义模板的唯一事实源） */
export class WorkflowTemplateStore {
  private db: Database | null = null;
  /** 进行中的初始化（并发调用共享，避免重复打开连接 —— 同 `AgentRoleStore` O11 修法） */
  private initPromise: Promise<void> | null = null;
  /** #1918：初始化代际（close 递增，作废在途初始化并允许失败后重试） */
  private generation = 0;
  /**
   * **派生缓存**（非第二事实源；事实源仍是 `workflow_templates` 表）。
   *
   * 存在理由（P1-19 ②，2026-10-08）：workflow seam 的 `listWorkflows()` 是**同步**契约，
   * 而本 store 是**回调式异步** sqlite ⇒ 需要一个同步可见的快照。本类是表的**唯一写者**，
   * 故由本类在 `list`/`upsert`/`remove` 后同步维护，不会与库漂移。
   * 首次使用前须 `await init()` + `await list()` 预热（`registerWorkflowTemplateProvider` 已做）。
   *
   * **按 owner 分桶**（2026-10-25，租户级 DB §6.1）：实例按 tenantId 分桶后，同一租户
   * 两用户交替 `list()` 若写同一份快照会互相污染 ⇒ 以 `owner_key` 分桶，`listSync()`
   * 同步读**当前身份**的桶（本地身份 ⇒ `local:local` 桶）。
   */
  private snapshotByOwner = new Map<string, WorkflowTemplate[]>();

  constructor(private readonly dbPath?: string) {}

  /** 打开连接并建表（幂等 + 并发安全；失败后可重试，不永久缓存 rejected promise） */
  async init(): Promise<void> {
    if (this.db) {
      return;
    }
    if (!this.initPromise) {
      const generation = this.generation;
      this.initPromise = this.doInit(generation).catch((err: unknown) => {
        if (this.generation === generation) {
          this.initPromise = null;
          try {
            this.db?.close();
          } catch {
            // @ignore-catch — 失败清理路径，关闭异常不覆盖原始初始化错误
          }
          this.db = null;
        }
        throw err;
      });
    }
    await this.initPromise;
  }

  private async doInit(generation: number): Promise<void> {
    const dbPath = this.dbPath ?? resolveDbPath();
    const opened = await new Promise<Database>((resolve, reject) => {
      const db = new Database(dbPath, (err: Error | null) => {
        if (err) {
          reject(err);
        } else {
          resolve(db);
        }
      });
    });
    if (generation !== this.generation) {
      try {
        opened.close();
      } catch {
        // @ignore-catch — close 已发生，清理新连接不覆盖语义错误
      }
      throw new Error('WorkflowTemplateStore closed during initialization');
    }
    this.db = opened;

    await new Promise<void>((resolve, reject) => {
      this.db!.run(
        `
        CREATE TABLE IF NOT EXISTS ${WORKFLOW_TEMPLATES_TABLE} (
          id           TEXT PRIMARY KEY,
          owner_key    TEXT NOT NULL DEFAULT 'local:local',
          name         TEXT NOT NULL,
          description  TEXT NOT NULL DEFAULT '',
          category     TEXT NOT NULL DEFAULT 'custom',
          steps        TEXT NOT NULL DEFAULT '[]',
          author       TEXT NOT NULL DEFAULT 'user',
          is_public    INTEGER NOT NULL DEFAULT 0,
          usage_count  INTEGER NOT NULL DEFAULT 0,
          last_run_at  TEXT,
          created_at   TEXT NOT NULL,
          updated_at   TEXT NOT NULL,
          tags         TEXT NOT NULL DEFAULT '[]',
          policy       TEXT,
          max_concurrency INTEGER
        )
        `,
        (err: Error | null) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        }
      );
    });

    // **补 owner_key 列**（2026-10-25，租户级 DB §6.1）：已建表的库没有该列。
    // SQLite 的 `ALTER TABLE` 不能改主键 ⇒ 旧库仍是 `id` 单列 PK；本地库只有
    // `local:local` 一种归属 ⇒ 不会与租户行碰撞（存量行落默认值即本地身份）。
    const ensureColumn = async (ddl: string, label: string): Promise<void> => {
      await new Promise<void>((resolve, reject) => {
        this.db!.run(ddl, (err: Error | null) => {
          if (!err) {
            resolve();
            return;
          }
          if (/duplicate column/i.test(err.message)) {
            resolve();
            return;
          }
          // issue #2547：非重复列错误必须 reject，让 init 失败并可重试
          logger.warn(`workflow_templates 补 ${label} 失败`, {
            error: err.message,
          });
          reject(err);
        });
      });
    };
    await ensureColumn(
      `ALTER TABLE ${WORKFLOW_TEMPLATES_TABLE} ADD COLUMN owner_key TEXT NOT NULL DEFAULT 'local:local'`,
      'owner_key'
    );
    await ensureColumn(
      `ALTER TABLE ${WORKFLOW_TEMPLATES_TABLE} ADD COLUMN policy TEXT`,
      'policy'
    );
    await ensureColumn(
      `ALTER TABLE ${WORKFLOW_TEMPLATES_TABLE} ADD COLUMN max_concurrency INTEGER`,
      'max_concurrency'
    );
    await ensureColumn(
      `ALTER TABLE ${WORKFLOW_TEMPLATES_TABLE} ADD COLUMN last_run_at TEXT`,
      'last_run_at'
    );

    await new Promise<void>((resolve, reject) => {
      this.db!.run(
        `CREATE INDEX IF NOT EXISTS idx_workflow_templates_owner
         ON ${WORKFLOW_TEMPLATES_TABLE} (owner_key, updated_at DESC)`,
        (err: Error | null) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        }
      );
    });

    // 预热同步快照（P1-19 ②）：`listSync()` 是**同步**契约，若调用方未先 `list()` 就取用，
    // 会静默拿到空列表（"模板看似不可执行"的隐性错误）⇒ 在建表后立即填充一次。
    this.snapshotByOwner.set(
      getRequestPrincipalKey(),
      await this.queryAllForOwner(getRequestPrincipalKey())
    );

    logger.info('工作流模板表就绪', { table: WORKFLOW_TEMPLATES_TABLE });
  }
  /** 列出当前用户模板（按更新时间倒序）；**同时刷新当前身份的同步快照** */
  async list(): Promise<WorkflowTemplate[]> {
    await this.init();
    const owner = getRequestPrincipalKey();
    const mapped = await this.queryAllForOwner(owner);
    this.snapshotByOwner.set(owner, mapped);
    return mapped;
  }

  /** 查当前归属全表（不含 `init()` 守卫 —— 供 `doInit` 预热与 `list()` 共用） */
  private async queryAllForOwner(owner: string): Promise<WorkflowTemplate[]> {
    return await new Promise<WorkflowTemplate[]>((resolve, reject) => {
      this.db!.all(
        `SELECT * FROM ${WORKFLOW_TEMPLATES_TABLE}
           WHERE owner_key = ? ORDER BY updated_at DESC`,
        [owner],
        (err: Error | null, rows: WorkflowTemplateRow[]) => {
          if (err) {
            reject(err);
          } else {
            resolve(
              (rows || [])
                .map((row) => rowToTemplate(row))
                .filter((t): t is WorkflowTemplate => t !== null)
            );
          }
        }
      );
    });
  }

  /**
   * **同步快照**（供 workflow seam 的同步 `listWorkflows()` 消费）。
   *
   * 只读派生缓存：读**当前身份**的桶（须先 `await list()` 预热；随后由 `upsert` / `remove`
   * 同步维护）；他人桶与本桶物理隔离，不会串读。
   */
  listSync(): WorkflowTemplate[] {
    return this.snapshotByOwner.get(getRequestPrincipalKey()) ?? [];
  }

  /** 按 id 取当前用户模板（不存在 / 他人的 ⇒ `null`） */
  async get(id: string): Promise<WorkflowTemplate | null> {
    await this.init();
    return await new Promise<WorkflowTemplate | null>((resolve, reject) => {
      this.db!.get(
        `SELECT * FROM ${WORKFLOW_TEMPLATES_TABLE} WHERE id = ? AND owner_key = ?`,
        [id, getRequestPrincipalKey()],
        (err: Error | null, row: WorkflowTemplateRow | undefined) => {
          if (err) {
            reject(err);
          } else {
            resolve(row ? rowToTemplate(row) : null);
          }
        }
      );
    });
  }

  /** 新增或覆盖（handler 的 create / update 均走此处） */
  async upsert(template: WorkflowTemplate): Promise<WorkflowTemplate> {
    await this.init();
    const owner = getRequestPrincipalKey();
    // #1901：id 全局主键，写入前校验归属，防止同租户跨用户覆盖他人模板
    const existingOwner = await new Promise<string | undefined>(
      (resolve, reject) => {
        this.db!.get(
          `SELECT owner_key FROM ${WORKFLOW_TEMPLATES_TABLE} WHERE id = ?`,
          [template.id],
          (err: Error | null, row: { owner_key?: string } | undefined) => {
            if (err) reject(err);
            else resolve(row?.owner_key);
          }
        );
      }
    );
    if (existingOwner !== undefined && existingOwner !== owner) {
      throw new Error('Workflow template id is owned by another user');
    }
    await new Promise<void>((resolve, reject) => {
      this.db!.run(
        `INSERT INTO ${WORKFLOW_TEMPLATES_TABLE}
           (id, owner_key, name, description, category, steps, author, is_public, usage_count, last_run_at, created_at, updated_at, tags, policy, max_concurrency)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           category = excluded.category,
           steps = excluded.steps,
           author = excluded.author,
           is_public = excluded.is_public,
           usage_count = excluded.usage_count,
           last_run_at = excluded.last_run_at,
           updated_at = excluded.updated_at,
           tags = excluded.tags,
           policy = excluded.policy,
           max_concurrency = excluded.max_concurrency`,
        [
          template.id,
          owner,
          template.name,
          template.description ?? '',
          template.category ?? 'custom',
          JSON.stringify(template.steps ?? []),
          template.author ?? 'user',
          template.isPublic ? 1 : 0,
          template.usageCount ?? 0,
          template.lastRunAt ?? null,
          template.createdAt,
          template.updatedAt,
          JSON.stringify(template.tags ?? []),
          template.policy ? JSON.stringify(template.policy) : null,
          template.maxConcurrency ?? null,
        ],
        (err: Error | null) => {
          if (err) {
            reject(err);
          } else {
            // 同步快照维护：本类是表的**唯一写者** ⇒ 此处更新不会与库漂移
            // （置于最前，与 `list()` 的 `updated_at DESC` 语义一致）
            this.snapshotByOwner.set(owner, [
              template,
              ...(this.snapshotByOwner.get(owner) ?? []).filter(
                (t) => t.id !== template.id
              ),
            ]);
            resolve();
          }
        }
      );
    });
    return template;
  }

  /**
   * 条件更新（乐观并发，2026-12-26 Task 0-2）：仅当库中 `updated_at === expectedUpdatedAt`
   * 时写入；失配（并发编辑）返回 `false` 且不改库/快照。`usage_count` 不由此更新覆盖。
   */
  async updateIfUnchanged(
    template: WorkflowTemplate,
    expectedUpdatedAt: string
  ): Promise<boolean> {
    await this.init();
    const owner = getRequestPrincipalKey();
    const changes = await new Promise<number>((resolve, reject) => {
      this.db!.run(
        `UPDATE ${WORKFLOW_TEMPLATES_TABLE}
            SET name = ?, description = ?, category = ?, steps = ?, author = ?,
                is_public = ?, updated_at = ?, tags = ?, policy = ?, max_concurrency = ?
          WHERE id = ? AND owner_key = ? AND updated_at = ?`,
        [
          template.name,
          template.description ?? '',
          template.category ?? 'custom',
          JSON.stringify(template.steps ?? []),
          template.author ?? 'user',
          template.isPublic ? 1 : 0,
          template.updatedAt,
          JSON.stringify(template.tags ?? []),
          template.policy ? JSON.stringify(template.policy) : null,
          template.maxConcurrency ?? null,
          template.id,
          owner,
          expectedUpdatedAt,
        ],
        function (this: { changes?: number }, err: Error | null) {
          if (err) {
            reject(err);
            return;
          }
          resolve(this?.changes ?? 0);
        }
      );
    });
    if (changes <= 0) return false;

    const bucket = this.snapshotByOwner.get(owner) ?? [];
    const previous = bucket.find((item) => item.id === template.id);
    const next: WorkflowTemplate = {
      ...template,
      usageCount: previous?.usageCount ?? template.usageCount,
      ...(previous?.lastRunAt
        ? { lastRunAt: previous.lastRunAt }
        : template.lastRunAt !== undefined
          ? { lastRunAt: template.lastRunAt }
          : {}),
    };
    this.snapshotByOwner.set(owner, [
      next,
      ...bucket.filter((item) => item.id !== template.id),
    ]);
    return true;
  }

  /**
   * 模板使用计数 +1，并记录最近运行时间（单点：模板经 seam 发起执行时由 Provider 回调调用）。
   * @returns 命中（当前用户的该模板存在）⇒ true；否则 false
   */
  async incrementUsage(id: string): Promise<boolean> {
    await this.init();
    const owner = getRequestPrincipalKey();
    const lastRunAt = new Date().toISOString();
    const changes = await new Promise<number>((resolve, reject) => {
      this.db!.run(
        `UPDATE ${WORKFLOW_TEMPLATES_TABLE}
            SET usage_count = usage_count + 1, last_run_at = ?
          WHERE id = ? AND owner_key = ?`,
        [lastRunAt, id, owner],
        function (this: { changes?: number }, err: Error | null) {
          if (err) {
            reject(err);
            return;
          }
          resolve(this?.changes ?? 0);
        }
      );
    });
    if (changes <= 0) return false;

    const bucket = this.snapshotByOwner.get(owner);
    if (bucket) {
      this.snapshotByOwner.set(
        owner,
        bucket.map((item) =>
          item.id === id
            ? { ...item, usageCount: item.usageCount + 1, lastRunAt }
            : item
        )
      );
    }
    return true;
  }

  /** 删除；返回**是否确有删除**（供 handler 的 404 判定，替代原 `has()` + `delete()` 两次访问） */
  async remove(id: string): Promise<boolean> {
    await this.init();
    const owner = getRequestPrincipalKey();
    const store = this;
    return await new Promise<boolean>((resolve, reject) => {
      this.db!.run(
        `DELETE FROM ${WORKFLOW_TEMPLATES_TABLE} WHERE id = ? AND owner_key = ?`,
        [id, owner],
        function (this: { changes?: number }, err: Error | null) {
          if (err) {
            reject(err);
            return;
          }
          const removed = (this?.changes ?? 0) > 0;
          if (removed) {
            // 同步快照维护（仅在确有删除时；只动当前身份桶）
            store.snapshotByOwner.set(
              owner,
              (store.snapshotByOwner.get(owner) ?? []).filter(
                (t) => t.id !== id
              )
            );
          }
          resolve(removed);
        }
      );
    });
  }

  /** 关闭数据库连接（重置 initPromise，允许 close 后重新 init） */
  close(): void {
    this.generation += 1;
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this.initPromise = null;
    // issue #2516：关闭后同步快照失效，避免 listSync 返回已关闭库的旧模板
    this.snapshotByOwner.clear();
  }
}

/** 全局单例 */
let instance: WorkflowTemplateStore | null = null;
/** 租户级实例缓存（键 = `tenantId`；同租户共用连接，按 `owner_key` 行级隔离） */
const scopedInstances = new Map<string, WorkflowTemplateStore>();
/** 显式 `dbPath` 实例缓存（键 = 路径；仅测试/工具注入） */
const explicitInstances = new Map<string, WorkflowTemplateStore>();

/** 获取 WorkflowTemplateStore 单例（方法内部自 `await init()`，调用方无需预热） */
export function getWorkflowTemplateStore(
  dbPath?: string
): WorkflowTemplateStore {
  // 2026-10-25：显式路径（测试/工具注入）按路径分桶，**不**复用默认单例
  if (dbPath !== undefined) {
    const existing = explicitInstances.get(dbPath);
    if (existing) return existing;
    const created = new WorkflowTemplateStore(dbPath);
    explicitInstances.set(dbPath, created);
    return created;
  }
  const principal = getRequestPrincipal();
  if (!isLocalPrincipal(principal)) {
    const key = principal.tenantId;
    const existing = scopedInstances.get(key);
    if (existing) return existing;
    const scoped = new WorkflowTemplateStore(resolveTenantDbPath(principal));
    scopedInstances.set(key, scoped);
    // 删租户 / 退出时释放句柄并摘除缓存（否则 Windows 上 tenants/<t> 删不掉）
    registerScopedResource(principalKeyOf(principal), () => {
      scoped.close();
      scopedInstances.delete(key);
    });
    return scoped;
  }
  if (!instance) {
    instance = new WorkflowTemplateStore(dbPath);
  }
  return instance;
}

/** 仅测试：关掉并清空租户级实例缓存（**生产不调用**） */
export function resetWorkflowTemplateStoreScopedForTest(): void {
  for (const store of scopedInstances.values()) {
    store.close();
  }
  scopedInstances.clear();
}
