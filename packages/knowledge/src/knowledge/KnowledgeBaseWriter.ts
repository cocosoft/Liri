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
 * 知识库写入器
 *
 * 迁移自 memory/services/KnowledgeBaseWriter.ts。
 * 写入知识文件后广播 knowledge:changed 事件，触发索引联动。
 */

import { join } from 'path';
import { mkdir, readFile } from 'fs/promises';
import { writeFileAtomic } from '@openliri/infra/utils/atomicFileWrite';
import { existsSync } from 'fs';

import { Logger, getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { isPathWithin, resolveKnowledgeDir } from '@openliri/infra/environment';
import { sanitizeFileName as sanitizeFileNameBase } from '@openliri/service/services/file/fileNaming';
import type { EventBus } from '@openliri/kernel';
import { KnowledgeDedupStrategy } from './KnowledgeDedupStrategy';
import { parseKnowledgeFrontmatter, yamlQuote } from './frontmatter';
import { load } from 'js-yaml';

export interface KnowledgeBaseEntry {
  title: string;
  content: string;
  category: string;
  tags: string[];
  source: string;
}

export interface WriteResult {
  success: boolean;
  filePath: string;
  action: 'created' | 'updated' | 'skipped';
  error?: string;
}

export class KnowledgeBaseWriter {
  private baseDir: string;
  private logger: Logger;
  private eventBus?: EventBus;
  private dedup?: KnowledgeDedupStrategy;
  /** 默认去重索引是否已按当前 baseDir 懒加载 */
  private dedupIndexLoaded = false;
  /** 自定义 dedup 由调用方负责加载索引，Writer 不覆盖 */
  private autoLoadDedupIndex = true;
  /** 每个文档保留的最大快照数 */
  private maxSnapshots: number;

  constructor(
    baseDir?: string,
    eventBus?: EventBus,
    maxSnapshots: number = 10
  ) {
    this.baseDir = baseDir || resolveKnowledgeDir();
    this.logger = getLogger('knowledge:writer');
    this.eventBus = eventBus;
    const rawMax = Number(maxSnapshots);
    this.maxSnapshots = Number.isFinite(rawMax)
      ? Math.max(0, Math.floor(rawMax))
      : 10;
    // 默认接入精确内容去重（K17 回潮项：之前仅作为可选策略从未被调用）
    this.dedup = new KnowledgeDedupStrategy(this.baseDir);
  }

  /** 设置去重策略（可选） */
  setDedup(dedup: KnowledgeDedupStrategy): void {
    this.dedup = dedup;
    this.autoLoadDedupIndex = false;
    this.dedupIndexLoaded = false;
  }

  /** 懒加载 baseDir 顶层文档到去重索引（排除状态/快照文件） */
  private async ensureDedupIndexLoaded(): Promise<void> {
    if (!this.dedup || !this.autoLoadDedupIndex || this.dedupIndexLoaded) {
      return;
    }
    try {
      const { readdir } = await import('fs/promises');
      const entries = await readdir(this.baseDir, { withFileTypes: true });
      const docs = entries
        .filter((e) => e.isFile() && e.name.endsWith('.md'))
        .map((e) => ({
          title: e.name.replace(/\.md$/i, ''),
          filePath: e.name,
        }));
      await this.dedup.loadIndex(docs);
    } catch (err) {
      this.logger.warning('加载去重索引失败，跳过本次去重', {
        baseDir: this.baseDir,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    this.dedupIndexLoaded = true;
  }

  /**
   * 目标文档路径（与 writeEntry 同一规范化口径）。
   * 供覆盖判断等调用方复用，避免各自清洗文件名导致审批判断与真实写入不一致。
   */
  resolveEntryPath(title: string): string {
    const safeTitle = typeof title === 'string' ? title : '';
    return join(this.baseDir, `${this.sanitizeFileName(safeTitle)}.md`);
  }

  async writeEntry(entry: KnowledgeBaseEntry): Promise<WriteResult> {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof entry.title !== 'string' ||
      typeof entry.content !== 'string'
    ) {
      return {
        success: false,
        filePath: '',
        action: 'skipped',
        error: 'invalid entry: title and content must be strings',
      };
    }
    const fileName = this.sanitizeFileName(entry.title) + '.md';
    const filePath = this.resolveEntryPath(entry.title);
    const tags = Array.isArray(entry.tags)
      ? entry.tags.filter((t): t is string => typeof t === 'string')
      : [];
    const category = typeof entry.category === 'string' ? entry.category : '';
    const source = typeof entry.source === 'string' ? entry.source : '';

    try {
      await this.ensureDir();

      const exists = existsSync(filePath);
      const nowIso = new Date().toISOString();
      let existing: string | null = null;
      let createdAt = nowIso;
      if (exists) {
        existing = await readFile(filePath, 'utf-8');
        const parsedCreatedAt =
          parseKnowledgeFrontmatter(existing).frontmatter.createdAt;
        if (parsedCreatedAt) createdAt = parsedCreatedAt;
      }
      const frontmatter = this.buildFrontmatter({
        title: entry.title,
        tags,
        category,
        createdAt,
        updatedAt: nowIso,
        source,
      });

      const fullContent = `${frontmatter}\n\n${entry.content}\n`;
      let action: WriteResult['action'] = 'skipped';

      // 去重检查：写入新文件时检测是否与已有文档重复
      if (!exists && this.dedup) {
        await this.ensureDedupIndexLoaded();
        const dedupResult = await this.dedup.check(entry.title, entry.content);
        if (dedupResult.isDuplicate) {
          return {
            success: false,
            filePath,
            action: 'skipped',
            error: `内容与已有文档 "${dedupResult.existingTitle}" 重复 (相似度: ${(dedupResult.similarity * 100).toFixed(0)}%)`,
          };
        }
      }

      if (exists && existing !== null) {
        const existingContent = this.stripFrontmatter(existing);
        const existingFm = parseKnowledgeFrontmatter(existing).frontmatter;
        const existingTags = parseFrontmatterTags(existing);
        const tagsEqual =
          existingTags.length === tags.length &&
          existingTags.every((t, i) => t === tags[i]);
        const metadataEqual =
          (existingFm.title ?? '') === entry.title &&
          (existingFm.category ?? '') === category &&
          (existingFm.source ?? '') === source &&
          tagsEqual;

        // P5（2026-09-01）：内容归一化比较——模型常对同一文档做"格式微调"
        // （正文开头加 "# {title}" 标题、增删空行/空格）触发 updated 反复覆盖
        // 文件（实测 25-30 轮 skipped↔updated 交替）。剥离同名标题前缀 + 去空白后
        // 实质相同 → 视为 skipped（不覆盖），防文件被格式微调污染。
        if (
          metadataEqual &&
          normalizeForCompare(existingContent, entry.title) ===
            normalizeForCompare(entry.content, entry.title)
        ) {
          return { success: true, filePath, action: 'skipped' };
        }

        // 更新前创建快照
        await this.createSnapshot(fileName, existing);

        await writeFileAtomic(filePath, fullContent);
        action = 'updated';
      } else {
        await writeFileAtomic(filePath, fullContent);
        action = 'created';
      }

      // 注册最新内容到去重索引（更新时先移除旧 hash）
      this.dedup?.remove(fileName);
      this.dedup?.register(entry.title, fileName, fullContent);

      // 广播知识变更事件，触发索引联动
      this.eventBus?.publish('knowledge:changed', {
        action,
        filePath,
      });

      return { success: true, filePath, action };
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      await handleError(error, {
        module: 'knowledge:writer',
        action: 'write_entry',
        context: { filePath },
      });
      return {
        success: false,
        filePath,
        action: 'skipped',
        error: errMsg,
      };
    }
  }

  /**
   * 获取文档的快照目录路径
   */
  getSnapshotDir(title: string): string {
    const safeTitle = typeof title === 'string' ? title : '';
    const fileName = this.sanitizeFileName(safeTitle);
    return join(this.baseDir, '.knowledge-snapshots', fileName);
  }

  /**
   * 列出文档的所有快照文件
   */
  async listSnapshots(title: string): Promise<string[]> {
    if (typeof title !== 'string') return [];
    const snapDir = this.getSnapshotDir(title);
    if (!existsSync(snapDir)) return [];
    try {
      const { readdir } = await import('fs/promises');
      const entries = await readdir(snapDir);
      return entries
        .filter((e) => e.startsWith('snapshot_') && e.endsWith('.md'))
        .sort()
        .reverse(); // 最新在前
    } catch (err) {
      this.logger.warning('快照列表读取失败，返回空列表', {
        title,
        error: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
  }

  /**
   * 从快照恢复文档，返回恢复后的内容（失败返回 null）
   */
  async restoreSnapshot(
    title: string,
    snapshotFileName: string
  ): Promise<string | null> {
    if (typeof title !== 'string') {
      this.logger.warning('文档标题非法，拒绝恢复', { title });
      return null;
    }
    // 快照名只允许 listSnapshots 产出的单段安全文件名，禁止 ../ 或分隔符
    if (!/^snapshot_[A-Za-z0-9._-]+\.md$/.test(snapshotFileName)) {
      this.logger.warning('快照名非法，拒绝恢复', {
        title,
        snapshotFileName,
      });
      return null;
    }
    const snapDir = this.getSnapshotDir(title);
    const snapPath = join(snapDir, snapshotFileName);
    if (!isPathWithin(snapDir, snapPath)) {
      this.logger.warning('快照路径越界，拒绝恢复', {
        title,
        snapshotFileName,
      });
      return null;
    }
    if (!existsSync(snapPath)) return null;

    try {
      const content = await readFile(snapPath, 'utf-8');
      const fileName = this.sanitizeFileName(title) + '.md';
      const filePath = join(this.baseDir, fileName);

      const existedBefore = existsSync(filePath);
      // 恢复前也创建当前版本的快照
      if (existedBefore) {
        const current = await readFile(filePath, 'utf-8');
        await this.createSnapshot(fileName, current);
      }

      await writeFileAtomic(filePath, content);
      this.dedup?.remove(fileName);
      this.dedup?.register(title, fileName, content);

      this.eventBus?.publish('knowledge:changed', {
        action: existedBefore ? 'updated' : 'created',
        filePath,
      });

      return content;
    } catch (err) {
      this.logger.warning('快照恢复失败', {
        title,
        snapshotFileName,
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  /**
   * 创建文档快照
   */
  private async createSnapshot(
    fileName: string,
    content: string
  ): Promise<void> {
    const docName = fileName.replace(/\.md$/i, '');
    const snapDir = join(this.baseDir, '.knowledge-snapshots', docName);

    if (!existsSync(snapDir)) {
      await mkdir(snapDir, { recursive: true });
    }

    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const { readdir, unlink } = await import('fs/promises');
    const stampPrefix = `snapshot_${timestamp}`;
    const existingForStamp = (await readdir(snapDir)).filter(
      (e) => e.startsWith(stampPrefix) && e.endsWith('.md')
    );
    let snapFile = join(snapDir, `${stampPrefix}.md`);
    if (existingForStamp.length > 0) {
      let maxSuffix = 0;
      const suffixPrefix = `${stampPrefix}_`;
      for (const entry of existingForStamp) {
        if (!entry.startsWith(suffixPrefix)) continue;
        const suffixNum = Number(entry.slice(suffixPrefix.length, -3));
        if (Number.isInteger(suffixNum) && suffixNum > maxSuffix) {
          maxSuffix = suffixNum;
        }
      }
      snapFile = join(
        snapDir,
        `${suffixPrefix}${String(maxSuffix + 1).padStart(6, '0')}.md`
      );
    }
    await writeFileAtomic(snapFile, content);

    // 清理超出上限的旧快照
    try {
      const entries = (await readdir(snapDir))
        .filter((e) => e.startsWith('snapshot_') && e.endsWith('.md'))
        .sort(); // 最旧的在前
      while (
        this.maxSnapshots >= 0 &&
        entries.length > this.maxSnapshots &&
        entries.length > 0
      ) {
        const oldest = entries.shift();
        if (!oldest) break;
        await unlink(join(snapDir, oldest));
      }
    } catch (err) {
      // 清理失败不影响主流程，但需留痕便于排查快照堆积
      this.logger.warning('旧快照清理失败', {
        snapDir,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async ensureDir(): Promise<void> {
    if (!existsSync(this.baseDir)) {
      await mkdir(this.baseDir, { recursive: true });
    }
  }

  private sanitizeFileName(name: string): string {
    // 委托统一入口处理非法字符（含全角符号），保留额外的空格→下划线和长度截断
    return (
      sanitizeFileNameBase(name).replace(/\s+/g, '_').slice(0, 100) ||
      '未命名文档'
    );
  }

  private buildFrontmatter(metadata: Record<string, unknown>): string {
    const lines = ['---'];
    for (const [key, value] of Object.entries(metadata)) {
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        lines.push(`${key}: [${value.map((v) => yamlQuote(v)).join(', ')}]`);
      } else if (typeof value === 'string') {
        lines.push(`${key}: ${yamlQuote(value)}`);
      } else {
        lines.push(`${key}: ${value}`);
      }
    }
    lines.push('---');
    return lines.join('\n');
  }

  private stripFrontmatter(content: string): string {
    const match = content.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
    if (match) {
      return content.slice(match[0].length).trim();
    }
    return content.trim();
  }
}

/**
 * 从已有 frontmatter 结构化读取 tags（issue #2536）：YAML 数组逐项保真，
 * 兼容旧格式逗号分隔字符串，避免含逗号 tag 被拼/拆失真。
 */
function parseFrontmatterTags(content: string): string[] {
  const normalized = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---(?:\n|$)/);
  if (!match) return [];
  try {
    const parsed = load(match[1] ?? '') as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return [];
    }
    const rawTags = (parsed as Record<string, unknown>).tags;
    if (Array.isArray(rawTags)) {
      return rawTags.map((tag) => String(tag));
    }
    if (typeof rawTags === 'string') {
      return rawTags
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);
    }
  } catch {
    // @ignore-catch — 非法 YAML 按无 tags 处理
  }
  return [];
}

/**
 * 内容归一化（2026-09-01 P5）：用于去重比较。
 * 剥离与标题同名的首行 Markdown 标题（模型微调时常见：正文开头加 "# {title}"），
 * 再去除全部空白——格式微调后实质相同的文档判定为重复（skipped 不覆盖）。
 */
function normalizeForCompare(content: string, title: string): string {
  let text = content.trim();
  const lines = text.split(/\r?\n/);
  if (lines.length > 1 && lines[0]) {
    const firstLineTitle = lines[0].trim().replace(/^#+\s*/, '');
    if (firstLineTitle && firstLineTitle === title.trim()) {
      text = lines.slice(1).join('\n').trim();
    }
  }
  return text.replace(/\s+/g, '');
}

export function createKnowledgeBaseWriter(
  baseDir?: string,
  eventBus?: EventBus
): KnowledgeBaseWriter {
  return new KnowledgeBaseWriter(baseDir, eventBus);
}
