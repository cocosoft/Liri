/**
 * W5/W6：低耦合官方 UI 扩展包（wb-tts / wb-image）、官方包目录提示、包来源解析与目录安装。
 */
import { describe, expect, it } from 'bun:test';
import { join, resolve } from 'node:path';

import {
  parsePackSource,
  validateLiriPackLayout,
} from '@openliri/workbench-pack';
import { ExtensionMarketplace } from '../../src/extension/ExtensionMarketplace';
import { WorkbenchExtensionHost } from '../../src/extension/WorkbenchExtensionHost';
import {
  getOfficialPackCatalog,
  getOfficialPackPrompt,
} from '../../src/extension/OfficialPackCatalog';
import { readPackDirectory } from '../../src/extension/PackDirectoryLoader';

const REPO_ROOT = resolve(import.meta.dir, '../../..');

const OFFICIAL_UI_PACKS = [
  { dir: 'wb-tts', id: 'openliri.wb-tts', moduleId: 'ext.openliri.wb-tts' },
  {
    dir: 'wb-image',
    id: 'openliri.wb-image',
    moduleId: 'ext.openliri.wb-image',
  },
  {
    dir: 'wb-office',
    id: 'openliri.wb-office',
    moduleId: 'ext.openliri.wb-office',
  },
  {
    dir: 'wb-media',
    id: 'openliri.wb-media',
    moduleId: 'ext.openliri.wb-media',
  },
  {
    dir: 'wb-voice',
    id: 'openliri.wb-voice',
    moduleId: 'ext.openliri.wb-voice',
  },
] as const;

describe('官方低耦合 UI 扩展包（W5）', () => {
  for (const pack of OFFICIAL_UI_PACKS) {
    it(`${pack.dir} 包布局合法、安装/授权/启停/unload 全链路`, async () => {
      const files = readPackDirectory(join(REPO_ROOT, 'extensions', pack.dir));
      const validated = validateLiriPackLayout(files, {
        requireSignature: true,
      });
      expect(validated.ok).toBe(true);
      expect(validated.errors).toEqual([]);
      expect(validated.manifest?.id).toBe(pack.id);
      expect(validated.manifest?.moduleId).toBe(pack.moduleId);
      expect(validated.manifest?.workbench.ui.mode).toBe('iframe');
      expect(validated.manifest?.workbench.ui.entry).toBe('/ui/index.html');
      expect(validated.manifest?.capabilities).toContain('workbench.ui');
      expect(validated.manifest?.capabilities).toContain('tools');
      expect(validated.manifest?.capabilities).toContain('mcp.client');

      const html = files['ui/index.html'];
      expect(typeof html).toBe('string');
      expect(String(html)).toContain('window.parent.postMessage');
      if (pack.dir === 'wb-tts' || pack.dir === 'wb-image') {
        expect(String(html)).toContain('callTool');
      }
      if (pack.dir === 'wb-image') {
        expect(String(html)).toContain('liri-host-bridge-event');
      }
      expect(String(html)).not.toContain('localStorage');
      expect(String(html)).not.toContain('client/src/stores');
      expect(String(html)).not.toContain('apiKey');

      const host = new WorkbenchExtensionHost();
      const marketplace = new ExtensionMarketplace(host, {
        requireSignature: true,
      });
      const installed = marketplace.installPack(files);
      expect(installed.ok).toBe(true);
      const manifest = validated.manifest!;
      const grants = [
        ...(manifest.capabilities ?? []),
        ...(manifest.permissions ?? []),
      ];
      expect(host.grant(pack.id, grants).ok).toBe(true);
      expect(host.enable(pack.id).ok).toBe(true);
      expect((await host.load(pack.id)).ok).toBe(true);
      expect(host.getState(pack.id)).toBe('loaded');
      expect(await host.unload(pack.id)).toBe(true);
      expect(host.getState(pack.id)).toBeUndefined();
    });
  }

  it('官方包目录与未安装引导提示包含权限/能力说明，不伪造包体积', () => {
    const catalog = getOfficialPackCatalog();
    expect(catalog.map((entry) => entry.id)).toEqual(
      expect.arrayContaining([
        'openliri.wb-evals',
        'openliri.wb-tts',
        'openliri.wb-image',
        'openliri.wb-office',
        'openliri.wb-media',
        'openliri.wb-voice',
      ])
    );
    const prompt = getOfficialPackPrompt('openliri.wb-tts');
    expect(prompt?.id).toBe('openliri.wb-tts');
    expect(prompt?.capabilities).toContain('workbench.ui');
    expect(prompt?.permissions).toBeDefined();
    expect(prompt?.sizeLabel).toBeDefined();
    expect(getOfficialPackPrompt('missing.pack')).toBeNull();
  });
});

describe('包来源解析与本地目录安装（W6）', () => {
  it('解析 github/local 来源，拒绝非法来源', () => {
    expect(parsePackSource('github:openliri/wb-evals')).toEqual({
      kind: 'github',
      owner: 'openliri',
      repo: 'wb-evals',
      ref: undefined,
    });
    expect(parsePackSource('github:openliri/wb-evals#v1.0.0')).toMatchObject({
      kind: 'github',
      owner: 'openliri',
      repo: 'wb-evals',
      ref: 'v1.0.0',
    });
    expect(parsePackSource('file:extensions/wb-evals')).toEqual({
      kind: 'local',
      path: 'extensions/wb-evals',
    });
    expect(() => parsePackSource('https://evil.example/x')).toThrow();
    expect(() => parsePackSource('github:no-repo')).toThrow();
    expect(() => parsePackSource('github:../evil')).toThrow();
  });

  it('marketplace.installPackFromDirectory 校验并安装本地官方目录', () => {
    const host = new WorkbenchExtensionHost();
    const marketplace = new ExtensionMarketplace(host, {
      requireSignature: true,
    });
    const result = marketplace.installPackFromDirectory(
      join(REPO_ROOT, 'extensions', 'wb-evals')
    );
    expect(result.ok).toBe(true);
    expect(host.getState('openliri.wb-evals')).toBe('installed');
  });
});
