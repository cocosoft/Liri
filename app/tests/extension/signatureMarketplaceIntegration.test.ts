/**
 * W6：Ed25519 签名校验接入 ExtensionMarketplace（发布者公钥表 + 规范字节）。
 */
import { describe, expect, it } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';

import { canonicalizeWorkbenchManifestForSignature } from '@openliri/workbench-sdk';
import { ExtensionMarketplace } from '../../src/extension/ExtensionMarketplace';
import { WorkbenchExtensionHost } from '../../src/extension/WorkbenchExtensionHost';

function buildSignedManifest() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const manifest = {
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
    permissions: [],
    integrity: { publisher: 'openliri', signature: '' },
  };
  const canonical = canonicalizeWorkbenchManifestForSignature(manifest);
  const signature = sign(null, Buffer.from(canonical), privateKey).toString(
    'base64'
  );
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    manifest: { ...manifest, integrity: { publisher: 'openliri', signature } },
  };
}

describe('marketplace Ed25519 签名集成（W6）', () => {
  it('配置 publisherPublicKeys 后接受有效签名，篡改 manifest 拒绝', () => {
    const { publicKeyPem, manifest } = buildSignedManifest();
    const host = new WorkbenchExtensionHost();
    const marketplace = new ExtensionMarketplace(host, {
      requireSignature: true,
      publisherPublicKeys: { openliri: publicKeyPem },
    });
    expect(marketplace.install(manifest).ok).toBe(true);

    const tamperedHost = new WorkbenchExtensionHost();
    const tamperedMarketplace = new ExtensionMarketplace(tamperedHost, {
      requireSignature: true,
      publisherPublicKeys: { openliri: publicKeyPem },
    });
    const tampered = {
      ...manifest,
      id: 'third-party.evil',
      moduleId: 'ext.third-party.evil',
    };
    const rejected = tamperedMarketplace.install(tampered);
    expect(rejected.ok).toBe(false);
    expect(rejected.errors?.join(' ')).toContain('signature');
    expect(tamperedHost.getState('third-party.evil')).toBeUndefined();
  });
});
