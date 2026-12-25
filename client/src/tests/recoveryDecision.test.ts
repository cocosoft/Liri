import { describe, expect, it } from "vitest";
import { describeRecoveryDecision } from "../utils/recoveryDecision";

describe("恢复候选决策文案", () => {
  it("映射 resume/ask/skip 及常见原因", () => {
    expect(describeRecoveryDecision({ action: "resume", reason: "allowed" })).toBe(
      "可自动恢复",
    );
    expect(
      describeRecoveryDecision({ action: "skip", reason: "pending-approval" }),
    ).toBe("等待审批，暂不恢复");
    expect(
      describeRecoveryDecision({ action: "skip", reason: "settled" }),
    ).toBe("已标记收尾");
    expect(
      describeRecoveryDecision({ action: "ask", reason: "ask-policy" }),
    ).toBe("策略要求人工确认");
    expect(
      describeRecoveryDecision({ action: "ask", reason: "crash-loop" }),
    ).toBe("连续失败，需人工确认");
    expect(
      describeRecoveryDecision({ action: "ask", reason: "unknown" }),
    ).toBe("需人工确认");
    expect(describeRecoveryDecision({ action: "skip", reason: "other" })).toBe(
      "跳过自动恢复",
    );
  });
});
