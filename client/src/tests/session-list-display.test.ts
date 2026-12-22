// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * #23（2026-10-30）：会话列表**显示口径**回归锁。
 *
 * 真机现象：对话页 31 条 vs 磁盘 32 个会话；18 个 `paused` / 11 个 `error` 会话在列表上
 * 与正常会话外观完全相同。三个纯函数分别锁住：
 * - `sessionMatchesModuleScope`：本模块列表该显示哪些会话（跨模块会话按设计不显示，
 *   这正是"条数与磁盘不一致"的**已知口径**，而不是丢数据）；
 * - `isEmptySession`：空会话（0 条消息）如何判定（默认折叠 + 一键清理共用）；
 * - `resolveSessionStatusBadge`：哪些状态必须给徽标（正常态不出徽标，避免噪音）。
 */

import { describe, expect, it } from "vitest";
import { sessionMatchesModuleScope } from "../stores/selectors";
import {
  isEmptySession,
  isRequiresAction,
  resolveSessionBadge,
  resolveSessionStatusBadge,
} from "../utils/sessionStatus";

describe("isRequiresAction：后端状态归一化", () => {
  it("首尾空白不改变 requires_action 判定", () => {
    expect(isRequiresAction("requires_action")).toBe(true);
    expect(isRequiresAction("  requires_action  ")).toBe(true);
    expect(isRequiresAction("running")).toBe(false);
    expect(isRequiresAction(null)).toBe(false);
  });
});

describe("sessionMatchesModuleScope：列表作用域口径", () => {
  it("Hub 记录的 moduleType 优先（与 workspaceId 冲突时以 Hub 为准）", () => {
    const session = { workspaceId: "chat" };
    expect(sessionMatchesModuleScope(session, "media", "media")).toBe(true);
    expect(sessionMatchesModuleScope(session, "media", "chat")).toBe(false);
  });

  it("缺 Hub 记录时按 workspaceId 反推；proj_* 归 project（2026-10-31 §七裁定 2）", () => {
    expect(
      sessionMatchesModuleScope({ workspaceId: "media" }, undefined, "media"),
    ).toBe(true);
    // 裁定变更：`proj_<毫秒>_<随机>` 只有"项目会话"一种含义 ⇒ 反推为 project，
    // 不再落入 chat（原断言"proj_* 无法反推 ⇒ chat"已按裁定作废）。
    expect(
      sessionMatchesModuleScope(
        { workspaceId: "proj_1792831085133_bfc455" },
        undefined,
        "chat",
      ),
    ).toBe(false);
    expect(
      sessionMatchesModuleScope(
        { workspaceId: "proj_1792831085133_bfc455" },
        undefined,
        "project",
      ),
    ).toBe(true);
    expect(
      sessionMatchesModuleScope({ workspaceId: "" }, undefined, "chat"),
    ).toBe(true);
  });

  it("项目作用域：projectId 优先、workspaceId 兜底（与项目页卡片同判据）", () => {
    const pid = "proj_1793116653351_d0760e";
    expect(
      sessionMatchesModuleScope({ projectId: pid }, undefined, "project", pid),
    ).toBe(true);
    expect(
      sessionMatchesModuleScope(
        { workspaceId: pid, projectId: "proj_other" },
        undefined,
        "project",
        pid,
      ),
    ).toBe(false);
    expect(
      sessionMatchesModuleScope(
        { workspaceId: "proj_other" },
        undefined,
        "project",
        pid,
      ),
    ).toBe(false);
  });

  it("项目作用域缺 scopeProjectId 时退化为普通模块比较（不与任何项目 id 比较）", () => {
    expect(
      sessionMatchesModuleScope(
        { workspaceId: "proj_1792831085133_bfc455" },
        "project",
        "project",
      ),
    ).toBe(true);
    expect(
      sessionMatchesModuleScope({ workspaceId: "proj_x" }, "chat", "project"),
    ).toBe(false);
  });
});

describe("isEmptySession：空会话判定", () => {
  it("0 条消息 ⇒ 空；缺字段按 0 处理", () => {
    expect(isEmptySession({ messageCount: 0 })).toBe(true);
    expect(isEmptySession({})).toBe(true);
  });

  it("有消息 ⇒ 非空", () => {
    expect(isEmptySession({ messageCount: 2 })).toBe(false);
  });
});

describe("resolveSessionStatusBadge：状态徽标", () => {
  it("paused ⇒ 警示色；error ⇒ 危险色", () => {
    expect(resolveSessionStatusBadge("paused")?.tone).toBe("warning");
    expect(resolveSessionStatusBadge("error")?.tone).toBe("danger");
  });

  // P1-2（2026-11-06）：等待审批（requires_action）也要有警示徽标
  it("requires_action ⇒ 警示色 + 专属文案键", () => {
    const badge = resolveSessionStatusBadge("requires_action");
    expect(badge?.tone).toBe("warning");
    expect(badge?.labelKey).toBe("chat.sessionStatusRequiresAction");
  });

  it("正常态 / 缺省 / 未知取值 ⇒ 不出徽标", () => {
    expect(resolveSessionStatusBadge("active")).toBeNull();
    expect(resolveSessionStatusBadge(undefined)).toBeNull();
    expect(resolveSessionStatusBadge("")).toBeNull();
    expect(resolveSessionStatusBadge("some-unknown-state")).toBeNull();
  });
});

// 2026-11-21（真机治理 P1-2 产品决策）：审批过期后状态已收敛为 active，
// 列表必须靠持久化标记区分「正常可继续」与「上次卡过期没执行」。
describe("resolveSessionBadge：审批已过期徽标", () => {
  it("active + approvalExpiredAt ⇒ 警示徽标（专属文案键）", () => {
    const badge = resolveSessionBadge({
      status: "active",
      approvalExpiredAt: 1_700_000_000_000,
    });
    expect(badge?.tone).toBe("warning");
    expect(badge?.labelKey).toBe("chat.sessionStatusApprovalExpired");
    expect(badge?.hintKey).toBe("chat.sessionStatusApprovalExpiredHint");
  });

  it("requires_action 优先于过期标记（不同时展示矛盾文案）", () => {
    const badge = resolveSessionBadge({
      status: "requires_action",
      approvalExpiredAt: 1_700_000_000_000,
    });
    expect(badge?.labelKey).toBe("chat.sessionStatusRequiresAction");
  });

  it("无标记 ⇒ 正常态不出徽标；非数字脏值也不出", () => {
    expect(resolveSessionBadge({ status: "active" })).toBeNull();
    expect(
      resolveSessionBadge({
        status: "active",
        approvalExpiredAt: "oops" as unknown as number,
      }),
    ).toBeNull();
  });
});

// A6（2026-12-02）：徽标补**真实原因摘要**（只认后端持久化标记，且按状态配对）
describe("resolveSessionBadge：暂停/出错的原因摘要", () => {
  it("error + failed_stale ⇒ 出错徽标带崩溃原因", () => {
    const badge = resolveSessionBadge({
      status: "error",
      crashRecovery: "failed_stale",
    });
    expect(badge?.tone).toBe("danger");
    expect(badge?.reasonKey).toBe("chat.sessionStatusErrorCrashReason");
  });

  it("paused + recovered_paused ⇒ 暂停徽标带恢复原因", () => {
    const badge = resolveSessionBadge({
      status: "paused",
      crashRecovery: "recovered_paused",
    });
    expect(badge?.tone).toBe("warning");
    expect(badge?.reasonKey).toBe("chat.sessionStatusPausedCrashReason");
  });

  it("paused + empty_active ⇒ 暂停徽标带启动对账原因", () => {
    const badge = resolveSessionBadge({
      status: "paused",
      statusReconcile: "empty_active",
    });
    expect(badge?.reasonKey).toBe("chat.sessionStatusEmptyActiveReason");
  });

  it("标记与状态不配对 ⇒ 不贴错原因（保持通用 hint）", () => {
    // failed_stale 只属于 error；recovered_paused 只属于 paused
    expect(
      resolveSessionBadge({ status: "paused", crashRecovery: "failed_stale" })
        ?.reasonKey,
    ).toBeUndefined();
    expect(
      resolveSessionBadge({
        status: "error",
        crashRecovery: "recovered_paused",
      })?.reasonKey,
    ).toBeUndefined();
    // resumed 表示已续跑，不构成暂停/出错原因
    expect(
      resolveSessionBadge({ status: "paused", crashRecovery: "resumed" })
        ?.reasonKey,
    ).toBeUndefined();
  });

  it("无标记的其他暂停/出错 ⇒ 只有通用 hint，不猜原因", () => {
    expect(
      resolveSessionBadge({ status: "paused" })?.reasonKey,
    ).toBeUndefined();
    expect(resolveSessionBadge({ status: "error" })?.reasonKey).toBeUndefined();
    // 待审批不是暂停/出错轴，不受崩溃标记影响
    expect(
      resolveSessionBadge({
        status: "requires_action",
        crashRecovery: "failed_stale",
      })?.reasonKey,
    ).toBeUndefined();
  });
});
