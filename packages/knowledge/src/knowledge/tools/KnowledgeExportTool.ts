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
 * KnowledgeExportTool — 导出知识库文档
 *
 * 支持 Markdown（保持原样 + frontmatter）和 JSON（结构化数组）两种格式。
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
import { knowledgeDocsProvider } from '@openliri/docs/FileDocsProvider';
import { writeFile, mkdir } from 'fs/promises';
import { join, resolve } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import {
  isPathWithin,
  resolveOutputDir,
  resolvePyappHome,
} from '@openliri/infra/environment';
import { sanitizeFileName } from '@openliri/service/services/file/fileNaming';
import { writeAuditLog } from '../KnowledgeAuditLogger';
import { parseKnowledgeFrontmatter, yamlQuote } from '../frontmatter';

const logger = getLogger('knowledge:tools:knowledgeExportTool');

export class KnowledgeExportTool implements Tool {
  public name: string = 'knowledge_export';
  /** 2026-12-13：把知识库导出到磁盘 ⇒ 写产物，仍询问 */
  public riskClass = 'write' as const;
  /** U-03（2026-12-13）：出参结构 —— `data` = `{ exported, targetDir, format }` */
  public outputJsonSchema: Record<string, unknown> = {
    type: 'object',
    properties: {
      data: {
        type: 'object',
        properties: {
          exported: { type: 'number', description: '导出篇数' },
          targetDir: { type: 'string', description: '实际写入目录' },
          format: {
            type: 'string',
            description: '导出格式（markdown / json）',
          },
        },
        required: ['exported', 'targetDir', 'format'],
      },
      error: { type: 'string', description: '失败原因（成功时为空）' },
    },
    required: ['data'],
  };
  public description: string =
    'Export all knowledge base documents to a directory. Supports Markdown (with frontmatter metadata) and JSON (structured array) formats.';
  public params: ToolParam[] = [
    {
      name: 'format',
      type: 'string',
      description:
        "Export format: 'markdown' (one .md per doc) or 'json' (single JSON array)",
      required: true,
    },
    {
      name: 'targetDir',
      type: 'string',
      description:
        'Target directory path for exported files. Must be inside ~/.pyapp/exports/ or the managed output directory. Defaults to ~/.pyapp/exports/knowledge/.',
      required: false,
    },
    {
      name: 'base',
      type: 'string',
      description:
        "Optional knowledge base name filter. '根目录' exports only root-level documents. Omit to export all.",
      required: false,
    },
    {
      name: 'tags',
      type: 'array',
      items: { type: 'string', description: 'Tag name' },
      description:
        'Optional tag names filter (case-insensitive, any match). Also accepts a comma-separated string.',
      required: false,
    },
  ];
  public aliases: string[] = ['knowledge_backup', 'kb_export'];
  public searchTips: string[] = ['knowledge', 'export', 'backup', 'save'];
  public isEnabled: () => boolean = () => true;
  public isReadOnly: () => boolean = () => false;
  public isDestructive: () => boolean = () => false;
  public isConcurrencySafe: () => boolean = () => false;

  async execute(
    input: Record<string, unknown>,
    _context: ToolUseContext
  ): Promise<ToolResult> {
    const startTime = Date.now();
    const rawFormat = input.format;
    const format = (
      typeof rawFormat === 'string'
        ? rawFormat
        : rawFormat == null
          ? ''
          : String(rawFormat)
    ).toLowerCase();
    const rawTargetDir =
      typeof input.targetDir === 'string'
        ? input.targetDir
        : input.targetDir == null
          ? join(resolvePyappHome(), 'exports', 'knowledge')
          : String(input.targetDir);
    const targetDir = resolve(rawTargetDir);

    if (format !== 'markdown' && format !== 'json') {
      return {
        status: ToolExecutionStatus.FAILURE,
        error: 'format must be "markdown" or "json"',
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: '',
        metadata: {},
        executionId: `knowledge_export_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    }

    const allowedRoots = [
      join(resolvePyappHome(), 'exports'),
      resolveOutputDir(),
    ];
    if (!allowedRoots.some((root) => isPathWithin(root, targetDir))) {
      return {
        status: ToolExecutionStatus.FAILURE,
        error: `targetDir 必须在允许导出目录内（exports/ 或 output/）：${rawTargetDir}`,
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: '',
        metadata: { targetDir },
        executionId: `knowledge_export_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    }

    try {
      await mkdir(targetDir, { recursive: true });
      const baseFilter =
        typeof input.base === 'string' ? input.base.trim() : '';
      const rawTags = input.tags;
      const filterTags = (
        Array.isArray(rawTags)
          ? rawTags.filter((t): t is string => typeof t === 'string')
          : typeof rawTags === 'string'
            ? rawTags.split(',')
            : []
      )
        .map((t) => t.trim())
        .filter(Boolean);
      const lowerTags = new Set(filterTags.map((t) => t.toLowerCase()));
      const docs = (await knowledgeDocsProvider.buildIndex()).filter((d) => {
        if (baseFilter) {
          const p = (d.relativePath || '').replace(/\\/g, '/');
          if (baseFilter === '根目录') {
            if (p.includes('/')) return false;
          } else if (p !== baseFilter && !p.startsWith(`${baseFilter}/`)) {
            return false;
          }
        }
        if (lowerTags.size > 0) {
          const docTags = (d.tags ?? []).map((t) => t.toLowerCase());
          if (!docTags.some((t) => lowerTags.has(t))) return false;
        }
        return true;
      });

      if (docs.length === 0) {
        await writeAuditLog({
          timestamp: Date.now(),
          action: 'export',
          target: { title: 'knowledge-export', filePath: targetDir },
          result: 'success',
          reason: 'exported 0 documents',
        });
        return {
          status: ToolExecutionStatus.SUCCESS,
          output: 'No documents to export.',
          executionTime: Date.now() - startTime,
          error: '',
          errorOutput: '',
          metadata: { exported: 0 },
          data: { exported: 0, targetDir, format },
          executionId: `knowledge_export_${Date.now()}`,
          toolName: this.name,
          timestamp: Date.now(),
          content: '知识库为空，无文档可导出。',
        };
      }

      if (format === 'json') {
        const exportData = docs.map((d) => ({
          relativePath: d.relativePath,
          title: d.title,
          content: d.content,
          category: d.category,
          tags: d.tags ?? [],
          source:
            parseKnowledgeFrontmatter(d.content).frontmatter.source ?? 'manual',
        }));
        const jsonPath = join(targetDir, 'knowledge-export.json');
        await writeFile(jsonPath, JSON.stringify(exportData, null, 2), 'utf-8');
        logger.info('知识库已导出为 JSON', {
          path: jsonPath,
          count: docs.length,
        });
      } else {
        const usedStems = new Set<string>();
        for (const doc of docs) {
          const baseStem =
            sanitizeFileName(doc.title).slice(0, 100) || 'untitled';
          let safeName = baseStem;
          let suffix = 2;
          while (usedStems.has(safeName.toLowerCase())) {
            safeName = `${baseStem}_${suffix++}`;
          }
          usedStems.add(safeName.toLowerCase());
          const filePath = join(targetDir, `${safeName}.md`);
          const source =
            parseKnowledgeFrontmatter(doc.content).frontmatter.source ??
            'manual';
          const tags = doc.tags ?? [];
          const frontmatter = [
            '---',
            `title: ${yamlQuote(doc.title)}`,
            `category: ${yamlQuote(doc.category)}`,
            `source: ${yamlQuote(source)}`,
            ...(tags.length > 0
              ? [`tags: [${tags.map(yamlQuote).join(', ')}]`]
              : []),
            ...(doc.relativePath
              ? [`relativePath: ${yamlQuote(doc.relativePath)}`]
              : []),
            '---',
          ].join('\n');
          await writeFile(
            filePath,
            `${frontmatter}\n\n${doc.content}\n`,
            'utf-8'
          );
        }
        logger.info('知识库已导出为 Markdown', {
          dir: targetDir,
          count: docs.length,
        });
      }

      await writeAuditLog({
        timestamp: Date.now(),
        action: 'export',
        target: { title: 'knowledge-export', filePath: targetDir },
        result: 'success',
        reason: `format=${format}, count=${docs.length}`,
      });

      return {
        status: ToolExecutionStatus.SUCCESS,
        data: { exported: docs.length, targetDir, format },
        output: JSON.stringify({ exported: docs.length, targetDir, format }),
        executionTime: Date.now() - startTime,
        error: '',
        errorOutput: '',
        metadata: { exported: docs.length, targetDir, format },
        executionId: `knowledge_export_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
        content: `已导出 ${docs.length} 篇知识文档到 ${targetDir}（${format} 格式）`,
      };
    } catch (error) {
      await handleError(error, {
        module: 'knowledge:tool',
        action: 'export',
        context: { format, targetDir },
      });
      return {
        status: ToolExecutionStatus.FAILURE,
        error: error instanceof Error ? error.message : String(error),
        executionTime: Date.now() - startTime,
        output: '',
        errorOutput: error instanceof Error ? error.stack || '' : String(error),
        metadata: {},
        executionId: `knowledge_export_${Date.now()}`,
        toolName: this.name,
        timestamp: Date.now(),
      };
    }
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
      // U-03（2026-10-19）：显式效果声明 —— 导出会写本地文件 ⇒ 非幂等、副作用限本机
      idempotent: false,
      sideEffect: 'local',
      deferred: false,
      alwaysLoad: false,
      interruptBehavior: 'block',
    };
  }
}

export function createKnowledgeExportTool(): Tool {
  return new KnowledgeExportTool();
}
