/**
 * 权限行为枚举
 */

import { getLogger } from '@openliri/infra/monitoring';
import { handleError } from '@openliri/infra/error';
// C1（2026-10-09）：规则 id 熵源改用 crypto
import { randomIdSuffix } from '@openliri/infra/utils/common';
// B7 解环（2026-11-01）：枚举已下沉 common（security 也要按 DENY 判等），此处同名转出
import { PermissionBehavior } from '@openliri/infra/common';

const logger = getLogger('permission:types:permissionRule');

export { PermissionBehavior };

/**
 * 权限规则来源枚举（9 个来源）
 */
export enum PermissionRuleSource {
  /**
   * 用户设置
   */
  USER_SETTINGS = 'userSettings',

  /**
   * **规则库**（LRO-07，2026-10-26）：运行期可写的 `tool_rules.json`
   * （`~/.pyapp/data/permissions/tool_rules.json`）。
   *
   * 为什么单独一项：规则文件里的规则此前被打上 `userSettings` 标签，而磁盘上**没有**
   * settings.json —— 用户按提示去找永远找不到（真机实测文案 `Denied by rule from userSettings`）。
   * 本项表示"这条规则来自规则库文件"，与 settings 里的 `permissions.{allow,ask,deny}` 区分。
   */
  RULE_STORE = 'ruleStore',

  /**
   * 项目设置
   */
  PROJECT_SETTINGS = 'projectSettings',

  /**
   * 本地设置
   */
  LOCAL_SETTINGS = 'localSettings',

  /**
   * 标志设置
   */
  FLAG_SETTINGS = 'flagSettings',

  /**
   * 策略设置
   */
  POLICY_SETTINGS = 'policySettings',

  /**
   * CLI参数
   */
  CLI_ARG = 'cliArg',

  /**
   * 命令
   */
  COMMAND = 'command',

  /**
   * 系统
   */
  SYSTEM = 'system',

  /**
   * 会话
   */
  SESSION = 'session',
}

/**
 * 权限规则接口
 */
export interface PermissionRule {
  /**
   * 规则ID
   */
  id: string;

  /**
   * 权限行为
   */
  behavior: PermissionBehavior;

  /**
   * 工具名称
   */
  toolName: string;

  /**
   * 内容模式（可选）
   */
  contentPattern?: string;

  /**
   * G3（2026-11-14）：命令级「本工作区永久信任」的作用域根（规范化绝对路径）。
   *
   * 存在时，规则**只在**调用方给出且相等的工作区根下命中（见 `RuleMatchOptions.workspaceRoots`）；
   * 缺省 = 全局规则 —— 既有 `allowlist_command` / `allowlist_tool` 行为不变。
   */
  workspaceRoot?: string;

  /**
   * PR-2（2026-10-23）：参数指纹摘要（`hashApprovalFingerprint(resolveApprovalFingerprint(...))`）。
   *
   * 存在时表示该规则是「始终允许」档：仅当本次调用的指纹摘要与之**完全相等**才命中，
   * `contentPattern` 不参与（两者的匹配对象不同，见 `isRuleMatch`）。
   */
  inputFingerprint?: string;

  /**
   * 规则来源
   */
  source: PermissionRuleSource;

  /**
   * 规则优先级
   */
  priority: number;

  /**
   * R3（2026-11-17）：规则**来源侧**（谁产生的）—— 与 `source`（存储位置）正交。
   *
   * - `'approval'`：审批卡产生（「始终允许」指纹 / 「本工作区永久信任」/ 白名单放行）；
   * - `'user'`：用户在设置页手建 / 导入；
   * - 缺省：旧规则文件无此字段 —— 由 `resolveRuleOrigin` 按匹配条件**推导**
   *   （指纹 / 工作区根 ⇒ approval；其余 ⇒ user），不臆造。
   */
  origin?: 'user' | 'approval';

  /** R3：审批时间（仅 `origin='approval'`；旧规则缺省时 UI 回落 `createdAt`） */
  approvedAt?: Date;

  /**
   * R3：审批时写入放行缓存（`ApprovedCommandRegistry`）用的命令摘要。
   *
   * 撤销规则时据此**精确清掉**该命令的会话放行记录（摘要与指纹不同源：
   * 前者是命令执行键 `hashCommandForExecution(command)`，后者是参数指纹）。
   */
  approvalCommandHash?: string;

  /**
   * 创建时间
   */
  createdAt: Date;

  /**
   * 更新时间
   */
  updatedAt: Date;
}

/**
 * 创建权限规则
 * @param params 规则参数
 * @returns 权限规则对象
 */
export function createPermissionRule(params: {
  behavior: PermissionBehavior;
  toolName: string;
  contentPattern?: string;
  /** PR-2：「始终允许」档的参数指纹摘要 */
  inputFingerprint?: string;
  /** G3：命令级「本工作区永久信任」的作用域根 */
  workspaceRoot?: string;
  source?: PermissionRuleSource;
  priority?: number;
  /** R3：来源侧（审批卡产生 ⇒ 'approval'；用户手建 ⇒ 'user'） */
  origin?: 'user' | 'approval';
  /** R3：审批时间（仅审批产生时写） */
  approvedAt?: Date;
  /** R3：审批放行缓存的命令摘要（撤销时精确清缓存用） */
  approvalCommandHash?: string;
}): PermissionRule {
  const now = new Date();
  return {
    id: `rule_${Date.now()}_${randomIdSuffix(9)}`,
    behavior: params.behavior,
    toolName: params.toolName,
    contentPattern: params.contentPattern,
    inputFingerprint: params.inputFingerprint,
    workspaceRoot: params.workspaceRoot,
    source: params.source || PermissionRuleSource.USER_SETTINGS,
    priority: params.priority || 1,
    ...(params.origin ? { origin: params.origin } : {}),
    ...(params.approvedAt ? { approvedAt: params.approvedAt } : {}),
    ...(params.approvalCommandHash
      ? { approvalCommandHash: params.approvalCommandHash }
      : {}),
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * 规则作用域（R0，2026-11-17，治理方案 §3.2）。
 *
 * 语义是**授权范围**（对哪一片调用生效），与 `unifiedRule.ts` 的匹配粒度
 * （`tool | call | command | path | task`）不是同一根轴，故不复用后者。
 * - `session`：本次会话临时放行（内存 `ApprovedCommandRegistry`，**不落规则文件**）
 * - `workspace`：仅当前工作区（规则带 `workspaceRoot`，G3「本工作区永久信任」）
 * - `tool`：整个工具放行（无内容条件、无指纹）
 * - `global`：命令级 / 指纹级规则，全局生效
 */
export type PermissionRuleScope = 'session' | 'workspace' | 'tool' | 'global';

/**
 * 推导规则作用域（R0）。
 *
 * 旧规则文件里没有 `scope` 字段 ⇒ **按匹配条件如实推导**，不写入文件（R0 纯只读）：
 * 若一律标成 `workspace`，会把"全局生效的命令级规则"显示成"仅本工作区"，
 * 与真实判定范围相反（`isRuleMatch` 只在 `workspaceRoot` 存在时才做作用域闸）。
 */
export function describePermissionRuleScope(rule: {
  contentPattern?: string;
  inputFingerprint?: string;
  workspaceRoot?: string;
}): PermissionRuleScope {
  if (rule.workspaceRoot) return 'workspace';
  if (rule.inputFingerprint) return 'global';
  if (!rule.contentPattern) return 'tool';
  return 'global';
}

/**
 * 推导规则**来源侧**（R3，2026-11-17）。
 *
 * 显式 `origin` 优先（R3 起三个审批写入点都会写）；旧规则文件无该字段 ⇒ 按匹配条件
 * 如实推导：指纹 / 工作区根只可能由审批卡产生 ⇒ `approval`；其余 ⇒ `user`。
 *
 * 如实边界：旧版的**白名单放行**（`allowlist_tool` / `allowlist_command`）在磁盘上与
 * 用户手建规则**无法区分**（同为 tool 级 / 内容级 allow）⇒ 按 `user` 计，不猜。
 */
export function resolveRuleOrigin(rule: {
  origin?: 'user' | 'approval';
  contentPattern?: string;
  inputFingerprint?: string;
  workspaceRoot?: string;
}): 'user' | 'approval' {
  if (rule.origin) return rule.origin;
  return rule.inputFingerprint || rule.workspaceRoot ? 'approval' : 'user';
}

/**
 * 是否**由审批卡产生**的持久化放行（R0 只读展示的 `readOnly` 依据；R3 起含显式 `origin`）。
 *
 * 判据：显式 `origin='approval'`，或审批的既有形态 —— 「始终允许」的 `inputFingerprint`
 * 与「本工作区永久信任」的 `workspaceRoot`（旧规则文件没有 origin 字段，需保持只读语义）。
 * R3 起三个审批写入点（指纹 / 白名单 / 工作区信任）都会显式写 `origin='approval'`。
 */
export function isApprovalOriginatedRule(rule: {
  origin?: 'user' | 'approval';
  /** 普通规则的匹配条件（存在即非审批形态；仅为让调用方可直接传规则对象） */
  contentPattern?: string;
  inputFingerprint?: string;
  workspaceRoot?: string;
}): boolean {
  return resolveRuleOrigin(rule) === 'approval';
}

/**
 * 权限规则值（用于规则解析）
 */
export interface PermissionRuleValue {
  /**
   * 工具名称
   */
  toolName: string;

  /**
   * 规则内容（可选）
   */
  ruleContent?: string;
}

/**
 * 权限规则匹配选项
 */
export interface RuleMatchOptions {
  /**
   * 是否启用 glob 模式匹配
   * @default true
   */
  enableGlob?: boolean;
  /**
   * G3（2026-11-14）：本次调用所处的工作区根（`PermissionContext.workspaceRoots`）。
   *
   * 仅对带 `workspaceRoot` 的规则生效；未提供 ⇒ 这类规则**不匹配**（fail-closed）。
   */
  workspaceRoots?: string[];
  /**
   * PR-2（2026-10-23）：本次调用的**参数指纹摘要**（`hashApprovalFingerprint`）。
   *
   * 规则带 `inputFingerprint` 时只做摘要等值比较（不再正则匹配原始 JSON ——
   * 键序/空白/转义都脆弱）。调用方拿不到指纹时，指纹规则**不匹配**（fail-closed）。
   */
  fingerprint?: string;
}

/**
 * 将 glob 模式转换为正则表达式
 * @param glob glob 模式
 * @returns 正则表达式
 */
export function globToRegex(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

/**
 * 检查字符串是否匹配 glob 模式
 * @param str 要检查的字符串
 * @param pattern glob 模式
 * @returns 是否匹配
 */
export function matchGlob(str: string, pattern: string): boolean {
  const regex = globToRegex(pattern);
  return regex.test(str);
}

/**
 * 从字符串解析权限规则值
 * 格式："ToolName" 或 "ToolName(content)" 或 "ToolName*" (glob模式)
 * @param ruleString 规则字符串
 * @returns 权限规则值
 */
export function permissionRuleValueFromString(
  ruleString: string
): PermissionRuleValue {
  const trimmed = ruleString.trim();

  // 检查是否有括号格式
  const openParenIndex = trimmed.indexOf('(');
  const closeParenIndex = trimmed.lastIndexOf(')');

  if (
    openParenIndex !== -1 &&
    closeParenIndex !== -1 &&
    closeParenIndex > openParenIndex
  ) {
    const toolName = trimmed.substring(0, openParenIndex).trim();
    const ruleContent = trimmed
      .substring(openParenIndex + 1, closeParenIndex)
      .trim();
    return { toolName, ruleContent };
  }

  // 简单格式，只有工具名称
  return { toolName: trimmed };
}

/**
 * 将权限规则值转换为字符串
 * @param ruleValue 权限规则值
 * @returns 规则字符串
 */
export function permissionRuleValueToString(
  ruleValue: PermissionRuleValue
): string {
  if (ruleValue.ruleContent) {
    return `${ruleValue.toolName}(${ruleValue.ruleContent})`;
  }
  return ruleValue.toolName;
}

/**
 * G3：工作区根归一化 —— 统一分隔符、去尾斜杠、小写（Windows 路径大小写不敏感）。
 * 只用于**相等比较**，不解析符号链接（规则与调用方都取同一进程的工作目录）。
 *
 * 2026-11-17（F2）：导出为**唯一实现** —— 规则匹配与「按工作区暂停」共用同一归一化，
 * 避免两处各写一套导致「暂停了却没生效」。
 */
export function normalizeWorkspaceRoot(root: string): string {
  return root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/**
 * 检查权限规则是否匹配工具和输入
 * @param rule 权限规则
 * @param toolName 工具名称
 * @param input 工具输入
 * @param options 匹配选项
 * @returns 是否匹配
 */
export function isRuleMatch(
  rule: PermissionRule,
  toolName: string,
  input: Record<string, unknown>,
  options: RuleMatchOptions = {}
): boolean {
  const enableGlob = options.enableGlob !== false;

  // 检查工具名称是否匹配
  if (
    enableGlob &&
    (rule.toolName.includes('*') || rule.toolName.includes('?'))
  ) {
    // 使用 glob 模式匹配
    if (!matchGlob(toolName, rule.toolName)) {
      return false;
    }
  } else {
    // 精确匹配
    if (rule.toolName !== toolName) {
      return false;
    }
  }

  // G3：「本工作区永久信任」规则先过作用域闸 —— 根不等（或调用方未给根）⇒ 不匹配（fail-closed）。
  // 归一化后比较：Windows 大小写不敏感、分隔符统一。
  if (rule.workspaceRoot) {
    const ruleRoot = normalizeWorkspaceRoot(rule.workspaceRoot);
    const roots = options.workspaceRoots ?? [];
    if (!roots.some((root) => normalizeWorkspaceRoot(root) === ruleRoot)) {
      return false;
    }
  }

  // PR-2：「始终允许」档 —— 只比指纹摘要（调用方未提供指纹 ⇒ 不匹配，fail-closed）
  if (rule.inputFingerprint) {
    return options.fingerprint === rule.inputFingerprint;
  }

  // 如果没有内容模式，则匹配所有输入
  if (!rule.contentPattern) {
    return true;
  }

  // 检查内容模式是否匹配
  try {
    const pattern = new RegExp(rule.contentPattern);
    // P0（2026-11-07 真机）：命令类工具的规则必须按**命令原文**匹配。
    // 旧实现只对 `JSON.stringify(input)` 做正则 ⇒ 审批卡写下的 `^node -e.*`
    // 永远不命中（JSON 以 `{"command":"` 开头）⇒「以后这个命令免审批」点了也不生效。
    // 保留 JSON 兜底：既有按其它字段书写的内容规则不失去匹配能力。
    const commandText =
      typeof input['command'] === 'string' ? input['command'] : null;
    if (commandText !== null && pattern.test(commandText)) return true;
    return pattern.test(JSON.stringify(input));
  } catch (error) {
    void handleError(error, {
      module: 'permission:rule',
      action: 'check_rule_match',
    });
    // fail-closed：非法正则的 deny 规则按命中处理（拦截）；allow/ask 不得放大
    return rule.behavior === PermissionBehavior.DENY;
  }
}

/**
 * 检查工具名称是否匹配规则（支持 glob 模式）
 * @param toolName 工具名称
 * @param rulePattern 规则模式
 * @returns 是否匹配
 */
export function isToolNameMatch(
  toolName: string,
  rulePattern: string
): boolean {
  if (rulePattern.includes('*') || rulePattern.includes('?')) {
    return matchGlob(toolName, rulePattern);
  }
  return toolName === rulePattern;
}
