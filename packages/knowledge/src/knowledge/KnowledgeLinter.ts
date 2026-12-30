/**
 * 知识库健康检查器 (KnowledgeLinter)
 * 对标 CC/OpenClaw 文档检查实践，对知识库做 6 类诊断：
 *   A. 结构完整性 — frontmatter/title 必填字段
 *   B. 新鲜度 — 90 天未更新的文档
 *   C. 断链检测 — [[内部链接]] 目标不可达
 *   D. 一致性问题 (LLM) — 可选，需 AI 服务
 *   E. 质量评分 (LLM) — 可选，需 AI 服务
 *   F. 关联性 — 孤立文档（无入链）
 */
import { readdir, readFile, stat } from 'fs/promises';
import { dirname, join, normalize, relative } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import type { AIService } from '@openliri/infra/utils/aiContract';
import { isPathWithin, resolveKnowledgeDir } from '@openliri/infra/environment';
import {
  checkConsistencyWithLlm,
  checkQualityWithLlm,
} from './lint/llmLintChecks';
import { parseKnowledgeFrontmatter } from './frontmatter';
import { KnowledgeConfig } from './KnowledgeConfig';

const logger = getLogger('knowledge:knowledgeLinter');

export interface LintResult {
  /** 文档总数 */
  totalDocs: number;
  /** 各诊断类别的问题列表 */
  issues: LintIssue[];
  /** 汇总统计 */
  summary: {
    totalIssues: number;
    byCategory: Record<string, number>;
    bySeverity: Record<string, number>;
  };
}

export interface LintIssue {
  category:
    | 'structure'
    | 'freshness'
    | 'broken_link'
    | 'consistency'
    | 'quality'
    | 'isolation';
  severity: 'error' | 'warning' | 'info';
  docPath: string;
  message: string;
  detail?: string;
}

/**
 * 获取用户知识库根目录
 */
function getKnowledgeRoot(): string {
  return resolveKnowledgeDir();
}

/**
 * 提取文档中的 [[内部链接]]
 */
function extractWikiLinks(content: string): string[] {
  const links: string[] = [];
  const withoutCode = content
    .replace(/```[\s\S]*?```/g, '')
    .replace(/~~~[\s\S]*?~~~/g, '')
    .replace(/`[^`\n]*`/g, '');
  const regex = /\[\[([^\]]+)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(withoutCode)) !== null) {
    const link = match[1].split('|')[0].split('#')[0].trim();
    if (link) links.push(link);
  }
  return links;
}

/** 目标路径存在且为普通文件 */
async function isExistingFile(targetPath: string): Promise<boolean> {
  try {
    return (await stat(targetPath)).isFile();
  } catch {
    return false;
  }
}

/**
 * 知识库健康检查器
 */
export class KnowledgeLinter {
  private knowledgeRoot: string;
  private aiService?: AIService;

  constructor(aiService?: AIService) {
    this.knowledgeRoot = getKnowledgeRoot();
    this.aiService = aiService;
  }

  /**
   * 执行全部诊断检查
   */
  async lintAll(): Promise<LintResult> {
    const issues: LintIssue[] = [];
    const docFiles = await this.collectDocFiles();

    if (docFiles.length === 0) {
      return {
        totalDocs: 0,
        issues: [],
        summary: { totalIssues: 0, byCategory: {}, bySeverity: {} },
      };
    }

    // A. 结构完整性检查
    const config = await KnowledgeConfig.load();
    const structureIssues = await this.checkStructure(docFiles);
    issues.push(...structureIssues);

    // B. 新鲜度检查
    const freshnessIssues = await this.checkFreshness(
      docFiles,
      config.linter.staleDays
    );
    issues.push(...freshnessIssues);

    // C. 断链检测
    const brokenLinkIssues = await this.checkBrokenLinks(docFiles);
    issues.push(...brokenLinkIssues);

    // D. 一致性问题 (LLM)
    if (this.aiService) {
      const consistencyIssues = await this.checkConsistency(docFiles);
      issues.push(...consistencyIssues);
    }

    // E. 质量评分 (LLM)
    if (this.aiService) {
      const qualityIssues = await this.checkQuality(docFiles);
      issues.push(...qualityIssues);
    }

    // F. 关联性检查
    const isolationIssues = await this.checkIsolation(docFiles);
    issues.push(...isolationIssues);

    const result = this.buildResult(docFiles.length, issues);
    const maxIssues = config.linter.maxIssues;
    return maxIssues > 0
      ? { ...result, issues: result.issues.slice(0, Math.floor(maxIssues)) }
      : result;
  }

  /**
   * 收集知识库中的所有 Markdown 文件
   */
  private async collectDocFiles(): Promise<string[]> {
    const files: string[] = [];

    async function walk(dir: string): Promise<void> {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (_err) {
        return;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        if (entry.isDirectory() && entry.name.toLowerCase() === 'raw') continue;
        const lowerName = entry.name.toLowerCase();
        // issue #2225：系统维护文件 index.md/log.md 不纳入健康检查
        if (
          entry.isFile() &&
          (lowerName === 'index.md' || lowerName === 'log.md')
        ) {
          continue;
        }
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath);
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          files.push(fullPath);
        }
      }
    }

    await walk(this.knowledgeRoot);
    return files;
  }

  /**
   * A. 结构完整性检查
   */
  private async checkStructure(docFiles: string[]): Promise<LintIssue[]> {
    const issues: LintIssue[] = [];

    for (const filePath of docFiles) {
      const relPath = relative(this.knowledgeRoot, filePath);
      try {
        const content = await readFile(filePath, 'utf-8');
        const { frontmatter, body } = parseKnowledgeFrontmatter(content);

        const hasTitle =
          typeof frontmatter.title === 'string' &&
          frontmatter.title.trim().length > 0;
        if (!hasTitle && !/^\s*#\s+\S/m.test(body)) {
          issues.push({
            category: 'structure',
            severity: 'error',
            docPath: relPath,
            message: '文档缺少标题（frontmatter title 或 h1 标题）',
          });
        }

        if (!body || body.trim().length === 0) {
          issues.push({
            category: 'structure',
            severity: 'warning',
            docPath: relPath,
            message: '文档正文为空',
          });
        }

        if (content.length > 50000) {
          issues.push({
            category: 'structure',
            severity: 'warning',
            docPath: relPath,
            message: `文档过长 (${content.length} 字符)，建议拆分`,
          });
        }
      } catch (error) {
        issues.push({
          category: 'structure',
          severity: 'error',
          docPath: relPath,
          message: `无法读取文档: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }

    return issues;
  }

  /**
   * B. 新鲜度检查
   */
  private async checkFreshness(
    docFiles: string[],
    configuredStaleDays?: number
  ): Promise<LintIssue[]> {
    const issues: LintIssue[] = [];
    const now = Date.now();
    const staledDays =
      typeof configuredStaleDays === 'number' && configuredStaleDays > 0
        ? configuredStaleDays
        : 90;
    const staleThreshold = staledDays * 24 * 60 * 60 * 1000;

    for (const filePath of docFiles) {
      const relPath = relative(this.knowledgeRoot, filePath);
      try {
        const stats = await stat(filePath);
        const age = now - stats.mtimeMs;

        if (age > staleThreshold) {
          const daysOld = Math.floor(age / (24 * 60 * 60 * 1000));
          issues.push({
            category: 'freshness',
            severity: 'warning',
            docPath: relPath,
            message: `文档已 ${daysOld} 天未更新（超过 ${staledDays} 天阈值）`,
            detail: `最后修改: ${stats.mtime.toISOString()}`,
          });
        }
      } catch (_err) {
        // 忽略无法 stat 的文件
      }
    }

    return issues;
  }

  /**
   * C. 断链检测
   */
  private async checkBrokenLinks(docFiles: string[]): Promise<LintIssue[]> {
    const issues: LintIssue[] = [];

    for (const filePath of docFiles) {
      const relPath = relative(this.knowledgeRoot, filePath);
      try {
        const content = await readFile(filePath, 'utf-8');
        const links = extractWikiLinks(content);

        for (const link of links) {
          const linkFile = link.endsWith('.md') ? link : `${link}.md`;
          const rootTarget = join(this.knowledgeRoot, linkFile);
          const relTarget = join(dirname(filePath), linkFile);

          const [rootIsFile, relIsFile] = await Promise.all([
            isPathWithin(this.knowledgeRoot, rootTarget) &&
              isExistingFile(rootTarget),
            isPathWithin(this.knowledgeRoot, relTarget) &&
              isExistingFile(relTarget),
          ]);
          if (!rootIsFile && !relIsFile) {
            issues.push({
              category: 'broken_link',
              severity: 'error',
              docPath: relPath,
              message: `断链: [[${link}]] -> ${linkFile} 文件不存在`,
            });
          }
        }
      } catch (_err) {
        // 忽略无法读取的文件
      }
    }

    return issues;
  }

  /**
   * D. 一致性问题检查 (LLM)
   */
  private async checkConsistency(docFiles: string[]): Promise<LintIssue[]> {
    return checkConsistencyWithLlm(
      docFiles,
      this.knowledgeRoot,
      this.aiService
    );
  }

  /**
   * E. 质量评分 (LLM)
   */
  private async checkQuality(docFiles: string[]): Promise<LintIssue[]> {
    return checkQualityWithLlm(docFiles, this.knowledgeRoot, this.aiService);
  }
  /**
   * F. 关联性检查 — 孤立文档检测
   */
  private async checkIsolation(docFiles: string[]): Promise<LintIssue[]> {
    const issues: LintIssue[] = [];
    const inboundLinks = new Set<string>();
    const docNames = new Set(
      docFiles.map((f) => relative(this.knowledgeRoot, f))
    );

    for (const filePath of docFiles) {
      try {
        const content = await readFile(filePath, 'utf-8');
        const links = extractWikiLinks(content);
        const selfRel = relative(this.knowledgeRoot, filePath)
          .toLowerCase()
          .replace(/\\/g, '/');
        for (const link of links) {
          const target = link.endsWith('.md')
            ? link.toLowerCase()
            : `${link}.md`.toLowerCase();
          // issue #2083：解析 ./ 与 ../ 相对链接为相对知识根目录的规范路径
          const resolvedRel = relative(
            this.knowledgeRoot,
            normalize(join(dirname(filePath), target))
          )
            .replace(/\\/g, '/')
            .toLowerCase();
          if (
            selfRel === target ||
            selfRel.endsWith(`/${target}`) ||
            selfRel === resolvedRel
          ) {
            continue;
          }
          inboundLinks.add(target);
          if (resolvedRel && !resolvedRel.startsWith('../')) {
            inboundLinks.add(resolvedRel);
          }
        }
      } catch (_err) {
        // 忽略无法读取的文件
      }
    }

    for (const filePath of docFiles) {
      const relPath = relative(this.knowledgeRoot, filePath);
      const fileName = relPath.toLowerCase();

      const hasInbound = Array.from(inboundLinks).some(
        (link) => fileName === link || fileName.endsWith(`/${link}`)
      );

      if (!hasInbound && docNames.size > 1) {
        issues.push({
          category: 'isolation',
          severity: 'info',
          docPath: relPath,
          message: '孤立文档：没有被其他任何文档引用',
          detail: '建议在相关文档中添加对本文档的 [[引用]]',
        });
      }
    }

    return issues;
  }

  /**
   * 构建检查结果
   */
  private buildResult(totalDocs: number, issues: LintIssue[]): LintResult {
    const byCategory: Record<string, number> = {};
    const bySeverity: Record<string, number> = {};

    for (const issue of issues) {
      byCategory[issue.category] = (byCategory[issue.category] || 0) + 1;
      bySeverity[issue.severity] = (bySeverity[issue.severity] || 0) + 1;
    }

    return {
      totalDocs,
      issues,
      summary: {
        totalIssues: issues.length,
        byCategory,
        bySeverity,
      },
    };
  }
}

/**
 * 一键执行知识库健康检查
 */
export async function runKnowledgeLint(
  aiService?: AIService
): Promise<LintResult> {
  const linter = new KnowledgeLinter(aiService);
  const result = await linter.lintAll();
  return result;
}

/**
 * 格式化检查结果为可读文本
 */
export function formatLintResult(result: LintResult): string {
  const lines: string[] = [];
  const emojis: Record<string, string> = {
    structure: '📐',
    freshness: '⏰',
    broken_link: '🔗',
    consistency: '⚖️',
    quality: '⭐',
    isolation: '🔍',
  };
  const severityLabels: Record<string, string> = {
    error: '🔴 错误',
    warning: '🟡 警告',
    info: '🔵 提示',
  };

  lines.push(`📋 知识库健康检查报告`);
  lines.push(
    `共检查 ${result.totalDocs} 个文档，发现 ${result.summary.totalIssues} 个问题`
  );
  lines.push('');

  // 汇总
  lines.push('--- 汇总 ---');
  for (const [cat, count] of Object.entries(result.summary.byCategory)) {
    lines.push(`  ${emojis[cat] || '📄'} ${cat}: ${count} 个问题`);
  }
  for (const [sev, count] of Object.entries(result.summary.bySeverity)) {
    lines.push(`  ${severityLabels[sev] || sev}: ${count} 个`);
  }
  lines.push('');

  // 详细信息
  if (result.issues.length > 0) {
    lines.push('--- 详细信息 ---');
    const sorted = [...result.issues].sort((a, b) => {
      const sevOrder = { error: 0, warning: 1, info: 2 };
      return (sevOrder[a.severity] ?? 3) - (sevOrder[b.severity] ?? 3);
    });

    for (const issue of sorted) {
      lines.push(
        `  ${emojis[issue.category] || ''} ${severityLabels[issue.severity] || issue.severity}: ${issue.docPath}`
      );
      lines.push(`    ${issue.message}`);
      if (issue.detail) {
        lines.push(`    详情: ${issue.detail}`);
      }
    }
  } else {
    lines.push('✅ 没有发现问题！');
  }

  return lines.join('\n');
}
