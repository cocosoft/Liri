// packages/ 的共享环境声明（P1，2026-12-01）
//
// Bun 运行时提供 `import.meta.dir`（Node/ESM 无此成员）。各包独立编译时，
// 若仅引用 infra 的 `src/bun-env.d.ts`，该声明不会随 import 一起进入程序
// （只在该包自身 include 时才生效）⇒ 这里提供**包间共享**的一份。
// 不引 bun-types 主入口：其 `typeof fetch` 要求 `preconnect`，会与 DOM lib 的 fetch 冲突。
declare global {
  interface ImportMeta {
    dir: string;
  }
}

export {};
