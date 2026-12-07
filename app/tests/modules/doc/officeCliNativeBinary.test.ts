/**
 * 2026-12-07（会话 `session_mxd9pwvi7a66313739` 接管修复）：
 * OfficeCLI 原生二进制解析回归。
 *
 * 缺陷：PATH 候选用 `officecli.exe` 再拼 PATHEXT 的 `.exe` ⇒ `officecli.exe.exe`，
 * 独立安装到 PATH 的机器永远判"未安装"（npm vendor 路径命中时被掩盖）。
 */
import { describe, expect, it } from 'bun:test';
import * as path from 'node:path';

import {
  buildPathBinaryCandidates,
  resolveNativeBinary,
} from '../../../src/modules/doc/detection/OfficeCLIDetector.js';

describe('OfficeCLI 原生二进制解析', () => {
  it('Windows：PATH 候选补 `.exe`，且不出现 `.exe.exe`', () => {
    const candidates = buildPathBinaryCandidates(
      ['C:/tools/bin'],
      ['.exe'],
      'win32'
    );
    expect(candidates).toEqual([path.join('C:/tools/bin', 'officecli.exe')]);
    expect(candidates.some((p) => /\.exe\.exe$/i.test(p))).toBe(false);
  });

  it('Windows：空目录项被跳过', () => {
    expect(
      buildPathBinaryCandidates(['', 'C:/tools'], ['.exe'], 'win32')
    ).toEqual([path.join('C:/tools', 'officecli.exe')]);
  });

  it('POSIX：候选不带扩展名', () => {
    expect(buildPathBinaryCandidates(['/opt/bin'], [''], 'linux')).toEqual([
      path.join('/opt/bin', 'officecli'),
    ]);
  });

  it('resolveNativeBinary 永不返回脚本 shim（.cmd/.bat/.ps1）', () => {
    const bin = resolveNativeBinary();
    if (bin !== null) {
      expect(/\.(cmd|bat|ps1)$/i.test(bin)).toBe(false);
    }
  });
});
