/**
 * 设置页 Harness 策略入口接线守卫（源码扫描，手法同 navigationBoundary.test.ts）
 *
 * 锁四件：
 *  ① AI 分组注册 `harness` 导航项；
 *  ② 页面描述映射登记 `settings.desc.harness`；
 *  ③ renderContent 有 `case "harness"` 渲染 HarnessPolicyPanel；
 *  ④ 工具面跳转经 switchNav("tools") 保持 URL/localStorage 同步。
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const settingsSrc = readFileSync(
  resolve(__dirname, "../components/views/SettingsPage.tsx"),
  "utf-8",
);

describe("设置页 Harness 策略入口接线", () => {
  it("AI 分组注册 harness 导航项、描述映射与渲染分支", () => {
    expect(settingsSrc).toContain('labelKey: "settings.harness"');
    expect(settingsSrc).toContain('harness: "settings.desc.harness"');
    expect(settingsSrc).toContain('case "harness":');
    expect(settingsSrc).toContain("<HarnessPolicyPanel");
    expect(settingsSrc).toContain('onOpenTools={() => switchNav("tools")}');
  });
});
