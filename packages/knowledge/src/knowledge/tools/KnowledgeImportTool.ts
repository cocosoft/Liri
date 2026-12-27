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
 * KnowledgeImportTool — 批量导入知识库文档
 *
 * 支持 Markdown 目录和 JSON 文件两种格式。
 * 导入后通过 EventBus 触发索引更新。
 */
import {
  Tool,
  ToolParam,
  ToolInfo,
} from '@openliri/infra/utils/toolContract/Tool';
import {
  ToolResult,
  ToolExecutionStatus,
} from '@openliri/infra/utils/toolContract/ToolResult';
import { ToolUseContext } from '@openliri/infra/utils/toolContract/ToolUseContext';
import { KnowledgeBaseWriter } from '../KnowledgeBaseWriter';
import { readdir, readFile } from 'fs/promises';
import { join, relative, resolve } from 'path';
import { existsSync, statSync } from 'fs';
import {
  isPathWithin,
  resolveOutputDir,
  resolvePyappHome,
  resolveProjectRoot,
  resolveTempDir,
} from '@openliri/infra/environment';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { globalEventBus } from '@openliri/kernel';
import {
  getActiveTaskId,
  isToolCallApproved,
} from '@openliri/infra/permission';
import { writeAuditLog } from '../KnowledgeAuditLogger';
import { parseKnowledgeFrontmatter, parseTags } from '../frontmatter';

const logger = getLogger('knowledge:tools:knowledgeImportTool');

export class KnowledgeImportTool implements Tool {
  public name: string = 'knowledge_import';
  /** 2026-12-13：批量写本地知识库 ⇒ 仍询问 */
  public riskClass = 'write' as const;
  /** U-03（2026-12-13）：出参结构 —— `data` = `{ imported, skipped, total }` */
  public outputJsonSchema: Record<string, unknown> = {
    type: 'object',
    properties: {
      data: {
        type: 'object',
        description: '导入结果计数：成功导入 / 跳过（已存在或解析失败）/ 总数',
      },
      error: { type: 'string', description: '失败原因（成功时为空）' },
    },
    required: ['data'],
  };
  public description: string =
    'Import knowledge base documents from a directory (Markdown files) or a JSON export file.';
  public params: ToolParam[] = [
    {
      name: 'source',
      type: 'string',
      description:
        'Source path — a directory containing .md files, or a .json export file.',
      required: true,
    },
    {
      name: 'format',
      type: 'string',
      description:
        "Import format. Auto-detected if omitted: 'markdown' for directory of .md files, 'json' for JSON array file.",
      required: false,
    },
  ];
  // 注意：alias 不得与其他工具 name/alias 重复（原 'knowledge_restore' 与恢复工具冲突，已移除）
  public aliases: string[] = ['kb_import', 'kb_import_batch'];
  public searchTips: string[] = [
    'knowledge',
    'import',
    'restore',
    'load',
    'batch',
  ];
  public isEnabled: () => boolean = () => true;
  public isReadOnly: () => boolean = () => false;
  public isDestructive: () => boolean = () => false;
  public isConcurrencySafe: () => boolean = () => false;

  private writer: KnowledgeBaseWriter;

  constructor() {
    this.writer = new KnowledgeBaseWriter(undefined, globalEventBus);
  }

  async execute(
    input: Record<string, unknown>,
    context: ToolUseContext
  ): Promise<ToolResult> {
    const startTime = Date.now();
    const source = (
      typeof input.source === 'string'
        ? input.source
        : input.source == null
          ? ''
          : String(input.source)
    ).trim();
    const rawFormat = input.format;
    const format = (
      typeof rawFormat === 'string'
        ? rawFormat
        : rawFormat == null
          ? ''
          : String(rawFormat)
    ).toLowerCase();

    if (format && format !== 'markdown' && format !== 'json') {
      return {
        status: ToolExecutionStatus.FAILURE,
        error: `format 必须为 "markdown" 或 "json"：${input.format ?? ''}`,
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: '',
        metadata: {},
        executionId: `knowledge_import_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    }

    if (!source) {
      return {
        status: ToolExecutionStatus.FAILURE,
        error: 'source path is required',
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: '',
        metadata: {},
        executionId: `knowledge_import_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    }

    try {
      const sourcePath = resolve(source);
      const allowedRoots = [
        resolvePyappHome(),
        resolveProjectRoot(),
        resolveOutputDir(),
        resolveTempDir(),
      ];
      if (!allowedRoots.some((root) => isPathWithin(root, sourcePath))) {
        return {
          status: ToolExecutionStatus.FAILURE,
          error: `source 必须在授权目录内（应用数据/项目/输出/临时目录）：${source}`,
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: '',
          metadata: { source },
          executionId: `knowledge_import_${Date.now()}`,
          toolName: this.name,
          timestamp: Date.now(),
        };
      }

      if (!existsSync(sourcePath)) {
        return {
          status: ToolExecutionStatus.FAILURE,
          error: `Source path "${source}" does not exist.`,
          executionTime: Date.now() - startTime,
          output: '',
          errorOutput: '',
          metadata: {},
          executionId: `knowledge_import_${Date.now()}`,
          toolName: this.name,
          timestamp: Date.now(),
        };
      }

      // 自动检测格式
      const detectedFormat =
        format ||
        (sourcePath.toLowerCase().endsWith('.json') ? 'json' : 'markdown');

      // ── 审批检查：批量导入（目录模式）需要确认 ──
      if (detectedFormat === 'markdown') {
        const stats = statSync(sourcePath);
        if (stats.isDirectory()) {
          const approved = context.sessionId
            ? isToolCallApproved(
                context.sessionId,
                this.name,
                input,
                undefined,
                getActiveTaskId(context.sessionId)
              )
            : false;
          if (!approved) {
            return {
              status: ToolExecutionStatus.REQUIRES_APPROVAL,
              requireApproval: true,
              approvalReason: `将从目录「${source}」批量导入知识文档`,
              executionTime: Date.now() - startTime,
              output: `⚠ 将从目录「${source}」批量导入文档，需要审批确认。`,
              errorOutput: '',
              metadata: { source, format: detectedFormat },
              executionId: `knowledge_import_${Date.now()}`,
              toolName: this.name,
              timestamp: Date.now(),
              content: `知识批量导入等待审批：${source}`,
            };
          }
        }
      }

      if (detectedFormat === 'json') {
        return await this.importJson(sourcePath, startTime);
      } else {
        return await this.importMarkdownDir(sourcePath, startTime);
      }
    } catch (error) {
      await handleError(error, {
        module: 'knowledge:tool',
        action: 'import',
        context: { source, format },
      });
      return {
        status: ToolExecutionStatus.FAILURE,
        error: error instanceof Error ? error.message : String(error),
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: error instanceof Error ? error.stack || '' : String(error),
        metadata: {},
        executionId: `knowledge_import_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    }
  }

  /**
   * 从 JSON 文件导入
   */
  private async importJson(
    source: string,
    startTime: number
  ): Promise<ToolResult> {
    const raw = await readFile(source, 'utf-8');
    const docs: unknown[] = JSON.parse(raw);

    if (!Array.isArray(docs)) {
      return {
        status: ToolExecutionStatus.FAILURE,
        error: 'JSON file must contain an array of documents.',
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: '',
        metadata: {},
        executionId: `knowledge_import_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    }

    let imported = 0;
    let skipped = 0;

    for (const candidate of docs) {
      if (
        !candidate ||
        typeof candidate !== 'object' ||
        typeof (candidate as Record<string, unknown>).title !== 'string' ||
        typeof (candidate as Record<string, unknown>).content !== 'string'
      ) {
        skipped++;
        continue;
      }
      const doc = candidate as {
        title: string;
        content: string;
        category?: string;
        tags?: string[];
        source?: string;
      };
      if (doc.title.trim().length === 0 || doc.content.trim().length === 0) {
        skipped++;
        continue;
      }
      const rawFields = doc as {
        category?: unknown;
        tags?: unknown;
        source?: unknown;
      };
      const tags = Array.isArray(rawFields.tags)
        ? rawFields.tags
            .filter((t): t is string => typeof t === 'string')
            .map((t) => t.trim())
            .filter(Boolean)
        : [];
      const category =
        typeof rawFields.category === 'string' && rawFields.category.trim()
          ? rawFields.category
          : '知识库';
      const source =
        typeof rawFields.source === 'string' && rawFields.source.trim()
          ? rawFields.source
          : 'import';
      const writeResult = await this.writer.writeEntry({
        title: doc.title,
        content: doc.content,
        category,
        tags,
        source,
      });
      if (writeResult.success && writeResult.action !== 'skipped') {
        imported++;
        await writeAuditLog({
          timestamp: Date.now(),
          action: writeResult.action === 'updated' ? 'update' : 'create',
          target: { title: doc.title, filePath: writeResult.filePath },
          result: 'success',
        });
      } else {
        skipped++;
        logger.warn('JSON 导入单篇写入失败/跳过', {
          title: doc.title,
          action: writeResult.action,
          error: writeResult.error,
        });
        await writeAuditLog({
          timestamp: Date.now(),
          action: writeResult.action === 'updated' ? 'update' : 'create',
          target: { title: doc.title, filePath: writeResult.filePath },
          result: 'failure',
          reason: writeResult.error,
        });
      }
    }

    logger.info('JSON 知识库导入完成', { imported, skipped, source });

    return {
      status: ToolExecutionStatus.SUCCESS,
      data: { imported, skipped, total: docs.length },
      output: JSON.stringify({ imported, skipped, total: docs.length }),
      executionTime: Date.now() - startTime,
      error: '',
      errorOutput: '',
      metadata: { imported, skipped },
      executionId: `knowledge_import_${Date.now()}`,
      toolName: this.name,
      timestamp: Date.now(),
      content: `已从 JSON 导入 ${imported} 篇知识文档（${skipped} 篇跳过）`,
    };
  }

  /**
   * 递归收集目录下所有 Markdown 文件（.md/.markdown，大小写不敏感）
   */
  private async collectMarkdownFiles(source: string): Promise<string[]> {
    const files: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (
            entry.name.startsWith('.') ||
            entry.name.toLowerCase() === 'node_modules' ||
            entry.name.toLowerCase() === 'raw'
          )
            continue;
          await walk(join(dir, entry.name));
        } else if (entry.isFile()) {
          const lower = entry.name.toLowerCase();
          if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
            files.push(join(dir, entry.name));
          }
        }
      }
    };
    await walk(source);
    return files.sort();
  }

  /**
   * 从 Markdown 目录批量导入
   */
  private async importMarkdownDir(
    source: string,
    startTime: number
  ): Promise<ToolResult> {
    const mdFiles = await this.collectMarkdownFiles(source);

    if (mdFiles.length === 0) {
      return {
        status: ToolExecutionStatus.FAILURE,
        error: `No .md files found in "${source}".`,
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: '',
        metadata: {},
        executionId: `knowledge_import_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    }

    let imported = 0;
    let skipped = 0;

    for (const filePath of mdFiles) {
      const rel = relative(source, filePath).replace(/\\/g, '/');
      try {
        const raw = await readFile(filePath, 'utf-8');
        const baseName = filePath.split(/[\\/]/).pop() ?? '';
        const stem = baseName.replace(/\.(md|markdown)$/i, '');

        // 解析 frontmatter（统一 YAML 解析入口）
        const { frontmatter, body } = parseKnowledgeFrontmatter(raw);
        let title = frontmatter.title || stem;
        const category = frontmatter.category || '知识库';
        const tags = frontmatter.tags ? parseTags(frontmatter.tags) : [];
        const content = body.trim();

        if (!title || title === stem) {
          // 无 frontmatter 标题时，用 h1 或文件名
          const h1Match = content.match(/^#\s+(.+)$/m);
          if (h1Match) title = h1Match[1].trim();
        }

        const writeResult = await this.writer.writeEntry({
          title,
          content,
          category,
          tags,
          source: frontmatter.source || 'import',
        });
        if (writeResult.success && writeResult.action !== 'skipped') {
          imported++;
          await writeAuditLog({
            timestamp: Date.now(),
            action: writeResult.action === 'updated' ? 'update' : 'create',
            target: { title, filePath: writeResult.filePath },
            result: 'success',
          });
        } else {
          skipped++;
          logger.warn('Markdown 导入单篇写入失败/跳过', {
            file: rel,
            title,
            action: writeResult.action,
            error: writeResult.error,
          });
          await writeAuditLog({
            timestamp: Date.now(),
            action: writeResult.action === 'updated' ? 'update' : 'create',
            target: { title, filePath: writeResult.filePath },
            result: 'failure',
            reason: writeResult.error,
          });
        }
      } catch (err) {
        skipped++;
        logger.warn('Markdown 导入单篇读取/解析失败，跳过', {
          file: rel,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    logger.info('Markdown 知识库导入完成', { imported, skipped, source });

    return {
      status: ToolExecutionStatus.SUCCESS,
      data: { imported, skipped, total: mdFiles.length },
      output: JSON.stringify({ imported, skipped, total: mdFiles.length }),
      executionTime: Date.now() - startTime,
      error: '',
      errorOutput: '',
      metadata: { imported, skipped },
      executionId: `knowledge_import_${Date.now()}`,
      toolName: this.name,
      timestamp: Date.now(),
      content: `已从 ${source} 导入 ${imported} 篇知识文档（${skipped} 篇跳过）`,
    };
  }

  getInfo(): ToolInfo {
    return {
      name: this.name,
      description: this.description,
      params: this.params,
      aliases: this.aliases,
      searchTips: this.searchTips,
      enabled: this.isEnabled(),
      readOnly: this.isReadOnly(),
      destructive: this.isDestructive(),
      concurrencySafe: this.isConcurrencySafe(),
      // U-03（2026-10-19）：显式效果声明 —— 导入写入本地知识库 ⇒ 非幂等、副作用限本机
      idempotent: false,
      sideEffect: 'local',
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'block',
    };
  }
}

export function createKnowledgeImportTool(): Tool {
  return new KnowledgeImportTool();
}
