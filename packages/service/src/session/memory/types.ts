// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话记忆类型契约
 *
 * T-①07（A5 记忆分层收敛）T1-7 后续 · 类型下沉：这三个类型原先声明在
 * `SessionMemoryManager.ts`（实现模块）内，导致 `SessionMemoryPort.ts`（端口）需
 * `import type` **回指实现模块**。本文件把它们下沉为独立模块 ⇒ 端口与实现
 * **共同依赖**本文件，端口不再依赖实现（消除"端口 → 实现"的类型方向倒挂）。
 *
 * 消费方：`SessionMemoryManager.ts`（实现）· `SessionMemoryPort.ts`（端口）。
 */

/** 记忆项（结构化） */
export interface MemoryItem {
  type:
    | 'discussion'
    | 'decision'
    | 'file_change'
    | 'code_reference'
    | 'todo'
    | 'session_summary';
  content: string;
}

/** 记忆文件内容结构 */
export interface SessionMemory {
  /** 会话 ID */
  sessionId: string;
  /** 最后更新时间 */
  updatedAt: string;
  /** 累计处理（自上次提炼以来**新增**）的 token 数 */
  processedTokens: number;
  /** 累计工具调用次数 */
  processedToolCalls: number;
  /**
   * 上次累计时的上下文大小（prompt tokens）。
   *
   * 上游每轮拿到的是**整段上下文**的 `prompt_tokens`（不是本轮新增量）；直接累加会把
   * 历史重复计数 ⇒ 上下文一旦 ≥ 阈值就每轮触发提炼（2026-12-03 真机
   * `session_mx750bpp9ba2bf2918`：连续两轮各提炼一次）。故按与上次的差值累计。
   */
  lastPromptTokens: number;
  /** 记忆项列表 */
  items: MemoryItem[];
}

/** appendToMemory 可选项（B19 / P2-6） */
export interface AppendMemoryOptions {
  /**
   * 是否重置累计计数（默认 true，用于真正的提炼完成）。
   * `false` 用于摘要上卷/普通追加：保留已累计的 processedTokens/processedToolCalls 头，
   * 且与磁盘已有值取 max，保证计数单调不减。
   */
  resetProgress?: boolean;
}

/** 提炼输入 */
export interface ExtractionInput {
  /** 用户消息内容 */
  userMessage: string;
  /** 助手回复内容 */
  assistantResponse: string;
  /** 本轮请求的上下文 token 数（`prompt_tokens`，用于计算新增量） */
  tokens: number;
  /** 本轮工具调用次数 */
  toolCalls: number;
}
