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
 * permission-handlers.ts — 工具权限规则管理 HTTP handler（P1-5）
 *
 * 暴露 GET/POST/DELETE /v1/permissions/rules，
 * 复用主 PermissionManager（A 体系）的规则 CRUD，
 * 数据落盘 permissions/tool_rules.json（P1-6 存储统一）。
 */

import type http from 'http';
import { sendError, readRequestBody } from './handler-utils';
import {
  PermissionBehavior,
  PermissionRule,
  describePermissionRuleScope,
  isApprovalOriginatedRule,
} from '@openliri/infra/permission/types/PermissionRule';
import {
  shadowedRuleDetector,
  PermissionManager,
  addRuleChecked,
  updateRuleChecked,
  removeRuleChecked,
  countUserAllowRules,
  readUserRuleAllowBudget,
  readCommandRulesConfig,
  readApprovalPauseState,
  APPROVAL_PAUSE_CONFIG_KEY,
  readUnknownCommandDigest,
  type CommandRulesSettings,
  type RuleImpactPreview,
} from '@openliri/infra/permission';

const VALID_BEHAVIORS: string[] = ['allow', 'deny', 'ask'];

/**
 * B 体系命令规则的**只读视图**（R1.5，2026-11-17）。
 *
 * 为什么必须出现在治理视图里（评审 P0-2）：`permission.customRules.commandRules`
 * 是**第三套在生效**的命令规则存储（`commandRulePolicy` / `checkCommandCustomRules`
 * 在 bash / powershell 判定链生效），只展示 `tool_rules.json` 会让用户以为"没配规则"。
 *
 * 只读：写入口仍是 `PUT /v1/config/permission`（B 体系），本期不迁移、不双写。
 */
export function buildCommandRulesView(
  settings: CommandRulesSettings | undefined
): Record<string, unknown> | null {
  if (!settings) return null;
  return {
    readOnly: true,
    source: 'commandRules',
    mode: settings.mode,
    blacklist: settings.blacklist,
    whitelist: settings.whitelist,
    note: 'B 体系命令级策略（config.json#permission.customRules.commandRules）；只读展示，写入仍走 PUT /v1/config/permission',
  };
}

/**
 * 列出工具权限规则 GET /v1/permissions/rules
 * 附带影子规则（遮蔽冲突）检测结果：deny 被更宽泛规则遮蔽时提示，防止权限配置漏洞
 */
export async function handleListPermissionRules(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const manager = PermissionManager.getInstance();
    const rules = manager.getRules() as PermissionRule[];
    const summary = manager.getRulesSummary();
    const shadowDetection = shadowedRuleDetector.detect(rules);
    // PR-2（2026-10-23）合并视图（方案 §3.7.2）：并上 settings 来源的规则（只读，带 source），
    // 否则用户在 settings 写了 allow、面板却显示"默认" ⇒ UI 与真实决策不一致。
    const settingsRules = manager.getSettingsRuleEntries().map((r, i) => ({
      id: `settings:${r.source}:${r.behavior}:${i}`,
      behavior: r.behavior,
      toolName: r.toolName,
      contentPattern: r.contentPattern,
      source: r.source,
      // R0：settings 来源同为只读视图，作用域按匹配条件推导（无 workspaceRoot/指纹 ⇒ 工具级或全局）
      scope: describePermissionRuleScope(r),
      priority: 0,
      createdAt: null,
      updatedAt: null,
      readOnly: true,
    }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    // R3：审批生成规则的**分组视图**（列表仍保留扁平 `rules`，分组是派生只读视图）
    const approvalRules = rules.filter((rule) =>
      isApprovalOriginatedRule(rule)
    );
    // F2：暂停状态只读一次（避免同一响应里多次读配置）
    const approvalPauseState = readApprovalPauseState();
    // 2026-12-21：超时自动批准策略（默认关闭；配置键 permission.approvalTimeoutAutoApprove）
    let approvalTimeoutAutoApprove = {
      enabled: false,
      configKey: 'permission.approvalTimeoutAutoApprove',
    };
    try {
      const {
        resolveTimeoutAutoApproveEnabled,
        APPROVAL_TIMEOUT_AUTO_APPROVE_KEY,
      } = await import('@openliri/service/runtime/inbox/timeoutAutoApprove');
      approvalTimeoutAutoApprove = {
        enabled: resolveTimeoutAutoApproveEnabled(),
        configKey: APPROVAL_TIMEOUT_AUTO_APPROVE_KEY,
      };
    } catch {
      // @ignore-catch — 策略模块不可用时按默认关闭返回（不阻断规则列表）
    }
    res.end(
      JSON.stringify({
        rules: [...rules.map(serializeRule), ...settingsRules],
        summary,
        // R3：来源=审批 的分组（作用域 / 工具 / 指纹摘要 / 审批时间 / 命中次数见各条字段）
        approvalRules: {
          count: approvalRules.length,
          rules: approvalRules.map(serializeRule),
          note: '审批卡生成的持久化放行：只可撤销（DELETE），不可编辑；approvedBy 未落库（如实 null），hitCount 来自规则命中计数',
        },
        // R3：「暂停持久化放行」当前状态（开启后审批规则不参与判定，仍可逐条撤销）
        // F2：`enabled` 保持=全局（旧客户端兼容）；`sessions` / `workspaces` 为细粒度暂停列表
        approvalPause: {
          enabled: approvalPauseState.global,
          global: approvalPauseState.global,
          sessions: approvalPauseState.sessions,
          workspaces: approvalPauseState.workspaces,
          configKey: APPROVAL_PAUSE_CONFIG_KEY,
        },
        // 2026-12-21：审批超时策略（默认拒绝；可选低风险本地写自动批准）
        approvalTimeoutAutoApprove,
        // R5：本周未收录命令摘要（设置页提示 + "去添加规则"跳转；无样本 ⇒ null，不编造 0）
        unknownCommandSuggestions: readUnknownCommandDigest({
          sinceDays: 7,
          top: 5,
        }),
        // R1.5：B 体系命令规则（只读；来源=commandRules）—— 不配置时为 null
        commandRules: buildCommandRulesView(readCommandRulesConfig()),
        // R2b：allow 预算用量（超限时写接口 409，前端据此提示"显式提高配置"）
        allowBudget: {
          limit: readUserRuleAllowBudget(),
          used: countUserAllowRules(rules),
        },
        shadowDetection: {
          shadowedCount: shadowDetection.shadowedCount,
          isValid: shadowDetection.isValid,
          suggestions: shadowDetection.suggestions,
          shadowedRules: shadowDetection.shadowedRules.map((s) => ({
            reason: s.reason,
            severity: s.severity,
            shadowingIndex: s.shadowingIndex,
            shadowedRule: serializeRule(s.shadowedRule),
            shadowingRule: serializeRule(s.shadowingRule),
          })),
        },
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * R5：影响预演发现"基准变差" ⇒ 409（**未写任何状态**），需显式 `confirmImpact=true` 重试。
 */
function sendRuleImpactBlocked(
  res: http.ServerResponse,
  impact: RuleImpactPreview
): void {
  res.writeHead(409, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      error: {
        code: 'impact',
        message: `该规则会把 ${impact.degradedCommands.length} 条基准命令从 ask/allow 变为 deny；如确认请带 confirmImpact=true 重试`,
        impact,
      },
    })
  );
}

/** 审批生成字段（`inputFingerprint` / `workspaceRoot`）不得经手写规则伪造 */
function rejectsApprovalFields(body: Record<string, unknown>): string | null {
  for (const field of ['inputFingerprint', 'workspaceRoot'] as const) {
    if (body[field] !== undefined) {
      return `${field} 由审批卡生成，不可手写；请通过审批卡产生或在列表里撤销`;
    }
  }
  return null;
}

/**
 * 添加工具权限规则 POST /v1/permissions/rules
 * body: { behavior: 'allow' | 'deny' | 'ask', toolName: string, contentPattern?: string,
 *         force?: boolean, confirmImpact?: boolean }
 *
 * R2：冲突（同键不同行为）⇒ 409 + `conflicts`；`force=true` 表示「后写为准」，
 * 但**不能**覆盖审批生成的规则。规则文件损坏 ⇒ 409（不覆盖最后可用数据）。
 *
 * R5（§11.6-④）：写前跑基准命令影响预演；若把基准从 ask/allow 变 deny ⇒ 409 + `impact`，
 * 需显式 `confirmImpact=true` 再写（防把自己/agent 锁死）。
 */
export async function handleAddPermissionRule(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const { behavior, toolName, contentPattern, force, confirmImpact } = parsed;

    const approvalFieldError = rejectsApprovalFields(parsed);
    if (approvalFieldError) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: approvalFieldError } }));
      return;
    }
    if (
      typeof toolName !== 'string' ||
      !toolName.trim() ||
      typeof behavior !== 'string' ||
      !VALID_BEHAVIORS.includes(behavior) ||
      (force !== undefined && typeof force !== 'boolean') ||
      (confirmImpact !== undefined && typeof confirmImpact !== 'boolean') ||
      (contentPattern !== undefined && typeof contentPattern !== 'string')
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message:
              'behavior 必须为 allow/deny/ask，toolName 必填字符串；contentPattern 为字符串，force / confirmImpact 为布尔',
          },
        })
      );
      return;
    }

    const manager = PermissionManager.getInstance();
    // R5：保存前冒烟自检（内存沙箱，不写任何状态）
    const impact = await manager.previewRuleImpact({
      behavior: behavior as PermissionBehavior,
      toolName,
      ...(typeof contentPattern === 'string' && contentPattern
        ? { contentPattern }
        : {}),
    });
    if (impact?.degraded && confirmImpact !== true) {
      sendRuleImpactBlocked(res, impact);
      return;
    }

    const result = addRuleChecked(manager.getRuleManager(), {
      behavior: behavior as PermissionBehavior,
      toolName,
      ...(typeof contentPattern === 'string' && contentPattern
        ? { contentPattern }
        : {}),
      ...(force === true ? { force: true } : {}),
    });
    if (!result.ok) {
      sendRuleWriteFailure(res, result);
      return;
    }
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        message: '权限规则已添加',
        rule: serializeRule(result.rule),
        impact,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 编辑工具权限规则 PUT /v1/permissions/rules/{ruleId}（R2）
 *
 * 只允许改 `behavior` / `contentPattern`（`null` = 清除内容条件）；`toolName` 不可改
 * （身份稳定，改工具名请删除后新建）。审批生成的规则 403（可 DELETE 撤销）。
 */
export async function handleUpdatePermissionRule(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  ruleId: string
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const parsed = JSON.parse(body) as Record<string, unknown>;

    if (ruleId.startsWith('settings:')) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'settings 来源的规则为只读（请在 settings 文件中修改）',
          },
        })
      );
      return;
    }
    const approvalFieldError = rejectsApprovalFields(parsed);
    if (approvalFieldError) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: approvalFieldError } }));
      return;
    }
    const { behavior, contentPattern, confirmImpact } = parsed;
    if (
      parsed['toolName'] !== undefined ||
      parsed['force'] !== undefined ||
      (confirmImpact !== undefined && typeof confirmImpact !== 'boolean') ||
      (behavior !== undefined &&
        (typeof behavior !== 'string' ||
          !VALID_BEHAVIORS.includes(behavior))) ||
      (contentPattern !== undefined &&
        contentPattern !== null &&
        typeof contentPattern !== 'string')
    ) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message:
              '只允许改 behavior / contentPattern（null 清除）与 confirmImpact；toolName 不可修改；force 仅用于新增',
          },
        })
      );
      return;
    }
    if (behavior === undefined && contentPattern === undefined) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: '至少提供 behavior 或 contentPattern 之一' },
        })
      );
      return;
    }

    const manager = PermissionManager.getInstance();
    // R5：编辑同样做影响预演（用"改后"的行为/内容作为候选；规则不存在 ⇒ 交给 updateRuleChecked 报 404）
    const existing = manager
      .getRuleManager()
      .getRules()
      .find((rule) => rule.id === ruleId);
    let impact = null;
    if (existing && !isApprovalOriginatedRule(existing)) {
      impact = await manager.previewRuleImpact({
        behavior:
          (behavior as PermissionBehavior | undefined) ?? existing.behavior,
        toolName: existing.toolName,
        contentPattern:
          contentPattern === undefined
            ? existing.contentPattern
            : (contentPattern as string | null) || undefined,
      });
      if (impact?.degraded && confirmImpact !== true) {
        sendRuleImpactBlocked(res, impact);
        return;
      }
    }

    const result = updateRuleChecked(manager.getRuleManager(), ruleId, {
      ...(typeof behavior === 'string'
        ? { behavior: behavior as PermissionBehavior }
        : {}),
      ...(contentPattern !== undefined
        ? { contentPattern: contentPattern as string | null }
        : {}),
    });
    if (!result.ok) {
      sendRuleWriteFailure(res, result);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        message: '权限规则已更新',
        rule: serializeRule(result.rule),
        impact,
      })
    );
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 删除工具权限规则 DELETE /v1/permissions/rules/{ruleId}
 *
 * 审批生成的规则删除 = **撤销持久化放行**（审计里标 `revocation=true`）；
 * 不存在 ⇒ 200 幂等（旧客户端重复删除不报错）；规则文件损坏 ⇒ 409。
 */
export async function handleDeletePermissionRule(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  ruleId: string
): Promise<void> {
  try {
    // PR-2：settings 来源规则是**只读合并视图**（id 前缀 `settings:`），不可经此接口删除 ——
    // 否则会给人"删掉了"的错觉（真实来源在 settings 文件里）。
    if (ruleId.startsWith('settings:')) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'settings 来源的规则为只读（请在 settings 文件中修改）',
          },
        })
      );
      return;
    }
    const result = removeRuleChecked(
      PermissionManager.getInstance().getRuleManager(),
      ruleId
    );
    if (!result.ok) {
      if (result.code === 'not-found') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: '权限规则不存在（已幂等处理）' }));
        return;
      }
      sendRuleWriteFailure(res, result);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ message: '权限规则已删除' }));
  } catch (err) {
    sendError(res, err);
  }
}

import { serializeRule, sendRuleWriteFailure } from './permission-rule-tools';
export * from './permission-rule-tools';
