/**
 * office-mail 可选依赖类型声明（`imapflow` 仅 enterprise 构建安装，运行时动态 import）。
 *
 * 与 `packages/office/src/office/declarations.d.ts` 同口径；tsconfig 的 `include`
 * 已显式列出本文件，缺它时 `tsc -p packages/office-mail/tsconfig.json` 报 TS2307。
 */

declare module 'imapflow';
