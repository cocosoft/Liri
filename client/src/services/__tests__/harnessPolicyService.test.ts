import { beforeEach, describe, expect, it, vi } from "vitest";

const httpMock = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(),
}));

vi.mock("../httpClient", () => ({ httpLegacy: httpMock }));

import {
  harnessPolicyService,
  normalizeBoolSettingValue,
  normalizePromptTierValue,
  normalizeShellTimeoutValue,
  validateShellTimeoutPolicy,
} from "../harnessPolicyService";

describe("harnessPolicyService 归一化（与后端同口径）", () => {
  it("promptTier：接受字符串与 { tier }，缺省/非法回落 standard", () => {
    expect(normalizePromptTierValue("lean")).toBe("lean");
    expect(normalizePromptTierValue("standard")).toBe("standard");
    expect(normalizePromptTierValue({ tier: "lean" })).toBe("lean");
    expect(normalizePromptTierValue(undefined)).toBe("standard");
    expect(normalizePromptTierValue({ tier: "unknown" })).toBe("standard");
    expect(normalizePromptTierValue("frontier")).toBe("standard");
  });

  it("布尔开关：接受布尔与 { enabled }，缺省/非法回落 false", () => {
    expect(normalizeBoolSettingValue(true)).toBe(true);
    expect(normalizeBoolSettingValue({ enabled: true })).toBe(true);
    expect(normalizeBoolSettingValue(false)).toBe(false);
    expect(normalizeBoolSettingValue(undefined)).toBe(false);
    expect(normalizeBoolSettingValue({ enabled: "yes" })).toBe(false);
    expect(normalizeBoolSettingValue("true")).toBe(false);
  });

  it("shellTimeout：缺省用 60s/300s；数字按上限；字段各自夹取范围", () => {
    expect(normalizeShellTimeoutValue(undefined)).toEqual({
      defaultTimeoutMs: 60_000,
      maxTimeoutMs: 300_000,
    });
    // 单数字 = maxTimeoutMs；缺省 default 被夹到上限之内
    expect(normalizeShellTimeoutValue(30_000)).toEqual({
      defaultTimeoutMs: 30_000,
      maxTimeoutMs: 30_000,
    });
    expect(normalizeShellTimeoutValue(600_000)).toEqual({
      defaultTimeoutMs: 60_000,
      maxTimeoutMs: 600_000,
    });
    // 超 24h 夹到 86400000；小于 1s 夹到 1000
    expect(
      normalizeShellTimeoutValue({
        defaultTimeoutMs: 10,
        maxTimeoutMs: 999_999_999,
      }),
    ).toEqual({
      defaultTimeoutMs: 1_000,
      maxTimeoutMs: 86_400_000,
    });
    expect(normalizeShellTimeoutValue({ defaultTimeoutMs: 120_000 })).toEqual({
      defaultTimeoutMs: 120_000,
      maxTimeoutMs: 300_000,
    });
  });

  it("校验：合法返回 null，非法给出结构化错误码", () => {
    expect(
      validateShellTimeoutPolicy({
        defaultTimeoutMs: 60_000,
        maxTimeoutMs: 300_000,
      }),
    ).toBeNull();
    expect(
      validateShellTimeoutPolicy({
        defaultTimeoutMs: 10_000,
        maxTimeoutMs: 3_000_000,
      }),
    ).toBeNull();
    expect(
      validateShellTimeoutPolicy({
        defaultTimeoutMs: 500,
        maxTimeoutMs: 300_000,
      }),
    ).toBe("min");
    expect(
      validateShellTimeoutPolicy({
        defaultTimeoutMs: 60_000,
        maxTimeoutMs: 86_400_001,
      }),
    ).toBe("max");
    expect(
      validateShellTimeoutPolicy({
        defaultTimeoutMs: 400_000,
        maxTimeoutMs: 300_000,
      }),
    ).toBe("defaultExceedsMax");
  });
});

describe("harnessPolicyService 读写", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("get：读 4 个命名空间并归一化为 HarnessPolicy", async () => {
    httpMock.get.mockImplementation(async (url: string) => {
      switch (url) {
        case "/v1/settings/promptTier":
          return { namespace: "promptTier", value: { tier: "lean" } };
        case "/v1/settings/contextMeter":
          return { namespace: "contextMeter", value: true };
        case "/v1/settings/modelCompaction":
          return { namespace: "modelCompaction", value: { enabled: true } };
        case "/v1/settings/shellTimeout":
          return {
            namespace: "shellTimeout",
            value: { defaultTimeoutMs: 120_000, maxTimeoutMs: 600_000 },
          };
        default:
          throw new Error(`unexpected url ${url}`);
      }
    });

    const policy = await harnessPolicyService.get();
    expect(policy).toEqual({
      promptTier: "lean",
      contextMeter: true,
      modelCompaction: true,
      shellTimeout: { defaultTimeoutMs: 120_000, maxTimeoutMs: 600_000 },
    });
    const urls = httpMock.get.mock.calls.map((c) => c[0]).sort();
    expect(urls).toEqual([
      "/v1/settings/contextMeter",
      "/v1/settings/modelCompaction",
      "/v1/settings/promptTier",
      "/v1/settings/shellTimeout",
    ]);
  });

  it("get：缺省响应归一化为默认值（不伪造已配置）", async () => {
    httpMock.get.mockResolvedValue({ value: undefined });

    await expect(harnessPolicyService.get()).resolves.toEqual({
      promptTier: "standard",
      contextMeter: false,
      modelCompaction: false,
      shellTimeout: { defaultTimeoutMs: 60_000, maxTimeoutMs: 300_000 },
    });
  });

  it("get：任一命名空间读取失败向上抛出，不回落默认值", async () => {
    httpMock.get.mockRejectedValue(new Error("backend down"));

    await expect(harnessPolicyService.get()).rejects.toThrow("backend down");
  });

  it("save：按后端可归一化形态写入 4 个命名空间", async () => {
    httpMock.put.mockResolvedValue(undefined);

    await harnessPolicyService.save({
      promptTier: "lean",
      contextMeter: true,
      modelCompaction: false,
      shellTimeout: { defaultTimeoutMs: 120_000, maxTimeoutMs: 600_000 },
    });

    const calls = httpMock.put.mock.calls.map((c) => [c[0], c[1]]);
    expect(calls).toEqual([
      ["/v1/settings/promptTier", { tier: "lean" }],
      ["/v1/settings/contextMeter", { enabled: true }],
      ["/v1/settings/modelCompaction", { enabled: false }],
      [
        "/v1/settings/shellTimeout",
        { defaultTimeoutMs: 120_000, maxTimeoutMs: 600_000 },
      ],
    ]);
  });

  it("save：任一写入失败向上抛出", async () => {
    httpMock.put.mockRejectedValue(new Error("put failed"));

    await expect(
      harnessPolicyService.save({
        promptTier: "standard",
        contextMeter: false,
        modelCompaction: false,
        shellTimeout: { defaultTimeoutMs: 60_000, maxTimeoutMs: 300_000 },
      }),
    ).rejects.toThrow("put failed");
  });
});
