import { describe, expect, it } from "vitest";
import {
  buildPluginConfigPatch,
  initialPluginConfigDraft,
} from "../pluginConfigForm";
import type { PluginConfigView } from "../../services/pluginMarketplaceService";

const view: PluginConfigView = {
  pluginId: "demo",
  values: { retries: 3, tags: ["a"], extra: { x: 1 } },
  items: [
    {
      key: "name",
      type: "string",
      label: "名称",
      required: true,
      value: "demo",
      isSet: true,
    },
    {
      key: "theme",
      type: "select",
      label: "主题",
      required: false,
      value: "dark",
      isSet: false,
      options: [
        { label: "深色", value: "dark" },
        { label: "浅色", value: "light" },
      ],
    },
    {
      key: "retries",
      type: "number",
      label: "重试次数",
      required: true,
      value: 3,
      isSet: true,
    },
    {
      key: "verbose",
      type: "boolean",
      label: "详细日志",
      required: false,
      value: false,
      isSet: false,
    },
    {
      key: "tags",
      type: "array",
      label: "标签",
      required: false,
      value: ["a"],
      isSet: true,
    },
    {
      key: "extra",
      type: "object",
      label: "扩展",
      required: false,
      value: { x: 1 },
      isSet: true,
    },
  ],
};

describe("pluginConfigForm（#129）", () => {
  it("初始草稿覆盖全部类型并可逆", () => {
    const draft = initialPluginConfigDraft(view);
    expect(draft.name).toBe("demo");
    expect(draft.theme).toBe("dark");
    expect(draft.retries).toBe("3");
    expect(draft.verbose).toBe("false");
    expect(JSON.parse(draft.tags ?? "")).toEqual(["a"]);
    expect(JSON.parse(draft.extra ?? "")).toEqual({ x: 1 });
  });

  it("按 type 转换并生成合法 patch", () => {
    const draft = initialPluginConfigDraft(view);
    const result = buildPluginConfigPatch(view.items, {
      ...draft,
      theme: "light",
      retries: "5",
      verbose: "true",
      tags: '["b","c"]',
      extra: '{"k":2}',
    });
    expect(result).toEqual({
      ok: true,
      values: {
        name: "demo",
        theme: "light",
        retries: 5,
        verbose: true,
        tags: ["b", "c"],
        extra: { k: 2 },
      },
    });
  });

  it("非法数字 / JSON / 对象类型返回逐项错误", () => {
    const draft = initialPluginConfigDraft(view);
    const result = buildPluginConfigPatch(view.items, {
      ...draft,
      retries: "abc",
      tags: "not-json",
      extra: "[1,2]",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.join("\n")).toContain("重试次数");
      expect(result.errors.join("\n")).toContain("标签");
      expect(result.errors.join("\n")).toContain("扩展");
    }
  });

  it("select 未设置且无默认值时草稿取首个选项", () => {
    const selectView: PluginConfigView = {
      ...view,
      items: [
        {
          key: "theme",
          type: "select",
          label: "主题",
          required: false,
          value: undefined,
          isSet: false,
          options: [
            { label: "深色", value: "dark" },
            { label: "浅色", value: "light" },
          ],
        },
      ],
    };
    const draft = initialPluginConfigDraft(selectView);
    expect(draft.theme).toBe("dark");
    expect(buildPluginConfigPatch(selectView.items, draft)).toEqual({
      ok: true,
      values: { theme: "dark" },
    });
  });

  it("必填字符串为空白时报错", () => {
    const draft = initialPluginConfigDraft(view);
    const missing = buildPluginConfigPatch(view.items, {
      ...draft,
      name: "   ",
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.errors.join("\n")).toContain("名称");
    }
  });

  it("必填数字为空时报错，空数组/对象按空值处理", () => {
    const draft = initialPluginConfigDraft(view);
    const missingNumber = buildPluginConfigPatch(view.items, {
      ...draft,
      retries: "",
    });
    expect(missingNumber.ok).toBe(false);

    const emptyCollections = buildPluginConfigPatch(view.items, {
      ...draft,
      tags: "",
      extra: "",
    });
    expect(emptyCollections).toEqual({
      ok: true,
      values: expect.objectContaining({ tags: [], extra: {} }),
    });
  });
});
