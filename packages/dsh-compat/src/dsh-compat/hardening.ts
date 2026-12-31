/** Liri 托管 DSH profile 的加固补丁（默认关闭遥测/会话日志上传行）。 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { DshRuntimePaths } from './runtimePaths';

/** 默认禁用的 DSH 行 id：遥测/使用分析/会话日志上传（不涉及账号/模型/插件 UI）。 */
export const DSH_HARDENING_DISABLED_ROWS: readonly string[] = [
  'desktop-product-telemetry',
  'product-analytics',
  'session-log-download',
  'session-log-deepseek',
  'session-telemetry-otel',
];

/**
 * 严格加固（opt-in，`LIRI_DSH_COMPAT_HARDENING=strict`）：在默认基础上额外禁用
 * DSH 侧插件安装/推荐 UI 与账号设置/通知 UI（Liri 为唯一安装/信任入口；可能影响
 * DSH 面板内账号登录体验，故不默认启用）。
 */
export const DSH_STRICT_HARDENING_DISABLED_ROWS: readonly string[] = [
  ...DSH_HARDENING_DISABLED_ROWS,
  'ui-plugin-manager',
  'plugin-recommendations',
  'client-ui-plugin-recommendations',
  'ui-settings-account',
  'ui-account-notifications',
];

export function renderHardeningPatch(
  rows: readonly string[] = DSH_HARDENING_DISABLED_ROWS
): string {
  return rows.map((id) => `- id: ${id}\n  disabled: true\n`).join('');
}

export function hardeningPatchPath(paths: DshRuntimePaths): string {
  return join(paths.dataRoot, 'dsh-compat', 'hardening.patch.yml');
}

export function ensureHardeningPatch(
  paths: DshRuntimePaths,
  rows: readonly string[] = DSH_HARDENING_DISABLED_ROWS
): string {
  const file = hardeningPatchPath(paths);
  const content = renderHardeningPatch(rows);
  mkdirSync(join(paths.dataRoot, 'dsh-compat'), { recursive: true });
  if (!existsSync(file) || readFileSync(file, 'utf8') !== content) {
    writeFileSync(file, content, 'utf8');
  }
  return file;
}
