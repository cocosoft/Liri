/**
 * P0 默认安全三档 · Web UI（2026-12-20）
 *
 * 守护：
 *  ① 展示态反推（仅本地缺省 ⇒ 仅工作区；渠道缺省 ⇒ 需确认；bypass ⇒ 全开；其余自定义）；
 *  ② 与许愿式互斥：切「需确认」时同一请求收回 autonomy；
 *  ③ zh / en 文案键完整（动态拼键不会编译报错，只能靠契约测试锁）；
 *  ④ 接线：聊天输入区渲染三档胶囊；切换走 `security_tier`（后端单一映射）并用回显
 *     `security_preset` 刷新本地会话；切「全开」必须二次确认。
 *
 * 注：不渲染组件（jsdom + store mock 成本高，沿用 permissionModeMenu.test 的契约测试手法）。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  SECURITY_TIER_KEYS,
  resolveSecurityTierView,
  autonomyPatchForTier,
} from "../securityTierOptions";
import zhBase from "@/i18n/locales/zh/base";
import enBase from "@/i18n/locales/en/base";

const readClient = (rel: string): string =>
  readFileSync(resolve(__dirname, rel), "utf-8");

const pillSrc = readClient("../SecurityTierPill.tsx");
const inputSrc = readClient("../ChatInput.tsx");
const toolbarSrc = readClient("../ChatInputToolbar.tsx");
const inputUiSrc = `${inputSrc}\n${toolbarSrc}`;
const serviceSrc = `${readClient("../../../services/sessionService.ts")}\n${readClient("../../../services/sessionServiceTail.ts")}`;
const flattenSrc = readClient("../../../services/sessionFlatten.ts");
const typesSrc = readClient("../../../types/session.ts");

describe("P0 默认安全三档：展示态反推", () => {
  it("取值域固定为 workspace / ask / full", () => {
    expect([...SECURITY_TIER_KEYS]).toEqual(["workspace", "ask", "full"]);
  });

  it("本地桌面会话未显式设置时缺省展示「仅工作区」；渠道 / 无人值守缺省展示「需确认」", () => {
    // 展平后 approvalMode 缺省为 ask、permissionMode 缺省为 undefined
    expect(
      resolveSecurityTierView({
        approvalMode: "ask",
        permissionMode: undefined,
        sessionType: "local",
      }),
    ).toBe("workspace");
    expect(
      resolveSecurityTierView({
        approvalMode: "ask",
        permissionMode: undefined,
        sessionType: "remote",
      }),
    ).toBe("ask");
    expect(
      resolveSecurityTierView({
        approvalMode: "ask",
        permissionMode: undefined,
      }),
    ).toBe("ask");
  });

  it("三档显式组合各自归位；高级档（auto / dontAsk）如实显示 custom", () => {
    expect(
      resolveSecurityTierView({
        approvalMode: "auto-local",
        permissionMode: "default",
        sessionType: "local",
      }),
    ).toBe("workspace");
    expect(
      resolveSecurityTierView({
        approvalMode: "ask",
        permissionMode: "plan",
        sessionType: "local",
      }),
    ).toBe("ask");
    expect(
      resolveSecurityTierView({
        approvalMode: "ask",
        permissionMode: "bypass",
        sessionType: "local",
      }),
    ).toBe("full");
    expect(
      resolveSecurityTierView({
        approvalMode: "ask",
        permissionMode: "auto",
      }),
    ).toBe("custom");
    expect(
      resolveSecurityTierView({
        approvalMode: "ask",
        permissionMode: "dontAsk",
      }),
    ).toBe("custom");
    expect(
      resolveSecurityTierView({
        approvalMode: "auto-local",
        permissionMode: "plan",
      }),
    ).toBe("custom");
  });
});

describe("P0 默认安全三档：许愿式互斥", () => {
  it("切任一安全档位若在许愿式 ⇒ 同一请求收回 autonomy=interactive", () => {
    expect(autonomyPatchForTier("ask", "demand")).toEqual({
      autonomy: "interactive",
    });
    expect(autonomyPatchForTier("workspace", "demand")).toEqual({
      autonomy: "interactive",
    });
    expect(autonomyPatchForTier("full", "demand")).toEqual({
      autonomy: "interactive",
    });
    expect(autonomyPatchForTier("ask", "interactive")).toBeUndefined();
    expect(autonomyPatchForTier("workspace", undefined)).toBeUndefined();
  });
});

describe("P0 默认安全三档：zh / en 文案契约", () => {
  function section(locale: unknown): Record<string, string> {
    const sec = (locale as { chat?: { securityTier?: Record<string, string> } })
      .chat?.securityTier;
    expect(sec).toBeTruthy();
    return sec!;
  }

  it("两份语言包三档名、说明、确认与失败提示齐全且非空", () => {
    const keys = [
      "pillAria",
      "pillHint",
      "menuTitle",
      "workspace",
      "workspaceDesc",
      "ask",
      "askDesc",
      "full",
      "fullDesc",
      "custom",
      "customHint",
      "fullConfirmBody",
      "fullConfirm",
      "switchFailed",
    ];
    for (const locale of [zhBase, enBase]) {
      const sec = section(locale);
      for (const key of keys) {
        expect(typeof sec[key]).toBe("string");
        expect((sec[key] ?? "").trim().length).toBeGreaterThan(0);
      }
    }
  });

  it("文案与语义对齐（不再把 bypass 叫「绕过模式」）", () => {
    const zh = section(zhBase);
    expect(zh["workspace"]).toBe("仅工作区");
    expect(zh["ask"]).toBe("需确认");
    expect(zh["full"]).toBe("全开");
    const en = section(enBase);
    expect(en["workspace"]).toBe("Workspace only");
    expect(en["ask"]).toBe("Ask first");
    expect(en["full"]).toBe("Full access");
  });
});

describe("P0 默认安全三档：接线", () => {
  it("ChatInput 渲染安全档位胶囊并传会话字段", () => {
    expect(inputUiSrc).toContain(
      'import SecurityTierPill from "./SecurityTierPill"',
    );
    expect(inputUiSrc).toContain("<SecurityTierPill");
    expect(inputUiSrc).toContain(
      "permissionMode={currentSession?.permissionMode}",
    );
    expect(inputUiSrc).toContain("approvalMode={currentSession?.approvalMode}");
    expect(inputUiSrc).toContain("sessionType={currentSession?.sessionType}");
  });

  it("单一胶囊：ChatInput 不再渲染 CollaborationPill；许愿式/高级折叠进安全胶囊", () => {
    expect(inputUiSrc).not.toContain("<CollaborationPill");
    expect(inputUiSrc).not.toContain('from "./CollaborationPill"');
    expect(inputUiSrc).toContain("onMetaChanged={");
    expect(pillSrc).toContain("PermissionModeMenu");
    expect(pillSrc).toContain("chat.collaboration.demand");
    expect(pillSrc).toContain("sessionService.updateSessionMeta(");
    expect(pillSrc).toContain("onMetaChanged?.(");
  });

  it("切换走 sessionService.updateSessionSecurityTier；全开需二次确认；失败不静默", () => {
    expect(pillSrc).toContain("sessionService.updateSessionSecurityTier(");
    expect(pillSrc).toContain('if (tier === "full")');
    expect(pillSrc).toContain("setConfirmingFull(true)");
    expect(pillSrc).toContain('t("chat.securityTier.switchFailed")');
    // 不复制后端映射：本地字段取自回显 preset
    expect(pillSrc).toContain("onChanged?.(preset)");
  });

  it("sessionService 发 security_tier 并校验回显 security_preset；展平沙箱位与会话类型", () => {
    expect(serviceSrc).toContain("updateSessionSecurityTier:");
    expect(serviceSrc).toContain("security_tier");
    expect(serviceSrc).toContain("security_preset");
    // 展平逻辑已拆至 sessionFlatten.ts（保持 sessionService 行数门禁）
    expect(flattenSrc).toContain("sandboxPermissionLevel");
    expect(flattenSrc).toContain("sessionType");
    expect(typesSrc).toContain("SecurityTierPreset");
    expect(typesSrc).toContain("SessionSandboxPermissionLevel");
    expect(typesSrc).toContain(
      "sandboxPermissionLevel?: SessionSandboxPermissionLevel",
    );
    expect(typesSrc).toContain("sessionType?: string");
  });
});
