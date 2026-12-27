/**
 * RBAC 子命令常量与辅助函数（P2 切片 11 / issue #1464 自 rbac.ts 抽出）
 */
import type { CommandResult } from '@modules/commands';
import {
  OperationType,
  PermissionAction,
  ResourceType,
  RoleType,
  type FineGrainedPermissionRule,
} from '@openliri/infra/permission';
import { randomIdSuffix } from '@openliri/infra/utils/common';
import { handleError } from '@openliri/infra/error';
import { getToolRegistry } from '@modules/tools';

const MODULE = 'commands:builtin:permissions:rbac';
export const ROLE_NAMES = Object.values(RoleType);
export const RESOURCE_TYPES = Object.values(ResourceType);
/**
 * 可**添加 / 绑定**的资源类型（2026-11-11 收窄，修复「资源绑定空转」）。
 *
 * 判定链（`PermissionManager.checkFineGrainedRules`）只拿**工具名**去查资源规则
 * （`getRulesByResource(toolName)`）⇒ 只有 `tool` 型（路径 = 工具名）会真正参与
 * allow / ask / deny。其余类型（file/directory/api/command/system）当前**没有判定消费者**，
 * 允许添加/绑定只会产生「看起来配了、实际不生效」的空绑定 ⇒ 在此明确拒绝。
 *
 * `list` / `remove` / `unbind` 仍接受全部类型，用于清理历史数据。
 */
export const BINDABLE_RESOURCE_TYPES = [ResourceType.TOOL] as const;
/**
 * 受保护的**内置角色**（P2-7，2026-11-11）：删除会让关键映射/约定失效。
 * - `admin`：本地身份的判定角色（`getEffectivePermissionRole` 映射目标）；
 * - `system`：保留角色（内部/后台语义）。
 * 其余内置角色（user / guest）可删，必要时用 `role add` 重建。
 */
export const PROTECTED_ROLE_NAMES: readonly RoleType[] = [
  RoleType.ADMIN,
  RoleType.SYSTEM,
];
/** 工具判定只认这两个操作档（见 `checkFineGrainedRules`） */
export const BIND_OPERATIONS = [
  OperationType.EXECUTE,
  OperationType.ALL,
] as const;
/** 可绑定的行为档（判定链按 deny > ask > allow 消费） */
export const BIND_ACTIONS = [
  PermissionAction.DENY,
  PermissionAction.ALLOW,
  PermissionAction.ASK,
] as const;

export function newRuleId(): string {
  return `rbac_${Date.now()}_${randomIdSuffix(6)}`;
}

export function usage(message: string): CommandResult {
  return { success: false, message };
}

export function failure(
  error: unknown,
  action: string,
  prefix: string
): CommandResult {
  handleError(error, { module: MODULE, action });
  return {
    success: false,
    message: `${prefix}: ${error instanceof Error ? error.message : '未知错误'}`,
  };
}

export function parseBindOperation(raw?: string): OperationType | undefined {
  if (!raw) return OperationType.EXECUTE;
  return BIND_OPERATIONS.find((operation) => operation === raw);
}

export function parseBindAction(raw?: string): PermissionAction | undefined {
  if (!raw) return PermissionAction.DENY;
  return BIND_ACTIONS.find((action) => action === raw);
}

/**
 * P3-11（2026-11-11）：工具名存在性校验（绑定/添加资源前）。
 *
 * 返回 `undefined` ⇒ 通过（含**无法判断**的情形）；返回字符串 ⇒ 拒绝原因。
 * 无法判断 = 工具注册表尚未加载（启动早期 / 单测）—— 此时不做假拒绝。
 * 别名校验同源（`getToolByAlias`），避免把 `shell` 一类别名误判成不存在。
 */
export function unresolvableToolName(toolName: string): string | undefined {
  const registry = getToolRegistry();
  if (registry.getToolNames().length === 0) return undefined;
  if (registry.hasTool(toolName) || registry.getToolByAlias(toolName)) {
    return undefined;
  }
  return (
    `未找到工具: ${toolName}\n` +
    '用 /tools list 查看（MCP / 插件工具需先加载后再绑定）'
  );
}

/** 绑定规则（resourceId 固定为**工具名 / 资源路径**，与判定口径一致） */
export function createBindRule(params: {
  resourceId: string;
  action: PermissionAction;
  operation: OperationType;
  roleId?: string;
  userId?: string;
}): FineGrainedPermissionRule {
  const now = Date.now();
  return {
    id: newRuleId(),
    resourceId: params.resourceId,
    operation: params.operation,
    action: params.action,
    ...(params.roleId ? { roleId: params.roleId } : {}),
    ...(params.userId ? { userId: params.userId } : {}),
    priority: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export function parseResourceType(raw?: string): ResourceType | undefined {
  return RESOURCE_TYPES.find((type) => type === raw);
}

/** 非 `tool` 类型的拒绝文案（添加/绑定共用，口径唯一） */
export function resourceTypeNotBindable(type: ResourceType): string {
  return (
    `资源类型 ${type} 不参与权限判定（判定链只按工具名查资源规则）\n` +
    '请改用: /permissions resource add tool <工具名>（或 bind）\n' +
    `可用类型: ${BINDABLE_RESOURCE_TYPES.join(', ')}\n` +
    '（list / remove / unbind 仍支持全部类型，便于清理历史数据）'
  );
}

/**
 * 只保留「资源绑定」规则：同一份 `rules.json` 里角色/用户绑定的规则也用
 * `resourceId = 工具名`，混进来会把别人的绑定算成资源的、甚至被 unbind 顺手删掉。
 */
export function resourceOnlyRules(
  rules: FineGrainedPermissionRule[]
): FineGrainedPermissionRule[] {
  return rules.filter((rule) => !rule.roleId && !rule.userId);
}
