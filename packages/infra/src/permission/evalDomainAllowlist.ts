// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * X2.1（2026-12-17，`.trae/specs/eval-domain-tool-admission-20261217.md`）：评测领域工具的
 * **进程级放行名单**（解析与形状校验的**唯一**实现）。
 *
 * 为什么需要它：评测沙箱通过 MCP 注入领域工具后，包装器的风险级是 `undeclared`
 * （`McpToolWrapper.getRiskClass`）⇒ 权限层落到 ask/Inbox，而**评测会话没有审批人** ⇒ 工具不可用。
 * 官方 τ-bench / AgentDojo 的「状态判定」维度因此无法跑通。
 *
 * 设计约束（三条，缺一不可）：
 * 1. **只由进程 env 开启**（`LIRI_EVAL_DOMAIN_TOOLS`）—— 评测沙箱在 spawn 时设置；
 *    普通用户会话**无法**通过会话元数据打开（不读任何会话字段）。
 * 2. **只放名单里的工具名**，且名单项必须是规范工具名；非法输入 ⇒ **整份不放行**（fail-closed），
 *    不做"能解析几条就放几条"的静默放宽。
 * 3. shell / 命令类工具**永不放行**，即使被误写进名单（命令有独立安全闸，见 `BashSecurityAnalyzer`）。
 */

import { configManager } from '@openliri/infra/config';
import {
  isCommandToolName,
  isShellToolName,
} from '@openliri/infra/utils/toolContract/toolRoles';

/** 放行名单的环境变量名（评测沙箱唯一开启方式） */
export const EVAL_DOMAIN_TOOLS_ENV = 'LIRI_EVAL_DOMAIN_TOOLS';

/** 工具名形状：字母数字与 `_.:-`（MCP 注册名形如 `evaldomain__update_order`） */
const TOOL_NAME_PATTERN = /^[A-Za-z0-9_.:-]{1,120}$/;

/** 解析结果（三态：未设 / 非法 / 就绪 —— 调用方据此决定"零行为"还是"记错误"） */
export type EvalDomainAllowlistResult =
  | { kind: 'unset' }
  | { kind: 'invalid'; reason: string }
  | { kind: 'ready'; names: ReadonlySet<string> };

/**
 * X2.1（2026-12-17）：判定结果（**唯一判定**，两处权限决策路径共用）：
 * - `allow`：名单内且不是 shell / 命令类工具；
 * - `none`：未设 env / 名单不含该名 / 被规则排除；
 * - `invalid`：env 存在但非法（调用方须记 error 并按不放行处理）。
 */
export type EvalDomainAllowVerdict =
  | { kind: 'allow' }
  | { kind: 'none' }
  | { kind: 'invalid'; reason: string };

/**
 * 判定某工具是否被评测领域工具放行名单放行。
 *
 * 为什么要独立成函数：放行判定在权限层有**两条**决策路径（`PermissionChecker._handleDefaultAsk`
 * 与 `modeHandlers.handleDefault` 的「未自证隔离的高危工具 ⇒ ask」分支），两处若各写一份
 * 名单解析就会漂移；这里是唯一判定。
 */
export function verdictForEvalDomainTool(
  toolName: string
): EvalDomainAllowVerdict {
  const parsed = parseEvalDomainToolAllowlist(
    configManager.env(EVAL_DOMAIN_TOOLS_ENV)
  );
  if (parsed.kind === 'unset') return { kind: 'none' };
  if (parsed.kind === 'invalid') {
    return { kind: 'invalid', reason: parsed.reason };
  }
  if (!parsed.names.has(toolName)) return { kind: 'none' };
  if (isCommandToolName(toolName) || isShellToolName(toolName)) {
    return { kind: 'none' };
  }
  return { kind: 'allow' };
}

/**
 * 解析放行名单（纯函数，不做 I/O）。
 *
 * 输入是 env 原始字符串：缺省/空白 ⇒ `unset`（评测未开启，零行为）；
 * JSON 非法、非字符串数组、含非法工具名、空数组 ⇒ `invalid`（调用方按不放行处理并记错误）。
 */
export function parseEvalDomainToolAllowlist(
  raw: string | undefined | null
): EvalDomainAllowlistResult {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { kind: 'unset' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    // @ignore-catch: **不是吞错** —— 解析失败被转成 `invalid` 结果，调用方据此**不放行**
    // 并落 error 日志（fail-closed）。宽泛捕获是刻意的：JSON.parse 的异常类型/文案不稳定，
    // 这里只关心"能不能解析成数组"，具体文案仅作排障线索。
    return {
      kind: 'invalid',
      reason: `不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!Array.isArray(parsed)) {
    return { kind: 'invalid', reason: '必须是字符串数组' };
  }
  if (parsed.length === 0) {
    return {
      kind: 'invalid',
      reason: '空数组（要开就给出工具名，否则请直接不设该 env）',
    };
  }
  const names = new Set<string>();
  for (const [index, item] of parsed.entries()) {
    if (typeof item !== 'string' || !TOOL_NAME_PATTERN.test(item)) {
      return {
        kind: 'invalid',
        reason: `第 ${index + 1} 项不是合法工具名（要求匹配 ${TOOL_NAME_PATTERN.source}）`,
      };
    }
    names.add(item);
  }
  return { kind: 'ready', names };
}
