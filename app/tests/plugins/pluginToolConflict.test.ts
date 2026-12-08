// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 插件工具撞名防漂移（11-26 盘点 §10.5.1，2026-11-28）。
 *
 * 背景：`canvas` / `image_generate` / `image_analysis` 同时存在内建实现与 bundled 插件声明；
 * `ToolRegistry.registerTool` 默认 `overwrite` ⇒ 一旦走插件激活路径，风险档会随装配顺序漂移。
 *
 * 现状口径（如实）：
 * - SDK 插件（`SdkPluginAdapter`）与宿主端口早已 `onConflict:'error'`；
 * - bundled 插件走 `PluginAPI.tools.registerTool`（插件私有表）⇒ 本用例守卫"撞全局已注册名
 *   时**放弃注册**并留审计"，防止将来接线时静默覆盖。
 */

import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';

const SRC = readFileSync(
  new URL(
    '../../../packages/plugins/src/plugins/api/PluginAPI.ts',
    import.meta.url
  ),
  'utf8'
);

describe('插件工具撞名：不得静默覆盖内建（§10.5.1）', () => {
  it('PluginAPI.tools.registerTool 必须先查全局注册表并放弃同名注册', () => {
    expect(SRC).toContain('resolvePluginToolRuntimeProvider()');
    expect(SRC).toContain('.getTool(tool.name)');
    expect(SRC).toContain('tools.registerTool.shadowedByBuiltin');
    // 撞名分支必须在写入插件私有表**之前**返回（否则仍会"插件侧注册成功"）
    const conflictAt = SRC.indexOf('resolvePluginToolRuntimeProvider()');
    const setAt = SRC.indexOf('this._toolMap.set(tool.id, tool)');
    expect(conflictAt).toBeGreaterThan(0);
    expect(setAt).toBeGreaterThan(conflictAt);
  });

  it('SDK 插件路径保持 onConflict:error（不得回退为 overwrite）', () => {
    const adapter = readFileSync(
      new URL(
        '../../../packages/plugins/src/plugins/core/SdkPluginAdapter.ts',
        import.meta.url
      ),
      'utf8'
    );
    expect(adapter).toContain("onConflict: 'error'");
    expect(adapter).not.toContain("onConflict: 'overwrite'");
  });
});
