/**
 * W2：.liri-pack 包格式校验、摘要与 liri-pack.yaml 解析；作用域存储隔离。
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  LIRI_PACK_FORMAT_VERSION,
  computeLiriPackDigest,
  parseLiriPackYaml,
  validateLiriPackLayout,
} from '@openliri/workbench-pack';
import { ExtensionStorage } from '../../src/extension/ExtensionStorage';
import { ExtensionMarketplace } from '../../src/extension/ExtensionMarketplace';
import { WorkbenchExtensionHost } from '../../src/extension/WorkbenchExtensionHost';

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function manifest(overrides: Record<string, unknown> = {}) {
  return {
    manifestVersion: 1,
    id: 'official.wb-evals',
    name: 'Evals',
    version: '1.0.0',
    moduleId: 'ext.official.wb-evals',
    workbench: {
      group: 'modules',
      nav: { label: { default: 'Evals', zh: '评测', en: 'Evals' } },
      ui: {
        mode: 'iframe',
        entry: '/ui/index.html',
        apiVersion: 1,
      },
    },
    capabilities: ['workbench.ui', 'tools'],
    permissions: ['settings'],
    integrity: { signature: 'sig', publisher: 'openliri' },
    ...overrides,
  };
}

function packFiles(overrides: Record<string, string> = {}) {
  return {
    'workbench.manifest.json': JSON.stringify(manifest()),
    'ui/index.html': '<html><body>evals</body></html>',
    ...overrides,
  };
}

describe('liri-pack 布局校验（W2）', () => {
  it('接受合法包并按规范化路径稳定计算摘要', () => {
    const files = packFiles();
    const result = validateLiriPackLayout(files);
    expect(result.ok).toBe(true);
    expect(result.manifest?.id).toBe('official.wb-evals');
    const a = computeLiriPackDigest(files);
    const b = computeLiriPackDigest({
      'ui/index.html': '<html><body>evals</body></html>',
      'workbench.manifest.json': JSON.stringify(manifest()),
    });
    expect(a).toBe(b);
    expect(a.startsWith('sha256:')).toBe(true);
    expect(LIRI_PACK_FORMAT_VERSION).toBe(1);
  });

  it('拒绝路径穿越/绝对路径/重复大小写路径，并要求 ui entry 对应文件存在', () => {
    expect(validateLiriPackLayout(packFiles({ '../evil.txt': 'x' })).ok).toBe(
      false
    );
    expect(validateLiriPackLayout(packFiles({ '/etc/passwd': 'x' })).ok).toBe(
      false
    );
    expect(validateLiriPackLayout(packFiles({ 'ui\\bad.txt': 'x' })).ok).toBe(
      false
    );

    const caseDup = {
      ...packFiles(),
      'UI/index.html': 'dup',
    };
    expect(validateLiriPackLayout(caseDup).ok).toBe(false);

    const missingUi = { 'workbench.manifest.json': JSON.stringify(manifest()) };
    const result = validateLiriPackLayout(missingUi);
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toContain('ui/index.html');
  });

  it('拒绝非法 manifest、生产未签名包与缺失清单', () => {
    const missing = validateLiriPackLayout({ 'ui/index.html': 'x' });
    expect(missing.ok).toBe(false);
    expect(missing.errors.join(' ')).toContain('workbench.manifest.json');

    const invalidManifest = validateLiriPackLayout(
      packFiles({ 'workbench.manifest.json': '{"manifestVersion":1}' })
    );
    expect(invalidManifest.ok).toBe(false);

    const unsigned = manifest();
    delete (unsigned as { integrity?: unknown }).integrity;
    const result = validateLiriPackLayout(
      packFiles({ 'workbench.manifest.json': JSON.stringify(unsigned) }),
      { requireSignature: true }
    );
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toContain('signature');
  });
});

describe('liri-pack marketplace 安装（W2）', () => {
  it('installPack 校验布局后安装并写审计；非法包不落库', () => {
    const host = new WorkbenchExtensionHost();
    const marketplace = new ExtensionMarketplace(host, {
      requireSignature: true,
    });
    const installed = marketplace.installPack(packFiles());
    expect(installed.ok).toBe(true);
    expect(host.getState('official.wb-evals')).toBe('installed');
    expect(
      marketplace
        .listAudit()
        .some(
          (event) =>
            event.action === 'review' &&
            event.extensionId === 'official.wb-evals'
        )
    ).toBe(true);

    const rejected = marketplace.installPack(packFiles({ '../evil.txt': 'x' }));
    expect(rejected.ok).toBe(false);
    expect(host.getState('official.wb-evals')).toBe('installed');
  });
});

describe('liri-pack.yaml 零代码包（W2）', () => {
  it('解析基础字段、MCP 列表与权限声明', () => {
    const text = [
      'id: official.github-review',
      'name: GitHub Review',
      'version: 1.0.0',
      'prompt: |',
      '  Review pull requests safely.',
      'mcpServers:',
      '  - name: github-mcp',
      '    command: bun',
      'capabilities:',
      '  - tools',
      '  - workbench.ui',
      'permissions:',
      '  - network:api.github.com',
      '  - settings',
    ].join('\n');
    const parsed = parseLiriPackYaml(text);
    expect(parsed.id).toBe('official.github-review');
    expect(parsed.prompt).toContain('Review pull requests');
    expect(parsed.capabilities).toEqual(['tools', 'workbench.ui']);
    expect(parsed.mcpServers?.[0]).toMatchObject({
      name: 'github-mcp',
      command: 'bun',
    });
    expect(parsed.permissions).toEqual(['network:api.github.com', 'settings']);
  });

  it('拒绝未知 capability 与非法 permission', () => {
    const badCapability = [
      'id: bad',
      'name: Bad',
      'version: 1.0.0',
      'capabilities:',
      '  - kernel.root',
    ].join('\n');
    expect(() => parseLiriPackYaml(badCapability)).toThrow(/capability/);
    const badPermission = [
      'id: bad',
      'name: Bad',
      'version: 1.0.0',
      'permissions:',
      '  - root:all',
    ].join('\n');
    expect(() => parseLiriPackYaml(badPermission)).toThrow(/permission/);
  });
});

describe('ExtensionStorage 作用域存储（W2）', () => {
  it('按扩展 id 隔离读写/列表/删除，拒绝非法 key 与路径穿越', async () => {
    const base = tempDir('liri-plugin-data-');
    const a = new ExtensionStorage(base, 'official.wb-evals');
    const b = new ExtensionStorage(base, 'third-party.crm');
    await a.set('draft', { count: 1 });
    await b.set('draft', { count: 2 });
    expect(await a.get('draft')).toEqual({ count: 1 });
    expect(await b.get('draft')).toEqual({ count: 2 });
    expect(await a.list()).toEqual(['draft']);
    await a.delete('draft');
    expect(await a.get('draft')).toBeNull();
    expect(await b.get('draft')).toEqual({ count: 2 });
    expect(existsSync(join(base, 'official.wb-evals'))).toBe(true);

    await expect(a.set('../escape', 1)).rejects.toThrow(/key/i);
    await expect(a.get('a/b')).rejects.toThrow(/key/i);
    expect(() => new ExtensionStorage(base, '../evil')).toThrow(/extension/i);

    const impl = a.toHostBridgeImplementation();
    await impl.setStorage?.({ key: 'k', value: 3 });
    expect(await impl.getStorage?.({ key: 'k' })).toBe(3);
    expect(await impl.listStorage?.()).toEqual(['k']);
    expect(await impl.deleteStorage?.({ key: 'k' })).toBe(true);
    await a.set('purge-me', true);
    await a.purge();
    expect(existsSync(join(base, 'official.wb-evals'))).toBe(false);
    expect(await b.get('draft')).toEqual({ count: 2 });
  });
});
