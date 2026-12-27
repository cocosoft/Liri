// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 知识库可观测性 — KnowledgeMonitor
 *
 * 轻量指标采集，写入 JSONL 文件，支持按时间/操作类型过滤。
 * 指标存储: ~/.pyapp/data/knowledge/metrics.jsonl
 * 数据保留: 30 天自动轮转
 */

import { appendFile, mkdir } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { resolveDataSubDir } from '@openliri/infra/environment';
import {
  KNOWLEDGE_METRICS_MAX_BYTES,
  KNOWLEDGE_METRICS_RETENTION_MS,
} from './defaults';
import { rotateJsonlFileIfNeeded } from './jsonlRotation';

const logger = getLogger('knowledge:monitor');

interface MetricEvent {
  ts: string;
  name: string;
  value: number;
  tags?: Record<string, string>;
}

export class KnowledgeMonitor {
  /** 指标文件路径（运行时解析，尊重数据目录 override） */
  private getMetricsPath(): string {
    return join(resolveDataSubDir(''), 'knowledge', 'metrics.jsonl');
  }

  /** 记录一个指标事件 */
  async record(
    name: string,
    value: number,
    tags?: Record<string, string>
  ): Promise<void> {
    try {
      await this.ensureDir();
      const metricsPath = this.getMetricsPath();
      await this.rotateIfNeeded(metricsPath);
      const safeValue =
        typeof value === 'number' && Number.isFinite(value) ? value : 0;
      const safeName = typeof name === 'string' ? name : String(name ?? '');
      const safeTags =
        tags && typeof tags === 'object' && !Array.isArray(tags)
          ? Object.fromEntries(
              Object.entries(tags).filter(([, v]) => typeof v === 'string')
            )
          : undefined;
      const event: MetricEvent = {
        ts: new Date().toISOString(),
        name: safeName,
        value: safeValue,
        ...(safeTags && Object.keys(safeTags).length > 0
          ? { tags: safeTags }
          : {}),
      };
      await appendFile(metricsPath, JSON.stringify(event) + '\n', 'utf-8');
    } catch (err) {
      logger.debug('指标记录失败', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** 计时并记录 */
  async time(
    name: string,
    fn: () => Promise<void>,
    tags?: Record<string, string>
  ): Promise<void> {
    const start = performance.now();
    try {
      await fn();
    } finally {
      await this.record(name, performance.now() - start, tags);
    }
  }

  /** 计时并返回结果 */
  async timeAndReturn<T>(
    name: string,
    fn: () => Promise<T>,
    tags?: Record<string, string>
  ): Promise<T> {
    const start = performance.now();
    try {
      const result = await fn();
      await this.record(name, performance.now() - start, tags);
      return result;
    } catch (err) {
      await this.record(name, performance.now() - start, {
        ...tags,
        error: '1',
      });
      throw err;
    }
  }

  private async ensureDir(): Promise<void> {
    const dir = join(resolveDataSubDir(''), 'knowledge');
    if (!existsSync(dir)) {
      await mkdir(dir, { recursive: true });
    }
  }

  /** 指标文件超过保留期或容量上限时轮转为 .1，避免无界增长 */
  private async rotateIfNeeded(metricsPath: string): Promise<void> {
    try {
      const reason = await rotateJsonlFileIfNeeded(metricsPath, {
        retentionMs: KNOWLEDGE_METRICS_RETENTION_MS,
        maxBytes: KNOWLEDGE_METRICS_MAX_BYTES,
      });
      if (reason) {
        logger.info('知识库指标文件已轮转', {
          metricsPath,
          rotatedPath: `${metricsPath}.1`,
          reason,
        });
      }
    } catch (err) {
      logger.debug('知识库指标文件轮转失败，继续追加', {
        metricsPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/** 默认全局单例 */
export const knowledgeMonitor = new KnowledgeMonitor();
