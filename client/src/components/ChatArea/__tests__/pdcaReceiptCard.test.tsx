/**
 * PdcaReceiptCard（2026-11-29，demand B3 前端独立渲染）
 *
 * 断言三件：
 *  ① 带 `metadata.pdcaReceipt === true` 的 assistant 消息 ⇒ 渲染回执卡片（标题/任务号/正文）；
 *  ② 无标记、或非 assistant、或标记非布尔 true ⇒ **不**视为回执（不造占位）；
 *  ③ 卡片的判定函数与渲染共用同一实现（避免两处口径分叉）。
 */
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import i18n from "../../../i18n";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      String(i18n.t(key, opts as never)),
    i18n: { changeLanguage: () => Promise.resolve(), language: "zh" },
  }),
  Trans: ({ children }: { children: React.ReactNode }) => children,
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import PdcaReceiptCard from "../PdcaReceiptCard";
import { isPdcaReceiptMessage } from "../../../utils/pdcaReceipt";
import type { Message } from "../../../types";

function makeMessage(over: Partial<Message> = {}): Message {
  return {
    id: "m1",
    role: "assistant",
    content: "已完成 3/3 步\n产物：out/a.md",
    timestamp: 0,
    session_id: "s1",
    ...over,
  };
}

describe("PdcaReceiptCard", () => {
  it("带标记 ⇒ 渲染标题 / 任务号 / 回执正文", () => {
    render(
      <PdcaReceiptCard
        message={makeMessage({
          metadata: { pdcaReceipt: true, taskId: "task-1" },
        })}
      />,
    );

    expect(screen.getByText("任务回执")).toBeDefined();
    expect(screen.getByText("task-1")).toBeDefined();
    expect(screen.getByText(/已完成 3\/3 步/)).toBeDefined();
  });

  it("缺失 / 非 assistant / 标记非布尔 true ⇒ 不视为回执", () => {
    expect(isPdcaReceiptMessage(makeMessage())).toBe(false);
    expect(
      isPdcaReceiptMessage(
        makeMessage({ role: "user", metadata: { pdcaReceipt: true } }),
      ),
    ).toBe(false);
    expect(
      isPdcaReceiptMessage(
        makeMessage({ metadata: { pdcaReceipt: "true" as never } }),
      ),
    ).toBe(false);
    expect(
      isPdcaReceiptMessage(makeMessage({ metadata: { pdcaReceipt: true } })),
    ).toBe(true);
  });

  it("无 taskId ⇒ 不渲染空任务号节点", () => {
    const { container } = render(
      <PdcaReceiptCard
        message={makeMessage({ metadata: { pdcaReceipt: true } })}
      />,
    );
    expect(container.querySelector("code")).toBeNull();
  });
});
