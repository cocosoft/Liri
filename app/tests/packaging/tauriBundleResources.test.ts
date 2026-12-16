/**
 * Tauri 安装包资源回归（2026-12-16，E2 MSI 预检）
 *
 * MSI 安装后 sidecar 以安装目录为 projectRoot：
 * - 版本号唯一来源是 `app/package.json`（缺失会回落为 0.0.0，healthcheck/诊断均失实）；
 * - build SHA 来自 `build-info.json`（缺失诊断退回 git/n/a）。
 * 这两项必须显式映射进 bundle.resources，防止安装包再次漏带。
 */
import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dir, '..', '..', '..');

describe('Tauri 安装包资源（MSI 安装布局）', () => {
  it('携带 app/package.json 与 build-info.json', () => {
    const conf = JSON.parse(
      readFileSync(join(REPO_ROOT, 'client/src-tauri/tauri.conf.json'), 'utf-8')
    ) as { bundle?: { resources?: Record<string, string> } };
    const resources = conf.bundle?.resources ?? {};
    expect(resources['../../app/package.json']).toBe('app/package.json');
    expect(resources['../../dist/build-info.json']).toBe('build-info.json');
  });
});
