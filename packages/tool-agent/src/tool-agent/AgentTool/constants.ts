/**
 * AgentTool常量定义
 */

// P36（2026-11-02）：分诊角色的提示词与白名单同源（`routerRole.ts` 只依赖类型 ⇒ 无运行时环）
import { ROUTER_SYSTEM_PROMPT } from './routerRole';

/**
 * AgentTool名称
 */
export const AGENT_TOOL_NAME = 'agent';

/**
 * 传统AgentTool名称(向后兼容)
 */
export const LEGACY_AGENT_TOOL_NAME = 'Task';

/**
 * U-03（2026-11-23）：`agent` 的模型可见出参结构 —— `data` 恒为字符串
 * （子代理最终答复 / 后台派工回执；失败分支 `data: null`，无载荷不校验）。
 */
export const AGENT_OUTPUT_JSON_SCHEMA: Record<string, unknown> = {
  type: 'string',
  description:
    '子代理的最终答复文本；后台派工为「任务已启动」回执；失败分支无 data',
};

/**
 * 验证Agent类型（P1-1 下沉至 infra 常量，跨包共享；此处保留转发）
 */
import { VERIFICATION_AGENT_TYPE } from '@openliri/infra/constants/agentTypes';
export { VERIFICATION_AGENT_TYPE };

/**
 * 内置Agent类型 - 一次性执行并返回报告
 */
export const ONE_SHOT_BUILTIN_AGENT_TYPES: ReadonlySet<string> = new Set([
  'Explore',
  'Plan',
]);

/**
 * Agent搜索提示
 */
export const AGENT_SEARCH_HINT = 'create agent task subagent';

/**
 * 内置Agent定义
 */
export const BUILTIN_AGENTS = {
  general: {
    name: 'General',
    type: 'general' as const,
    description: 'General purpose agent for various tasks',
    supportBackground: true,
  },
  explore: {
    name: 'Explore',
    type: 'explore' as const,
    description: 'Explore codebase and gather information',
    supportBackground: true,
  },
  plan: {
    name: 'Plan',
    type: 'plan' as const,
    description: 'Create a plan for implementing a feature or fix',
    supportBackground: false,
  },
  verification: {
    name: 'Verification',
    type: 'verification' as const,
    description: 'Verify code changes or test results',
    supportBackground: true,
  },
  'code-guide': {
    name: 'Code Guide',
    type: 'code-guide' as const,
    description: 'Code review and best practices guidance',
    supportBackground: true,
  },
  'statusline-setup': {
    name: 'StatusLine',
    type: 'statusline-setup' as const,
    description: 'Configure terminal status line display',
    supportBackground: false,
  },
  // P36（2026-11-02）：分诊角色 —— 工具面在 `routerRole.ts` 用**白名单**裁到 4 个
  router: {
    name: 'Router',
    type: 'router' as const,
    description: 'Triage only: delegate, ask human, read/close tickets',
    supportBackground: false,
    systemPrompt: ROUTER_SYSTEM_PROMPT,
  },
};

/**
 * 内置 Agent **类型名**列表 —— 真源 = {@link BUILTIN_AGENTS} 的**键**（不另抄一份名单）。
 *
 * 消费方：CLI `agent` / `agents` 两个命令的帮助文本与 `--type` 校验（原各自内联同值数组
 * ⇒ 同名常量重复；改由本真源派生，新增内置类型时两侧自动一致）。
 */
export const AGENT_TYPES = Object.keys(BUILTIN_AGENTS);
