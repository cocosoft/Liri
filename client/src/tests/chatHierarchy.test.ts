// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 会话信息层级策略（P3-3，2026-12-21）
 */

import { describe, expect, it } from "vitest";
import {
  classifyChatBlockTier,
  isTierVisibleByDefault,
  shouldExposeAction,
} from "../components/ChatArea/chatHierarchy";

describe("chatHierarchy", () => {
  it("主信息默认可见且承载动作", () => {
    for (const type of ["text", "question", "inbox", "deliverable", "diff"]) {
      const tier = classifyChatBlockTier(type);
      expect(tier).toBe("primary");
      expect(isTierVisibleByDefault(tier)).toBe(true);
      expect(shouldExposeAction(tier)).toBe(true);
    }
  });

  it("过程信息默认折叠（思考/工具/计划/工作流）", () => {
    for (const type of [
      "thinking",
      "tool_call",
      "task_decomposition",
      "todo",
      "status",
      "pdca_workflow",
    ]) {
      const tier = classifyChatBlockTier(type);
      expect(tier).toBe("process");
      expect(isTierVisibleByDefault(tier)).toBe(false);
      expect(shouldExposeAction(tier)).toBe(false);
    }
  });

  it("未知与内部诊断归入 debug 且默认收起", () => {
    for (const type of ["diagnostic", "unknown_internal_block"]) {
      const tier = classifyChatBlockTier(type);
      expect(tier).toBe("debug");
      expect(isTierVisibleByDefault(tier)).toBe(false);
    }
  });
});
