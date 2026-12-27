/**
 * Agent 治理接线守卫（2026-12-03）
 *
 * 锁住 P0 的关键口径，防止后续改动回退：
 * - `/agent` = Agent 任务，`/agent/roles` = Agent 管理；
 * - 循环不再出现在工作台导航；自动回复于 M3（2026-12-06）接线验收后恢复入口；
 * - 定时任务归入「自动化」组；
 * - 前端不得再引入假成功兜底。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "../");

describe("Agent 治理接线守卫", () => {
  const nav = readFileSync(join(SRC, "config/navRegistry.ts"), "utf-8");

  it("Agent 任务 / Agent 管理使用正确 labelKey", () => {
    expect(nav).toContain('id: "wb-agent"');
    expect(nav).toContain('labelKey: "nav.agentTasks"');
    expect(nav).toContain('id: "wb-council"');
    expect(nav).toContain('labelKey: "nav.agentManagement"');
  });

  it("循环不再有工作台导航入口；自动回复于 M3 恢复入口", () => {
    expect(nav.includes("wb-loops")).toBe(false);
    // 2026-12-06（M3）：自动回复接线验收后恢复工作台「自动化」组入口
    expect(nav).toContain('id: "wb-autoreply"');
    expect(nav).toContain('path: "/autoreply"');
  });

  it("定时任务归入 automation 组", () => {
    expect(nav).toContain('id: "wb-cron"');
    expect(nav).toContain('workbenchGroup: "automation"');
  });

  it("agentService 不得再包含假成功兜底", () => {
    const service = readFileSync(
      join(SRC, "services/agentService.ts"),
      "utf-8",
    );
    expect(service.includes("createMemoryAgentService")).toBe(false);
    expect(service.includes("Agent execution unavailable")).toBe(false);
  });

  it("agentService 不调用未注册的 Tauri fallback 命令", () => {
    const service = readFileSync(
      join(SRC, "services/agentService.ts"),
      "utf-8",
    );
    expect(service.includes("tryTauri(")).toBe(false);
    expect(service.includes("execute_agent_task")).toBe(false);
  });

  it("Agent 管理页路径参数统一编码 agentId", () => {
    const page = readFileSync(
      join(SRC, "components/views/CouncilAgentRolesPage.tsx"),
      "utf-8",
    );
    expect(page).toContain("encodeURIComponent(editingId)");
    expect(page).toContain("encodeURIComponent(deleteTarget.agentId)");
    expect(page).toContain("encodeURIComponent(role.agentId)");
  });
});
