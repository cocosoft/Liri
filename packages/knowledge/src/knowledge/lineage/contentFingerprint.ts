// MIT License
// Copyright (c) 2026 190615273@qq.com

/**
 * K5 内容指纹 — contentFingerprint
 *
 * 稳定性哈希（sha1）：编译输入 raw 的字节摘要存 compile-state，
 * 用于"内容变但 mtime 未变"检测。
 */

import { createHash } from 'crypto';
import { readFile } from 'fs/promises';

/** sha1 hex（稳定，非安全用途） */
export function hashBytes(input: Buffer): string {
  return createHash('sha1').update(input).digest('hex');
}

/** 读取文件字节并摘要 */
export async function computeFileDigest(filePath: string): Promise<string> {
  const buf = await readFile(filePath);
  return hashBytes(buf);
}
