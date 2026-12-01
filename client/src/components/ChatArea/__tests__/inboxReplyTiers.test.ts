// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 批次 5 / C1（2026-11-24）：审批档位文案/分类的**单一事实源**；
 * 2026-12-02：按用户裁定收敛为「卡片只露本次批准/拒绝」。
 */
import { describe, expect, it } from "vitest";
import {
  INBOX_REPLY_DANGER,
  INBOX_REPLY_LABEL_KEYS,
  isInboxReplyApproveLike,
  isInboxReplyVisibleOnCard,
} from "../inboxReplyTiers";

describe("inboxReplyTiers（审批档位唯一事实源）", () => {
  it("已登记档位都有 i18n 文案键", () => {
    for (const [reply, key] of Object.entries(INBOX_REPLY_LABEL_KEYS)) {
      expect(reply.length).toBeGreaterThan(0);
      expect(key.startsWith("chat.")).toBe(true);
    }
  });

  it("拒绝类档位走危险样式；放行类判定覆盖 approve / session / task / allowlist", () => {
    expect(INBOX_REPLY_DANGER.has("deny")).toBe(true);
    expect(INBOX_REPLY_DANGER.has("reject")).toBe(true);
    expect(INBOX_REPLY_DANGER.has("approve")).toBe(false);

    expect(isInboxReplyApproveLike("approve")).toBe(true);
    expect(isInboxReplyApproveLike("approve_session")).toBe(true);
    expect(isInboxReplyApproveLike("approve_task")).toBe(true);
    expect(isInboxReplyApproveLike("allowlist_call")).toBe(true);
    expect(isInboxReplyApproveLike("allowlist_workspace_command")).toBe(true);
    // 新增档位：只要落在 allowlist_ 前缀即视为放行类（不再逐档硬编码漏判）
    expect(isInboxReplyApproveLike("allowlist_future_tier")).toBe(true);
    expect(isInboxReplyApproveLike("deny")).toBe(false);
    expect(isInboxReplyApproveLike("reject")).toBe(false);
  });

  it("未登记档位没有文案键（调用方按约定回退后端值，不静默丢弃）", () => {
    expect(INBOX_REPLY_LABEL_KEYS["brand_new_tier"]).toBeUndefined();
  });

  // 2026-12-02（用户裁定）：常驻放行规则**完全外迁到设置** —— 审批卡只保留
  // 「本次批准 / 拒绝」；未登记的自定义 reply（问题卡/授权卡）仍必须渲染（CS06）。
  it("审批卡只展示 approve/deny；免审批档全部隐藏；未登记 reply 仍展示", () => {
    expect(isInboxReplyVisibleOnCard("approve")).toBe(true);
    expect(isInboxReplyVisibleOnCard("deny")).toBe(true);
    expect(isInboxReplyVisibleOnCard("reject")).toBe(true);

    for (const hidden of [
      "allowlist_call",
      "allowlist_command",
      "allowlist_workspace_command",
      "allowlist_tool_session",
      "allowlist_tool_session_all",
      "allowlist_tool",
      "approve_session",
      "approve_task",
      "allowlist_future_tier",
    ]) {
      expect(isInboxReplyVisibleOnCard(hidden), hidden).toBe(false);
    }

    // 未登记档位（问题卡自定义选项）不静默丢弃
    expect(isInboxReplyVisibleOnCard("brand_new_tier")).toBe(true);
  });
});
