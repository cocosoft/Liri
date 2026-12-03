// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话侧工具定义（E 批外移，2026-11-05）
 *
 * 从 `ChatManager` 迁出的静态 `ToolDefinition` 常量（纯数据，无宿主依赖）：
 * - `SESSION_LOOKUP_TOOL`：按事件区间取回被切早期原文（C 阶段 2026-09-02，P1，C 详设 §4）。
 *
 * 同时删除两个**零引用**的私有静态定义（`QUERY_TOOL_GET_RESULT` / `QUERY_TOOL_LIST_CALLS`，
 * 与 `orchestrator/toolErrorMessages` 同类：定义后从未注册/调用 —— CD01–CD06 核查：
 * 静态引用 0、无动态导入、注册表无同名项）。
 */

import type { ToolDefinition } from '@modules/ai';
import type { ModuleToolGovernance } from '../../tools/moduleToolGovernance';
import { registerRuntimeToolMeta } from '../../tools/runtimeToolMeta';

/**
 * C 阶段（2026-09-02，P1，C 详设 §4）：session_lookup — 按事件区间取回被切早期原文。
 * 分页（每页 ≤2K tokens，nextFromSeq 续页），只读，仅限当前会话。
 */
export const SESSION_LOOKUP_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'session_lookup',
    description:
      '取回当前会话中较早的原始对话记录（当上下文压缩/分层未携带早期内容时使用）。支持按事件序号（fromSeq）或从会话开头（offset）分页取回，每页约 2000 tokens；返回的 nextFromSeq 可继续翻页直到取完。',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '当前会话 id' },
        fromSeq: {
          type: 'number',
          description:
            '起始事件序号（上一页返回的 nextFromSeq）。不传则从会话开头或按 offset 定位。',
        },
        toSeq: {
          type: 'number',
          description: '可选，截止事件序号（默认取至一页容量）。',
        },
        offset: {
          type: 'number',
          description:
            '可选，从会话开头跳过的事件条数（与 fromSeq 二选一，用于从头翻页）。',
        },
        limit: {
          type: 'number',
          description: '可选，本页最大事件条数（默认按 token 预算自动折算）。',
        },
      },
      required: [],
    },
  },
};

/**
 * `get_tool_result` — 按 `tool_call_id` 取回工具完整结果（本地短路，不经注册表/权限链）。
 *
 * 2026-12-03：原 schema 声明 `properties: {}`，但实现读取 `tool_call_id`（`localQueryTools.ts`）
 * ⇒ 声明与实现不一致（模型不知道要传什么）。此处补齐参数并与实现同源。
 */
export const GET_TOOL_RESULT_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'get_tool_result',
    description:
      '按 tool_call_id 获取一次工具调用的完整结果（结果被截断或需要原始载荷时使用）。',
    parameters: {
      type: 'object',
      properties: {
        tool_call_id: {
          type: 'string',
          description: '要取回结果的工具调用 id（来自工具调用记录）。',
        },
      },
      required: ['tool_call_id'],
    },
  },
};

/**
 * `list_tool_calls` — 列出当前会话/指定轮次的工具调用（本地短路，不经注册表/权限链）。
 *
 * 2026-12-03：补齐 `round` / `sessionId` 声明（实现已读取这两个参数）。
 */
export const LIST_TOOL_CALLS_TOOL: ToolDefinition = {
  type: 'function',
  function: {
    name: 'list_tool_calls',
    description:
      '列出当前会话或指定轮次的工具调用（含 toolCallId / 工具名 / 轮次 / 是否出错），用于定位后再调用 get_tool_result 取回结果。',
    parameters: {
      type: 'object',
      properties: {
        round: {
          type: 'number',
          description: '可选，只列出指定轮次；不传则列出当前会话全部调用。',
        },
        sessionId: {
          type: 'string',
          description: '可选，会话 id；缺省为当前会话。',
        },
      },
      required: [],
    },
  },
};

/**
 * 本地查询工具治理声明（2026-12-03）。
 *
 * 这三个工具由执行入口**短路返回**，不注册进 `ToolRegistry`、也不经过权限链 ⇒
 * 此前完全不在 `/v1/tools`、治理矩阵与可见性报表内（"模型可见但未治理"）。
 * 统一在此声明其只读风险，供 `gen-tool-governance` 生成矩阵行。
 */
export const LOCAL_QUERY_TOOL_GOVERNANCE: readonly ModuleToolGovernance[] = [
  {
    name: 'session_lookup',
    module: 'chat',
    pack: 'context-engine',
    category: 'session',
    riskClass: 'read',
    readOnly: true,
    effect: { idempotent: true, sideEffect: 'none' },
  },
  {
    name: 'get_tool_result',
    module: 'chat',
    pack: 'context-engine',
    category: 'session',
    riskClass: 'read',
    readOnly: true,
    effect: { idempotent: true, sideEffect: 'none' },
  },
  {
    name: 'list_tool_calls',
    module: 'chat',
    pack: 'context-engine',
    category: 'session',
    riskClass: 'read',
    readOnly: true,
    effect: { idempotent: true, sideEffect: 'none' },
  },
];

/**
 * 广播本地查询工具的运行期元数据（启动时调用一次，幂等）。
 *
 * 这些工具不在 `ToolRegistry` 内 ⇒ 可见性报表的遍历域看不到它们；
 * 登记元数据后至少能显示风险/类别，并标注「当前未加载」（覆写无效）——如实反映其短路属性。
 */
export function registerLocalQueryToolMeta(): void {
  for (const gov of LOCAL_QUERY_TOOL_GOVERNANCE) {
    registerRuntimeToolMeta(gov.name, {
      category: gov.category ?? 'session',
      pack: gov.pack ?? 'context-engine',
      riskClass: gov.riskClass,
      readOnly: gov.readOnly,
    });
  }
}
