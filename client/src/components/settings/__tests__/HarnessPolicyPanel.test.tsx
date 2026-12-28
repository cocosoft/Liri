/**
 * HarnessPolicyPanel 组件测试
 *
 * 断言：
 *   ① 加载后渲染真实策略值（提示词档位 / 两个开关 / 超时输入 / 工具面只读摘要）
 *   ② 修改后保存 ⇒ 写入完整 HarnessPolicy payload；成功显示"已保存"
 *   ③ 非法超时输入 ⇒ 前端拦截、不调用 save、显示对应错误文案
 *   ④ 读取失败 ⇒ 显示错误态并禁用保存（不伪装默认值）
 *
 * i18n 覆盖为真实 i18n 实例（zh）⇒ 同时是文案键存在性守卫（同 ToolsPanel.test.tsx 手法）。
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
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

const getPolicy = vi.fn();
const savePolicy = vi.fn();

vi.mock("../../../services/harnessPolicyService", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../../../services/harnessPolicyService")
    >();
  return {
    ...actual,
    harnessPolicyService: {
      get: (...a: unknown[]) => getPolicy(...a),
      save: (...a: unknown[]) => savePolicy(...a),
    },
  };
});

const getToolSurface = vi.fn();

vi.mock("../../../services/toolService", () => ({
  toolService: {
    getToolSurface: (...a: unknown[]) => getToolSurface(...a),
  },
}));

import HarnessPolicyPanel from "../HarnessPolicyPanel";

function mockLoadedPolicy() {
  getPolicy.mockReset().mockResolvedValue({
    promptTier: "lean",
    contextMeter: true,
    modelCompaction: false,
    shellTimeout: { defaultTimeoutMs: 120_000, maxTimeoutMs: 600_000 },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mockLoadedPolicy();
  getToolSurface.mockReset().mockResolvedValue("lean");
  savePolicy.mockReset().mockResolvedValue(undefined);
});

describe("HarnessPolicyPanel：加载与渲染", () => {
  it("渲染当前策略值与工具面只读摘要（真实 zh 文案）", async () => {
    const onOpenTools = vi.fn();
    render(<HarnessPolicyPanel isDark={false} onOpenTools={onOpenTools} />);

    await waitFor(() => {
      expect(screen.getByDisplayValue("120000")).toBeDefined();
    });
    expect(screen.getByDisplayValue("600000")).toBeDefined();
    expect((screen.getByRole("combobox") as HTMLSelectElement).value).toBe(
      "lean",
    );
    // 工具面摘要（description 内带当前档位中文名）
    expect(
      screen.getByText(
        /工具面档位在「工具可见性」面板中管理（当前：前沿精简）/,
      ),
    ).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "去工具可见性设置" }));
    expect(onOpenTools).toHaveBeenCalledTimes(1);
  });
});

describe("HarnessPolicyPanel：保存", () => {
  it("修改各控件后保存 ⇒ 写入完整 payload 并提示已保存", async () => {
    render(<HarnessPolicyPanel isDark={false} />);

    await waitFor(() => {
      expect(screen.getByDisplayValue("120000")).toBeDefined();
    });

    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "standard" },
    });
    // 初始：contextMeter=true / modelCompaction=false
    fireEvent.click(screen.getByRole("button", { name: "每轮上下文计量表" }));
    fireEvent.click(screen.getByRole("button", { name: "模型主动压缩" }));
    fireEvent.change(screen.getByDisplayValue("120000"), {
      target: { value: "90000" },
    });
    fireEvent.change(screen.getByDisplayValue("600000"), {
      target: { value: "900000" },
    });

    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(savePolicy).toHaveBeenCalledTimes(1);
    });
    expect(savePolicy).toHaveBeenCalledWith({
      promptTier: "standard",
      contextMeter: false,
      modelCompaction: true,
      shellTimeout: { defaultTimeoutMs: 90_000, maxTimeoutMs: 900_000 },
    });
    await waitFor(() => {
      expect(screen.getByText("已保存（下一轮对话生效）")).toBeDefined();
    });
  });

  it("保存失败 ⇒ 如实显示失败文案，不显示已保存", async () => {
    savePolicy.mockImplementationOnce(() => {
      throw new Error("put failed");
    });
    render(<HarnessPolicyPanel isDark={false} />);

    await waitFor(() => {
      expect(screen.getByDisplayValue("120000")).toBeDefined();
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(screen.getByText("保存失败，请重试")).toBeDefined();
    });
    expect(screen.queryByText("已保存（下一轮对话生效）")).toBeNull();
  });
});

describe("HarnessPolicyPanel：超时校验", () => {
  it("默认超时大于宿主上限 ⇒ 拦截、显示错误且不调用 save", async () => {
    render(<HarnessPolicyPanel isDark={false} />);

    await waitFor(() => {
      expect(screen.getByDisplayValue("120000")).toBeDefined();
    });
    fireEvent.change(screen.getByDisplayValue("120000"), {
      target: { value: "700000" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(screen.getByText("默认超时不能大于宿主上限")).toBeDefined();
    });
    expect(savePolicy).not.toHaveBeenCalled();
  });

  it("宿主上限超过 24 小时 ⇒ 拦截、显示错误且不调用 save", async () => {
    render(<HarnessPolicyPanel isDark={false} />);

    await waitFor(() => {
      expect(screen.getByDisplayValue("120000")).toBeDefined();
    });
    fireEvent.change(screen.getByDisplayValue("600000"), {
      target: { value: "86400001" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(
        screen.getByText("宿主上限不能超过 86400000 毫秒（24 小时）"),
      ).toBeDefined();
    });
    expect(savePolicy).not.toHaveBeenCalled();
  });

  it("空输入 ⇒ 拦截、显示最小值错误且不调用 save", async () => {
    render(<HarnessPolicyPanel isDark={false} />);

    await waitFor(() => {
      expect(screen.getByDisplayValue("120000")).toBeDefined();
    });
    fireEvent.change(screen.getByDisplayValue("120000"), {
      target: { value: "" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => {
      expect(screen.getByText("超时不能小于 1000 毫秒")).toBeDefined();
    });
    expect(savePolicy).not.toHaveBeenCalled();
  });
});

describe("HarnessPolicyPanel：读取失败", () => {
  it("读取失败 ⇒ 显示错误态并禁用保存", async () => {
    getPolicy.mockReset().mockImplementation(() => {
      throw new Error("backend down");
    });
    render(<HarnessPolicyPanel isDark={false} />);

    await waitFor(() => {
      expect(
        screen.getByText("读取 Harness 策略失败（后端未就绪或接口不可达）"),
      ).toBeDefined();
    });
    const saveBtn = screen.getByRole("button", {
      name: "保存",
    }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
  });
});
