/**
 * A6-4-3：内置模块影子观察显式开关
 *
 * 口径与 `LOOP_SHADOW=observe` 一致：默认 `off`（行为与改造前逐字一致）；
 * 仅 `BUILTIN_MODULE_SHADOW=observe` 或 `true` 时启用只读影子登记。
 */
import { getRuntimeConfig } from '@openliri/infra/config';

export type BuiltinModuleShadowMode = 'off' | 'observe';

/** 解析影子模式（纯函数，供测试与配置入口共用） */
export function parseBuiltinModuleShadowMode(
  value: string | undefined | null
): BuiltinModuleShadowMode {
  const raw = (value ?? '').trim().toLowerCase();
  return raw === 'observe' || raw === 'true' ? 'observe' : 'off';
}

/** 当前影子模式（经 configManager 统一 env 出口读取） */
export function getBuiltinModuleShadowMode(): BuiltinModuleShadowMode {
  return parseBuiltinModuleShadowMode(
    getRuntimeConfig<string>('runtime.builtinModuleShadow')
  );
}

/** 是否显式开启内置模块影子观察 */
export function isBuiltinModuleShadowObserve(): boolean {
  return getBuiltinModuleShadowMode() === 'observe';
}
