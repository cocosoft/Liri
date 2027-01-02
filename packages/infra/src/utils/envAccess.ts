/**
 * utils 模块的环境变量读取（2026-11-01 B4 解环）
 *
 * 背景：utils 有 8 个文件曾直接 `import { configManager } from '@openliri/infra/config'` 只为读 env，
 * 而 `config` 又（经 monitoring / error 等）间接依赖 `utils` ⇒ 二者同处 infra 的强连通分量
 * （R7 环成员）。解环做法：utils 不再持有 `config` 依赖，env 读取收敛到本文件。
 *
 * **为什么可以直接读 `process.env`**：`ConfigManager.env(name)` 的实现就是
 * `process.env[name] ?? defaultValue`（`config/ConfigManager.ts` 的 `env()`），**没有任何
 * 文件层 / 分层叠加**。因此本函数与它**逐字等价**，且不依赖调用时机 —— 少数调用点在模块顶层
 * 求值（如 `GitignoreParser` 的全局 gitignore 路径），启动期注入式的端口在这里反而会读到
 * 未注入的默认值。
 *
 * 等价性由 `tests/utils/envAccess.test.ts` 守护：若 `configManager.env` 的语义将来发生变化
 * （例如加入 `.env` 分层），该测试会立即变红，提示把本文件改为启动期注入。
 *
 * 本文件的两个入口：
 * - `readUtilEnv(name)`：单 key 读取（与 `ConfigManager.env(name)` 等价）；
 * - `readUtilEnvSnapshot()`：整份 env 的浅拷贝（与 `ConfigManager.envSnapshot()` 等价），
 *   供默认参数 / 整表扫描等批量场景使用。
 *
 * 边界：业务代码优先使用类型化 RuntimeConfig（`getRuntimeConfig`，CFG-1）；仅在 utils
 * 低层（无法依赖 config 以免成环）或结构性适配器内才可直接调用本文件。
 */
export function readUtilEnv(name: string): string | undefined {
  return process.env[name];
}

/**
 * 读取整份 env 的浅拷贝（与 `ConfigManager.envSnapshot()` 语义等价）。
 *
 * 供 utils 层的"默认 env 注入"使用（如 `promptEvolution` 的 `env = ...` 默认参数）：
 * 调用方显式传入 env 时行为不变；未传时得到一份与 `process.env` 当前值一致、
 * 但无法借以改写进程环境的快照。等价性由 `tests/utils/envAccess.test.ts` 守护。
 */
export function readUtilEnvSnapshot(): Record<string, string> {
  const snapshot: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) snapshot[key] = value;
  }
  return snapshot;
}

/** 写入运行时 env（统一低层写入口，供无法依赖 config 的低层/工具包使用） */
export function setUtilEnv(name: string, value: string): void {
  process.env[name] = value;
}

/** 删除运行时 env（统一低层删除入口） */
export function deleteUtilEnv(name: string): void {
  delete process.env[name];
}
