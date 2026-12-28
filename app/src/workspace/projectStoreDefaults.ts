/**
 * 项目存储默认模板与状态标签（P2 切片 2 / issue #1338）
 *
 * 自 `ProjectStore.ts` 抽出，使其从 >800 行降到 ≤800 行（架构健康度 oversized 指标）。
 * 公开方法仍由 ProjectStore 包装，外部 API 与输出值逐字不变。
 *
 * 迁移约束（保持行为逐字一致）：
 * - 状态标签映射与内置工作项模板（bug/feature/refactor/docs/task/decision）内容不改；
 * - `listBuiltinTemplates()` 返回同一内置数组引用（调用方只读使用）；
 * - `findBuiltinTemplate(type)` 保持原有 `Array.find` 首次匹配口径；
 * - `statusLabelFor(status)` 保持按 `WorkItemStatus` 键直接取值。
 *
 * 未迁出的方法（依赖 ProjectStore 实例或磁盘状态）仍保留在原类内：
 * - `createWorkItemFromTemplate()` 读取项目、调用 WorkItemStore.create 并回写关联关系；
 * - `buildBoard()` 使用状态标签组装看板列；
 * - 项目持久化/定位/工作项关联等读写方法。
 */

import type { WorkItemStatus, WorkItemTemplate } from './types';
/** 工作项状态到看板列标题的映射 */
const STATUS_LABELS: Record<WorkItemStatus, string> = {
  pending: '待处理',
  running: '执行中',
  paused: '已暂停',
  review: '待审核',
  done: '已完成',
  failed: '已失败',
};

/** 内置工作项模板 */
const BUILTIN_TEMPLATES: WorkItemTemplate[] = [
  {
    type: 'bug',
    name: 'Bug 修复',
    description: '修复代码缺陷或异常行为',
    defaultTags: ['bug', '修复'],
    defaultPriority: 2,
    checklist: ['复现步骤', '根因分析', '修复方案', '验证修复'],
    estimatedImpact: '修复目标文件及关联测试',
    riskWarnings: ['注意回归风险', '检查是否有其他类似问题'],
  },
  {
    type: 'feature',
    name: '新功能',
    description: '实现新的功能特性',
    defaultTags: ['feature', '新功能'],
    defaultPriority: 3,
    checklist: ['需求确认', '接口设计', '实现', '单元测试', '集成测试'],
    estimatedImpact: '新增文件及现有模块扩展',
    riskWarnings: ['注意向后兼容性', '需更新文档'],
  },
  {
    type: 'refactor',
    name: '重构',
    description: '优化代码结构，不改变外部行为',
    defaultTags: ['refactor', '重构'],
    defaultPriority: 3,
    checklist: ['确认现有行为', '制定重构方案', '逐步重构', '回归测试'],
    estimatedImpact: '目标模块及相关依赖',
    riskWarnings: ['确保行为不变', '大规模重构需分步进行'],
  },
  {
    type: 'docs',
    name: '文档',
    description: '编写或更新项目文档',
    defaultTags: ['docs', '文档'],
    defaultPriority: 4,
    checklist: ['确认文档范围', '编写内容', '格式检查', '审核'],
    estimatedImpact: '仅文档文件',
    riskWarnings: [],
  },
  {
    type: 'task',
    name: '通用任务',
    description: '通用工作任务',
    defaultTags: [],
    defaultPriority: 3,
    checklist: [],
    estimatedImpact: '待评估',
    riskWarnings: [],
  },
  {
    type: 'decision',
    name: '技术决策',
    description: '记录和评估技术决策',
    defaultTags: ['decision', '决策'],
    defaultPriority: 2,
    checklist: ['问题描述', '可选方案', '方案对比', '最终决策', '决策理由'],
    estimatedImpact: '架构或技术选型层面',
    riskWarnings: ['影响范围可能较大', '需团队共识'],
  },
];
/** 工作项状态到看板列标题（供 ProjectStore 构建看板复用） */
export function statusLabelFor(status: WorkItemStatus): string {
  return STATUS_LABELS[status];
}

/** 内置工作项模板列表（只读语义：返回同一数组引用，与迁移前一致） */
export function listBuiltinTemplates(): WorkItemTemplate[] {
  return BUILTIN_TEMPLATES;
}

/** 按类型查找内置工作项模板 */
export function findBuiltinTemplate(
  type: WorkItemTemplate['type']
): WorkItemTemplate | undefined {
  return BUILTIN_TEMPLATES.find((t) => t.type === type);
}

/** 深拷贝工作项模板及其可变数组，避免调用方污染模块级 BUILTIN_TEMPLATES */
export function cloneWorkItemTemplate(
  template: WorkItemTemplate
): WorkItemTemplate {
  return {
    ...template,
    ...(template.defaultTags ? { defaultTags: [...template.defaultTags] } : {}),
    ...(template.checklist ? { checklist: [...template.checklist] } : {}),
    ...(template.riskWarnings
      ? { riskWarnings: [...template.riskWarnings] }
      : {}),
  };
}
