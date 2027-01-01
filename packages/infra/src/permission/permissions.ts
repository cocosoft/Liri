import type { PermissionMode } from './PermissionMode';
import { PermissionRuleSource } from './types/PermissionRule';

export interface ToolPermissionContext {
  mode: PermissionMode;
  alwaysAllowRules: Record<PermissionRuleSource, string[]>;
  alwaysDenyRules: Record<PermissionRuleSource, string[]>;
  alwaysAskRules: Record<PermissionRuleSource, string[]>;
  isBypassPermissionsModeAvailable: boolean;
  additionalWorkingDirectories: string[];
}

export function getEmptyToolPermissionContext(): ToolPermissionContext {
  return {
    mode: 'default',
    alwaysAllowRules: buildEmptyRulesBySource(),
    alwaysDenyRules: buildEmptyRulesBySource(),
    alwaysAskRules: buildEmptyRulesBySource(),
    isBypassPermissionsModeAvailable: false,
    additionalWorkingDirectories: [],
  };
}

/**
 * 构造"每个来源一个空数组"的规则表。
 *
 * ⚠️ **必须每张表各建一份**（2026-10-07 修正）：此前 allow/deny/ask **共享同一对象**，
 * 任何一侧写入都会同时污染另两（接线 `loadAllPermissionSettings` 时实测：allow 的规则
 * 泄漏进 deny/ask）。三表同源引用 ⇒ 权限判定语义被静默改写。
 */
function buildEmptyRulesBySource(): Record<PermissionRuleSource, string[]> {
  const record = {} as Record<PermissionRuleSource, string[]>;
  for (const source of RULE_SOURCES) {
    record[source] = [];
  }
  return record;
}

const RULE_SOURCES: PermissionRuleSource[] = [
  PermissionRuleSource.USER_SETTINGS,
  PermissionRuleSource.PROJECT_SETTINGS,
  PermissionRuleSource.LOCAL_SETTINGS,
  PermissionRuleSource.FLAG_SETTINGS,
  PermissionRuleSource.POLICY_SETTINGS,
  PermissionRuleSource.CLI_ARG,
  PermissionRuleSource.COMMAND,
  PermissionRuleSource.SESSION,
];
