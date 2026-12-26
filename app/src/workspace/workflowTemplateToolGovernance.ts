// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * `workflow:run-template` 治理声明（单一事实源，2026-12-02）
 *
 * ## 为什么单独放叶子模块
 * 工具本体（`workflowTemplateTool.ts`）依赖 workflow seam / store，`gen-tool-governance`
 * 不能实例化它；而矩阵必须覆盖**运行期注册工具**（治理方案 §8：100% 覆盖）。
 * 把名字与治理声明下沉到零依赖叶子模块后：
 * - 工具注册用同一份声明广播 `registerRuntimeToolMeta`；
 * - 矩阵生成器静态读取本模块追加一行（不跑运行期装配）。
 *
 * 风险按 `riskClassFor` 分档：`list` = read / `run` = write，故 `riskPerAction: true`。
 */
import type { ModuleToolGovernance } from '../tools/moduleToolGovernance';

/** 运行期注册名（与 `globalToolManager.registerTool` 一致） */
export const WORKFLOW_TEMPLATE_TOOL_NAME = 'workflow:run-template';

/** 模板管理与校验工具（Phase 1 Task 1-4） */
export const WORKFLOW_TEMPLATE_MANAGE_TOOL_NAME = 'workflow:manage-template';

/** 治理声明（`run` 会执行用户模板，保守按 write 记；`list` 由 riskClassFor 降为 read） */
export const WORKFLOW_TEMPLATE_TOOL_GOVERNANCE: ModuleToolGovernance = {
  name: WORKFLOW_TEMPLATE_TOOL_NAME,
  module: 'workspace',
  pack: 'workspace',
  riskClass: 'write',
  riskPerAction: true,
  readOnly: false,
  effect: { idempotent: false, sideEffect: 'local' },
  destructive: false,
};

/** 模板管理工具治理声明（list/get/validate=read；create/update/delete=write） */
export const WORKFLOW_TEMPLATE_MANAGE_GOVERNANCE: ModuleToolGovernance = {
  name: WORKFLOW_TEMPLATE_MANAGE_TOOL_NAME,
  module: 'workspace',
  pack: 'workspace',
  riskClass: 'write',
  riskPerAction: true,
  readOnly: false,
  effect: { idempotent: false, sideEffect: 'local' },
  destructive: false,
};
