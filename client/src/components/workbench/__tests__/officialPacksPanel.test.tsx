/**
 * W5：未安装官方扩展包引导面板组件行为。
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import OfficialPacksPanel from "../OfficialPacksPanel";

describe("OfficialPacksPanel（W5）", () => {
  it("展示未安装官方包，隐藏已安装包，并触发前往市场回调", () => {
    const onOpenMarket = vi.fn();
    render(
      <OfficialPacksPanel
        installedIds={["openliri.wb-evals"]}
        catalogSizes={{ "openliri.wb-tts": 2048 }}
        onOpenMarket={onOpenMarket}
      />,
    );
    expect(screen.queryByText("消融评测")).toBeNull();
    expect(screen.getByText("语音合成")).toBeInTheDocument();
    expect(screen.getByText(/2048 bytes/)).toBeInTheDocument();
    expect(screen.getByText("办公套件")).toBeInTheDocument();
    expect(screen.getByText("媒体工坊")).toBeInTheDocument();
    const buttons = screen.getAllByRole("button", {
      name: "前往市场安装",
    });
    expect(buttons.length).toBeGreaterThan(0);
    fireEvent.click(buttons[0]!);
    expect(onOpenMarket).toHaveBeenCalledTimes(1);
  });

  it("提供 onInstall 时展示安装按钮，成功后隐藏并提示失败原因", async () => {
    const onInstall = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, error: "签名校验失败" });
    render(<OfficialPacksPanel installedIds={[]} onInstall={onInstall} />);
    const installButtons = screen.getAllByRole("button", {
      name: "安装并启用",
    });
    fireEvent.click(installButtons[0]!);
    await screen.findByText("语音合成");
    expect(onInstall).toHaveBeenCalledWith("openliri.wb-evals");
    await waitFor(() => expect(screen.queryByText("消融评测")).toBeNull());

    const remaining = screen.getAllByRole("button", {
      name: "安装并启用",
    });
    fireEvent.click(remaining[0]!);
    expect(await screen.findByRole("alert")).toHaveTextContent("签名校验失败");
  });

  it("全部已安装时不渲染面板", () => {
    const { container } = render(
      <OfficialPacksPanel
        installedIds={[
          "openliri.wb-evals",
          "openliri.wb-tts",
          "openliri.wb-image",
          "openliri.wb-office",
          "openliri.wb-media",
          "openliri.wb-voice",
        ]}
      />,
    );
    expect(container.firstChild).toBeNull();
  });
});
