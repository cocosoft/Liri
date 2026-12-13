/**
 * 风险分级引擎 — 借鉴 OpenWorker 五级风险模型
 *
 * 用于 PermissionChecker 在决策时进行声明式风险判断，
 * 替代工具名硬编码的分支逻辑。
 *
 * PR-0（2026-10-23）：本文件属 **permission（infra）**，**禁止**反向依赖 `tools/`（R00-001）。
 * 结构化派生（`TOOL_EFFECTS` + `sandboxLevel`）由工具自己经 `Tool.getRiskClass?()` 完成；
 * 本层只做"声明优先 + 兜底"。
 */

import type { ToolRiskClass } from '@openliri/infra/utils/toolContract/Tool';

/**
 * 参与风险判定的最小工具形状（结构性；**不依赖** `tools/` 的类型）。
 */
export interface RiskDeclaringTool {
  name: string;
  riskClass?: ToolRiskClass;
  riskClassFor?(input: Record<string, unknown>): ToolRiskClass | undefined;
  /** 由工具实现侧派生（`BaseTool` 已实现；可结合 `TOOL_EFFECTS` / `sandboxLevel`） */
  getRiskClass?(input?: Record<string, unknown>): ToolRiskClass;
  isReadOnly?(input?: Record<string, unknown>): boolean;
  /**
   * 2026-12-13：实例声明「破坏性」（删除类）。仅供权限层按高风险收口，
   * **不**参与档位解析（档位仍由上面三项声明决定）。
   */
  isDestructive?(input?: Record<string, unknown>): boolean;
}

export enum RiskClass {
  /** 只读查询 — 读文件、搜索 → 自动放行，不进 Inbox */
  READ = 'read',
  /** 写本地 — 写文件、编辑 → 无人值守时进 Inbox，否则弹窗确认 */
  WRITE_LOCAL = 'write',
  /** 命令执行 — 运行脚本 → 始终进 Inbox（无人值守也不自动放行） */
  SHELL = 'shell',
  /** 外部写入 — 发消息、发邮件 → 进 Inbox + 可设 standing rule */
  EXTERNAL = 'external',
  /** 纯对话 — 普通聊天 → 完全放行 */
  DISCUSS = 'discuss',
  /**
   * PR-0（2026-10-23）：**未声明**风险类别。
   *
   * 语义：不降低安全性 —— 决策仍为 `ask`（与 SHELL 同等保守），但文案与 UI 明确标注
   * "该工具未声明风险类别"，并给出"加入黑/白名单"入口；**禁止**把它当作可自动放行的档位。
   */
  UNDECLARED = 'undeclared',
}

/**
 * 根据工具名推断风险等级（**仅过渡兜底**）。
 *
 * @deprecated PR-0（2026-10-23）：**禁止新增调用**。风险必须来自工具声明
 *   （`riskClass` / `riskClassFor`）或结构化派生（`TOOL_EFFECTS` + `sandboxLevel`），
 *   见 `tools/toolRiskClass.ts` 与 `resolveRiskClass()`。
 *   本函数仅保留给"只拿得到工具名"的过渡调用点（如 Inbox 卡片的风险文案），
 *   待这些调用点改传工具对象后删除。
 *
 * 已知缺陷（实证）：`pdf` 不匹配任何关键词 ⇒ 落 `SHELL` ⇒ 只读工具每次都要审批。
 */
export function inferRiskClass(toolName: string): RiskClass {
  const lower = toolName.toLowerCase();

  // 只读工具
  if (
    lower.includes('read') ||
    lower.includes('search') ||
    lower.includes('grep') ||
    lower.includes('glob') ||
    lower.includes('list') ||
    lower.includes('get') ||
    lower.includes('fetch') ||
    lower.includes('view') ||
    lower.includes('preview')
  ) {
    return RiskClass.READ;
  }

  // 写本地工具
  if (
    lower.includes('write') ||
    lower.includes('edit') ||
    lower.includes('create') ||
    lower.includes('save') ||
    lower.includes('delete') ||
    lower.includes('remove') ||
    lower.includes('replace') ||
    lower.includes('update')
  ) {
    return RiskClass.WRITE_LOCAL;
  }

  // Shell 工具
  if (
    lower.includes('bash') ||
    lower.includes('shell') ||
    lower.includes('exec') ||
    lower.includes('run') ||
    lower.includes('command') ||
    lower.includes('powershell')
  ) {
    return RiskClass.SHELL;
  }

  // 外部发送工具
  if (
    lower.includes('send') ||
    lower.includes('message') ||
    lower.includes('notify') ||
    lower.includes('email') ||
    lower.includes('publish') ||
    lower.includes('post')
  ) {
    return RiskClass.EXTERNAL;
  }

  // 默认：最保守（SHELL）
  return RiskClass.SHELL;
}

/** `ToolRiskClass`（utils 层字符串联合）→ `RiskClass`（权限枚举）的同值映射 */
const RISK_CLASS_BY_DECLARATION: Record<ToolRiskClass, RiskClass> = {
  read: RiskClass.READ,
  write: RiskClass.WRITE_LOCAL,
  shell: RiskClass.SHELL,
  external: RiskClass.EXTERNAL,
  discuss: RiskClass.DISCUSS,
  undeclared: RiskClass.UNDECLARED,
};

/**
 * 运行期风险声明解析端口（2026-12-13，CD01–CD06 取证后新增）
 *
 * ## 为什么需要
 * `media_*` 等**运行期注册**的工具既不在 `TOOL_EFFECTS`（`Record<ToolName,…>`，只覆盖内建名），
 * 也没有实例级 `riskClass`；而模块治理表（`MEDIA_TOOL_GOVERNANCE`）里明明写了 `read`。
 * 权限层读不到 ⇒ 一律 `UNDECLARED` ⇒ **只读工具每次调用都进 Inbox**
 * （真机实证：`media_info` / `media_qr_decode` 均返回「需要用户批准 (risk: undeclared)」）。
 *
 * ## 分层约束
 * `permission`（infra）**不得**反向依赖 `tools/`（R00-001）⇒ 这里只留**注入点**：
 * 单一事实源仍是模块治理表，由 app 组合根把 `runtimeToolMeta`（治理表的运行期镜像）接进来。
 * 与 `toolDeclarationResolver` 同一范式（按名读取 + 未注入即不判定）。
 *
 * ## 边界
 * 未注入 / 未登记 / 抛错 ⇒ `undefined`（调用方继续按未声明处理，**不猜**）。
 */
export interface RuntimeRiskDeclaration {
  riskClass: ToolRiskClass;
  /**
   * 破坏性（删除类）：权限层按**高风险**询问，不随 `default` 档「无规则即放行」放行。
   * 事实源同治理表（`ModuleToolGovernance.destructive`）。
   */
  destructive?: boolean;
}

export type RuntimeRiskDeclarationResolver = (
  toolName: string
) => RuntimeRiskDeclaration | undefined;

let _runtimeRiskResolver: RuntimeRiskDeclarationResolver | null = null;

/** 注入解析器（app 组合根调用；重复调用以后者为准；传 `null` 卸载） */
export function setRuntimeRiskDeclarationResolver(
  resolver: RuntimeRiskDeclarationResolver | null
): void {
  _runtimeRiskResolver = resolver;
}

/** 按工具名读取运行期风险声明（未注入 / 未登记 / 抛错 ⇒ `undefined`） */
export function resolveRuntimeRiskDeclaration(
  toolName: string
): RuntimeRiskDeclaration | undefined {
  if (!_runtimeRiskResolver) return undefined;
  try {
    return _runtimeRiskResolver(toolName);
  } catch {
    // @ignore-catch — 读取失败按"读不到声明"处理（fail-closed 方向：仍询问）
    return undefined;
  }
}

/** 运行期声明是否标记为破坏性（删除类 ⇒ 必须人工确认） */
export function isRuntimeRiskDestructive(toolName: string): boolean {
  return resolveRuntimeRiskDeclaration(toolName)?.destructive === true;
}

/**
 * 实例声明是否“破坏性”（删除类）
 *
 * 与 `isRuntimeRiskDestructive` 同口径，补齐**内建实例工具**（如 `knowledge_delete`）：
 * 它们不在治理表（无需运行期登记），破坏性写在工具对象自身的 `isDestructive()` 上。
 * 此前权限层只读运行期登记 ⇒ 这类工具解析为 `write` 后被「无规则即放行」静默放行。
 *
 * 自报异常 ⇒ `false`（不改变档位；档位仍由 `resolveRiskClass` 决定，fail-closed 方向不变）。
 */
export function isDeclarationDestructive(
  declaration: RiskDeclaringTool,
  input: Record<string, unknown> = {}
): boolean {
  if (typeof declaration.isDestructive !== 'function') return false;
  try {
    return declaration.isDestructive(input) === true;
  } catch {
    // @ignore-catch — 自报异常按"未声明破坏性"处理（不额外放宽：档位仍按声明解析）
    return false;
  }
}

/**
 * 解析本次调用的风险类别（PR-0，**统一入口**）。
 *
 * 优先级：`riskClassFor(input)` > `riskClass` > `tool.getRiskClass(input)`
 * （由工具侧结合 `TOOL_EFFECTS`/`sandboxLevel` 派生）> 运行期声明（按工具名）
 * > `UNDECLARED`。
 *
 * **自报 `isReadOnly` 不参与判定**（§13.4 ①，2026-11-27）：它是工具自述，不是风险声明；
 * 动态工具（MCP / 插件）必须在自己包装器的 `getRiskClass()` 里显式声明。
 *
 * - 传**工具对象**：走声明/派生 —— 这是正确口径，`pdf` 等只读工具由此免审批；
 * - 只传**工具名**（过渡）：沿用已弃用的 `inferRiskClass`，保证未改造调用点**行为零变更**。
 *
 * @param toolOrName 工具对象或工具名
 * @param input 本次调用入参
 */
export function resolveRiskClass(
  toolOrName: RiskDeclaringTool | string,
  input: Record<string, unknown> = {}
): RiskClass {
  if (typeof toolOrName === 'string') {
    return inferRiskClass(toolOrName);
  }
  const tool = toolOrName;

  // 1) 动态声明
  if (typeof tool.riskClassFor === 'function') {
    try {
      const dynamic = tool.riskClassFor(input);
      if (dynamic) return RISK_CLASS_BY_DECLARATION[dynamic];
    } catch {
      // @ignore-catch — 声明实现异常 ⇒ 继续降级
    }
  }

  // 2) 静态声明
  if (tool.riskClass) return RISK_CLASS_BY_DECLARATION[tool.riskClass];

  // 3) 工具侧结构化派生（BaseTool 实现；infra 不感知 TOOL_EFFECTS）
  //    `undeclared` 不算"已给出结论" —— 继续看运行期声明（模块工具经治理表登记）。
  if (typeof tool.getRiskClass === 'function') {
    try {
      const derived = tool.getRiskClass(input);
      if (derived && derived !== 'undeclared') {
        return RISK_CLASS_BY_DECLARATION[derived];
      }
    } catch {
      // @ignore-catch — 派生异常 ⇒ 继续降级
    }
  }

  // 4) 运行期注册工具的声明（单一事实源：模块治理表 → runtimeToolMeta → 本端口注入）
  //
  // 模块工具（`media_*` / `calendar:*` / `mail:send` …）不在 `TOOL_EFFECTS`，实例上也
  // 没有 `riskClass`；少了这一步就一律 `UNDECLARED` ⇒ 只读工具每次调用都进 Inbox。
  const runtimeDeclared = resolveRuntimeRiskDeclaration(tool.name);
  if (runtimeDeclared && runtimeDeclared.riskClass !== 'undeclared') {
    return RISK_CLASS_BY_DECLARATION[runtimeDeclared.riskClass];
  }

  // 5) 不猜
  //
  // §13.4 ①（2026-11-27）：**删除**「自报 `isReadOnly === true` ⇒ READ」的兜底。
  // 动态工具（MCP / 插件）没有 `TOOL_EFFECTS` 条目，自报只读即可自动放行等于把档位
  // 交给被审对象自述。现要求：免问必须在 1) `riskClassFor` / 2) `riskClass` /
  // 3) `getRiskClass`（工具侧按 `TOOL_EFFECTS` 派生）里**显式声明**；
  // 动态工具的包装器已各自补 `getRiskClass`（MCP 只认显式 `readOnlyHint`，
  // 定义式/插件一律 `undeclared`）。无法声明 ⇒ `UNDECLARED`（仍询问）。
  return RiskClass.UNDECLARED;
}

/**
 * 检测 Shell 命令是否包含链式操作
 * 如 `;` `|` `&&` `||` 等
 */
export function detectChainedCommand(command: string): boolean {
  const chainedPatterns = [/;/, /\|/, /&&/, /\|\|/, />{1,2}/, /`/];
  return chainedPatterns.some((p) => p.test(command));
}
