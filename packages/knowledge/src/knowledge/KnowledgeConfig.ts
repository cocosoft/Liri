// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 知识库运行时配置 — KnowledgeConfig
 *
 * 支持三层优先级覆盖：
 *   1. 环境变量（最高）如 KNOWLEDGE_KEYWORD_WEIGHT=0.3
 *   2. JSON 配置文件 ~/.pyapp/config/knowledge.json
 *   3. 代码默认值（最低）
 */

import { join } from 'path';
import { readFile } from 'fs/promises';
import { existsSync, readFileSync } from 'fs';
import { getLogger } from '@openliri/infra/monitoring';
import { configManager, getRuntimeConfig } from '@openliri/infra/config';
import { resolvePyappHome } from '@openliri/infra/environment';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';

const logger = getLogger('knowledge:config');

export interface KnowledgeSearchConfig {
  keywordWeight: number;
  semanticWeight: number;
  semanticThreshold: number;
  knowledgeDocBoost: number;
}

export interface KnowledgeLinterConfig {
  staleDays: number;
  maxIssues: number;
}

export interface KnowledgeSchedulerConfig {
  intervalMs: number;
  runOnStart: boolean;
}

export interface KnowledgeCompilerConfig {
  maxPagesPerFile: number;
  minPagesPerFile: number;
  qualityLintThreshold: number;
}

export interface VectorStoreConfig {
  /** 向量存储类型（B5 下架 sqlite_vec，当前仅 jsonl；字段保留兼容历史配置） */
  type: 'jsonl' | 'sqlite_vec';
  /** 语义搜索返回条数 */
  topK: number;
  /** 相似度最低阈值 */
  minScore: number;
}

export interface KnowledgeConfigData {
  version: 1;
  search: KnowledgeSearchConfig;
  linter: KnowledgeLinterConfig;
  scheduler: KnowledgeSchedulerConfig;
  compiler: KnowledgeCompilerConfig;
  vectorStore?: VectorStoreConfig;
  /** R1/D5：扫描件 OCR 运行时开关（默认关；env KNOWLEDGE_PDF_OCR 优先级更高） */
  ocrEnabled?: boolean;
}

const DEFAULTS: KnowledgeConfigData = {
  version: 1,
  search: {
    keywordWeight: 0.4,
    semanticWeight: 0.6,
    semanticThreshold: 0.3,
    knowledgeDocBoost: 0.5,
  },
  linter: {
    staleDays: 90,
    maxIssues: 100,
  },
  scheduler: {
    intervalMs: 300_000,
    runOnStart: false,
  },
  compiler: {
    maxPagesPerFile: 8,
    minPagesPerFile: 2,
    qualityLintThreshold: 3,
  },
  ocrEnabled: false,
};

/** 配置文件路径（运行时解析，尊重 LIRI_HOME / setUserDataDirOverride） */
function getConfigPath(): string {
  return join(resolvePyappHome(), 'config', 'knowledge.json');
}

function envNumber(key: string, fallback: number): number {
  const val = configManager.env(key);
  if (val === undefined) return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function envBool(key: string, fallback: boolean): boolean {
  const val = configManager.env(key);
  if (val === undefined) return fallback;
  return val === '1' || val.toLowerCase() === 'true';
}

function validNumber(
  value: unknown,
  fallback: number,
  opts: { min?: number; max?: number; integer?: boolean } = {}
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const n = opts.integer ? Math.floor(value) : value;
  if (opts.min !== undefined && n < opts.min) return fallback;
  if (opts.max !== undefined && n > opts.max) return fallback;
  return n;
}

/**
 * D5：扫描件 OCR 运行时开关（同步读取，供 PDF 摄取侧使用）。
 * 优先级：env KNOWLEDGE_PDF_OCR > knowledge.json `ocrEnabled` > 默认 false。
 */
export function isKnowledgeOcrEnabled(): boolean {
  // 经统一出入口（R05-012）
  const env = getRuntimeConfig<string>('knowledge.pdfOcr');
  if (env !== '') {
    return env === '1' || env.toLowerCase() === 'true';
  }
  try {
    const configPath = getConfigPath();
    if (existsSync(configPath)) {
      const data = JSON.parse(
        readFileSync(configPath, 'utf-8')
      ) as Partial<KnowledgeConfigData>;
      return data.ocrEnabled === true;
    }
  } catch {
    // @ignore-catch 配置读取失败视为未启用
  }
  return false;
}

export class KnowledgeConfig {
  private data: KnowledgeConfigData;

  constructor(data?: Partial<KnowledgeConfigData>) {
    this.data = {
      ...DEFAULTS,
      ...data,
      search: { ...DEFAULTS.search, ...data?.search },
      linter: { ...DEFAULTS.linter, ...data?.linter },
      scheduler: { ...DEFAULTS.scheduler, ...data?.scheduler },
      compiler: { ...DEFAULTS.compiler, ...data?.compiler },
    };
    this.applyEnvOverrides();
    this.data = KnowledgeConfig.sanitizeData(this.data, DEFAULTS);
  }

  private static sanitizeData(
    data: KnowledgeConfigData,
    fallback: KnowledgeConfigData
  ): KnowledgeConfigData {
    const minPagesPerFile = validNumber(
      data.compiler?.minPagesPerFile,
      fallback.compiler.minPagesPerFile,
      { min: 1, integer: true }
    );
    const maxCandidate = validNumber(
      data.compiler?.maxPagesPerFile,
      fallback.compiler.maxPagesPerFile,
      { min: 1, integer: true }
    );
    const maxPagesPerFile =
      maxCandidate >= minPagesPerFile
        ? maxCandidate
        : Math.max(fallback.compiler.maxPagesPerFile, minPagesPerFile);
    const result: KnowledgeConfigData = {
      version: 1,
      search: {
        keywordWeight: validNumber(
          data.search?.keywordWeight,
          fallback.search.keywordWeight,
          { min: 0 }
        ),
        semanticWeight: validNumber(
          data.search?.semanticWeight,
          fallback.search.semanticWeight,
          { min: 0 }
        ),
        semanticThreshold: validNumber(
          data.search?.semanticThreshold,
          fallback.search.semanticThreshold,
          { min: 0, max: 1 }
        ),
        knowledgeDocBoost: validNumber(
          data.search?.knowledgeDocBoost,
          fallback.search.knowledgeDocBoost,
          { min: 0 }
        ),
      },
      linter: {
        staleDays: validNumber(
          data.linter?.staleDays,
          fallback.linter.staleDays,
          {
            min: 1,
          }
        ),
        maxIssues: validNumber(
          data.linter?.maxIssues,
          fallback.linter.maxIssues,
          {
            min: 0,
            integer: true,
          }
        ),
      },
      scheduler: {
        intervalMs: validNumber(
          data.scheduler?.intervalMs,
          fallback.scheduler.intervalMs,
          { min: 1 }
        ),
        runOnStart:
          typeof data.scheduler?.runOnStart === 'boolean'
            ? data.scheduler.runOnStart
            : fallback.scheduler.runOnStart,
      },
      compiler: {
        minPagesPerFile,
        maxPagesPerFile,
        qualityLintThreshold: validNumber(
          data.compiler?.qualityLintThreshold,
          fallback.compiler.qualityLintThreshold,
          { min: 0, integer: true }
        ),
      },
      ocrEnabled:
        typeof data.ocrEnabled === 'boolean'
          ? data.ocrEnabled
          : (fallback.ocrEnabled ?? false),
    };
    const vs = data.vectorStore;
    if (vs && typeof vs === 'object' && !Array.isArray(vs)) {
      const fb = fallback.vectorStore ?? {
        type: 'jsonl' as const,
        topK: 5,
        minScore: 0.3,
      };
      result.vectorStore = {
        type:
          vs.type === 'jsonl' || vs.type === 'sqlite_vec' ? vs.type : fb.type,
        topK: validNumber(vs.topK, fb.topK, { min: 1, integer: true }),
        minScore: validNumber(vs.minScore, fb.minScore, { min: 0, max: 1 }),
      };
    }
    return result;
  }

  static async load(): Promise<KnowledgeConfig> {
    let fileConfig: Partial<KnowledgeConfigData> | undefined;
    try {
      const configPath = getConfigPath();
      if (existsSync(configPath)) {
        const raw = await readFile(configPath, 'utf-8');
        fileConfig = JSON.parse(raw);
        logger.info('已加载知识库配置文件', { path: configPath });
      }
    } catch (err) {
      logger.debug('知识库配置文件加载失败，使用默认值', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return new KnowledgeConfig(fileConfig);
  }

  private applyEnvOverrides(): void {
    this.data.search.keywordWeight = envNumber(
      'KNOWLEDGE_KEYWORD_WEIGHT',
      this.data.search.keywordWeight
    );
    this.data.search.semanticWeight = envNumber(
      'KNOWLEDGE_SEMANTIC_WEIGHT',
      this.data.search.semanticWeight
    );
    this.data.search.semanticThreshold = envNumber(
      'KNOWLEDGE_SEMANTIC_THRESHOLD',
      this.data.search.semanticThreshold
    );
    this.data.linter.staleDays = envNumber(
      'KNOWLEDGE_STALE_DAYS',
      this.data.linter.staleDays
    );
    this.data.scheduler.intervalMs = envNumber(
      'KNOWLEDGE_SCHEDULER_INTERVAL',
      this.data.scheduler.intervalMs
    );
    this.data.scheduler.runOnStart = envBool(
      'KNOWLEDGE_SCHEDULER_RUN_ON_START',
      this.data.scheduler.runOnStart
    );
    this.data.ocrEnabled = envBool(
      'KNOWLEDGE_PDF_OCR',
      this.data.ocrEnabled ?? false
    );
  }

  get search(): KnowledgeSearchConfig {
    return { ...this.data.search };
  }

  get linter(): KnowledgeLinterConfig {
    return { ...this.data.linter };
  }

  get scheduler(): KnowledgeSchedulerConfig {
    return { ...this.data.scheduler };
  }

  get compiler(): KnowledgeCompilerConfig {
    return { ...this.data.compiler };
  }

  get vectorStore(): VectorStoreConfig | undefined {
    return this.data.vectorStore ? { ...this.data.vectorStore } : undefined;
  }

  get ocrEnabled(): boolean {
    return this.data.ocrEnabled ?? false;
  }

  /** 获取配置摘要（用于 CLI 回显） */
  summarize(): string {
    const s = this.data.search;
    const l = this.data.linter;
    const sc = this.data.scheduler;
    const c = this.data.compiler;
    const vs = this.data.vectorStore;
    return [
      `search.keywordWeight: ${s.keywordWeight}${envNumber('KNOWLEDGE_KEYWORD_WEIGHT', NaN) === s.keywordWeight ? ' (env)' : ''}`,
      `search.semanticWeight: ${s.semanticWeight}${envNumber('KNOWLEDGE_SEMANTIC_WEIGHT', NaN) === s.semanticWeight ? ' (env)' : ''}`,
      `search.semanticThreshold: ${s.semanticThreshold}`,
      `search.knowledgeDocBoost: ${s.knowledgeDocBoost}`,
      `linter.staleDays: ${l.staleDays}${envNumber('KNOWLEDGE_STALE_DAYS', NaN) === l.staleDays ? ' (env)' : ''}`,
      `linter.maxIssues: ${l.maxIssues}`,
      `scheduler.intervalMs: ${sc.intervalMs}`,
      `scheduler.runOnStart: ${sc.runOnStart}`,
      `compiler.minPagesPerFile: ${c.minPagesPerFile}`,
      `compiler.maxPagesPerFile: ${c.maxPagesPerFile}`,
      `compiler.qualityLintThreshold: ${c.qualityLintThreshold}`,
      `ocrEnabled: ${this.data.ocrEnabled ?? false}`,
      ...(vs
        ? [
            `vectorStore.type: ${vs.type}`,
            `vectorStore.topK: ${vs.topK}`,
            `vectorStore.minScore: ${vs.minScore}`,
          ]
        : []),
    ].join('\n');
  }

  /** 获取原始配置数据（深一层拷贝，避免调用方污染内部状态） */
  toJSON(): KnowledgeConfigData {
    const copy: KnowledgeConfigData = {
      ...this.data,
      search: { ...this.data.search },
      linter: { ...this.data.linter },
      scheduler: { ...this.data.scheduler },
      compiler: { ...this.data.compiler },
    };
    if (this.data.vectorStore) {
      copy.vectorStore = { ...this.data.vectorStore };
    }
    return copy;
  }

  /** 更新配置并持久化 */
  update(partial: Partial<KnowledgeConfigData>): KnowledgeConfigData {
    if (!partial || typeof partial !== 'object' || Array.isArray(partial)) {
      return this.toJSON();
    }
    const mergeSection = <T extends object>(base: T, patch: unknown): T =>
      patch && typeof patch === 'object' && !Array.isArray(patch)
        ? { ...base, ...(patch as Partial<T>) }
        : { ...base };
    const next: KnowledgeConfigData = {
      ...this.data,
      search: mergeSection(this.data.search, partial.search),
      linter: mergeSection(this.data.linter, partial.linter),
      scheduler: mergeSection(this.data.scheduler, partial.scheduler),
      compiler: mergeSection(this.data.compiler, partial.compiler),
    };
    const rawVectorStore = (partial as { vectorStore?: unknown }).vectorStore;
    if (rawVectorStore !== undefined) {
      if (rawVectorStore === null) {
        // 仅 null 视为显式清除
        next.vectorStore = undefined;
      } else if (
        rawVectorStore &&
        typeof rawVectorStore === 'object' &&
        !Array.isArray(rawVectorStore)
      ) {
        next.vectorStore = {
          ...(rawVectorStore as Partial<VectorStoreConfig>),
        } as VectorStoreConfig;
      }
      // issue #2523：false/0/'' 等其他非法类型忽略，保留当前有效配置
    }
    if (typeof partial.ocrEnabled === 'boolean') {
      next.ocrEnabled = partial.ocrEnabled;
    }
    this.data = KnowledgeConfig.sanitizeData(next, this.data);
    return this.toJSON();
  }

  /** 持久化配置到磁盘 */
  async save(): Promise<void> {
    const configPath = getConfigPath();
    await writeFileAtomic(configPath, JSON.stringify(this.data, null, 2));
    logger.info('知识库配置已保存', { path: configPath });
  }
}
