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
 * 模板 → 可执行定义 **装配层**（P1-19 ②，2026-10-08）
 *
 * 规格：`.trae/specs/workflow-template-execution-binding.md`（推荐形态 ①+②）。
 * 纯函数、零副作用：模板族（"清单"，`WorkflowTemplate`）→ 定义族（"可执行"，`WorkflowDefinition`）。
 *
 * **两条硬约束**：
 * 1. **不猜、不降级**（CS04）：`tool` 只能**显式声明** —— `type`（人机交互模式）、
 *    `suggestedAgentRole`（角色≠工具）、`description`（自然语言，CS02 禁字符串判定）
 *    均**不可**派生工具名 ⇒ **任一步骤缺 `tool`，整模板即不可执行**（返回 `null`）。
 * 2. **定义名加来源前缀** `template:`（spec §5.2）：`WorkflowEngine.find()` 按名**首个命中**
 *    跨 Provider 查找 ⇒ 不加前缀会与 seam 既有工作流名（`send-report` / `doc_pipeline` …）撞名。
 *
 * **不重写拓扑逻辑**（CS01）：`dependsOn` 原样透传，交由 `WorkflowEngine.validate()` /
 * `orderSteps()` 做静态校验 + 拓扑排序。
 */
import type { WorkflowTemplate, WorkflowStep } from './types';
import type { WorkflowDefinition, WorkflowStepSpec } from '@openliri/workflow';

/** 可执行定义名的**来源前缀**（防与 seam 既有工作流名撞名） */
export const TEMPLATE_WORKFLOW_PREFIX = 'template:';

/** 由模板 id 派生可执行定义名 */
export function templateWorkflowName(templateId: string): string {
  return `${TEMPLATE_WORKFLOW_PREFIX}${templateId}`;
}

/** 带**已确认非空** `tool` 的步骤（类型谓词，供下方收窄，避免非空断言） */
type StepWithTool = WorkflowStep & { tool: string };

/** 该步骤是否显式声明了工具名（非空字符串） */
function hasTool(step: WorkflowStep): step is StepWithTool {
  return typeof step.tool === 'string' && step.tool.trim().length > 0;
}

/**
 * 解析步骤实际执行的工具名（Phase 2 Task 2-3）：
 * - `agent` ⇒ 固定走公开 `agent` 工具（不直调 SubAgentEngine / AgentSwarm）；
 * - `team_task` ⇒ 固定走任务板 `kanban` 工具（复用 Task 2-1 单表）；
 * - 其余（tool / 缺省）必须显式声明非空 `tool`，否则该步骤不可执行。
 */
export function resolveTemplateStepTool(step: WorkflowStep): string | null {
  const kind = step.kind ?? 'tool';
  if (kind === 'agent') return 'agent';
  if (kind === 'team_task') return 'kanban';
  if (hasTool(step)) return step.tool.trim();
  return null;
}

/**
 * 装配：`WorkflowTemplate` → `WorkflowDefinition`。
 *
 * **仅当每个步骤都显式带 `tool` 且步骤非空**时产出定义；否则返回 `null`
 * （该模板**不可执行** —— 显式不可执行，不静默降级）。
 */
export function templateToDefinition(
  template: WorkflowTemplate
): WorkflowDefinition | null {
  const steps: WorkflowStepSpec[] = [];
  for (const step of template.steps ?? []) {
    const tool = resolveTemplateStepTool(step);
    if (tool === null) return null;
    let resolvedElse: WorkflowStepSpec['else'];
    if (step.else !== undefined) {
      const elseKind = step.else.kind ?? step.kind ?? 'tool';
      const elseTool =
        elseKind === 'agent'
          ? 'agent'
          : elseKind === 'team_task'
            ? 'kanban'
            : (step.else.tool ?? '').trim();
      if (!elseTool) return null;
      resolvedElse = {
        ...step.else,
        tool: elseTool,
        ...(step.else.params !== undefined
          ? { params: { ...step.else.params } }
          : {}),
        ...(step.else.retry !== undefined
          ? { retry: { ...step.else.retry } }
          : {}),
        ...(step.else.outputSchema !== undefined
          ? { outputSchema: { ...step.else.outputSchema } }
          : {}),
      };
    }
    steps.push({
      id: step.id,
      // 描述缺省时回退步骤名（seam 的 `description` 必填，用于日志/进度展示）
      description: step.description || step.name,
      tool,
      ...(step.kind !== undefined ? { kind: step.kind } : {}),
      ...(step.params !== undefined ? { params: { ...step.params } } : {}),
      ...(step.dependsOn && step.dependsOn.length > 0
        ? { dependsOn: [...step.dependsOn] }
        : {}),
      ...(step.timeoutMs !== undefined ? { timeoutMs: step.timeoutMs } : {}),
      ...(step.retry !== undefined ? { retry: { ...step.retry } } : {}),
      ...(step.when !== undefined ? { when: { ...step.when } } : {}),
      ...(resolvedElse !== undefined ? { else: resolvedElse } : {}),
      ...(step.outputSchema !== undefined
        ? { outputSchema: { ...step.outputSchema } }
        : {}),
      ...(step.gate !== undefined ? { gate: { ...step.gate } } : {}),
      ...(step.criteria !== undefined
        ? {
            criteria: Array.isArray(step.criteria)
              ? [...step.criteria]
              : step.criteria,
          }
        : {}),
      ...(step.evaluate !== undefined
        ? {
            evaluate:
              typeof step.evaluate === 'string'
                ? step.evaluate
                : {
                    ...step.evaluate,
                    ...(step.evaluate.params !== undefined
                      ? { params: { ...step.evaluate.params } }
                      : {}),
                  },
          }
        : {}),
      ...(step.evaluator !== undefined
        ? {
            evaluator:
              typeof step.evaluator === 'string'
                ? step.evaluator
                : {
                    ...step.evaluator,
                    ...(step.evaluator.params !== undefined
                      ? { params: { ...step.evaluator.params } }
                      : {}),
                  },
          }
        : {}),
      ...(step.loop !== undefined
        ? {
            loop: {
              ...step.loop,
              ...(step.loop.until !== undefined
                ? { until: { ...step.loop.until } }
                : {}),
              ...(step.loop.evaluator !== undefined
                ? {
                    evaluator:
                      typeof step.loop.evaluator === 'string'
                        ? step.loop.evaluator
                        : {
                            ...step.loop.evaluator,
                            ...(step.loop.evaluator.params !== undefined
                              ? { params: { ...step.loop.evaluator.params } }
                              : {}),
                          },
                  }
                : {}),
              ...(step.loop.evaluate !== undefined
                ? {
                    evaluate:
                      typeof step.loop.evaluate === 'string'
                        ? step.loop.evaluate
                        : {
                            ...step.loop.evaluate,
                            ...(step.loop.evaluate.params !== undefined
                              ? { params: { ...step.loop.evaluate.params } }
                              : {}),
                          },
                  }
                : {}),
            },
          }
        : {}),
      ...(step.forEach !== undefined
        ? {
            forEach: {
              ...step.forEach,
              ...(step.forEach.aggregate !== undefined
                ? { aggregate: { ...step.forEach.aggregate } }
                : {}),
            },
          }
        : {}),
      ...(step.onError !== undefined ? { onError: step.onError } : {}),
    });
  }
  if (steps.length === 0) return null;

  return {
    name: templateWorkflowName(template.id),
    description: template.description || template.name,
    steps,
    ...(template.policy !== undefined
      ? { policy: { ...template.policy } }
      : {}),
    ...(template.maxConcurrency !== undefined
      ? { maxConcurrency: template.maxConcurrency }
      : {}),
  };
}
