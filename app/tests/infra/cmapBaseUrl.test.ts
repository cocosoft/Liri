// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * 2026-12-13：pdfjs cMap 基址的**唯一口径**（`resolvePdfjsCMapBaseUrl`）。
 *
 * 背景（真机 116 页样本）：`cMapUrl` 传 `file:///…` 时，node 侧 `NodeBinaryDataFactory`
 * 把整串当路径交给 `fs.readFile` ⇒ ENOENT ⇒ `loadFont - translateFont failed`，
 * 表现为中文缺字；传 Windows 反斜杠路径又会被 pdfjs 的 `endsWith('/')` 判为「无结尾斜杠」
 * 直接抛 `Invalid factory url`。故统一为「正斜杠 + 结尾 /」的本机路径。
 *
 * ⚠️ 文件名刻意不以 `pdf` 开头：`gen-support-levels` 用「测试文件名以标识开头」判定
 * 专属证据，`pdf…` 会抢走 `pdf` 工具的既有证据（`tests/tools/PDFTool.test.ts`）。
 */
import { describe, expect, it } from 'bun:test';
import { resolvePdfjsCMapBaseUrl } from '@openliri/infra/media/pdf/pdfjsCMap';

describe('resolvePdfjsCMapBaseUrl', () => {
  it('Windows 反斜杠目录 ⇒ 正斜杠 + 结尾 /（既能过 endsWith 检查，fs 也能读）', () => {
    expect(
      resolvePdfjsCMapBaseUrl('E:\\app\\node_modules\\pdfjs-dist\\cmaps')
    ).toBe('E:/app/node_modules/pdfjs-dist/cmaps/');
  });

  it('POSIX 路径保持原样，只补结尾 /', () => {
    expect(resolvePdfjsCMapBaseUrl('/opt/app/cmaps')).toBe('/opt/app/cmaps/');
  });

  it('已带结尾斜杠时只规范化，不重复追加', () => {
    expect(resolvePdfjsCMapBaseUrl('E:\\app\\cmaps\\')).toBe('E:/app/cmaps/');
    expect(resolvePdfjsCMapBaseUrl('/opt/app/cmaps//')).toBe('/opt/app/cmaps/');
  });

  it('结果不以 file:// 开头（node 侧工厂按路径读，file:// 会 ENOENT）', () => {
    expect(resolvePdfjsCMapBaseUrl('C:\\x\\cmaps')).not.toContain('file://');
  });
});
