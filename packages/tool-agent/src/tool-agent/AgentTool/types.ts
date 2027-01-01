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
 * AgentTool类型定义
 * 定义Agent工具相关的类型
 */

/**
 * Agent类型
 */
export type AgentType =
  | 'general'
  | 'explore'
  | 'plan'
  | 'verification'
  | 'code-guide'
  | 'statusline-setup'
  // P36（2026-11-02）：分诊角色 —— 只持有「派工/问人/看单/关单」四个工具
  | 'router'
  | 'custom';

/**
 * Agent输入参数
 */
/**
 * 子任务定义（用于方案 7 并行执行）
 */
export interface SubTask {
  /** 任务标识 */
  id?: string;
  /** 任务描述 */
  description: string;
  /** 任务提示词 */
  prompt: string;
  /** Agent类型覆盖 */
  subagent_type?: AgentType;
  /** Agent名称 */
  name?: string;
  /** 模型覆盖 */
  model?: string; // 模型 ID，由配置/模型体系提供（不硬编码）
}

export interface AgentInput {
  /** 任务描述 */
  description: string;
  /** 任务提示 */
  prompt: string;
  /** Agent类型 */
  subagent_type?: AgentType;
  /** 模型覆盖 */
  model?: string; // 模型 ID，由配置/模型体系提供（不硬编码）
  /** 可选的执行超时预算（毫秒；受宿主上限裁剪，缺省读 settings.agentTimeoutMs/env/600s） */
  timeoutMs?: number;
  /**
   * 内部执行关联标识（issue #136）：Coordinator 传入 taskId 作为台账/引擎 run id，
   * 使任务取消能命中同一条运行；不暴露给模型工具参数 schema。
   */
  runId?: string;
  /** 是否后台运行 */
  run_in_background?: boolean;
  /** Agent名称 */
  name?: string;
  /** 权限模式 */
  mode?: 'plan' | 'bypass';
  /** 工作目录 */
  cwd?: string;
  /** 隔离模式 */
  isolation?: 'worktree';
  /** 并行子任务列表（非空时触发方案7并行执行） */
  tasks?: SubTask[];
  /** B-4：并行执行的总目标（verifier/synthesizer 判定基准；缺省回退 description） */
  goal?: string;
  /** B-4：并行执行后开启质量门（verifier 逐 worker 验证；默认 false） */
  verify?: boolean;
  /** B-4：并行执行后开启合成（synthesizer 汇总为单一结果；默认 false） */
  synthesize?: boolean;
  /** Phase 3: 允许的工具名称列表（白名单）。为空或未设置时允许全部工具。 */
  allowedTools?: string[];
  /** Phase 3: 禁用的工具名称列表（黑名单）。优先级低于 allowedTools。 */
  deniedTools?: string[];
}

/**
 * Agent输出结果
 */
export interface AgentOutput {
  /** 任务ID */
  task_id?: string;
  /** Agent名称 */
  name?: string;
  /** 执行结果 */
  result?: string;
  /** 是否完成 */
  completed: boolean;
  /** 错误信息 */
  error?: string;
}

/**
 * Agent 输出的**显示投影**（2026-10-01 子批 A 归位）
 *
 * 原先该形状的 `AgentOutput` 声明在 `tools/AgentTool/UI.tsx` 内 ⇒ ① 造成 `tools`(app)
 * -> `ink`(ui) 倒挂；② 让 `agentDisplay.ts` 必须从 UI 文件取自己的领域形状。
 * 现与领域类型 `AgentOutput` **同址单一来源**（形状不同、名字不同，避免同名不同形误用），
 * 由 `agentDisplay.ts`（同模块）与 UI 组件（经 `@modules/tools/AgentTool/types`）共同引用。
 */
export type AgentDisplayOutput = {
  agentType?: string;
  agentName?: string;
  description?: string;
  result?: string;
  error?: string;
  tokenUsage?: { input: number; output: number };
  duration?: number;
  completed?: boolean;
};

/**
 * Agent进度
 */
export interface AgentProgress {
  /** 进度类型 */
  type: 'progress' | 'complete' | 'error';
  /** 消息 */
  message?: string;
  /** 进度百分比 */
  progress?: number;
  /** 结果 */
  result?: string;
  /** 错误 */
  error?: string;
}

/**
 * Agent配置
 */
export interface AgentConfig {
  /** 默认Agent类型 */
  defaultType: AgentType;
  /** 默认模型 */
  defaultModel?: string;
  /** 最大并发数 */
  maxConcurrentAgents: number;
  /** 超时时间(ms) */
  timeoutMs: number;
  /** 是否允许后台运行 */
  allowBackground: boolean;
}

/**
 * 内置Agent定义
 */
export interface BuiltInAgent {
  /** Agent名称 */
  name: string;
  /** Agent类型 */
  type: AgentType;
  /** 描述 */
  description: string;
  /** 系统提示 */
  systemPrompt?: string;
  /** 是否支持后台运行 */
  supportBackground: boolean;
  /** 默认模型 */
  defaultModel?: string;
}
