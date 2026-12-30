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
 * Wiki Lint 框架 — WikiLinter
 *
 * 检查 wiki 页面的完整性和一致性。
 * 与 KnowledgeLinter（检查聊天格式的健康状况）互为补充：
 *   - KnowledgeLinter：检查 raw 目录中每条记录的格式是否正确
 *   - WikiLinter：检查 wiki 目录下渲染好的 .md 文件是否完整一致
 */

import { readdirSync, readFileSync, existsSync, statSync } from 'fs';
import { join, basename, dirname, relative, posix } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import {
  resolveDomainDir,
  resolveKnowledgeDir,
} from '@openliri/infra/environment';
import { listMarkdownFiles, checkSchemaFieldMatch } from './wikiSchemaRule';

const logger = getLogger('knowledge:lint:wikiLinter');

// ---------------------------------------------------------------------------
// 类型定义
// ---------------------------------------------------------------------------

/**
 * 检查结果的严重等级
 */
export type Severity = 'error' | 'warning' | 'info';

/**
 * 单条检查结果
 */
export interface LintResult {
  /** 规则名称 */
  rule: string;
  /** 严重等级 */
  severity: Severity;
  /** 关联文件路径（相对于 wiki 目录） */
  file: string;
  /** 人类可读的描述 */
  message: string;
  /** 可选的自动修复函数 */
  fix?: () => Promise<void>;
}

/**
 * Lint 报告（一次 run 的输出）
 */
export interface LintReport {
  /** 所有结果 */
  results: LintResult[];
  /** 按严重等级汇总的计数 */
  summary: Record<Severity, number>;
}

/**
 * 一条 lint 规则的定义
 * 每个规则实现 check 方法即可自由注入。
 */
export interface LintRule {
  /** 规则名称 */
  name: string;
  /** 默认严重等级 */
  severity: Severity;
  /** 执行检查，返回扫描结果列表 */
  check: (wikiDir: string) => Promise<LintResult[]>;
}

// ---------------------------------------------------------------------------
// 内建规则实现
// ---------------------------------------------------------------------------

/**
 * 规则 1: orphan-files（warning）
 * 发现未被 index.md 引用的独立 .md 文件。
 */
async function checkOrphanFiles(wikiDir: string): Promise<LintResult[]> {
  const results: LintResult[] = [];
  const indexFile = join(wikiDir, 'index.md');

  if (!existsSync(indexFile)) {
    // 没有 index.md 时跳过孤儿文件检查
    return results;
  }

  const rawIndexContent = readFileSync(indexFile, 'utf-8');
  const indexContent = rawIndexContent
    .replace(/```[\s\S]*?```/g, '')
    .replace(/~~~[\s\S]*?~~~/g, '')
    .replace(/`[^`\n]*`/g, '');

  // 读取 wiki 目录及子目录下所有 .md 文件
  const files = listMarkdownFiles(wikiDir).filter(
    (f) => basename(f) !== 'index.md'
  );

  for (const file of files) {
    const pageName = basename(file, '.md');
    const relNoExt = file.replace(/\\/g, '/').replace(/\.md$/, '');
    // issue #1949：兼容 [[page.md]] 形式的显式扩展名链接
    const candidates = [
      ...new Set([pageName, relNoExt, `${pageName}.md`, `${relNoExt}.md`]),
    ];
    const alt = candidates.map(escapeRegex).join('|');
    // 检查是否被 index.md 以 basename 或相对路径引用
    // 允许 [[页面|别名]] / [[页面#锚点]] 以及目标两侧空白
    const linkPattern = new RegExp(
      `\\[\\[\\s*(?:${alt})\\s*(?:[|#][^\\]]*)?\\]\\]`
    );
    if (!linkPattern.test(indexContent)) {
      results.push({
        rule: 'orphan-files',
        severity: 'warning',
        file,
        message: `页面 "${pageName}" 未被 index.md 引用`,
      });
    }
  }

  return results;
}

/**
 * 规则 2: broken-links（error）
 * 检查 wiki 中 [[link]] 指向的页面是否存在。
 */
async function checkBrokenLinks(wikiDir: string): Promise<LintResult[]> {
  const results: LintResult[] = [];

  const files = listMarkdownFiles(wikiDir);

  // 收集所有现有页面名（basename 与相对路径两种引用形式）
  const existingPages = new Set<string>();
  for (const f of files) {
    existingPages.add(basename(f, '.md'));
    existingPages.add(f.replace(/\\/g, '/').replace(/\.md$/, ''));
  }

  for (const file of files) {
    const content = readFileSync(join(wikiDir, file), 'utf-8');
    // 剥离 fenced code 与行内代码，避免示例链接被当成真实断链
    const withoutCode = content
      .replace(/```[\s\S]*?```/g, '')
      .replace(/~~~[\s\S]*?~~~/g, '')
      .replace(/`[^`\n]*`/g, '');
    // 匹配 [[target]] 双链
    const linkRegex = /\[\[([^\]]+)\]\]/g;
    let match: RegExpExecArray | null;

    while ((match = linkRegex.exec(withoutCode)) !== null) {
      const target = match[1].split('|')[0].split('#')[0].trim();
      if (!target) continue;
      // 跳过 index 引用（含显式 index.md）
      if (target === 'index' || target.toLowerCase() === 'index.md') continue;
      const normalizedTarget = target.replace(/\\/g, '/').replace(/\.md$/i, '');
      // issue #2522：支持 ./ 与 ../ 相对当前页面目录解析，且限制在 wiki 内
      const pageDir = dirname(file);
      const candidate = posix.normalize(
        posix.join(pageDir === '.' ? '' : pageDir, normalizedTarget)
      );
      const insideWiki = candidate !== '..' && !candidate.startsWith('../');
      const targetExists =
        existingPages.has(target) ||
        existingPages.has(normalizedTarget) ||
        (insideWiki && existingPages.has(candidate));
      if (!targetExists) {
        results.push({
          rule: 'broken-links',
          severity: 'error',
          file,
          message: `页面 "${file}" 存在断裂链接: [[${target}]]`,
        });
      }
    }
  }

  return results;
}

/**
 * 规则 3: stale-entities（info）
 * 标记超过 90 天未更新的页面。
 */
async function checkStaleEntities(wikiDir: string): Promise<LintResult[]> {
  const results: LintResult[] = [];
  const staleDays = 90;
  const now = Date.now();

  const files = listMarkdownFiles(wikiDir);

  for (const file of files) {
    if (basename(file) === 'index.md') continue;

    const filePath = join(wikiDir, file);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(filePath);
    } catch {
      // issue #2187：单文件不可读/消失不拖垮整条 stale-entities 规则
      continue;
    }
    const ageDays = (now - stat.mtimeMs) / (1000 * 60 * 60 * 24);

    if (ageDays > staleDays) {
      results.push({
        rule: 'stale-entities',
        severity: 'info',
        file,
        message: `页面 "${file}" 已 ${Math.floor(ageDays)} 天未更新（阈值: ${staleDays} 天）`,
      });
    }
  }

  return results;
}

/**
 * 规则 4: missing-frontmatter（error）
 * 检查 .md 文件是否包含 YAML frontmatter（--- 分隔）。
 */
async function checkMissingFrontmatter(wikiDir: string): Promise<LintResult[]> {
  const results: LintResult[] = [];

  const files = listMarkdownFiles(wikiDir);

  for (const file of files) {
    const content = readFileSync(join(wikiDir, file), 'utf-8').replace(
      /^\uFEFF/,
      ''
    );

    // issue #2144：frontmatter 必须位于文件第一行，不能用整体 trim 吸收前导空行
    const lines = content.split(/\r?\n/);
    if (lines.length === 0 || lines[0]?.trim() !== '---') {
      results.push({
        rule: 'missing-frontmatter',
        severity: 'error',
        file,
        message: `页面 "${file}" 缺少 frontmatter（未以 --- 开头）`,
      });
    } else if (!lines.slice(1).some((line) => line.trim() === '---')) {
      results.push({
        rule: 'missing-frontmatter',
        severity: 'error',
        file,
        message: `页面 "${file}" 的 frontmatter 未正确闭合`,
      });
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

/**
 * 对正则表达式中的特殊字符进行转义
 */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---------------------------------------------------------------------------
// 默认规则集
// ---------------------------------------------------------------------------

/**
 * 内建默认规则集
 */
export const defaultRules: LintRule[] = [
  { name: 'orphan-files', severity: 'warning', check: checkOrphanFiles },
  { name: 'broken-links', severity: 'error', check: checkBrokenLinks },
  { name: 'stale-entities', severity: 'info', check: checkStaleEntities },
  {
    name: 'missing-frontmatter',
    severity: 'error',
    check: checkMissingFrontmatter,
  },
  { name: 'schema-mismatch', severity: 'error', check: checkSchemaFieldMatch },
];

// ---------------------------------------------------------------------------
// WikiLinter 类
// ---------------------------------------------------------------------------

/**
 * Wiki Linter
 * 运行一组规则来检查 wiki 目录的完整性，返回结构化报告。
 *
 * 用法：
 *   const linter = new WikiLinter(rules);
 *   const report = await linter.run('/path/to/wiki');
 *   console.log(report.summary); // { error: 2, warning: 1, info: 3 }
 */
export class WikiLinter {
  private rules: LintRule[];

  /**
   * @param rules 规则列表，默认使用 defaultRules
   */
  constructor(rules: LintRule[] = defaultRules) {
    this.rules = rules;
  }

  /**
   * 运行所有规则，生成 lint 报告
   *
   * Domain-First 模式下，通过 domainName 限缩到特定域的 wiki：
   *   run(domainName='botany') → 检查 domains/botany/wiki/
   *
   * @param wikiDir wiki 目录路径，默认 ~/.pyapp/knowledge/wiki/
   * @param domainName 域名称（可选）。指定后 wikiDir 参数被忽略
   * @returns 结构化报告（结果列表 + 摘要）
   */
  async run(wikiDir?: string, domainName?: string): Promise<LintReport> {
    const targetDir = domainName
      ? join(resolveDomainDir(domainName), 'wiki')
      : wikiDir || join(resolveKnowledgeDir(), 'wiki');

    if (!existsSync(targetDir)) {
      logger.info(`wiki 目录不存在，跳过 lint: ${targetDir}`);
      return { results: [], summary: { error: 0, warning: 0, info: 0 } };
    }

    const allResults: LintResult[] = [];

    for (const rule of this.rules) {
      try {
        const ruleResults = await rule.check(targetDir);
        allResults.push(...ruleResults);
      } catch (err) {
        await handleError(err, {
          module: 'knowledge:linter',
          action: 'check_rule',
          context: { ruleName: rule.name },
        });
      }
    }

    // 汇总
    const summary: Record<Severity, number> = {
      error: allResults.filter((r) => r.severity === 'error').length,
      warning: allResults.filter((r) => r.severity === 'warning').length,
      info: allResults.filter((r) => r.severity === 'info').length,
    };

    logger.info(
      `Lint 完成: ${summary.error} errors, ${summary.warning} warnings, ${summary.info} info`
    );

    return { results: allResults, summary };
  }

  /**
   * 添加自定义规则
   */
  addRule(rule: LintRule): void {
    this.rules.push(rule);
  }
}
