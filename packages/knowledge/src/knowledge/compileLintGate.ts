/**
 * 编译后 lint + 错误数棘轮门禁（从 KnowledgeCompiler 拆出）。
 */
import { relative, resolve } from 'node:path';
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { WikiLinter, defaultRules } from './lint/WikiLinter';
import type { LintReport, LintResult } from './lint/WikiLinter';
import { decideLintRatchet, type LintRatchetDecision } from './compilePolicy';
import { saveCompileState, type CompileState } from './compileState';
import type { IndexManager } from './IndexManager';

const logger = getLogger('knowledge:compiler:lint');

export interface LintGateResultLike {
  pagesCreated: number;
  errors: string[];
  /** 本次编译产出的页面路径（用于 lint 错误归因；缺省则不按页面归因） */
  compiledFiles?: readonly string[];
}

/** #2648：lint 新增错误的轻量归因 delta（只看 error 级别） */
export interface LintErrorDelta {
  /** 本次编译页面命中的 error 数；0 表示未按本次页面归因到错误 */
  compiledPageErrors: number;
  topErrorPages: Array<{ file: string; count: number }>;
  topErrorRules: Array<{ rule: string; count: number }>;
}

/** #2648：lint 门禁结果（返回给编译主流程/结果面板） */
export interface CompileLintGateOutcome {
  action: LintRatchetDecision['action'];
  errors: number;
  warnings: number;
  baseline: number;
  /** 棘轮超限 ⇒ 调用方必须阻断本次发布（回滚 index.md、不广播知识变更） */
  blocked: boolean;
  delta: LintErrorDelta;
}

function normalizeRelPath(file: string): string {
  return file.replace(/\\/g, '/').replace(/^\.\//, '');
}

function topEntries(
  counts: Map<string, number>,
  limit: number
): Array<{ key: string; count: number }> {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([key, count]) => ({ key, count }));
}

/**
 * #2648：从 lint 报告里归因「新增错误最多的页面 / 规则」。
 *
 * `WikiLinter` 只给全库计数，没有逐页基线；这里优先统计**本次编译产出页面**
 * （`compiledFiles` 相对 `knowledgeRoot`）命中的 error，命中不到时退回全库 error Top
 * （如实标注为 0 个本次页面命中，仍给出可修复坐标）。
 */
export function summarizeLintErrorDelta(
  results: LintReport['results'] | undefined,
  compiledFiles: readonly string[] | undefined,
  knowledgeRoot: string,
  limit = 5
): LintErrorDelta {
  const errorResults = (Array.isArray(results) ? results : []).filter(
    (item): item is LintResult => item?.severity === 'error'
  );
  const rootAbs = resolve(knowledgeRoot);
  const compiledKeys = new Set<string>();
  for (const file of compiledFiles ?? []) {
    compiledKeys.add(normalizeRelPath(relative(rootAbs, resolve(file))));
  }
  const compiledPages = new Map<string, number>();
  const allPages = new Map<string, number>();
  const compiledRules = new Map<string, number>();
  const allRules = new Map<string, number>();
  for (const item of errorResults) {
    const file = normalizeRelPath(String(item.file ?? ''));
    const rule = String(item.rule ?? 'unknown');
    if (file) allPages.set(file, (allPages.get(file) ?? 0) + 1);
    allRules.set(rule, (allRules.get(rule) ?? 0) + 1);
    if (file && compiledKeys.has(file)) {
      compiledPages.set(file, (compiledPages.get(file) ?? 0) + 1);
      compiledRules.set(rule, (compiledRules.get(rule) ?? 0) + 1);
    }
  }
  const compiledPageErrors = [...compiledPages.values()].reduce(
    (sum, n) => sum + n,
    0
  );
  const useCompiled = compiledPageErrors > 0;
  return {
    compiledPageErrors,
    topErrorPages: topEntries(
      useCompiled ? compiledPages : allPages,
      limit
    ).map((entry) => ({ file: entry.key, count: entry.count })),
    topErrorRules: topEntries(
      useCompiled ? compiledRules : allRules,
      limit
    ).map((entry) => ({ rule: entry.key, count: entry.count })),
  };
}

/** #2648：把 lint 错误 delta 格式化成可写进 result.errors / log 的一行 */
export function formatLintErrorDelta(delta: LintErrorDelta): string {
  const pages = delta.topErrorPages
    .map((entry) => `${entry.file}(${entry.count})`)
    .join(', ');
  const rules = delta.topErrorRules
    .map((entry) => `${entry.rule}(${entry.count})`)
    .join(', ');
  return (
    `新增错误归因：本次编译页面命中 ${delta.compiledPageErrors} 条` +
    (pages ? `；Top 页面: ${pages}` : '') +
    (rules ? `；Top 规则: ${rules}` : '')
  );
}

export async function runPostCompileLintGate(
  knowledgeRoot: string,
  indexManager: IndexManager,
  options: { lint?: boolean },
  result: LintGateResultLike,
  newState: CompileState
): Promise<CompileLintGateOutcome | undefined> {
  const shouldLint = options.lint !== false;
  if (!shouldLint || result.pagesCreated === 0) return undefined;

  try {
    const linter = new WikiLinter(defaultRules);
    const lintReport = await linter.run(knowledgeRoot);
    const { error, warning } = lintReport.summary;
    const ratchet = decideLintRatchet(error, newState.lintErrorBaseline);
    if (ratchet.action === 'adopted' || ratchet.action === 'lowered') {
      newState.lintErrorBaseline = ratchet.baseline;
      await saveCompileState(newState);
      logger.info(
        ratchet.action === 'adopted'
          ? 'knowledge:lint:baseline_adopted — 采纳当前错误数为 lint 基线'
          : 'knowledge:lint:ratchet_lowered — lint 错误减少，基线下调锁定',
        {
          errors: error,
          warnings: warning,
          baseline: ratchet.baseline,
          previousBaseline:
            ratchet.action === 'lowered' ? ratchet.previous : undefined,
        }
      );
    }
    const delta = summarizeLintErrorDelta(
      lintReport.results,
      result.compiledFiles,
      knowledgeRoot
    );
    if (error > 0 || warning > 0) {
      const exceeded = ratchet.action === 'exceeded';
      const detail = exceeded
        ? `lint 错误 ${error} 超过基线 ${ratchet.baseline}（棘轮只减不增）；${formatLintErrorDelta(delta)}`
        : `lint: ${error} errors, ${warning} warnings`;
      const lintMeta = {
        lintSummary: lintReport.summary,
        lintErrorBaseline: ratchet.baseline,
        lintRatchetAction: ratchet.action,
        lintDelta: delta,
      };
      if (exceeded) {
        logger.error(
          `编译后 lint 错误 ${error} 超过基线 ${ratchet.baseline}（棘轮只减不增）；` +
            formatLintErrorDelta(delta),
          lintMeta
        );
      } else {
        logger.warn(
          `编译后 lint 发现 ${error} 个错误, ${warning} 个警告`,
          lintMeta
        );
      }
      if (exceeded) {
        result.errors.push(detail);
      }
      await indexManager.appendLog({
        timestamp: Date.now(),
        action: 'lint',
        source: 'KnowledgeCompiler',
        pages: [],
        detail,
      });
    } else {
      logger.info('编译后 lint 检查通过');
    }
    return {
      action: ratchet.action,
      errors: error,
      warnings: warning,
      baseline: ratchet.baseline,
      blocked: ratchet.action === 'exceeded',
      delta,
    };
  } catch (lintError) {
    await handleError(lintError, {
      module: 'knowledge:compiler',
      action: 'post_lint',
    });
    return undefined;
  }
}
