/**
 * 虚拟人展示偏好（本机 localStorage；不持久化 Avatar 情绪/会话内容）
 *
 * D1：默认关闭，用户开启后持久化；关闭后由 LiriPresenceSlot 卸载展示层与订阅。
 */
import { create } from "zustand";
import { AVATAR_SKIN, type AvatarSkinId } from "../avatar/avatarContract";

export const AVATAR_PREFERENCE_STORAGE_KEY = "liri-avatar-preference-v1";

export interface AvatarPreference {
  enabled: boolean;
  collapsed: boolean;
  skin: AvatarSkinId;
}

export const DEFAULT_AVATAR_PREFERENCE: AvatarPreference = {
  enabled: false,
  collapsed: false,
  skin: AVATAR_SKIN.LIRI,
};

function hasLocalStorage(): boolean {
  return typeof localStorage !== "undefined";
}

function defaultPreference(): AvatarPreference {
  return { ...DEFAULT_AVATAR_PREFERENCE };
}

function parseSkin(value: unknown): AvatarSkinId {
  return value === AVATAR_SKIN.BUDDY ? AVATAR_SKIN.BUDDY : AVATAR_SKIN.LIRI;
}

export function parseAvatarPreference(raw: string | null): AvatarPreference {
  if (!raw) return defaultPreference();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return defaultPreference();
    }
    const record = parsed as Record<string, unknown>;
    return {
      enabled: record.enabled === true,
      collapsed: record.collapsed === true,
      skin: parseSkin(record.skin),
    };
  } catch {
    // @ignore-catch — 偏好损坏时安全回退默认关闭
    return defaultPreference();
  }
}

export function readAvatarPreference(): AvatarPreference {
  if (!hasLocalStorage()) return defaultPreference();
  try {
    return parseAvatarPreference(
      localStorage.getItem(AVATAR_PREFERENCE_STORAGE_KEY),
    );
  } catch {
    // @ignore-catch — localStorage 不可用时回退默认关闭
    return defaultPreference();
  }
}

function persistAvatarPreference(preference: AvatarPreference): void {
  if (!hasLocalStorage()) return;
  try {
    localStorage.setItem(
      AVATAR_PREFERENCE_STORAGE_KEY,
      JSON.stringify(preference),
    );
  } catch {
    // @ignore-catch — 写入失败时仅当前会话生效
  }
}

interface AvatarPreferencesState extends AvatarPreference {
  setEnabled: (enabled: boolean) => void;
  setCollapsed: (collapsed: boolean) => void;
  setSkin: (skin: AvatarSkinId) => void;
}

const initialPreference = readAvatarPreference();

export const useAvatarPreferencesStore = create<AvatarPreferencesState>(
  (set, get) => ({
    ...initialPreference,
    setEnabled: (enabled) => {
      const next = {
        enabled,
        collapsed: get().collapsed,
        skin: get().skin,
      };
      persistAvatarPreference(next);
      set({ enabled });
    },
    setCollapsed: (collapsed) => {
      const next = {
        enabled: get().enabled,
        collapsed,
        skin: get().skin,
      };
      persistAvatarPreference(next);
      set({ collapsed });
    },
    setSkin: (skin) => {
      const next = {
        enabled: get().enabled,
        collapsed: get().collapsed,
        skin,
      };
      persistAvatarPreference(next);
      set({ skin });
    },
  }),
);
