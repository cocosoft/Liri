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
 * 工具轮次上限统一解析（调用方分级基础，对标 cc_code 2026-09-01）
 *
 * 调用方分级语义（单一事实来源，供各循环引用，避免上限分散在各文件）：
 * - 主对话（chat）：基础阈值 30（env MAX_TAOR_TURNS / MAX_TOOL_TURNS 可覆盖）
 *   + 动态扩容（未完成 todo × DYNAMIC_TURNS_PER_PENDING_TODO + 探索续期，
 *   硬顶 MAX_DYNAMIC_TOOL_TURNS_CAP）——动态计算在 ReActToolLoop 内部（chat 主循环路径）
 * - 子代理（subagent）：默认 200（DEFAULT_SUBAGENT_MAX_TURNS，2026-09-01 决策 3 由 50 上调）
 * - 后台任务/压缩：各自定值（如压缩 =1，不在此管理）
 *
 * 2026-08-30 循环治理背景：基础阈值曾 300→30 以拦截工具死循环；
 * 死循环拦截已由 LoopDetector（同调用同结果/连续无工具/文件 IO 循环）承担，
 * 本模块仅管理轮次上限的单一事实来源，避免各文件各自 parseInt env。
 *
 * 双路径上限意图说明（L9，2026-09-06 记录，勿误改）：
 * - 流式主路径（ReActToolLoop）：基础 30 + 动态扩容 ≤500（见本文件常量）——
 *   面向"单条消息 → 工具循环 → 交付"的交互粒度，低基数 + 按 todo/**探索续期**动态扩容
 *   （续期收支比 1:1：每消耗满基础轮次续期基础轮次，硬顶 500 为真实止损点）；
 * - batch（TAORLoop / PDCA 步骤 / PDL）：固定 300（TAORLoop.ts 默认 maxTurns，
 *   env MAX_TAOR_TURNS 覆盖）——面向"一步骤长跑/多步委托"的批处理粒度，预算更高且恒定；
 * - 子代理（SubAgentEngine）：200（本文件 DEFAULT_SUBAGENT_MAX_TURNS）。
 * 三者基数不同是有意的路径设计（交互响应性 vs 步骤吞吐 vs 子任务隔离），
 * 统一基数需双跑对照验证后才可评估（对标报告 L9 决策：短期不动）。
 */
import { getRuntimeConfig } from '@openliri/infra/config';
import { resolveChatModePolicy } from './chatModePolicy.js';

/** 主对话基础轮次阈值默认值（2026-08-30 循环治理：防死循环，30 覆盖正常多轮任务） */
export const DEFAULT_BASE_TOOL_TURNS = 30;
/** 动态扩容：每 1 个未完成 todo task 增加的轮次（对标 PDCA max(20, steps*5)） */
export const DYNAMIC_TURNS_PER_PENDING_TODO = 5;
/** P10（2026-09-01）：无 todo 但涉及外部获取/技能探索的任务额外扩容轮次——
 *  此类任务需要多轮尝试（抓取→失败→换源→查询→求助），基础 30 轮偏紧。 */
export const EXTERNAL_FETCH_EXPANSION_TURNS = 20;
/** 动态扩容硬顶（防失控兜底；续期机制下为**真实止损点**，见 ReActToolLoop 续期说明） */
export const MAX_DYNAMIC_TOOL_TURNS_CAP = 500;
/**
 * 子代理默认最大轮次（SubAgentEngine，调用方分级，对标 cc_code fork 子代理 200；
 * 2026-09-01 决策 3 落地 50→200）。
 *
 * 2026-12-04：定义收口到 `@openliri/infra/constants`（packages 侧也可直接引用），
 * 本文件仅**转出口**保持既有公开面，不另存一份值。
 */
export { DEFAULT_SUBAGENT_MAX_TURNS } from '@openliri/infra/constants';

/**
 * 解析主对话基础轮次阈值：
 * env MAX_TAOR_TURNS || MAX_TOOL_TURNS 显式配置最高优先级（合法时），否则默认 30。
 */
export function resolveBaseToolTurns(): number {
  const env =
    getRuntimeConfig<string>('chat.maxTaorTurns') ||
    getRuntimeConfig<string>('chat.maxToolTurns');
  if (env) {
    const val = parseInt(env, 10);
    if (!isNaN(val) && val > 0) return val;
  }
  return DEFAULT_BASE_TOOL_TURNS;
}

/**
 * P1（2026-11-04）：按会话 `chatMode` 放大**主对话**轮次上限。
 *
 * 映射表唯一事实源在 `chatModePolicy`：`deep` / `code` ⇒ ×2，其余 ×1（含缺失/脏值 ⇒ auto）。
 * 只作用于主对话两条循环的入口（流式 ReAct / TAOR 上下文）；子代理与 PDCA 步骤的基数
 * 各有独立语义（见文件头），**不**经过这里，避免模式旋钮误伤批处理预算。
 *
 * @param baseTurns 基础阈值（调用方传入 `host.MAX_TOOL_TURNS` 或 `resolveBaseToolTurns()`）
 * @param chatMode 会话 `metadata.chatMode`
 */
export function resolveChatModeToolTurns(
  baseTurns: number,
  chatMode: unknown
): number {
  const { turnMultiplier } = resolveChatModePolicy(chatMode);
  return turnMultiplier > 1 ? baseTurns * turnMultiplier : baseTurns;
}
