// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * X2.1（2026-12-17）：评测领域工具放行口 —— **真实决策链路**回归（`PermissionManager` → `handleDefault`）。
 *
 * 为什么单独一条：P1 真机端到端实测表明，权限层有两条决策路径 ——
 * `PermissionChecker._handleDefaultAsk` 与 `modeHandlers.handleDefault`（`default` 权限档的
 * 「未自证隔离的高危工具 ⇒ ask」分支）。只改前者时真机仍会弹审批（工具不可用）；
 * 本文件锁定后者同样遵守 `LIRI_EVAL_DOMAIN_TOOLS` 名单（未设 env ⇒ 行为不变）。
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createPermissionManager } from '@openliri/infra/permission/PermissionManager';
import { EVAL_DOMAIN_TOOLS_ENV } from '@openliri/infra/permission/evalDomainAllowlist';

const TOOL = 'evaldomain__update_order';

/**
 * 与真机 MCP 包装器同形的工具声明：`McpToolWrapper.getRiskClass()` 未声明只读 ⇒ `undeclared`
 * （`handleDefault` 的「未自证隔离的高危工具 ⇒ ask」分支据此触发）。
 */
const toolLike = {
  name: TOOL,
  getRiskClass: () => 'undeclared' as const,
};

let previousEnv: string | undefined;
let previousInboxEnabled: string | undefined;

beforeEach(() => {
  previousEnv = process.env[EVAL_DOMAIN_TOOLS_ENV];
  previousInboxEnabled = process.env.PERMISSION_INBOX_APPROVAL_ENABLED;
  delete process.env[EVAL_DOMAIN_TOOLS_ENV];
  // 只验证判定结果，不真的向 Inbox 提交审批卡（避免写用户数据）
  process.env.PERMISSION_INBOX_APPROVAL_ENABLED = '0';
});

afterEach(() => {
  if (previousEnv === undefined) delete process.env[EVAL_DOMAIN_TOOLS_ENV];
  else process.env[EVAL_DOMAIN_TOOLS_ENV] = previousEnv;
  if (previousInboxEnabled === undefined)
    delete process.env.PERMISSION_INBOX_APPROVAL_ENABLED;
  else process.env.PERMISSION_INBOX_APPROVAL_ENABLED = previousInboxEnabled;
});

describe('X2.1 评测领域工具放行口（PermissionManager 真实链路）', () => {
  it('未设 env：未声明的 MCP 领域工具照旧 ask（行为不变）', async () => {
    const pm = createPermissionManager();
    const r = await pm.checkPermissionForTool(
      toolLike as never,
      {},
      {
        sessionId: 's-x21',
      }
    );
    expect(r.allowed).toBe(false);
  });

  it('设 env 且名单命中：allow（真实 default 档路径放行）', async () => {
    process.env[EVAL_DOMAIN_TOOLS_ENV] = JSON.stringify([TOOL]);
    const pm = createPermissionManager();
    const r = await pm.checkPermissionForTool(
      toolLike as never,
      {},
      {
        sessionId: 's-x21',
      }
    );
    expect(r.allowed).toBe(true);
  });

  it('设 env 但名单未命中：仍 ask（只放名单内工具）', async () => {
    process.env[EVAL_DOMAIN_TOOLS_ENV] = JSON.stringify([
      'evaldomain__other_tool',
    ]);
    const pm = createPermissionManager();
    const r = await pm.checkPermissionForTool(
      toolLike as never,
      {},
      {
        sessionId: 's-x21',
      }
    );
    expect(r.allowed).toBe(false);
  });
});
