import { beforeEach, describe, expect, it } from "vitest";
import {
  AVATAR_PREFERENCE_STORAGE_KEY,
  DEFAULT_AVATAR_PREFERENCE,
  parseAvatarPreference,
  readAvatarPreference,
  useAvatarPreferencesStore,
} from "../../stores/avatarPreferencesStore";

beforeEach(() => {
  localStorage.clear();
  useAvatarPreferencesStore.setState({ enabled: false, collapsed: false });
});

describe("avatarPreferencesStore", () => {
  it("默认关闭且偏好可解析/损坏时安全回落", () => {
    expect(DEFAULT_AVATAR_PREFERENCE).toEqual({
      enabled: false,
      collapsed: false,
    });
    expect(parseAvatarPreference(null)).toEqual(DEFAULT_AVATAR_PREFERENCE);
    expect(parseAvatarPreference("{bad-json")).toEqual(
      DEFAULT_AVATAR_PREFERENCE,
    );
    expect(parseAvatarPreference(JSON.stringify({ enabled: "yes" }))).toEqual(
      DEFAULT_AVATAR_PREFERENCE,
    );
    expect(
      parseAvatarPreference(
        JSON.stringify({ enabled: true, collapsed: true, extra: "ignored" }),
      ),
    ).toEqual({ enabled: true, collapsed: true });
  });

  it("开关/折叠写入 localStorage，重新读取得到持久化偏好", () => {
    useAvatarPreferencesStore.getState().setEnabled(true);
    let stored = JSON.parse(
      localStorage.getItem(AVATAR_PREFERENCE_STORAGE_KEY) ?? "{}",
    );
    expect(stored).toEqual({ enabled: true, collapsed: false });

    useAvatarPreferencesStore.getState().setCollapsed(true);
    stored = JSON.parse(
      localStorage.getItem(AVATAR_PREFERENCE_STORAGE_KEY) ?? "{}",
    );
    expect(stored).toEqual({ enabled: true, collapsed: true });

    localStorage.setItem(
      AVATAR_PREFERENCE_STORAGE_KEY,
      JSON.stringify({ enabled: true, collapsed: true }),
    );
    expect(readAvatarPreference()).toEqual({ enabled: true, collapsed: true });
  });

  it("写入失败不抛错（仅当前会话生效）", () => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      throw new Error("quota exceeded");
    };
    try {
      expect(() =>
        useAvatarPreferencesStore.getState().setEnabled(true),
      ).not.toThrow();
      expect(useAvatarPreferencesStore.getState().enabled).toBe(true);
    } finally {
      Storage.prototype.setItem = original;
    }
  });
});
