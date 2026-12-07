/**
 * 会话列表分组 / 来源标签 / 状态短徽标（2026-12-07）
 *
 * 对应方案：`.trae/specs/session-page-ia-and-sidebar-plan.md` P0-1/P0-2/P1-1。
 */
import { describe, expect, it } from "vitest";

import {
  groupSessionsByTime,
  resolveSessionTimeGroupKey,
  shouldShowSourceLabel,
} from "../sessionGrouping";
import { isAbnormalSession, resolveSessionBadge } from "../sessionStatus";

const local = (
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
) => new Date(year, month - 1, day, hour, minute).toISOString();

const NOW = new Date(2026, 11, 7, 12, 0, 0);

describe("resolveSessionTimeGroupKey", () => {
  it("按本地自然日划分今天/昨天/近 7 天/更早", () => {
    expect(resolveSessionTimeGroupKey(local(2026, 12, 7, 9), NOW)).toBe(
      "today",
    );
    expect(resolveSessionTimeGroupKey(local(2026, 12, 6, 23, 59), NOW)).toBe(
      "yesterday",
    );
    expect(resolveSessionTimeGroupKey(local(2026, 11, 30), NOW)).toBe("last7");
    expect(resolveSessionTimeGroupKey(local(2026, 11, 29, 23, 59), NOW)).toBe(
      "earlier",
    );
  });

  it("缺失或非法时间归入更早（不抛错、不伪造今天）", () => {
    expect(resolveSessionTimeGroupKey(undefined, NOW)).toBe("earlier");
    expect(resolveSessionTimeGroupKey("not-a-date", NOW)).toBe("earlier");
  });
});

describe("groupSessionsByTime", () => {
  it("保持入参顺序，且不返回空分组", () => {
    const sessions = [
      { id: "a", updatedAt: local(2026, 12, 7, 10) },
      { id: "b", updatedAt: local(2026, 12, 6, 10) },
      { id: "c", updatedAt: local(2025, 1, 1) },
      { id: "d", updatedAt: local(2026, 12, 7, 8) },
    ];
    const groups = groupSessionsByTime(sessions, NOW);
    expect(groups.map((g) => g.key)).toEqual(["today", "yesterday", "earlier"]);
    expect(groups[0].items.map((s) => s.id)).toEqual(["a", "d"]);
    expect(groups[1].items.map((s) => s.id)).toEqual(["b"]);
    expect(groups[2].items.map((s) => s.id)).toEqual(["c"]);
  });
});

describe("shouldShowSourceLabel", () => {
  it("Web 与缺失来源不展示，跨渠道来源展示", () => {
    expect(shouldShowSourceLabel("web")).toBe(false);
    expect(shouldShowSourceLabel("WEB")).toBe(false);
    expect(shouldShowSourceLabel(undefined)).toBe(false);
    expect(shouldShowSourceLabel("qq")).toBe(true);
    expect(shouldShowSourceLabel("wecom")).toBe(true);
    expect(shouldShowSourceLabel("cli")).toBe(true);
  });
});

describe("sessionStatus 短徽标", () => {
  it("异常状态提供短文案键，正常态不返回徽标", () => {
    expect(resolveSessionBadge({ status: "paused" })?.shortLabelKey).toBe(
      "chat.sessionStatusPausedShort",
    );
    expect(resolveSessionBadge({ status: "error" })?.shortLabelKey).toBe(
      "chat.sessionStatusErrorShort",
    );
    expect(
      resolveSessionBadge({ status: "requires_action" })?.shortLabelKey,
    ).toBe("chat.sessionStatusRequiresActionShort");
    expect(resolveSessionBadge({ approvalExpiredAt: 1 })?.shortLabelKey).toBe(
      "chat.sessionStatusApprovalExpiredShort",
    );
    expect(resolveSessionBadge({ status: "active" })).toBeNull();
  });
});

describe("isAbnormalSession", () => {
  it("暂停/出错/审批过期算异常，等待审批与正常态不算", () => {
    expect(isAbnormalSession({ status: "paused" })).toBe(true);
    expect(isAbnormalSession({ status: "error" })).toBe(true);
    expect(isAbnormalSession({ status: "active", approvalExpiredAt: 1 })).toBe(
      true,
    );
    expect(isAbnormalSession({ status: "requires_action" })).toBe(false);
    expect(isAbnormalSession({ status: "active" })).toBe(false);
  });
});
