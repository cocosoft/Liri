/**
 * MIT License
 * Copyright (c) 2026 190615273@qq.com
 *
 * 命令执行契约 —— 类型定义
 *
 * 2026-12-01（packages 独立化 P2）：自 `app/src/commands/types/index.ts` 整表下沉 `shared/`。
 * 动机：`packages/workspaces` 的命令实现（`commands/{session,query,lifecycle}.ts`）只需要
 * `CommandContext` / `CommandResult` 两个**纯类型**，却要反向 `import '@modules/commands'`
 * （app/src）⇒ workspaces 无法独立编译。
 *
 * 纯类型整表下沉（无值、无 app 依赖）→ 单一份定义；app 侧按原路径再导出，消费者零改动。
 */

/**
 * 命令上下文
 */
export interface CommandContext {
  /**
   * 会话ID
   */
  sessionId?: string;

  /**
   * 用户ID
   */
  userId?: string;

  /**
   * 项目ID
   */
  projectId?: string;

  /**
   * 当前工作目录
   *
   * CLI/REPL 语义：用户当前 Shell 目录（用户视角），命令内可
   * `context.cwd || process.cwd()`。它**不等于**聊天工具的会话 cwd
   * （`ToolUseContext.options.cwd`，由会话工作区 / 项目 sandboxPath 解析），
   * 不可用作工具路径边界或沙箱判定依据。
   */
  cwd?: string;

  /**
   * 环境变量
   */
  environment?: Record<string, string>;

  /**
   * 聊天管理器
   */
  chatManager?: unknown;

  /**
   * 插件管理器
   */
  pluginManager?: unknown;

  /**
   * 工具管理器
   */
  toolManager?: unknown;

  /**
   * AI 服务（用于需要 AI 交互的命令）
   */
  aiService?: unknown;

  /**
   * 模型管理器（用于模型相关命令）
   */
  modelManager?: unknown;

  /**
   * 成本管理器（用于成本相关命令）
   */
  costManager?: unknown;

  /**
   * 权限管理器（用于权限相关命令）
   */
  permissionManager?: unknown;

  /**
   * 完成回调
   */
  onDone?: (message: string, options?: Record<string, unknown>) => void;

  /**
   * 消息列表（供命令访问当前会话消息）
   */
  messages?: unknown[];

  /**
   * 命令选项（用于解析后的选项）
   */
  options?: Record<string, unknown>;

  /** #2488：超时/取消信号（executeWithTimeout 派生 AbortController） */
  abortSignal?: AbortSignal;
  abortController?: AbortController;

  /**
   * REPL 的 readline 接口（交互式命令用于暂停/恢复输入）
   */
  replReadline?: import('readline').Interface;

  /**
   * 停止加载动画的回调（交互式命令在接管输出前调用）
   */
  stopLoading?: () => void;
}

/**
 * 命令结果
 */
export interface CommandResult {
  /**
   * 结果类型
   */
  type?: 'text' | 'skip' | 'system' | 'error' | string;

  /**
   * 结果值
   */
  value?: string;

  /**
   * 是否成功
   */
  success?: boolean;

  /**
   * 消息
   */
  message?: string;

  /**
   * 数据
   */
  data?: unknown;

  /**
   * 错误信息
   */
  error?: string;

  /**
   * 结构化失败原因码（供调用方做状态分类，禁止匹配 error/message 文案）
   */
  reason?: string;

  /**
   * 显示选项
   */
  display?: string;
}
