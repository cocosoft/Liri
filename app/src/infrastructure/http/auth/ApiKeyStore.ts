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
 * API Key 内存存储与请求验证（issue #131）
 *
 * 保持“仅内存、重启失效”的既有产品语义；只保存 SHA-256 哈希与前缀。
 * 验证使用恒定时间比较，过期即拒绝并清理，命中后更新 lastUsedAt。
 */
import type http from 'http';
import { createHash, timingSafeEqual } from 'node:crypto';

export type ApiKeyPermission = 'read' | 'write' | 'admin';

export interface StoredApiKeyRecord {
  id: string;
  name: string;
  keyHash: string;
  keyPrefix: string;
  createdAt: number;
  expiresAt?: number;
  permissions: ApiKeyPermission[];
  lastUsedAt?: number;
}

export interface VerifiedApiKey {
  id: string;
  name: string;
  permissions: ApiKeyPermission[];
}

const apiKeys = new Map<string, StoredApiKeyRecord>();

/** 测试清理：清空内存态 API Key（生产路径不调用） */
export function __resetApiKeysForTest(): void {
  apiKeys.clear();
}

export function saveApiKeyRecord(record: StoredApiKeyRecord): void {
  apiKeys.set(record.id, {
    ...record,
    permissions: [...record.permissions],
  });
}

export function listApiKeyRecords(
  now: number = Date.now()
): StoredApiKeyRecord[] {
  const active: StoredApiKeyRecord[] = [];
  for (const [id, record] of [...apiKeys.entries()]) {
    if (record.expiresAt !== undefined && record.expiresAt <= now) {
      apiKeys.delete(id);
      continue;
    }
    active.push({ ...record, permissions: [...record.permissions] });
  }
  return active;
}

export function deleteApiKeyRecord(id: string): boolean {
  return apiKeys.delete(id);
}

function hashKey(rawKey: string): Buffer {
  return createHash('sha256').update(rawKey).digest();
}

/**
 * 验证 API Key；有效 ⇒ 更新 lastUsedAt 并返回身份，过期/无效 ⇒ null。
 * 过期记录在验证时清理。
 */
export function verifyApiKey(
  rawKey: string,
  now: number = Date.now()
): VerifiedApiKey | null {
  if (typeof rawKey !== 'string' || rawKey.length === 0) return null;
  const actual = hashKey(rawKey);
  for (const record of [...apiKeys.values()]) {
    const expected = Buffer.from(record.keyHash, 'hex');
    if (
      expected.length !== actual.length ||
      !timingSafeEqual(actual, expected)
    ) {
      continue;
    }
    if (record.expiresAt !== undefined && record.expiresAt <= now) {
      apiKeys.delete(record.id);
      return null;
    }
    record.lastUsedAt = now;
    return {
      id: record.id,
      name: record.name,
      permissions: [...record.permissions],
    };
  }
  return null;
}

/**
 * API Key 方法级权限：admin 全部；write 全部读写（隐含 read）；read 仅安全方法。
 */
export function isApiKeyMethodAllowed(
  permissions: readonly ApiKeyPermission[],
  method: string
): boolean {
  if (permissions.includes('admin')) return true;
  const upper = method.toUpperCase();
  const safeMethod = upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS';
  if (permissions.includes('write')) return true;
  return safeMethod && permissions.includes('read');
}

/**
 * 从请求头提取并验证 API Key：Bearer sk-... 优先，其次 x-api-key。
 * Authorization: Bearer 存在时（登录会话或 API Key）不再回落 x-api-key，保持头优先级一致。
 */
export function verifyApiKeyRequest(
  req: http.IncomingMessage,
  now: number = Date.now()
): VerifiedApiKey | null {
  const headers = req.headers ?? {};
  const auth =
    typeof headers['authorization'] === 'string'
      ? headers['authorization']
      : '';
  if (auth.startsWith('Bearer ')) {
    const token = auth.slice(7).trim();
    if (!token.startsWith('sk-')) return null;
    return verifyApiKey(token, now);
  }
  const rawHeader = headers['x-api-key'];
  const xApiKey = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (typeof xApiKey === 'string' && xApiKey.trim()) {
    return verifyApiKey(xApiKey.trim(), now);
  }
  return null;
}

export function hasValidApiKeyRequest(
  req: http.IncomingMessage,
  now: number = Date.now()
): boolean {
  return verifyApiKeyRequest(req, now) !== null;
}
