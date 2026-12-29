// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-02（用户裁定方案 1）：过程组默认隐藏。
 *
 * 小白用户只看结果 ⇒ 聊天里不再默认渲染「过程」卡片，只保留一个「查看过程」入口；
 * 但失败 / 等待审批等异常信号必须在入口上可见，不能因隐藏而失声。
 */
import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import ProcessGroupGate from "../components/ChatArea/ProcessGroupGate";
import type { MessageBlock, ToolCall } from "../types";
import { getToolDisplayName } from "../utils/toolHumanSummary";

function makeBlock(toolCall: ToolCall): MessageBlock {
  return {
    id: `blk-${toolCall.id}`,
    type: "tool_call",
    content: "",
    toolCall,
    isStreaming: false,
    toolCallId: toolCall.id,
    groupId: "grp-gate-test",
  };
}

describe("ProcessGroupGate（过程组默认隐藏）", () => {
  it("默认只显示「查看过程」，不渲染工具名", () => {
    const block = makeBlock({
      id: "c1",
      name: "file_read",
      arguments: { file_path: "a.txt" },
      status: "completed",
    });
    render(<ProcessGroupGate blocks={[block]} variant="inline" />);

    expect(screen.getByText("查看过程")).toBeTruthy();
    expect(screen.queryByText(getToolDisplayName("file_read"))).toBeNull();
  });

  it("点击「查看过程」后才渲染工具行内标签", () => {
    const block = makeBlock({
      id: "c2",
      name: "file_read",
      arguments: { file_path: "b.txt" },
      status: "completed",
    });
    render(<ProcessGroupGate blocks={[block]} variant="inline" />);

    fireEvent.click(screen.getByText("查看过程"));

    expect(screen.getByText(getToolDisplayName("file_read"))).toBeTruthy();
    expect(screen.queryByText("查看过程")).toBeNull();
  });

  it("失败组在隐藏状态下仍给出失败提示", () => {
    const block = makeBlock({
      id: "c3",
      name: "bash",
      arguments: { command: "exit 1" },
      status: "failed",
    });
    render(<ProcessGroupGate blocks={[block]} variant="full" />);

    expect(screen.getByText(/失败/)).toBeTruthy();
    expect(screen.getByText("查看过程")).toBeTruthy();

    // 一次点击就要看到工具行（不再需要二次点击组头）
    fireEvent.click(screen.getByText("查看过程"));
    expect(
      screen.getAllByText(getToolDisplayName("bash")).length,
    ).toBeGreaterThan(0);
  });

  it("#1879：中间工具失败但后续成功完成 ⇒ 入口不再标「失败」", () => {
    const failed = makeBlock({
      id: "c5",
      name: "bash",
      arguments: { command: "exit 1" },
      status: "failed",
    });
    const completed = makeBlock({
      id: "c6",
      name: "bash",
      arguments: { command: "echo ok" },
      status: "completed",
    });
    render(<ProcessGroupGate blocks={[failed, completed]} variant="full" />);

    expect(screen.getByText("查看过程")).toBeTruthy();
    expect(screen.queryByText("失败")).toBeNull();
  });

  it("待审批组在隐藏状态下仍给出等待审批提示", () => {
    const block = makeBlock({
      id: "c4",
      name: "bash",
      arguments: { command: "rm -rf /tmp/x" },
      status: "completed",
      pendingApproval: true,
    });
    render(<ProcessGroupGate blocks={[block]} variant="full" />);

    expect(screen.getByText(/等待审批/)).toBeTruthy();
    expect(screen.getByText("查看过程")).toBeTruthy();
  });
});
