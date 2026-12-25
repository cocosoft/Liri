/**
 * KnowledgeLinter 的 LLM 诊断（一致性/质量）从 KnowledgeLinter 拆出。
 */
import { readFile } from 'fs/promises';
import { relative } from 'path';
import { getLogger } from '@openliri/infra/monitoring';
import type { AIService } from '@openliri/infra/utils/aiContract';
import { AIMessageRole } from '@openliri/infra/utils/aiContract';
import { callKnowledgeLlm } from '../llmCall';
import type { LintIssue } from '../KnowledgeLinter';

const logger = getLogger('knowledge:lint:llmChecks');

/** D. 一致性问题检查（LLM，可选） */
export async function checkConsistencyWithLlm(
  docFiles: string[],
  knowledgeRoot: string,
  aiService?: AIService
): Promise<LintIssue[]> {
  if (!aiService) return [];

  const issues: LintIssue[] = [];
  const contentMap = new Map<string, string>();

  for (const filePath of docFiles) {
    const relPath = relative(knowledgeRoot, filePath);
    try {
      const content = await readFile(filePath, 'utf-8');
      contentMap.set(relPath, content);
    } catch (_err) {
      // @ignore-catch — 无法读取的文件跳过，不阻塞其余文件的一致性检查
    }
  }

  if (contentMap.size < 2) return [];

  const allContent = Array.from(contentMap.entries())
    .slice(0, 10)
    .map(([path, content]) => `--- ${path} ---\n${content.slice(0, 3000)}`)
    .join('\n\n');

  try {
    const response = await callKnowledgeLlm(
      aiService,
      [
        {
          role: AIMessageRole.SYSTEM,
          content:
            '你是知识库一致性检查助手。分析以下多个文档，找出内容矛盾或不一致的地方。' +
            '仅输出矛盾点，每行一条，格式: "文档路径: 矛盾描述"。如果没有矛盾，输出 "无矛盾"。',
          timestamp: Date.now(),
        },
        {
          role: AIMessageRole.USER,
          content: allContent,
          timestamp: Date.now(),
        },
      ],
      undefined,
      undefined,
      'knowledge:linter'
    );

    const result = response.content.trim();
    if (result && result !== '无矛盾') {
      for (const line of result.split('\n')) {
        if (line.trim()) {
          const pathMatch = line.match(/^([^:]+):\s*(.+)/);
          issues.push({
            category: 'consistency',
            severity: 'warning',
            docPath: pathMatch ? pathMatch[1].trim() : '多个文档',
            message: '可能存在内容矛盾',
            detail: pathMatch ? pathMatch[2].trim() : line.trim(),
          });
        }
      }
    }
  } catch (error) {
    logger.warning('一致性检查 LLM 调用失败', { error });
  }

  return issues;
}

/** E. 质量评分（LLM，可选） */
export async function checkQualityWithLlm(
  docFiles: string[],
  knowledgeRoot: string,
  aiService?: AIService
): Promise<LintIssue[]> {
  if (!aiService) return [];

  const issues: LintIssue[] = [];

  for (const filePath of docFiles.slice(0, 5)) {
    const relPath = relative(knowledgeRoot, filePath);
    try {
      const content = await readFile(filePath, 'utf-8');
      if (content.length < 500) {
        issues.push({
          category: 'quality',
          severity: 'info',
          docPath: relPath,
          message: '文档较短，建议补充详细内容',
        });
        continue;
      }

      const response = await callKnowledgeLlm(
        aiService,
        [
          {
            role: AIMessageRole.SYSTEM,
            content:
              '作为知识库质量评估助手，从完整性、清晰度、结构三方面评分（0-100）。' +
              '仅输出分数，格式: "完整性/清晰度/结构"。例如: "85/70/90"。',
            timestamp: Date.now(),
          },
          {
            role: AIMessageRole.USER,
            content: `文档: ${relPath}\n\n${content.slice(0, 2000)}`,
            timestamp: Date.now(),
          },
        ],
        undefined,
        undefined,
        'knowledge:linter'
      );

      const scoreStr = response.content.trim();
      if (/^\d{1,3}\/\d{1,3}\/\d{1,3}$/.test(scoreStr)) {
        const [completeness, clarity, structure] = scoreStr
          .split('/')
          .map(Number);
        if (completeness < 50 || clarity < 50 || structure < 50) {
          issues.push({
            category: 'quality',
            severity: 'info',
            docPath: relPath,
            message: `质量评分偏低 (完整性:${completeness}, 清晰度:${clarity}, 结构:${structure})`,
            detail: '建议补充内容、优化表达或改善结构',
          });
        }
      }
    } catch (_err) {
      // @ignore-catch — LLM 调用失败时跳过该文件，不中断批量检查
    }
  }

  return issues;
}
