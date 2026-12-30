/**
 * W6：扩展 manifest 的 Ed25519 签名校验器（规范 JSON 字节 + 发布者公钥解析）。
 */
import { describe, expect, it } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';

import {
  canonicalizeWorkbenchManifestForSignature,
  type WorkbenchExtensionManifest,
} from '@openliri/workbench-sdk';
import { createEd25519SignatureVerifier } from '../../src/extension/ManifestSignatureVerifier';

function fixture() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey
    .export({ type: 'spki', format: 'pem' })
    .toString();
  const manifest: WorkbenchExtensionManifest = {
    manifestVersion: 1,
    id: 'third-party.crm',
    name: 'CRM',
    version: '1.0.0',
    moduleId: 'ext.third-party.crm',
    workbench: {
      group: 'modules',
      nav: { label: { default: 'CRM' } },
      ui: {
        mode: 'iframe',
        entry: 'https://plugin-host.example/index.html',
        apiVersion: 1,
      },
    },
    capabilities: ['workbench.ui'],
    integrity: {
      publisher: 'openliri',
      signature: '',
    },
  };
  const canonical = canonicalizeWorkbenchManifestForSignature(manifest);
  const signature = sign(null, Buffer.from(canonical), privateKey).toString(
    'base64'
  );
  return { publicKeyPem, manifest, canonical, signature };
}

describe('manifest Ed25519 签名校验（W6）', () => {
  it('有效签名通过，篡改/未知发布者/错误签名/缺失签名均拒绝', () => {
    const { publicKeyPem, manifest, canonical, signature } = fixture();
    const verify = createEd25519SignatureVerifier({
      resolvePublicKey: (publisher) =>
        publisher === 'openliri' ? publicKeyPem : undefined,
    });
    expect(
      verify(
        { ...manifest, integrity: { publisher: 'openliri', signature } },
        canonical
      )
    ).toBe(true);

    expect(
      verify(
        {
          ...manifest,
          name: 'Tampered',
          integrity: { publisher: 'openliri', signature },
        },
        canonical
      )
    ).toBe(false);
    expect(
      verify(
        { ...manifest, integrity: { publisher: 'unknown', signature } },
        canonical
      )
    ).toBe(false);
    expect(
      verify(
        { ...manifest, integrity: { publisher: 'openliri', signature: 'bad' } },
        canonical
      )
    ).toBe(false);
    expect(
      verify(
        { ...manifest, integrity: { publisher: 'openliri', signature: '' } },
        canonical
      )
    ).toBe(false);
  });

  it('支持 hex 签名与 base64 公钥（非 PEM）', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const rawPub = publicKey
      .export({ type: 'spki', format: 'der' })
      .toString('base64');
    const manifest = fixture().manifest;
    const canonical = canonicalizeWorkbenchManifestForSignature(manifest);
    const signature = sign(null, Buffer.from(canonical), privateKey).toString(
      'hex'
    );
    const verify = createEd25519SignatureVerifier({
      resolvePublicKey: () => rawPub,
    });
    expect(
      verify(
        { ...manifest, integrity: { publisher: 'openliri', signature } },
        canonical
      )
    ).toBe(true);
  });
});
