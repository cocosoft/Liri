import { describe, expect, it } from "vitest";
import type { ModelInfo } from "../../../types";
import { filterModels } from "../modelListFilter";

const models = [
  {
    id: "uuid-1",
    modelId: "deepseek-chat",
    name: "DeepSeek Chat",
    provider: "DeepSeek",
    providerId: "p-1",
    type: "chat",
    context_length: 128000,
    capabilities: ["tool_use", "vision"],
    enabled: true,
  },
  {
    id: "uuid-2",
    modelId: "qwen3-vl:latest",
    name: "Qwen3 VL",
    provider: "Ollama",
    providerId: "p-2",
    type: "multimodal",
    context_length: 32768,
    capabilities: ["vision"],
    enabled: true,
  },
] as unknown as ModelInfo[];

describe("filterModels（Issue #469）", () => {
  it("空查询/空白查询返回全量原列表", () => {
    expect(filterModels(models, "")).toBe(models);
    expect(filterModels(models, "   ")).toBe(models);
  });

  it("按名称 / 模型 ID / 供应商 / 类型 / 能力匹配，大小写不敏感且忽略首尾空格", () => {
    expect(filterModels(models, " deepseek ").map((m) => m.id)).toEqual([
      "uuid-1",
    ]);
    expect(filterModels(models, "QWEN3-VL").map((m) => m.id)).toEqual([
      "uuid-2",
    ]);
    expect(filterModels(models, "ollama").map((m) => m.id)).toEqual(["uuid-2"]);
    expect(filterModels(models, "multimodal").map((m) => m.id)).toEqual([
      "uuid-2",
    ]);
    expect(filterModels(models, "tool_use").map((m) => m.id)).toEqual([
      "uuid-1",
    ]);
    expect(filterModels(models, "vision").map((m) => m.id)).toEqual([
      "uuid-1",
      "uuid-2",
    ]);
  });

  it("无匹配返回空数组且不修改入参", () => {
    expect(filterModels(models, "no-such-model")).toEqual([]);
    expect(models).toHaveLength(2);
  });
});
