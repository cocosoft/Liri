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
 * 出站附件白名单（2026-12-15，B3 附件白名单对拍）
 *
 * 统一事实源：交付面 = `~/.pyapp/{output,downloads,attachments}`。
 * EmailSender（OfficeMail）与 EmailChannel 都必须经本模块校验，避免两处白名单漂移
 * （原先 EmailSender 只放行 attachments，EmailChannel 完全不校验）。
 * 判定使用 realpath，面内符号链接指向面外时拒绝。
 */

import { existsSync, realpathSync, statSync } from 'fs';
import { basename, resolve, sep } from 'path';
import {
  resolveAttachmentsDir,
  resolveDownloadsDir,
  resolveOutputDir,
} from '@openliri/infra/environment';

export interface ResolvedDeliveryAttachment {
  path: string;
  filename: string;
}

export type DeliveryAttachmentCheck =
  | { ok: true; attachment: ResolvedDeliveryAttachment }
  | { ok: false; reason: string };

function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    // @ignore-catch: 目录尚不存在时退回解析后的路径（调用方随后仍会检查目标文件）
    return resolve(dir);
  }
}

/** 交付面根目录（已 realpath + 补尾分隔符，防 `outputs/` 前缀误命中） */
export function getDeliverySurfaceRoots(): string[] {
  return [
    resolveOutputDir(),
    resolveDownloadsDir(),
    resolveAttachmentsDir(),
  ].map((dir) => `${canonicalDir(dir)}${sep}`);
}

/** realpath 是否落在交付面内（大小写不敏感，兼容 Windows 盘符大小写） */
export function isRealPathInDeliverySurface(realPath: string): boolean {
  const lower = realPath.toLowerCase();
  return getDeliverySurfaceRoots().some((root) =>
    lower.startsWith(root.toLowerCase())
  );
}

/**
 * 校验并解析可外发附件路径；失败给出可行动原因（不返回半成品）。
 */
export function validateDeliveryAttachmentPath(
  rawPath: string
): DeliveryAttachmentCheck {
  const raw = rawPath.trim();
  if (!raw) return { ok: false, reason: '附件缺少路径' };
  const abs = resolve(raw);
  if (!existsSync(abs)) {
    return { ok: false, reason: `附件文件不存在: ${raw}` };
  }
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    // @ignore-catch: 无法解析真实路径（权限/竞态）按不可读拒绝
    return { ok: false, reason: `附件文件不可读: ${raw}` };
  }
  try {
    if (!statSync(real).isFile()) {
      return { ok: false, reason: `附件不是文件: ${raw}` };
    }
  } catch {
    // @ignore-catch: 状态读取失败（竞态删除）按不存在拒绝
    return { ok: false, reason: `附件文件不可读: ${raw}` };
  }
  if (!isRealPathInDeliverySurface(real)) {
    return { ok: false, reason: `附件路径不在允许的交付目录内: ${raw}` };
  }
  return {
    ok: true,
    attachment: { path: real, filename: basename(real) },
  };
}
