/**
 * 原生「按编码读文件」桥的注入点（2026-12-09 工具层拆包扫尾 P2）。
 *
 * 文件域工具（file_read / file_write / file_edit / grep）原各自
 * `require('../../../native')`（app 根的原生绑定）。工具迁入 `packages/tool-workspace`
 * 后该相对路径会落到不存在的 `packages/tool-workspace/native`（能力静默消失），
 * 改成逃逸进 `app/` 又违反 R38 包边界 ⇒ 与 `structureCut` / Bash 安全桥同口径反转依赖：
 * 包内只留注入点，实现由 app 在启动期注入。
 *
 * 原生不可用（未构建 / ABI 不匹配）⇒ 返回 `null`，调用方按既有口径回退到
 * Node `fs` + 编码探测，行为与此前一致。
 */

export interface NativeReadResult {
  content: string;
  encoding: string;
  error?: string;
}

export interface NativeReadFileBridge {
  readFileWithEncoding: (filePath: string) => NativeReadResult;
}

let loader: (() => NativeReadFileBridge | null) | null = null;

/** app 启动期注入原生桥加载器（缺省不注入 ⇒ 全部回退到纯 JS 路径） */
export function setNativeReadFileLoader(
  fn: (() => NativeReadFileBridge | null) | null
): void {
  loader = fn;
}

/** 取原生读文件桥；未注入 / 加载失败 / 缺能力 ⇒ `null` */
export function getNativeReadFileBridge(): NativeReadFileBridge | null {
  try {
    return loader?.() ?? null;
  } catch {
    return null;
  }
}
