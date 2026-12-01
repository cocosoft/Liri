// Bun 构建期 API 的最小环境声明（2026-12-01，packages 独立化 P2）
//
// `bun:bundle` 的 `feature()` 仅用于构建期 DCE（`bun build --feature`）。app 侧由
// `app/tests/bun-test.d.ts` 的 `/// <reference types="bun-types" />` 提供；packages 独立编译时
// 不引 bun-types 主入口（其 `typeof fetch` 要求 `preconnect`，会与 DOM lib 冲突），故只补这一个模块。
declare module 'bun:bundle' {
  /** 构建期特性开关；仅可用于 `if` / 三元条件（当值用会被 bun 拒绝）。 */
  export function feature(flag: string): boolean;
}
