import { describe, expect, it } from "vitest";
import {
  buildStrategyOptions,
  type AgentCatalogEntry,
} from "../agentAdvancedSelectors";

function entry(overrides: Partial<AgentCatalogEntry>): AgentCatalogEntry {
  return {
    agentId: "general",
    name: "General",
    description: "General purpose",
    source: "builtin",
    enabled: true,
    model: null,
    canDelegate: false,
    supportBackground: true,
    ...overrides,
  };
}

describe("buildStrategyOptions", () => {
  it("排除 PDCA 角色（不是合法 subagent_type）", () => {
    const options = buildStrategyOptions([
      entry({ agentId: "general", name: "General", source: "builtin" }),
      entry({
        agentId: "architect",
        name: "架构师",
        source: "db",
        canDelegate: false,
      }),
      entry({
        agentId: "planner",
        name: "Planner",
        source: "pdca",
        phase: "plan",
      }),
    ]);

    expect(options.map((o) => o.id)).toEqual(["general", "architect"]);
    expect(options.some((o) => o.id === "planner")).toBe(false);
  });

  it("排除 kind=internal 的内部编排角色（Swarm verifier / synthesizer）", () => {
    const options = buildStrategyOptions([
      entry({ agentId: "general", source: "builtin", kind: "selectable" }),
      entry({
        agentId: "swarm-verifier",
        name: "Swarm 验证者",
        source: "internal",
        kind: "internal",
      }),
      entry({
        agentId: "swarm-synthesizer",
        name: "Swarm 综合者",
        source: "internal",
        kind: "internal",
      }),
    ]);

    expect(options.map((o) => o.id)).toEqual(["general"]);
  });

  it("DB 角色与内置代理使用不同图标", () => {
    const options = buildStrategyOptions([
      entry({ agentId: "general", source: "builtin" }),
      entry({ agentId: "architect", source: "db" }),
    ]);
    expect(options.find((o) => o.id === "general")?.icon).toBe("⚙️");
    expect(options.find((o) => o.id === "architect")?.icon).toBe("🧩");
  });

  it("已禁用的 DB 角色不作为可选策略", () => {
    const options = buildStrategyOptions([
      entry({ agentId: "general", source: "builtin" }),
      entry({ agentId: "architect", source: "db", enabled: true }),
      entry({ agentId: "retired", source: "db", enabled: false }),
    ]);
    expect(options.map((o) => o.id)).toEqual(["general", "architect"]);
  });
});
