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
 * Schema 加载器 — SchemaLoader
 *
 * 从 YAML 文件加载实体/关系/xref 定义，提供运行时校验。
 * 这是对现有 KnowledgeCompiler 自由格式编译的补充，
 * 它处理的是结构化 YAML → 类型安全的数据定义。
 *
 * Schema 目录结构：
 *   ~/.pyapp/knowledge/.schema/
 *   ├── entities.yaml    实体类型定义
 *   ├── edges.yaml       关系类型定义
 *   └── xref.yaml        双向链接契约
 */

import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { load } from 'js-yaml';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import {
  resolveKnowledgeDir,
  resolveDomainSchemaDir,
} from '@openliri/infra/environment';
import type { ValidationResult } from '@openliri/infra/common/types';
import type { ConstraintStrength } from '../rule/types';
import { ensureDefaultSchemas } from './defaultSchemas';
import { validateRecordSchema, validateEntitySchema } from './schemaValidator';

const logger = getLogger('knowledge:schema:schemaLoader');

/** 默认 schema 目录名（用户知识库根目录下的隐藏目录） */
const SCHEMA_DIR_NAME = '.schema';

/**
 * 字段定义
 */
export interface FieldDef {
  /** 字段类型 */
  type: 'string' | 'number' | 'boolean' | 'date' | 'array' | 'object';
  /** 是否必填 */
  required?: boolean;
  /** 字段描述 */
  description?: string;
  /** 可选示例 */
  example?: string;
  /** 值域白名单（K2 本体驱动：enum 约束） */
  enum?: string[];
  /** 值域正则（K2：仅 string 生效，如合同编号格式） */
  regex?: string;
  /** 值域范围（K2：number 比较 min/max） */
  range?: { min?: number; max?: number };
}

/**
 * 实体类型定义
 */
export interface EntitySchema {
  /** 实体种类标识 */
  kind: string;
  /** 显示名称 */
  displayName: string;
  /** 描述 */
  description: string;
  /** 字段定义表 */
  fields: Record<string, FieldDef>;
  /** 是否叶子节点（不可再关联子实体） */
  terminal?: boolean;
}

/**
 * 关系类型定义
 */
export interface EdgeSchema {
  /** 关系类型标识 */
  type: string;
  /** 显示名称 */
  displayName: string;
  /** 端点约束 */
  endpoints: {
    /** 源实体类型 */
    from: string;
    /** 目标实体类型 */
    to: string;
  };
  /** 方向：directed（有向）| symmetric（对称） */
  direction: 'directed' | 'symmetric';
  /** 关系上的属性 */
  attributes?: Record<string, FieldDef>;
}

/**
 * 双向链接契约
 */
export interface XrefRule {
  /** 源关系类型 */
  from: string;
  /** 目标关系类型 */
  to: string;
  /** 是否自动建立反向边 */
  auto: boolean;
  /** 可选的目标实体类型白名单 */
  terminalTargets?: string[];
}

/**
 * 记录类型定义（K2 字段级记录，records.yaml）
 *
 * 与 EntitySchema 的区别：记录代表"业务对象实例"（合同、设备、巡检项…），
 * 以 primaryKey 字段值作为主键，落 knowledge_records 表并可被精确检索。
 */
export interface RecordSchema {
  /** 记录类型标识（如 contract） */
  type: string;
  /** 显示名称 */
  displayName: string;
  /** 描述 */
  description: string;
  /** 主键字段名（必须存在于 fields 且为必填；用于去重/精确定位） */
  primaryKey: string;
  /** 字段定义表 */
  fields: Record<string, FieldDef>;
}

/**
 * 规则类型定义（K3，rules.yaml）
 *
 * 声明允许抽取的规则类别及各自允许的约束强度白名单；
 * 仅当存在此文件时编译管线启用规则抽取（opt-in）。
 */
export interface RuleSchema {
  /** 规则类别标识（如 policy/guideline/tip） */
  kind: string;
  /** 显示名称 */
  displayName: string;
  /** 描述 */
  description: string;
  /** 允许的约束强度白名单；空数组表示不限 */
  strengths: ConstraintStrength[];
}

/**
 * Schema 容器（一次 loadAll 的完整结果）
 */
export interface SchemaContainer {
  /** 实体类型映射 */
  entities: Map<string, EntitySchema>;
  /** 关系类型映射 */
  edges: Map<string, EdgeSchema>;
  /** 链接契约列表 */
  xref: XrefRule[];
  /** 记录类型映射（records.yaml，K2） */
  records: Map<string, RecordSchema>;
}

/**
 * Schema 加载器
 * 从指定目录加载 YAML schema 定义文件
 *
 * Domain-First 模式下，通过 domainName 指定域：
 *   schema 路径为 ~/.pyapp/knowledge/domains/{domain}/.schema/
 *   若域 schema 不存在，fallback 到全局 ~/.pyapp/knowledge/.schema/
 */
export class SchemaLoader {
  private schemaDir: string;
  private domainName?: string;

  /**
   * @param schemaDir schema 目录路径，默认 ~/.pyapp/knowledge/.schema/
   * @param domainName 域名称（可选）。指定后优先读域 schema，fallback 到全局
   */
  constructor(schemaDir?: string, domainName?: string) {
    this.domainName = domainName;

    if (schemaDir) {
      this.schemaDir = schemaDir;
    } else if (domainName) {
      // 域模式：优先读域专属 schema 目录
      this.schemaDir = resolveDomainSchemaDir(domainName);
    } else {
      this.schemaDir = join(resolveKnowledgeDir(), SCHEMA_DIR_NAME);
    }
  }

  /**
   * 获取域名称（可能为空）
   */
  getDomainName(): string | undefined {
    return this.domainName;
  }

  /**
   * 获取 schema 目录路径
   */
  getSchemaDir(): string {
    return this.schemaDir;
  }

  /**
   * 加载 schema 目录下的所有 YAML 文件
   * @returns SchemaContainer（entities / edges / xref）
   */
  async loadAll(): Promise<SchemaContainer> {
    ensureDefaultSchemas(this.schemaDir);

    const entities = await this.loadEntities();
    const edges = await this.loadEdges();
    const xref = await this.loadXref();
    const records = await this.loadRecords();

    return { entities, edges, xref, records };
  }

  /**
   * 加载 entities.yaml
   */
  async loadEntities(): Promise<Map<string, EntitySchema>> {
    const filePath = join(this.schemaDir, 'entities.yaml');
    const map = new Map<string, EntitySchema>();

    if (!existsSync(filePath)) {
      logger.info('entities.yaml 不存在，返回空映射');
      return map;
    }

    try {
      const doc = load(readFileSync(filePath, 'utf-8')) as Record<
        string,
        unknown
      >;
      if (!doc || !Array.isArray(doc.entities)) {
        logger.warning('entities.yaml 格式无效：缺少 entities 数组');
        return map;
      }

      for (const item of doc.entities as Array<Record<string, unknown>>) {
        // issue #2246：数组含 null/非对象/缺 kind 时跳过单条，不丢失整个文件
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        if (typeof item.kind === 'string' && item.kind) {
          map.set(item.kind, item as unknown as EntitySchema);
        }
      }
      logger.info(`已加载 ${map.size} 个实体类型定义`);
    } catch (err) {
      await handleError(err, {
        module: 'knowledge:schema',
        action: 'load_entity_schemas',
      });
    }

    return map;
  }

  /**
   * 加载 edges.yaml
   */
  async loadEdges(): Promise<Map<string, EdgeSchema>> {
    const filePath = join(this.schemaDir, 'edges.yaml');
    const map = new Map<string, EdgeSchema>();

    if (!existsSync(filePath)) {
      logger.info('edges.yaml 不存在，返回空映射');
      return map;
    }

    try {
      const doc = load(readFileSync(filePath, 'utf-8')) as Record<
        string,
        unknown
      >;
      if (!doc || !Array.isArray(doc.edges)) {
        logger.warning('edges.yaml 格式无效：缺少 edges 数组');
        return map;
      }

      for (const item of doc.edges as Array<Record<string, unknown>>) {
        if (
          item &&
          typeof item === 'object' &&
          typeof item.type === 'string' &&
          item.type
        ) {
          const rawEndpoints =
            item.endpoints &&
            typeof item.endpoints === 'object' &&
            !Array.isArray(item.endpoints)
              ? (item.endpoints as Record<string, unknown>)
              : {};
          const endpoints = {
            from:
              typeof rawEndpoints.from === 'string' && rawEndpoints.from
                ? rawEndpoints.from
                : '*',
            to:
              typeof rawEndpoints.to === 'string' && rawEndpoints.to
                ? rawEndpoints.to
                : '*',
          };
          if (!item.endpoints || typeof item.endpoints !== 'object') {
            logger.warn(
              'edges.yaml 存在缺少 endpoints 的关系定义，按通配处理',
              {
                edgeType: item.type,
              }
            );
          }
          map.set(item.type, {
            ...(item as unknown as EdgeSchema),
            endpoints,
          });
        }
      }
      logger.info(`已加载 ${map.size} 个关系类型定义`);
    } catch (err) {
      void handleError(err, {
        module: 'knowledge:schema',
        action: 'load_edge_schemas',
      });
    }

    return map;
  }

  /**
   * 加载 xref.yaml
   */
  async loadXref(): Promise<XrefRule[]> {
    const filePath = join(this.schemaDir, 'xref.yaml');

    if (!existsSync(filePath)) {
      logger.info('xref.yaml 不存在，返回空列表');
      return [];
    }

    try {
      const doc = load(readFileSync(filePath, 'utf-8')) as Record<
        string,
        unknown
      >;
      if (!doc || !Array.isArray(doc.xref)) {
        logger.warning('xref.yaml 格式无效：缺少 xref 数组');
        return [];
      }

      // issue #2246：过滤 null/非对象条目，避免后续校验崩溃
      const xref = (doc.xref as unknown[]).filter(
        (item): item is XrefRule =>
          !!item && typeof item === 'object' && !Array.isArray(item)
      );
      logger.info(`已加载 ${xref.length} 个链接契约`);
      return xref;
    } catch (err) {
      await handleError(err, {
        module: 'knowledge:schema',
        action: 'load_xref',
      });
      return [];
    }
  }

  /**
   * 加载 records.yaml（K2 字段级记录）
   *
   * 与 loadEntities/loadEdges 不同：不触发 ensureDefaults，
   * 避免在全局知识库目录自动生成默认 schema 文件造成副作用。
   */
  async loadRecords(): Promise<Map<string, RecordSchema>> {
    const filePath = join(this.schemaDir, 'records.yaml');
    const map = new Map<string, RecordSchema>();

    if (!existsSync(filePath)) {
      logger.info('records.yaml 不存在，返回空映射');
      return map;
    }

    try {
      const doc = load(readFileSync(filePath, 'utf-8')) as Record<
        string,
        unknown
      >;
      if (!doc || !Array.isArray(doc.records)) {
        logger.warning('records.yaml 格式无效：缺少 records 数组');
        return map;
      }

      for (const item of doc.records as Array<Record<string, unknown>>) {
        // issue #2246：跳过 null/非对象条目
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const type = item.type as string | undefined;
        const primaryKey = item.primaryKey as string | undefined;
        const fields = item.fields as Record<string, FieldDef> | undefined;
        if (!type || !primaryKey || !fields || !fields[primaryKey]) {
          logger.warning('records.yaml 记录类型定义无效，已跳过', {
            type: type ?? '(无 type)',
            reason: !primaryKey
              ? '缺少 primaryKey'
              : !fields || !fields[primaryKey]
                ? 'primaryKey 未在 fields 中定义'
                : '缺少 fields',
          });
          continue;
        }
        map.set(type, item as unknown as RecordSchema);
      }
      logger.info(`已加载 ${map.size} 个记录类型定义`);
    } catch (err) {
      await handleError(err, {
        module: 'knowledge:schema',
        action: 'load_record_schemas',
      });
    }

    return map;
  }

  /**
   * 加载 rules.yaml（K3 规则类别白名单；opt-in，不触发 ensureDefaults）
   */
  async loadRules(): Promise<Map<string, RuleSchema>> {
    const filePath = join(this.schemaDir, 'rules.yaml');
    const map = new Map<string, RuleSchema>();

    if (!existsSync(filePath)) {
      logger.info('rules.yaml 不存在，返回空映射');
      return map;
    }

    try {
      const doc = load(readFileSync(filePath, 'utf-8')) as Record<
        string,
        unknown
      >;
      if (!doc || !Array.isArray(doc.rules)) {
        logger.warning('rules.yaml 格式无效：缺少 rules 数组');
        return map;
      }

      for (const item of doc.rules as Array<Record<string, unknown>>) {
        // issue #2246：跳过 null/非对象条目
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const kind = item.kind as string | undefined;
        const strengthsRaw = Array.isArray(item.strengths)
          ? (item.strengths as unknown[])
          : [];
        const strengths = strengthsRaw.filter(
          (s): s is ConstraintStrength =>
            s === 'mandatory' || s === 'should' || s === 'may'
        );
        if (!kind) {
          logger.warning('rules.yaml 规则类型定义无效（缺少 kind），已跳过');
          continue;
        }
        map.set(kind, {
          kind,
          displayName: (item.displayName as string) ?? kind,
          description: (item.description as string) ?? '',
          strengths,
        });
      }
      logger.info(`已加载 ${map.size} 个规则类别定义`);
    } catch (err) {
      await handleError(err, {
        module: 'knowledge:schema',
        action: 'load_rule_schemas',
      });
    }

    return map;
  }

  /**
   * 校验数据是否符合某记录类型 schema（K2）
   * 必填 + 类型 + 值域（enum/regex/range）+ 主键非空
   * @param schema 记录类型 schema（loadRecords 获得）
   * @param data 待校验的数据
   */
  /**
   * 校验数据是否符合某记录类型 schema（K2）
   * 必填 + 类型 + 值域（enum/regex/range）+ 主键非空
   */
  validateRecord(
    schema: RecordSchema,
    data: Record<string, unknown>
  ): ValidationResult {
    return validateRecordSchema(schema, data);
  }

  /**
   * 校验数据是否符合某实体类型的 schema
   */
  validateEntity(
    kind: string,
    data: Record<string, unknown>,
    entityMap: Map<string, EntitySchema>
  ): ValidationResult {
    return validateEntitySchema(kind, data, entityMap);
  }
}
