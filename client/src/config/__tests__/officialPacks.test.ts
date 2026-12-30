/**
 * W5：官方扩展包目录与导航入口的 DROP_OFFICE/DROP_MEDIA 变体裁剪判定。
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  OFFICIAL_WORKBENCH_PACKS,
  getVariantDropFlags,
  isNavEntryDroppedByVariant,
} from "../officialPacks";

const REPO_ROOT = resolve(__dirname, "../../../..");

describe("官方扩展包目录（W5）", () => {
  it("目录条目对应的 manifest 存在且 id 一致", () => {
    expect(OFFICIAL_WORKBENCH_PACKS.map((pack) => pack.id)).toEqual(
      expect.arrayContaining([
        "openliri.wb-evals",
        "openliri.wb-tts",
        "openliri.wb-image",
        "openliri.wb-office",
        "openliri.wb-media",
        "openliri.wb-voice",
      ]),
    );
    for (const pack of OFFICIAL_WORKBENCH_PACKS) {
      const manifestPath = resolve(
        REPO_ROOT,
        "extensions",
        pack.dir,
        "workbench.manifest.json",
      );
      expect(existsSync(manifestPath), pack.id).toBe(true);
      const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as {
        id?: string;
      };
      expect(manifest.id, pack.id).toBe(pack.id);
    }
  });

  it("变体 DROP 标记只隐藏对应领域入口，不影响 core 控制面", () => {
    const none = getVariantDropFlags({});
    expect(none).toEqual({ dropOffice: false, dropMedia: false });
    expect(isNavEntryDroppedByVariant("wb-office", none)).toBe(false);

    const officeOnly = getVariantDropFlags({ VITE_DROP_OFFICE: "true" });
    expect(officeOnly).toEqual({ dropOffice: true, dropMedia: false });
    expect(isNavEntryDroppedByVariant("wb-office", officeOnly)).toBe(true);
    expect(isNavEntryDroppedByVariant("wb-media", officeOnly)).toBe(false);
    expect(isNavEntryDroppedByVariant("wb-models", officeOnly)).toBe(false);

    const both = getVariantDropFlags({
      VITE_DROP_OFFICE: "true",
      VITE_DROP_MEDIA: "true",
    });
    for (const id of [
      "wb-office",
      "wb-media",
      "wb-tts",
      "wb-image",
      "wb-voice-test",
    ]) {
      expect(isNavEntryDroppedByVariant(id, both), id).toBe(true);
    }
    for (const id of ["wb-evals", "wb-files", "projects", "wb-mcp"]) {
      expect(isNavEntryDroppedByVariant(id, both), id).toBe(false);
    }
  });
});
