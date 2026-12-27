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

import type http from 'http';
import { createHash } from 'node:crypto';
import { sendError, readRequestBody } from './handler-utils';
// C1（2026-10-09）：API Key 属安全凭据 ⇒ 熵源必须用 crypto（弱随机 = 可预测密钥）
import { randomIdSuffix } from '@openliri/infra/utils/common';

type ApiKeyPermission = 'read' | 'write' | 'admin';

const ALLOWED_PERMISSIONS = new Set<string>(['read', 'write', 'admin']);
const DEFAULT_PERMISSIONS: ApiKeyPermission[] = ['read'];
const MAX_API_KEY_NAME_LENGTH = 100;
const MAX_API_KEY_TTL_DAYS = 3650;
const DAY_MS = 24 * 60 * 60 * 1000;

interface StoredApiKey {
  id: string;
  name: string;
  /** 仅保存 SHA-256 哈希，不驻留明文密钥 */
  keyHash: string;
  keyPrefix: string;
  createdAt: number;
  expiresAt?: number;
  permissions: ApiKeyPermission[];
  lastUsedAt?: number;
}

const apiKeys = new Map<string, StoredApiKey>();

/** 测试清理：清空内存态 API Key（生产路径不调用） */
export function __resetApiKeysForTest(): void {
  apiKeys.clear();
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function writeValidationError(res: http.ServerResponse, message: string): void {
  writeJson(res, 400, { error: { message } });
}

function parseBody(raw: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false };
  }
}

function parsePermissions(
  value: unknown
): { ok: true; value: ApiKeyPermission[] } | { ok: false; message: string } {
  if (value === undefined) {
    return { ok: true, value: [...DEFAULT_PERMISSIONS] };
  }
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, message: 'permissions must be a non-empty array' };
  }
  const unique: ApiKeyPermission[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !ALLOWED_PERMISSIONS.has(item)) {
      return {
        ok: false,
        message: `permissions must only contain: ${Array.from(ALLOWED_PERMISSIONS).join(', ')}`,
      };
    }
    if (!unique.includes(item as ApiKeyPermission)) {
      unique.push(item as ApiKeyPermission);
    }
  }
  return { ok: true, value: unique };
}

function parseExpiresInDays(
  value: unknown
): { ok: true; days?: number } | { ok: false; message: string } {
  if (value === undefined) return { ok: true };
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value <= 0 ||
    value > MAX_API_KEY_TTL_DAYS
  ) {
    return {
      ok: false,
      message: `expires_in_days must be an integer between 1 and ${MAX_API_KEY_TTL_DAYS}`,
    };
  }
  return { ok: true, days: value };
}

function toPublicView(key: StoredApiKey): Record<string, unknown> {
  return {
    id: key.id,
    name: key.name,
    key_prefix: key.keyPrefix,
    created_at: key.createdAt,
    permissions: key.permissions,
    ...(key.expiresAt !== undefined ? { expires_at: key.expiresAt } : {}),
    ...(key.lastUsedAt !== undefined ? { last_used_at: key.lastUsedAt } : {}),
  };
}

// ========== APIKey Handlers ==========

/**
 * 列出所有 API Key
 */
export async function handleListApiKeys(
  _req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const apiKeyList = Array.from(apiKeys.values()).map(toPublicView);
    writeJson(res, 200, apiKeyList);
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 创建 API Key
 */
export async function handleCreateApiKey(
  req: http.IncomingMessage,
  res: http.ServerResponse
): Promise<void> {
  try {
    const body = await readRequestBody(req);
    const parsed = parseBody(body);
    if (!parsed.ok || parsed.value === null || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
      writeValidationError(res, 'Invalid JSON body');
      return;
    }
    const record = parsed.value as Record<string, unknown>;

    if (typeof record.name !== 'string') {
      writeValidationError(res, 'name is required and must be a string');
      return;
    }
    const name = record.name.trim();
    if (!name || name.length > MAX_API_KEY_NAME_LENGTH) {
      writeValidationError(
        res,
        `name must be 1-${MAX_API_KEY_NAME_LENGTH} characters`
      );
      return;
    }

    const permissions = parsePermissions(record.permissions);
    if (!permissions.ok) {
      writeValidationError(res, permissions.message);
      return;
    }

    const ttl = parseExpiresInDays(record.expires_in_days);
    if (!ttl.ok) {
      writeValidationError(res, ttl.message);
      return;
    }

    const now = Date.now();
    const id = `key_${randomIdSuffix(24)}`;
    const key = `sk-${randomIdSuffix(32)}`;
    const keyHash = createHash('sha256').update(key).digest('hex');
    const keyPrefix = key.substring(0, 8);
    const expiresAt =
      ttl.days !== undefined ? now + ttl.days * DAY_MS : undefined;

    apiKeys.set(id, {
      id,
      name,
      keyHash,
      keyPrefix,
      createdAt: now,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      permissions: permissions.value,
    });

    writeJson(res, 201, {
      ...toPublicView(apiKeys.get(id)!),
      // 完整密钥仅创建响应返回一次
      key,
    });
  } catch (err) {
    sendError(res, err);
  }
}

/**
 * 删除 API Key
 */
export async function handleDeleteApiKey(
  _req: http.IncomingMessage,
  res: http.ServerResponse,
  keyId: string
): Promise<void> {
  try {
    if (!apiKeys.has(keyId)) {
      writeJson(res, 404, { error: { message: 'API key not found' } });
      return;
    }

    apiKeys.delete(keyId);
    writeJson(res, 200, {});
  } catch (err) {
    sendError(res, err);
  }
}
