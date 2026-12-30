/**
 * W6：自定义来源扩展安装面板。
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import ExtensionSourceInstallPanel from "../ExtensionSourceInstallPanel";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ExtensionSourceInstallPanel（W6）", () => {
  it("提交来源后依次安装、授权、启用并回调刷新", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push(`${init?.method ?? "GET"} ${url}`);
        if (url === "/v1/extensions/inspect-source") {
          return {
            ok: true,
            json: async () => ({
              inspection: {
                ok: true,
                id: "demo.pack",
                name: "演示扩展",
                version: "1.0.0",
                moduleId: "ext.demo.pack",
                capabilities: ["workbench.ui"],
                permissions: [],
                publisher: "demo",
                signature: "present",
              },
            }),
          };
        }
        if (url === "/v1/extensions/install-source") {
          expect(JSON.parse(String(init?.body))).toEqual({
            source: "file:extensions/demo",
          });
          return {
            ok: true,
            json: async () => ({ result: { ok: true, id: "demo.pack" } }),
          };
        }
        return { ok: true, json: async () => ({ ok: true }) };
      }),
    );
    const onInstalled = vi.fn();
    render(<ExtensionSourceInstallPanel onInstalled={onInstalled} />);
    fireEvent.change(screen.getByLabelText("扩展来源"), {
      target: { value: "file:extensions/demo" },
    });
    expect(
      screen.getByRole("button", { name: "确认安装并启用" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "检查来源" }));
    const summary = await screen.findByTestId("extension-source-inspection");
    expect(summary).toHaveTextContent("演示扩展 v1.0.0");
    expect(
      screen.getByRole("button", { name: "确认安装并启用" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "确认安装并启用" }));
    expect(await screen.findByRole("status")).toHaveTextContent(
      "已安装并启用：demo.pack",
    );
    expect(calls).toEqual([
      "POST /v1/extensions/inspect-source",
      "POST /v1/extensions/install-source",
      "POST /v1/extensions/official/demo.pack/approve",
      "POST /v1/extensions/official/demo.pack/enable",
    ]);
    expect(onInstalled).toHaveBeenCalledTimes(1);
  });

  it("可先检查来源并展示权限/签名摘要", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          inspection: {
            ok: true,
            id: "demo.pack",
            name: "演示扩展",
            version: "1.0.0",
            moduleId: "ext.demo.pack",
            capabilities: ["workbench.ui", "tools"],
            permissions: ["network"],
            publisher: "demo",
            signature: "missing",
          },
        }),
      }),
    );
    render(<ExtensionSourceInstallPanel />);
    fireEvent.change(screen.getByLabelText("扩展来源"), {
      target: { value: "github:demo/pack" },
    });
    fireEvent.click(screen.getByRole("button", { name: "检查来源" }));
    const summary = await screen.findByTestId("extension-source-inspection");
    expect(summary).toHaveTextContent("演示扩展 v1.0.0");
    expect(summary).toHaveTextContent("来源徽章：社区");
    expect(summary).toHaveTextContent("发布者：demo");
    expect(summary).toHaveTextContent("签名：缺失");
    expect(summary).toHaveTextContent("权限：network");
  });

  it("来源为空或安装失败时展示错误", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        json: async () => ({ error: { message: "签名校验失败" } }),
      }),
    );
    render(<ExtensionSourceInstallPanel />);
    fireEvent.click(screen.getByRole("button", { name: "检查来源" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "请输入扩展来源",
    );

    fireEvent.change(screen.getByLabelText("扩展来源"), {
      target: { value: "github:owner/repo" },
    });
    fireEvent.click(screen.getByRole("button", { name: "检查来源" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("签名校验失败");
  });
});
