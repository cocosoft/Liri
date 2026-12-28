// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * ToolsPanel 组件测试（P3，2026-10-16 工具治理）
 *
 * 断言四件（方案 §3.5「每行必备 4 件」+ §8 边界）：
 *   ① 行渲染：工具名 / 类别 / 可见状态 / **结构化原因**徽标（中文文案来自 zh 字典 ⇒ 缺键即失败）
 *   ② 三态控件：点击「强制可见」⇒ 调 `setVisibilityOverrides`，参数为 `{ [name]: 'on' }`
 *   ③ 风险二次确认：高风险工具**先弹确认**（文案含"可见不代表放行"），确认后才写
 *   ④ `conditional` 行：显示"未进生效工具面"提示；若已被 on 则显示"已开启但无效"（不给假承诺）
 *
 * i18n：覆盖 `react-i18next` 为**真实 i18n 实例**（默认 zh）—— 与 `trajectory-detail.test.tsx`
 * 同法 ⇒ 本测试同时是**文案键存在性守卫**。
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import i18n from "../../../i18n";
import type { SharedToolVisibilityEntry } from "@shared/types";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      String(i18n.t(key, opts as never)),
    i18n: { changeLanguage: () => Promise.resolve(), language: "zh" },
  }),
  Trans: ({ children }: { children: React.ReactNode }) => children,
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

const visibility = vi.fn();
const getVisibilityOverrides = vi.fn();
const setVisibilityOverrides = vi.fn();
// C2（2026-11-21）：工具面档位（load() 会一并读取）
const getToolSurface = vi.fn();
const setToolSurface = vi.fn();

vi.mock("../../../services/toolService", () => ({
  toolService: {
    visibility: (...a: unknown[]) => visibility(...a),
    getVisibilityOverrides: (...a: unknown[]) => getVisibilityOverrides(...a),
    setVisibilityOverrides: (...a: unknown[]) => setVisibilityOverrides(...a),
    getToolSurface: (...a: unknown[]) => getToolSurface(...a),
    setToolSurface: (...a: unknown[]) => setToolSurface(...a),
  },
}));

import ToolsPanel from "../ToolsPanel";

const REPORTS: SharedToolVisibilityEntry[] = [
  {
    name: "file_read",
    category: "file",
    registration: "registered",
    visibleByDefault: true,
    effective: "visible",
    reasons: [],
    risk: "low",
    description: "读取文件内容（C-3b T3 展示）",
    // P2：包与档位归属（后端下发；前端只渲染徽标与分组）
    pack: "core_tools",
    inProfiles: ["standard", "full"],
  },
  {
    name: "bash",
    category: "shell",
    registration: "registered",
    visibleByDefault: true,
    effective: "visible",
    reasons: [],
    risk: "high",
  },
  {
    name: "computer_use",
    category: "misc",
    registration: "registered",
    visibleByDefault: false,
    effective: "hidden",
    reasons: ["archived"],
    risk: "high",
  },
  {
    name: "pdf",
    category: "misc",
    registration: "conditional",
    visibleByDefault: false,
    effective: "hidden",
    reasons: ["unregistered-category", "conditional"],
    risk: "high",
  },
];

beforeEach(() => {
  visibility.mockReset().mockResolvedValue(REPORTS);
  getVisibilityOverrides.mockReset().mockResolvedValue({});
  setVisibilityOverrides.mockReset().mockResolvedValue(true);
  getToolSurface.mockReset().mockResolvedValue("standard");
  setToolSurface.mockReset().mockResolvedValue(true);
});

describe("ToolsPanel：报表渲染（解释「为什么不可见」）", () => {
  it("渲染全量工具行 + 结构化原因徽标（中文文案来自 zh 字典）", async () => {
    render(<ToolsPanel isDark={false} />);

    await waitFor(() => {
      expect(screen.getByText("file_read")).toBeDefined();
    });
    for (const name of ["bash", "computer_use"]) {
      expect(screen.getByText(name)).toBeDefined();
    }
    // PR-4：未接线工具默认折叠（只显标题 + 提示），展开后才渲染行
    expect(screen.queryByText("pdf")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: /未接线（本构建不可用）/ }),
    );
    expect(screen.getByText("pdf")).toBeDefined();

    // 结构化原因 → 中文徽标（缺键 ⇒ 本断言失败 ⇒ 键存在性守卫）
    expect(screen.getAllByText("有意归档（需显式开启）").length).toBe(1);
    expect(screen.getAllByText("未进生效工具面").length).toBe(1);
    // 状态徽标（可见 / 不可见）
    expect(screen.getAllByText("可见").length).toBeGreaterThan(0);
    expect(screen.getAllByText("不可见").length).toBeGreaterThan(0);
    // C-3b T3：工具描述随报表渲染（后端未提供描述的条目则无该行）
    expect(screen.getByText("读取文件内容（C-3b T3 展示）")).toBeDefined();
  });

  it("conditional 行标注未接线说明，且**不渲染三态开关**（不给假开关）", async () => {
    render(<ToolsPanel isDark={false} />);
    await waitFor(() => expect(screen.getByText("file_read")).toBeDefined());
    fireEvent.click(
      screen.getByRole("button", { name: /未接线（本构建不可用）/ }),
    );
    await waitFor(() => expect(screen.getByText("pdf")).toBeDefined());

    expect(
      screen.getByText(
        "未进本构建的生效工具面（可能未接线，或工厂内的功能开关默认关闭）⇒ 覆写不会生效。",
      ),
    ).toBeDefined();
    // 未接线行没有三态按钮；其余 3 行（file_read / bash / computer_use）仍有
    expect(screen.getAllByRole("button", { name: "强制可见" }).length).toBe(3);
  });

  it("大分组（>30 项）首开默认折叠，点击标题展开；搜索时强制展开命中", async () => {
    const manyHidden: SharedToolVisibilityEntry[] = Array.from(
      { length: 31 },
      (_, i) => ({
        name: `hidden_tool_${i}`,
        category: "misc",
        registration: "registered" as const,
        visibleByDefault: false,
        effective: "hidden" as const,
        reasons: ["archived" as const],
        risk: "low" as const,
      }),
    );
    visibility.mockResolvedValue(manyHidden);
    render(<ToolsPanel isDark={false} />);

    const groupHeader = await waitFor(() =>
      screen.getByRole("button", { name: /不可见 · 31/ }),
    );
    // 大分组默认折叠：行不挂载
    expect(screen.queryByText("hidden_tool_0")).toBeNull();
    fireEvent.click(groupHeader);
    expect(screen.getByText("hidden_tool_0")).toBeDefined();
    // 再次折叠后，搜索命中仍强制展开（不被折叠隐藏）
    fireEvent.click(groupHeader);
    expect(screen.queryByText("hidden_tool_0")).toBeNull();
    fireEvent.change(
      screen.getByPlaceholderText("搜索工具名 / 类别 / 原因 / 描述 / 能力包"),
      { target: { value: "hidden_tool_0" } },
    );
    expect(screen.getByText("hidden_tool_0")).toBeDefined();
  });

  it("后端不可用（报表空）⇒ 如实报错，不渲染假行", async () => {
    visibility.mockResolvedValue([]);
    render(<ToolsPanel isDark={false} />);
    await waitFor(() => {
      expect(
        screen.getByText("读取工具可见性失败（后端未就绪或接口不可达）"),
      ).toBeDefined();
    });
    expect(screen.queryByText("file_read")).toBeNull();
  });

  /**
   * #544：覆写读取失败不能被当成「空覆写表」渲染 —— 否则用户改一项会把整表 PUT，
   * 覆盖 settings.tools 中已有覆写。
   */
  it("读取覆写失败 ⇒ 报加载失败，不渲染可编辑行（防基于空表覆盖用户配置）", async () => {
    getVisibilityOverrides.mockRejectedValue(
      new Error("overrides read failed"),
    );
    render(<ToolsPanel isDark={false} />);
    await waitFor(() => {
      expect(
        screen.getByText("读取工具可见性失败（后端未就绪或接口不可达）"),
      ).toBeDefined();
    });
    expect(screen.queryByText("file_read")).toBeNull();
    expect(screen.queryByRole("button", { name: "强制可见" })).toBeNull();
  });

  it("报表读取 reject ⇒ 报加载失败（不卡在加载态）", async () => {
    visibility.mockRejectedValue(new Error("report read failed"));
    render(<ToolsPanel isDark={false} />);
    await waitFor(() => {
      expect(
        screen.getByText("读取工具可见性失败（后端未就绪或接口不可达）"),
      ).toBeDefined();
    });
    expect(screen.queryByText("正在读取工具可见性…")).toBeNull();
  });
});

describe("ToolsPanel：工具面档位（C2，写 settings.toolSurface）", () => {
  it("读取当前档位并按选中态渲染四档选择器（含 lean）", async () => {
    getToolSurface.mockResolvedValue("minimal");
    render(<ToolsPanel isDark={false} />);
    await waitFor(() => expect(screen.getByText("file_read")).toBeDefined());
    expect(
      screen.getByRole("button", { name: "精简" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(
      screen.getByRole("button", { name: "标准" }).getAttribute("aria-pressed"),
    ).toBe("false");
    expect(
      screen
        .getByRole("button", { name: "前沿精简" })
        .getAttribute("aria-pressed"),
    ).toBe("false");
  });

  it("切换档位 ⇒ 写 settings.toolSurface 并重拉报表（下一轮生效）", async () => {
    render(<ToolsPanel isDark={false} />);
    await waitFor(() => expect(screen.getByText("file_read")).toBeDefined());
    const before = visibility.mock.calls.length;

    fireEvent.click(screen.getByRole("button", { name: "全量" }));

    await waitFor(() => {
      expect(setToolSurface).toHaveBeenCalledWith("full");
      expect(visibility.mock.calls.length).toBeGreaterThan(before);
    });
  });
});

describe("ToolsPanel：能力包与档位（P2）", () => {
  it("渲染所属包与档位徽标（后端下发，前端不复算）", async () => {
    render(<ToolsPanel isDark={false} />);
    await waitFor(() => expect(screen.getByText("file_read")).toBeDefined());
    expect(screen.getByText("core_tools")).toBeDefined();
    // 档位徽标复用「工具面」文案（标准 / 全量）；与顶部选择器共存 ⇒ 用数量断言
    expect(screen.getAllByText("标准").length).toBeGreaterThan(1);
    expect(screen.getAllByText("全量").length).toBeGreaterThan(1);
  });

  it("切到「按能力包」视图 ⇒ 按包分组，未归包条目置底", async () => {
    render(<ToolsPanel isDark={false} />);
    await waitFor(() => expect(screen.getByText("file_read")).toBeDefined());

    fireEvent.click(screen.getByRole("button", { name: "按能力包" }));

    await waitFor(() => {
      expect(screen.getByText(/包: core_tools/)).toBeDefined();
      expect(screen.getByText(/包: 未归包/)).toBeDefined();
    });
    // 该视图下仍渲染三态开关（分组只换视图，不改交互）
    expect(
      screen.getAllByRole("button", { name: "强制可见" }).length,
    ).toBeGreaterThan(0);
  });
});

describe("ToolsPanel：三态覆写（写 settings.tools）", () => {
  it("低风险工具：点「强制可见」直接落盘（无二次确认）", async () => {
    render(<ToolsPanel isDark={false} />);
    await waitFor(() => expect(screen.getByText("file_read")).toBeDefined());

    // 分组顺序 = 已强制开启 / 默认可见 / 不可见 / 已强制关闭 ⇒ 第 0 个按钮属默认可见组的 file_read
    fireEvent.click(screen.getAllByRole("button", { name: "强制可见" })[0]);

    await waitFor(() => {
      expect(setVisibilityOverrides).toHaveBeenCalledWith({ file_read: "on" });
    });
  });

  it("高风险工具：**先二次确认**（文案含「可见不代表放行」），确认后才写", async () => {
    render(<ToolsPanel isDark={false} />);
    await waitFor(() => expect(screen.getByText("computer_use")).toBeDefined());

    // 第 3 行 = computer_use（高风险）；点其「强制可见」
    fireEvent.click(screen.getAllByRole("button", { name: "强制可见" })[2]);

    const confirmText =
      "可见不代表放行：开启后模型能看到并申请调用该工具，但实际执行仍需你逐次审批，且受文件路径与沙箱限制。";
    await waitFor(() => expect(screen.getByText(confirmText)).toBeDefined());
    // 未确认 ⇒ 不落盘
    expect(setVisibilityOverrides).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "确认开启" }));
    await waitFor(() => {
      expect(setVisibilityOverrides).toHaveBeenCalledWith({
        computer_use: "on",
      });
    });
  });

  it("取消二次确认 ⇒ 不落盘", async () => {
    render(<ToolsPanel isDark={false} />);
    await waitFor(() => expect(screen.getByText("computer_use")).toBeDefined());
    fireEvent.click(screen.getAllByRole("button", { name: "强制可见" })[2]);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "确认开启" })).toBeDefined(),
    );
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    expect(setVisibilityOverrides).not.toHaveBeenCalled();
  });

  it("未接线行即使残留 `on` 也不谎报「已开启但无效」（PR-4：不再渲染假开关）", async () => {
    getVisibilityOverrides.mockResolvedValue({ pdf: "on" });
    render(<ToolsPanel isDark={false} />);
    await waitFor(() => expect(screen.getByText("file_read")).toBeDefined());
    fireEvent.click(
      screen.getByRole("button", { name: /未接线（本构建不可用）/ }),
    );
    await waitFor(() => expect(screen.getByText("pdf")).toBeDefined());
    // 该行如实显示「不可见」，且无「已开启但无效」/ 无三态开关
    const pdfRow = screen.getByText("pdf").closest("div.px-3")!;
    expect(pdfRow.textContent).toContain("不可见");
    expect(screen.queryByText("已开启但无效")).toBeNull();
    expect(screen.getAllByRole("button", { name: "强制可见" }).length).toBe(3);
  });

  it("强制不可见 ⇒ 写 off", async () => {
    render(<ToolsPanel isDark={false} />);
    await waitFor(() => expect(screen.getByText("file_read")).toBeDefined());
    fireEvent.click(screen.getAllByRole("button", { name: "强制不可见" })[0]);
    await waitFor(() => {
      expect(setVisibilityOverrides).toHaveBeenCalledWith({ file_read: "off" });
    });
  });

  /**
   * BUG-2 回归（2026-10-16 P3 真机复验发现）：保存成功后**必须重拉报表**再渲染。
   *
   * 真机现场：点「确认开启」后只更新了本地 `overrides`，而 `entry.effective` 仍是后端旧值 ⇒
   * 分组与徽标按陈旧判定渲染（出现"已开启但无效"），**必须手动刷新页面**才正确。
   * 本用例用"第二次 `visibility()` 返回已更新的报表"钉住该行为（不回退即红）。
   */
  it("保存成功后自动重拉报表 ⇒ 分组/统计立即正确（BUG-2 回归）", async () => {
    const after = REPORTS.map((e) =>
      e.name === "file_read"
        ? { ...e, reasons: ["user-on-bypass" as const] }
        : e,
    );
    visibility.mockResolvedValueOnce(REPORTS).mockResolvedValueOnce(after);

    render(<ToolsPanel isDark={false} />);
    await waitFor(() => expect(screen.getByText("file_read")).toBeDefined());

    // file_read 为低风险 ⇒ 直写，无二次确认
    fireEvent.click(screen.getAllByRole("button", { name: "强制可见" })[0]);

    await waitFor(() => {
      expect(screen.getByText("已强制开启 · 1")).toBeDefined();
    });
    expect(visibility).toHaveBeenCalledTimes(2);
    expect(screen.queryByText("已开启但无效")).toBeNull();
  });

  /** #544：保存成功但报表刷新失败 ⇒ 不得提示「已保存」，避免按陈旧报表误判状态。 */
  it("保存后重拉报表失败 ⇒ 提示刷新失败且不显示已保存", async () => {
    visibility
      .mockResolvedValueOnce(REPORTS)
      .mockRejectedValueOnce(new Error("refresh failed"));

    render(<ToolsPanel isDark={false} />);
    await waitFor(() => expect(screen.getByText("file_read")).toBeDefined());

    fireEvent.click(screen.getAllByRole("button", { name: "强制可见" })[0]);

    await waitFor(() => {
      expect(
        screen.getByText("已保存，但刷新工具可见性失败，请点击刷新"),
      ).toBeDefined();
    });
    expect(setVisibilityOverrides).toHaveBeenCalledWith({ file_read: "on" });
    expect(screen.queryByText("已保存（下一轮对话即生效）")).toBeNull();
  });

  /** #695：恒保留工具不可写入 off；加载时按报表清理 raw 覆写 */
  it("mandatory 工具禁用强制不可见；加载时丢弃 raw off 与未知名", async () => {
    const mandatory: SharedToolVisibilityEntry = {
      name: "todo_write",
      category: "task",
      registration: "registered",
      visibleByDefault: true,
      effective: "visible",
      reasons: ["mandatory"],
      risk: "medium",
    };
    visibility.mockResolvedValue([mandatory, REPORTS[0]]);
    getVisibilityOverrides.mockResolvedValue({
      todo_write: "off",
      file_read: "off",
      stale_tool: "on",
    });

    render(<ToolsPanel isDark={false} />);
    await waitFor(() => expect(screen.getByText("todo_write")).toBeDefined());

    // 恒保留行：强制不可见按钮禁用，点击不写覆写
    const offButtons = screen.getAllByRole("button", {
      name: "强制不可见",
    }) as HTMLButtonElement[];
    const todoOff = offButtons.find((b) =>
      b.closest("div.px-3")?.textContent?.includes("todo_write"),
    );
    expect(todoOff).toBeDefined();
    expect(todoOff!.disabled).toBe(true);
    fireEvent.click(todoOff!);
    expect(setVisibilityOverrides).not.toHaveBeenCalled();

    // raw todo_write:off / stale_tool:on 已被清理 ⇒ 仅 file_read 属于强制关闭
    expect(screen.getByText("已强制关闭 · 1")).toBeDefined();
  });

  /** #842：点击已选中的三态/工具面控件不得触发冗余写入或高风险确认 */
  it("已选中状态与工具面档位再次点击 ⇒ 不写覆写、不弹确认", async () => {
    getVisibilityOverrides.mockResolvedValue({
      file_read: "on",
      bash: "on",
    });
    render(<ToolsPanel isDark={false} />);
    await waitFor(() => expect(screen.getByText("file_read")).toBeDefined());

    const onButtons = screen.getAllByRole("button", {
      name: "强制可见",
    }) as HTMLButtonElement[];
    fireEvent.click(onButtons[0]);
    fireEvent.click(onButtons[1]);
    expect(setVisibilityOverrides).not.toHaveBeenCalled();
    expect(screen.queryByText(/确认把高风险工具 bash/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "标准" }));
    expect(setToolSurface).not.toHaveBeenCalled();
  });

  /** #680：刷新成功后不残留旧的保存失败提示 */
  it("保存失败后刷新成功 ⇒ 清除旧保存失败提示", async () => {
    setVisibilityOverrides.mockRejectedValueOnce(new Error("save failed"));

    render(<ToolsPanel isDark={false} />);
    await waitFor(() => expect(screen.getByText("file_read")).toBeDefined());

    fireEvent.click(screen.getAllByRole("button", { name: "强制可见" })[0]);
    await waitFor(() => {
      expect(screen.getByText("保存失败：覆写未生效，请重试")).toBeDefined();
    });

    fireEvent.click(screen.getByRole("button", { name: "刷新状态" }));
    await waitFor(() => {
      expect(screen.queryByText("保存失败：覆写未生效，请重试")).toBeNull();
    });
    expect(screen.getByText("file_read")).toBeDefined();
  });
});
