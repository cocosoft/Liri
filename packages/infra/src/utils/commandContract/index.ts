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
 * 命令契约 —— 类型定义
 *
 * 2026-12-01（packages 独立化 P2）：自 `app/src/commands/types/index.ts` 整表迁入 infra
 * `utils/commandContract/`（与 `utils/toolContract/` 同法）。动机：`packages/docs` 的
 * API 文档生成器需要 `Command` 类型，留在 app 会让 docs 反向依赖 app/src。
 * 本文件只依赖 infra 自身的 `ToolSandboxLevel` 与 shared 的纯类型，无 app 依赖；
 * app 侧按原路径**再导出**，消费者零改动。
 */

import type { ToolSandboxLevel } from '../toolContract/Tool';
// `CommandContext` / `CommandResult` 已在 `shared/types/command.ts`（纯类型，workspaces 同源）。
import type { CommandContext, CommandResult } from '@shared/types/command';

export type { CommandContext, CommandResult };

/**
 * 命令类型
 */
export type CommandType =
  | 'prompt'
  | 'action'
  | 'tool'
  | 'chat'
  | 'local'
  | 'local-jsx';

/**
 * 命令**来源**（信任边界；方案 §8.4）。
 *
 * - `builtin`：随包分发（`commands/**`、bundled skill 命令）—— 与代码同源，可审计；
 * - `plugin`：外部注册（插件 / 第三方）—— **默认需要审批**（fail-closed）。
 *
 * ⚠️ 与 `loadedFrom` 的分工：`loadedFrom` 是**加载器标识**（`'builtin'` / `'skill'` …，观测用），
 * `source` 是**信任等级**（授权判定用）。二者不可互相替代。
 */
export type CommandSource = 'builtin' | 'plugin';

/**
 * 命令接口
 */
export interface Command {
  /**
   * 命令类型
   */
  type: CommandType;

  /**
   * 命令名称
   */
  name: string;

  /**
   * 命令描述
   */
  description: string;

  /**
   * 是否有用户指定的描述
   */
  hasUserSpecifiedDescription?: boolean;

  /**
   * 命令别名
   */
  aliases?: string[];

  /**
   * 命令标签（搜索过滤用；#1911）。未声明视为无标签。
   */
  tags?: string[];

  /**
   * 参数提示
   */
  argumentHint?: string;

  /**
   * 使用场景
   */
  whenToUse?: string;

  /**
   * 版本
   */
  version?: string;

  /**
   * 是否禁用模型调用
   */
  disableModelInvocation?: boolean;

  /**
   * 是否可由用户调用
   */
  userInvocable?: boolean;

  /**
   * 加载来源
   */
  loadedFrom?: string;

  /**
   * 信任等级（方案 §8.4；缺省视为 `builtin`）。
   *
   * ⚠️ 这是**权限元数据**，不是观测字段 —— 授权判定必须读它（或注册表的派生方法
   * `CommandRegistry.requiresApproval()`），**不得**用 `loadedFrom` 字符串代替（CS02）。
   */
  source?: CommandSource;

  /**
   * 沙箱级别（与 `Tool` 同域，取值复用 `ToolSandboxLevel`）。
   *
   * 命令此前**一个权限元数据都没有**（方案 §8.4）；该字段供执行侧按级别限域
   * （`execution` ⇒ 需沙箱；`readonly` ⇒ 只读域）。未声明 ⇒ 由调用方按"未知"保守处理。
   */
  sandboxLevel?: ToolSandboxLevel;

  /**
   * 是否需要用户审批。
   *
   * 缺省语义（**fail-closed**，见 `CommandRegistry.requiresApproval()`）：
   * `source === 'plugin'` ⇒ `true`；否则 `false`（内置命令与代码同源）。
   */
  requiresApproval?: boolean;

  /**
   * 是否隐藏
   */
  isHidden?: boolean;

  /**
   * 加载命令实现
   */
  load?: () => Promise<CommandImplementation>;

  /**
   * 获取命令提示 (内联实现)
   */
  getPromptForCommand?: (
    args: string,
    context?: Record<string, unknown>
  ) => string | Promise<Array<{ type: string; text: string }>>;
}

/**
 * 命令实现接口
 */
export interface CommandImplementation {
  /**
   * 获取命令提示
   */
  getPromptForCommand?: (
    args: string,
    context?: Record<string, unknown>
  ) => string | Promise<Array<{ type: string; text: string }>>;

  /**
   * 执行命令
   */
  execute?: (args: string, context: CommandContext) => Promise<CommandResult>;

  /**
   * 调用命令 (别名)
   */
  call?: (args: string, context: CommandContext) => Promise<unknown>;

  /**
   * 验证命令参数
   */
  validate?: (args: string) => CommandValidationResult;
}

/**
 * 命令上下文（定义与导出见 `shared/types/command.ts`，本文件顶部已再导出）
 */

/**
 * 命令结果（定义与导出见 `shared/types/command.ts`，本文件顶部已再导出）
 */

/**
 * 命令参数校验结果
 *
 * 2026-12-01 迁入 infra 时由 `ValidationResult` 改名（与 `ToolValidationResult` 同法）：
 * 原字段 `{ valid, error?, suggestions? }` 与 `infra/common/types.ts` 的
 * `ValidationResult`（`{ valid, errors, warnings?, missing? }`）结构不同但**同名** ⇒
 * infra 双包同名导出门禁（R4）拒绝。全仓无该命令类型的消费方（仅本文件内部使用）。
 */
export interface CommandValidationResult {
  /**
   * 是否有效
   */
  valid: boolean;

  /**
   * 错误信息
   */
  error?: string;

  /**
   * 建议
   */
  suggestions?: string[];
}

/**
 * 命令加载器接口
 */
export interface CommandLoader {
  /**
   * 加载命令
   */
  loadCommands(): Promise<Command[]>;

  /**
   * 获取来源
   */
  getSource(): string;
}

/**
 * 命令加载结果
 */
export interface LoadResult {
  /**
   * 成功加载的命令
   */
  commands: Command[];
  /**
   * 加载错误
   */
  errors: { name: string; error: string }[];
}

/**
 * 命令加载状态
 */
export interface CommandLoadStatus {
  /**
   * 已加载的命令名称
   */
  loaded: string[];
  /**
   * 加载失败的命令名称
   */
  failed: { name: string; error: string }[];
}

/**
 * Local命令结果类型（来自CC源码）
 */
export type LocalCommandResult =
  | { type: 'text'; value: string }
  | { type: 'compact'; compactionResult: unknown; displayText?: string }
  | { type: 'skip' };

/**
 * 命令选项定义
 */
export interface CommandOption {
  /**
   * 选项名称
   */
  name: string;
  /**
   * 短名称（单字母）
   */
  shortName?: string;
  /**
   * 选项标志（如 --name, -n）
   */
  flags?: string;
  /**
   * 选项描述
   */
  description: string;
  /**
   * 是否必需
   */
  required?: boolean;
  /**
   * 默认值
   */
  defaultValue?: string | boolean | number;
  /**
   * 选项类型
   */
  type?: 'string' | 'boolean' | 'number';
}

/**
 * 解析后的命令
 */
export interface ParsedCommand {
  /**
   * 命令名称
   */
  name: string;
  /**
   * 位置参数
   */
  args: string[];
  /**
   * 选项
   */
  options: Record<string, string | boolean | number>;
  /**
   * 原始输入
   */
  raw: string;
  /**
   * 子命令名称
   */
  subcommand?: string;
}

// 扩展Command接口（添加CC源码中的关键字段）
declare module './index' {
  interface Command {
    isEnabled?: () => boolean | Promise<boolean>; // 条件启用（允许异步探测，如 `git rev-parse`）
    availability?: string[]; // 可用性要求
    supportsNonInteractive?: boolean; // 非交互支持
    allowedTools?: string[]; // 允许的工具
    progressMessage?: string; // 进度消息
    contentLength?: number; // 内容长度
    kind?: string; // 种类（如'workflow'）
    pluginInfo?: {
      // 插件信息
      pluginManifest: unknown;
      repository: string;
    };
  }
}
