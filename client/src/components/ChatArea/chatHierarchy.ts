// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话信息层级策略（P3-3，2026-12-21）
 *
 * 单一事实源地定义每类内容属于哪一级：
 * - primary：用户消息、最终回复、审批/提问、可行动交付物 —— 默认可见；
 * - process：思考、工具调用、计划/待办摘要、工作流阶段 —— 默认折叠；
 * - debug：内部诊断、压缩/水位/轨迹等运行细节 —— 默认收起，仅在详情中展开。
 */

export type ChatInfoTier = "primary" | "process" | "debug";

const PRIMARY_BLOCK_TYPES = new Set([
  "text",
  "question",
  "inbox",
  "deliverable",
  "diff",
]);

const PROCESS_BLOCK_TYPES = new Set([
  "thinking",
  "tool_call",
  "status",
  "progress",
  "task_decomposition",
  "todo",
  "task",
  "doc_workflow",
  "pdca_workflow",
  "workflow_run",
  "code_run",
]);

export function classifyChatBlockTier(blockType: string): ChatInfoTier {
  if (PRIMARY_BLOCK_TYPES.has(blockType)) return "primary";
  if (PROCESS_BLOCK_TYPES.has(blockType)) return "process";
  return "debug";
}

/** 默认展开策略：主信息可见；过程信息与调试信息默认折叠（流式/待审理由具体组件特殊处理） */
export function isTierVisibleByDefault(tier: ChatInfoTier): boolean {
  return tier === "primary";
}

/** 异常/阻塞卡片的动作入口应由主信息层承载 */
export function shouldExposeAction(tier: ChatInfoTier): boolean {
  return tier === "primary";
}
