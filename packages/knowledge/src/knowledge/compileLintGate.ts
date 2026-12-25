/**
 * 编译后 lint + 错误数棘轮门禁（从 KnowledgeCompiler 拆出）。
 */
import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
import { WikiLinter, defaultRules } from './lint/WikiLinter';
import { decideLintRatchet } from './compilePolicy';
import { saveCompileState, type CompileState } from './compileState';
import type { IndexManager } from './IndexManager';

const logger = getLogger('knowledge:compiler:lint');

export interface LintGateResultLike {
  pagesCreated: number;
  errors: string[];
}

export async function runPostCompileLintGate(
  knowledgeRoot: string,
  indexManager: IndexManager,
  options: { lint?: boolean },
  result: LintGateResultLike,
  newState: CompileState
): Promise<void> {
  const shouldLint = options.lint !== false;
  if (!shouldLint || result.pagesCreated === 0) return;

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
    if (error > 0 || warning > 0) {
      const exceeded = ratchet.action === 'exceeded';
      const detail = exceeded
        ? `lint 错误 ${error} 超过基线 ${ratchet.baseline}（棘轮只减不增）`
        : `lint: ${error} errors, ${warning} warnings`;
      const lintMeta = {
        lintSummary: lintReport.summary,
        lintErrorBaseline: ratchet.baseline,
        lintRatchetAction: ratchet.action,
      };
      if (exceeded) {
        logger.error(
          `编译后 lint 错误 ${error} 超过基线 ${ratchet.baseline}（棘轮只减不增）`,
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
  } catch (lintError) {
    await handleError(lintError, {
      module: 'knowledge:compiler',
      action: 'post_lint',
    });
  }
}
