import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

import ToastContainer from "@/components/common/ToastContainer";
import { useToastStore } from "@/stores/toastStore";

describe("toast action", () => {
  beforeEach(() => {
    useToastStore.setState({ toasts: [] });
  });

  it("push 支持 actionLabel/onAction，点击动作后关闭 toast", () => {
    const onAction = vi.fn();
    useToastStore.getState().push("已归档", "success", undefined, {
      actionLabel: "撤销",
      onAction,
    });
    render(<ToastContainer />);
    expect(screen.getByText("已归档")).toBeTruthy();
    const action = screen.getByText("撤销");
    fireEvent.click(action);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(useToastStore.getState().toasts).toHaveLength(0);
  });
});
