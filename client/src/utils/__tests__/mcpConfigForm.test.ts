import { describe, expect, it } from "vitest";
import {
  initialMCPConfigFrom,
  mcpConfigDataToPayload,
  parseMCPConfigImport,
} from "../mcpConfigForm";
import type { MCPConfigData } from "../../components/views/MCPConfigModal";

function baseForm(overrides: Partial<MCPConfigData> = {}): MCPConfigData {
  return {
    title: "srv",
    description: "desc",
    transport: "stdio",
    url: "",
    command: "npx",
    args: '-y "my pkg"',
    authType: "none",
    apiKey: "",
    headers: "",
    envVars: [{ name: "API_KEY", value: "v1" }],
    ...overrides,
  };
}

describe("mcpConfigForm（#130）", () => {
  it("HTTP 服务器回填 url/headers/Bearer 与描述", () => {
    const form = initialMCPConfigFrom({
      name: "srv",
      title: "HTTP Srv",
      description: "remote server",
      installedFrom: "third_party",
      installedAt: 1,
      updatedAt: 1,
      version: "1.0.0",
      enabled: true,
      autoUpdate: false,
      config: {
        name: "srv",
        command: "",
        args: [],
        env: {},
        type: "http",
        url: "https://example.com/mcp",
        headers: {
          Authorization: "Bearer tok-1",
          "X-Custom": "yes",
        },
      },
    });
    expect(form.title).toBe("HTTP Srv");
    expect(form.description).toBe("remote server");
    expect(form.transport).toBe("http");
    expect(form.url).toBe("https://example.com/mcp");
    expect(form.authType).toBe("bearer");
    expect(form.apiKey).toBe("tok-1");
    expect(JSON.parse(form.headers)).toEqual({ "X-Custom": "yes" });
  });

  it("stdio 服务器回填 command/args/env", () => {
    const form = initialMCPConfigFrom({
      name: "srv",
      title: "Stdio Srv",
      installedFrom: "official",
      installedAt: 1,
      updatedAt: 1,
      version: "1.0.0",
      enabled: true,
      autoUpdate: false,
      config: {
        name: "srv",
        type: "stdio",
        command: "npx",
        args: ["-y", "pkg"],
        env: { A: "1", B: "2" },
      },
    });
    expect(form.transport).toBe("stdio");
    expect(form.command).toBe("npx");
    expect(form.args).toBe("-y pkg");
    expect(form.envVars).toEqual([
      { name: "A", value: "1" },
      { name: "B", value: "2" },
    ]);
  });

  it("转换为保存 payload：解析 args/env/headers 并合入 Bearer", () => {
    const result = mcpConfigDataToPayload(
      baseForm({
        title: "http-srv",
        description: "d",
        transport: "http",
        url: "https://example.com/mcp",
        authType: "bearer",
        apiKey: "secret",
        headers: '{"X-Custom":"1"}',
        command: "",
        args: "",
        envVars: [{ name: "", value: "" }],
      }),
    );
    expect(result).toEqual({
      ok: true,
      payload: {
        name: "http-srv",
        title: "http-srv",
        description: "d",
        transport: "http",
        url: "https://example.com/mcp",
        headers: {
          "X-Custom": "1",
          Authorization: "Bearer secret",
        },
      },
    });
  });

  it("stdio payload 解析带引号的 args 与 env", () => {
    const result = mcpConfigDataToPayload(baseForm());
    expect(result).toEqual({
      ok: true,
      payload: {
        name: "srv",
        title: "srv",
        description: "desc",
        transport: "stdio",
        command: "npx",
        args: ["-y", "my pkg"],
        env: { API_KEY: "v1" },
      },
    });
  });

  it("缺失必填项 / 非法 JSON 返回错误", () => {
    const badHeaders = mcpConfigDataToPayload(
      baseForm({
        transport: "http",
        url: "https://example.com/mcp",
        headers: "{bad",
      }),
    );
    expect(badHeaders.ok).toBe(false);
    if (!badHeaders.ok) expect(badHeaders.errors.join()).toContain("Headers");

    const noUrl = mcpConfigDataToPayload(
      baseForm({ transport: "http", url: "" }),
    );
    expect(noUrl.ok).toBe(false);

    const noCommand = mcpConfigDataToPayload(
      baseForm({ transport: "stdio", command: "" }),
    );
    expect(noCommand.ok).toBe(false);

    const noName = mcpConfigDataToPayload(baseForm({ title: "  " }));
    expect(noName.ok).toBe(false);
  });

  it("parseMCPConfigImport 归一化合法对象字段", () => {
    const result = parseMCPConfigImport(
      JSON.stringify({
        title: 123,
        transport: "invalid",
        authType: "weird",
        url: "https://example.com/mcp",
        envVars: [
          { name: "A", value: 2 },
          null,
          "bad",
          { name: "B", value: "v" },
        ],
      }),
    );
    expect(result).toEqual({
      ok: true,
      data: {
        title: "",
        description: "",
        transport: "http",
        url: "https://example.com/mcp",
        command: "",
        args: "",
        authType: "none",
        apiKey: "",
        headers: "",
        envVars: [
          { name: "A", value: "" },
          { name: "B", value: "v" },
        ],
      },
    });
  });

  it("parseMCPConfigImport 拒绝坏 JSON 与非对象", () => {
    expect(parseMCPConfigImport("{bad")).toEqual({
      ok: false,
      error: "导入文件不是合法 JSON",
    });
    expect(parseMCPConfigImport("[]")).toEqual({
      ok: false,
      error: "导入文件必须是 JSON 对象",
    });
    expect(parseMCPConfigImport('"str"')).toEqual({
      ok: false,
      error: "导入文件必须是 JSON 对象",
    });
  });
});
