/**
 * W5：已安装扩展 manifest → 扩展导航注册（动态合并 / 禁用即移除）。
 */
import { afterEach, describe, expect, it } from "vitest";

import {
  clearExtensionNavRegistry,
  getAllNavEntries,
  workbenchGroups,
} from "../navRegistry";
import {
  syncInstalledExtensionModules,
  syncInstalledExtensionNavEntries,
} from "../installedExtensionNav";

afterEach(() => {
  clearExtensionNavRegistry();
});

const installed = [
  {
    id: "openliri.wb-tts",
    name: "语音合成",
    moduleId: "ext.openliri.wb-tts",
    enabled: true,
    state: "enabled",
    workbench: {
      group: "modules",
      nav: {
        label: { default: "TTS", zh: "语音合成" },
        description: { default: "TTS workspace" },
        order: 60,
      },
      ui: { mode: "iframe", entry: "/ui/index.html", apiVersion: 1 },
    },
  },
];

describe("已安装扩展导航同步（W5）", () => {
  it("启用扩展注册工作台入口，禁用后移除", () => {
    syncInstalledExtensionNavEntries(installed as never);
    const entries = getAllNavEntries().filter((entry) =>
      entry.id.startsWith("ext-nav:"),
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "ext-nav:openliri.wb-tts",
      labelKey: "TTS",
      path: "/extensions/openliri.wb-tts",
      moduleId: "ext.openliri.wb-tts",
      workbenchGroup: "modules",
    });
    const modules = workbenchGroups(new Set(["ext.openliri.wb-tts"])).find(
      (group) => group.id === "modules",
    );
    expect(modules?.items.map((item) => item.id)).toContain(
      "ext-nav:openliri.wb-tts",
    );
    // 已启用官方扩展接管旧内置入口，避免重复
    expect(getAllNavEntries().some((entry) => entry.id === "wb-tts")).toBe(
      false,
    );

    syncInstalledExtensionNavEntries([
      { ...installed[0]!, enabled: false, state: "installed" },
    ] as never);
    expect(
      getAllNavEntries().filter((entry) => entry.id.startsWith("ext-nav:")),
    ).toHaveLength(0);
    expect(getAllNavEntries().some((entry) => entry.id === "wb-tts")).toBe(
      true,
    );
  });

  it("同步扩展 moduleId 注册/清理到模块门控集合", () => {
    const registered: string[] = [];
    const unregistered: string[] = [];
    const modules: Array<{ id: string; type: string }> = [
      { id: "chat", type: "chat" },
      { id: "ext.old", type: "extension" },
    ];
    const store = {
      get modules() {
        return modules as never;
      },
      registerModule(module: { id: string; type?: string }) {
        registered.push(module.id);
        if (!modules.some((item) => item.id === module.id)) {
          modules.push({ id: module.id, type: module.type ?? "extension" });
        }
      },
      unregisterModule(id: string) {
        unregistered.push(id);
        const index = modules.findIndex((item) => item.id === id);
        if (index >= 0) modules.splice(index, 1);
      },
    };
    syncInstalledExtensionModules(installed as never, store);
    expect(registered).toEqual(["ext.openliri.wb-tts"]);
    expect(unregistered).toEqual(["ext.old"]);

    syncInstalledExtensionModules(
      [{ ...installed[0]!, enabled: false, state: "installed" }] as never,
      store,
    );
    expect(unregistered).toEqual(["ext.old", "ext.openliri.wb-tts"]);
  });

  it("超过扩展槽上限的组不注册", () => {
    syncInstalledExtensionNavEntries([
      {
        ...installed[0]!,
        workbench: {
          ...installed[0]!.workbench,
          group: "agent",
        },
      },
    ] as never);
    expect(
      getAllNavEntries().filter((entry) => entry.id.startsWith("ext-nav:")),
    ).toHaveLength(0);
  });
});
