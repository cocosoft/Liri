/**
 * API 密钥管理 UI 权限/有效期回归（issue #235）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  createApiKey: vi.fn(),
  deleteApiKey: vi.fn(),
  loadApiKeys: vi.fn(),
  apiKeys: [] as Array<{
    id: string;
    name: string;
    key_prefix: string;
    created_at: number;
    permissions: string[];
    expires_at?: number;
  }>,
}));

vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});

vi.mock("../../../stores/authStore", () => ({
  useApiKeyStore: () => ({
    apiKeys: mocks.apiKeys,
    isLoading: false,
    error: null,
    loadApiKeys: mocks.loadApiKeys,
    createApiKey: mocks.createApiKey,
    deleteApiKey: mocks.deleteApiKey,
  }),
}));

vi.mock("../../../stores/configStore", () => ({
  useConfigStore: () => ({ config: { theme: "light" } }),
}));

vi.mock("../../../utils/handleError", () => ({
  handleClientError: vi.fn(),
}));

vi.mock("../SafetyPositionBanner", () => ({
  default: () => null,
}));

import ApiKeyContent from "../ApiKeyContent";

beforeEach(() => {
  mocks.createApiKey.mockReset().mockResolvedValue("sk-created-secret");
  mocks.deleteApiKey.mockReset();
  mocks.loadApiKeys.mockReset();
  mocks.apiKeys.length = 0;
});

afterEach(() => cleanup());

describe("ApiKeyContent 创建表单（issue #235）", () => {
  it("默认 read/90 天，可选择 write 与 30 天并提交正确 payload", async () => {
    render(<ApiKeyContent />);
    fireEvent.click(screen.getByText("settings.createApiKey"));

    expect(
      (screen.getByLabelText("settings.apiKeyPermission") as HTMLSelectElement)
        .value
    ).toBe("read");
    expect(
      (screen.getByLabelText("settings.apiKeyExpiresInDays") as HTMLInputElement)
        .value
    ).toBe("90");

    fireEvent.change(screen.getByPlaceholderText("settings.apiKeyName"), {
      target: { value: "write-key" },
    });
    fireEvent.change(screen.getByLabelText("settings.apiKeyPermission"), {
      target: { value: "write" },
    });
    fireEvent.change(screen.getByLabelText("settings.apiKeyExpiresInDays"), {
      target: { value: "30" },
    });
    fireEvent.click(screen.getByText("common.create"));

    await waitFor(() =>
      expect(mocks.createApiKey).toHaveBeenCalledWith(
        "write-key",
        ["write"],
        30
      )
    );
    expect(screen.getByText("sk-created-secret")).toBeTruthy();
  });

  it("非法有效期阻止提交并显示错误", () => {
    render(<ApiKeyContent />);
    fireEvent.click(screen.getByText("settings.createApiKey"));
    fireEvent.change(screen.getByPlaceholderText("settings.apiKeyName"), {
      target: { value: "bad-ttl" },
    });
    fireEvent.change(screen.getByLabelText("settings.apiKeyExpiresInDays"), {
      target: { value: "3651" },
    });
    fireEvent.click(screen.getByText("common.create"));

    expect(mocks.createApiKey).not.toHaveBeenCalled();
    expect(screen.getByText("settings.apiKeyExpiresInDaysInvalid")).toBeTruthy();
  });
});

describe("ApiKeyContent 列表权限/到期展示（issue #235）", () => {
  it("展示权限列与到期列，无到期显示永不过期", () => {
    mocks.apiKeys.push(
      {
        id: "k1",
        name: "rw-key",
        key_prefix: "sk-rw",
        created_at: 1_700_000_000_000,
        permissions: ["read", "write"],
        expires_at: 1_800_000_000_000,
      },
      {
        id: "k2",
        name: "admin-key",
        key_prefix: "sk-admin",
        created_at: 1_700_000_000_000,
        permissions: ["admin"],
      }
    );
    render(<ApiKeyContent />);

    expect(screen.getByText("settings.apiKeyColumnPermissions")).toBeTruthy();
    expect(screen.getByText("settings.apiKeyColumnExpiresAt")).toBeTruthy();
    expect(screen.getByText("settings.apiKeyPermissionRead")).toBeTruthy();
    expect(screen.getByText("settings.apiKeyPermissionWrite")).toBeTruthy();
    expect(screen.getByText("settings.apiKeyPermissionAdmin")).toBeTruthy();
    expect(screen.getByText("settings.apiKeyNeverExpires")).toBeTruthy();
  });
});
