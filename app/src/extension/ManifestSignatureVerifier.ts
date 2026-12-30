/**
 * W6：扩展 manifest 的 Ed25519 签名校验器。
 *
 * 签名覆盖 `canonicalizeWorkbenchManifestForSignature(manifest)` 的规范 JSON 字节
 * （剔除 integrity.signature）；
 * 公钥按 `manifest.integrity.publisher` 解析（PEM 或 SPKI DER base64）。
 * 任何缺失/格式非法/未知发布者/验签失败一律 fail-closed 返回 false。
 */

import { createPublicKey, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import {
  canonicalizeWorkbenchManifestForSignature,
  type WorkbenchExtensionManifest,
} from '@openliri/workbench-sdk';

export interface Ed25519VerifierOptions {
  resolvePublicKey: (publisher: string) => string | undefined;
}

function parsePublicKey(raw: string): KeyObject | null {
  const value = raw.trim();
  if (!value) return null;
  try {
    if (value.includes('BEGIN PUBLIC KEY')) {
      return createPublicKey(value);
    }
    return createPublicKey({
      key: Buffer.from(value, 'base64'),
      format: 'der',
      type: 'spki',
    });
  } catch {
    // @ignore-catch — 非法公钥格式按验签失败（fail-closed）
    return null;
  }
}

function decodeSignature(raw: string): Buffer | null {
  const value = raw.trim();
  if (!value) return null;
  if (/^[0-9a-f]{128}$/iu.test(value)) {
    const bytes = Buffer.from(value, 'hex');
    return bytes.length === 64 ? bytes : null;
  }
  try {
    const bytes = Buffer.from(value, 'base64');
    return bytes.length === 64 ? bytes : null;
  } catch {
    // @ignore-catch — 非法 base64 签名按失败处理
    return null;
  }
}

export function createEd25519SignatureVerifier(
  options: Ed25519VerifierOptions
): (manifest: WorkbenchExtensionManifest, canonical: string) => boolean {
  return (manifest, _canonical) => {
    const publisher = manifest.integrity?.publisher;
    const signature = manifest.integrity?.signature;
    if (typeof publisher !== 'string' || !publisher.trim()) return false;
    if (typeof signature !== 'string' || !signature.trim()) return false;
    const publicKeyRaw = options.resolvePublicKey(publisher);
    if (!publicKeyRaw) return false;
    const key = parsePublicKey(publicKeyRaw);
    const sig = decodeSignature(signature);
    if (!key || !sig) return false;
    try {
      const payload = canonicalizeWorkbenchManifestForSignature(manifest);
      return verify(null, Buffer.from(payload, 'utf8'), key, sig);
    } catch {
      // @ignore-catch — 验签异常按失败处理（fail-closed）
      return false;
    }
  };
}
