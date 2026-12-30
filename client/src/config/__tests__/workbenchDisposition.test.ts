/**
 * W0：工作台模块处置台账门禁。
 *
 * 所有 CORE_NAV_ENTRIES 必须在 .trae/architecture/workbench-module-disposition.json
 * 有明确处置（coreLocked / hostOptional / domainMcp / uiExtension），
 * 且 coreLocked 名单与 CORE_LOCKED_NAV_IDS 完全一致。
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  CORE_LOCKED_NAV_IDS,
  CORE_NAV_ENTRIES,
  EXTENSIBLE_NAV_SLOTS,
} from "../navRegistry";

type Disposition = "coreLocked" | "hostOptional" | "domainMcp" | "uiExtension";

interface DispositionEntry {
  disposition: Disposition;
  extensionSlot?: string;
  targetPack?: string;
  mcpServer?: string;
  stage?: string;
  reason?: string;
}

interface DispositionFile {
  version: number;
  entries: Record<string, DispositionEntry>;
}

const DISPOSITION_PATH = resolve(
  __dirname,
  "../../../../.trae/architecture/workbench-module-disposition.json",
);

function loadDisposition(): DispositionFile {
  return JSON.parse(readFileSync(DISPOSITION_PATH, "utf-8")) as DispositionFile;
}

describe("工作台模块处置台账（W0）", () => {
  it("每个 CORE_NAV_ENTRIES 都有处置记录，且无未知入口", () => {
    const file = loadDisposition();
    expect(file.version).toBe(1);
    const navIds = CORE_NAV_ENTRIES.map((entry) => entry.id).sort();
    const ledgerIds = Object.keys(file.entries).sort();
    expect(ledgerIds).toEqual(navIds);
    for (const [id, entry] of Object.entries(file.entries)) {
      expect(
        ["coreLocked", "hostOptional", "domainMcp", "uiExtension"],
        id,
      ).toContain(entry.disposition);
    }
  });

  it("CORE_LOCKED_NAV_IDS 全部登记为 coreLocked，且无额外未登记锁定入口", () => {
    const file = loadDisposition();
    const ledgerLocked = Object.entries(file.entries)
      .filter(([, entry]) => entry.disposition === "coreLocked")
      .map(([id]) => id)
      .sort();
    // 全局壳层（非 workbench nav 条目）同样锁定，但不进入 workbench 的 CORE_LOCKED_NAV_IDS 名单；
    // navRegistry 既有测试锁定 workbench 条目与 CORE_LOCKED_NAV_IDS 的对应关系。
    const globalShellIds = [
      "home",
      "chat",
      "settings",
      "notifications",
      "workbench",
    ];
    expect(ledgerLocked).toEqual(
      [...new Set([...CORE_LOCKED_NAV_IDS, ...globalShellIds])].sort(),
    );
    for (const id of CORE_LOCKED_NAV_IDS) {
      expect(file.entries[id]?.disposition, id).toBe("coreLocked");
      expect(file.entries[id]?.reason, id).toBeTruthy();
    }
  });

  it("extensionSlot 只能取 EXTENSIBLE_NAV_SLOTS，domainMcp 声明 mcpServer", () => {
    const file = loadDisposition();
    for (const [id, entry] of Object.entries(file.entries)) {
      if (entry.extensionSlot !== undefined) {
        expect(
          EXTENSIBLE_NAV_SLOTS as readonly string[],
          id,
        ).toContain(entry.extensionSlot);
      }
      if (entry.disposition === "domainMcp") {
        expect(entry.mcpServer, id).toBeTruthy();
      }
      if (entry.disposition === "uiExtension") {
        expect(entry.targetPack, id).toBeTruthy();
      }
    }
  });
});
