/**
 * W6：官方扩展脚手架文件生成（iframe UI 模板 / 零代码 liri-pack.yaml 模板）。
 */
import { describe, expect, it } from 'bun:test';

import {
  buildExtensionScaffold,
  parseLiriPackYaml,
  validateLiriPackLayout,
} from '@openliri/workbench-pack';

describe('liri-extension 脚手架生成（W6）', () => {
  it('iframe 模板生成 manifest + 静态 UI + README，并通过 pack 布局校验', () => {
    const files = buildExtensionScaffold({
      id: 'third-party.demo',
      name: 'Demo',
      moduleId: 'ext.third-party.demo',
      template: 'iframe',
    });
    expect(Object.keys(files).sort()).toEqual([
      'README.md',
      'ui/index.html',
      'workbench.manifest.json',
    ]);
    const validated = validateLiriPackLayout(files, {
      requireSignature: false,
    });
    expect(validated.ok).toBe(true);
    expect(validated.manifest?.id).toBe('third-party.demo');
    expect(validated.manifest?.moduleId).toBe('ext.third-party.demo');
    expect(validated.manifest?.workbench.ui.mode).toBe('iframe');
    expect(validated.manifest?.workbench.ui.entry).toBe('/ui/index.html');
    const html = String(files['ui/index.html']);
    expect(html).toContain('window.parent.postMessage');
    expect(html).not.toContain('localStorage');
  });

  it('no-code 模板生成可解析的 liri-pack.yaml（Prompt + 能力 + 权限）', () => {
    const files = buildExtensionScaffold({
      id: 'third-party.review',
      name: 'Review Assistant',
      moduleId: 'ext.third-party.review',
      template: 'no-code',
    });
    expect(Object.keys(files).sort()).toEqual(['README.md', 'liri-pack.yaml']);
    const parsed = parseLiriPackYaml(String(files['liri-pack.yaml']));
    expect(parsed.id).toBe('third-party.review');
    expect(parsed.name).toBe('Review Assistant');
    expect(parsed.capabilities).toContain('workbench.ui');
    expect(parsed.prompt).toContain('Review');
  });

  it('非法 id / 未命名空间 moduleId 拒绝生成', () => {
    expect(() =>
      buildExtensionScaffold({
        id: 'Bad Id',
        name: 'Bad',
        moduleId: 'ext.third-party.demo',
        template: 'iframe',
      })
    ).toThrow();
    expect(() =>
      buildExtensionScaffold({
        id: 'third-party.demo',
        name: 'Bad',
        moduleId: 'demo',
        template: 'iframe',
      })
    ).toThrow();
  });
});
