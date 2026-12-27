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
 * 模型能力服务层
 *
 * 负责能力定义的持久化、缓存和验证。
 * 采用双重持久化策略：YAML 基线 + 数据库覆盖层。
 */

import { Database } from '@openliri/infra/external';
import { resolveDbPath, resolveProjectRoot } from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import { AppError, ErrorCategory, ErrorSeverity } from '@openliri/infra/error';
import { handleError } from '@openliri/infra/error';
import { APP_VERSION } from '@openliri/infra/constants';
import yaml from 'js-yaml';
import fs from 'fs';
import path from 'path';

const logger = getLogger('ai:capabilities');

import {
  CapabilityCategory,
  CATEGORY_ORDER,
  type ModelCapabilityDefinition,
  type CapabilityCategoryDefinition,
  type TaskCapabilityMapping,
  type ValidationIssue,
} from './capabilityTypes';
import { mergeYamlToDatabaseImpl } from './capabilityYamlSync';
export { CapabilityCategory, CATEGORY_ORDER } from './capabilityTypes';
export type {
  ModelCapabilityDefinition,
  CapabilityCategoryDefinition,
  TaskCapabilityMapping,
  ValidationIssue,
} from './capabilityTypes';

/** 数据库表名 */
const CAPABILITIES_TABLE = 'model_capabilities';
const TASK_MAPPINGS_TABLE = 'task_capability_mappings';

/** YAML 配置文件路径 */
const YAML_CONFIG_PATH = path.join(
  resolveProjectRoot(),
  'app',
  'src',
  'ai',
  'config',
  'capabilities.default.yaml'
);

/**
 * CapabilityService
 */
export class CapabilityService {
  private db: Database | null = null;
  private dbPath: string;
  private initialized = false;

  /** 内存缓存 */
  private capabilitiesCache: ModelCapabilityDefinition[] = [];
  private categoriesCache: CapabilityCategoryDefinition[] = [];
  private taskMappingsCache: TaskCapabilityMapping[] = [];
  private cacheVersion = '0';

  constructor(dbPath: string = resolveDbPath()) {
    this.dbPath = dbPath;
  }

  /**
   * 初始化数据库和缓存
   */
  async init(): Promise<void> {
    if (this.initialized) {
      return;
    }

    // 初始化数据库
    await this.initDatabase();

    // 从 YAML 加载默认配置并合并到数据库（幂等）
    await this.mergeYamlToDatabase();

    // 加载到内存缓存
    await this.refreshCache();

    this.initialized = true;
    logger.info('CapabilityService 初始化完成', {
      capabilityCount: this.capabilitiesCache.length,
      categoryCount: this.categoriesCache.length,
      mappingCount: this.taskMappingsCache.length,
    });
  }

  /**
   * 初始化数据库连接和表结构
   */
  private async initDatabase(): Promise<void> {
    this.db = await new Promise<Database>((resolve, reject) => {
      const db = new Database(this.dbPath, (err) => {
        if (err) reject(err);
        else resolve(db);
      });
    });

    await this.createTables();
  }

  /**
   * 创建数据库表
   */
  private async createTables(): Promise<void> {
    if (!this.db) {
      throw new AppError(
        '数据库未初始化',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'CAPS_001'
      );
    }

    // 创建能力定义表
    await new Promise<void>((resolve, reject) => {
      this.db?.run(
        `CREATE TABLE IF NOT EXISTS ${CAPABILITIES_TABLE} (
          key VARCHAR(64) PRIMARY KEY,
          category VARCHAR(32) NOT NULL,
          label_key VARCHAR(128) NOT NULL,
          description_key VARCHAR(256),
          label_fallback VARCHAR(64) NOT NULL,
          description_fallback VARCHAR(256),
          is_default BOOLEAN DEFAULT FALSE,
          enabled BOOLEAN DEFAULT TRUE,
          task_types TEXT,
          sort_order INTEGER DEFAULT 0,
          since_version VARCHAR(16),
          deprecated_since VARCHAR(16),
          dependencies TEXT,
          version INTEGER DEFAULT 1,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });

    // 创建索引
    await new Promise<void>((resolve, reject) => {
      this.db?.run(
        `CREATE INDEX IF NOT EXISTS idx_capabilities_category ON ${CAPABILITIES_TABLE}(category)`,
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });

    await new Promise<void>((resolve, reject) => {
      this.db?.run(
        `CREATE INDEX IF NOT EXISTS idx_capabilities_enabled ON ${CAPABILITIES_TABLE}(enabled)`,
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });

    // 创建任务-能力映射表
    await new Promise<void>((resolve, reject) => {
      this.db?.run(
        `CREATE TABLE IF NOT EXISTS ${TASK_MAPPINGS_TABLE} (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_type VARCHAR(64) NOT NULL UNIQUE,
          required_capabilities TEXT,
          optional_capabilities TEXT,
          sort_order INTEGER DEFAULT 0,
          created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
          updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )`,
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });

    // 创建索引
    await new Promise<void>((resolve, reject) => {
      this.db?.run(
        `CREATE INDEX IF NOT EXISTS idx_task_mappings_type ON ${TASK_MAPPINGS_TABLE}(task_type)`,
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });

    logger.info('能力数据库表创建/验证完成');
  }

  private async mergeYamlToDatabase(): Promise<void> {
    await mergeYamlToDatabaseImpl({
      getDb: () => this.db,
      yamlConfigPath: YAML_CONFIG_PATH,
      getAllFromDb: () => this.getAllFromDb(),
      getTaskMappingsFromDb: () => this.getTaskMappingsFromDb(),
      update: (key, updates) => this.update(key, updates),
    });
  }
  /**
   * 刷新内存缓存
   */
  private async refreshCache(): Promise<void> {
    this.capabilitiesCache = await this.getAllFromDb();
    this.taskMappingsCache = await this.getTaskMappingsFromDb();

    // 从能力中提取分类
    const categorySet = new Set<string>();
    for (const cap of this.capabilitiesCache) {
      categorySet.add(cap.category);
    }

    this.categoriesCache = Array.from(categorySet)
      .map((key) => ({
        key,
        // 分类标签的 i18n 键**在服务端生成**（运行时生成 ⇒ 改此处对所有用户立即生效，不涉播种/迁移）。
        // 2026-10-16（台账 `CAPS-CAPABILITY-LABEL-CONVENTION`）：与能力的 `labelKey`（`capability.<x>`，
        // 见 capabilities.default.yaml 与 DB `label_key` 列）**统一为同一命名约定** `capability.*`，
        // 客户端 i18n 也据此把标签放在顶层 `capability` 块（原放 `model.capability.*` ⇒ `t()` 恒 miss）。
        labelKey: `capability.category.${key}`,
        sortOrder: this.getCategorySortOrder(key),
      }))
      .sort((a, b) => a.sortOrder - b.sortOrder);

    // 更新缓存版本
    this.cacheVersion = Date.now().toString();
  }

  /**
   * 获取分类排序顺序（顺序真源 = `CATEGORY_ORDER`；未知分类 ⇒ 99 排末尾）
   */
  private getCategorySortOrder(key: string): number {
    const idx = CATEGORY_ORDER.indexOf(key as CapabilityCategory);
    return idx >= 0 ? idx + 1 : 99;
  }

  // ==================== 公开 API ====================

  /**
   * 获取所有能力定义
   */
  async getAll(params?: { category?: string; enabled?: boolean }): Promise<{
    capabilities: ModelCapabilityDefinition[];
    categories: CapabilityCategoryDefinition[];
    version: string;
    lastModified: string;
  }> {
    let caps = [...this.capabilitiesCache];

    if (params?.category) {
      caps = caps.filter((c) => c.category === params.category);
    }

    if (params?.enabled !== undefined) {
      caps = caps.filter((c) => c.enabled === params.enabled);
    }

    // 按分类和排序权重排序
    caps.sort((a, b) => {
      const catOrder =
        this.getCategorySortOrder(a.category) -
        this.getCategorySortOrder(b.category);
      if (catOrder !== 0) return catOrder;
      return a.sortOrder - b.sortOrder;
    });

    return {
      capabilities: caps,
      categories: this.categoriesCache,
      version: this.cacheVersion,
      lastModified: new Date().toISOString(),
    };
  }

  /**
   * 获取单个能力详情
   */
  async get(key: string): Promise<ModelCapabilityDefinition | null> {
    return this.capabilitiesCache.find((c) => c.key === key) || null;
  }

  /**
   * 创建新能力
   */
  async create(
    definition: Omit<ModelCapabilityDefinition, 'key' | 'version'> & {
      key: string;
    }
  ): Promise<void> {
    if (!this.db) {
      throw new AppError(
        '数据库未初始化',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'CAPS_003'
      );
    }

    await new Promise<void>((resolve, reject) => {
      this.db?.run(
        `INSERT INTO ${CAPABILITIES_TABLE} (
          key, category, label_key, description_key,
          label_fallback, description_fallback, is_default, enabled,
          task_types, sort_order, since_version, deprecated_since, dependencies, version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          definition.key,
          definition.category,
          definition.labelKey,
          definition.descriptionKey,
          definition.labelFallback,
          definition.descriptionFallback || '',
          definition.isDefault ? 1 : 0,
          definition.enabled ? 1 : 0,
          JSON.stringify(definition.taskTypes || []),
          definition.sortOrder || 0,
          definition.sinceVersion,
          definition.deprecatedSince,
          JSON.stringify(definition.dependencies || []),
          1,
        ],
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });

    await this.refreshCache();
    logger.info('能力创建成功', { key: definition.key });
  }

  /**
   * 更新能力定义（乐观锁）
   */
  async update(
    key: string,
    updates: Partial<Omit<ModelCapabilityDefinition, 'key'>>
  ): Promise<void> {
    if (!this.db) {
      throw new AppError(
        '数据库未初始化',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'CAPS_004'
      );
    }

    const existing = await this.get(key);
    if (!existing) {
      throw new AppError(
        `能力 ${key} 不存在`,
        ErrorCategory.VALIDATION,
        ErrorSeverity.MEDIUM,
        'CAPS_005'
      );
    }

    // 构建更新语句
    const setClauses: string[] = [];
    const values: (string | number)[] = [];

    if (updates.category !== undefined) {
      setClauses.push('category = ?');
      values.push(updates.category);
    }
    if (updates.labelKey !== undefined) {
      setClauses.push('label_key = ?');
      values.push(updates.labelKey);
    }
    if (updates.descriptionKey !== undefined) {
      setClauses.push('description_key = ?');
      values.push(updates.descriptionKey);
    }
    if (updates.labelFallback !== undefined) {
      setClauses.push('label_fallback = ?');
      values.push(updates.labelFallback);
    }
    if (updates.descriptionFallback !== undefined) {
      setClauses.push('description_fallback = ?');
      values.push(updates.descriptionFallback);
    }
    if (updates.isDefault !== undefined) {
      setClauses.push('is_default = ?');
      values.push(updates.isDefault ? 1 : 0);
    }
    if (updates.enabled !== undefined) {
      setClauses.push('enabled = ?');
      values.push(updates.enabled ? 1 : 0);
    }
    if (updates.taskTypes !== undefined) {
      setClauses.push('task_types = ?');
      values.push(JSON.stringify(updates.taskTypes));
    }
    if (updates.sortOrder !== undefined) {
      setClauses.push('sort_order = ?');
      values.push(updates.sortOrder);
    }
    if (updates.sinceVersion !== undefined) {
      setClauses.push('since_version = ?');
      values.push(updates.sinceVersion);
    }
    if (updates.deprecatedSince !== undefined) {
      setClauses.push('deprecated_since = ?');
      values.push(updates.deprecatedSince);
    }
    if (updates.dependencies !== undefined) {
      setClauses.push('dependencies = ?');
      values.push(JSON.stringify(updates.dependencies));
    }

    if (setClauses.length === 0) {
      return;
    }

    // 添加版本检查（乐观锁）
    setClauses.push('version = version + 1');
    values.push(existing.version);

    const result = await new Promise<number>((resolve, reject) => {
      this.db?.run(
        `UPDATE ${CAPABILITIES_TABLE} SET ${setClauses.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE key = ? AND version = ?`,
        [...values, key, existing.version],
        function (this: { changes: number }, err: Error | null) {
          if (err) reject(err);
          else resolve(this.changes);
        }
      );
    });

    if (result === 0) {
      throw new AppError(
        `能力 ${key} 更新冲突，可能已被其他用户修改`,
        ErrorCategory.DATA,
        ErrorSeverity.MEDIUM,
        'CAPS_006'
      );
    }

    await this.refreshCache();
    logger.info('能力更新成功', { key });
  }

  /**
   * 删除能力（软删除）
   */
  async delete(key: string): Promise<void> {
    await this.update(key, { enabled: false });
    logger.info('能力已禁用（软删除）', { key });
  }

  /**
   * 批量创建/更新能力
   */
  async batch(
    data: Array<
      | ModelCapabilityDefinition
      | (Omit<ModelCapabilityDefinition, 'key'> & { key: string })
    >
  ): Promise<void> {
    for (const item of data) {
      const existing = await this.get(item.key);
      if (existing) {
        await this.update(item.key, item);
      } else {
        await this.create(item as ModelCapabilityDefinition);
      }
    }
  }

  /**
   * 获取任务-能力映射
   */
  async getTaskMappings(): Promise<TaskCapabilityMapping[]> {
    return [...this.taskMappingsCache].sort(
      (a, b) => a.sortOrder - b.sortOrder
    );
  }

  /**
   * 更新任务-能力映射
   */
  async updateTaskMappings(mappings: TaskCapabilityMapping[]): Promise<void> {
    if (!this.db) {
      throw new AppError(
        '数据库未初始化',
        ErrorCategory.EXECUTION,
        ErrorSeverity.HIGH,
        'CAPS_007'
      );
    }

    for (const mapping of mappings) {
      const existing = this.taskMappingsCache.find(
        (m) => m.taskType === mapping.taskType
      );

      if (existing) {
        // 更新
        await new Promise<void>((resolve, reject) => {
          this.db?.run(
            `UPDATE ${TASK_MAPPINGS_TABLE} SET 
              required_capabilities = ?, optional_capabilities = ?, sort_order = ?, updated_at = CURRENT_TIMESTAMP
              WHERE task_type = ?`,
            [
              JSON.stringify(mapping.requiredCapabilities || []),
              JSON.stringify(mapping.optionalCapabilities || []),
              mapping.sortOrder || 0,
              mapping.taskType,
            ],
            (err) => {
              if (err) reject(err);
              else resolve();
            }
          );
        });
      } else {
        // 插入
        await new Promise<void>((resolve, reject) => {
          this.db?.run(
            `INSERT INTO ${TASK_MAPPINGS_TABLE} (
              task_type, required_capabilities, optional_capabilities, sort_order
            ) VALUES (?, ?, ?, ?)`,
            [
              mapping.taskType,
              JSON.stringify(mapping.requiredCapabilities || []),
              JSON.stringify(mapping.optionalCapabilities || []),
              mapping.sortOrder || 0,
            ],
            (err) => {
              if (err) reject(err);
              else resolve();
            }
          );
        });
      }
    }

    await this.refreshCache();
    logger.info('任务-能力映射更新成功', { count: mappings.length });
  }

  /**
   * 获取分类列表
   */
  async getCategories(): Promise<CapabilityCategoryDefinition[]> {
    return this.categoriesCache;
  }

  /**
   * 验证模型是否具备任务所需的能力
   */
  async validateTaskAssignment(
    taskType: string,
    modelCapabilities: string[]
  ): Promise<ValidationIssue[]> {
    const issues: ValidationIssue[] = [];

    // 获取任务映射
    const mapping = this.taskMappingsCache.find((m) => m.taskType === taskType);

    if (!mapping) {
      return [
        {
          type: 'mapping_not_found',
          taskType,
          message: `未找到任务类型 ${taskType} 的能力映射`,
        },
      ];
    }

    // 检查必需能力（AND）
    const missingRequired = mapping.requiredCapabilities.filter(
      (cap) => !modelCapabilities.includes(cap)
    );
    if (missingRequired.length > 0) {
      issues.push({
        type: 'capability_missing',
        taskType,
        requiredCapability: missingRequired,
        message: `模型缺少必需能力: ${missingRequired.join(', ')}`,
      });
    }

    // 检查可选能力（OR）
    if (mapping.optionalCapabilities.length > 0) {
      const hasOptional = mapping.optionalCapabilities.some((cap) =>
        modelCapabilities.includes(cap)
      );
      if (!hasOptional) {
        issues.push({
          type: 'capability_optional_missing',
          taskType,
          optionalCapabilities: mapping.optionalCapabilities,
          message: `模型缺少可选能力（至少需具备一个）: ${mapping.optionalCapabilities.join(', ')}`,
        });
      }
    }

    // 检查能力依赖（递归）
    const dependencyIssues =
      this.validateCapabilityDependencies(modelCapabilities);
    issues.push(...dependencyIssues);

    return issues;
  }

  /**
   * 递归检查能力依赖
   */
  private validateCapabilityDependencies(
    capabilities: string[]
  ): ValidationIssue[] {
    const issues: ValidationIssue[] = [];

    for (const capKey of capabilities) {
      const capability = this.capabilitiesCache.find((c) => c.key === capKey);
      if (!capability) continue;

      for (const depKey of capability.dependencies) {
        if (!capabilities.includes(depKey)) {
          issues.push({
            type: 'capability_dependency_missing',
            capability: capKey,
            dependency: depKey,
            message: `能力 ${capKey} 依赖 ${depKey}，但模型未配置`,
          });
        }
      }
    }

    return issues;
  }

  // ==================== 私有数据库操作 ====================

  /**
   * 从数据库获取所有能力
   */
  private async getAllFromDb(): Promise<ModelCapabilityDefinition[]> {
    if (!this.db) return [];

    return new Promise((resolve, reject) => {
      this.db?.all(
        `SELECT * FROM ${CAPABILITIES_TABLE}`,
        (err: Error | null, rows: Record<string, unknown>[]) => {
          if (err) reject(err);
          else resolve(this.mapRowsToDefinitions(rows));
        }
      );
    });
  }

  /**
   * 从数据库获取任务映射
   */
  private async getTaskMappingsFromDb(): Promise<TaskCapabilityMapping[]> {
    if (!this.db) return [];

    return new Promise((resolve, reject) => {
      this.db?.all(
        `SELECT * FROM ${TASK_MAPPINGS_TABLE}`,
        (err: Error | null, rows: Record<string, unknown>[]) => {
          if (err) reject(err);
          else resolve(this.mapRowsToMappings(rows));
        }
      );
    });
  }

  /**
   * 将数据库行映射为能力定义
   */
  private mapRowsToDefinitions(
    rows: Record<string, unknown>[]
  ): ModelCapabilityDefinition[] {
    return rows.map((row) => ({
      key: row.key as string,
      category: row.category as CapabilityCategory,
      labelKey: row.label_key as string,
      descriptionKey: row.description_key as string,
      labelFallback: row.label_fallback as string,
      descriptionFallback: (row.description_fallback as string) || '',
      isDefault: row.is_default === 1,
      enabled: row.enabled === 1,
      taskTypes: row.task_types ? JSON.parse(row.task_types as string) : [],
      sortOrder: (row.sort_order as number) || 0,
      sinceVersion: row.since_version as string | undefined,
      deprecatedSince: row.deprecated_since as string | undefined,
      dependencies: row.dependencies
        ? JSON.parse(row.dependencies as string)
        : [],
      version: (row.version as number) || 1,
    }));
  }

  /**
   * 将数据库行映射为任务映射
   */
  private mapRowsToMappings(
    rows: Record<string, unknown>[]
  ): TaskCapabilityMapping[] {
    return rows.map((row) => ({
      taskType: row.task_type as string,
      requiredCapabilities: row.required_capabilities
        ? JSON.parse(row.required_capabilities as string)
        : [],
      optionalCapabilities: row.optional_capabilities
        ? JSON.parse(row.optional_capabilities as string)
        : [],
      sortOrder: (row.sort_order as number) || 0,
    }));
  }
}

/**
 * 全局单例
 */
let instance: CapabilityService | null = null;

export function getCapabilityService(): CapabilityService {
  if (!instance) {
    instance = new CapabilityService();
  }
  return instance;
}
