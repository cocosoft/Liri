// MIT License
// Copyright (c) 2026 190615273@qq.com
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

/**
 * 评测桩的**工作区重建**（2026-12-14）
 *
 * 背景：`rmSync(workspace, {recursive:true, force:true})` 在 Windows 上会因**句柄未释放**
 * （上一个 attempt 超时后测试运行器仍在收尾）抛 `EBUSY`；该清理此前写在 `try` 之外 ⇒
 * 一次文件锁等于**整轮评测崩掉**（实测：8 题 k=8 跑到第 3 题即退出，27 次尝试作废）。
 *
 * 这里锁住契约：句柄短暂占用后释放，`resetWorkspace` 必须**重试到成功**并重建 `eval_out/`。
 */
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'bun:test';

import { resetWorkspace } from '@modules/evals/runner';

describe('resetWorkspace：句柄竞争下不抛错（回归：一次 EBUSY 崩掉整轮评测）', () => {
  test('占用中的文件释放后重建工作区', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'eval-reset-'));
    const locked = join(dir, 'locked.txt');
    writeFileSync(locked, 'x', 'utf-8');

    const handle = openSync(locked, 'r');
    let closed = false;
    const release = (): void => {
      if (closed) return;
      closed = true;
      closeSync(handle);
    };
    // 模拟"上一个 attempt 的子进程稍后才放开句柄"
    const timer = setTimeout(release, 300);

    try {
      await resetWorkspace(dir);
    } finally {
      clearTimeout(timer);
      release();
    }

    expect(existsSync(join(dir, 'eval_out'))).toBe(true);
    expect(existsSync(locked)).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  }, 30_000);
});
