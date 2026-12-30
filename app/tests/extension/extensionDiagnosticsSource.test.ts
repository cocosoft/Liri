/**
 * W6：扩展诊断快照、签名回调校验与 pack 来源安装。
 */
import { describe, expect, it } from 'bun:test';
import { join, resolve } from 'node:path';

import type { LiriPackFileContent } from '@openliri/workbench-pack';
import { ExtensionMarketplace } from '../../src/extension/ExtensionMarketplace';
import { WorkbenchExtensionHost } from '../../src/extension/WorkbenchExtensionHost';
import { readPackDirectory } from '../../src/extension/PackDirectoryLoader';

const REPO_ROOT = resolve(import.meta.dir, '../../..');

function manifest(overrides: Record<string, unknown> = {}) {
  return {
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
    integrity: { signature: 'sig', publisher: 'publisher' },
    ...overrides,
  };
}

describe('扩展诊断与签名/来源（W6）', () => {
  it('host.getDiagnostics 输出扩展状态/授权/MCP 与审计摘要', async () => {
    const host = new WorkbenchExtensionHost();
    expect(host.install(manifest()).ok).toBe(true);
    host.grant('third-party.crm', ['workbench.ui']);
    host.enable('third-party.crm');
    const diagnostics = host.getDiagnostics();
    expect(diagnostics.extensionCount).toBe(1);
    expect(diagnostics.loaded).toEqual([]);
    expect(diagnostics.extensions[0]).toMatchObject({
      id: 'third-party.crm',
      version: '1.0.0',
      state: 'enabled',
    });
    expect(diagnostics.extensions[0].grants).toEqual(['workbench.ui']);
    expect(diagnostics.auditEvents).toBeGreaterThan(0);
  });

  it('marketplace 支持注入签名校验回调，失败拒绝并写审计', () => {
    const host = new WorkbenchExtensionHost();
    const marketplace = new ExtensionMarketplace(host, {
      requireSignature: true,
      verifySignature: (manifest) =>
        manifest.integrity?.signature === 'valid-sig',
    });
    const rejected = marketplace.install(
      manifest({ integrity: { signature: 'bad', publisher: 'p' } })
    );
    expect(rejected.ok).toBe(false);
    expect(rejected.errors?.join(' ')).toContain('signature');
    expect(
      marketplace.listAudit().some((event) => event.action === 'reject')
    ).toBe(true);

    const accepted = marketplace.install(
      manifest({ integrity: { signature: 'valid-sig', publisher: 'p' } })
    );
    expect(accepted.ok).toBe(true);
  });

  it('installPackFromSource 支持本地 file: 与注入 github 加载器，未注入时结构化失败', async () => {
    const host = new WorkbenchExtensionHost();
    const marketplace = new ExtensionMarketplace(host, {
      requireSignature: true,
    });
    const local = await marketplace.installPackFromSource(
      `file:${join(REPO_ROOT, 'extensions', 'wb-evals')}`
    );
    expect(local.ok).toBe(true);
    expect(host.getState('openliri.wb-evals')).toBe('installed');

    const githubFiles = readPackDirectory(
      join(REPO_ROOT, 'extensions', 'wb-tts')
    ) as Record<string, LiriPackFileContent>;
    const github = await marketplace.installPackFromSource(
      'github:openliri/wb-tts#v1.0.0',
      {
        fetchGithubPack: async () => githubFiles,
      }
    );
    expect(github.ok).toBe(true);
    expect(host.getState('openliri.wb-tts')).toBe('installed');

    const unavailable = await marketplace.installPackFromSource(
      'github:openliri/missing'
    );
    expect(unavailable.ok).toBe(false);
    expect(unavailable.errors?.join(' ')).toContain('github');
  });
});
