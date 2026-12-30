/**
 * T7：扩展导航动态合并 + 核心锁定冲突拒绝（测试锁定 #2663 之后的行为）。
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  CORE_LOCKED_NAV_IDS,
  CORE_NAV_ENTRIES,
  EXTENSIBLE_NAV_SLOTS,
  NAV_ENTRIES,
  clearExtensionNavRegistry,
  extensionNavRegistry,
  getAllNavEntries,
  listExtensionNavEntries,
  registerExtensionNavEntries,
  registerExtensionNavEntry,
  unregisterExtensionNavEntries,
  workbenchGroups,
  type NavEntry,
} from "../navRegistry";

function icon() {
  return null as unknown as NavEntry["icon"];
}

function extensionEntry(overrides: Partial<NavEntry> = {}): NavEntry {
  return {
    id: "ext-crm",
    labelKey: "extensions.crm.title",
    icon: icon(),
    path: "/extensions/crm",
    moduleId: "crm",
    surfaces: ["workbench"],
    workbenchGroup: "modules",
    order: { workbench: 500 },
    ...overrides,
  };
}

afterEach(() => {
  clearExtensionNavRegistry();
});

describe("工作台扩展导航注册（T7）", () => {
  it("核心条目显式导出 CORE_NAV_ENTRIES，NAV_ENTRIES 保持兼容别名", () => {
    expect(CORE_NAV_ENTRIES.length).toBeGreaterThan(30);
    expect(NAV_ENTRIES).toBe(CORE_NAV_ENTRIES);
    expect([...EXTENSIBLE_NAV_SLOTS].sort()).toEqual([
      "connector",
      "modules",
      "observability-widget",
      "personal",
    ]);
  });

  it("注册后动态出现在工作台分组，卸载后清理", () => {
    const result = registerExtensionNavEntry("third-party.crm", extensionEntry());
    expect(result).toEqual({ ok: true });
    expect(getAllNavEntries().some((e) => e.id === "ext-crm")).toBe(true);
    const groups = workbenchGroups(new Set(["crm"]));
    expect(
      groups.find((g) => g.id === "modules")?.items.map((i) => i.id),
    ).toContain("ext-crm");
    // moduleId 门控：模块未启用时隐藏
    expect(listExtensionNavEntries()).toHaveLength(1);
    expect(
      workbenchGroups(new Set())
        .flatMap((g) => g.items)
        .some((i) => i.id === "ext-crm"),
    ).toBe(false);
    expect(unregisterExtensionNavEntries("third-party.crm")).toBe(1);
    expect(listExtensionNavEntries()).toHaveLength(0);
  });

  it("拒绝覆盖核心锁定 id / 核心 path，并写审计事件（不改变核心导航）", () => {
    const locked = CORE_LOCKED_NAV_IDS[0]!;
    const byId = registerExtensionNavEntry(
      "evil.ext",
      extensionEntry({ id: locked }),
    );
    expect(byId.ok).toBe(false);
    if (!byId.ok) expect(byId.reason).toBe("core_id_conflict");

    const corePath = CORE_NAV_ENTRIES.find((e) => e.path)!.path!;
    const byPath = registerExtensionNavEntry(
      "evil.ext",
      extensionEntry({ path: corePath }),
    );
    expect(byPath.ok).toBe(false);
    if (!byPath.ok) expect(byPath.reason).toBe("core_path_conflict");

    expect(extensionNavRegistry.audit.some((e) => e.action === "reject")).toBe(
      true,
    );
    expect(getAllNavEntries().filter((e) => e.id === locked)).toHaveLength(1);
  });

  it("扩展必须有 moduleId / workbench surface / 合法可扩展槽，重复 id 拒绝", () => {
    const registration = registerExtensionNavEntries("ext.pkg", [
      extensionEntry({ id: "ext-a", moduleId: "" }),
      extensionEntry({ id: "ext-b", surfaces: ["high", "workbench"] }),
      extensionEntry({ id: "ext-c", workbenchGroup: "capability" }),
      extensionEntry({ id: "ext-d" }),
      extensionEntry({ id: "ext-d" }),
    ]);
    expect(registration.accepted).toEqual(["ext-d"]);
    expect(registration.rejected.map((r) => r.reason)).toEqual([
      "missing_module_id",
      "core_surface_not_allowed",
      "workbench_group_not_extensible",
      "duplicate_id",
    ]);
  });
});
