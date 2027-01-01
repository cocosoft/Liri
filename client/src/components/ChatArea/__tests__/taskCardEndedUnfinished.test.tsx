// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * RC-4（2026-12-07）：回合已结束但仍有未完成项时，任务卡必须给出终态
 * 「已结束（x/y，N 项未完成）」，不能继续显示「进度 x/y」（会被读成仍在执行）。
 */
import { describe, it, expect, afterEach } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import TaskCard from "../TaskCard";
import { useChatStore } from "../../../stores/chat";
import type { TaskCardData } from "../../../types";

const makeCard = (): TaskCardData => ({
  title: "计划",
  status: "executing",
  tasks: [
    { id: "1", name: "a", status: "completed", dependsOn: [] },
    { id: "2", name: "b", status: "in_progress", dependsOn: [] },
    { id: "3", name: "c", status: "pending", dependsOn: [] },
  ],
});

/** 任务卡需是消息中最后一个 taskCard 才被视为「最新卡」 */
function seedLatestCard(card: TaskCardData): void {
  useChatStore.setState({
    messages: [
      {
        id: "m1",
        role: "assistant",
        content: "",
        timestamp: Date.now(),
        blocks: [
          { id: "b1", type: "todo", content: card.title, taskCard: card },
        ],
      },
    ],
  } as never);
}

describe("TaskCard —— 回合结束但任务未收尾（RC-4）", () => {
  afterEach(() => {
    useChatStore.setState({ messages: [] as never });
  });

  it("空任务卡（tasks=[]，sidechat 清理继承 todo）不渲染", () => {
    render(
      <TaskCard
        data={{ title: "父任务卡", status: "done", tasks: [] }}
        turnEnded
      />
    );
    expect(screen.queryByText(/父任务卡/)).toBeNull();
  });

  it("最新卡 + turnEnded ⇒ 显示终态文案，不再显示「进度 x/y」", () => {
    const card = makeCard();
    seedLatestCard(card);

    render(<TaskCard data={card} turnEnded />);

    expect(screen.getByText(/已结束（1\/3，2 项未完成）/)).toBeTruthy();
    expect(screen.queryByText(/进度 1\/3/)).toBeNull();
  });

  it("#2822：turnEnded=false 且任务卡 status=done ⇒ 不显示「全部完成」也不显示「已结束」", () => {
    const card: TaskCardData = {
      title: "计划",
      status: "done",
      tasks: [
        { id: "1", name: "a", status: "completed", dependsOn: [] },
        { id: "2", name: "b", status: "completed", dependsOn: [] },
      ],
    };
    render(<TaskCard data={card} turnEnded={false} />);
    expect(screen.queryByText("全部完成")).toBeNull();
    expect(screen.queryByText(/已结束/)).toBeNull();
    expect(screen.getByText(/进度 2\/2/)).toBeTruthy();
  });

  it("#2812：turnEnded=false 时即使任务全 completed 也不显示「全部完成」", () => {
    const card: TaskCardData = {
      title: "计划",
      status: "done",
      tasks: [
        { id: "1", name: "a", status: "completed", dependsOn: [] },
        { id: "2", name: "b", status: "completed", dependsOn: [] },
      ],
    };
    render(<TaskCard data={card} turnEnded={false} />);
    expect(screen.queryByText("全部完成")).toBeNull();
  });

  it("turnEnded=false（运行中）⇒ 仍显示「进度 x/y」", () => {
    const card = makeCard();
    seedLatestCard(card);

    render(<TaskCard data={card} turnEnded={false} />);

    expect(screen.getByText(/进度 1\/3/)).toBeTruthy();
    expect(screen.queryByText(/已结束/)).toBeNull();
  });

  it("非最新卡 ⇒ 即使 turnEnded 也保持原状态（历史卡不改判）", () => {
    const card = makeCard();
    useChatStore.setState({
      messages: [
        {
          id: "m0",
          role: "assistant",
          content: "",
          timestamp: Date.now(),
          blocks: [
            { id: "b0", type: "todo", content: card.title, taskCard: card },
          ],
        },
        // 更晚的另一张卡 ⇒ 上面的卡片不再是「最新卡」
        {
          id: "m2",
          role: "assistant",
          content: "",
          timestamp: Date.now() + 1,
          blocks: [
            {
              id: "b2",
              type: "todo",
              content: "新计划",
              taskCard: { ...makeCard(), planId: "p2" },
            },
          ],
        },
      ],
    } as never);

    render(<TaskCard data={card} turnEnded />);

    expect(screen.queryByText(/已结束（1\/3，2 项未完成）/)).toBeNull();
    expect(screen.getByText(/进度 1\/3/)).toBeTruthy();
  });
});

/**
 * D3（2026-12-07）：有完成项但本回合没有任何成功完成的工具调用 ⇒ 完成状态
 * 仅来自模型自报，必须标「待验证」；有执行证据则不标（不制造噪音）。
 */
describe("TaskCard —— 完成可信度（D3）", () => {
  afterEach(() => {
    useChatStore.setState({ messages: [] as never });
  });

  it("有完成项 + 无成功工具调用 ⇒ 标「待验证」", () => {
    const card = makeCard();
    render(<TaskCard data={card} hasToolEvidence={false} />);
    expect(screen.getByText("待验证")).toBeTruthy();
  });

  it("全部完成 + 无成功工具调用 ⇒ 「全部完成（待验证）」", () => {
    const card: TaskCardData = {
      title: "计划",
      status: "done",
      tasks: [
        { id: "1", name: "a", status: "completed", dependsOn: [] },
        { id: "2", name: "b", status: "completed", dependsOn: [] },
      ],
    };
    render(<TaskCard data={card} hasToolEvidence={false} />);
    expect(screen.getByText("全部完成（待验证）")).toBeTruthy();
  });

  it("有成功工具调用 / 未提供判据 ⇒ 不标「待验证」", () => {
    const card = makeCard();
    const { rerender } = render(
      <TaskCard data={card} hasToolEvidence={true} />,
    );
    expect(screen.queryByText("待验证")).toBeNull();

    rerender(<TaskCard data={card} />);
    expect(screen.queryByText("待验证")).toBeNull();
  });

  it("#2818：卡片有工具证据时，逐项 verified=false 不再单独标「待验证」", () => {
    const card: TaskCardData = {
      title: "计划",
      status: "done",
      tasks: [
        {
          id: "1",
          name: "a",
          status: "completed",
          dependsOn: [],
          verified: false,
        },
        {
          id: "2",
          name: "b",
          status: "completed",
          dependsOn: [],
          verified: false,
        },
      ],
    };
    render(<TaskCard data={card} hasToolEvidence />);
    fireEvent.click(screen.getByRole("button", { name: /任务分解/ }));
    expect(screen.getByText("全部完成")).toBeTruthy();
    expect(screen.queryByText("待验证")).toBeNull();
  });

  it("#2818：卡片无工具证据时，标题与逐项统一标「待验证」", () => {
    const card: TaskCardData = {
      title: "计划",
      status: "done",
      tasks: [
        {
          id: "1",
          name: "a",
          status: "completed",
          dependsOn: [],
          verified: false,
        },
        { id: "2", name: "b", status: "completed", dependsOn: [] },
      ],
    };
    render(<TaskCard data={card} hasToolEvidence={false} />);
    fireEvent.click(screen.getByRole("button", { name: /任务分解/ }));
    expect(screen.getByText("全部完成（待验证）")).toBeTruthy();
    expect(screen.getAllByText("待验证").length).toBeGreaterThanOrEqual(1);
  });

  it("逐项证据：verified=true ⇒ 不标「待验证」", () => {
    const card: TaskCardData = {
      title: "计划",
      status: "executing",
      tasks: [
        {
          id: "1",
          name: "a",
          status: "completed",
          dependsOn: [],
          verified: true,
        },
        { id: "2", name: "b", status: "in_progress", dependsOn: [] },
      ],
    };
    render(<TaskCard data={card} hasToolEvidence />);
    fireEvent.click(screen.getByRole("button", { name: /任务分解/ }));

    expect(screen.queryByText("待验证")).toBeNull();
  });
});
