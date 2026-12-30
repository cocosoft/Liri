/**
 * 工作台分组结构不变量（2026-10-22 用户反馈驱动）
 *
 * 背景：原本 4 组（9/9/7/5），30 个条目在目录页平铺 —— 超出人一次扫视的容量（7±2），
 * 找功能只能逐张读字。改造为每组 ≤6 项，组名即"场景"。
 *
 * 本用例锁住结构本身，防止后续"加一个入口"把组又撑回 9 项：
 *  ① 组数固定为 8，且顺序 = WORKBENCH_GROUPS_META；
 *  ② 每组 1..6 项（上限 6 是本次改造的核心约束）；
 *  ③ 条目总数 = 33 且 id 唯一（防止拆分时漏项/重复登记）；
 *
 * 数量沿革（如实）：拆分时 32 项；`def565eb0`（2026-11-25「收敛 /dream 双入口」）移除
 * `wb-dream` 条目 ⇒ 31 项；2026-12-03（Agent 治理）移除 `wb-loops` / `wb-autoreply`
 * （前者合并到定时任务，后者接线前隐藏）并把定时任务归入「自动化」组 ⇒ 29 项 / 7 组；
 * 2026-12-06（M3）自动回复接线验收后恢复 `wb-autoreply`（「自动化」组，order 20）⇒ 30 项；
 * 2026-12-22 办公、媒体入口迁回左侧高频区（`surfaces: ["high","home"]`）⇒ 工作台 28 项；
 * 2026-12-22 新增「常用模块」组，将项目/笔记/办公/媒体/知识库放入工作台供用户选择 ⇒ 33 项 / 8 组（后续基线 34 项）；
 * 2026-12-26 新增团队任务板入口 `wb-task-board`（「自动化」组，order 16）⇒ 35 项 / 8 组。
 * 2026-12-29 新增消融评测入口 `wb-evals`（「Agent」组，order 40）⇒ 36 项 / 8 组。
 *  ④ 工作台条目不得再借用 `settings.*` 命名（这些页只存在于工作台，名字应自己拥有）；
 *  ⑤ 同组内 `order.workbench` 唯一（否则渲染顺序依赖数组下标，改一行就乱）。
 */
import { describe, expect, it } from "vitest";

import {
  CORE_LOCKED_NAV_IDS,
  NAV_ENTRIES,
  WORKBENCH_GROUPS_META,
  customizableNavEntries,
  highFrequencyNavEntries,
  toEnabledModuleIds,
  workbenchGroups,
} from "../navRegistry";

/** 全模块可见（取 NAV_ENTRIES 里声明的全部 moduleId），确保拿到完整条目集 */
const allModules = NAV_ENTRIES.filter((entry) => entry.moduleId).map(
  (entry) => ({
    id: entry.moduleId as string,
  }),
);
const groups = workbenchGroups(toEnabledModuleIds(allModules));

describe("工作台分组结构（8 组 × ≤6 项）", () => {
  it("组数固定为 8，顺序与 META 一致", () => {
    expect(groups).toHaveLength(8);
    expect(groups.map((group) => group.id)).toEqual(
      WORKBENCH_GROUPS_META.map((group) => group.id),
    );
  });

  it("每组 1..6 项（上限 6 是人一次扫视的容量）", () => {
    for (const group of groups) {
      expect(group.items.length).toBeGreaterThan(0);
      expect(group.items.length).toBeLessThanOrEqual(6);
    }
  });

  it("条目总数 36 且 id 唯一（拆分不漏项、不重复登记）", () => {
    const items = groups.flatMap((group) => group.items);
    expect(items).toHaveLength(36);
    expect(new Set(items.map((item) => item.id)).size).toBe(items.length);
    // 工作台条目必须是页面型（无 path 的动作型入口不该出现在目录页）
    expect(items.filter((item) => !item.path)).toEqual([]);
  });

  it("工作台条目不再借用 settings.* 命名", () => {
    const borrowed = groups
      .flatMap((group) => group.items)
      .filter((item) => item.labelKey.startsWith("settings."));
    expect(borrowed.map((item) => `${item.id} → ${item.labelKey}`)).toEqual([]);
  });

  it("同组内 order.workbench 唯一（渲染顺序不依赖数组下标）", () => {
    for (const group of groups) {
      const orders = group.items.map((item) => item.order?.workbench ?? 0);
      expect(new Set(orders).size).toBe(orders.length);
    }
  });

  /**
   * 2026-12-03（Agent 治理 P3-5）：组内职责边界。
   * 「Agent」只放定义与运行，「自动化」只放调度；禁止把「配置了但不生效」的页面塞回 Agent 组。
   */
  it("「Agent」组只放任务 / 管理 / 高级 / 评测", () => {
    const agent = groups.find((group) => group.id === "agent");
    expect(agent?.items.map((item) => item.id)).toEqual([
      "wb-agent",
      "wb-council",
      "wb-agent-advanced",
      "wb-evals",
    ]);
  });

  it("「自动化」组放定时任务 / 工作流 / 任务板 / 自动回复（循环已合并）", () => {
    const automation = groups.find((group) => group.id === "automation");
    expect(automation?.items.map((item) => item.id)).toEqual([
      "wb-cron",
      "wb-workflows",
      "wb-task-board",
      "wb-autoreply",
    ]);
  });

  it("循环 / 重复任务入口不再出现在工作台", () => {
    const ids = groups.flatMap((group) => group.items.map((item) => item.id));
    for (const legacy of ["wb-loops", "wb-tasks"]) {
      expect(ids).not.toContain(legacy);
    }
  });

  it("项目/笔记/办公/媒体/知识库同时位于高频区与工作台「常用模块」", () => {
    const workbenchIds = groups.flatMap((group) =>
      group.items.map((item) => item.id),
    );
    const highIds = highFrequencyNavEntries(toEnabledModuleIds(allModules)).map(
      (item) => item.id,
    );
    for (const id of [
      "projects",
      "notebook-notes",
      "wb-office",
      "wb-media",
      "knowledge",
    ]) {
      expect(workbenchIds).toContain(id);
      expect(highIds).toContain(id);
    }
    expect(
      groups
        .find((group) => group.id === "modules")
        ?.items.map((item) => item.id),
    ).toEqual([
      "projects",
      "notebook-notes",
      "wb-office",
      "wb-media",
      "knowledge",
    ]);
    expect(workbenchIds).not.toContain("chat");
    expect(workbenchIds).not.toContain("home");
  });

  it("高频区支持用户自定义选择与排序；首页/对话固定，可选条目来自高频区 + 工作台", () => {
    const enabledIds = toEnabledModuleIds(allModules);
    expect(
      highFrequencyNavEntries(enabledIds, ["wb-media", "wb-office"]).map(
        (item) => item.id,
      ),
    ).toEqual(["home", "chat", "wb-media", "wb-office"]);

    const candidates = customizableNavEntries(enabledIds).map(
      (item) => item.id,
    );
    expect(candidates).toContain("projects");
    expect(candidates).toContain("notebook-notes");
    expect(candidates).toContain("knowledge");
    expect(candidates).toContain("wb-office");
    expect(candidates).toContain("wb-media");
    expect(candidates).toContain("wb-agent");
    expect(candidates).not.toContain("home");
    expect(candidates).not.toContain("chat");
    expect(candidates).not.toContain("settings");
  });
});

/**
 * #2663（T7 准备）：核心工作台入口补齐 coreLocked / extensionSlot / moduleId 分类与锁定名单。
 * 仅元数据与测试，不改变当前导航渲染顺序/可见性（上方既有用例继续锁定行为）。
 */
describe("工作台入口分类与核心锁定（#2663）", () => {
  const workbenchEntries = NAV_ENTRIES.filter((entry) =>
    entry.surfaces.includes("workbench"),
  );
  const allowedSlots = new Set([
    "modules",
    "observability-widget",
    "connector",
    "personal",
  ]);

  it("所有 workbench 入口都有明确分类（coreLocked / extensionSlot / moduleId）", () => {
    const unclassified = workbenchEntries
      .filter(
        (entry) =>
          entry.coreLocked !== true &&
          entry.extensionSlot === undefined &&
          entry.moduleId === undefined,
      )
      .map((entry) => entry.id);
    expect(unclassified).toEqual([]);
  });

  it("coreLocked 标记与 CORE_LOCKED_NAV_IDS 一一对应，id 均存在且唯一", () => {
    const flagged = workbenchEntries
      .filter((entry) => entry.coreLocked === true)
      .map((entry) => entry.id)
      .sort();
    expect([...CORE_LOCKED_NAV_IDS].sort()).toEqual(flagged);
    expect(new Set(CORE_LOCKED_NAV_IDS).size).toBe(CORE_LOCKED_NAV_IDS.length);
    const allIds = new Set(NAV_ENTRIES.map((entry) => entry.id));
    expect(CORE_LOCKED_NAV_IDS.filter((id) => !allIds.has(id))).toEqual([]);
  });

  it("锁定名单覆盖控制面/宿主页必备 id（规格 §9.3）", () => {
    for (const id of [
      "wb-models",
      "wb-mcp",
      "wb-plugins",
      "wb-permissions",
      "wb-apikeys",
      "wb-oauth",
      "wb-terminal",
      "wb-sandbox",
      "wb-security",
      "wb-dashboard",
      "wb-usage",
      "wb-logs",
      "wb-bg",
      "wb-agent",
      "wb-council",
      "wb-agent-advanced",
      "wb-skills",
      "projects",
      "wb-files",
    ]) {
      expect(CORE_LOCKED_NAV_IDS).toContain(id);
    }
  });

  it("锁定入口与可扩展槽不混淆（互斥 + slot 取值合法 + 试点不在锁定名单）", () => {
    expect(
      workbenchEntries.filter(
        (entry) =>
          entry.coreLocked === true && entry.extensionSlot !== undefined,
      ),
    ).toEqual([]);
    for (const entry of workbenchEntries) {
      if (entry.extensionSlot !== undefined) {
        expect(allowedSlots.has(entry.extensionSlot)).toBe(true);
      }
    }
    for (const id of ["wb-evals", "notebook-notes", "wb-liri", "wb-buddy"]) {
      expect(CORE_LOCKED_NAV_IDS).not.toContain(id);
      expect(
        workbenchEntries.find((entry) => entry.id === id)?.extensionSlot,
      ).toBeDefined();
    }
  });
});
